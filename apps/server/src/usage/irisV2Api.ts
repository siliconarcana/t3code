/** Iris v2 WebSocket Snapshot/Delta client projected into Lathe's ModelproxyStatus. */
import { GatewayDelta } from "@lathe/iris-contract/events";
import { GatewaySnapshot, type AccountStatus, type ProviderId } from "@lathe/iris-contract/status";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ModelproxyStatus } from "./modelproxyApi.ts";

const WsSnapshotFrame = Schema.TaggedStruct("Snapshot", {
  snapshot: GatewaySnapshot,
});

const WsDeltaFrame = Schema.TaggedStruct("Delta", {
  delta: GatewayDelta,
});

const WsFrame = Schema.Union([WsSnapshotFrame, WsDeltaFrame]);
const decodeWsFrameJson = Schema.decodeUnknownOption(Schema.fromJsonString(WsFrame));

function mapProviderToLegacyName(provider: ProviderId): string {
  switch (provider) {
    case "openai_codex":
    case "openai_api":
      return "openai";
    default:
      return provider;
  }
}

function isoFromMs(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

export function applyIrisV2Delta(snapshot: GatewaySnapshot, delta: GatewayDelta): GatewaySnapshot {
  switch (delta._tag) {
    case "AccountQuotaPatched":
      return {
        ...snapshot,
        capturedAt: delta.observedAt,
        accounts: snapshot.accounts.map((account) =>
          account.id !== delta.accountId
            ? account
            : {
                ...account,
                windows: delta.windows,
                ...(delta.perModel !== undefined ? { perModel: delta.perModel } : {}),
                ...(delta.purchasedCredits !== undefined
                  ? { purchasedCredits: delta.purchasedCredits }
                  : {}),
                observedAt: delta.observedAt,
              },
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

    case "AccountStateChanged":
      return {
        ...snapshot,
        capturedAt: delta.updatedAt,
        accounts: snapshot.accounts.map((account) =>
          account.id !== delta.accountId
            ? account
            : {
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
              },
        ),
      };

    case "InflightDelta":
      return {
        ...snapshot,
        capturedAt: delta.updatedAt,
        inflightTotal: delta.inflightTotal,
        accounts: snapshot.accounts.map((account) =>
          account.id !== delta.accountId ? account : { ...account, inflight: delta.inflight },
        ),
      };

    case "SpendUpdated":
      return {
        ...snapshot,
        capturedAt: delta.updatedAt,
        accounts: snapshot.accounts.map((account) =>
          account.id !== delta.accountId ? account : { ...account, spend: delta.spend },
        ),
      };

    case "RouteUpserted":
      return {
        ...snapshot,
        routes: [
          ...snapshot.routes.filter(
            (r) => !(r.kind === delta.route.kind && r.fromModel === delta.route.fromModel),
          ),
          delta.route,
        ],
      };

    case "RouteDeleted":
      return {
        ...snapshot,
        capturedAt: delta.deletedAt,
        routes: snapshot.routes.filter(
          (r) => !(r.kind === delta.kind && r.fromModel === delta.fromModel),
        ),
      };

    case "ResetCreditSettled":
      return {
        ...snapshot,
        capturedAt: delta.settledAt,
        accounts: snapshot.accounts.map((account) =>
          account.id !== delta.accountId || delta.resetCredits === undefined
            ? account
            : { ...account, resetCredits: delta.resetCredits },
        ),
      };

    case "ForecastUpdated":
      return {
        ...snapshot,
        fleetRunway: delta.runway,
      };

    case "LoginSessionUpdated":
      return {
        ...snapshot,
        capturedAt: delta.session.updatedAt,
        activeLogins: [
          ...snapshot.activeLogins.filter((s) => s.sessionId !== delta.session.sessionId),
          delta.session,
        ],
      };

    case "EnvironmentPresenceChanged":
      return {
        ...snapshot,
        connectedEnvironments: [
          ...snapshot.connectedEnvironments.filter(
            (env) => env.environmentId !== delta.environment.environmentId,
          ),
          delta.environment,
        ],
      };

    case "LogEntryAppended":
    case "SettingsUpdated":
      return snapshot;
  }
}

function projectAccountToV1(account: AccountStatus): ModelproxyStatus["accounts"][number] {
  const w5h = account.windows.find((w) => w.key === "5h");
  const w7d = account.windows.find((w) => w.key === "7d");
  const perModel: Record<string, number> = {};
  const perModelReset: Record<string, string> = {};
  for (const [family, win] of Object.entries(account.perModel ?? {})) {
    perModel[family] = win.utilization;
    const resetIso = isoFromMs(win.resetsAt);
    if (resetIso) perModelReset[family] = resetIso;
  }

  const reset5h = isoFromMs(w5h?.resetsAt);
  const reset7d = isoFromMs(w7d?.resetsAt);
  const coolingUntil = isoFromMs(account.cooldownUntil);
  const nextWeeklyExpires = isoFromMs(account.resetCredits?.nextWeekly?.at);
  const nextFableExpires = isoFromMs(account.resetCredits?.nextFable?.at);

  return {
    name: account.name,
    type: account.type === "api_key" ? "apikey" : "oauth",
    provider: mapProviderToLegacyName(account.provider),
    current: account.pinned || account.state === "live",
    disabled: account.disabled,
    util5h: w5h?.utilization ?? 0,
    has5h: w5h?.hasData ?? false,
    ...(reset5h !== undefined ? { reset5h } : {}),
    util7d: w7d?.utilization ?? 0,
    has7d: w7d?.hasData ?? false,
    ...(reset7d !== undefined ? { reset7d } : {}),
    ...(Object.keys(perModel).length > 0 ? { perModel } : {}),
    ...(Object.keys(perModelReset).length > 0 ? { perModelReset } : {}),
    ...(account.purchasedCredits !== undefined ? { credits: account.purchasedCredits > 0 } : {}),
    spendUsd: account.spend?.spendUsd ?? 0,
    ...(account.spend?.capUsd !== undefined ? { capUsd: account.spend.capUsd } : {}),
    ...(account.spend?.windowKey !== undefined ? { spendWindow: account.spend.windowKey } : {}),
    inflight: account.inflight,
    ...(coolingUntil !== undefined ? { coolingUntil } : {}),
    ...(account.circuitOpenUntil !== undefined ? { circuits: [{ state: "open" }] } : {}),
    health: { state: account.health.state },
    ...(account.resetCredits !== undefined
      ? {
          resetCredits: {
            weekly: account.resetCredits.weekly,
            usableNow: account.resetCredits.usableNow,
            fable: account.resetCredits.fable,
            ...(nextWeeklyExpires !== undefined
              ? { nextWeekly: { expiresAt: nextWeeklyExpires } }
              : {}),
            ...(nextFableExpires !== undefined
              ? { nextFable: { expiresAt: nextFableExpires } }
              : {}),
          },
        }
      : {}),
  };
}

export function projectIrisV2SnapshotToModelproxyStatus(
  snapshot: GatewaySnapshot,
): ModelproxyStatus {
  const currentAccount =
    snapshot.accounts.find((a) => a.pinned) ??
    snapshot.accounts.find((a) => a.state === "live") ??
    snapshot.accounts.find((a) => a.state === "ready");
  const fleetEstimate = snapshot.fleetRunway?.fleet;
  const runwayAt = isoFromMs(fleetEstimate?.exhaustsAt);
  const runwayKind =
    fleetEstimate === undefined
      ? ("unknown" as const)
      : runwayAt !== undefined
        ? ("at" as const)
        : fleetEstimate.exhausted
          ? ("at" as const)
          : ("beyondHorizon" as const);

  return {
    current: currentAccount?.name ?? "",
    threshold: 0.99,
    fableThreshold: 0.98,
    inflightTotal: snapshot.inflightTotal,
    queueDepth: 0,
    forecast: {
      fleet: {
        kind: runwayKind,
        ...(runwayAt !== undefined ? { at: runwayAt } : {}),
      },
    },
    accounts: snapshot.accounts.map(projectAccountToV1),
    routes: snapshot.routes.map((route) => ({
      kind: route.kind,
      from: route.fromModel,
      to: route.toModel,
      provider: mapProviderToLegacyName(route.provider),
    })),
  };
}

export function irisV2WebSocketUrl(baseUrl: string, accessToken: string): string {
  const url = new URL("/v2/ws", baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", accessToken);
  return url.toString();
}

export function streamIrisV2Status(
  baseUrl: string,
  accessToken: string,
): Stream.Stream<ModelproxyStatus, Error> {
  return Stream.callback<ModelproxyStatus, Error>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const ws = new WebSocket(irisV2WebSocketUrl(baseUrl, accessToken));
        let currentSnapshot: GatewaySnapshot | null = null;

        ws.addEventListener("message", (event) => {
          const parsed = decodeWsFrameJson(String(event.data));
          if (Option.isNone(parsed)) return;
          if (parsed.value._tag === "Snapshot") {
            currentSnapshot = parsed.value.snapshot;
          } else if (currentSnapshot !== null) {
            currentSnapshot = applyIrisV2Delta(currentSnapshot, parsed.value.delta);
          } else {
            return;
          }
          Queue.offerUnsafe(queue, projectIrisV2SnapshotToModelproxyStatus(currentSnapshot));
        });

        ws.addEventListener("close", () => {
          Queue.endUnsafe(queue);
        });

        ws.addEventListener("error", () => {
          Queue.failCauseUnsafe(queue, Cause.fail(new Error("Iris v2 WebSocket error")));
        });

        return ws;
      }),
      (ws) =>
        Effect.sync(() => {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        }),
    ),
  );
}
