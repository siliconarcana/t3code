import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ServerConfig,
  type ServerProvider,
} from "@lathe/contracts";
import { Atom } from "effect/reactivity";

import { supportsSnoozeReminder } from "./threadSettled.ts";

export type ThreadListProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "enabled" | "displayName" | "accentColor" | "iconUrl"
>;

interface ListEnvironment {
  readonly config: ServerConfig;
  readonly isConnected: boolean;
  readonly providers: ReadonlyArray<ThreadListProvider>;
  readonly machineKind: EnvironmentMachineKind;
  readonly threadAutoSettleOptOut: boolean;
  readonly snoozePresets: ServerConfig["settings"]["snoozePresets"];
  // Fork: snooze reminders, dependencies, highlights, continuation.
  readonly snoozeReminder: boolean;
  readonly dependencies: boolean;
  readonly highlight: boolean;
  // What `canContinueThread` reads; only `continuationKey` decides whether the list republishes.
  readonly continuation: {
    readonly settings: ServerConfig["settings"];
    readonly environment: { readonly capabilities: ServerConfig["environment"]["capabilities"] };
  };
  readonly continuationKey: string;
}

/** Every thread history access value `canContinueThread` can resolve to, as one string. */
function threadHistoryAccessKey(settings: ServerConfig["settings"]): string {
  const overrides = Object.entries(settings.projectSettingsOverrides ?? {})
    .flatMap(([projectId, override]) =>
      override?.agentThreadHistoryAccess === undefined
        ? []
        : [`${projectId}=${override.agentThreadHistoryAccess}`],
    )
    .join(",");
  return `${settings.agentThreadHistoryAccess}|${overrides}`;
}

function sameProviders(
  left: ReadonlyArray<ThreadListProvider>,
  right: ReadonlyArray<ThreadListProvider>,
) {
  return (
    left.length === right.length &&
    left.every((provider, index) => {
      const other = right[index]!;
      return (
        provider.instanceId === other.instanceId &&
        provider.driver === other.driver &&
        provider.enabled === other.enabled &&
        provider.displayName === other.displayName &&
        provider.accentColor === other.accentColor &&
        provider.iconUrl === other.iconUrl
      );
    })
  );
}

function sameSnoozePresets(
  left: ListEnvironment["snoozePresets"],
  right: ListEnvironment["snoozePresets"],
) {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((preset, index) => {
    const other = right[index]!;
    if (preset.kind === "after") {
      return other.kind === "after" && preset.minutes === other.minutes;
    }
    return other.kind === "at" && preset.day === other.day && preset.time === other.time;
  });
}

function sameMap<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>) {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (!right.has(key) || right.get(key) !== value) return false;
  }
  return true;
}

