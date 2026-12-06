import * as DateTime from "effect/DateTime";

import type { ThreadStructureTurnItem } from "../state/models.ts";
import { commandDisplayText } from "../work-log/commandLabel.ts";

export interface ReadoutCommandActivity {
  readonly command: string;
  readonly state: "running" | "succeeded" | "failed";
  readonly startedAtMs: number | null;
  readonly endedAtMs: number | null;
}

type CommandItem = Extract<ThreadStructureTurnItem, { readonly type: "command_execution" }>;

const isCommand = (item: ThreadStructureTurnItem): item is CommandItem =>
  item.type === "command_execution" && item.monitor !== true;

const isRunning = (item: CommandItem) =>
  item.status === "running" || item.status === "pending" || item.status === "waiting";

/**
 * Fork: readouts. The command an agent's readout card shows under its progress: the newest one
 * still running, else the last one to run. Every provider reports commands as turn items, so the
 * card moves even when the agent updates its readout rarely.
 */
export function readoutCommandActivity(
  turnItems: ReadonlyArray<ThreadStructureTurnItem>,
): ReadoutCommandActivity | null {
  const shown =
    turnItems.findLast(
      (candidate): candidate is CommandItem => isCommand(candidate) && isRunning(candidate),
    ) ?? turnItems.findLast(isCommand);
  if (shown === undefined) return null;
  const running = isRunning(shown);
  return {
    command: commandDisplayText(shown.input),
    state: running
      ? "running"
      : shown.status === "completed" && (shown.exitCode ?? 0) === 0
        ? "succeeded"
        : "failed",
    startedAtMs: shown.startedAt === null ? null : DateTime.toEpochMillis(shown.startedAt),
    endedAtMs:
      running || shown.completedAt === null ? null : DateTime.toEpochMillis(shown.completedAt),
  };
}

/** A running command with a readout of its own already shows inside the card, so skip the row. */
export function shownReadoutActivity(
  activity: ReadoutCommandActivity | null,
  nestedCommandCount: number,
): ReadoutCommandActivity | null {
  return activity?.state === "running" && nestedCommandCount > 0 ? null : activity;
}
