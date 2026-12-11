import type { GatewayDelta } from "@lathe/iris-contract/events";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";
import * as Atom from "effect/reactivity/Atom";

export type GatewayConnectionStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export const gatewayConnectionStatusAtom = Atom.keepAlive(
  Atom.make<GatewayConnectionStatus>("disconnected"),
);

export const gatewaySnapshotAtom = Atom.keepAlive(Atom.make<GatewaySnapshot | null>(null));

export const inflightTotalAtom = Atom.make((get) => get(gatewaySnapshotAtom)?.inflightTotal ?? 0);

export const accountsCountAtom = Atom.make((get) => get(gatewaySnapshotAtom)?.accounts.length ?? 0);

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
