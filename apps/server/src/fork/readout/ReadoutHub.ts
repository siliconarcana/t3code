/**
 * Fork: live readouts. Running values stay in memory and reach viewers as coalesced frames, so a
 * process updating several times a second never touches the event log. A readout is written once,
 * as a turn item, when it finishes or its run ends. A run that ends while the thread waits on
 * background work it will wake for hands its readouts to the run that wakes.
 */
import {
  type NodeId,
  READOUT_FRAME_INTERVAL_MS,
  READOUT_MAX_RUNNING_PER_THREAD,
  type Readout,
  ReadoutError,
  type ReadoutFrame,
  type ReadoutId,
  type ReadoutKind,
  type ReadoutUpdate,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@lathe/contracts";
import { applyReadoutUpdate } from "@lathe/shared/readout";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

export interface ReadoutRun {
  readonly runId: RunId;
  readonly nodeId: NodeId;
}

export interface ReadoutRecord extends ReadoutRun {
  readonly threadId: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly readout: Readout;
}

/** What the hub needs from orchestration: read once per run, never per update. */
export interface ReadoutRunsShape {
  readonly activeRun: (threadId: ThreadId) => Effect.Effect<ReadoutRun | undefined, ReadoutError>;
  /** Completes when the run stops being active. */
  readonly awaitRunEnd: (threadId: ThreadId, runId: RunId) => Effect.Effect<void, ReadoutError>;
  /**
   * Called once a run ended. While the thread waits on background work that will wake it, such as
   * a pull request watch with checks running, completes with the run that wakes it. Completes with
   * undefined when nothing holds the thread, or once the thread stops waiting.
   */
  readonly awaitWakeRun: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadoutRun | undefined, ReadoutError>;
  readonly record: (record: ReadoutRecord) => Effect.Effect<void, ReadoutError>;
}

export class ReadoutRuns extends Context.Service<ReadoutRuns, ReadoutRunsShape>()(
  "lathe/fork/readout/ReadoutHub/ReadoutRuns",
) {}

export interface ReadoutUpdateOptions {
  /** Shown while running but never written, for readouts something else already records. */
  readonly ephemeral?: boolean;
  /** Applied when the readout starts; later updates keep it. */
  readonly kind?: ReadoutKind;
}

export interface ReadoutHubShape {
  readonly update: (
    threadId: ThreadId,
    update: ReadoutUpdate,
    options?: ReadoutUpdateOptions,
  ) => Effect.Effect<Readout, ReadoutError>;
  /** Removes a running readout without writing it. */
  readonly discard: (threadId: ThreadId, id: ReadoutId) => Effect.Effect<void>;
  /** A snapshot of the thread's running readouts, then patches. Never ends on its own. */
  readonly subscribe: (threadId: ThreadId) => Stream.Stream<ReadoutFrame, ReadoutError>;
}

export class ReadoutHub extends Context.Service<ReadoutHub, ReadoutHubShape>()(
  "lathe/fork/readout/ReadoutHub",
) {}

interface ThreadReadouts {
  /** The run readouts settle in; the last one, while the thread waits between runs. */
  run: ReadoutRun;
  /** The run ended and the thread waits on background work for the run that wakes it. */
  betweenRuns: boolean;
  readonly running: Map<ReadoutId, Readout>;
  readonly ephemeral: Set<ReadoutId>;
}

interface Subscriber {
  needsSnapshot: boolean;
  readonly changed: Set<ReadoutId>;
  readonly removed: Set<ReadoutId>;
  readonly wake: Queue.Queue<void>;
}

export const readoutTurnItemId = (threadId: ThreadId, runId: RunId, id: ReadoutId) =>
  TurnItemId.make(`turn-item:readout:${threadId}:${runId}:${id}`);

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const make = Effect.gen(function* () {
  const runs = yield* ReadoutRuns;
  const scope = yield* Effect.scope;
  const threads = new Map<ThreadId, ThreadReadouts>();
  const subscribers = new Map<ThreadId, Set<Subscriber>>();
  const attaching = yield* Semaphore.make(1);

  const notify = (threadId: ThreadId, id: ReadoutId, kind: "changed" | "removed") =>
    Effect.forEach(
      subscribers.get(threadId) ?? [],
      (subscriber) => {
        subscriber[kind].add(id);
        return Queue.offer(subscriber.wake, undefined);
      },
      { discard: true },
    );

  const settle = (threadId: ThreadId, run: ReadoutRun, readout: Readout) =>
    runs
      .record({
        threadId,
        ...run,
        turnItemId: readoutTurnItemId(threadId, run.runId, readout.id),
        readout,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not write a settled readout", { error: error.message }),
        ),
        Effect.andThen(notify(threadId, readout.id, "removed")),
      );

  // Command readouts belong to a command in this run, so they never outlive it.
  const dropEphemeral = (threadId: ThreadId, state: ThreadReadouts) =>
    Effect.forEach(
      [...state.ephemeral],
      (id) => {
        state.ephemeral.delete(id);
        state.running.delete(id);
        return notify(threadId, id, "removed");
      },
      { discard: true },
    );

  const settleAll = Effect.fn("ReadoutHub.settleAll")(function* (
    threadId: ThreadId,
    state: ThreadReadouts,
  ) {
    if (threads.get(threadId) !== state) return;
    threads.delete(threadId);
    yield* dropEphemeral(threadId, state);
    const now = yield* nowIso;
    yield* Effect.forEach(
      state.running.values(),
      (readout) => settle(threadId, state.run, { ...readout, state: "stopped", updatedAt: now }),
      { discard: true },
    );
  });

  const followRuns = Effect.fn("ReadoutHub.followRuns")(
    function* (threadId: ThreadId, state: ThreadReadouts) {
      while (true) {
        yield* runs.awaitRunEnd(threadId, state.run.runId);
        state.betweenRuns = true;
        yield* dropEphemeral(threadId, state);
        const wake = yield* runs.awaitWakeRun(threadId);
        if (wake === undefined) return;
        state.run = wake;
        state.betweenRuns = false;
      }
    },
    (effect, threadId, state) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Lost track of a readout run; settling its readouts", {
            error: error.message,
          }),
        ),
        Effect.andThen(settleAll(threadId, state)),
      ),
  );

  const attach = (threadId: ThreadId) =>
    attaching.withPermits(1)(
      Effect.gen(function* () {
        const existing = threads.get(threadId);
        if (existing !== undefined) return existing;
        const run = yield* runs.activeRun(threadId);
        if (run === undefined) {
          return yield* new ReadoutError({
            message: "Readouts need a running turn in this thread.",
          });
        }
        const state: ThreadReadouts = {
          run,
          betweenRuns: false,
          running: new Map(),
          ephemeral: new Set(),
        };
        threads.set(threadId, state);
        yield* followRuns(threadId, state).pipe(Effect.forkIn(scope));
        return state;
      }),
    );

  const update: ReadoutHubShape["update"] = Effect.fn("ReadoutHub.update")(
    function* (threadId, input, options) {
      const state = threads.get(threadId) ?? (yield* attach(threadId));
      const previous = state.running.get(input.id);
      if (previous === undefined && state.running.size >= READOUT_MAX_RUNNING_PER_THREAD) {
        return yield* new ReadoutError({
          message: `A thread shows at most ${READOUT_MAX_RUNNING_PER_THREAD} running readouts. Finish one first.`,
        });
      }
      const applied = applyReadoutUpdate(previous, input, yield* nowIso);
      const next =
        previous === undefined && options?.kind !== undefined
          ? { ...applied, kind: options.kind }
          : applied;
      if (previous === undefined && options?.ephemeral === true) state.ephemeral.add(next.id);
      if (next.state === "running") {
        state.running.set(next.id, next);
        yield* notify(threadId, next.id, "changed");
      } else if (state.ephemeral.delete(next.id)) {
        state.running.delete(next.id);
        yield* notify(threadId, next.id, "removed");
      } else {
        state.running.delete(next.id);
        // The wake run can start, and settle this, before the run follower sees it.
        if (state.betweenRuns) {
          const wake = yield* runs.activeRun(threadId).pipe(Effect.orElseSucceed(() => undefined));
          if (wake !== undefined) {
            state.run = wake;
            state.betweenRuns = false;
          }
        }
        yield* settle(threadId, state.run, next);
      }
      return next;
    },
  );

  const discard: ReadoutHubShape["discard"] = (threadId, id) =>
    Effect.suspend(() => {
      const state = threads.get(threadId);
      if (state === undefined || !state.running.delete(id)) return Effect.void;
      state.ephemeral.delete(id);
      return notify(threadId, id, "removed");
    });

  const frameFor = (threadId: ThreadId, subscriber: Subscriber): ReadoutFrame | undefined => {
    const running = threads.get(threadId)?.running;
    if (subscriber.needsSnapshot) {
      subscriber.needsSnapshot = false;
      subscriber.changed.clear();
      subscriber.removed.clear();
      return { kind: "snapshot", readouts: [...(running?.values() ?? [])] };
    }
    const upserts = [...subscriber.changed].flatMap((id) => {
      const readout = running?.get(id);
      return readout === undefined ? [] : [readout];
    });
    const removed = [...subscriber.removed];
    subscriber.changed.clear();
    subscriber.removed.clear();
    return upserts.length === 0 && removed.length === 0
      ? undefined
      : { kind: "patch", upserts, removed };
  };

  const subscribe: ReadoutHubShape["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscriber: Subscriber = {
          needsSnapshot: true,
          changed: new Set(),
          removed: new Set(),
          wake: yield* Queue.sliding<void>(1),
        };
        const threadSubscribers = subscribers.get(threadId) ?? new Set<Subscriber>();
        threadSubscribers.add(subscriber);
        subscribers.set(threadId, threadSubscribers);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            threadSubscribers.delete(subscriber);
            if (threadSubscribers.size === 0 && subscribers.get(threadId) === threadSubscribers) {
              subscribers.delete(threadId);
            }
          }),
        );
        yield* Queue.offer(subscriber.wake, undefined);

        let lastFrameAt: number | undefined;
        const nextFrame = Effect.gen(function* () {
          yield* Queue.take(subscriber.wake);
          const now = yield* Clock.currentTimeMillis;
          if (lastFrameAt !== undefined && now - lastFrameAt < READOUT_FRAME_INTERVAL_MS) {
            yield* Effect.sleep(READOUT_FRAME_INTERVAL_MS - (now - lastFrameAt));
          }
          lastFrameAt = yield* Clock.currentTimeMillis;
          return frameFor(threadId, subscriber);
        });
        return Stream.fromEffectRepeat(nextFrame).pipe(
          Stream.filter((frame): frame is ReadoutFrame => frame !== undefined),
        );
      }),
    );

  return ReadoutHub.of({ update, discard, subscribe });
});

export const layer: Layer.Layer<ReadoutHub, never, ReadoutRuns> = Layer.effect(ReadoutHub, make);
