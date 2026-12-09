import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@lathe/client-runtime/environment";
import {
  resolveWaitingQueueStep,
  skipWaitingThread,
  waitingIndexOf,
  type WaitingKind,
  type WaitingThread,
} from "@lathe/client-runtime/state/waiting-on-you";
import type { ScopedThreadRef } from "@lathe/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, HandIcon } from "lucide-react";
import { useEffect } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { formatRelativeTime } from "~/timestampFormat";
import { useProject } from "../../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { environmentThreadShells } from "../../state/threads";
import { waitingQueueAtom, waitingThreadsAtom } from "../../state/waitingOnYou";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Alert, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";

// Same colours as the sidebar's status pills, so a kind reads the same in both places.
const KIND_GROUPS = [
  { kind: "approval", label: msg("Approvals"), dot: "bg-amber-500 dark:bg-amber-300/90" },
  { kind: "input", label: msg("Questions"), dot: "bg-indigo-500 dark:bg-indigo-300/90" },
  { kind: "guest", label: msg("Guest requests"), dot: "bg-guest" },
  { kind: "plan", label: msg("Plans ready"), dot: "bg-violet-500 dark:bg-violet-300/90" },
] as const satisfies ReadonlyArray<{ kind: WaitingKind; label: unknown; dot: string }>;

const NO_THREAD_ATOM = Atom.make(null).pipe(Atom.withLabel("waiting-on-you:no-origin"));

function sameRef(left: ScopedThreadRef | null, right: ScopedThreadRef): boolean {
  return left?.environmentId === right.environmentId && left.threadId === right.threadId;
}

function useOpenThread() {
  const navigate = useNavigate();
  return (ref: ScopedThreadRef) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
}

function WaitingThreadItem({
  thread,
  dot,
  nowMs,
  current,
  onChoose,
}: {
  readonly thread: WaitingThread;
  readonly dot: string;
  readonly nowMs: number;
  readonly current: boolean;
  readonly onChoose: (ref: ScopedThreadRef) => void;
}) {
  const messages = useMessages();
  const project = useProject(scopeProjectRef(thread.ref.environmentId, thread.projectId));
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(thread.ref.environmentId);
  const machine = thread.ref.environmentId === primaryEnvironmentId ? null : environment?.label;
  const age = formatRelativeTime(thread.since, nowMs, messages)?.value ?? null;
  return (
    <MenuItem aria-current={current ? "page" : undefined} onClick={() => onChoose(thread.ref)}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dot)} />
      <span className="flex min-w-0 flex-1 flex-col">
        <MenuItemLabel>{thread.title}</MenuItemLabel>
        {project !== null || machine ? (
          <span className="truncate text-muted-foreground text-xs">
            {[project?.title, machine].filter(Boolean).join(" · ")}
          </span>
        ) : null}
      </span>
      {age !== null ? <MenuItemDetail>{age}</MenuItemDetail> : null}
    </MenuItem>
  );
}

function WaitingThreadGroups({
  waiting,
  current,
  onChoose,
}: {
  readonly waiting: ReadonlyArray<WaitingThread>;
  readonly current: ScopedThreadRef | null;
  readonly onChoose: (ref: ScopedThreadRef) => void;
}) {
  const messages = useMessages();
  const minute = useNowMinute();
  const nowMs = Date.parse(`${minute}:00Z`);
  return KIND_GROUPS.map((group) => {
    const threads = waiting.filter((thread) => thread.kind === group.kind);
    if (threads.length === 0) return null;
    return (
      <MenuGroup key={group.kind}>
        <MenuGroupLabel>{messages(group.label)}</MenuGroupLabel>
        {threads.map((thread) => (
          <WaitingThreadItem
            key={`${thread.ref.environmentId}:${thread.ref.threadId}`}
            thread={thread}
            dot={group.dot}
            nowMs={nowMs}
            current={sameRef(current, thread.ref)}
            onChoose={onChoose}
          />
        ))}
      </MenuGroup>
    );
  });
}

/**
 * The header button that lists every thread blocked on the user. Choosing one opens it and
 * starts the queue, which moves on to the next as each is answered.
 */
