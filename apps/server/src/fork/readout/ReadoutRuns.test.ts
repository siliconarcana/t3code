import { describe, expect, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2PendingBackgroundTask,
  RunId,
  ThreadId,
} from "@lathe/contracts";
import * as DateTime from "effect/DateTime";

import { readoutWakeFromEvent, readoutsWaitForWake } from "./ReadoutRuns.ts";

const THREAD = ThreadId.make("thread-readout-runs");
const RUN = RunId.make("run-wake");
const NODE = NodeId.make("node-wake");

const shell = (pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) => ({
  pendingBackgroundTasks,
  archivedAt: null,
  deletedAt: null,
});

const prWatch = (awaited: boolean) => ({
  taskId: "pull-request-watch:github.com/acme/app#18",
  description: "Watching pull request #18",
  kind: "monitor" as const,
  ...(awaited ? { awaited: true as const } : {}),
});

const runEvent = (type: "run.created" | "run.updated", status: string, rootNodeId: NodeId | null) =>
  ({ type, threadId: THREAD, payload: { id: RUN, status, rootNodeId } }) as unknown as Parameters<
    typeof readoutWakeFromEvent
  >[0];

const threadEvent = (type: string) =>
  ({ type, threadId: THREAD, payload: {} }) as unknown as Parameters<
    typeof readoutWakeFromEvent
  >[0];

describe("readoutsWaitForWake", () => {
  it("waits while a pull request watch has checks running", () => {
    expect(readoutsWaitForWake(shell([prWatch(true)]))).toBe(true);
  });

  it("waits on a background task the agent will be woken for", () => {
    expect(
      readoutsWaitForWake(shell([{ taskId: "task-1", kind: "background_task" as const }])),
    ).toBe(true);
  });

  it("does not wait on a watch whose checks finished, or on a plain background command", () => {
    expect(readoutsWaitForWake(shell([prWatch(false)]))).toBe(false);
    expect(readoutsWaitForWake(shell([{ taskId: "dev-server", kind: "command" as const }]))).toBe(
      false,
    );
    expect(readoutsWaitForWake(shell([]))).toBe(false);
  });

  it("does not wait on a thread that is gone or archived", () => {
    expect(readoutsWaitForWake(null)).toBe(false);
    expect(
      readoutsWaitForWake({
        ...shell([prWatch(true)]),
        archivedAt: DateTime.makeUnsafe("2026-12-05T16:00:00.000Z"),
      }),
    ).toBe(false);
  });
});

describe("readoutWakeFromEvent", () => {
  it("returns the run that starts", () => {
    expect(readoutWakeFromEvent(runEvent("run.updated", "running", NODE))).toEqual({
      runId: RUN,
      nodeId: NODE,
    });
    expect(readoutWakeFromEvent(runEvent("run.created", "preparing", NODE))).toEqual({
      runId: RUN,
      nodeId: NODE,
    });
  });

  it("ignores a run that is only queued, finished, or has no root yet", () => {
    expect(readoutWakeFromEvent(runEvent("run.created", "queued", NODE))).toBeUndefined();
    expect(readoutWakeFromEvent(runEvent("run.updated", "completed", NODE))).toBeUndefined();
    expect(readoutWakeFromEvent(runEvent("run.updated", "preparing", null))).toBeUndefined();
  });

  it("ends the wait when the user stops background work or the thread settles or goes", () => {
    for (const type of [
      "run.background-work-cancelled",
      "thread.settled",
      "thread.archived",
      "thread.deleted",
    ]) {
      expect(readoutWakeFromEvent(threadEvent(type))).toBe("ended");
    }
  });

  it("ignores everything else", () => {
    expect(readoutWakeFromEvent(threadEvent("turn-item.updated"))).toBeUndefined();
  });
});
