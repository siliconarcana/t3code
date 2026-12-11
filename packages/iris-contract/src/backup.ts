import * as Schema from "effect/Schema";

export const BackupSnapshotManifest = Schema.Struct({
  key: Schema.String,
  schemaVersion: Schema.Int,
  keyVersion: Schema.Int,
  createdAt: Schema.Int,
  sizeBytes: Schema.Int,
  accountCount: Schema.Int,
  routeCount: Schema.Int,
});
export type BackupSnapshotManifest = typeof BackupSnapshotManifest.Type;
