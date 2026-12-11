import type { GatewayDelta, LogEntrySummary } from "@lathe/iris-contract/events";
import { defaultIrisSettings, type IrisSettings } from "@lathe/iris-contract/settings";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";
import * as Atom from "effect/reactivity/Atom";

export type GatewayConnectionStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export const MAX_RECENT_LOGS = 200;

export const gatewayConnectionStatusAtom = Atom.keepAlive(
  Atom.make<GatewayConnectionStatus>("disconnected"),
);

export const gatewaySnapshotAtom = Atom.keepAlive(Atom.make<GatewaySnapshot | null>(null));

export const recentLogsAtom = Atom.keepAlive(Atom.make<ReadonlyArray<LogEntrySummary>>([]));

export const inflightTotalAtom = Atom.make((get) => get(gatewaySnapshotAtom)?.inflightTotal ?? 0);

export const accountsCountAtom = Atom.make((get) => get(gatewaySnapshotAtom)?.accounts.length ?? 0);

export const irisSettingsAtom = Atom.make<IrisSettings>(
  (get) => get(gatewaySnapshotAtom)?.settings ?? defaultIrisSettings(),
);

export const attentionAccountsAtom = Atom.make((get) =>
  (get(gatewaySnapshotAtom)?.accounts ?? []).filter(
    (account) =>
      account.state === "reauthentication_required" ||
      account.state === "pending_login" ||
      account.state === "entitlement_suspended",
  ),
);

export function mergeRecentLogs(
  existing: ReadonlyArray<LogEntrySummary>,
  incoming: ReadonlyArray<LogEntrySummary>,
  maxItems: number = MAX_RECENT_LOGS,
): ReadonlyArray<LogEntrySummary> {
  const byId = new Map<string, LogEntrySummary>();
  for (const item of incoming) {
    byId.set(item.id, item);
  }
  for (const item of existing) {
    if (!byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }
  const merged = [...byId.values()];
  merged.sort((a, b) => b.timestampMs - a.timestampMs);
  return merged.slice(0, maxItems);
}

export function applyGatewayDelta(snapshot: GatewaySnapshot, delta: GatewayDelta): GatewaySnapshot {
  switch (delta._tag) {
    case "AccountQuotaPatched":
      return {
        ...snapshot,
        accounts: snapshot.accounts.map((account) =>
          account.id === delta.accountId
            ? {
                ...account,
                windows: delta.windows,
                ...(delta.perModel !== undefined ? { perModel: delta.perModel } : {}),
                ...(delta.purchasedCredits !== undefined
                  ? { purchasedCredits: delta.purchasedCredits }
                  : {}),
                observedAt: delta.observedAt,
              }
            : account,
        ),
      };

    case "AccountStateChanged":
      return {
        ...snapshot,
        accounts: snapshot.accounts.map((account) =>
          account.id === delta.accountId
            ? {
                ...account,
                state: delta.state,
                disabled: delta.disabled,
                pinned: delta.pinned,
                ...(delta.cooldownUntil !== undefined
                  ? { cooldownUntil: delta.cooldownUntil }
                  : {}),
                ...(delta.circuitOpenUntil !== undefined
                  ? { circuitOpenUntil: delta.circuitOpenUntil }
                  : {}),
                health: delta.health,
              }
            : account,
        ),
      };

    case "AccountAdded":
      return {
        ...snapshot,
        accounts: [
          ...snapshot.accounts.filter((account) => account.id !== delta.account.id),
          delta.account,
        ],
      };

    case "AccountUpdated":
      return {
        ...snapshot,
        accounts: snapshot.accounts.map((account) => {
          if (account.id !== delta.accountId) return account;
          const { alias: _previousAlias, ...rest } = account;
          return {
            ...rest,
            ...(delta.alias !== undefined ? { alias: delta.alias } : {}),
            priority: delta.priority,
          };
        }),
      };

    case "AccountRemoved":
      return {
        ...snapshot,
        accounts: snapshot.accounts.filter((account) => account.id !== delta.accountId),
      };

    case "InflightDelta":
      return {
        ...snapshot,
        inflightTotal: delta.inflightTotal,
        accounts: snapshot.accounts.map((account) =>
          account.id === delta.accountId ? { ...account, inflight: delta.inflight } : account,
        ),
      };

    case "SpendUpdated":
      return {
        ...snapshot,
        accounts: snapshot.accounts.map((account) =>
          account.id === delta.accountId ? { ...account, spend: delta.spend } : account,
        ),
      };

    case "RouteUpserted": {
      const exists = snapshot.routes.some(
        (route) => route.kind === delta.route.kind && route.fromModel === delta.route.fromModel,
      );
      return {
        ...snapshot,
        routes: exists
          ? snapshot.routes.map((route) =>
              route.kind === delta.route.kind && route.fromModel === delta.route.fromModel
                ? delta.route
                : route,
            )
          : [...snapshot.routes, delta.route],
      };
    }

    case "RouteDeleted":
      return {
        ...snapshot,
        routes: snapshot.routes.filter(
          (route) => !(route.kind === delta.kind && route.fromModel === delta.fromModel),
        ),
      };

    case "LoginSessionUpdated": {
      const exists = snapshot.activeLogins.some(
        (session) => session.sessionId === delta.session.sessionId,
      );
      return {
        ...snapshot,
        activeLogins: exists
          ? snapshot.activeLogins.map((session) =>
              session.sessionId === delta.session.sessionId ? delta.session : session,
            )
          : [...snapshot.activeLogins, delta.session],
      };
    }

    case "ResetCreditSettled":
      return {
        ...snapshot,
        accounts: snapshot.accounts.map((account) =>
          account.id === delta.accountId && delta.resetCredits !== undefined
            ? { ...account, resetCredits: delta.resetCredits }
            : account,
        ),
      };

    case "EnvironmentPresenceChanged": {
      const exists = snapshot.connectedEnvironments.some(
        (env) => env.environmentId === delta.environment.environmentId,
      );
      return {
        ...snapshot,
        connectedEnvironments: exists
          ? snapshot.connectedEnvironments.map((env) =>
              env.environmentId === delta.environment.environmentId ? delta.environment : env,
            )
          : [...snapshot.connectedEnvironments, delta.environment],
      };
    }

    case "ForecastUpdated":
      return {
        ...snapshot,
        fleetRunway: delta.runway,
      };

    case "LogEntryAppended":
      return snapshot;

    case "SettingsUpdated":
      return {
        ...snapshot,
        settings: delta.settings,
      };
  }
}
