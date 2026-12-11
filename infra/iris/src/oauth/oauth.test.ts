import { describe, expect, it } from "@effect/vitest";
import type { ProviderId } from "@lathe/iris-contract/status";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  ANTHROPIC_CLIENT_ID,
  ANTHROPIC_TOKEN_URL,
  buildAnthropicAuthorizeUrl,
  exchangeAnthropicCode,
  isTerminalRefreshError,
  refreshAnthropicToken,
} from "./anthropic.ts";
import {
  ANTIGRAVITY_API_BASE_URL,
  ANTIGRAVITY_TOKEN_URL,
  ANTIGRAVITY_USER_AGENT,
  ANTIGRAVITY_USERINFO_URL,
  buildAntigravityAuthorizeUrl,
  exchangeAntigravityCode,
  extractCcpaProjectId,
  fetchAntigravityProjectId,
  refreshAntigravityToken,
} from "./antigravity.ts";
import {
  exchangeOpenAIDeviceGrant,
  isTerminalOpenAIRefreshError,
  OPENAI_CODEX_ISSUER,
  OPENAI_CODEX_TOKEN_URL,
  OpenAIDevicePendingError,
  OpenAIDeviceStatusError,
  OpenAIDeviceUnavailableError,
  pollOpenAIDeviceCode,
  refreshOpenAICodexToken,
  requestOpenAIDeviceCode,
} from "./openai.ts";
import { OAuthTokenEndpointError } from "./shared.ts";

const FIXED_TIME_MS = 1_765_465_200_000;
const textEncoder = new TextEncoder();
const isDeviceStatusError = Schema.is(OpenAIDeviceStatusError);

interface CapturedRequest {
  readonly provider: ProviderId;
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly bodyText: string;
}

function makeMockEgress(handler: (req: CapturedRequest) => Response): {
  readonly layer: Layer.Layer<EgressTransport>;
  readonly calls: Array<CapturedRequest>;
} {
  const calls: Array<CapturedRequest> = [];
  const layer = Layer.succeed(EgressTransport, {
    fetch: (provider, request) =>
      Effect.promise(async () => {
        const bodyText =
          request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
        const captured: CapturedRequest = {
          provider,
          url: request.url,
          method: request.method,
          headers: request.headers,
          bodyText,
        };
        calls.push(captured);
        return handler(captured);
      }),
  });
  return { layer, calls };
}

function buildUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Base64Url.encode(textEncoder.encode(JSON.stringify({ alg: "none", typ: "JWT" })));
  const body = Base64Url.encode(textEncoder.encode(JSON.stringify(payload)));
  return `${header}.${body}.sig`;
}

