import type { ProviderId } from "@lathe/iris-contract/status";
import {
  EMPTY_USAGE,
  estimateProviderListPriceUsd,
  estimateUsd,
  extractUsage,
  extractUsageOpenAI,
  type Usage,
} from "@lathe/iris-core/billing";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import {
  extractModel,
  extractSessionId,
  rewriteAccountUuid,
  setModel,
  stripModelSuffix,
} from "@lathe/iris-core/message";
import { classifyQuota429, parseQuotaHeaders, snapshotToQuotaState } from "@lathe/iris-core/quota";
import {
  createAntigravityStreamTranslator,
  translateRequest as translateAntigravityRequest,
  translateResponse as translateAntigravityResponse,
} from "@lathe/iris-core/translate/antigravity";
import {
  createOpenAIStreamTranslator,
  translateRequest as translateOpenAIRequest,
  translateResponse as translateOpenAIResponse,
} from "@lathe/iris-core/translate/openai";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Either from "effect/Result";
import * as Schema from "effect/Schema";

import { ANTIGRAVITY_USER_AGENT } from "../oauth/antigravity.ts";
import {
  type AcquiredLease,
  anthropicErrorResponse,
  copyRequestHeaders,
  copyResponseHeaders,
  DEFAULT_MAX_PRECOMMIT_ATTEMPTS,
  drainResponseBody,
  failureReasonFromStatus,
  generateRequestId,
  isRetryableStatus,
  isSseContentType,
  LeaseUnavailableError,
  leaseUnavailableResponse,
  mergeHeadTailBytes,
  pricerFromRoutePricing,
  type ProxyHandlerDeps,
  type ProxyHandlerResult,
  readRequestBytes,
  resolveUpstreamBaseUrl,
} from "./types.ts";
import { DEFAULT_TAP_LIMIT_BYTES, tapResponseStream } from "./usageTap.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const isLeaseUnavailableError = Schema.is(LeaseUnavailableError);

function buildNativeAnthropicUpstreamRequest(params: {
  readonly incoming: Request;
  readonly body: Uint8Array;
  readonly lease: AcquiredLease;
  readonly provider: ProviderId;
  readonly upstreamOverrides?: Partial<Readonly<Record<ProviderId, string>>> | undefined;
}): Request {
  const url = new URL(params.incoming.url);
  const baseUrl = resolveUpstreamBaseUrl(
    params.provider,
    params.lease.credential,
    params.upstreamOverrides,
  );
  const upstreamPath =
    url.pathname === "/v1/messages/count_tokens" ? "/v1/messages/count_tokens" : "/v1/messages";
  const targetUrl = `${baseUrl}${upstreamPath}${url.search}`;

  const headers = copyRequestHeaders(params.incoming.headers, [
    "authorization",
    "x-api-key",
    "accept-encoding",
  ]);
  headers.set("accept-encoding", "identity");
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  if (params.lease.credential.accountType === "oauth") {
    headers.set("authorization", `Bearer ${params.lease.credential.accessToken ?? ""}`);
  } else if (params.provider === "openrouter") {
    headers.set("authorization", `Bearer ${params.lease.credential.apiKey ?? ""}`);
  } else {
    headers.set("x-api-key", params.lease.credential.apiKey ?? "");
  }

  const bodyCopy = new Uint8Array(params.body.byteLength);
  bodyCopy.set(params.body);

  return new Request(targetUrl, {
    method: params.incoming.method,
    headers,
    body: bodyCopy,
  });
}

