/**
 * Fork: readouts. Gives a command an agent runs plainly a live readout when its streamed output
 * shows progress. The command's own row records the result, so these readouts are never written:
 * they leave when the command ends.
 */
import { ReadoutId, type ThreadId, type TurnItemId } from "@lathe/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CommandActivity } from "./CommandActivity.ts";
import { createCommandProgress, type CommandProgress } from "./commandProgress.ts";
import { ReadoutHub } from "./ReadoutHub.ts";

const UPDATE_INTERVAL_MS = 250;
/** Commands followed at once; the least recently started is dropped beyond this. */
const MAX_COMMANDS = 64;
const TITLE_MAX = 80;
/** These report their own readout through the process feed. */
const REPORTS_ITSELF = /\breadout\s+(?:run|set)\b/;

interface CommandTarget {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}

interface Command {
  readonly threadId: ThreadId;
  readonly id: ReadoutId;
  readonly progress: CommandProgress;
  title: string | undefined;
  /** Reports itself, or the hub refused it; either way this command is left alone. */
  ignored: boolean;
  shown: boolean;
  sentAt: number | undefined;
  flushPending: boolean;
}

const commandKey = (target: CommandTarget) => `${target.threadId}\u0000${target.itemId}`;

// FNV-1a, so a turn item id maps to a short, stable, valid readout id.
const readoutIdFor = (itemId: TurnItemId) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < itemId.length; index++) {
    hash = Math.imul(hash ^ itemId.charCodeAt(index), 0x01000193);
  }
  return ReadoutId.make(`cmd-${(hash >>> 0).toString(36)}`);
};

// Codex reports `/bin/bash -lc '<command>'`; the title shows the command when unquoting is plain.
const SHELL_WRAPPER = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(?:'([^']*)'|"([^"\\$`]*)")$/;

const titleFor = (input: string) => {
  const trimmed = input.trim();
  const wrapped = SHELL_WRAPPER.exec(trimmed);
  const flat = (wrapped === null ? trimmed : (wrapped[1] ?? wrapped[2]!))
    .replace(/\s+/g, " ")
    .trim();
  return flat.length <= TITLE_MAX ? flat : `${flat.slice(0, TITLE_MAX - 1)}…`;
};

const make = Effect.gen(function* () {
  const hub = yield* ReadoutHub;
  const scope = yield* Effect.scope;
  const commands = new Map<string, Command>();

  const hide = (command: Command) => {
    if (!command.shown) return Effect.void;
    command.shown = false;
    return hub.discard(command.threadId, command.id);
  };

  const send = Effect.fn("CommandReadouts.send")(function* (command: Command) {
    command.sentAt = yield* Clock.currentTimeMillis;
    const fields = command.progress.fields();
    if (command.ignored) return;
    if (fields === undefined) return yield* hide(command);
    yield* hub
      .update(
        command.threadId,
        { id: command.id, title: command.title ?? "Command", ...fields },
        { ephemeral: true, kind: "command" },
      )
      .pipe(
        Effect.tap(() => Effect.sync(() => (command.shown = true))),
        Effect.catch((error) =>
          Effect.sync(() => {
            command.ignored = true;
          }).pipe(
            Effect.andThen(Effect.logDebug("No readout for command", { error: error.message })),
          ),
        ),
      );
  });

  const track = (target: CommandTarget) => {
    const key = commandKey(target);
    const existing = commands.get(key);
    if (existing !== undefined) return { command: existing, evicted: undefined };
    const command: Command = {
      threadId: target.threadId,
      id: readoutIdFor(target.itemId),
      progress: createCommandProgress(),
      title: undefined,
      ignored: false,
      shown: false,
      sentAt: undefined,
      flushPending: false,
    };
    commands.set(key, command);
    let evicted: Command | undefined;
    if (commands.size > MAX_COMMANDS) {
      const oldest = commands.keys().next().value!;
      evicted = commands.get(oldest);
      commands.delete(oldest);
    }
    return { command, evicted };
  };

  /** A command item started or changed; an inactive one has ended. */
  const command = (
    input: CommandTarget & { readonly input: string; readonly active: boolean },
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (!input.active) {
        const key = commandKey(input);
        const ended = commands.get(key);
        commands.delete(key);
        if (ended === undefined) return Effect.void;
        ended.ignored = true;
        return hide(ended);
      }
      const { command: started, evicted } = track(input);
      started.title = titleFor(input.input) || started.title;
      if (REPORTS_ITSELF.test(input.input)) started.ignored = true;
      return evicted === undefined ? Effect.void : hide(evicted);
    });

  const output = Effect.fn("CommandReadouts.output")(function* (
    input: CommandTarget & { readonly chunk: string },
  ) {
    const { command: running, evicted } = track(input);
    if (evicted !== undefined) yield* hide(evicted);
    if (running.ignored || !running.progress.chunk(input.chunk)) return;
    const now = yield* Clock.currentTimeMillis;
    const waitMs = running.sentAt === undefined ? 0 : UPDATE_INTERVAL_MS - (now - running.sentAt);
    if (waitMs <= 0) return yield* send(running);
    if (running.flushPending) return;
    running.flushPending = true;
    yield* Effect.sleep(waitMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          running.flushPending = false;
          return send(running);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  yield* (yield* CommandActivity).listen((event) =>
    event.kind === "output" ? output(event) : command(event),
  );
});

/** Listens to the provider event pump for as long as the server runs; provides nothing. */
export const layer: Layer.Layer<never, never, ReadoutHub | CommandActivity> =
  Layer.effectDiscard(make);
