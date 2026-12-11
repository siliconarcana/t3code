import * as Schema from "effect/Schema";

import { ConnectedEnvironmentView } from "./connect.ts";
import { AccountType, ProviderId } from "./primitives.ts";
import { ReloginSessionView } from "./relogin.ts";
import { IrisSettings } from "./settings.ts";

export { AccountType, accountTypeForProvider, ProviderId } from "./primitives.ts";

export const AccountState = Schema.Literals([
  "live",
  "ready",
  "cooling",
  "paused",
  "reauthentication_required",
  "entitlement_suspended",
  "pending_login",
]);
export type AccountState = typeof AccountState.Type;

export const AccountHealthState = Schema.Literals([
  "ok",
  "reauthentication_required",
  "entitlement_suspended",
  "degraded",
]);
export type AccountHealthState = typeof AccountHealthState.Type;

export const AccountHealth = Schema.Struct({
  state: AccountHealthState,
  fingerprint: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  detectedAt: Schema.optional(Schema.Int),
});
export type AccountHealth = typeof AccountHealth.Type;

export const UsageWindow = Schema.Struct({
  key: Schema.String,
  utilization: Schema.Number,
  hasData: Schema.Boolean,
  resetsAt: Schema.optional(Schema.Int),
});
export type UsageWindow = typeof UsageWindow.Type;

export const ResetCreditSchedule = Schema.Struct({
  amount: Schema.Int,
  at: Schema.Int,
});
export type ResetCreditSchedule = typeof ResetCreditSchedule.Type;

export const ResetCredits = Schema.Struct({
  weekly: Schema.Int,
  usableNow: Schema.Int,
  fable: Schema.Int,
  nextWeekly: Schema.optional(ResetCreditSchedule),
  nextFable: Schema.optional(ResetCreditSchedule),
  checkedAt: Schema.optional(Schema.Int),
});
export type ResetCredits = typeof ResetCredits.Type;

export const AccountSpendSummary = Schema.Struct({
  windowKey: Schema.String,
  spendUsd: Schema.Number,
  capUsd: Schema.optional(Schema.Number),
});
export type AccountSpendSummary = typeof AccountSpendSummary.Type;

export const AccountStatus = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  alias: Schema.optional(Schema.String),
  provider: ProviderId,
  type: AccountType,
  priority: Schema.Int,
  state: AccountState,
  disabled: Schema.Boolean,
  pinned: Schema.Boolean,
  inflight: Schema.Int,
  cooldownUntil: Schema.optional(Schema.Int),
  circuitOpenUntil: Schema.optional(Schema.Int),
  windows: Schema.Array(UsageWindow),
  perModel: Schema.optional(Schema.Record(Schema.String, UsageWindow)),
  purchasedCredits: Schema.optional(Schema.Int),
  resetCredits: Schema.optional(ResetCredits),
  health: AccountHealth,
  spend: Schema.optional(AccountSpendSummary),
  observedAt: Schema.optional(Schema.Int),
});
export type AccountStatus = typeof AccountStatus.Type;

export const RouteKind = Schema.Literals(["model", "fallback", "codex"]);
export type RouteKind = typeof RouteKind.Type;

export const RoutePricing = Schema.Struct({
  inputPerMillionUsd: Schema.Number,
  outputPerMillionUsd: Schema.Number,
  cacheReadPerMillionUsd: Schema.optional(Schema.Number),
  cacheWritePerMillionUsd: Schema.optional(Schema.Number),
});
export type RoutePricing = typeof RoutePricing.Type;

export const Route = Schema.Struct({
  kind: RouteKind,
  fromModel: Schema.String,
  toModel: Schema.String,
  provider: ProviderId,
  pricing: Schema.optional(RoutePricing),
  updatedAt: Schema.Int,
});
export type Route = typeof Route.Type;

export const EgressMode = Schema.Literals(["fly-relay", "direct"]);
export type EgressMode = typeof EgressMode.Type;

export const EgressPolicy = Schema.Struct({
  providers: Schema.Record(ProviderId, EgressMode),
  flyShimRegion: Schema.optional(Schema.String),
  flyShimLastWakeMs: Schema.optional(Schema.Int),
  updatedAt: Schema.Int,
});
export type EgressPolicy = typeof EgressPolicy.Type;

export const RunwayEstimate = Schema.Struct({
  exhaustsAt: Schema.optional(Schema.Int),
  hoursRemaining: Schema.optional(Schema.Number),
  exhausted: Schema.Boolean,
});
export type RunwayEstimate = typeof RunwayEstimate.Type;

export const Runway = Schema.Struct({
  workloadRatePerHour: Schema.Number,
  fableRatePerHour: Schema.Number,
  spendRateUsdPerHour: Schema.Number,
  apiSpendRateUsdPerHour: Schema.Number,
  fleet: RunwayEstimate,
  fable: RunwayEstimate,
  api: RunwayEstimate,
  computedAt: Schema.Int,
});
export type Runway = typeof Runway.Type;

export const GatewaySnapshot = Schema.Struct({
  version: Schema.Int,
  capturedAt: Schema.Int,
  inflightTotal: Schema.Int,
  accounts: Schema.Array(AccountStatus),
  routes: Schema.Array(Route),
  egressPolicy: EgressPolicy,
  settings: Schema.optional(IrisSettings),
  fleetRunway: Schema.optional(Runway),
  activeLogins: Schema.Array(ReloginSessionView),
  connectedEnvironments: Schema.Array(ConnectedEnvironmentView),
});
export type GatewaySnapshot = typeof GatewaySnapshot.Type;