export function WaitingOnYouControl({ origin }: { readonly origin: ScopedThreadRef | null }) {
  const gt = useGT();
  const waiting = useAtomValue(waitingThreadsAtom);
  const setQueue = useAtomSet(waitingQueueAtom);
  const openThread = useOpenThread();
  if (waiting.length === 0) return null;
  const hasApproval = waiting.some((thread) => thread.kind === "approval");
  const choose = (ref: ScopedThreadRef) => {
    setQueue({
      origin: origin !== null && !sameRef(origin, ref) ? origin : null,
      current: ref,
      arrived: false,
    });
    openThread(ref);
  };
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            data-toolbar-control=""
            aria-label={gt`Waiting on you: ${{ count: waiting.length }}`}
          />
        }
      >
        <span
          className={cn(
            "flex items-center gap-1.5 tabular-nums",
            hasApproval ? "text-warning-foreground" : "text-info-foreground",
          )}
        >
          <HandIcon aria-hidden />
          {waiting.length}
        </span>
      </MenuTrigger>
      <MenuPopup align="end" className="w-80">
        <WaitingThreadGroups waiting={waiting} current={null} onChoose={choose} />
      </MenuPopup>
    </Menu>
  );
}

/**
 * Shown over a thread the queue opened: where it is in the queue, a way to skip, and a way
 * back. It also moves the queue on when the thread stops waiting.
 */
export function WaitingQueueBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const queue = useAtomValue(waitingQueueAtom);
  const setQueue = useAtomSet(waitingQueueAtom);
  const waiting = useAtomValue(waitingThreadsAtom);
  const openThread = useOpenThread();
  const originShell = useAtomValue(
    queue?.origin ? environmentThreadShells.quietThreadShellAtom(queue.origin) : NO_THREAD_ATOM,
  );
  const { environmentId, threadId } = threadRef;

  // oxlint-disable-next-line lathe/no-unreasoned-state-sync -- follows the route and the waiting list: navigates on when the opened thread stops waiting
  useEffect(() => {
    const step = resolveWaitingQueueStep({
      queue,
      routeRef: { environmentId, threadId },
      waiting,
    });
    switch (step.type) {
      case "none":
        return;
      case "arrive":
        if (queue !== null) setQueue({ ...queue, arrived: true });
        return;
      case "end":
        setQueue(null);
        return;
      case "go":
        setQueue({ origin: queue?.origin ?? null, current: step.ref, arrived: false });
        openThread(step.ref);
        return;
      case "return":
        setQueue(null);
        openThread(step.ref);
        return;
    }
  }, [queue, environmentId, threadId, waiting, setQueue, openThread]);

  if (queue === null || !sameRef(queue.current, threadRef)) return null;
  const index = waitingIndexOf(waiting, threadRef);
  if (index === -1) return null;
  const skipTo = skipWaitingThread(waiting, threadRef);
  const go = (ref: ScopedThreadRef) => {
    setQueue({ origin: queue.origin, current: ref, arrived: false });
    openThread(ref);
  };
  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
      <Alert surface="glass" size="compact" role="status">
        <HandIcon />
        <AlertTitle>
          <span className="flex items-center gap-1 whitespace-nowrap">
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="ghost" />}>
                <T>
                  <Var>{index + 1}</Var> of <Var>{waiting.length}</Var> waiting on you
                </T>
                <ChevronDownIcon aria-hidden />
              </MenuTrigger>
              <MenuPopup align="start" className="w-80">
                <WaitingThreadGroups waiting={waiting} current={threadRef} onChoose={go} />
              </MenuPopup>
            </Menu>
            {skipTo !== null ? (
              <Button size="xs" variant="ghost" onClick={() => go(skipTo.ref)}>
                <T>Skip</T>
              </Button>
            ) : null}
            {queue.origin !== null ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  const origin = queue.origin;
                  setQueue(null);
                  if (origin !== null) openThread(origin);
                }}
              >
                <span className="max-w-48 truncate">
                  <T>
                    Back to <Var>{originShell?.title ?? ""}</Var>
                  </T>
                </span>
              </Button>
            ) : (
              <Button size="xs" variant="ghost" onClick={() => setQueue(null)}>
                <T>Done</T>
              </Button>
            )}
          </span>
        </AlertTitle>
      </Alert>
    </div>
  );
}
