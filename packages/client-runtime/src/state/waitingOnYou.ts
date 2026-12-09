import type { ProjectId, ScopedThreadRef } from "@lathe/contracts";

import type { EnvironmentThreadShell } from "./models.ts";
import { isShownUnderParent } from "./threadShell.ts";
import { threadKey } from "./entities.ts";

export type WaitingKind = "approval" | "input" | "guest" | "plan";

const KIND_ORDER: Record<WaitingKind, number> = { approval: 0, input: 1, guest: 2, plan: 3 };

export type WaitingShellInput = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "projectId"
  | "title"
  | "lineage"
  | "archivedAt"
  | "deletedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingUserInputAt"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "hasActionableProposedPlan"
  | "latestRun"
  | "runtime"
  | "updatedAt"
>;

export interface WaitingThread {
  readonly ref: ScopedThreadRef;
  readonly kind: WaitingKind;
  readonly title: string;
  readonly projectId: ProjectId;
  /** When the wait began, as near as the shell knows. */
  readonly since: string;
}

function runSettled(thread: WaitingShellInput): boolean {
  const run = thread.latestRun;
  if (run === null) return false;
  if (
    run.status === "preparing" ||
    run.status === "queued" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "waiting"
  ) {
    return false;
  }
  return thread.runtime?.activeRunId !== run.runId;
}

/** Same precedence as the sidebar's status pill, so the two never disagree. */
function waitingKind(thread: WaitingShellInput): WaitingKind | null {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") return "approval";
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") return "input";
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return "guest";
  if (thread.interactionMode === "plan" && thread.hasActionableProposedPlan && runSettled(thread)) {
    return "plan";
  }
  return null;
}

/**
 * The thread rows blocked on the user. A child that shows under its parent is left out: its
 * request already marks the parent, and the parent's view is where it is answered.
 */
export function selectWaitingThreads(
  shells: ReadonlyArray<WaitingShellInput>,
  delegatedUnderParent: ReadonlySet<string>,
): WaitingThread[] {
  const waiting: WaitingThread[] = [];
  for (const thread of shells) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const kind = waitingKind(thread);
    if (kind === null) continue;
    const ref = { environmentId: thread.environmentId, threadId: thread.id };
    if (isShownUnderParent(ref, thread.lineage, delegatedUnderParent)) continue;
    waiting.push({
      ref,
      kind,
      title: thread.title,
      projectId: thread.projectId,
      since: (kind === "input" ? thread.pendingUserInputAt : null) ?? thread.updatedAt,
    });
  }
  return waiting.sort(
    (left, right) =>
      KIND_ORDER[left.kind] - KIND_ORDER[right.kind] ||
      left.since.localeCompare(right.since) ||
      threadKey(left.ref).localeCompare(threadKey(right.ref)),
  );
}

export function sameWaitingThreads(
  left: ReadonlyArray<WaitingThread>,
  right: ReadonlyArray<WaitingThread>,
): boolean {
  return (
    left.length === right.length &&
    left.every((thread, index) => {
      const other = right[index]!;
      return (
        sameRef(thread.ref, other.ref) &&
        thread.kind === other.kind &&
        thread.title === other.title &&
        thread.projectId === other.projectId &&
        thread.since === other.since
      );
    })
  );
}

function sameRef(left: ScopedThreadRef, right: ScopedThreadRef): boolean {
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

export function waitingIndexOf(
  waiting: ReadonlyArray<WaitingThread>,
  ref: ScopedThreadRef,
): number {
  return waiting.findIndex((thread) => sameRef(thread.ref, ref));
}

/** The thread after `current`, wrapping; null when no other thread waits. */
export function skipWaitingThread(
  waiting: ReadonlyArray<WaitingThread>,
  current: ScopedThreadRef,
): WaitingThread | null {
  const others = waiting.filter((thread) => !sameRef(thread.ref, current));
  if (others.length === 0) return null;
  const index = waitingIndexOf(waiting, current);
  if (index === -1) return others[0]!;
  return waiting[(index + 1) % waiting.length]!;
}

/**
 * Walking the waiting threads one at a time. `current` is where the queue sent the user;
 * `arrived` turns true once the route reaches it, so the gap while navigation lands is not
 * mistaken for the user leaving.
 */
export interface WaitingQueue {
  readonly origin: ScopedThreadRef | null;
  readonly current: ScopedThreadRef;
  readonly arrived: boolean;
}

export type WaitingQueueStep =
  | { readonly type: "none" }
  | { readonly type: "arrive" }
  | { readonly type: "end" }
  | { readonly type: "go"; readonly ref: ScopedThreadRef }
  | { readonly type: "return"; readonly ref: ScopedThreadRef };

export function resolveWaitingQueueStep(input: {
  readonly queue: WaitingQueue | null;
  readonly routeRef: ScopedThreadRef | null;
  readonly waiting: ReadonlyArray<WaitingThread>;
}): WaitingQueueStep {
  const { queue, routeRef, waiting } = input;
  if (queue === null) return { type: "none" };
  if (routeRef === null || !sameRef(routeRef, queue.current)) {
    return queue.arrived ? { type: "end" } : { type: "none" };
  }
  if (waitingIndexOf(waiting, queue.current) !== -1) {
    return queue.arrived ? { type: "none" } : { type: "arrive" };
  }
  const next = waiting[0];
  if (next !== undefined) return { type: "go", ref: next.ref };
  return queue.origin === null ? { type: "end" } : { type: "return", ref: queue.origin };
}
