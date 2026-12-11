import { describe, expect, it } from "@effect/vitest";
import type { GatewayDelta } from "@lathe/iris-contract/events";
import { defaultIrisSettings } from "@lathe/iris-contract/settings";
import type { AccountStatus, GatewaySnapshot } from "@lathe/iris-contract/status";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import {
  applyIrisDelta,
  IrisSocket,
  type IrisSocketHandlers,
  irisSocketUrl,
  makeIrisApi,
  mapIrisSnapshot,
} from "./irisApi.ts";

const now = Date.parse("2026-09-23T12:00:00Z");
const iso = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(now + offsetMs));
const hours = (n: number) => now + n * 3_600_000;

const account = (name: string, overrides: Partial<AccountStatus> = {}): AccountStatus => ({
  id: `id-${name}`,
  name,
  provider: "anthropic",
  type: "oauth",
  priority: 1,
  state: "ready",
  disabled: false,
  pinned: false,
  inflight: 0,
  windows: [
    { key: "5h", utilization: 0.1, hasData: true, resetsAt: hours(2) },
    { key: "7d", utilization: 0.2, hasData: true, resetsAt: hours(100) },
  ],
  health: { state: "ok" },
  ...overrides,
});

const snapshot: GatewaySnapshot = {
  version: 2,
  capturedAt: now,
  inflightTotal: 2,
  accounts: [
    account("james-max", {
      state: "live",
      inflight: 2,
      windows: [
        { key: "5h", utilization: 0.62, hasData: true, resetsAt: hours(2) },
        { key: "7d", utilization: 0.41, hasData: true, resetsAt: hours(100) },
      ],
      perModel: { fable: { key: "fable", utilization: 0.58, hasData: true, resetsAt: hours(100) } },
    }),
    account("zeus-pro", { state: "cooling", cooldownUntil: now + 20_000 }),
    account("codex-james", { provider: "openai_codex", purchasedCredits: 40 }),
    account("stale", {
      windows: [
        { key: "5h", utilization: 0, hasData: false },
        { key: "7d", utilization: 0, hasData: false },
      ],
      state: "reauthentication_required",
      health: { state: "reauthentication_required" },
    }),
    account("gemini-pro", { provider: "antigravity" }),
    account("openrouter-main", {
      provider: "openrouter",
      type: "api_key",
      windows: [],
      spend: { windowKey: "day", spendUsd: 3.4 },
    }),
  ],
  routes: [
    {
      kind: "model",
      fromModel: "kimi-k3",
      toModel: "moonshotai/kimi-k3",
      provider: "openrouter",
      updatedAt: now,
    },
    {
      kind: "model",
      fromModel: "gpt-6",
      toModel: "gpt-6",
      provider: "openai_codex",
      updatedAt: now,
    },
    {
      kind: "fallback",
      fromModel: "claude-fable-5",
      toModel: "anthropic/claude-fable-5",
      provider: "openrouter",
      updatedAt: now,
    },
  ],
  egressPolicy: {
    providers: {
      anthropic: "direct",
      openai_codex: "direct",
      openai_api: "direct",
      openrouter: "direct",
      antigravity: "direct",
    },
    updatedAt: now,
  },
  settings: {
    ...defaultIrisSettings(now),
    rotation: { ...defaultIrisSettings(now).rotation, moveOffThresholdPercent: 90 },
  },
  fleetRunway: {
    workloadRatePerHour: 0.14,
    fableRatePerHour: 0.09,
    spendRateUsdPerHour: 0.8,
    apiSpendRateUsdPerHour: 0,
    fleet: { exhaustsAt: hours(4), exhausted: false },
    fable: { exhausted: false },
    api: { exhausted: false },
    computedAt: now,
  },
  activeLogins: [],
  connectedEnvironments: [],
};

