import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import {
  BackupRestoreResult,
  BackupSnapshotManifest,
  LegacyImportPreview,
  LegacyImportResult,
} from "./backup.ts";
import { ConnectedEnvironmentView } from "./connect.ts";
import { GatewayDelta, LogEntrySummary } from "./events.ts";
import { ProviderId } from "./primitives.ts";
import { ReloginMethod, ReloginSessionView } from "./relogin.ts";
import { IrisSettings, IrisSettingsPatch } from "./settings.ts";
import { SpendRollupQuery, SpendRollupResponse } from "./spend.ts";
import {
  AccountStatus,
  EgressMode,
  EgressPolicy,
  GatewaySnapshot,
  Route,
  RouteKind,
} from "./status.ts";

export const IrisRpcErrorCode = Schema.Literals([
  "unauthorized",
  "not_found",
  "invalid_argument",
  "conflict",
  "unavailable",
  "internal",
]);
export type IrisRpcErrorCode = typeof IrisRpcErrorCode.Type;

export class IrisRpcError extends Schema.TaggedError<IrisRpcError>()("IrisRpcError", {
  code: IrisRpcErrorCode,
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

export const AddAccountPayload = Schema.Struct({
  provider: ProviderId,
  name: Schema.String,
  apiKey: Schema.optional(Schema.String),
});
export type AddAccountPayload = typeof AddAccountPayload.Type;

export const RemoveAccountPayload = Schema.Struct({ accountName: Schema.String });
export type RemoveAccountPayload = typeof RemoveAccountPayload.Type;

/** Omitted fields stay as they are. A null or blank alias goes back to showing the account name. */
export const UpdateAccountPayload = Schema.Struct({
  accountName: Schema.String,
  alias: Schema.optional(Schema.NullOr(Schema.String)),
  priority: Schema.optional(Schema.Number),
  apiKey: Schema.optional(Schema.String),
});
export type UpdateAccountPayload = typeof UpdateAccountPayload.Type;

export const UpdateAccountResult = Schema.Struct({
  accountName: Schema.String,
  alias: Schema.optional(Schema.String),
  priority: Schema.Int,
  keyReplaced: Schema.Boolean,
});
export type UpdateAccountResult = typeof UpdateAccountResult.Type;

export const GatewayRpcGroup = RpcGroup.make(
  Rpc.make("gateway.getSnapshot", {
    success: GatewaySnapshot,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.subscribeDeltas", {
    success: GatewayDelta,
    error: IrisRpcError,
    stream: true,
  }),
  Rpc.make("gateway.pinAccount", {
    payload: {
      accountName: Schema.NullOr(Schema.String),
    },
    success: Schema.Struct({ pinnedAccount: Schema.NullOr(Schema.String) }),
    error: IrisRpcError,
  }),
  Rpc.make("gateway.setAccountDisabled", {
    payload: {
      accountName: Schema.String,
      disabled: Schema.Boolean,
    },
    success: Schema.Struct({ accountName: Schema.String, disabled: Schema.Boolean }),
    error: IrisRpcError,
  }),
  Rpc.make("gateway.addAccount", {
    payload: AddAccountPayload,
    success: AccountStatus,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.updateAccount", {
    payload: UpdateAccountPayload,
    success: UpdateAccountResult,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.removeAccount", {
    payload: RemoveAccountPayload,
    success: Schema.Struct({ accountName: Schema.String, removed: Schema.Boolean }),
    error: IrisRpcError,
  }),
  Rpc.make("gateway.upsertRoute", {
    payload: { route: Route },
    success: Route,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.deleteRoute", {
    payload: { kind: RouteKind, fromModel: Schema.String },
    success: Schema.Struct({ deleted: Schema.Boolean }),
    error: IrisRpcError,
  }),
  Rpc.make("gateway.setEgressPolicy", {
    payload: { provider: ProviderId, mode: EgressMode },
    success: EgressPolicy,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.redeemResetCredit", {
    payload: {
      requestId: Schema.String,
      accountName: Schema.String,
      creditKind: Schema.Literals(["weekly", "fable"]),
    },
    success: Schema.Struct({
      accepted: Schema.Boolean,
      requestId: Schema.String,
      /** The provider's answer, e.g. "reset", "nothingToReset" or "rateLimited". */
      outcome: Schema.optional(Schema.String),
    }),
    error: IrisRpcError,
  }),
  Rpc.make("gateway.startRelogin", {
    payload: {
      accountName: Schema.String,
      method: ReloginMethod,
    },
    success: ReloginSessionView,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.submitReloginCode", {
    payload: {
      sessionId: Schema.String,
      codeOrUrl: Schema.String,
    },
    success: ReloginSessionView,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.pollReloginDevice", {
    payload: {
      sessionId: Schema.String,
    },
    success: ReloginSessionView,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.cancelRelogin", {
    payload: {
      sessionId: Schema.String,
    },
    success: Schema.Struct({ cancelled: Schema.Boolean }),
    error: IrisRpcError,
  }),
  Rpc.make("gateway.getSettings", {
    success: IrisSettings,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.updateSettings", {
    payload: IrisSettingsPatch,
    success: IrisSettings,
    error: IrisRpcError,
  }),
  Rpc.make("gateway.probeNow", {
    success: Schema.Struct({
      probedCount: Schema.Int,
      updatedCount: Schema.Int,
      computedAt: Schema.Int,
    }),
    error: IrisRpcError,
  }),
);

export const LogsRpcGroup = RpcGroup.make(
  Rpc.make("logs.listRecentRequests", {
    payload: {
      limit: Schema.optional(Schema.Int),
      provider: Schema.optional(ProviderId),
      account: Schema.optional(Schema.String),
      statusMin: Schema.optional(Schema.Int),
    },
    success: Schema.Array(LogEntrySummary),
    error: IrisRpcError,
  }),
  Rpc.make("logs.querySpendRollups", {
    payload: SpendRollupQuery,
    success: SpendRollupResponse,
    error: IrisRpcError,
  }),
  Rpc.make("logs.tail", {
    payload: {
      provider: Schema.optional(ProviderId),
      account: Schema.optional(Schema.String),
      errorsOnly: Schema.optional(Schema.Boolean),
    },
    success: LogEntrySummary,
    error: IrisRpcError,
    stream: true,
  }),
);

export const ConnectRpcGroup = RpcGroup.make(
  Rpc.make("connect.listEnvironments", {
    success: Schema.Array(ConnectedEnvironmentView),
    error: IrisRpcError,
  }),
);

export const OpsRpcGroup = RpcGroup.make(
  Rpc.make("ops.createBackupSnapshot", {
    success: BackupSnapshotManifest,
    error: IrisRpcError,
  }),
  Rpc.make("ops.listBackupSnapshots", {
    success: Schema.Array(BackupSnapshotManifest),
    error: IrisRpcError,
  }),
  Rpc.make("ops.restoreBackupSnapshot", {
    payload: {
      key: Schema.optional(Schema.String),
    },
    success: BackupRestoreResult,
    error: IrisRpcError,
  }),
  Rpc.make("ops.previewLegacyImport", {
    payload: {
      configJson: Schema.String,
      stateJson: Schema.optional(Schema.String),
    },
    success: LegacyImportPreview,
    error: IrisRpcError,
  }),
  Rpc.make("ops.importLegacyState", {
    payload: {
      configJson: Schema.String,
      stateJson: Schema.optional(Schema.String),
    },
    success: LegacyImportResult,
    error: IrisRpcError,
  }),
);

export const IrisRpcGroup = GatewayRpcGroup.merge(LogsRpcGroup, ConnectRpcGroup, OpsRpcGroup);
