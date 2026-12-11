/**
 * An Iris gateway read as the signed-in operator over `/v2/rpc` and `/v2/ws`. Its snapshot is
 * mapped onto the usage-limit source shape here, so nothing past this module speaks its vocabulary.
 *
 * @module usage/irisApi
 */
import {
  ProviderDriverKind,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceProxyAccountState,
  type UsageLimitSourceProxyStatus,
  type UsageLimitSourceRunway,
} from "@lathe/contracts";
import { GatewayDelta } from "@lathe/iris-contract/events";
import { defaultIrisSettings } from "@lathe/iris-contract/settings";
import {
  GatewaySnapshot,
  type AccountStatus,
  type ProviderId,
  type UsageWindow,
} from "@lathe/iris-contract/status";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@lathe/provider-core/server/usageLimits";

const SocketFrame = Schema.Union([
  Schema.TaggedStruct("Snapshot", { snapshot: GatewaySnapshot }),
  Schema.TaggedStruct("Delta", { delta: GatewayDelta }),
]);
const decodeSocketFrame = Schema.decodeUnknownOption(Schema.fromJsonString(SocketFrame));
const decodeSnapshot = Schema.decodeUnknownEffect(GatewaySnapshot);

const RedeemReply = Schema.Struct({
  accepted: Schema.Boolean,
  // A gateway that predates the field answers only `accepted`.
  outcome: Schema.optional(Schema.String),
});
const decodeRedeemReply = Schema.decodeUnknownEffect(RedeemReply);

const RpcRefusal = Schema.Struct({
  code: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
});
const decodeRpcRefusal = Schema.decodeUnknownOption(RpcRefusal);

const READ_TIMEOUT = "15 seconds";
/** The gateway spends the credit and re-probes the account before it answers. */
const REDEEM_TIMEOUT = "90 seconds";
const REDEEM_MAY_HAVE_APPLIED =
  "The reset may have applied. Trying again will not spend a second credit.";
const REDEEM_UNANSWERED = `The gateway did not answer. ${REDEEM_MAY_HAVE_APPLIED}`;