describe("mapIrisSnapshot", () => {
  const mapped = mapIrisSnapshot(snapshot, { checkedAt: iso(0), nowMs: now });
  const byId = (id: string) => mapped.accounts.find((a) => a.id === id);

  it("keeps subscription accounts with their windows as percentages", () => {
    expect(mapped.accounts.map((a) => a.id)).toEqual([
      "james-max",
      "zeus-pro",
      "codex-james",
      "stale",
      "gemini-pro",
    ]);
    const james = byId("james-max")!;
    expect(String(james.driver)).toBe("claudeAgent");
    expect(james.usageLimits.windows.map((w) => [w.id, w.kind, w.usedPercent])).toEqual([
      ["five_hour", "session", 62],
      ["seven_day", "weekly", 41],
      ["seven_day_fable", "weekly", 58],
    ]);
    expect(james.usageLimits.windows[0]?.resetsAt).toBe(iso(2 * 3_600_000));
    expect(String(byId("codex-james")!.driver)).toBe("codex");
    expect(String(byId("gemini-pro")!.driver)).toBe("antigravity");
  });

  it("shows a window whose reset has passed as empty", () => {
    const rolled = mapIrisSnapshot(snapshot, { checkedAt: iso(0), nowMs: hours(3) });
    const james = rolled.accounts.find((a) => a.id === "james-max")!;
    expect(james.usageLimits.windows[0]?.usedPercent).toBe(0);
    expect(james.usageLimits.windows[1]?.usedPercent).toBe(41);
  });

  it("derives the account state the header shows", () => {
    expect(mapped.accounts.map((a) => a.proxy?.state)).toEqual([
      "live",
      "cooling",
      "ready",
      "reauthentication",
      "ready",
    ]);
    expect(byId("zeus-pro")!.proxy?.coolingUntil).toBe(iso(20_000));
    expect(byId("codex-james")!.proxy?.credits).toBe(true);
    expect(byId("james-max")!.proxy?.inflight).toBe(2);
  });

  it("treats a cooldown or open circuit that has ended as over, and a paused account as paused", () => {
    const states = mapIrisSnapshot(
      {
        ...snapshot,
        accounts: [
          account("ended", { state: "cooling", cooldownUntil: now - 1 }),
          account("tripped", { circuitOpenUntil: now + 5_000 }),
          account("off", { disabled: true, state: "live" }),
          account("suspended", { health: { state: "entitlement_suspended" } }),
        ],
      },
      { checkedAt: iso(0), nowMs: now },
    ).accounts.map((a) => a.proxy?.state);
    expect(states).toEqual(["ready", "cooling", "paused", "suspended"]);
  });

  it("reports a window never observed as unavailable rather than 0%", () => {
    const stale = byId("stale")!;
    expect(stale.usageLimits.windows).toEqual([]);
    expect(stale.usageLimits.unavailable?.reason).toBe("probeFailed");
  });

  it("summarises the gateway for the header widget", () => {
    expect(mapped.proxy.current).toBe("james-max");
    expect(mapped.proxy.rotationThresholdPercent).toBe(90);
    expect(mapped.proxy.runway).toEqual({ kind: "at", at: iso(4 * 3_600_000) });
    expect(mapped.proxy.inflightTotal).toBe(2);
    expect(mapped.proxy.fallback).toEqual([
      { name: "openrouter-main", provider: "openrouter", spendUsd: 3.4, window: "day" },
    ]);
  });

  it("names a pinned account as the one serving traffic", () => {
    const pinned = mapIrisSnapshot(
      {
        ...snapshot,
        accounts: [account("busy", { state: "live" }), account("pinned", { pinned: true })],
      },
      { checkedAt: iso(0), nowMs: now },
    );
    expect(pinned.proxy.current).toBe("pinned");
  });

  it("falls back to the gateway's default threshold and reads an idle or unforecast fleet", () => {
    const { settings: _settings, fleetRunway: _runway, ...bare } = snapshot;
    const unknown = mapIrisSnapshot(bare, { checkedAt: iso(0), nowMs: now });
    expect(unknown.proxy.rotationThresholdPercent).toBe(
      defaultIrisSettings().rotation.moveOffThresholdPercent,
    );
    expect(unknown.proxy.runway).toEqual({ kind: "unknown" });
    const idle = mapIrisSnapshot(
      {
        ...snapshot,
        fleetRunway: {
          ...snapshot.fleetRunway!,
          workloadRatePerHour: 0,
          fleet: { exhausted: false },
        },
      },
      { checkedAt: iso(0), nowMs: now },
    );
    expect(idle.proxy.runway).toEqual({ kind: "idle" });
  });

  it("publishes model routes by upstream family and drops fallbacks", () => {
    expect(mapped.proxy.routes).toEqual([
      { kind: "model", from: "kimi-k3", to: "moonshotai/kimi-k3", provider: "openrouter" },
      { kind: "model", from: "gpt-6", to: "gpt-6", provider: "openai" },
    ]);
  });

  it("maps weekly, usable-now and Fable resets, keyed by kind", () => {
    const { accounts } = mapIrisSnapshot(
      {
        ...snapshot,
        accounts: [
          account("claude-1", {
            resetCredits: {
              weekly: 1,
              usableNow: 1,
              fable: 2,
              nextWeekly: { amount: 1, at: Date.parse("2026-12-10T22:00:00Z") },
              nextFable: { amount: 2, at: Date.parse("2027-03-09T07:59:00Z") },
            },
          }),
          account("codex-james", {
            provider: "openai_codex",
            resetCredits: { weekly: 3, usableNow: 0, fable: 0 },
          }),
          account("old"),
        ],
      },
      { checkedAt: iso(0), nowMs: now },
    );
    const credits = (id: string) => accounts.find((a) => a.id === id)?.usageLimits.resetCredits;
    expect(credits("claude-1")).toEqual({
      availableCount: 1,
      usableNowCount: 1,
      nextCreditId: "weekly",
      nextExpiresAt: "2026-12-10T22:00:00.000Z",
      options: [
        expect.objectContaining({
          creditId: "weekly",
          availableCount: 1,
          expiresAt: "2026-12-10T22:00:00.000Z",
        }),
        expect.objectContaining({
          creditId: "fable",
          availableCount: 2,
          expiresAt: "2027-03-09T07:59:00.000Z",
        }),
      ],
    });
    expect(credits("codex-james")).toEqual({
      availableCount: 3,
      usableNowCount: 0,
      nextCreditId: "weekly",
    });
    expect(credits("old")).toBeUndefined();
  });
});

