/** Fork: the readout hub's view of orchestration, read once per run and written once per readout. */
import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ReadoutError,
  type RunId,
  type ThreadId,
} from "@lathe/contracts";
import { backgroundWorkHoldsCompletion } from "@lathe/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { type ReadoutRun, ReadoutRuns } from "./ReadoutHub.ts";

const readoutError = (message: string) => (cause: unknown) => new ReadoutError({ message, cause });

/**
 * Readouts outlive a run while the thread waits on work that will wake the agent, the same work
 * that keeps a thread from settling. A watch whose checks finished, or a dev server, does not.
 */
export function readoutsWaitForWake(
  shell: Pick<
    OrchestrationV2ThreadShell,
    "pendingBackgroundTasks" | "archivedAt" | "deletedAt"
  > | null,
): boolean {
  return (
    shell !== null &&
    shell.archivedAt === null &&
    shell.deletedAt === null &&
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
  );
}

const WAKE_RUN_STATUSES = new Set(["preparing", "starting", "running"]);

/** The run a thread event starts, "ended" when the thread stops waiting, else undefined. */
export function readoutWakeFromEvent(
  event: OrchestrationV2DomainEvent,
): ReadoutRun | "ended" | undefined {
  switch (event.type) {
    case "run.created":
    case "run.updated":
      return WAKE_RUN_STATUSES.has(event.payload.status) && event.payload.rootNodeId !== null
        ? { runId: event.payload.id, nodeId: event.payload.rootNodeId }
        : undefined;
    case "run.background-work-cancelled":
    case "thread.settled":
    case "thread.archived":
    case "thread.deleted":
      return "ended";
    default:
      return undefined;
  }
}

export const layer = Layer.effect(
  ReadoutRuns,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const eventSink = yield* EventSink.EventSinkV2;
    const random = yield* SecureRandom.SecureRandom;

    const activeRunRecord = (threadId: ThreadId) =>
      threads
        .getThreadRecords(threadId, ["runs"], {
          runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        })
        .pipe(
          Effect.map(ThreadManagementService.latestActiveRun),
          Effect.mapError(readoutError("Could not read this thread's run.")),
        );

    const isActive = (threadId: ThreadId, runId: RunId) =>
      activeRunRecord(threadId).pipe(Effect.map((run) => run?.id === runId));

    const activeRun = Effect.fn("ReadoutRuns.activeRun")(function* (threadId: ThreadId) {
      const run = yield* activeRunRecord(threadId);
      return run === undefined || run.rootNodeId === null
        ? undefined
        : { runId: run.id, nodeId: run.rootNodeId };
    });

    return ReadoutRuns.of({
      activeRun,
      awaitRunEnd: Effect.fn("ReadoutRuns.awaitRunEnd")(function* (threadId, runId) {
        // Read the sequence before the status, so an end in between is still streamed.
        const afterSequence = yield* eventSink
          .latestSequence({ threadId })
          .pipe(Effect.mapError(readoutError("Could not watch this thread's run.")));
        if (!(yield* isActive(threadId, runId))) return;
        yield* eventSink.stream({ threadId, afterSequence, eventType: "run.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === runId &&
              !ThreadManagementService.isActiveRun(stored.event.payload),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.mapError(readoutError("Lost this thread's event stream.")),
        );
      }),
      awaitWakeRun: Effect.fn("ReadoutRuns.awaitWakeRun")(function* (threadId) {
        // Read the sequence before the thread, so a wake in between is still streamed.
        const afterSequence = yield* eventSink
          .latestSequence({ threadId })
          .pipe(Effect.mapError(readoutError("Could not watch this thread's run.")));
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(readoutError("Could not read this thread.")));
        if (!readoutsWaitForWake(shell)) return undefined;
        const running = yield* activeRun(threadId);
        if (running !== undefined) return running;
        const wake = yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.map((stored) => readoutWakeFromEvent(stored.event)),
          Stream.filter((wake) => wake !== undefined),
          Stream.runHead,
          Effect.map(Option.getOrUndefined),
          Effect.mapError(readoutError("Lost this thread's event stream.")),
        );
        return wake === "ended" ? undefined : wake;
      }),
      record: Effect.fn("ReadoutRuns.record")(function* (record) {
        const commandId = CommandId.make(`readout:${yield* random.uuidV4()}`);
        yield* threads
          .dispatch({ type: "readout.record", commandId, ...record })
          .pipe(Effect.mapError(readoutError("Could not write the settled readout.")));
      }),
    });
  }),
);
