/**
 * Fork: readouts. Agents are told to run `lathe readout run -- <command>`, but the server's own
 * executable lives in a versioned runtime folder that is not on PATH. At startup the server writes
 * a `lathe` shim that re-invokes itself and appends its folder to PATH, which every agent and
 * terminal inherits. It goes last, so another `lathe` the user installed still wins.
 */
import * as HostProcess from "@lathe/shared/HostProcess";
import { resolveSelfInvocation } from "@lathe/shared/nodeRuntime";
import { mergePathEntries } from "@lathe/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const quotePosix = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

function shimFile(input: {
  readonly platform: NodeJS.Platform;
  readonly command: string;
  readonly entrypoint: string | undefined;
  /** The desktop app runs the server on Electron, which needs this to act as Node. */
  readonly electronAsNode: boolean;
}) {
  const parts = [input.command, ...(input.entrypoint === undefined ? [] : [input.entrypoint])];
  if (input.platform === "win32") {
    return {
      name: "lathe.cmd",
      content: [
        "@echo off",
        ...(input.electronAsNode ? ["set ELECTRON_RUN_AS_NODE=1"] : []),
        `${parts.map((part) => `"${part}"`).join(" ")} %*`,
        "",
      ].join("\r\n"),
    };
  }
  const prefix = input.electronAsNode ? "ELECTRON_RUN_AS_NODE=1 " : "";
  return {
    name: "lathe",
    content: `#!/bin/sh\n${prefix}exec ${parts.map(quotePosix).join(" ")} "$@"\n`,
  };
}

export const installAgentCli = Effect.fn("installAgentCli")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const invocation = yield* resolveSelfInvocation();
  const dir = path.join(stateDir, "bin");
  const file = shimFile({
    platform,
    command: invocation.command,
    entrypoint: invocation.entrypoint,
    electronAsNode: env.ELECTRON_RUN_AS_NODE === "1",
  });
  yield* fs.makeDirectory(dir, { recursive: true });
  const target = path.join(dir, file.name);
  // Rewritten on every start, so the shim follows the version that is running.
  yield* fs.writeFileString(target, file.content);
  if (platform !== "win32") yield* fs.chmod(target, 0o755);
  env.PATH = mergePathEntries(env.PATH, dir, platform) ?? dir;
});
