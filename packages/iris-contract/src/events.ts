import * as Schema from "effect/Schema";

import { ConnectedEnvironmentView } from "./connect.ts";
import { ProviderId } from "./primitives.ts";
import { ReloginSessionView } from "./relogin.ts";
import { IrisSettings } from "./settings.ts";
import {
  AccountHealth,
  AccountSpendSummary,
  AccountState,
  AccountStatus,
  ResetCredits,
  Route,
  RouteKind,
  Runway,
  UsageWindow,
} from "./status.ts";

export const LogEntrySummary = Schema.Struct({
  id: Schema.String,
  timestampMs: Schema.Int,
  kind: Schema.String,
  provider: ProviderId,
  model: Schema.String,
  account: Schema.String,
  identity: Schema.optional(Schema.String),
  environmentId: Schema.optional(Schema.String),
  status: Schema.Int,
  latencyMs: Schema.Int,
  ttftMs: Schema.optional(Schema.Int),
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cacheReadTokens: Schema.Int,
  cacheCreationTokens: Schema.Int,
  costUsd: Schema.optional(Schema.Number),
  traceId: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
export type LogEntrySummary = typeof LogEntrySummary.Type;

export const AccountQuotaPatched = Schema.TaggedStruct("AccountQuotaPatched", {
  accountId: Schema.String,
  windows: Schema.Array(UsageWindow),
  perModel: Schema.optional(Schema.Record(Schema.String, UsageWindow)),
  purchasedCredits: Schema.optional(Schema.Int),
  observedAt: Schema.Int,
});
export type AccountQuotaPatched = typeof AccountQuotaPatched.Type;

export const AccountStateChanged = Schema.TaggedStruct("AccountStateChanged", {
  accountId: Schema.String,
  state: AccountState,
  disabled: Schema.Boolean,
  pinned: Schema.Boolean,
  cooldownUntil: Schema.optional(Schema.Int),
  circuitOpenUntil: Schema.optional(Schema.Int),
  health: AccountHealth,
  updatedAt: Schema.Int,
});
export type AccountStateChanged = typeof AccountStateChanged.Type;

export const AccountAdded = Schema.TaggedStruct("AccountAdded", {
  account: AccountStatus,
});
export type AccountAdded = typeof AccountAdded.Type;

export const AccountUpdated = Schema.TaggedStruct("AccountUpdated", {
  accountId: Schema.String,
  alias: Schema.optional(Schema.String),
  priority: Schema.Int,
  updatedAt: Schema.Int,
});
export type AccountUpdated = typeof AccountUpdated.Type;

export const AccountRemoved = Schema.TaggedStruct("AccountRemoved", {
  accountId: Schema.String,
  removedAt: Schema.Int,
});
export type AccountRemoved = typeof AccountRemoved.Type;

export const InflightDelta = Schema.TaggedStruct("InflightDelta", {
  accountId: Schema.String,
  inflight: Schema.Int,
  inflightTotal: Schema.Int,
  updatedAt: Schema.Int,
});
export type InflightDelta = typeof InflightDelta.Type;

export const SpendUpdated = Schema.TaggedStruct("SpendUpdated", {
  accountId: Schema.String,
  provider: ProviderId,
  spend: AccountSpendSummary,
  updatedAt: Schema.Int,
});
export type SpendUpdated = typeof SpendUpdated.Type;

export const RouteUpserted = Schema.TaggedStruct("RouteUpserted", {
  route: Route,
});
export type RouteUpserted = typeof RouteUpserted.Type;

export const RouteDeleted = Schema.TaggedStruct("RouteDeleted", {
  kind: RouteKind,
  fromModel: Schema.String,
  deletedAt: Schema.Int,
});
export type RouteDeleted = typeof RouteDeleted.Type;

export const LoginSessionUpdated = Schema.TaggedStruct("LoginSessionUpdated", {
  session: ReloginSessionView,
});
export type LoginSessionUpdated = typeof LoginSessionUpdated.Type;

export const ResetCreditSettled = Schema.TaggedStruct("ResetCreditSettled", {
  requestId: Schema.String,
  accountId: Schema.String,
  creditKind: Schema.Literals(["weekly", "fable"]),
  succeeded: Schema.Boolean,
  resetCredits: Schema.optional(ResetCredits),
  error: Schema.optional(Schema.String),
  settledAt: Schema.Int,
});
export type ResetCreditSettled = typeof ResetCreditSettled.Type;

export const EnvironmentPresenceChanged = Schema.TaggedStruct("EnvironmentPresenceChanged", {
  environment: ConnectedEnvironmentView,
});
export type EnvironmentPresenceChanged = typeof EnvironmentPresenceChanged.Type;

export const ForecastUpdated = Schema.TaggedStruct("ForecastUpdated", {
  runway: Runway,
});
export type ForecastUpdated = typeof ForecastUpdated.Type;

export const LogEntryAppended = Schema.TaggedStruct("LogEntryAppended", {
  entry: LogEntrySummary,
});
export type LogEntryAppended = typeof LogEntryAppended.Type;

export const SettingsUpdated = Schema.TaggedStruct("SettingsUpdated", {
  settings: IrisSettings,
});
export type SettingsUpdated = typeof SettingsUpdated.Type;

export const GatewayDelta = Schema.Union([
  AccountQuotaPatched,
  AccountStateChanged,
  AccountAdded,
  AccountUpdated,
  AccountRemoved,
  InflightDelta,
  SpendUpdated,
  RouteUpserted,
  RouteDeleted,
  LoginSessionUpdated,
  ResetCreditSettled,
  EnvironmentPresenceChanged,
  ForecastUpdated,
  LogEntryAppended,
  SettingsUpdated,
]);
export type GatewayDelta = typeof GatewayDelta.Type;
