import {
  type HostPressure,
  type HostPressureKind,
  type ModelSelection,
  type ServerProvider,
  type ServerSettings,
  hostPressureRanking,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  textGeneratorForSelection,
} from "@lathe/contracts";
import { resolveSelectableModel } from "./model.ts";

export const DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT =
  "Investigate the resource warning on this machine and identify what is causing it. Inspect running processes, CPU, memory, I/O, or disk usage as appropriate, explain what you found, and propose concrete remediation steps. Do not kill processes, delete files or worktrees, or restart services until I approve your plan.";

export function normalizeHostPressureDiagnosisPrompt(value: string): string {
  const trimmed = value.trim();
  return trimmed === "" || trimmed === DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT ? "" : trimmed;
}

export function effectiveHostPressureDiagnosisPrompt(configuredPrompt: string): string {
  const trimmed = configuredPrompt.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT;
}

export type HostPressureDiagnosisSettingsSlice = Pick<
  ServerSettings,
  | "hostPressureDiagnosisModelSelection"
  | "defaultModelSelection"
  | "providerInstances"
  | "projectSettingsOverrides"
  | "textGenerators"
>;

function isUsableDiagnosisProvider(
  settings: HostPressureDiagnosisSettingsSlice,
  provider: ServerProvider,
): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated" &&
    resolveProjectProviderInstanceEnabled(settings, null, provider.instanceId)
  );
}

function isModelGated(provider: ServerProvider, modelSlug: string): boolean {
  return provider.updateRequiredModels?.some((gated) => gated.slug === modelSlug) ?? false;
}

function selectableModelsForProvider(provider: ServerProvider) {
  return provider.models.filter((entry) => !isModelGated(provider, entry.slug));
}

function resolveModelOnProvider(provider: ServerProvider, requestedModel: string): string | null {
  if (provider.models.length === 0) {
    return isModelGated(provider, requestedModel) ? null : requestedModel;
  }
  const resolved = resolveSelectableModel(provider.driver, requestedModel, provider.models);
  if (resolved === null || isModelGated(provider, resolved)) return null;
  return resolved;
}

function resolveUsableDiagnosisSelection(
  settings: HostPressureDiagnosisSettingsSlice,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null,
): ModelSelection | null {
  if (selection === null) return null;
  if (textGeneratorForSelection(settings, selection.instanceId) !== undefined) return null;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined || !isUsableDiagnosisProvider(settings, provider)) return null;
  const resolvedModel = resolveModelOnProvider(provider, selection.model);
  if (resolvedModel === null) return null;
  return resolvedModel === selection.model ? selection : { ...selection, model: resolvedModel };
}

/** Shared eligibility check so Settings pickers match what Investigate will actually run. */
export function isHostPressureDiagnosisModelUsable(
  settings: HostPressureDiagnosisSettingsSlice,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): boolean {
  return resolveUsableDiagnosisSelection(settings, providers, selection) !== null;
}

/**
 * Resolves the coding-agent model for diagnosing a host pressure warning on one machine:
 * explicit diagnosis setting, then the machine's default model, then the first usable provider.
 */
export function resolveHostPressureDiagnosisModelSelection(
  settings: HostPressureDiagnosisSettingsSlice,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection | null {
  const explicit = resolveUsableDiagnosisSelection(
    settings,
    providers,
    settings.hostPressureDiagnosisModelSelection,
  );
  if (explicit !== null) return explicit;

  const defaultSelection = resolveUsableDiagnosisSelection(
    settings,
    providers,
    settings.defaultModelSelection,
  );
  if (defaultSelection !== null) return defaultSelection;

  const usable = providers.flatMap((provider) => {
    if (!isUsableDiagnosisProvider(settings, provider)) return [];
    const models = selectableModelsForProvider(provider);
    return models.length > 0 ? [{ provider, models }] : [];
  });
  const candidate =
    usable.find((entry) => entry.provider.status === "ready") ??
    usable.find((entry) => entry.provider.status === "warning") ??
    usable[0];
  if (candidate === undefined) return null;
  const model = (candidate.models.find((entry) => entry.isDefault) ?? candidate.models[0])?.slug;
  return model === undefined ? null : { instanceId: candidate.provider.instanceId, model };
}

function formatDiagnosisBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${Number(value.toFixed(decimals))} ${units[unitIndex]}`;
}

function sanitizeTelemetryLabel(value: string): string {
  return value.replaceAll(/[\r\n\t]+/g, " ").trim();
}

function describePressureKind(kind: HostPressureKind, pressure: HostPressure): string {
  switch (kind) {
    case "memory":
      return "memory pressure";
    case "disk":
      return pressure.diskFreeBytes === null
        ? "low disk space"
        : `low disk space (${formatDiagnosisBytes(pressure.diskFreeBytes)} free where Lathe keeps its data and worktrees)`;
    case "cpu":
      return "CPU overload";
    case "io":
      return "storage I/O overload";
  }
}

export function hostPressureDiagnosisThreadTitle(
  machineName: string,
  kinds: ReadonlyArray<HostPressureKind>,
): string {
  const safeMachine = sanitizeTelemetryLabel(machineName);
  const groups = new Set(kinds.map((kind) => (kind === "io" ? "cpu" : kind)));
  if (groups.size !== 1) return `Diagnose resource warning on ${safeMachine}`;
  switch ([...groups][0]!) {
    case "memory":
      return `Diagnose memory pressure on ${safeMachine}`;
    case "disk":
      return `Diagnose low disk space on ${safeMachine}`;
    default:
      return `Diagnose overload on ${safeMachine}`;
  }
}

export function buildHostPressureDiagnosisPrompt(input: {
  readonly customPrompt: string;
  readonly machineName: string;
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure;
}): string {
  const instructions = effectiveHostPressureDiagnosisPrompt(input.customPrompt);
  const activeWarnings = input.kinds.map((kind) => describePressureKind(kind, input.pressure));
  const lines: Array<string> = [
    instructions,
    "",
    "Current warning context (telemetry snapshot):",
    `- Machine: ${JSON.stringify(sanitizeTelemetryLabel(input.machineName))}`,
  ];
  if (activeWarnings.length > 0) {
    lines.push(`- Active severe warnings: ${activeWarnings.join("; ")}`);
  }
  if (input.pressure.heaviestAgents.length > 0) {
    const rankedBy = hostPressureRanking(input.pressure);
    lines.push(`- Heaviest Lathe agents (ranked by ${rankedBy}):`);
    for (const agent of input.pressure.heaviestAgents) {
      const label = agent.threadId === null ? `${agent.agent} (shared)` : agent.agent;
      const metrics = [formatDiagnosisBytes(agent.memoryBytes)];
      if (agent.cpuCores !== null) {
        metrics.push(`${agent.cpuCores} ${agent.cpuCores === 1 ? "core" : "cores"}`);
      }
      const idSuffix = agent.threadId !== null ? `, thread ${agent.threadId}` : "";
      lines.push(`  - ${sanitizeTelemetryLabel(label)} (${metrics.join(", ")}${idSuffix})`);
    }
  }
  return lines.join("\n");
}
