/**
 * Fork: readouts, small live instruments an agent or its processes keep current during a turn.
 * Running values stream unpersisted (`readouts.subscribe`); a settled readout is written once as a
 * `readout` turn item. Upstream contracts reach this module through single spread or union lines.
 */
import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NodeId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  TurnItemId,
} from "./baseSchemas.ts";

export const READOUT_MAX_RUNNING_PER_THREAD = 8;
const READOUT_MAX_STATS = 8;
const READOUT_MAX_BARS = 64;
export const READOUT_MAX_SPARK = 60;
/** Fastest a subscriber receives frames; clients ease between them. */
export const READOUT_FRAME_INTERVAL_MS = 250;

export const ReadoutId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
).annotate({ description: "Stable slug the readout is updated by, e.g. tests or web-build." });
export type ReadoutId = typeof ReadoutId.Type;

export const ReadoutState = Schema.Literals(["running", "done", "failed", "stopped"]);
export type ReadoutState = typeof ReadoutState.Type;

export const ReadoutTone = Schema.Literals(["success", "error", "warning", "info"]);
export type ReadoutTone = typeof ReadoutTone.Type;

const Label = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));
const Unit = TrimmedString.check(Schema.isMaxLength(16));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const ReadoutProgress = Schema.Struct({
  value: NonNegative,
  /** Leave out for a count with no known end. */
  max: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  unit: Schema.optional(Unit),
});
export type ReadoutProgress = typeof ReadoutProgress.Type;

export const ReadoutStat = Schema.Struct({
  label: Label(32),
  value: Schema.Union([Schema.Finite, Label(32)]),
  tone: Schema.optional(ReadoutTone),
});
export type ReadoutStat = typeof ReadoutStat.Type;

export const ReadoutBars = Schema.Struct({
  values: Schema.Array(NonNegative).check(Schema.isMaxLength(READOUT_MAX_BARS)),
  /** Axis label under the first bar. */
  from: Schema.optional(Label(16)),
  /** Axis label under the last bar. */
  to: Schema.optional(Label(16)),
});
export type ReadoutBars = typeof ReadoutBars.Type;

export const ReadoutSpark = Schema.Struct({
  values: Schema.Array(Schema.Finite).check(Schema.isMaxLength(READOUT_MAX_SPARK)),
  unit: Schema.optional(Unit),
});
export type ReadoutSpark = typeof ReadoutSpark.Type;

const ReadoutStats = Schema.Array(ReadoutStat).check(Schema.isMaxLength(READOUT_MAX_STATS));

/** Set by Lathe, never by the agent: `command` follows one command's output. */
export const ReadoutKind = Schema.Literal("command");
export type ReadoutKind = typeof ReadoutKind.Type;
const ReadoutTitle = Label(80);
const ReadoutDetail = Label(160);

export const Readout = Schema.Struct({
  id: ReadoutId,
  title: ReadoutTitle,
  state: ReadoutState,
  detail: Schema.optional(ReadoutDetail),
  progress: Schema.optional(ReadoutProgress),
  stats: Schema.optional(ReadoutStats),
  bars: Schema.optional(ReadoutBars),
  spark: Schema.optional(ReadoutSpark),
  kind: Schema.optional(ReadoutKind),
  startedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Readout = typeof Readout.Type;

/** Fields that changed. A missing field is kept; null clears it. */
export const ReadoutUpdate = Schema.Struct({
  id: ReadoutId,
  title: Schema.optional(ReadoutTitle.annotate({ description: "Short name. Defaults to the id." })),
  state: Schema.optional(
    ReadoutState.annotate({
      description: "running while work continues; done or failed settles the readout.",
    }),
  ),
  detail: Schema.optional(
    Schema.NullOr(ReadoutDetail).annotate({ description: "What is happening now, one line." }),
  ),
  progress: Schema.optional(
    Schema.NullOr(ReadoutProgress).annotate({
      description: "Units done of max. Leave out max when the total is unknown.",
    }),
  ),
  stats: Schema.optional(
    Schema.NullOr(ReadoutStats).annotate({
      description: `Up to ${READOUT_MAX_STATS} labelled counts, e.g. passed and failed. Replaces the list.`,
    }),
  ),
  bars: Schema.optional(
    Schema.NullOr(ReadoutBars).annotate({
      description: `A histogram or bar chart, up to ${READOUT_MAX_BARS} non-negative values.`,
    }),
  ),
  spark: Schema.optional(
    Schema.NullOr(ReadoutSpark).annotate({
      description: `A trend line, up to ${READOUT_MAX_SPARK} values. Replaces the series.`,
    }),
  ),
  sparkPush: Schema.optional(
    Schema.Array(Schema.Finite)
      .check(Schema.isMaxLength(READOUT_MAX_SPARK))
      .annotate({ description: "Values appended to the trend line; the oldest drop off." }),
  ),
});
export type ReadoutUpdate = typeof ReadoutUpdate.Type;

/** Turn item fields for a settled readout. */
export const ReadoutTurnItemFields = {
  type: Schema.Literal("readout"),
  readout: Readout,
} as const;

/** Internal so only the readout hub writes a settled readout. */
export const ReadoutRecordCommand = Schema.Struct({
  type: Schema.Literal("readout.record"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  turnItemId: TurnItemId,
  readout: Readout,
});
export type ReadoutRecordCommand = typeof ReadoutRecordCommand.Type;

export const ReadoutSubscribeInput = Schema.Struct({ threadId: ThreadId });
export type ReadoutSubscribeInput = typeof ReadoutSubscribeInput.Type;

/** A snapshot of the running readouts first, then the ones that changed or left. */
export const ReadoutFrame = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("snapshot"), readouts: Schema.Array(Readout) }),
  Schema.Struct({
    kind: Schema.Literal("patch"),
    upserts: Schema.Array(Readout),
    removed: Schema.Array(ReadoutId),
  }),
]);
export type ReadoutFrame = typeof ReadoutFrame.Type;

export class ReadoutError extends Schema.TaggedError<ReadoutError>()("ReadoutError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
