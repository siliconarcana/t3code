import * as Schema from "effect/Schema";

export const MiniLayoutMode = Schema.Literals(["docked", "narrow", "fit"]);
export type MiniLayoutMode = typeof MiniLayoutMode.Type;

export const DisplaySettings = Schema.Struct({
  miniLayout: MiniLayoutMode,
  quotaBarAmberPercent: Schema.Number,
  quotaBarRedPercent: Schema.Number,
  showListPriceEquivalents: Schema.Boolean,
});
export type DisplaySettings = typeof DisplaySettings.Type;

export const RotationSettings = Schema.Struct({
  moveOffThresholdPercent: Schema.Number,
  probeIntervalSec: Schema.Int,
  autoRedeemResetCredits: Schema.Boolean,
});
export type RotationSettings = typeof RotationSettings.Type;

export const BackupSettings = Schema.Struct({
  dailySnapshotEnabled: Schema.Boolean,
  retentionCount: Schema.Int,
});
export type BackupSettings = typeof BackupSettings.Type;

export const IrisSettings = Schema.Struct({
  display: DisplaySettings,
  rotation: RotationSettings,
  backups: BackupSettings,
  updatedAt: Schema.Int,
});
export type IrisSettings = typeof IrisSettings.Type;

export const IrisSettingsPatch = Schema.Struct({
  display: Schema.optional(
    Schema.Struct({
      miniLayout: Schema.optional(MiniLayoutMode),
      quotaBarAmberPercent: Schema.optional(Schema.Number),
      quotaBarRedPercent: Schema.optional(Schema.Number),
      showListPriceEquivalents: Schema.optional(Schema.Boolean),
    }),
  ),
  rotation: Schema.optional(
    Schema.Struct({
      moveOffThresholdPercent: Schema.optional(Schema.Number),
      probeIntervalSec: Schema.optional(Schema.Int),
      autoRedeemResetCredits: Schema.optional(Schema.Boolean),
    }),
  ),
  backups: Schema.optional(
    Schema.Struct({
      dailySnapshotEnabled: Schema.optional(Schema.Boolean),
      retentionCount: Schema.optional(Schema.Int),
    }),
  ),
});
export type IrisSettingsPatch = typeof IrisSettingsPatch.Type;

export function defaultIrisSettings(updatedAt: number = 0): IrisSettings {
  return {
    display: {
      miniLayout: "fit",
      quotaBarAmberPercent: 70,
      quotaBarRedPercent: 90,
      showListPriceEquivalents: true,
    },
    rotation: {
      moveOffThresholdPercent: 95,
      probeIntervalSec: 60,
      autoRedeemResetCredits: false,
    },
    backups: {
      dailySnapshotEnabled: true,
      retentionCount: 30,
    },
    updatedAt,
  };
}
