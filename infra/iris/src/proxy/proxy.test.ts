import { describe, expect, it } from "@effect/vitest";
import type { ProviderId } from "@lathe/iris-contract/status";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import type { RequestLogInput } from "../do/LogStore.ts";
import { handleAnthropicMessages } from "./anthropic.ts";
import { handleAntigravityRequest } from "./antigravity.ts";
import { handleCodexRequest } from "./codex.ts";
import { handleJevDecide } from "./jev.ts";
import { handleOpenRouterRequest } from "./openrouter.ts";
import {
  type AcquiredLease,
  type GatewayLeaseCoordinator,
  type LeaseCompletionInput,
  type LeaseFailureInput,
  LeaseUnavailableError,
  type LogRecorder,
  type ProxyHandlerDeps,
} from "./types.ts";

const FIXED_TIME_MS = 1_765_465_200_000;
const textEncoder = new TextEncoder();

interface CapturedUpstreamCall {
  readonly provider: ProviderId;
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly bodyText: string;
}

function makeMockEgress(handler: (call: CapturedUpstreamCall) => Response): {
  readonly layer: Layer.Layer<EgressTransport>;
  readonly calls: Array<CapturedUpstreamCall>;
} {
  const calls: Array<CapturedUpstreamCall> = [];
  const layer = Layer.succeed(EgressTransport, {
    fetch: (provider, request) =>
      Effect.promise(async () => {
        const bodyText =
          request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
        const captured: CapturedUpstreamCall = {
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

function makeStreamBody(chunks: ReadonlyArray<string>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(textEncoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeTestHarness(leases: ReadonlyArray<AcquiredLease>): {
  readonly deps: ProxyHandlerDeps;
  readonly failures: Array<LeaseFailureInput>;
  readonly completions: Array<LeaseCompletionInput>;
  readonly logs: Array<RequestLogInput>;
} {
  let index = 0;
  const failures: Array<LeaseFailureInput> = [];
  const completions: Array<LeaseCompletionInput> = [];
  const logs: Array<RequestLogInput> = [];

  const coordinator: GatewayLeaseCoordinator = {
    acquire: () => {
      const lease = leases[index++];
      if (!lease) {
        return Effect.fail(
          new LeaseUnavailableError({
            status: 429,
            errorType: "rate_limit_error",
            detail: "no accounts available",
          }),
        );
      }
      return Effect.succeed(lease);
    },
    failAndReacquire: (failure) => {
      failures.push(failure);
      const lease = leases[index++];
      if (!lease) {
        return Effect.fail(
          new LeaseUnavailableError({
            status: 429,
            errorType: "rate_limit_error",
            detail: "all accounts exhausted",
          }),
        );
      }
      return Effect.succeed(lease);
    },
    complete: (input) =>
      Effect.sync(() => {
        completions.push(input);
      }),
  };

  const logRecorder: LogRecorder = {
    appendRequest: (entry) =>
      Effect.sync(() => {
        logs.push(entry);
      }),
  };

  return {
    deps: { coordinator, logRecorder, identity: "zeus" },
    failures,
    completions,
    logs,
  };
}

const cryptoLayer = Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto);

describe("@lathe/iris streaming LLM proxy handlers", () => {
  it.effect(
    "streams native Anthropic /v1/messages with byte surgery, quota headers, and usage tap",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_TIME_MS);

        const harness = makeTestHarness([
          {
            leaseId: "lease-1",
            credential: {
              accountId: "acc-1",
              accountName: "claude-main",
              provider: "anthropic",
              accountType: "oauth",
              accessToken: "sk-ant-oat01-live",
              accountUuid: "22222222-2222-2222-2222-222222222222",
            },
          },
        ]);

        const sseChunks = [
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":1200,"cache_read_input_tokens":400}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello!"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":350}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ];

        const mock = makeMockEgress(
          () =>
            new Response(makeStreamBody(sseChunks), {
              status: 200,
              headers: {
                "content-type": "text/event-stream",
                "anthropic-ratelimit-unified-status": "allowed",
                "anthropic-ratelimit-unified-5h-utilization": "0.38",
                "anthropic-ratelimit-unified-5h-reset": "1765480000",
              },
            }),
        );

        const rawBody =
          '{"model":"claude-sonnet-4-6[1m]","metadata":{"user_id":"user_x_account_11111111-1111-1111-1111-111111111111_session_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"},"messages":[{"role":"user","content":"hi"}],"stream":true}';
        const req = new Request("https://iris.example.com/v1/messages?beta=true", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "client-dummy-key",
          },
          body: rawBody,
        });

        const result = yield* handleAnthropicMessages(req, harness.deps).pipe(
          Effect.provide(Layer.mergeAll(mock.layer, cryptoLayer)),
        );

        expect(result.response.status).toBe(200);
        const streamedText = yield* Effect.promise(() => result.response.text());
        expect(streamedText).toContain("Hello!");

        yield* result.onComplete;

        expect(mock.calls).toHaveLength(1);
        expect(mock.calls[0]?.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
        expect(mock.calls[0]?.headers.get("authorization")).toBe("Bearer sk-ant-oat01-live");
        expect(mock.calls[0]?.headers.get("x-api-key")).toBeNull();
        // Verify byte-level surgery stripped [1m] and rewrote the account UUID.
        expect(mock.calls[0]?.bodyText).toContain('"model":"claude-sonnet-4-6"');
        expect(mock.calls[0]?.bodyText).toContain("account_22222222-2222-2222-2222-222222222222");
        expect(mock.calls[0]?.bodyText).not.toContain("11111111-1111-1111-1111-111111111111");

        expect(harness.completions).toHaveLength(1);
        expect(harness.completions[0]?.inputTokens).toBe(1200);
        expect(harness.completions[0]?.outputTokens).toBe(350);
        expect(harness.completions[0]?.cacheReadTokens).toBe(400);
        expect(harness.completions[0]?.quota?.util5h).toBeCloseTo(0.38);
        expect(harness.completions[0]?.costUsd).toBeGreaterThan(0);

        expect(harness.logs).toHaveLength(1);
        expect(harness.logs[0]?.model).toBe("claude-sonnet-4-6");
        expect(harness.logs[0]?.account).toBe("claude-main");
      }),
  );

  it.effect(
    "performs pre-commit 429 retry failover via failAndReacquire before committing bytes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_TIME_MS);

        const harness = makeTestHarness([
          {
            leaseId: "lease-1",
            credential: {
              accountId: "acc-1",
              accountName: "claude-1",
              provider: "anthropic",
              accountType: "oauth",
              accessToken: "tok-1",
            },
          },
          {
            leaseId: "lease-2",
            credential: {
              accountId: "acc-2",
              accountName: "claude-2",
              provider: "anthropic",
              accountType: "oauth",
              accessToken: "tok-2",
            },
          },
        ]);

        let callNum = 0;
        const mock = makeMockEgress(() => {
          callNum += 1;
          if (callNum === 1) {
            return new Response('{"type":"error","error":{"type":"rate_limit_error"}}', {
              status: 429,
              headers: {
                "anthropic-ratelimit-unified-status": "rejected",
                "anthropic-ratelimit-unified-5h-utilization": "1.0",
              },
            });
          }
          return new Response(
            makeStreamBody([
              'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50}}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":20}}\n\n',
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        });

        const req = new Request("https://iris.example.com/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"model":"claude-opus-4-6","messages":[{"role":"user","content":"ping"}],"stream":true}',
        });

        const result = yield* handleAnthropicMessages(req, harness.deps).pipe(
          Effect.provide(Layer.mergeAll(mock.layer, cryptoLayer)),
        );

        expect(result.response.status).toBe(200);
        yield* Effect.promise(() => result.response.text());
        yield* result.onComplete;

        expect(mock.calls).toHaveLength(2);
        expect(mock.calls[0]?.headers.get("authorization")).toBe("Bearer tok-1");
        expect(mock.calls[1]?.headers.get("authorization")).toBe("Bearer tok-2");
        expect(harness.failures).toHaveLength(1);
        expect(harness.failures[0]?.accountId).toBe("acc-1");
        expect(harness.failures[0]?.reason).toBe("quota_rejected");
        expect(harness.completions[0]?.accountId).toBe("acc-2");
      }),
  );

  it.effect(
    "translates Anthropic Messages requests routed to OpenAI Responses and Antigravity CCPA",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_TIME_MS);

        // 1) OpenAI translated SSE route
        const openAiHarness = makeTestHarness([
          {
            leaseId: "lease-oai",
            credential: {
              accountId: "oai-1",
              accountName: "openai-key",
              provider: "openai_api",
              accountType: "api_key",
              apiKey: "sk-openai-live",
            },
            route: {
              provider: "openai_api",
              targetModel: "gpt-5.4",
              pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
            },
          },
        ]);

        const openAiSse = [
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"item_1","delta":"Hi from OpenAI"}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":100,"output_tokens":25,"input_tokens_details":{"cached_tokens":20}}}}\n\n',
        ];
        const openAiMock = makeMockEgress(
          () =>
            new Response(makeStreamBody(openAiSse), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        );

        const anthropicBody = JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 256,
          stream: true,
          messages: [{ role: "user", content: "hello" }],
        });

        const oaiRes = yield* handleAnthropicMessages(
          new Request("https://iris.example.com/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: anthropicBody,
          }),
          openAiHarness.deps,
        ).pipe(Effect.provide(Layer.mergeAll(openAiMock.layer, cryptoLayer)));

        expect(oaiRes.response.status).toBe(200);
        const oaiSseText = yield* Effect.promise(() => oaiRes.response.text());
        yield* oaiRes.onComplete;

        expect(openAiMock.calls[0]?.url).toBe("https://api.openai.com/v1/responses");
        expect(openAiMock.calls[0]?.provider).toBe("openai_api");
        expect(oaiSseText).toContain("event: message_start");
        expect(oaiSseText).toContain("Hi from OpenAI");
        expect(oaiSseText).toContain("event: message_stop");
        expect(openAiHarness.completions[0]?.inputTokens).toBe(80);
        expect(openAiHarness.completions[0]?.cacheReadTokens).toBe(20);
        expect(openAiHarness.completions[0]?.outputTokens).toBe(25);
        expect(openAiHarness.completions[0]?.costUsd).toBeGreaterThan(0);

        // 2) Antigravity translated SSE route
        const agHarness = makeTestHarness([
          {
            leaseId: "lease-ag",
            credential: {
              accountId: "ag-1",
              accountName: "ag-ultra",
              provider: "antigravity",
              accountType: "oauth",
              accessToken: "ya29.ag-tok",
              projectId: "proj-ag-1",
            },
            route: {
              provider: "antigravity",
              targetModel: "gemini-2.5-pro",
            },
          },
        ]);

        const agSse = [
          'data: {"response":{"responseId":"resp_ag_1","candidates":[{"content":{"parts":[{"text":"Hi from Gemini"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":60,"candidatesTokenCount":15}}}\n\n',
        ];
        const agMock = makeMockEgress(
          () =>
            new Response(makeStreamBody(agSse), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        );

        const agRes = yield* handleAnthropicMessages(
          new Request("https://iris.example.com/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: anthropicBody,
          }),
          agHarness.deps,
        ).pipe(Effect.provide(Layer.mergeAll(agMock.layer, cryptoLayer)));

        expect(agRes.response.status).toBe(200);
        const agSseText = yield* Effect.promise(() => agRes.response.text());
        yield* agRes.onComplete;

        expect(agMock.calls[0]?.url).toBe(
          "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        );
        expect(agMock.calls[0]?.bodyText).toContain('"project":"proj-ag-1"');
        expect(agSseText).toContain("event: message_start");
        expect(agSseText).toContain("Hi from Gemini");
        expect(agSseText).toContain("event: message_stop");
        expect(agHarness.completions[0]?.inputTokens).toBe(60);
        expect(agHarness.completions[0]?.outputTokens).toBe(15);
      }),
  );

  it.effect(
    "handles Codex OpenRouter Tool Shim route (flattens namespace tools and restores SSE calls)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_TIME_MS);

        const harness = makeTestHarness([
          {
            leaseId: "lease-codex-or",
            credential: {
              accountId: "or-1",
              accountName: "openrouter-main",
              provider: "openrouter",
              accountType: "api_key",
              apiKey: "sk-or-live",
            },
            route: {
              provider: "openrouter",
              targetModel: "openai/gpt-5.4",
              routeKind: "codex",
              maxOutputTokens: 16_384,
              pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
            },
          },
        ]);

        const mock = makeMockEgress(
          () =>
            new Response(
              makeStreamBody([
                'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call_1","name":"git__status","arguments":"{}"}}\n\n',
                'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"call_1","name":"git__status","arguments":"{}"}],"usage":{"input_tokens":400,"output_tokens":60}}}\n\n',
              ]),
              { status: 200, headers: { "content-type": "text/event-stream" } },
            ),
        );

        const codexReqBody = JSON.stringify({
          model: "gpt-5.4",
          stream: true,
          tools: [
            {
              type: "namespace",
              name: "git",
              description: "Git helpers",
              tools: [{ type: "function", name: "status", parameters: { type: "object" } }],
            },
          ],
          input: [{ role: "user", content: "check git status" }],
        });

        const result = yield* handleCodexRequest(
          new Request("https://iris.example.com/codex/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json", session_id: "sess-codex-1" },
            body: codexReqBody,
          }),
          harness.deps,
        ).pipe(Effect.provide(Layer.mergeAll(mock.layer, cryptoLayer)));

        expect(result.response.status).toBe(200);
        const restoredSse = yield* Effect.promise(() => result.response.text());
        yield* result.onComplete;

        // Outbound request had model rewritten, namespace flattened to git__status, and max_output_tokens injected.
        expect(mock.calls[0]?.provider).toBe("openrouter");
        expect(mock.calls[0]?.url).toBe("https://openrouter.ai/api/v1/responses");
        expect(mock.calls[0]?.headers.get("x-session-id")).toBe("sess-codex-1");
        expect(mock.calls[0]?.bodyText).toContain('"model":"openai/gpt-5.4"');
        expect(mock.calls[0]?.bodyText).toContain('"name":"git__status"');
        expect(mock.calls[0]?.bodyText).toContain('"max_output_tokens":16384');

        // Inbound SSE restored git__status -> name:"status", namespace:"git"!
        expect(restoredSse).toContain('"name":"status"');
        expect(restoredSse).toContain('"namespace":"git"');
        expect(harness.completions[0]?.inputTokens).toBe(400);
        expect(harness.completions[0]?.outputTokens).toBe(60);
        expect(harness.completions[0]?.costUsd).toBeGreaterThan(0);
      }),
  );

  it.effect("handles native Codex, OpenRouter, Antigravity CCPA, and Jev decision routes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_TIME_MS);

      // 1) Native Codex pass-through
      const codexHarness = makeTestHarness([
        {
          leaseId: "lease-c1",
          credential: {
            accountId: "c1",
            accountName: "codex-pro",
            provider: "openai_codex",
            accountType: "oauth",
            accessToken: "codex-at",
            accountExtId: "chatgpt-acc-7",
          },
        },
      ]);
      const codexMock = makeMockEgress(
        () =>
          new Response(
            makeStreamBody([
              'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":20}}}\n\n',
            ]),
            {
              status: 200,
              headers: {
                "content-type": "text/event-stream",
                "x-codex-primary-window-minutes": "300",
                "x-codex-primary-used-percent": "25",
                "x-codex-primary-reset-after-seconds": "600",
              },
            },
          ),
      );
      const codexRes = yield* handleCodexRequest(
        new Request("https://iris.example.com/codex/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-openai-actor-authorization": "should-be-stripped",
          },
          body: '{"model":"gpt-5.4","input":[]}',
        }),
        codexHarness.deps,
      ).pipe(Effect.provide(Layer.mergeAll(codexMock.layer, cryptoLayer)));
      yield* Effect.promise(() => codexRes.response.text());
      yield* codexRes.onComplete;

      expect(codexMock.calls[0]?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(codexMock.calls[0]?.headers.get("chatgpt-account-id")).toBe("chatgpt-acc-7");
      expect(codexMock.calls[0]?.headers.get("x-openai-actor-authorization")).toBeNull();
      expect(codexHarness.completions[0]?.quota?.util5h).toBeCloseTo(0.25);

      // 2) Native OpenRouter /openrouter/v1/*
      const orHarness = makeTestHarness([
        {
          leaseId: "lease-or-native",
          credential: {
            accountId: "or-1",
            accountName: "or-main",
            provider: "openrouter",
            accountType: "api_key",
            apiKey: "sk-or-native",
          },
        },
      ]);
      const orMock = makeMockEgress(
        () =>
          new Response(
            JSON.stringify({ id: "cmpl_1", usage: { prompt_tokens: 200, completion_tokens: 40 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      );
      const orRes = yield* handleOpenRouterRequest(
        new Request("https://iris.example.com/openrouter/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"model":"anthropic/claude-sonnet-4-6","messages":[]}',
        }),
        orHarness.deps,
      ).pipe(Effect.provide(Layer.mergeAll(orMock.layer, cryptoLayer)));
      yield* Effect.promise(() => orRes.response.text());
      yield* orRes.onComplete;
      expect(orMock.calls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(orHarness.completions[0]?.inputTokens).toBe(200);
      expect(orHarness.completions[0]?.outputTokens).toBe(40);

      // 3) Native Antigravity /antigravity/*
      const agHarness = makeTestHarness([
        {
          leaseId: "lease-ag-native",
          credential: {
            accountId: "ag-1",
            accountName: "ag-main",
            provider: "antigravity",
            accountType: "oauth",
            accessToken: "ya29.ag",
          },
        },
      ]);
      const agMock = makeMockEgress(
        () =>
          new Response(
            makeStreamBody([
              'data: {"response":{"usageMetadata":{"promptTokenCount":300,"candidatesTokenCount":50}}}\n\n',
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      );
      const agRes = yield* handleAntigravityRequest(
        new Request(
          "https://iris.example.com/antigravity/v1internal:streamGenerateContent?alt=sse",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: '{"model":"gemini-2.5-pro","request":{}}',
          },
        ),
        agHarness.deps,
      ).pipe(Effect.provide(Layer.mergeAll(agMock.layer, cryptoLayer)));
      yield* Effect.promise(() => agRes.response.text());
      yield* agRes.onComplete;
      expect(agMock.calls[0]?.url).toBe(
        "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      );
      expect(agHarness.completions[0]?.inputTokens).toBe(300);
      expect(agHarness.completions[0]?.outputTokens).toBe(50);

      // 4) Jev decision route POST /v1/jev/decide
      const jevHarness = makeTestHarness([
        {
          leaseId: "lease-jev",
          credential: {
            accountId: "or-jev",
            accountName: "or-main",
            provider: "openrouter",
            accountType: "api_key",
            apiKey: "sk-or-jev",
          },
        },
      ]);
      const jevMock = makeMockEgress(
        () =>
          new Response(
            JSON.stringify({
              model: "typesafe/jev-v1",
              answers: {
                needs_escalation: { type: "noul", noul: 0.91 },
                route: {
                  type: "choice",
                  choice: "fast",
                  probabilities: { fast: 0.85, deep: 0.15 },
                  confidence: 0.85,
                },
              },
              usage: { input_tokens: 120, output_tokens: 18, cost: 0.00042 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      );

      const jevRes = yield* handleJevDecide(
        new Request("https://iris.example.com/v1/jev/decide", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            state: "User asks to summarize a 3-line diff",
            questions: {
              needs_escalation: { type: "noul", instructions: "Should this escalate to a human?" },
              route: {
                type: "choice",
                instructions: "Pick latency tier",
                criteria: { fast: "Quick response", deep: "Thorough analysis" },
              },
            },
          }),
        }),
        { enabled: true, model: "typesafe/jev-v1" },
        jevHarness.deps,
      ).pipe(Effect.provide(Layer.mergeAll(jevMock.layer, cryptoLayer)));

      expect(jevRes.response.status).toBe(200);
      const jevPayload = JSON.parse(yield* Effect.promise(() => jevRes.response.text()));
      yield* jevRes.onComplete;

      expect(jevMock.calls[0]?.url).toBe("https://openrouter.ai/api/v1/decisions");
      expect(jevPayload.model).toBe("typesafe/jev-v1");
      expect(jevPayload.costSource).toBe("reported");
      expect(jevPayload.costUsd).toBeCloseTo(0.00042);
      expect(jevPayload.answers.needs_escalation.noul).toBe(0.91);
      expect(jevPayload.answers.route.choice).toBe("fast");
      expect(jevHarness.logs[0]?.kind).toBe("jev");
      expect(jevHarness.logs[0]?.questions).toBe(2);
    }),
  );
});
