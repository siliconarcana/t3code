import * as Schema from "effect/Schema";

import { AccountType, ProviderId } from "./primitives.ts";
import { RouteKind } from "./status.ts";

export const BackupSnapshotReason = Schema.Literals([
  "manual",
  "scheduled",
  "pre_restore",
  "pre_import",
]);
export type BackupSnapshotReason = typeof BackupSnapshotReason.Type;

export const BackupSnapshotManifest = Schema.Struct({
  key: Schema.String,
  schemaVersion: Schema.Int,
  keyVersion: Schema.Int,
  createdAt: Schema.Int,
  sizeBytes: Schema.Int,
  accountCount: Schema.Int,
  routeCount: Schema.Int,
  reason: Schema.optional(BackupSnapshotReason),
});
export type BackupSnapshotManifest = typeof BackupSnapshotManifest.Type;

export const BackupRestoreResult = Schema.Struct({
  restoredKey: Schema.String,
  preRestoreSnapshot: BackupSnapshotManifest,
  schemaVersion: Schema.Int,
  keyVersion: Schema.Int,
  createdAt: Schema.Int,
  accountCount: Schema.Int,
  credentialCount: Schema.Int,
  routeCount: Schema.Int,
  checksumHex: Schema.String,
});
export type BackupRestoreResult = typeof BackupRestoreResult.Type;

export const LegacyImportChangeAction = Schema.Literals(["add", "update", "unchanged"]);
export type LegacyImportChangeAction = typeof LegacyImportChangeAction.Type;

export const LegacyImportAccountDiff = Schema.Struct({
  name: Schema.String,
  provider: ProviderId,
  type: AccountType,
  action: LegacyImportChangeAction,
  hasCredential: Schema.Boolean,
});
export type LegacyImportAccountDiff = typeof LegacyImportAccountDiff.Type;

export const LegacyImportRouteDiff = Schema.Struct({
  kind: RouteKind,
  fromModel: Schema.String,
  toModel: Schema.String,
  provider: ProviderId,
  action: LegacyImportChangeAction,
  previousToModel: Schema.optional(Schema.String),
});
export type LegacyImportRouteDiff = typeof LegacyImportRouteDiff.Type;

export const LegacyImportSettingDiff = Schema.Struct({
  key: Schema.String,
  action: LegacyImportChangeAction,
  summary: Schema.String,
});
export type LegacyImportSettingDiff = typeof LegacyImportSettingDiff.Type;

export const LegacyImportPreview = Schema.Struct({
  accounts: Schema.Array(LegacyImportAccountDiff),
  routes: Schema.Array(LegacyImportRouteDiff),
  settings: Schema.Array(LegacyImportSettingDiff),
  quotaStatesCount: Schema.Int,
  spendEntriesCount: Schema.Int,
  warnings: Schema.Array(Schema.String),
});
export type LegacyImportPreview = typeof LegacyImportPreview.Type;

export const LegacyImportResult = Schema.Struct({
  accountsImported: Schema.Int,
  credentialsEncrypted: Schema.Int,
  quotaStatesImported: Schema.Int,
  routesImported: Schema.Int,
  settingsWritten: Schema.Int,
  spendEntriesImported: Schema.Int,
  preImportSnapshot: Schema.optional(BackupSnapshotManifest),
});
export type LegacyImportResult = typeof LegacyImportResult.Type;