function buildTranslatedOpenAIUpstreamRequest(params: {
  readonly translatedBody: string;
  readonly lease: AcquiredLease;
  readonly upstreamOverrides?: Partial<Readonly<Record<ProviderId, string>>> | undefined;
}): Request {
  const baseUrl = resolveUpstreamBaseUrl(
    "openai_api",
    params.lease.credential,
    params.upstreamOverrides,
  );
  return new Request(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.lease.credential.apiKey ?? params.lease.credential.accessToken ?? ""}`,
      "accept-encoding": "identity",
    },
    body: params.translatedBody,
  });
}

function buildTranslatedAntigravityUpstreamRequest(params: {
  readonly translatedBody: string;
  readonly stream: boolean;
  readonly lease: AcquiredLease;
  readonly upstreamOverrides?: Partial<Readonly<Record<ProviderId, string>>> | undefined;
}): Request {
  const baseUrl = resolveUpstreamBaseUrl(
    "antigravity",
    params.lease.credential,
    params.upstreamOverrides,
  );
  const suffix = params.stream
    ? "/v1internal:streamGenerateContent?alt=sse"
    : "/v1internal:generateContent";
  return new Request(`${baseUrl}${suffix}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.lease.credential.accessToken ?? ""}`,
      "user-agent": ANTIGRAVITY_USER_AGENT,
      "accept-encoding": "identity",
    },
    body: params.translatedBody,
  });
}

function pipeOpenAIStreamToAnthropicSse(
  source: ReadableStream<Uint8Array>,
  requestedModel: string,
): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly usagePromise: Promise<{ readonly usage: Usage; readonly error?: string | undefined }>;
} {
  let resolveUsage!: (value: {
    readonly usage: Usage;
    readonly error?: string | undefined;
  }) => void;
  const usagePromise = new Promise<{ readonly usage: Usage; readonly error?: string | undefined }>(
    (resolve) => {
      resolveUsage = resolve;
    },
  );

  let controllerRef: TransformStreamDefaultController<Uint8Array> | undefined;
  const translator = createOpenAIStreamTranslator(requestedModel, (frame) => {
    controllerRef?.enqueue(textEncoder.encode(frame));
  });

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    transform(chunk, controller) {
      controllerRef = controller;
      translator.push(chunk);
    },
    flush(controller) {
      controllerRef = controller;
      const done = translator.finish();
      resolveUsage({
        usage: {
          inputTokens: done.result.usage.inputTokens,
          outputTokens: done.result.usage.outputTokens,
          cacheCreationInputTokens: 0,
          cacheCreation5m: 0,
          cacheCreation1h: 0,
          cacheReadInputTokens: done.result.usage.cacheReadInputTokens,
        },
        ...(done.error ? { error: done.error.message } : {}),
      });
    },
  });

  return {
    stream: source.pipeThrough(transform),
    usagePromise,
  };
}

function pipeAntigravityStreamToAnthropicSse(
  source: ReadableStream<Uint8Array>,
  requestedModel: string,
): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly usagePromise: Promise<{ readonly usage: Usage; readonly error?: string | undefined }>;
} {
  let resolveUsage!: (value: {
    readonly usage: Usage;
    readonly error?: string | undefined;
  }) => void;
  const usagePromise = new Promise<{ readonly usage: Usage; readonly error?: string | undefined }>(
    (resolve) => {
      resolveUsage = resolve;
    },
  );

  let controllerRef: TransformStreamDefaultController<Uint8Array> | undefined;
  const translator = createAntigravityStreamTranslator(requestedModel, (frame) => {
    controllerRef?.enqueue(textEncoder.encode(frame));
  });

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    transform(chunk, controller) {
      controllerRef = controller;
      translator.push(chunk);
    },
    flush(controller) {
      controllerRef = controller;
      const done = translator.finish();
      resolveUsage({
        usage: {
          inputTokens: done.result.usage.inputTokens,
          outputTokens: done.result.usage.outputTokens,
          cacheCreationInputTokens: 0,
          cacheCreation5m: 0,
          cacheCreation1h: 0,
          cacheReadInputTokens: done.result.usage.cacheReadInputTokens,
        },
        ...(done.error ? { error: done.error.message } : {}),
      });
    },
  });

  return {
    stream: source.pipeThrough(transform),
    usagePromise,
  };
}

/**
 * Streaming Anthropic `/v1/messages` proxy handler.
 *
 * On native Anthropic/OpenRouter pass-through routes, request inspection and
 * model/account-UUID rewrites operate purely at byte level via `@lathe/iris-core/message`
 * without ever calling `JSON.parse` on the request body.
 */
export const handleAnthropicMessages = Effect.fn("iris.proxy.anthropic.messages")(function* (
  request: Request,
  deps: ProxyHandlerDeps,
) {
  const transport = yield* EgressTransport;
  const startedAt = yield* Clock.currentTimeMillis;
  const requestId = yield* generateRequestId();
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_PRECOMMIT_ATTEMPTS);

  const rawBodyResult = yield* readRequestBytes(request).pipe(Effect.result);
  if (Either.isFailure(rawBodyResult)) {
    return {
      response: anthropicErrorResponse(
        400,
        "invalid_request_error",
        "the request body could not be read",
      ),
      onComplete: Effect.void,
    } satisfies ProxyHandlerResult;
  }

  // Byte-level surgery only: strip [1m] suffix and extract model & session id without JSON.parse.
  const strippedBody = stripModelSuffix(rawBodyResult.success);
  const requestedModel = extractModel(strippedBody);
  const sessionId = extractSessionId(strippedBody);
  const identity = deps.identity || sessionId || "";

  const acquireBase = {
    provider: "anthropic" as const,
    model: requestedModel,
    routeKind: "model" as const,
    ...(identity !== "" ? { identity } : {}),
    ...(sessionId !== "" ? { sessionId } : {}),
  };

  const initialLeaseResult = yield* deps.coordinator.acquire(acquireBase).pipe(Effect.result);
  if (Either.isFailure(initialLeaseResult)) {
    return {
      response: leaseUnavailableResponse(initialLeaseResult.failure),
      onComplete: deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "messages",
        provider: "anthropic",
        model: requestedModel,
        account: "",
        accountType: "oauth",
        identity,
        ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
        status: initialLeaseResult.failure.status,
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        error: initialLeaseResult.failure.detail,
      }),
    } satisfies ProxyHandlerResult;
  }

  let lease = initialLeaseResult.success;
  const excludedAccountIds: Array<string> = [];
  let upstreamResponse: Response | undefined;
  let activeProvider: ProviderId = lease.route?.provider ?? lease.credential.provider;
  let activeModel = lease.route?.targetModel || requestedModel;
  let translatedAntigravityStream = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    activeProvider = lease.route?.provider ?? lease.credential.provider;
    activeModel = lease.route?.targetModel || requestedModel;

    let upstreamRequest: Request;
    if (activeProvider === "openai_api") {
      const translatedResult = yield* translateOpenAIRequest(strippedBody, activeModel).pipe(
        Effect.result,
      );
      if (Either.isFailure(translatedResult)) {
        const errStatus = translatedResult.failure._tag === "OpenAIUnsupportedError" ? 400 : 502;
        const errType = errStatus === 400 ? "invalid_request_error" : "api_error";
        const detail = translatedResult.failure.message;
        const onComplete = Effect.all([
          deps.coordinator.complete({
            leaseId: lease.leaseId,
            accountId: lease.credential.accountId,
            provider: activeProvider,
            status: errStatus,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            error: detail,
          }),
          deps.logRecorder.appendRequest({
            id: requestId,
            timestampMs: startedAt,
            kind: "messages",
            provider: activeProvider,
            model: activeModel,
            account: lease.credential.accountName,
            accountType: lease.credential.accountType,
            identity,
            ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
            ...(deps.traceId ? { traceId: deps.traceId } : {}),
            status: errStatus,
            latencyMs: (yield* Clock.currentTimeMillis) - startedAt,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            error: detail,
          }),
        ]).pipe(Effect.asVoid);
        return {
          response: anthropicErrorResponse(errStatus, errType, detail),
          onComplete,
        } satisfies ProxyHandlerResult;
      }
      upstreamRequest = buildTranslatedOpenAIUpstreamRequest({
        translatedBody: translatedResult.success,
        lease,
        upstreamOverrides: deps.upstreamOverrides,
      });
    } else if (activeProvider === "antigravity") {
      const translatedResult = yield* translateAntigravityRequest(
        strippedBody,
        activeModel,
        lease.credential.projectId ?? "",
      ).pipe(Effect.result);
      if (Either.isFailure(translatedResult)) {
        const errStatus =
          translatedResult.failure._tag === "AntigravityUnsupportedError" ? 400 : 502;
        const errType = errStatus === 400 ? "invalid_request_error" : "api_error";
        const detail = translatedResult.failure.message;
        const onComplete = Effect.all([
          deps.coordinator.complete({
            leaseId: lease.leaseId,
            accountId: lease.credential.accountId,
            provider: activeProvider,
            status: errStatus,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            error: detail,
          }),
          deps.logRecorder.appendRequest({
            id: requestId,
            timestampMs: startedAt,
            kind: "messages",
            provider: activeProvider,
            model: activeModel,
            account: lease.credential.accountName,
            accountType: lease.credential.accountType,
            identity,
            ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
            ...(deps.traceId ? { traceId: deps.traceId } : {}),
            status: errStatus,
            latencyMs: (yield* Clock.currentTimeMillis) - startedAt,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            error: detail,
          }),
        ]).pipe(Effect.asVoid);
        return {
          response: anthropicErrorResponse(errStatus, errType, detail),
          onComplete,
        } satisfies ProxyHandlerResult;
      }
      translatedAntigravityStream = translatedResult.success.stream;
      upstreamRequest = buildTranslatedAntigravityUpstreamRequest({
        translatedBody: translatedResult.success.body,
        stream: translatedResult.success.stream,
        lease,
        upstreamOverrides: deps.upstreamOverrides,
      });
    } else {
      // Pure byte-level surgery for native Anthropic / OpenRouter Anthropic-dialect pass-through.
      let outgoingBody = strippedBody;
      if (activeModel !== "" && activeModel !== requestedModel) {
        const rewritten = setModel(outgoingBody, activeModel);
        if (!rewritten.ok) {
          const detail = "the model route could not rewrite the request model";
          const onComplete = deps.coordinator.complete({
            leaseId: lease.leaseId,
            accountId: lease.credential.accountId,
            provider: activeProvider,
            status: 502,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            error: detail,
          });
          return {
            response: anthropicErrorResponse(502, "api_error", detail),
            onComplete,
          } satisfies ProxyHandlerResult;
        }
        outgoingBody = rewritten.body;
      }
      if (
        activeProvider === "anthropic" &&
        lease.credential.accountType === "oauth" &&
        lease.credential.accountUuid
      ) {
        outgoingBody = rewriteAccountUuid(outgoingBody, lease.credential.accountUuid);
      }
      upstreamRequest = buildNativeAnthropicUpstreamRequest({
        incoming: request,
        body: outgoingBody,
        lease,
        provider: activeProvider,
        upstreamOverrides: deps.upstreamOverrides,
      });
    }

    const fetchResult = yield* transport.fetch(activeProvider, upstreamRequest).pipe(Effect.result);
    const attemptNowMs = yield* Clock.currentTimeMillis;

    if (Either.isFailure(fetchResult)) {
      excludedAccountIds.push(lease.credential.accountId);
      if (attempt + 1 < maxAttempts) {
        const nextLeaseResult = yield* deps.coordinator
          .failAndReacquire(
            {
              leaseId: lease.leaseId,
              accountId: lease.credential.accountId,
              provider: activeProvider,
              status: 502,
              reason: "transport_error",
              detail: fetchResult.failure.message,
            },
            {
              ...acquireBase,
              excludeAccountIds: [...excludedAccountIds],
            },
          )
          .pipe(Effect.result);
        if (Either.isSuccess(nextLeaseResult)) {
          lease = nextLeaseResult.success;
          continue;
        }
      }
      const onComplete = Effect.all([
        deps.coordinator.complete({
          leaseId: lease.leaseId,
          accountId: lease.credential.accountId,
          provider: activeProvider,
          status: 502,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          error: fetchResult.failure.message,
        }),
        deps.logRecorder.appendRequest({
          id: requestId,
          timestampMs: startedAt,
          kind: "messages",
          provider: activeProvider,
          model: activeModel,
          account: lease.credential.accountName,
          accountType: lease.credential.accountType,
          identity,
          ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
          ...(deps.traceId ? { traceId: deps.traceId } : {}),
          status: 502,
          latencyMs: attemptNowMs - startedAt,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          error: fetchResult.failure.message,
        }),
      ]).pipe(Effect.asVoid);
      return {
        response: anthropicErrorResponse(502, "api_error", fetchResult.failure.message),
        onComplete,
      } satisfies ProxyHandlerResult;
    }

    const resp = fetchResult.success;
    if (isRetryableStatus(resp.status) && attempt + 1 < maxAttempts) {
      const quotaSnap =
        activeProvider === "anthropic" ? parseQuotaHeaders(resp.headers) : undefined;
      const quotaState =
        quotaSnap && Object.keys(quotaSnap.windows).length > 0
          ? snapshotToQuotaState(quotaSnap, attemptNowMs)
          : undefined;
      const classified =
        resp.status === 429 ? classifyQuota429(resp.headers, attemptNowMs) : undefined;
      excludedAccountIds.push(lease.credential.accountId);

      const nextLeaseResult = yield* deps.coordinator
        .failAndReacquire(
          {
            leaseId: lease.leaseId,
            accountId: lease.credential.accountId,
            provider: activeProvider,
            status: resp.status,
            ...(classified && classified.retryAfterMs > 0
              ? { retryAfterMs: classified.retryAfterMs }
              : {}),
            ...(quotaState ? { quota: quotaState } : {}),
            reason: failureReasonFromStatus(resp.status, classified?.kind === "QuotaRejection"),
          },
          {
            ...acquireBase,
            excludeAccountIds: [...excludedAccountIds],
          },
        )
        .pipe(Effect.result);

      if (Either.isSuccess(nextLeaseResult)) {
        yield* drainResponseBody(resp);
        lease = nextLeaseResult.success;
        continue;
      }
      // If no alternate account is available, commit this response rather than throwing away upstream detail.
      if (isLeaseUnavailableError(nextLeaseResult.failure)) {
        upstreamResponse = resp;
        break;
      }
    }

    upstreamResponse = resp;
    break;
  }

  const finalResponse =
    upstreamResponse ?? anthropicErrorResponse(502, "api_error", "no upstream response produced");
  const committedAtMs = yield* Clock.currentTimeMillis;
  const ttftMs = committedAtMs - startedAt;

  // Handle translated OpenAI response (streaming SSE or JSON).
  if (
    activeProvider === "openai_api" &&
    finalResponse.status >= 200 &&
    finalResponse.status < 300
  ) {
    const pricer = pricerFromRoutePricing(activeModel, lease.route?.pricing);
    if (isSseContentType(finalResponse.headers) && finalResponse.body) {
      const piped = pipeOpenAIStreamToAnthropicSse(
        finalResponse.body,
        requestedModel || activeModel,
      );
      const headers = copyResponseHeaders(finalResponse.headers, ["content-length"]);
      headers.set("content-type", "text/event-stream; charset=utf-8");
      const onComplete = Effect.gen(function* () {
        const result = yield* Effect.promise(() => piped.usagePromise);
        const finishedAt = yield* Clock.currentTimeMillis;
        const routeEst = pricer?.estimateUsd(activeModel, result.usage);
        const listEst =
          routeEst?.known === true
            ? routeEst
            : estimateProviderListPriceUsd(activeProvider, activeModel, result.usage);
        const costUsd = listEst.known ? listEst.usd : undefined;
        yield* deps.coordinator.complete({
          leaseId: lease.leaseId,
          accountId: lease.credential.accountId,
          provider: activeProvider,
          status: finalResponse.status,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          cacheReadTokens: result.usage.cacheReadInputTokens,
          cacheCreationTokens: 0,
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(result.error ? { error: result.error } : {}),
        });
        yield* deps.logRecorder.appendRequest({
          id: requestId,
          timestampMs: startedAt,
          kind: "messages",
          provider: activeProvider,
          model: activeModel,
          account: lease.credential.accountName,
          accountType: lease.credential.accountType,
          identity,
          ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
          ...(deps.traceId ? { traceId: deps.traceId } : {}),
          status: finalResponse.status,
          latencyMs: finishedAt - startedAt,
          ttftMs,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          cacheReadTokens: result.usage.cacheReadInputTokens,
          cacheCreationTokens: 0,
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(result.error ? { error: result.error } : {}),
        });
      });
      return {
        response: new Response(piped.stream, { status: finalResponse.status, headers }),
        onComplete,
      } satisfies ProxyHandlerResult;
    }

    const rawText = yield* Effect.promise(() => finalResponse.text());
    const translatedRes = yield* translateOpenAIResponse(
      rawText,
      requestedModel || activeModel,
    ).pipe(Effect.result);
    const rawUsage = extractUsageOpenAI(rawText);
    const usage =
      rawUsage.inputTokens === 0 && rawUsage.outputTokens === 0 && Either.isSuccess(translatedRes)
        ? extractUsage(translatedRes.success)
        : rawUsage;
    const routeEst = pricer?.estimateUsd(activeModel, usage);
    const listEst =
      routeEst?.known === true
        ? routeEst
        : estimateProviderListPriceUsd(activeProvider, activeModel, usage);
    const costUsd = listEst.known ? listEst.usd : undefined;
    const finishedAt = yield* Clock.currentTimeMillis;
    const responseStatus = Either.isSuccess(translatedRes) ? finalResponse.status : 502;
    const errorMsg = Either.isFailure(translatedRes) ? translatedRes.failure.message : undefined;
    const outResponse = Either.isSuccess(translatedRes)
      ? new Response(translatedRes.success, {
          status: finalResponse.status,
          headers: { "content-type": "application/json" },
        })
      : anthropicErrorResponse(502, "api_error", translatedRes.failure.message);

    const onComplete = Effect.all([
      deps.coordinator.complete({
        leaseId: lease.leaseId,
        accountId: lease.credential.accountId,
        provider: activeProvider,
        status: responseStatus,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        cacheCreationTokens: 0,
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(errorMsg ? { error: errorMsg } : {}),
      }),
      deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "messages",
        provider: activeProvider,
        model: activeModel,
        account: lease.credential.accountName,
        accountType: lease.credential.accountType,
        identity,
        ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
        status: responseStatus,
        latencyMs: finishedAt - startedAt,
        ttftMs,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        cacheCreationTokens: 0,
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(errorMsg ? { error: errorMsg } : {}),
      }),
    ]).pipe(Effect.asVoid);

    return { response: outResponse, onComplete } satisfies ProxyHandlerResult;
  }

  // Handle translated Antigravity response (streaming SSE or JSON).
  if (
    activeProvider === "antigravity" &&
    finalResponse.status >= 200 &&
    finalResponse.status < 300
  ) {
    if (
      (translatedAntigravityStream || isSseContentType(finalResponse.headers)) &&
      finalResponse.body
    ) {
      const piped = pipeAntigravityStreamToAnthropicSse(
        finalResponse.body,
        requestedModel || activeModel,
      );
      const headers = copyResponseHeaders(finalResponse.headers, ["content-length"]);
      headers.set("content-type", "text/event-stream; charset=utf-8");
      const onComplete = Effect.gen(function* () {
        const result = yield* Effect.promise(() => piped.usagePromise);
        const finishedAt = yield* Clock.currentTimeMillis;
        yield* deps.coordinator.complete({
          leaseId: lease.leaseId,
          accountId: lease.credential.accountId,
          provider: activeProvider,
          status: finalResponse.status,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          cacheReadTokens: result.usage.cacheReadInputTokens,
          cacheCreationTokens: 0,
          ...(result.error ? { error: result.error } : {}),
        });
        yield* deps.logRecorder.appendRequest({
          id: requestId,
          timestampMs: startedAt,
          kind: "messages",
          provider: activeProvider,
          model: activeModel,
          account: lease.credential.accountName,
          accountType: lease.credential.accountType,
          identity,
          ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
          ...(deps.traceId ? { traceId: deps.traceId } : {}),
          status: finalResponse.status,
          latencyMs: finishedAt - startedAt,
          ttftMs,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          cacheReadTokens: result.usage.cacheReadInputTokens,
          cacheCreationTokens: 0,
          ...(result.error ? { error: result.error } : {}),
        });
      });
      return {
        response: new Response(piped.stream, { status: finalResponse.status, headers }),
        onComplete,
      } satisfies ProxyHandlerResult;
    }

    const rawText = yield* Effect.promise(() => finalResponse.text());
    const translatedRes = yield* translateAntigravityResponse(
      rawText,
      requestedModel || activeModel,
    ).pipe(Effect.result);
    const finishedAt = yield* Clock.currentTimeMillis;
    const usage = Either.isSuccess(translatedRes)
      ? translatedRes.success.usage
      : { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 };
    const responseStatus = Either.isSuccess(translatedRes) ? finalResponse.status : 502;
    const errorMsg = Either.isFailure(translatedRes) ? translatedRes.failure.message : undefined;
    const outResponse = Either.isSuccess(translatedRes)
      ? new Response(translatedRes.success.body, {
          status: finalResponse.status,
          headers: { "content-type": "application/json" },
        })
      : anthropicErrorResponse(502, "api_error", translatedRes.failure.message);

    const onComplete = Effect.all([
      deps.coordinator.complete({
        leaseId: lease.leaseId,
        accountId: lease.credential.accountId,
        provider: activeProvider,
        status: responseStatus,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        cacheCreationTokens: 0,
        ...(errorMsg ? { error: errorMsg } : {}),
      }),
      deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "messages",
        provider: activeProvider,
        model: activeModel,
        account: lease.credential.accountName,
        accountType: lease.credential.accountType,
        identity,
        ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
        status: responseStatus,
        latencyMs: finishedAt - startedAt,
        ttftMs,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        cacheCreationTokens: 0,
        ...(errorMsg ? { error: errorMsg } : {}),
      }),
    ]).pipe(Effect.asVoid);

    return { response: outResponse, onComplete } satisfies ProxyHandlerResult;
  }

  // Native Anthropic / OpenRouter Anthropic-dialect streaming pass-through with bounded 64 KiB head/tail tap.
  const quotaSnapshot =
    activeProvider === "anthropic" ? parseQuotaHeaders(finalResponse.headers) : undefined;
  const observedQuota =
    quotaSnapshot && Object.keys(quotaSnapshot.windows).length > 0
      ? snapshotToQuotaState(quotaSnapshot, committedAtMs)
      : undefined;

  const responseHeaders = copyResponseHeaders(finalResponse.headers);
  const pricer =
    activeProvider === "openrouter"
      ? pricerFromRoutePricing(activeModel, lease.route?.pricing)
      : undefined;

  if (!finalResponse.body) {
    const onComplete = Effect.all([
      deps.coordinator.complete({
        leaseId: lease.leaseId,
        accountId: lease.credential.accountId,
        provider: activeProvider,
        status: finalResponse.status,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        ...(observedQuota ? { quota: observedQuota } : {}),
      }),
      deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "messages",
        provider: activeProvider,
        model: activeModel,
        account: lease.credential.accountName,
        accountType: lease.credential.accountType,
        identity,
        ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
        status: finalResponse.status,
        latencyMs: ttftMs,
        ttftMs,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      }),
    ]).pipe(Effect.asVoid);

    return {
      response: new Response(null, { status: finalResponse.status, headers: responseHeaders }),
      onComplete,
    } satisfies ProxyHandlerResult;
  }

  const tap = tapResponseStream(finalResponse.body, DEFAULT_TAP_LIMIT_BYTES);
  const onComplete = Effect.gen(function* () {
    const captured = yield* Effect.promise(() => tap.capture);
    const finishedAt = yield* Clock.currentTimeMillis;
    const usageBytes = mergeHeadTailBytes(captured.head, captured.tail, captured.truncated);
    const usage =
      finalResponse.status >= 200 && finalResponse.status < 300
        ? extractUsage(textDecoder.decode(usageBytes))
        : EMPTY_USAGE;

    let costUsd: number | undefined;
    if (finalResponse.status >= 200 && finalResponse.status < 300) {
      if (activeProvider === "anthropic") {
        costUsd = estimateUsd(activeModel, usage);
      } else if (pricer) {
        const est = pricer.estimateUsd(activeModel, usage);
        if (est.known) {
          costUsd = est.usd;
        }
      }
      if (costUsd === undefined) {
        const fallbackEst = estimateProviderListPriceUsd(activeProvider, activeModel, usage);
        if (fallbackEst.known) {
          costUsd = fallbackEst.usd;
        }
      }
    }

    yield* deps.coordinator.complete({
      leaseId: lease.leaseId,
      accountId: lease.credential.accountId,
      provider: activeProvider,
      status: finalResponse.status,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadInputTokens,
      cacheCreationTokens: usage.cacheCreationInputTokens,
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(observedQuota ? { quota: observedQuota } : {}),
    });

    yield* deps.logRecorder.appendRequest({
      id: requestId,
      timestampMs: startedAt,
      kind: "messages",
      provider: activeProvider,
      model: activeModel,
      account: lease.credential.accountName,
      accountType: lease.credential.accountType,
      identity,
      ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
      ...(deps.traceId ? { traceId: deps.traceId } : {}),
      status: finalResponse.status,
      latencyMs: finishedAt - startedAt,
      ttftMs,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadInputTokens,
      cacheCreationTokens: usage.cacheCreationInputTokens,
      ...(costUsd !== undefined ? { costUsd } : {}),
    });
  });

  return {
    response: new Response(tap.stream, {
      status: finalResponse.status,
      headers: responseHeaders,
    }),
    onComplete,
  } satisfies ProxyHandlerResult;
});
