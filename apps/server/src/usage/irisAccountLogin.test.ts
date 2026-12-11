import { describe, expect, it } from "@effect/vitest";
import { UsageLimitSourceId, type UsageLimitSourceAccountLogin } from "@lathe/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { makeIrisAccountLogin } from "./irisAccountLogin.ts";

const sourceId = UsageLimitSourceId.make("iris");
const target = { baseUrl: "https://iris.test", token: Effect.succeed("access-token") };

const pasteView = {
  sessionId: "s1",
  accountName: "claude-1",
  provider: "anthropic",
  method: "paste",
  status: "awaiting_user",
  authorizeUrl: "https://claude.com/cai/oauth/authorize?state=x",
  createdAt: Date.parse("2026-10-06T02:03:03.786Z"),
  expiresAt: Date.parse("2026-10-06T02:18:03.786Z"),
  updatedAt: Date.parse("2026-10-06T02:03:03.786Z"),
};
const deviceView = {
  sessionId: "s2",
  accountName: "codex-1",
  provider: "openai_codex",
  method: "device",
  status: "awaiting_user",
  userCode: "ABCD-EFGH",
  verificationUri: "https://auth.openai.com/codex/device",
  createdAt: Date.parse("2026-10-06T02:15:00Z"),
  expiresAt: Date.parse("2026-10-06T02:30:00Z"),
  updatedAt: Date.parse("2026-10-06T02:15:00Z"),
};
const ok = (session: unknown) => ({ status: 200, body: { ok: true, session } });

