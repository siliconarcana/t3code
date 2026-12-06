import { assert, describe, it } from "@effect/vitest";
import { type ReadoutUpdate, ReadoutError, ThreadId, TurnItemId } from "@lathe/contracts";
import { applyReadoutUpdate } from "@lathe/shared/readout";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as CommandActivity from "./CommandActivity.ts";
import * as CommandReadouts from "./CommandReadouts.ts";
import * as ReadoutHub from "./ReadoutHub.ts";

const THREAD = ThreadId.make("thread-commands");
const ITEM = TurnItemId.make("turn-item:command-1");

interface HubCall {
  readonly kind: "update" | "discard";
  readonly id: string;
  readonly update?: ReadoutUpdate;
  readonly ephemeral?: boolean;
  readonly readoutKind?: string;
}

const fakeHub = (options: { readonly refuse?: boolean } = {}) => {
  const calls: Array<HubCall> = [];
  const layer = CommandReadouts.layer.pipe(
    Layer.provideMerge(CommandActivity.layer),
    Layer.provide(
      Layer.mock(ReadoutHub.ReadoutHub)({
        update: (_threadId, update, updateOptions) => {
          calls.push({
            kind: "update",
            id: update.id,
            update,
            ...(updateOptions?.ephemeral === undefined
              ? {}
              : { ephemeral: updateOptions.ephemeral }),
            ...(updateOptions?.kind === undefined ? {} : { readoutKind: updateOptions.kind }),
          });
          return options.refuse === true
            ? Effect.fail(new ReadoutError({ message: "Readouts need a running turn." }))
            : Effect.succeed(applyReadoutUpdate(undefined, update, "2026-12-04T00:00:00.000Z"));
        },
        discard: (_threadId, id) => Effect.sync(() => void calls.push({ kind: "discard", id })),
      }),
    ),
  );
  return { calls, layer };
};

const start = (input: string) => ({ threadId: THREAD, itemId: ITEM, input, active: true });
const end = { threadId: THREAD, itemId: ITEM, input: "", active: false };
const output = (chunk: string) => ({ threadId: THREAD, itemId: ITEM, chunk });

// The service has no API of its own: everything reaches it through the event pump's tap.
const tap = Effect.gen(function* () {
  const activity = yield* CommandActivity.CommandActivity;
  return {
    command: (input: ReturnType<typeof start>) => activity.publish({ kind: "command", ...input }),
    output: (input: ReturnType<typeof output>) => activity.publish({ kind: "output", ...input }),
  };
});

describe("CommandReadouts", () => {
  it.effect("follows the commands the provider event pump publishes", () => {
    const hub = fakeHub();
    return Effect.gen(function* () {
      const activity = yield* CommandActivity.CommandActivity;
      yield* activity.publish({ kind: "command", ...start("cargo build") });
      yield* activity.publish({ kind: "output", ...output("\x1b]9;4;1;40\x07") });
      yield* activity.publish({ kind: "command", ...end });
      assert.deepStrictEqual(
        hub.calls.map((call) => [call.kind, call.update?.title]),
        [
          ["update", "cargo build"],
          ["discard", undefined],
        ],
      );
    }).pipe(Effect.provide(hub.layer));
  });

  it.effect("shows a command's progress, titled by the command, until the command ends", () => {
    const hub = fakeHub();
    return Effect.gen(function* () {
      const commands = yield* tap;
      yield* commands.command(start("npm run build\n  --verbose"));
      yield* commands.output(output("[1/3] compile a\n[2/3] compile b\n"));
      yield* commands.command(end);

      assert.strictEqual(hub.calls.length, 2);
      const [shown, discarded] = hub.calls;
      assert.isTrue(shown?.ephemeral);
      assert.strictEqual(shown?.readoutKind, "command");
      assert.match(shown?.id ?? "", /^cmd-[a-z0-9]+$/);
      assert.deepStrictEqual(shown?.update, {
        id: shown?.id ?? "",
        title: "npm run build --verbose",
        progress: { value: 2, max: 3 },
        detail: "[2/3] compile b",
      });
      assert.deepStrictEqual(discarded, { kind: "discard", id: shown?.id ?? "" });
    }).pipe(Effect.provide(hub.layer));
  });

  it.effect("titles a command by what the shell wrapper runs", () => {
    const hub = fakeHub();
    return Effect.gen(function* () {
      const commands = yield* tap;
      const titleOf = Effect.fn(function* (input: string) {
        yield* commands.command(start(input));
        yield* commands.output(output("[1/2] a\n[2/2] b\n"));
        yield* commands.command(end);
        return hub.calls.findLast((call) => call.kind === "update")?.update?.title;
      });
      assert.strictEqual(
        yield* titleOf("/run/current-system/sw/bin/bash -lc 'node build-steps.js'"),
        "node build-steps.js",
      );
      assert.strictEqual(yield* titleOf(`sh -c "make -j4 all"`), "make -j4 all");
      assert.strictEqual(
        yield* titleOf("bash -lc 'echo '\\''hi'\\'''"),
        "bash -lc 'echo '\\''hi'\\'''",
      );
    }).pipe(Effect.provide(hub.layer));
  });

  it.effect("stays out of the way of plain output and of commands that report themselves", () => {
    const hub = fakeHub();
    return Effect.gen(function* () {
      const commands = yield* tap;
      yield* commands.command(start("ls -la"));
      yield* commands.output(output("total 12\nREADME.md\n"));
      yield* commands.command(end);

      yield* commands.command(start("lathe readout run -- make build"));
      yield* commands.output(output("[1/3] a\n[2/3] b\n"));
      yield* commands.command(end);
      assert.deepStrictEqual(hub.calls, []);
    }).pipe(Effect.provide(hub.layer));
  });

  it.effect("sends at most one update per window, then the latest", () => {
    const hub = fakeHub();
    return Effect.gen(function* () {
      const commands = yield* tap;
      yield* commands.command(start("make"));
      yield* commands.output(output("[1/9] a\n[2/9] b\n"));
      yield* commands.output(output("[3/9] c\n"));
      yield* commands.output(output("[4/9] d\n"));
      assert.strictEqual(hub.calls.length, 1);

      yield* TestClock.adjust("250 millis");
      assert.strictEqual(hub.calls.length, 2);
      assert.deepStrictEqual(hub.calls[1]?.update?.progress, { value: 4, max: 9 });
    }).pipe(Effect.provide(hub.layer));
  });

  it.effect("stops reading a command whose readout the hub refuses", () => {
    const hub = fakeHub({ refuse: true });
    return Effect.gen(function* () {
      const commands = yield* tap;
      yield* commands.command(start("make"));
      yield* commands.output(output("[1/9] a\n[2/9] b\n"));
      yield* TestClock.adjust("1 second");
      yield* commands.output(output("[3/9] c\n"));
      yield* TestClock.adjust("1 second");
      yield* commands.command(end);
      assert.deepStrictEqual(
        hub.calls.map((call) => call.kind),
        ["update"],
      );
    }).pipe(Effect.provide(hub.layer));
  });
});