describe("applyIrisDelta", () => {
  it("folds quota, inflight, state and settings deltas into the snapshot", () => {
    const deltas: GatewayDelta[] = [
      {
        _tag: "AccountQuotaPatched",
        accountId: "id-zeus-pro",
        windows: [{ key: "5h", utilization: 0.97, hasData: true, resetsAt: hours(1) }],
        observedAt: now + 1,
      },
      {
        _tag: "InflightDelta",
        accountId: "id-zeus-pro",
        inflight: 3,
        inflightTotal: 5,
        updatedAt: now + 2,
      },
      {
        _tag: "AccountStateChanged",
        accountId: "id-zeus-pro",
        state: "live",
        disabled: false,
        pinned: false,
        health: { state: "ok" },
        updatedAt: now + 3,
      },
      { _tag: "SettingsUpdated", settings: defaultIrisSettings(now + 4) },
    ];
    const next = deltas.reduce(applyIrisDelta, snapshot);
    const zeus = next.accounts.find((a) => a.name === "zeus-pro")!;
    expect(zeus.windows).toHaveLength(1);
    expect(zeus.inflight).toBe(3);
    expect(next.inflightTotal).toBe(5);
    expect(zeus.state).toBe("live");
    // A state change without a cooldown ends the one the account had.
    expect(zeus.cooldownUntil).toBeUndefined();
    expect(next.settings?.rotation.moveOffThresholdPercent).toBe(95);
  });

  it("follows accounts added, renamed and removed from the cockpit", () => {
    const deltas: GatewayDelta[] = [
      { _tag: "AccountAdded", account: account("claude-9") },
      {
        _tag: "AccountUpdated",
        accountId: "id-claude-9",
        alias: "Spare",
        priority: 7,
        updatedAt: now + 1,
      },
      { _tag: "AccountRemoved", accountId: "id-zeus-pro", removedAt: now + 2 },
    ];
    const next = deltas.reduce(applyIrisDelta, snapshot);
    const names = next.accounts.map((a) => a.name);
    expect(names).toContain("claude-9");
    expect(names).not.toContain("zeus-pro");
    expect(next.accounts.find((a) => a.name === "claude-9")).toMatchObject({
      alias: "Spare",
      priority: 7,
    });
  });

  it("returns the same snapshot for a delta Lathe does not show", () => {
    const delta = {
      _tag: "LogEntryAppended",
      entry: {},
    } as unknown as GatewayDelta;
    expect(applyIrisDelta(snapshot, delta)).toBe(snapshot);
  });
});

/** Answers each `/v2/rpc` call through `respond`, recording the procedure and token. */
const apiWith = (
  respond: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<Response, HttpClientError.HttpClientError>,
) =>
  makeIrisApi.pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        respond(request).pipe(
          Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
        ),
      ),
    ),
  );