interface Seen {
  readonly procedure: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

/** Answers each `/v2/rpc` call with the next scripted reply for its procedure. */
function fixture(replies: Record<string, Array<{ status: number; body?: unknown }>>) {
  const seen: Seen[] = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const procedure = new URL(request.url).pathname.replace(/^\/v2\/rpc\//, "");
      const raw =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
      seen.push({
        procedure,
        authorization: request.headers.authorization,
        body: JSON.parse(raw),
      });
      const queue = replies[procedure] ?? [];
      const reply = queue.length > 1 ? queue.shift()! : (queue[0] ?? { status: 404 });
      const response =
        reply.body === undefined
          ? new Response(null, { status: reply.status })
          : Response.json(reply.body, { status: reply.status });
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  return { http, seen };
}

const make = (http: HttpClient.HttpClient) =>
  makeIrisAccountLogin.pipe(Effect.provideService(HttpClient.HttpClient, http));

const only = (logins: ReadonlyArray<UsageLimitSourceAccountLogin>) => {
  expect(logins).toHaveLength(1);
  return logins[0]!;
};

describe("makeIrisAccountLogin", () => {
  it.effect("starts a paste login with the operator's token and publishes it", () =>
    Effect.gen(function* () {
      const { http, seen } = fixture({ "gateway.startRelogin": [ok(pasteView)] });
      const logins = yield* make(http);
      const result = yield* logins.run(
        sourceId,
        { sourceId, account: "claude-1", action: "start" },
        target,
      );
      expect(result.login?.authorizeUrl).toBe(pasteView.authorizeUrl);
      expect(seen[0]).toEqual({
        procedure: "gateway.startRelogin",
        authorization: "Bearer access-token",
        body: { accountName: "claude-1" },
      });
      const published = only(yield* logins.sessions(sourceId));
      expect(published).toMatchObject({
        account: "claude-1",
        sessionId: "s1",
        mode: "paste",
        state: "awaiting_code",
        expiresAt: "2026-10-06T02:18:03.786Z",
      });
    }),
  );

  it.effect("keeps a refused code's session open with the gateway's refusal", () =>
    Effect.gen(function* () {
      const { http, seen } = fixture({
        "gateway.startRelogin": [ok(pasteView)],
        "gateway.submitReloginCode": [
          {
            status: 400,
            body: { ok: false, code: "invalid_code", detail: "that code did not work" },
          },
        ],
      });
      const logins = yield* make(http);
      yield* logins.run(sourceId, { sourceId, account: "claude-1", action: "start" }, target);
      const result = yield* logins.run(
        sourceId,
        { sourceId, account: "claude-1", action: "submit", code: "nope" },
        target,
      );
      expect(seen[1]?.body).toEqual({ sessionId: "s1", codeOrUrl: "nope" });
      expect(result.login).toMatchObject({
        state: "awaiting_code",
        errorCode: "invalid_code",
        error: "that code did not work",
      });
      expect(only(yield* logins.sessions(sourceId)).errorCode).toBe("invalid_code");
    }),
  );

  it.effect("polls a device login until the gateway reports it finished", () =>
    Effect.gen(function* () {
      const { http, seen } = fixture({
        "gateway.startRelogin": [ok(deviceView)],
        "gateway.pollReloginDevice": [ok(deviceView), ok({ ...deviceView, status: "succeeded" })],
      });
      const logins = yield* make(http);
      yield* logins.run(sourceId, { sourceId, account: "codex-1", action: "start" }, target);
      const started = only(yield* logins.sessions(sourceId));
      expect(started).toMatchObject({
        state: "awaiting_approval",
        userCode: "ABCD-EFGH",
        verificationUrl: "https://auth.openai.com/codex/device",
      });
      yield* TestClock.adjust("3 seconds");
      expect(only(yield* logins.sessions(sourceId)).state).toBe("awaiting_approval");
      yield* TestClock.adjust("3 seconds");
      expect(only(yield* logins.sessions(sourceId)).state).toBe("completed");
      const polls = () => seen.filter((call) => call.procedure === "gateway.pollReloginDevice");
      expect(polls()[0]?.body).toEqual({ sessionId: "s2" });
      const count = polls().length;
      yield* TestClock.adjust("30 seconds");
      expect(polls()).toHaveLength(count);
    }),
  );

  it.effect("drops a finished login from the snapshot after a minute", () =>
    Effect.gen(function* () {
      const { http } = fixture({
        "gateway.startRelogin": [ok(pasteView)],
        "gateway.submitReloginCode": [ok({ ...pasteView, status: "succeeded" })],
      });
      const logins = yield* make(http);
      yield* logins.run(sourceId, { sourceId, account: "claude-1", action: "start" }, target);
      yield* logins.run(
        sourceId,
        { sourceId, account: "claude-1", action: "submit", code: "good" },
        target,
      );
      expect(only(yield* logins.sessions(sourceId)).state).toBe("completed");
      yield* TestClock.adjust("61 seconds");
      expect(yield* logins.sessions(sourceId)).toHaveLength(0);
    }),
  );

  it.effect("cancels on the gateway and forgets the login", () =>
    Effect.gen(function* () {
      const { http, seen } = fixture({
        "gateway.startRelogin": [ok(pasteView)],
        "gateway.cancelRelogin": [ok({ ...pasteView, status: "cancelled" })],
      });
      const logins = yield* make(http);
      yield* logins.run(sourceId, { sourceId, account: "claude-1", action: "start" }, target);
      const result = yield* logins.run(
        sourceId,
        { sourceId, account: "claude-1", action: "cancel" },
        target,
      );
      expect(result.login).toBe(undefined);
      expect(seen[1]).toMatchObject({
        procedure: "gateway.cancelRelogin",
        body: { sessionId: "s1" },
      });
      expect(yield* logins.sessions(sourceId)).toHaveLength(0);
    }),
  );

  it.effect("reports the gateway's reason when it refuses to start", () =>
    Effect.gen(function* () {
      const { http } = fixture({
        "gateway.startRelogin": [
          {
            status: 400,
            body: {
              ok: false,
              code: "wrong_mode",
              detail: "Account 'or-1' uses API key authentication",
            },
          },
        ],
      });
      const logins = yield* make(http);
      const exit = yield* logins
        .run(sourceId, { sourceId, account: "or-1", action: "start" }, target)
        .pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("uses API key");
      expect(yield* logins.sessions(sourceId)).toHaveLength(0);
    }),
  );
});
