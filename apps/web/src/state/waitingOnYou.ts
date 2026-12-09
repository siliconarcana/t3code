import {
  sameWaitingThreads,
  selectWaitingThreads,
  type WaitingQueue,
  type WaitingThread,
} from "@lathe/client-runtime/state/waiting-on-you";
import { Atom } from "effect/reactivity";

import { environmentThreadShells } from "./threads";

// Quiet shells skip streaming ticks, so a busy agent does not recompute the list.
let previousWaiting: ReadonlyArray<WaitingThread> = [];
export const waitingThreadsAtom = Atom.make((get) => {
  const next = selectWaitingThreads(
    get(environmentThreadShells.quietThreadShellsAtom),
    get(environmentThreadShells.delegatedUnderParentAtom),
  );
  if (sameWaitingThreads(previousWaiting, next)) return previousWaiting;
  previousWaiting = next;
  return next;
}).pipe(Atom.withLabel("waiting-on-you:threads"));

/** The walk through waiting threads the header list started, or null. */
export const waitingQueueAtom = Atom.make<WaitingQueue | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("waiting-on-you:queue"),
);