describe("makeIrisApi.readStatus", () => {
  it.effect("reads the snapshot over RPC with the bearer token", () =>
    Effect.gen(function* () {
      const seen: Array<{ method: string; path: string; authorization: string | undefined }> = [];
      const api = yield* apiWith((request) =>
        Effect.sync(() => {
          seen.push({
            method: request.method,
            path: new URL(request.url).pathname,
            authorization: request.headers.authorization,
          });
          return Response.json(snapshot);
        }),
      );
      const result = yield* api.readStatus("https://iris.test", "access-token");
      expect(seen).toEqual([
        {
          method: "POST",
          path: "/v2/rpc/gateway.getSnapshot",
          authorization: "Bearer access-token",
        },
      ]);
      expect(result.accounts).toHaveLength(6);
    }),
  );

  it.effect("names an expired or rejected token so the caller can re-authenticate", () =>
    Effect.gen(function* () {
      const failureFor = (response: () => Response) =>
        apiWith(() => Effect.sync(response)).pipe(
          Effect.flatMap((api) => api.readStatus("https://iris.test", "token").pipe(Effect.flip)),
        );
      const rejected = yield* failureFor(
        () =>
          new Response(JSON.stringify({ code: "unauthorized", detail: "expired" }), {
            status: 401,
          }),
      );
      expect(rejected.unauthorized).toBe(true);
      expect(rejected.detail).toContain("401");
      const down = yield* failureFor(() => new Response("upstream down", { status: 503 }));
      expect(down.transient).toBe(true);
      const drifted = yield* failureFor(() => Response.json({ accounts: "nope" }));
      expect(drifted.transient).toBeUndefined();
      expect(drifted.detail).toContain("not understood");
    }),
  );
});

/** A status socket the test drives: `send` delivers a frame, `close` ends it from the gateway. */
function fakeSocket() {
  const state = {
    opened: [] as string[],
    closedByClient: 0,
    handlers: undefined as IrisSocketHandlers | undefined,
  };
  const open = (url: string, handlers: IrisSocketHandlers) => {
    state.opened.push(url);
    state.handlers = handlers;
    return { close: () => void (state.closedByClient += 1) };
  };
  return {
    state,
    open,
    send: (frame: unknown) => state.handlers?.message(JSON.stringify(frame)),
    close: () => state.handlers?.close(),
    fail: () => state.handlers?.error(),
  };
}

