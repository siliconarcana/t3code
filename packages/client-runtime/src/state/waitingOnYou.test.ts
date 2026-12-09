import { EnvironmentId, ProjectId, RunId, ThreadId } from "@lathe/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import {
  resolveWaitingQueueStep,
  sameWaitingThreads,
  selectWaitingThreads,
  skipWaitingThread,
  type WaitingShellInput,
  type WaitingThread,
} from "./waitingOnYou.ts";

const local = EnvironmentId.make("local");
const linked = EnvironmentId.make("linked");

function shell(id: string, overrides: Partial<WaitingShellInput> = {}): WaitingShellInput {
  return {
    environmentId: local,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    title: id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(id),
    },
    archivedAt: null,
    deletedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    interactionMode: "default",
    hasActionableProposedPlan: false,
    latestRun: null,
    runtime: null,
    updatedAt: "2026-12-09T10:00:00.000Z",
    ...overrides,
  };
}

const settledRun = {
  runId: RunId.make("run"),
  status: "completed" as const,
  requestedAt: null,
  startedAt: null,
  completedAt: "2026-12-09T09:00:00.000Z",
  assistantMessageId: null,
};

const ids = (threads: ReadonlyArray<WaitingThread>) => threads.map((t) => t.ref.threadId);
const none: ReadonlySet<string> = new Set();

