import type { GatewaySnapshot, ProviderId } from "@lathe/iris-contract/status";
import * as DateTime from "effect/DateTime";

export interface V1Runway {
  readonly kind: "at" | "idle" | "beyondHorizon" | "resetsFirst" | "unknown" | "disabled";
  readonly at?: string;
}

export interface V1ResetCredits {
  readonly weekly: number;
  readonly usableNow: number;
  readonly fable?: number;
  readonly nextWeekly?: { readonly expiresAt?: string };
  readonly nextFable?: { readonly expiresAt?: string };
}

export interface V1Account {
  readonly name: string;
  readonly type: string;
  readonly provider: string;
  readonly current: boolean;
  readonly disabled: boolean;
  readonly util5h: number;
  readonly has5h: boolean;
  readonly reset5h?: string;
  readonly util7d: number;
  readonly has7d: boolean;
  readonly reset7d?: string;
  readonly perModel?: Readonly<Record<string, number>>;
  readonly perModelReset?: Readonly<Record<string, string>>;
  readonly credits?: boolean;
  readonly spendUsd: number;
  readonly capUsd?: number;
  readonly spendWindow?: string;
  readonly inflight: number;
  readonly coolingUntil?: string;
  readonly circuits?: ReadonlyArray<{ readonly state: string }>;
  readonly health?: { readonly state: string };
  readonly resetCredits?: V1ResetCredits;
}

export interface V1Route {
  readonly kind: string;
  readonly from: string;
  readonly to: string;
  readonly provider: string;
}

export interface V1StatusPayload {
  readonly current: string;
  readonly threshold: number;
  readonly fableThreshold: number;
  readonly inflightTotal: number;
  readonly queueDepth: number;
  readonly forecast: { readonly fleet: V1Runway };
  readonly accounts: ReadonlyArray<V1Account>;
  readonly routes: ReadonlyArray<V1Route>;
}

function isoFromMs(ms: number | undefined): string | undefined {
  if (ms === undefined) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function v1ProviderName(provider: ProviderId): string {
  switch (provider) {
    case "openai_codex":
    case "openai_api":
      return "openai";
    case "anthropic":
    case "openrouter":
    case "antigravity":
      return provider;
  }
}

export function projectSnapshotToV1Status(
  snapshot: GatewaySnapshot,
  options: { readonly threshold?: number; readonly fableThreshold?: number } = {},
): V1StatusPayload {
  const currentAccount =
    snapshot.accounts.find((account) => account.pinned) ??
    snapshot.accounts.find((account) => account.state === "live") ??
    snapshot.accounts.find((account) => account.state === "ready");

  const fleetRunway = snapshot.fleetRunway?.fleet;
  const fleet: V1Runway = fleetRunway
    ? fleetRunway.exhaustsAt !== undefined
      ? { kind: "at", at: DateTime.formatIso(DateTime.makeUnsafe(fleetRunway.exhaustsAt)) }
      : fleetRunway.exhausted
        ? { kind: "at", at: DateTime.formatIso(DateTime.makeUnsafe(snapshot.capturedAt)) }
        : { kind: "idle" }
    : { kind: "unknown" };

  const accounts: Array<V1Account> = snapshot.accounts.map((account) => {
    const win5h = account.windows.find((win) => win.key === "5h");
    const win7d = account.windows.find((win) => win.key === "7d");
    const perModel: Record<string, number> = {};
    const perModelReset: Record<string, string> = {};
    if (account.perModel) {
      for (const [modelKey, win] of Object.entries(account.perModel)) {
        perModel[modelKey] = win.utilization;
        const resetIso = isoFromMs(win.resetsAt);
        if (resetIso !== undefined) perModelReset[modelKey] = resetIso;
      }
    }
    const reset5h = isoFromMs(win5h?.resetsAt);
    const reset7d = isoFromMs(win7d?.resetsAt);
    const coolingUntil = isoFromMs(account.cooldownUntil);
    const hasCircuit =
      account.circuitOpenUntil !== undefined && account.circuitOpenUntil > snapshot.capturedAt;

    const resetCredits: V1ResetCredits | undefined = account.resetCredits
      ? {
          weekly: account.resetCredits.weekly,
          usableNow: account.resetCredits.usableNow,
          fable: account.resetCredits.fable,
          ...(account.resetCredits.nextWeekly
            ? {
                nextWeekly: {
                  expiresAt: DateTime.formatIso(
                    DateTime.makeUnsafe(account.resetCredits.nextWeekly.at),
                  ),
                },
              }
            : {}),
          ...(account.resetCredits.nextFable
            ? {
                nextFable: {
                  expiresAt: DateTime.formatIso(
                    DateTime.makeUnsafe(account.resetCredits.nextFable.at),
                  ),
                },
              }
            : {}),
        }
      : undefined;

    return {
      name: account.name,
      type: account.type === "oauth" ? "subscription" : "api",
      provider: v1ProviderName(account.provider),
      current: currentAccount?.id === account.id,
      disabled: account.disabled,
      util5h: win5h?.utilization ?? 0,
      has5h: win5h?.hasData ?? false,
      ...(reset5h !== undefined ? { reset5h } : {}),
      util7d: win7d?.utilization ?? 0,
      has7d: win7d?.hasData ?? false,
      ...(reset7d !== undefined ? { reset7d } : {}),
      ...(Object.keys(perModel).length > 0 ? { perModel } : {}),
      ...(Object.keys(perModelReset).length > 0 ? { perModelReset } : {}),
      ...(account.purchasedCredits !== undefined ? { credits: account.purchasedCredits > 0 } : {}),
      spendUsd: account.spend?.spendUsd ?? 0,
      ...(account.spend?.capUsd !== undefined ? { capUsd: account.spend.capUsd } : {}),
      ...(account.spend?.windowKey !== undefined ? { spendWindow: account.spend.windowKey } : {}),
      inflight: account.inflight,
      ...(coolingUntil !== undefined ? { coolingUntil } : {}),
      ...(hasCircuit ? { circuits: [{ state: "open" }] } : {}),
      health: { state: account.health.state },
      ...(resetCredits !== undefined ? { resetCredits } : {}),
    };
  });

  const routes: Array<V1Route> = snapshot.routes.map((route) => ({
    kind: route.kind,
    from: route.fromModel,
    to: route.toModel,
    provider: v1ProviderName(route.provider),
  }));

  return {
    current: currentAccount?.name ?? "",
    threshold: options.threshold ?? 0.9,
    fableThreshold: options.fableThreshold ?? 0.85,
    inflightTotal: snapshot.inflightTotal,
    queueDepth: 0,
    forecast: { fleet },
    accounts,
    routes,
  };
}