describe("makeIrisApi.streamStatus", () => {
  const streamApi = (socket: ReturnType<typeof fakeSocket>) =>
    apiWith(() => Effect.sync(() => Response.json(snapshot))).pipe(
      Effect.provideService(IrisSocket, socket.open),
    );

  it.effect("follows the socket's snapshot and each delta after it", () =>
    Effect.gen(function* () {
      const socket = fakeSocket();
      const api = yield* streamApi(socket);
      const collected: GatewaySnapshot[] = [];
      const fiber = yield* api.streamStatus("https://iris.test", "access-token").pipe(
        Stream.runForEach((next) => Effect.sync(() => void collected.push(next))),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(socket.state.opened).toEqual(["wss://iris.test/v2/ws?token=access-token"]);
      socket.send({ _tag: "Snapshot", snapshot: { ...snapshot, inflightTotal: 7 } });
      socket.send({
        _tag: "Delta",
        delta: {
          _tag: "InflightDelta",
          accountId: "id-james-max",
          inflight: 9,
          inflightTotal: 9,
          updatedAt: now,
        },
      });
      // Unreadable frames and deltas Lathe does not show publish nothing.
      socket.state.handlers?.message("{not json");
      socket.send({
        _tag: "Delta",
        delta: { _tag: "ForecastUpdated", runway: snapshot.fleetRunway },
      });
      socket.close();
      yield* Fiber.join(fiber);
      expect(collected.map((s) => s.inflightTotal)).toEqual([7, 9, 9]);
      expect(socket.state.closedByClient).toBe(1);
    }),
  );

  it.effect("fails, without opening a socket, when the gateway rejects the session", () =>
    Effect.gen(function* () {
      const socket = fakeSocket();
      const api = yield* apiWith(() =>
        Effect.succeed(new Response("denied", { status: 403 })),
      ).pipe(Effect.provideService(IrisSocket, socket.open));
      const failure = yield* api
        .streamStatus("https://iris.test", "token")
        .pipe(Stream.runDrain, Effect.flip);
      expect(failure.unauthorized).toBe(true);
      expect(socket.state.opened).toEqual([]);
    }),
  );

  it.effect("reports a socket that fails or closes before any frame as transient", () =>
    Effect.gen(function* () {
      for (const end of ["fail", "close"] as const) {
        const socket = fakeSocket();
        const api = yield* streamApi(socket);
        const fiber = yield* api
          .streamStatus("https://iris.test", "token")
          .pipe(Stream.runDrain, Effect.flip, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        socket[end]();
        const failure = yield* Fiber.join(fiber);
        expect(failure.transient).toBe(true);
      }
    }),
  );

  it("builds the socket URL for http and https gateways", () => {
    expect(irisSocketUrl("https://iris.test", "t k")).toBe("wss://iris.test/v2/ws?token=t+k");
    expect(irisSocketUrl("http://localhost:8787", "tk")).toBe("ws://localhost:8787/v2/ws?token=tk");
  });
});

describe("makeIrisApi.redeemResetCredit", () => {
  const input = { account: "claude-1", kind: "weekly" as const, requestId: "req-1" };
  /** A 200 whose body never finishes arriving. */
  const stalledBody = () => new Response(new ReadableStream({ start: () => {} }), { status: 200 });

  it.effect("sends the redemption to the gateway and answers its outcome", () =>
    Effect.gen(function* () {
      let body: unknown;
      let path = "";
      const api = yield* apiWith((request) =>
        Effect.sync(() => {
          path = new URL(request.url).pathname;
          body =
            request.body._tag === "Uint8Array"
              ? JSON.parse(new TextDecoder().decode(request.body.body))
              : undefined;
          return Response.json({ accepted: false, requestId: "req-1", outcome: "rateLimited" });
        }),
      );
      const outcome = yield* api.redeemResetCredit("https://iris.test", "token", input);
      expect(path).toBe("/v2/rpc/gateway.redeemResetCredit");
      expect(body).toEqual({ requestId: "req-1", accountName: "claude-1", creditKind: "weekly" });
      expect(outcome).toBe("rateLimited");
    }),
  );

  it.effect("reads a gateway that answers only whether the reset was accepted", () =>
    Effect.gen(function* () {
      const outcomeFor = (accepted: boolean) =>
        apiWith(() => Effect.succeed(Response.json({ accepted, requestId: "req-1" }))).pipe(
          Effect.flatMap((api) => api.redeemResetCredit("https://iris.test", "token", input)),
        );
      expect(yield* outcomeFor(true)).toBe("reset");
      expect(yield* outcomeFor(false)).toBe("unconfirmed");
    }),
  );

  it.effect("waits for a redeem that takes a minute", () =>
    Effect.gen(function* () {
      const api = yield* apiWith(() =>
        Effect.as(
          Effect.sleep("60 seconds"),
          Response.json({ accepted: true, requestId: "req-1", outcome: "reset" }),
        ),
      );
      const fiber = yield* api
        .redeemResetCredit("https://iris.test", "token", input)
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("61 seconds");
      expect(yield* Fiber.join(fiber)).toBe("reset");
    }),
  );

  it.effect(
    "bounds the request and its body by one timeout, and says the reset may have applied",
    () =>
      Effect.gen(function* () {
        const api = yield* apiWith(() => Effect.as(Effect.sleep("60 seconds"), stalledBody()));
        const fiber = yield* api
          .redeemResetCredit("https://iris.test", "token", input)
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("89 seconds");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        const failure = yield* Fiber.join(fiber);
        expect(failure.transient).toBe(true);
        expect(failure.detail).toContain("may have applied");
        expect(failure.detail).toContain("will not spend a second credit");
      }),
  );

  it.effect("says the reset may have applied when the connection fails", () =>
    Effect.gen(function* () {
      const api = yield* apiWith((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "reset by peer" }),
          }),
        ),
      );
      const failure = yield* api
        .redeemResetCredit("https://iris.test", "token", input)
        .pipe(Effect.flip);
      expect(failure.transient).toBe(true);
      expect(failure.detail).toContain("may have applied");
    }),
  );

  it.effect("carries the gateway's refusal: its status, code and reason", () =>
    Effect.gen(function* () {
      const api = yield* apiWith(() =>
        Effect.succeed(
          new Response(
            JSON.stringify({ code: "conflict", detail: "No redeemable weekly reset grant" }),
            { status: 409 },
          ),
        ),
      );
      const failure = yield* api
        .redeemResetCredit("https://iris.test", "token", input)
        .pipe(Effect.flip);
      expect(failure.status).toBe(409);
      expect(failure.code).toBe("conflict");
      expect(failure.detail).toBe("No redeemable weekly reset grant");
    }),
  );
});