describe("@lathe/iris oauth clients", () => {
  it.effect(
    "refreshes Anthropic tokens via EgressTransport and carries forward unrotated refresh tokens",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_TIME_MS);
        const mock = makeMockEgress(
          () =>
            new Response(
              JSON.stringify({
                access_token: "sk-ant-oat01-fresh",
                expires_in: 3600,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        );

        const token = yield* refreshAnthropicToken("sk-ant-ort01-keep").pipe(
          Effect.provide(mock.layer),
        );

        expect(token.accessToken).toBe("sk-ant-oat01-fresh");
        expect(token.refreshToken).toBe("sk-ant-ort01-keep");
        expect(token.expiresAt).toBe(FIXED_TIME_MS + 3_600_000);
        expect(mock.calls).toHaveLength(1);
        expect(mock.calls[0]?.provider).toBe("anthropic");
        expect(mock.calls[0]?.url).toBe(ANTHROPIC_TOKEN_URL);
        expect(JSON.parse(mock.calls[0]?.bodyText ?? "{}")).toEqual({
          grant_type: "refresh_token",
          refresh_token: "sk-ant-ort01-keep",
          client_id: ANTHROPIC_CLIENT_ID,
        });
      }),
  );

  it.effect("exchanges Anthropic PKCE authorization codes and extracts account identity", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_TIME_MS);
      const authUrl = buildAnthropicAuthorizeUrl({ state: "st-123", challenge: "chal-abc" });
      expect(authUrl).toContain("code=true&client_id=");
      expect(authUrl).toContain("code_challenge=chal-abc");
      expect(authUrl).toContain("state=st-123");

      const mock = makeMockEgress(
        () =>
          new Response(
            JSON.stringify({
              access_token: "sk-ant-oat01-new",
              refresh_token: "sk-ant-ort01-new",
              expires_in: 7200,
              account: { uuid: "acc-uuid-1", email_address: "ops@example.com" },
              organization: { uuid: "org-uuid-9" },
            }),
            { status: 200 },
          ),
      );

      const token = yield* exchangeAnthropicCode({
        code: "code-xyz",
        state: "st-123",
        verifier: "ver-999",
      }).pipe(Effect.provide(mock.layer));

      expect(token.accessToken).toBe("sk-ant-oat01-new");
      expect(token.refreshToken).toBe("sk-ant-ort01-new");
      expect(token.identity).toEqual({
        accountUuid: "acc-uuid-1",
        orgUuid: "org-uuid-9",
        email: "ops@example.com",
      });
    }),
  );

  it.effect("classifies terminal Anthropic and OpenAI refresh errors accurately", () =>
    Effect.gen(function* () {
      const invalidGrantMock = makeMockEgress(
        () =>
          new Response(
            JSON.stringify({ error: "invalid_grant", error_description: "Refresh token revoked" }),
            { status: 400 },
          ),
      );
      const err1 = yield* refreshAnthropicToken("rt-dead").pipe(
        Effect.provide(invalidGrantMock.layer),
        Effect.flip,
      );
      expect(err1).toBeInstanceOf(OAuthTokenEndpointError);
      expect(isTerminalRefreshError(err1)).toBe(true);

      const transientMock = makeMockEgress(
        () => new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 }),
      );
      const err2 = yield* refreshAnthropicToken("rt-ok").pipe(
        Effect.provide(transientMock.layer),
        Effect.flip,
      );
      expect(isTerminalRefreshError(err2)).toBe(false);

      const openAi401Mock = makeMockEgress(
        () =>
          new Response(
            JSON.stringify({ error: { code: "token_expired", message: "Expired refresh token" } }),
            { status: 401 },
          ),
      );
      const err3 = yield* refreshOpenAICodexToken("rt-openai-dead").pipe(
        Effect.provide(openAi401Mock.layer),
        Effect.flip,
      );
      expect(err3).toBeInstanceOf(OAuthTokenEndpointError);
      expect(isTerminalOpenAIRefreshError(err3)).toBe(true);
      expect(openAi401Mock.calls[0]?.provider).toBe("openai_codex");
      expect(openAi401Mock.calls[0]?.url).toBe(OPENAI_CODEX_TOKEN_URL);
    }),
  );

  it.effect("drives OpenAI Codex device-code request, poll, and form token exchange", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_TIME_MS);
      let pollCount = 0;
      const idToken = buildUnsignedJwt({
        sub: "user-sub-1",
        email: "codex@example.com",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-chatgpt-42" },
      });

      const mock = makeMockEgress((req) => {
        if (req.url === `${OPENAI_CODEX_ISSUER}/api/accounts/deviceauth/usercode`) {
          return new Response(
            JSON.stringify({
              device_auth_id: "dev-auth-1",
              user_code: "ABCD-EFGH",
              interval: "5",
            }),
            { status: 200 },
          );
        }
        if (req.url === `${OPENAI_CODEX_ISSUER}/api/accounts/deviceauth/token`) {
          pollCount += 1;
          if (pollCount === 1) {
            return new Response("pending", { status: 403 });
          }
          return new Response(
            JSON.stringify({
              authorization_code: "auth-code-7",
              code_verifier: "pkce-verifier-7",
            }),
            { status: 200 },
          );
        }
        if (req.url === OPENAI_CODEX_TOKEN_URL) {
          return new Response(
            JSON.stringify({
              access_token: "codex-at",
              refresh_token: "codex-rt",
              expires_in: 1800,
              id_token: idToken,
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      });

      const code = yield* requestOpenAIDeviceCode().pipe(Effect.provide(mock.layer));
      expect(code).toEqual({
        deviceAuthId: "dev-auth-1",
        userCode: "ABCD-EFGH",
        verificationUrl: `${OPENAI_CODEX_ISSUER}/codex/device`,
        intervalMs: 5_000,
      });

      const pending = yield* pollOpenAIDeviceCode(code).pipe(
        Effect.provide(mock.layer),
        Effect.flip,
      );
      expect(pending).toBeInstanceOf(OpenAIDevicePendingError);

      const grant = yield* pollOpenAIDeviceCode(code).pipe(Effect.provide(mock.layer));
      expect(grant).toEqual({
        authorizationCode: "auth-code-7",
        codeVerifier: "pkce-verifier-7",
      });

      const token = yield* exchangeOpenAIDeviceGrant(grant).pipe(Effect.provide(mock.layer));
      expect(token.accessToken).toBe("codex-at");
      expect(token.refreshToken).toBe("codex-rt");
      expect(token.identity).toEqual({
        accountId: "acct-chatgpt-42",
        email: "codex@example.com",
      });
      expect(mock.calls[3]?.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(mock.calls[3]?.bodyText).toContain("grant_type=authorization_code");
    }),
  );

  it.effect("distinguishes unavailable and final vs retryable OpenAI device errors", () =>
    Effect.gen(function* () {
      const unavailMock = makeMockEgress(() => new Response("nope", { status: 404 }));
      const unavail = yield* requestOpenAIDeviceCode().pipe(
        Effect.provide(unavailMock.layer),
        Effect.flip,
      );
      expect(unavail).toBeInstanceOf(OpenAIDeviceUnavailableError);

      const deniedMock = makeMockEgress(() => new Response("denied", { status: 400 }));
      const denied = yield* pollOpenAIDeviceCode({
        deviceAuthId: "d1",
        userCode: "U1",
      }).pipe(Effect.provide(deniedMock.layer), Effect.flip);
      expect(denied).toBeInstanceOf(OpenAIDeviceStatusError);
      if (isDeviceStatusError(denied)) {
        expect(denied.isFinal).toBe(true);
      }
    }),
  );

  it.effect(
    "handles Antigravity PKCE exchange, userinfo lookup, CCPA onboarding, and refresh",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_TIME_MS);
        const authUrl = buildAntigravityAuthorizeUrl(
          { state: "g-state", challenge: "g-chal" },
          { clientId: "test-ag-client-id" },
        );
        expect(authUrl).toContain("access_type=offline");
        expect(authUrl).toContain("code_challenge=g-chal");

        let onboardAttempts = 0;
        const mock = makeMockEgress((req) => {
          if (req.url === ANTIGRAVITY_TOKEN_URL) {
            return new Response(
              JSON.stringify({
                access_token: "ya29.antigravity-access",
                refresh_token: "1//antigravity-refresh",
                expires_in: 3600,
              }),
              { status: 200 },
            );
          }
          if (req.url === ANTIGRAVITY_USERINFO_URL) {
            return new Response(JSON.stringify({ id: "google-sub-99", email: "ag@example.com" }), {
              status: 200,
            });
          }
          if (req.url === `${ANTIGRAVITY_API_BASE_URL}/v1internal:loadCodeAssist`) {
            return new Response(
              JSON.stringify({
                allowedTiers: [{ id: "pro-tier", isDefault: true }],
              }),
              { status: 200 },
            );
          }
          if (req.url === `${ANTIGRAVITY_API_BASE_URL}/v1internal:onboardUser`) {
            onboardAttempts += 1;
            if (onboardAttempts === 1) {
              return new Response(JSON.stringify({ done: false }), { status: 200 });
            }
            return new Response(
              JSON.stringify({
                done: true,
                response: { cloudaicompanionProject: { id: "ccpa-proj-777" } },
              }),
              { status: 200 },
            );
          }
          return new Response("not found", { status: 404 });
        });

        const token = yield* exchangeAntigravityCode(
          { code: "google-code-1", verifier: "google-verifier-1" },
          {
            clientId: "test-ag-client-id",
            clientSecret: "test-ag-client-secret",
            onboardPollDelayMs: 0,
          },
        ).pipe(Effect.provide(mock.layer));

        expect(token.accessToken).toBe("ya29.antigravity-access");
        expect(token.refreshToken).toBe("1//antigravity-refresh");
        expect(token.identity).toEqual({
          accountId: "google-sub-99",
          email: "ag@example.com",
          projectId: "ccpa-proj-777",
        });
        expect(mock.calls.every((call) => call.provider === "antigravity")).toBe(true);
        expect(mock.calls[2]?.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);

        const refreshed = yield* refreshAntigravityToken("1//keep-me", {
          clientId: "test-ag-client-id",
          clientSecret: "test-ag-client-secret",
        }).pipe(
          Effect.provide(
            makeMockEgress(
              () =>
                new Response(JSON.stringify({ access_token: "ya29.refreshed", expires_in: 3600 }), {
                  status: 200,
                }),
            ).layer,
          ),
        );
        expect(refreshed.accessToken).toBe("ya29.refreshed");
        expect(refreshed.refreshToken).toBe("1//keep-me");

        expect(extractCcpaProjectId('{"cloudaicompanionProject":"direct-proj"}')).toBe(
          "direct-proj",
        );
        const immediateProj = yield* fetchAntigravityProjectId("ya29.tok").pipe(
          Effect.provide(
            makeMockEgress(
              () => new Response(JSON.stringify({ projectId: "existing-proj-1" }), { status: 200 }),
            ).layer,
          ),
        );
        expect(immediateProj).toBe("existing-proj-1");
      }),
  );
});