function sameSet<T>(left: ReadonlySet<T>, right: ReadonlySet<T>) {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function selectEnvironment(
  config: ServerConfig,
  isConnected: boolean,
  prior: ListEnvironment | undefined,
): ListEnvironment {
  if (prior !== undefined && prior.config === config) {
    return prior.isConnected === isConnected ? prior : { ...prior, isConnected };
  }
  const providers =
    prior !== undefined && sameProviders(prior.providers, config.providers)
      ? prior.providers
      : config.providers.map(
          ({ instanceId, driver, enabled, displayName, accentColor, iconUrl }) => ({
            instanceId,
            driver,
            enabled,
            displayName,
            accentColor,
            iconUrl,
          }),
        );
  const machineKind = resolveEnvironmentMachineKind(config);
  const threadAutoSettleOptOut = config.environment.capabilities.threadAutoSettleOptOut === true;
  const snoozePresets =
    prior !== undefined && sameSnoozePresets(prior.snoozePresets, config.settings.snoozePresets)
      ? prior.snoozePresets
      : config.settings.snoozePresets;
  return {
    config,
    isConnected,
    providers,
    machineKind,
    threadAutoSettleOptOut,
    snoozePresets,
    snoozeReminder: supportsSnoozeReminder(config.environment.capabilities),
    dependencies: config.environment.capabilities.threadDependencies === true,
    highlight: config.environment.capabilities.threadHighlight === true,
    continuation: {
      settings: config.settings,
      environment: { capabilities: config.environment.capabilities },
    },
    continuationKey: threadHistoryAccessKey(config.settings),
  };
}

interface ThreadListEnvironments {
  readonly providersByEnvironmentId: Map<EnvironmentId, ReadonlyArray<ThreadListProvider>>;
  readonly machineByEnvironmentId: Map<EnvironmentId, EnvironmentMachineKind>;
  readonly settlementEnvironmentIds: Set<EnvironmentId>;
  readonly snoozeEnvironmentIds: Set<EnvironmentId>;
  readonly pinningEnvironmentIds: Set<EnvironmentId>;
  readonly autoSettleOptOutEnvironmentIds: Set<EnvironmentId>;
  readonly pinReorderEnvironmentIds: Set<EnvironmentId>;
  readonly activeReorderEnvironmentIds: Set<EnvironmentId>;
  readonly titleRegenerationEnvironmentIds: Set<EnvironmentId>;
  readonly snoozePresetsByEnvironmentId: Map<EnvironmentId, ListEnvironment["snoozePresets"]>;
  readonly snoozeReminderEnvironmentIds: Set<EnvironmentId>;
  readonly dependencyEnvironmentIds: Set<EnvironmentId>;
  readonly highlightEnvironmentIds: Set<EnvironmentId>;
  /** Feeds `canContinueThread` from @lathe/shared/threadContextReference. */
  readonly continuationServerByEnvironmentId: Map<EnvironmentId, ListEnvironment["continuation"]>;
}

function collectEnvironments(
  environments: ReadonlyMap<EnvironmentId, ListEnvironment>,
  previous?: ThreadListEnvironments,
): ThreadListEnvironments {
  const nextProvidersByEnvironmentId = new Map<EnvironmentId, ReadonlyArray<ThreadListProvider>>();
  const nextMachineByEnvironmentId = new Map<EnvironmentId, EnvironmentMachineKind>();
  // Every protocol-2 server supports these thread actions; they only wait for its config.
  const nextLoadedEnvironmentIds = new Set<EnvironmentId>();
  const nextAutoSettleOptOutEnvironmentIds = new Set<EnvironmentId>();
  const nextReorderableEnvironmentIds = new Set<EnvironmentId>();
  const nextSnoozePresetsByEnvironmentId = new Map<
    EnvironmentId,
    ListEnvironment["snoozePresets"]
  >();
  const nextSnoozeReminderEnvironmentIds = new Set<EnvironmentId>();
  const nextDependencyEnvironmentIds = new Set<EnvironmentId>();
  const nextHighlightEnvironmentIds = new Set<EnvironmentId>();
  const nextContinuationServerByEnvironmentId = new Map<
    EnvironmentId,
    ListEnvironment["continuation"]
  >();
  for (const [
    id,
    {
      providers,
      machineKind,
      threadAutoSettleOptOut,
      isConnected,
      snoozePresets,
      snoozeReminder,
      dependencies,
      highlight,
      continuation,
    },
  ] of environments) {
    nextProvidersByEnvironmentId.set(id, providers);
    nextSnoozePresetsByEnvironmentId.set(id, snoozePresets);
    nextMachineByEnvironmentId.set(id, machineKind);
    nextLoadedEnvironmentIds.add(id);
    if (threadAutoSettleOptOut) nextAutoSettleOptOutEnvironmentIds.add(id);
    if (isConnected) nextReorderableEnvironmentIds.add(id);
    if (snoozeReminder) nextSnoozeReminderEnvironmentIds.add(id);
    if (dependencies) nextDependencyEnvironmentIds.add(id);
    if (highlight) nextHighlightEnvironmentIds.add(id);
    nextContinuationServerByEnvironmentId.set(id, continuation);
  }
  const providersByEnvironmentId =
    previous !== undefined &&
    sameMap(previous.providersByEnvironmentId, nextProvidersByEnvironmentId)
      ? previous.providersByEnvironmentId
      : nextProvidersByEnvironmentId;
  const machineByEnvironmentId =
    previous !== undefined && sameMap(previous.machineByEnvironmentId, nextMachineByEnvironmentId)
      ? previous.machineByEnvironmentId
      : nextMachineByEnvironmentId;
  const loadedEnvironmentIds =
    previous !== undefined && sameSet(previous.settlementEnvironmentIds, nextLoadedEnvironmentIds)
      ? previous.settlementEnvironmentIds
      : nextLoadedEnvironmentIds;
  const autoSettleOptOutEnvironmentIds =
    previous !== undefined &&
    sameSet(previous.autoSettleOptOutEnvironmentIds, nextAutoSettleOptOutEnvironmentIds)
      ? previous.autoSettleOptOutEnvironmentIds
      : nextAutoSettleOptOutEnvironmentIds;
  const reorderableEnvironmentIds =
    previous !== undefined &&
    sameSet(previous.pinReorderEnvironmentIds, nextReorderableEnvironmentIds)
      ? previous.pinReorderEnvironmentIds
      : nextReorderableEnvironmentIds;
  const snoozePresetsByEnvironmentId =
    previous !== undefined &&
    sameMap(previous.snoozePresetsByEnvironmentId, nextSnoozePresetsByEnvironmentId)
      ? previous.snoozePresetsByEnvironmentId
      : nextSnoozePresetsByEnvironmentId;
  const snoozeReminderEnvironmentIds =
    previous !== undefined &&
    sameSet(previous.snoozeReminderEnvironmentIds, nextSnoozeReminderEnvironmentIds)
      ? previous.snoozeReminderEnvironmentIds
      : nextSnoozeReminderEnvironmentIds;
  const dependencyEnvironmentIds =
    previous !== undefined &&
    sameSet(previous.dependencyEnvironmentIds, nextDependencyEnvironmentIds)
      ? previous.dependencyEnvironmentIds
      : nextDependencyEnvironmentIds;
  const highlightEnvironmentIds =
    previous !== undefined && sameSet(previous.highlightEnvironmentIds, nextHighlightEnvironmentIds)
      ? previous.highlightEnvironmentIds
      : nextHighlightEnvironmentIds;
  const continuationServerByEnvironmentId =
    previous !== undefined &&
    sameMap(previous.continuationServerByEnvironmentId, nextContinuationServerByEnvironmentId)
      ? previous.continuationServerByEnvironmentId
      : nextContinuationServerByEnvironmentId;
  if (
    previous !== undefined &&
    providersByEnvironmentId === previous.providersByEnvironmentId &&
    machineByEnvironmentId === previous.machineByEnvironmentId &&
    loadedEnvironmentIds === previous.settlementEnvironmentIds &&
    autoSettleOptOutEnvironmentIds === previous.autoSettleOptOutEnvironmentIds &&
    reorderableEnvironmentIds === previous.pinReorderEnvironmentIds &&
    snoozePresetsByEnvironmentId === previous.snoozePresetsByEnvironmentId &&
    snoozeReminderEnvironmentIds === previous.snoozeReminderEnvironmentIds &&
    dependencyEnvironmentIds === previous.dependencyEnvironmentIds &&
    highlightEnvironmentIds === previous.highlightEnvironmentIds &&
    continuationServerByEnvironmentId === previous.continuationServerByEnvironmentId
  ) {
    return previous;
  }
  return {
    providersByEnvironmentId,
    machineByEnvironmentId,
    settlementEnvironmentIds: loadedEnvironmentIds,
    snoozeEnvironmentIds: loadedEnvironmentIds,
    pinningEnvironmentIds: loadedEnvironmentIds,
    autoSettleOptOutEnvironmentIds,
    pinReorderEnvironmentIds: reorderableEnvironmentIds,
    activeReorderEnvironmentIds: reorderableEnvironmentIds,
    titleRegenerationEnvironmentIds: loadedEnvironmentIds,
    snoozePresetsByEnvironmentId,
    snoozeReminderEnvironmentIds,
    dependencyEnvironmentIds,
    highlightEnvironmentIds,
    continuationServerByEnvironmentId,
  };
}

export function createThreadListEnvironmentsAtom(
  configsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
  connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>,
) {
  let previous = new Map<EnvironmentId, ListEnvironment>();
  let result = collectEnvironments(previous);
  return Atom.make((get) => {
    const configs = get(configsAtom);
    const connectedEnvironmentIds = new Set(get(connectedEnvironmentIdsAtom));
    const next = new Map<EnvironmentId, ListEnvironment>();
    let changed = configs.size !== previous.size;
    for (const [id, config] of configs) {
      const prior = previous.get(id);
      const selected = selectEnvironment(config, connectedEnvironmentIds.has(id), prior);
      const unchanged =
        prior !== undefined &&
        prior.providers === selected.providers &&
        prior.machineKind === selected.machineKind &&
        prior.isConnected === selected.isConnected &&
        prior.snoozePresets === selected.snoozePresets &&
        prior.threadAutoSettleOptOut === selected.threadAutoSettleOptOut &&
        prior.snoozeReminder === selected.snoozeReminder &&
        prior.dependencies === selected.dependencies &&
        prior.highlight === selected.highlight &&
        prior.continuationKey === selected.continuationKey;
      next.set(id, selected);
      if (!unchanged) changed = true;
    }
    previous = next;
    if (changed) {
      result = collectEnvironments(next, result);
    }
    return result;
  }).pipe(Atom.withLabel("thread-list-environments"));
}
