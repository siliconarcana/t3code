import { useGT } from "gt-react-native";
import type { EnvironmentId, ServerSettings, ServerSettingsPatch } from "@lathe/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@lathe/client-runtime/state/runtime";
import * as Equal from "effect/Equal";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function writeWasDropped(value: unknown, before: unknown, saved: unknown): boolean {
  if (value === undefined) return false;
  if (value === null) return before != null && Equal.equals(saved, before);
  if (isPlainObject(value) && !Array.isArray(before) && !Array.isArray(saved)) {
    const field = (source: unknown, key: string) =>
      isPlainObject(source) ? source[key] : undefined;
    return Object.entries(value).some(([key, next]) =>
      writeWasDropped(next, field(before, key), field(saved, key)),
    );
  }
  const unchanged =
    typeof value === "string" && typeof before === "string"
      ? value.trim() === before
      : Equal.equals(value, before);
  return !unchanged && Equal.equals(saved, before);
}

/** Older servers silently strip unknown keys from a settings patch; detect them from the returned snapshot. */
export function droppedMobileSettingsKeys(
  patch: ServerSettingsPatch,
  before: ServerSettings | undefined,
  saved: ServerSettings | undefined,
): ReadonlyArray<string> {
  if (before === undefined || saved === undefined) return [];
  return Object.entries(patch).flatMap(([key, value]) =>
    writeWasDropped(value, before[key as keyof ServerSettings], saved[key as keyof ServerSettings])
      ? [key]
      : [],
  );
}

export function useSettingsWriter() {
  const gt = useGT();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });

  return async (
    targets: readonly ScopedMobileSettingsTarget[],
    writes: readonly {
      readonly environmentId: EnvironmentId;
      readonly patch: ServerSettingsPatch;
    }[],
  ) => {
    const outcomes = await Promise.all(
      writes.map(async (entry) => {
        const target = targets.find(
          (candidate) => candidate.environment.environmentId === entry.environmentId,
        );
        const label = target?.environment.label ?? entry.environmentId;
        const result = await updateSettings({
          environmentId: entry.environmentId,
          input: { patch: entry.patch },
        });
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) return null;
          const error = squashAtomCommandFailure(result);
          return gt`${{ environment: label }}: ${{ error: error instanceof Error ? error.message : String(error) }}`;
        }
        const dropped = droppedMobileSettingsKeys(
          entry.patch,
          target?.environment.serverConfig.settings,
          result.value,
        );
        if (dropped.length > 0) {
          return gt`${{ environment: label }}: Update Lathe on this environment to save this setting.`;
        }
        return null;
      }),
    );
    const failures = outcomes.filter((outcome) => outcome !== null);
    if (failures.length > 0) {
      Dialog.alert(gt`Could not save settings`, failures.join("\n\n"));
    }
  };
}
