import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@lathe/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs the written shim the way an agent's shell would.
import * as NodeChildProcess from "node:child_process";

import { installAgentCli } from "./agentCli.ts";

const install = (input: {
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly entrypoint: string;
}) =>
  installAgentCli(input.stateDir).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, input.env),
    Effect.provideService(HostProcess.ExecutablePath, process.execPath),
    Effect.provideService(HostProcess.IsExecutable, false),
    Effect.provideService(HostProcess.Arguments, [process.execPath, input.entrypoint]),
  );

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "lathe-agent-cli-" });
  // Stands in for the server entrypoint: prints what the shim handed it.
  const entrypoint = path.join(root, "bin.mjs");
  yield* fs.writeFileString(
    entrypoint,
    "console.log(JSON.stringify({ args: process.argv.slice(2), electron: process.env.ELECTRON_RUN_AS_NODE ?? null }));",
  );
  return { stateDir: path.join(root, "state"), entrypoint, path };
});

const runShim = (shimDir: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  JSON.parse(
    NodeChildProcess.execFileSync("lathe", [...args], {
      env: { ...env, PATH: `/usr/bin:/bin:${shimDir}` },
      encoding: "utf8",
    }),
  );

describe("installAgentCli", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "puts a lathe command at the end of PATH that runs this server's CLI",
    () =>
      Effect.gen(function* () {
        const { stateDir, entrypoint, path } = yield* setup;
        const env: NodeJS.ProcessEnv = { PATH: "/opt/tools/bin" };
        yield* install({ stateDir, env, entrypoint });
        const shimDir = path.join(stateDir, "bin");
        assert.strictEqual(env.PATH, `/opt/tools/bin:${shimDir}`);
        assert.deepStrictEqual(runShim(shimDir, ["readout", "set", "a b"], {}), {
          args: ["readout", "set", "a b"],
          electron: null,
        });

        yield* install({ stateDir, env, entrypoint });
        assert.strictEqual(env.PATH, `/opt/tools/bin:${shimDir}`);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps Electron in Node mode when the server runs inside the desktop app",
    () =>
      Effect.gen(function* () {
        const { stateDir, entrypoint, path } = yield* setup;
        const env: NodeJS.ProcessEnv = { PATH: "/opt/tools/bin", ELECTRON_RUN_AS_NODE: "1" };
        yield* install({ stateDir, env, entrypoint });
        assert.strictEqual(runShim(path.join(stateDir, "bin"), ["readout"], {}).electron, "1");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
