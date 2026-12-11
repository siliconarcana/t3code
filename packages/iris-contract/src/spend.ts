import * as Schema from "effect/Schema";

import { AccountType, ProviderId } from "./primitives.ts";

export const SpendGroupBy = Schema.Literals([
  "provider",
  "model",
  "account",
  "account_type",
  "identity",
  "kind",
]);
export type SpendGroupBy = typeof SpendGroupBy.Type;

export const SpendRollupBucket = Schema.Literals(["hour", "day", "total"]);
export type SpendRollupBucket = typeof SpendRollupBucket.Type;

export const SpendRollupQuery = Schema.Struct({
  fromMs: Schema.Int,
  toMs: Schema.Int,
  groupBy: SpendGroupBy,
  bucket: Schema.optional(SpendRollupBucket),
  provider: Schema.optional(ProviderId),
  model: Schema.optional(Schema.String),
  account: Schema.optional(Schema.String),
  accountType: Schema.optional(AccountType),
  identity: Schema.optional(Schema.String),
});
export type SpendRollupQuery = typeof SpendRollupQuery.Type;

export const SpendRollupMetrics = Schema.Struct({
  reqCount: Schema.Int,
  errCount: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cacheReadTokens: Schema.Int,
  cacheCreationTokens: Schema.Int,
  costUsd: Schema.Number,
  costUnknownCount: Schema.Int,
  questions: Schema.Int,
});
export type SpendRollupMetrics = typeof SpendRollupMetrics.Type;

export const SpendRollupRow = Schema.Struct({
  bucketMs: Schema.optional(Schema.Int),
  groupKey: Schema.String,
  ...SpendRollupMetrics.fields,
});
export type SpendRollupRow = typeof SpendRollupRow.Type;

export const SpendRollupResponse = Schema.Struct({
  fromMs: Schema.Int,
  toMs: Schema.Int,
  groupBy: SpendGroupBy,
  bucket: SpendRollupBucket,
  rows: Schema.Array(SpendRollupRow),
  totals: SpendRollupMetrics,
});
export type SpendRollupResponse = typeof SpendRollupResponse.Type;