describe("selectWaitingThreads", () => {
  it("lists approvals, questions, guest requests and ready plans, and nothing else", () => {
    const waiting = selectWaitingThreads(
      [
        shell("idle"),
        shell("approval", { hasPendingApprovals: true }),
        shell("question", { hasPendingUserInput: true }),
        shell("guest", { pendingGuestMessageCount: 2 }),
        shell("plan", {
          interactionMode: "plan",
          hasActionableProposedPlan: true,
          latestRun: settledRun,
        }),
      ],
      none,
    );
    expect(waiting.map((t) => [t.ref.threadId, t.kind])).toEqual([
      ["approval", "approval"],
      ["question", "input"],
      ["guest", "guest"],
      ["plan", "plan"],
    ]);
  });

  it("does not treat a plan as ready while its run is still going", () => {
    const running = { ...settledRun, status: "running" as const, completedAt: null };
    const waiting = selectWaitingThreads(
      [
        shell("plan", {
          interactionMode: "plan",
          hasActionableProposedPlan: true,
          latestRun: running,
        }),
      ],
      none,
    );
    expect(waiting).toEqual([]);
  });

  it("puts approvals first and the longest wait first within a kind", () => {
    const waiting = selectWaitingThreads(
      [
        shell("new-question", {
          hasPendingUserInput: true,
          pendingUserInputAt: "2026-12-09T09:50:00.000Z",
        }),
        shell("new-approval", {
          hasPendingApprovals: true,
          updatedAt: "2026-12-09T09:57:00.000Z",
        }),
        shell("old-question", {
          hasPendingUserInput: true,
          pendingUserInputAt: "2026-12-09T09:19:00.000Z",
        }),
        shell("old-approval", {
          hasPendingApprovals: true,
          updatedAt: "2026-12-09T09:48:00.000Z",
        }),
      ],
      none,
    );
    expect(ids(waiting)).toEqual(["old-approval", "new-approval", "old-question", "new-question"]);
  });

  it("lists a parent once for a child's request, and never the child that shows under it", () => {
    const parent = shell("orchestrator", { pendingSubagentRequest: "approval" });
    const child = shell("publisher", {
      hasPendingApprovals: true,
      lineage: {
        parentThreadId: ThreadId.make("orchestrator"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("orchestrator"),
      },
    });
    const waiting = selectWaitingThreads([parent, child], none);
    expect(waiting.map((t) => [t.ref.threadId, t.kind])).toEqual([["orchestrator", "approval"]]);
  });

  it("leaves out a task delegated from a parent this client lists", () => {
    const task = shell("delegated", { environmentId: linked, hasPendingApprovals: true });
    const waiting = selectWaitingThreads(
      [task],
      new Set([threadKey({ environmentId: linked, threadId: ThreadId.make("delegated") })]),
    );
    expect(waiting).toEqual([]);
  });

  it("skips archived and deleted threads", () => {
    const waiting = selectWaitingThreads(
      [
        shell("archived", { hasPendingApprovals: true, archivedAt: "2026-12-09T09:00:00.000Z" }),
        shell("deleted", { hasPendingApprovals: true, deletedAt: "2026-12-09T09:00:00.000Z" }),
      ],
      none,
    );
    expect(waiting).toEqual([]);
  });

  it("carries the environment, so a linked machine's thread opens there", () => {
    const waiting = selectWaitingThreads(
      [shell("remote", { environmentId: linked, hasPendingUserInput: true })],
      none,
    );
    expect(waiting[0]?.ref).toEqual({ environmentId: linked, threadId: ThreadId.make("remote") });
  });
});

describe("sameWaitingThreads", () => {
  it("ignores new arrays with the same rows and notices a changed kind", () => {
    const a = selectWaitingThreads([shell("x", { hasPendingApprovals: true })], none);
    const b = selectWaitingThreads([shell("x", { hasPendingApprovals: true })], none);
    const c = selectWaitingThreads([shell("x", { hasPendingUserInput: true })], none);
    expect(sameWaitingThreads(a, b)).toBe(true);
    expect(sameWaitingThreads(a, c)).toBe(false);
  });
});

describe("skipWaitingThread", () => {
  const waiting = selectWaitingThreads(
    [
      shell("a", { hasPendingApprovals: true, updatedAt: "2026-12-09T09:00:00.000Z" }),
      shell("b", { hasPendingApprovals: true, updatedAt: "2026-12-09T09:10:00.000Z" }),
    ],
    none,
  );
  const ref = (id: string) => ({ environmentId: local, threadId: ThreadId.make(id) });

  it("moves to the next thread and wraps around", () => {
    expect(skipWaitingThread(waiting, ref("a"))?.ref).toEqual(ref("b"));
    expect(skipWaitingThread(waiting, ref("b"))?.ref).toEqual(ref("a"));
  });

  it("has nowhere to go when the current thread is the only one", () => {
    expect(skipWaitingThread(waiting.slice(0, 1), ref("a"))).toBeNull();
  });
});

describe("resolveWaitingQueueStep", () => {
  const ref = (id: string) => ({ environmentId: local, threadId: ThreadId.make(id) });
  const waitingFor = (...threadIds: string[]) =>
    selectWaitingThreads(
      threadIds.map((id) => shell(id, { hasPendingApprovals: true })),
      none,
    );
  const origin = ref("origin");

  it("does nothing without a queue", () => {
    expect(
      resolveWaitingQueueStep({ queue: null, routeRef: ref("a"), waiting: waitingFor("a") }),
    ).toEqual({ type: "none" });
  });

  it("waits for navigation to land, then marks the arrival", () => {
    const queue = { origin, current: ref("a"), arrived: false };
    expect(resolveWaitingQueueStep({ queue, routeRef: origin, waiting: waitingFor("a") })).toEqual({
      type: "none",
    });
    expect(
      resolveWaitingQueueStep({ queue, routeRef: ref("a"), waiting: waitingFor("a") }),
    ).toEqual({ type: "arrive" });
  });

  it("moves to the next waiting thread once the current one is answered", () => {
    const queue = { origin, current: ref("a"), arrived: true };
    expect(
      resolveWaitingQueueStep({ queue, routeRef: ref("a"), waiting: waitingFor("b", "c") }),
    ).toEqual({ type: "go", ref: ref("b") });
  });

  it("returns to where the user started after the last one", () => {
    const queue = { origin, current: ref("a"), arrived: true };
    expect(resolveWaitingQueueStep({ queue, routeRef: ref("a"), waiting: [] })).toEqual({
      type: "return",
      ref: origin,
    });
  });

  it("ends without moving when there is nowhere to return to", () => {
    const queue = { origin: null, current: ref("a"), arrived: true };
    expect(resolveWaitingQueueStep({ queue, routeRef: ref("a"), waiting: [] })).toEqual({
      type: "end",
    });
  });

  it("ends when the user opens some other thread themselves", () => {
    const queue = { origin, current: ref("a"), arrived: true };
    expect(
      resolveWaitingQueueStep({ queue, routeRef: ref("elsewhere"), waiting: waitingFor("a") }),
    ).toEqual({ type: "end" });
    expect(resolveWaitingQueueStep({ queue, routeRef: null, waiting: waitingFor("a") })).toEqual({
      type: "end",
    });
  });

  it("stays while the current thread still waits, such as a second approval", () => {
    const queue = { origin, current: ref("a"), arrived: true };
    expect(
      resolveWaitingQueueStep({ queue, routeRef: ref("a"), waiting: waitingFor("a", "b") }),
    ).toEqual({ type: "none" });
  });
});