export class IrisReadError extends Schema.TaggedError<IrisReadError>()("IrisReadError", {
  detail: Schema.String,
  /** The gateway rejected the token, so a fresh sign-in is needed rather than a retry. */
  unauthorized: Schema.optional(Schema.Boolean),
  /**
   * The call may succeed on its own a moment later: no answer, a 5xx, a body
   * that was not JSON, or a socket that dropped. A wrong URL or a payload this
   * build cannot read is not.
   */
  transient: Schema.optional(Schema.Boolean),
  /** The HTTP status of a call the gateway answered with an error. */
  status: Schema.optional(Schema.Number),
  /** The gateway's own refusal code, e.g. `not_found` or `exchange_failed`. */
  code: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface IrisSocketHandlers {
  readonly message: (text: string) => void;
  readonly close: () => void;
  readonly error: () => void;
}

/** Opens the gateway's status socket. A reference so tests can stand in for the network. */
export class IrisSocket extends Context.Reference<
  (url: string, handlers: IrisSocketHandlers) => { readonly close: () => void }
>("lathe/usage/IrisSocket", {
  defaultValue: () => (url, handlers) => {
    const socket = new WebSocket(url);
    socket.addEventListener("message", (event) => handlers.message(String(event.data)));
    socket.addEventListener("close", handlers.close);
    socket.addEventListener("error", handlers.error);
    return { close: () => socket.close() };
  },
}) {}

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

function driverFor(provider: ProviderId): ProviderDriverKind | null {
  switch (provider) {
    case "anthropic":
      return ProviderDriverKind.make("claudeAgent");
    case "openai_codex":
      return ProviderDriverKind.make("codex");
    case "antigravity":
      return ProviderDriverKind.make("antigravity");
    case "openai_api":
    case "openrouter":
      return null;
  }
}

/** The upstream family clients label a route or fallback with. */
function providerFamily(provider: ProviderId): string {
  return provider === "openai_codex" || provider === "openai_api" ? "openai" : provider;
}

function isoFromMs(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function usageWindow(
  window: UsageWindow,
  nowMs: number,
  shape: Pick<ServerProviderUsageWindow, "id" | "kind" | "label" | "windowDurationMins">,
): ServerProviderUsageWindow {
  const resetsAt = isoFromMs(window.resetsAt);
  // A window whose reset has passed rolled over to full headroom; the
  // gateway still carries the last observation, so 0% is the honest figure.
  const elapsed = window.resetsAt !== undefined && window.resetsAt <= nowMs;
  return {
    ...shape,
    usedPercent: elapsed ? 0 : clampPercent(Math.round(window.utilization * 10_000) / 100),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function windows(account: AccountStatus, nowMs: number): ServerProviderUsageWindow[] {
  const out: ServerProviderUsageWindow[] = [];
  const observed = (key: string) => account.windows.find((w) => w.key === key && w.hasData);
  const session = observed("5h");
  if (session) {
    out.push(
      usageWindow(session, nowMs, {
        id: "five_hour",
        kind: "session",
        label: "Session",
        windowDurationMins: SESSION_MINS,
      }),
    );
  }
  const weekly = observed("7d");
  if (weekly) {
    out.push(
      usageWindow(weekly, nowMs, {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        windowDurationMins: WEEK_MINS,
      }),
    );
  }
  for (const [family, window] of Object.entries(account.perModel ?? {})) {
    if (!window.hasData) continue;
    out.push(
      usageWindow(window, nowMs, {
        id: `seven_day_${family.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
        kind: "weekly",
        label: `Weekly · ${family[0]?.toUpperCase()}${family.slice(1)}`,
        windowDurationMins: WEEK_MINS,
      }),
    );
  }
  return out;
}

const count = (value: number | undefined) => Math.max(0, Math.round(value ?? 0));

const GATEWAY_RESET_KINDS = {
  weekly: { label: "Weekly reset", description: "Refills your weekly limit." },
  fable: {
    label: "Fable reset",
    description:
      "Refills your Fable allowance and gives back what Fable used on your weekly limit. It doesn't reset your whole week.",
  },
} as const;

/**
 * The gateway resolves the real grant, so the credit id Lathe holds names
 * only the kind: "weekly" or "fable". The top-level count is the weekly
 * bucket; Fable resets appear only among the options.
 */
function resetCredits(account: AccountStatus): ServerProviderResetCredits | undefined {
  const credits = account.resetCredits;
  if (!credits) return undefined;
  const weekly = count(credits.weekly);
  const fable = count(credits.fable);
  const weeklyExpiresAt = isoFromMs(credits.nextWeekly?.at);
  const fableExpiresAt = isoFromMs(credits.nextFable?.at);
  const option = (kind: keyof typeof GATEWAY_RESET_KINDS, available: number, at?: string) =>
    available > 0
      ? [
          {
            creditId: kind,
            ...GATEWAY_RESET_KINDS[kind],
            availableCount: available,
            ...(at ? { expiresAt: at } : {}),
          },
        ]
      : [];
  return {
    availableCount: weekly,
    usableNowCount: Math.min(weekly, count(credits.usableNow)),
    ...(weekly > 0 ? { nextCreditId: "weekly" } : {}),
    ...(weekly > 0 && weeklyExpiresAt ? { nextExpiresAt: weeklyExpiresAt } : {}),
    ...(fable > 0
      ? {
          options: [
            ...option("weekly", weekly, weeklyExpiresAt),
            ...option("fable", fable, fableExpiresAt),
          ],
        }
      : {}),
  };
}

/** When a cooldown or an open circuit next lets the account serve, if that is still ahead. */
function coolingUntil(account: AccountStatus, nowMs: number): number | undefined {
  const ahead = [account.cooldownUntil, account.circuitOpenUntil].filter(
    (at): at is number => at !== undefined && at > nowMs,
  );
  return ahead.length > 0 ? Math.max(...ahead) : undefined;
}

function accountState(account: AccountStatus, nowMs: number): UsageLimitSourceProxyAccountState {
  if (account.disabled || account.state === "paused") return "paused";
  if (
    account.state === "reauthentication_required" ||
    account.state === "pending_login" ||
    account.health.state === "reauthentication_required"
  ) {
    return "reauthentication";
  }
  if (
    account.state === "entitlement_suspended" ||
    account.health.state === "entitlement_suspended"
  ) {
    return "suspended";
  }
  if (coolingUntil(account, nowMs) !== undefined) return "cooling";
  // A cooling state with no end time is the gateway's word alone; one whose
  // end has passed is stale until the next delta catches up.
  if (
    account.state === "cooling" &&
    account.cooldownUntil === undefined &&
    account.circuitOpenUntil === undefined
  ) {
    return "cooling";
  }
  return account.state === "live" ? "live" : "ready";
}

function runway(snapshot: GatewaySnapshot): UsageLimitSourceRunway {
  const forecast = snapshot.fleetRunway;
  if (!forecast) return { kind: "unknown" };
  const at = isoFromMs(forecast.fleet.exhaustsAt);
  if (at) return { kind: "at", at };
  if (forecast.fleet.exhausted) {
    const now = isoFromMs(snapshot.capturedAt);
    return now ? { kind: "at", at: now } : { kind: "at" };
  }
  return forecast.workloadRatePerHour > 0 ? { kind: "beyondHorizon" } : { kind: "idle" };
}

/**
 * Subscription accounts become source accounts with the gateway's state
 * attached; metered API-key accounts have no windows to show and appear
 * only as fallbacks in the proxy summary.
 */
export function mapIrisSnapshot(
  snapshot: GatewaySnapshot,
  input: { readonly checkedAt: string; readonly nowMs: number },
): { accounts: UsageLimitSourceAccount[]; proxy: Omit<UsageLimitSourceProxyStatus, "auth"> } {
  const accounts: UsageLimitSourceAccount[] = [];
  const fallback: NonNullable<UsageLimitSourceProxyStatus["fallback"]>[number][] = [];
  let current: string | undefined;
  for (const account of snapshot.accounts) {
    if (account.type === "api_key") {
      fallback.push({
        name: account.name,
        provider: providerFamily(account.provider),
        spendUsd: account.spend?.spendUsd ?? 0,
        ...(account.spend?.capUsd !== undefined && account.spend.capUsd > 0
          ? { capUsd: account.spend.capUsd }
          : {}),
        ...(account.spend?.windowKey ? { window: account.spend.windowKey } : {}),
      });
      continue;
    }
    const driver = driverFor(account.provider);
    if (driver === null) continue;
    const observed = windows(account, input.nowMs);
    const credits = resetCredits(account);
    const limits =
      observed.length > 0
        ? makeUsageLimits({ checkedAt: input.checkedAt, windows: observed })
        : makeUnavailableUsageLimits({
            checkedAt: input.checkedAt,
            reason: "probeFailed",
            message: "The gateway has not observed this account's windows yet.",
          });
    const state = accountState(account, input.nowMs);
    const until = state === "cooling" ? isoFromMs(coolingUntil(account, input.nowMs)) : undefined;
    // A pinned account takes every request; otherwise the live one does.
    if (account.pinned || (state === "live" && current === undefined)) current = account.name;
    accounts.push({
      id: account.name,
      driver,
      usageLimits: credits ? { ...limits, resetCredits: credits } : limits,
      proxy: {
        state,
        ...(until ? { coolingUntil: until } : {}),
        ...(account.purchasedCredits !== undefined && account.purchasedCredits > 0
          ? { credits: true }
          : {}),
        inflight: Math.max(0, Math.round(account.inflight)),
      },
    });
  }
  // A fallback's `from` is a model the picker already offers; only model
  // routes name something a client could not otherwise ask for.
  const routes = snapshot.routes
    .filter((route) => route.kind === "model")
    .map((route) => ({
      kind: route.kind,
      from: route.fromModel,
      to: route.toModel,
      provider: providerFamily(route.provider),
    }));
  const settings = snapshot.settings ?? defaultIrisSettings();
  return {
    accounts,
    proxy: {
      ...(current ? { current } : {}),
      rotationThresholdPercent: clampPercent(settings.rotation.moveOffThresholdPercent),
      runway: runway(snapshot),
      ...(fallback.length > 0 ? { fallback } : {}),
      inflightTotal: Math.max(0, Math.round(snapshot.inflightTotal)),
      routes,
    },
  };
}

/** Folds one delta into the snapshot. A delta that changes nothing Lathe shows returns it as is. */
export function applyIrisDelta(snapshot: GatewaySnapshot, delta: GatewayDelta): GatewaySnapshot {
  const patchAccount = (id: string, patch: (account: AccountStatus) => AccountStatus) =>
    snapshot.accounts.map((account) => (account.id === id ? patch(account) : account));
  switch (delta._tag) {
    case "AccountQuotaPatched":
      return {
        ...snapshot,
        capturedAt: delta.observedAt,
        accounts: patchAccount(delta.accountId, (account) => ({
          ...account,
          windows: delta.windows,
          ...(delta.perModel !== undefined ? { perModel: delta.perModel } : {}),
          ...(delta.purchasedCredits !== undefined
            ? { purchasedCredits: delta.purchasedCredits }
            : {}),
          observedAt: delta.observedAt,
        })),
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
        capturedAt: delta.updatedAt,
        accounts: patchAccount(delta.accountId, (account) => {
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
        capturedAt: delta.removedAt,
        accounts: snapshot.accounts.filter((account) => account.id !== delta.accountId),
      };
    case "AccountStateChanged":
      return {
        ...snapshot,
        capturedAt: delta.updatedAt,
        accounts: patchAccount(delta.accountId, (account) => {
          const { cooldownUntil: _cooldown, circuitOpenUntil: _circuit, ...rest } = account;
          return {
            ...rest,
            state: delta.state,
            disabled: delta.disabled,
            pinned: delta.pinned,
            ...(delta.cooldownUntil !== undefined ? { cooldownUntil: delta.cooldownUntil } : {}),
            ...(delta.circuitOpenUntil !== undefined
              ? { circuitOpenUntil: delta.circuitOpenUntil }
              : {}),
            health: delta.health,
          };
        }),
      };
    case "InflightDelta":
      return {
        ...snapshot,
        capturedAt: delta.updatedAt,
        inflightTotal: delta.inflightTotal,
        accounts: patchAccount(delta.accountId, (account) => ({
          ...account,
          inflight: delta.inflight,
        })),
      };
    case "SpendUpdated":
      return {
        ...snapshot,
        capturedAt: delta.updatedAt,
        accounts: patchAccount(delta.accountId, (account) => ({ ...account, spend: delta.spend })),
      };
    case "RouteUpserted":
      return {
        ...snapshot,
        routes: [
          ...snapshot.routes.filter(
            (route) =>
              !(route.kind === delta.route.kind && route.fromModel === delta.route.fromModel),
          ),
          delta.route,
        ],
      };
    case "RouteDeleted":
      return {
        ...snapshot,
        capturedAt: delta.deletedAt,
        routes: snapshot.routes.filter(
          (route) => !(route.kind === delta.kind && route.fromModel === delta.fromModel),
        ),
      };
    case "ResetCreditSettled":
      return delta.resetCredits === undefined
        ? snapshot
        : {
            ...snapshot,
            capturedAt: delta.settledAt,
            accounts: patchAccount(delta.accountId, (account) => ({
              ...account,
              ...(delta.resetCredits !== undefined ? { resetCredits: delta.resetCredits } : {}),
            })),
          };
    case "ForecastUpdated":
      return { ...snapshot, fleetRunway: delta.runway };
    case "SettingsUpdated":
      return { ...snapshot, settings: delta.settings };
    case "LoginSessionUpdated":
    case "EnvironmentPresenceChanged":
    case "LogEntryAppended":
      return snapshot;
  }
}

export function irisSocketUrl(baseUrl: string, accessToken: string): string {
  const url = new URL("/v2/ws", baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  // A browser-style socket cannot set headers; the gateway accepts the token here only.
  url.searchParams.set("token", accessToken);
  return url.toString();
}

interface CallOptions {
  readonly timeout: Duration.Input;
  /** What to say when the gateway never answers. */
  readonly unanswered: string;
}

export const makeIrisApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const openSocket = yield* IrisSocket;

  /** One `/v2/rpc` call; answers the decoded JSON body of a 2xx reply. */
  const call = Effect.fn("IrisApi.call")(function* (
    baseUrl: string,
    accessToken: string,
    procedure: string,
    payload: unknown,
    options: CallOptions,
  ): Effect.fn.Return<unknown, IrisReadError> {
    const url = yield* Effect.try({
      try: () => new URL(`/v2/rpc/${encodeURIComponent(procedure)}`, baseUrl).toString(),
      catch: () => new IrisReadError({ detail: "The gateway URL is not valid." }),
    });
    const exchange = Effect.gen(function* () {
      const response = yield* client
        .execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeader("Authorization", `Bearer ${accessToken}`),
            HttpClientRequest.bodyJsonUnsafe(payload ?? {}),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) => new IrisReadError({ detail: options.unanswered, transient: true, cause }),
          ),
        );
      if (response.status === 401 || response.status === 403) {
        return yield* new IrisReadError({
          detail: `The gateway rejected the session (HTTP ${response.status}).`,
          unauthorized: true,
          status: response.status,
        });
      }
      // A 5xx body is as likely a proxy's page as the gateway's, so only its status is told.
      if (response.status >= 500) {
        return yield* new IrisReadError({
          detail: `The gateway failed ${procedure} (HTTP ${response.status}).`,
          status: response.status,
          transient: true,
        });
      }
      if (response.status < 200 || response.status >= 300) {
        const refusal = decodeRpcRefusal(
          yield* response.json.pipe(Effect.orElseSucceed((): unknown => null)),
        );
        const code = Option.isSome(refusal) ? refusal.value.code : undefined;
        const detail = Option.isSome(refusal) ? refusal.value.detail : undefined;
        return yield* new IrisReadError({
          detail: detail ?? `The gateway refused ${procedure} (HTTP ${response.status}).`,
          status: response.status,
          ...(code ? { code } : {}),
        });
      }
      return yield* response.json.pipe(
        Effect.mapError(
          (cause) =>
            new IrisReadError({
              detail: `The gateway's answer to ${procedure} was not JSON.`,
              transient: true,
              cause,
            }),
        ),
      );
    });
    // One bound covers the request and its body.
    return yield* exchange.pipe(
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () =>
          Effect.fail(new IrisReadError({ detail: options.unanswered, transient: true })),
      }),
    );
  });

  const readStatus = Effect.fn("IrisApi.readStatus")(function* (
    baseUrl: string,
    accessToken: string,
  ): Effect.fn.Return<GatewaySnapshot, IrisReadError> {
    const body = yield* call(
      baseUrl,
      accessToken,
      "gateway.getSnapshot",
      {},
      {
        timeout: READ_TIMEOUT,
        unanswered: "The gateway did not answer.",
      },
    );
    return yield* decodeSnapshot(body).pipe(
      Effect.mapError(
        (cause) => new IrisReadError({ detail: "The gateway status was not understood.", cause }),
      ),
    );
  });

  /**
   * The gateway's snapshot as it changes, from its status socket: the snapshot
   * it sends on connect, then each delta folded in. A read first checks the
   * session, since a refused socket cannot say why. The stream ends when the
   * gateway closes the socket, so the caller reconnects.
   */
  const streamStatus = (
    baseUrl: string,
    accessToken: string,
  ): Stream.Stream<GatewaySnapshot, IrisReadError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const first = yield* readStatus(baseUrl, accessToken);
        const url = yield* Effect.try({
          try: () => irisSocketUrl(baseUrl, accessToken),
          catch: () => new IrisReadError({ detail: "The gateway URL is not valid." }),
        });
        const frames = Stream.callback<string, IrisReadError>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              let heard = false;
              return openSocket(url, {
                message: (text) => {
                  heard = true;
                  Queue.offerUnsafe(queue, text);
                },
                // A socket the gateway closes before a single frame would
                // otherwise reopen every second without saying so.
                close: () =>
                  heard
                    ? Queue.endUnsafe(queue)
                    : Queue.failCauseUnsafe(
                        queue,
                        Cause.fail(
                          new IrisReadError({
                            detail: "The gateway closed its status socket.",
                            transient: true,
                          }),
                        ),
                      ),
                error: () =>
                  Queue.failCauseUnsafe(
                    queue,
                    Cause.fail(
                      new IrisReadError({
                        detail: "The gateway's status socket failed.",
                        transient: true,
                      }),
                    ),
                  ),
              });
            }),
            (socket) => Effect.sync(() => socket.close()),
          ),
        );
        return frames.pipe(
          Stream.mapAccum(
            // Deltas that beat the socket's own snapshot fold into the read.
            () => first,
            (current: GatewaySnapshot, text: string) => {
              const frame = decodeSocketFrame(text);
              // A frame this build cannot read is skipped; the next one brings news.
              if (Option.isNone(frame)) return [current, []] as const;
              const next =
                frame.value._tag === "Snapshot"
                  ? frame.value.snapshot
                  : applyIrisDelta(current, frame.value.delta);
              return [next, next === current ? [] : [next]] as const;
            },
          ),
        );
      }),
    );

  /** Spends one of a pooled account's banked resets; answers the gateway's outcome. */
  const redeemResetCredit = Effect.fn("IrisApi.redeemResetCredit")(function* (
    baseUrl: string,
    accessToken: string,
    input: {
      readonly account: string;
      readonly kind: "weekly" | "fable";
      readonly requestId: string;
    },
  ): Effect.fn.Return<string, IrisReadError> {
    const body = yield* call(
      baseUrl,
      accessToken,
      "gateway.redeemResetCredit",
      { requestId: input.requestId, accountName: input.account, creditKind: input.kind },
      { timeout: REDEEM_TIMEOUT, unanswered: REDEEM_UNANSWERED },
    );
    const reply = yield* decodeRedeemReply(body).pipe(
      Effect.mapError(
        (cause) =>
          new IrisReadError({
            detail: `The gateway's answer was not understood. ${REDEEM_MAY_HAVE_APPLIED}`,
            cause,
          }),
      ),
    );
    return reply.outcome ?? (reply.accepted ? "reset" : "unconfirmed");
  });

  return { call, readStatus, streamStatus, redeemResetCredit };
});

export type IrisApi = Effect.Success<typeof makeIrisApi>;
