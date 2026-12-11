import { Switch } from "@base-ui/react/switch";
import { useAtomValue } from "@effect/atom-react";
import type { BackupSnapshotManifest, LegacyImportPreview } from "@lathe/iris-contract/backup";
import type { IrisSettingsPatch, MiniLayoutMode } from "@lathe/iris-contract/settings";
import { useEffect, useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { formatBytes, formatRelativeAge } from "../lib/format.ts";
import { gatewaySnapshotAtom, irisSettingsAtom } from "../state/gatewayAtoms.ts";

interface SettingsViewProps {
  readonly rpc: IrisRpcClient;
  readonly onNotify: (message: string) => void;
}

const PROBE_INTERVALS: ReadonlyArray<{ readonly sec: number; readonly label: string }> = [
  { sec: 30, label: "30 s" },
  { sec: 60, label: "60 s" },
  { sec: 300, label: "5 m" },
];

const MINI_MODES: ReadonlyArray<{ readonly mode: MiniLayoutMode; readonly label: string }> = [
  { mode: "docked", label: "Docked" },
  { mode: "narrow", label: "Narrow" },
  { mode: "fit", label: "Fit to window" },
];

function reasonLabel(reason: BackupSnapshotManifest["reason"]): string | null {
  if (!reason) return null;
  switch (reason) {
    case "manual":
      return "manual";
    case "scheduled":
      return "scheduled";
    case "pre_restore":
      return "pre-restore";
    case "pre_import":
      return "pre-import";
  }
}

export function SettingsView({ rpc, onNotify }: SettingsViewProps) {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const settings = useAtomValue(irisSettingsAtom);
  const [renderedAtMs] = useState(() => Date.now());
  const [savingKey, setSavingKey] = useState<string | null>(null);

  const [amberDraft, setAmberDraft] = useState<string | null>(null);
  const [redDraft, setRedDraft] = useState<string | null>(null);
  const [moveOffDraft, setMoveOffDraft] = useState<string | null>(null);

  const [snapshots, setSnapshots] = useState<ReadonlyArray<BackupSnapshotManifest>>([]);
  const [loadingSnapshots, setLoadingSnapshots] = useState(true);
  const [confirmRestoreKey, setConfirmRestoreKey] = useState<string | null>(null);

  const [configJsonText, setConfigJsonText] = useState<string | null>(null);
  const [stateJsonText, setStateJsonText] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<LegacyImportPreview | null>(null);
  const [importBusy, setImportBusy] = useState(false);

  const loadSnapshots = async () => {
    setLoadingSnapshots(true);
    try {
      const list = await rpc.listBackupSnapshots();
      setSnapshots(list);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to list snapshots");
    } finally {
      setLoadingSnapshots(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void rpc
      .listBackupSnapshots()
      .then((list) => {
        if (!cancelled) {
          setSnapshots(list);
          setLoadingSnapshots(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadingSnapshots(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  const patchSettings = async (key: string, patch: IrisSettingsPatch, message: string) => {
    setSavingKey(key);
    try {
      await rpc.updateSettings(patch);
      onNotify(message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to save setting");
    } finally {
      setSavingKey(null);
    }
  };

  const commitBarThresholds = () => {
    const amber = Number(amberDraft ?? settings.display.quotaBarAmberPercent);
    const red = Number(redDraft ?? settings.display.quotaBarRedPercent);
    setAmberDraft(null);
    setRedDraft(null);
    if (
      !Number.isFinite(amber) ||
      !Number.isFinite(red) ||
      amber <= 0 ||
      red <= amber ||
      red > 100
    ) {
      onNotify("Amber threshold must be lower than red threshold (1–100%)");
      return;
    }
    if (
      amber === settings.display.quotaBarAmberPercent &&
      red === settings.display.quotaBarRedPercent
    ) {
      return;
    }
    void patchSettings(
      "thresholds",
      { display: { quotaBarAmberPercent: amber, quotaBarRedPercent: red } },
      `Quota bar thresholds updated (${amber}% / ${red}%)`,
    );
  };

  const commitMoveOffThreshold = () => {
    const moveOff = Number(moveOffDraft ?? settings.rotation.moveOffThresholdPercent);
    setMoveOffDraft(null);
    if (!Number.isFinite(moveOff) || moveOff < 50 || moveOff > 100) {
      onNotify("Move-off threshold must be between 50% and 100%");
      return;
    }
    if (moveOff === settings.rotation.moveOffThresholdPercent) return;
    void patchSettings(
      "moveOff",
      { rotation: { moveOffThresholdPercent: moveOff } },
      `Account rotation threshold set to ${moveOff}%`,
    );
  };

  const takeSnapshotNow = async () => {
    setSavingKey("snapshot");
    try {
      const manifest = await rpc.createBackupSnapshot();
      onNotify(`Snapshot saved (${formatBytes(manifest.sizeBytes)})`);
      await loadSnapshots();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Snapshot failed");
    } finally {
      setSavingKey(null);
    }
  };

  const restoreSnapshot = async (key: string) => {
    setSavingKey(`restore:${key}`);
    try {
      const result = await rpc.restoreBackupSnapshot(key);
      setConfirmRestoreKey(null);
      onNotify(
        `Restored ${result.accountCount} accounts & ${result.routeCount} routes. Undo snapshot saved.`,
      );
      await loadSnapshots();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Restore failed");
    } finally {
      setSavingKey(null);
    }
  };

  const runPreviewImport = async (configJson: string, stateJson?: string) => {
    setImportBusy(true);
    try {
      const preview = await rpc.previewLegacyImport({
        configJson,
        ...(stateJson !== undefined ? { stateJson } : {}),
      });
      setImportPreview(preview);
    } catch (err) {
      setImportPreview(null);
      onNotify(err instanceof Error ? err.message : "Failed to parse legacy config");
    } finally {
      setImportBusy(false);
    }
  };

  const handleConfigFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setConfigJsonText(text);
    await runPreviewImport(text, stateJsonText ?? undefined);
  };

  const handleStateFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setStateJsonText(text);
    if (configJsonText) {
      await runPreviewImport(configJsonText, text);
    }
  };

  const applyLegacyImport = async () => {
    if (!configJsonText) return;
    setImportBusy(true);
    try {
      const res = await rpc.importLegacyState({
        configJson: configJsonText,
        ...(stateJsonText ? { stateJson: stateJsonText } : {}),
      });
      onNotify(
        `Imported ${res.accountsImported} accounts and ${res.routesImported} routes${
          res.preImportSnapshot ? " (pre-import backup saved)" : ""
        }`,
      );
      setImportPreview(null);
      setConfigJsonText(null);
      setStateJsonText(null);
      await loadSnapshots();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Import failed");
    } finally {
      setImportBusy(false);
    }
  };

  const nowMs = snapshot?.capturedAt ?? renderedAtMs;
  const latestKeyVersion = snapshots[0]?.keyVersion;

  return (
    <div className="flex flex-col gap-[22px]">
      {/* Display */}
      <section>
        <div className="border-b border-[var(--line)] pb-1.5">
          <h2 className="m-0 text-[14.5px] font-semibold">Display</h2>
        </div>

        <div className="flex flex-wrap items-center gap-4 border-b border-[var(--line)] py-2.5">
          <div className="min-w-[200px] flex-1">
            <div className="font-medium">Mini window layout</div>
            <div className="text-[12.5px] text-[var(--fg-soft)]">
              Docked shows 5h and 7d bars. Narrow shows each account&apos;s fullest window. Fit
              picks one by window width.
            </div>
          </div>
          <span className="iris-seg" role="group" aria-label="Mini window layout">
            {MINI_MODES.map(({ mode, label }) => (
              <button
                key={mode}
                type="button"
                className="iris-seg-btn"
                data-active={settings.display.miniLayout === mode}
                disabled={savingKey === "miniLayout"}
                onClick={() =>
                  void patchSettings(
                    "miniLayout",
                    { display: { miniLayout: mode } },
                    `/mini layout set to ${label}`,
                  )
                }
              >
                {label}
              </button>
            ))}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-4 border-b border-[var(--line)] py-2.5">
          <div className="min-w-[200px] flex-1">
            <div className="font-medium">Quota bar colors</div>
            <div className="text-[12.5px] text-[var(--fg-soft)]">
              Bars turn amber, then red, at these levels.
            </div>
          </div>
          <div className="flex items-center gap-1.5 text-[12.5px] whitespace-nowrap">
            <span className="text-[var(--fg-soft)]">Amber at</span>
            <input
              type="number"
              aria-label="Amber threshold percent"
              min={1}
              max={99}
              className="iris-input iris-num w-16 text-right"
              value={amberDraft ?? String(settings.display.quotaBarAmberPercent)}
              onChange={(event) => setAmberDraft(event.target.value)}
              onBlur={commitBarThresholds}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitBarThresholds();
              }}
            />
            <span className="text-[var(--fg-soft)]">% · red at</span>
            <input
              type="number"
              aria-label="Red threshold percent"
              min={2}
              max={100}
              className="iris-input iris-num w-16 text-right"
              value={redDraft ?? String(settings.display.quotaBarRedPercent)}
              onChange={(event) => setRedDraft(event.target.value)}
              onBlur={commitBarThresholds}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitBarThresholds();
              }}
            />
            <span className="text-[var(--fg-soft)]">%</span>
          </div>
        </div>

        <div className="flex items-center gap-4 border-b border-[var(--line)] py-2.5">
          <div className="min-w-0 flex-1">
            <div className="font-medium">Cost display</div>
            <div className="text-[12.5px] text-[var(--fg-soft)]">
              Show list-price equivalents for subscription accounts beside billed spend.
            </div>
          </div>
          <Switch.Root
            aria-label="Show list-price equivalents"
            checked={settings.display.showListPriceEquivalents}
            disabled={savingKey === "costDisplay"}
            className="iris-switch"
            onCheckedChange={(checked) =>
              void patchSettings(
                "costDisplay",
                { display: { showListPriceEquivalents: checked } },
                checked ? "List-price equivalents shown" : "List-price equivalents hidden",
              )
            }
          >
            <Switch.Thumb className="iris-switch-thumb" />
          </Switch.Root>
        </div>
      </section>

      {/* Rotation */}
      <section>
        <div className="flex items-center gap-2.5 border-b border-[var(--line)] pb-1.5">
          <h2 className="m-0 text-[14.5px] font-semibold">Rotation</h2>
          <span className="text-[12.5px] text-[var(--fg-soft)]">
            How Iris picks the next account
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-4 border-b border-[var(--line)] py-2.5">
          <div className="min-w-[200px] flex-1">
            <div className="font-medium">Move off an account at</div>
            <div className="text-[12.5px] text-[var(--fg-soft)]">
              Stop sending new requests when any window passes this level.
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="number"
              aria-label="Move off threshold percent"
              min={50}
              max={100}
              className="iris-input iris-num w-16 text-right"
              value={moveOffDraft ?? String(settings.rotation.moveOffThresholdPercent)}
              onChange={(event) => setMoveOffDraft(event.target.value)}
              onBlur={commitMoveOffThreshold}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitMoveOffThreshold();
              }}
            />
            <span className="text-[var(--fg-soft)]">%</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4 border-b border-[var(--line)] py-2.5">
          <div className="min-w-[200px] flex-1">
            <div className="font-medium">Check quotas every</div>
            <div className="text-[12.5px] text-[var(--fg-soft)]">
              How often Iris asks each provider for current usage while traffic is active.
            </div>
          </div>
          <span className="iris-seg" role="group" aria-label="Quota check interval">
            {PROBE_INTERVALS.map(({ sec, label }) => (
              <button
                key={sec}
                type="button"
                className="iris-seg-btn"
                data-active={settings.rotation.probeIntervalSec === sec}
                disabled={savingKey === "probeInterval"}
                onClick={() =>
                  void patchSettings(
                    "probeInterval",
                    { rotation: { probeIntervalSec: sec } },
                    `Quota probe interval set to ${label}`,
                  )
                }
              >
                {label}
              </button>
            ))}
          </span>
        </div>

        <div className="flex items-center gap-4 border-b border-[var(--line)] py-2.5">
          <div className="min-w-0 flex-1">
            <div className="font-medium">Redeem banked resets automatically</div>
            <div className="text-[12.5px] text-[var(--fg-soft)]">
              Use a weekly reset when an account&apos;s 7 day window is full and no other account is
              ready.
            </div>
          </div>
          <Switch.Root
            aria-label="Redeem banked resets automatically"
            checked={settings.rotation.autoRedeemResetCredits}
            disabled={savingKey === "autoRedeem"}
            className="iris-switch"
            onCheckedChange={(checked) =>
              void patchSettings(
                "autoRedeem",
                { rotation: { autoRedeemResetCredits: checked } },
                checked
                  ? "Automatic reset credit redemption enabled"
                  : "Automatic reset credit redemption disabled",
              )
            }
          >
            <Switch.Thumb className="iris-switch-thumb" />
          </Switch.Root>
        </div>
      </section>

      {/* Backups */}
      <section>
        <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--line)] pb-1.5">
          <h2 className="m-0 text-[14.5px] font-semibold">Backups</h2>
          <span className="text-[12.5px] text-[var(--fg-soft)]">
            Encrypted snapshots in R2
            {latestKeyVersion !== undefined ? ` · key version ${latestKeyVersion}` : ""}
          </span>
          <div className="ml-auto">
            <button
              type="button"
              className="iris-btn iris-btn-primary"
              disabled={savingKey === "snapshot"}
              onClick={() => void takeSnapshotNow()}
            >
              {savingKey === "snapshot" ? "Taking snapshot…" : "Snapshot now"}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-4 border-b border-[var(--line)] py-2.5">
          <div className="min-w-0 flex-1">
            <div className="font-medium">Daily snapshot</div>
            <div className="text-[12.5px] text-[var(--fg-soft)]">
              Taken automatically. The last {settings.backups.retentionCount} snapshots are kept.
            </div>
          </div>
          <Switch.Root
            aria-label="Daily snapshot"
            checked={settings.backups.dailySnapshotEnabled}
            disabled={savingKey === "dailyBackup"}
            className="iris-switch"
            onCheckedChange={(checked) =>
              void patchSettings(
                "dailyBackup",
                { backups: { dailySnapshotEnabled: checked } },
                checked ? "Daily snapshots enabled" : "Daily snapshots paused",
              )
            }
          >
            <Switch.Thumb className="iris-switch-thumb" />
          </Switch.Root>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr className="text-left text-[12px] font-medium text-[var(--fg-faint)]">
                <th className="py-1.5 pr-2 font-medium">Taken</th>
                <th className="px-2 py-1.5 text-right font-medium">Accounts</th>
                <th className="px-2 py-1.5 text-right font-medium">Routes</th>
                <th className="px-2 py-1.5 text-right font-medium">Size</th>
                <th className="px-2 py-1.5 text-right font-medium">Key</th>
                <th className="py-1.5 pl-2 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {snapshots.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="border-b border-[var(--line)] py-4 text-center text-[var(--fg-faint)]"
                  >
                    {loadingSnapshots ? "Loading snapshots…" : "No backups stored in R2 yet."}
                  </td>
                </tr>
              ) : (
                snapshots.map((snap) => {
                  const reason = reasonLabel(snap.reason);
                  const isConfirming = confirmRestoreKey === snap.key;
                  const isRestoring = savingKey === `restore:${snap.key}`;

                  return (
                    <tr key={snap.key} className="border-b border-[var(--line)]">
                      <td className="py-2 pr-2 whitespace-nowrap">
                        <span>{formatRelativeAge(snap.createdAt, nowMs)}</span>
                        {reason ? <span className="iris-tag ml-1.5">{reason}</span> : null}
                      </td>
                      <td className="iris-num px-2 py-2 text-right">{snap.accountCount}</td>
                      <td className="iris-num px-2 py-2 text-right">{snap.routeCount}</td>
                      <td className="iris-num px-2 py-2 text-right whitespace-nowrap">
                        {formatBytes(snap.sizeBytes)}
                      </td>
                      <td className="px-2 py-2 text-right text-[var(--fg-soft)]">
                        v{snap.keyVersion}
                      </td>
                      <td className="py-2 pl-2 text-right whitespace-nowrap">
                        {isConfirming ? (
                          <span className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              className="iris-btn iris-btn-primary"
                              disabled={isRestoring}
                              onClick={() => void restoreSnapshot(snap.key)}
                            >
                              {isRestoring ? "Restoring…" : "Confirm restore"}
                            </button>
                            <button
                              type="button"
                              className="iris-btn iris-btn-ghost"
                              disabled={isRestoring}
                              onClick={() => setConfirmRestoreKey(null)}
                            >
                              Cancel
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="iris-btn"
                            onClick={() => setConfirmRestoreKey(snap.key)}
                          >
                            Restore
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div className="mt-2 text-[12.5px] text-[var(--fg-faint)]">
          Restoring replaces accounts, routes and settings. Iris takes a{" "}
          <span className="iris-mono">pre-restore</span> snapshot of the current state first, so you
          can undo it.
        </div>
      </section>

      {/* Legacy Import */}
      <section>
        <div className="border-b border-[var(--line)] pb-1.5">
          <h2 className="m-0 text-[14.5px] font-semibold">Import</h2>
        </div>

        <div className="flex flex-wrap items-center gap-4 border-b border-[var(--line)] py-2.5">
          <div className="min-w-[200px] flex-1">
            <div className="font-medium">Legacy Go gateway (Iris v1) config</div>
            <div className="text-[12.5px] text-[var(--fg-soft)]">
              Bring accounts, routes and caps across from the Go gateway (Iris v1){" "}
              <span className="iris-mono">config.json</span> (and optional{" "}
              <span className="iris-mono">state.json</span>). You review every change before it
              applies.
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="iris-btn cursor-pointer">
              {configJsonText ? "Change config.json…" : "Choose config.json…"}
              <input
                type="file"
                accept=".json,application/json"
                className="sr-only"
                onChange={(event) => void handleConfigFile(event.target.files?.[0])}
              />
            </label>
            <label className="iris-btn cursor-pointer">
              {stateJsonText ? "state.json loaded" : "+ Optional state.json"}
              <input
                type="file"
                accept=".json,application/json"
                className="sr-only"
                onChange={(event) => void handleStateFile(event.target.files?.[0])}
              />
            </label>
          </div>
        </div>

        {importPreview ? (
          <div className="mt-3 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-semibold">Import preview</div>
                <div className="text-[12.5px] text-[var(--fg-soft)]">
                  {importPreview.accounts.length} accounts · {importPreview.routes.length} routes ·{" "}
                  {importPreview.quotaStatesCount} quota states · {importPreview.spendEntriesCount}{" "}
                  spend entries
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="iris-btn iris-btn-ghost"
                  onClick={() => {
                    setImportPreview(null);
                    setConfigJsonText(null);
                    setStateJsonText(null);
                  }}
                >
                  Discard
                </button>
                <button
                  type="button"
                  className="iris-btn iris-btn-primary"
                  disabled={importBusy}
                  onClick={() => void applyLegacyImport()}
                >
                  {importBusy ? "Importing…" : "Apply import"}
                </button>
              </div>
            </div>

            {importPreview.warnings.length > 0 ? (
              <div className="mt-2.5 rounded-md bg-[var(--warning-surface)] px-3 py-2 text-[12.5px] text-[var(--warning)]">
                {importPreview.warnings.map((w) => (
                  <div key={w}>{w}</div>
                ))}
              </div>
            ) : null}

            {importPreview.accounts.length > 0 ? (
              <div className="mt-3">
                <div className="mb-1 text-[12px] font-medium text-[var(--fg-faint)]">Accounts</div>
                <div className="divide-y divide-[var(--line)] text-[12.5px]">
                  {importPreview.accounts.map((acc) => (
                    <div key={acc.name} className="flex items-center justify-between py-1">
                      <span className="iris-mono">
                        {acc.name}{" "}
                        <span className="text-[var(--fg-soft)]">
                          ({acc.provider} · {acc.type})
                        </span>
                      </span>
                      <span className="iris-tag">{acc.action}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {importPreview.routes.length > 0 ? (
              <div className="mt-3">
                <div className="mb-1 text-[12px] font-medium text-[var(--fg-faint)]">Routes</div>
                <div className="divide-y divide-[var(--line)] text-[12.5px]">
                  {importPreview.routes.map((route) => (
                    <div
                      key={`${route.kind}:${route.fromModel}`}
                      className="flex items-center justify-between py-1"
                    >
                      <span className="iris-mono">
                        [{route.kind}] {route.fromModel} → {route.toModel}
                      </span>
                      <span className="iris-tag">{route.action}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
