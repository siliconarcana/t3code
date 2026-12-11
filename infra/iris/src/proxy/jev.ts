import type { RoutePricing } from "@lathe/iris-contract/status";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import {
  buildUpstreamBody,
  buildUpstreamHeaders,
  COST_ESTIMATED,
  COST_REPORTED,
  COST_UNKNOWN,
  decodeRequest,
  errorMessage,
  type JevCostSource,
  type JevResponse,
  MAX_REQUEST_BYTES,
  parseAnswers,
  parseReply,
} from "@lathe/iris-core/jev";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Either from "effect/Result";
import * as Schema from "effect/Schema";

import {
  anthropicErrorResponse,
  DEFAULT_MAX_PRECOMMIT_ATTEMPTS,
  drainResponseBody,
  encodeJson,
  failureReasonFromStatus,
  generateRequestId,
  isRetryableStatus,
  LeaseUnavailableError,
  leaseUnavailableResponse,
  pricerFromRoutePricing,
  type ProxyHandlerDeps,
  type ProxyHandlerResult,
  readRequestBytes,
  resolveUpstreamBaseUrl,
} from "./types.ts";

export interface JevRouteConfig {
  readonly enabled: boolean;
  readonly model: string;
  readonly upstreamUrl?: string | undefined;
  readonly pricing?: RoutePricing | undefined;
}

const textDecoder = new TextDecoder();
const isLeaseUnavailableError = Schema.is(LeaseUnavailableError);

/**
 * Decision route `POST /v1/jev/decide` backed by OpenRouter's decisions API
 * and `@lathe/iris-core/jev`.
 */
export const handleJevDecide = Effect.fn("iris.proxy.jev.decide")(function* (
  request: Request,
  config: JevRouteConfig,
  deps: ProxyHandlerDeps,
) {
  const transport = yield* EgressTransport;
  const startedAt = yield* Clock.currentTimeMillis;
  const requestId = yield* generateRequestId();
  const identity = deps.identity ?? "";

  if (!config.enabled) {
    return {
      response: anthropicErrorResponse(
        404,
        "not_found_error",
        "the Jev decision route is not enabled",
      ),
      onComplete: Effect.void,
    } satisfies ProxyHandlerResult;
  }

  if (request.method !== "POST") {
    return {
      response: anthropicErrorResponse(405, "invalid_request_error", "use POST", {
        allow: "POST",
      }),
      onComplete: Effect.void,
    } satisfies ProxyHandlerResult;
  }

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
  if (rawBodyResult.success.byteLength > MAX_REQUEST_BYTES) {
    return {
      response: anthropicErrorResponse(
        400,
        "invalid_request_error",
        `request is ${rawBodyResult.success.byteLength} bytes; the limit is ${MAX_REQUEST_BYTES}`,
      ),
      onComplete: Effect.void,
    } satisfies ProxyHandlerResult;
  }

  const decodedReqResult = yield* decodeRequest(textDecoder.decode(rawBodyResult.success)).pipe(
    Effect.result,
  );
  if (Either.isFailure(decodedReqResult)) {
    return {
      response: anthropicErrorResponse(
        400,
        "invalid_request_error",
        decodedReqResult.failure.message,
      ),
      onComplete: Effect.void,
    } satisfies ProxyHandlerResult;
  }

  const jevRequest = decodedReqResult.success;
  const questionCount = Object.keys(jevRequest.questions).length;
  const upstreamBody = buildUpstreamBody(config.model, jevRequest);

  const acquireBase = {
    provider: "openrouter" as const,
    model: config.model,
    ...(identity !== "" ? { identity } : {}),
  };

  const initialLeaseResult = yield* deps.coordinator.acquire(acquireBase).pipe(Effect.result);
  if (Either.isFailure(initialLeaseResult)) {
    return {
      response: leaseUnavailableResponse(initialLeaseResult.failure),
      onComplete: deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "jev",
        provider: "openrouter",
        model: config.model,
        account: "",
        accountType: "api_key",
        identity,
        ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
        status: initialLeaseResult.failure.status,
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        questions: questionCount,
        error: initialLeaseResult.failure.detail,
      }),
    } satisfies ProxyHandlerResult;
  }

  let lease = initialLeaseResult.success;
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_PRECOMMIT_ATTEMPTS);
  const excludedAccountIds: Array<string> = [];
  let upstreamResponse: Response | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const baseUrl = resolveUpstreamBaseUrl("openrouter", lease.credential, deps.upstreamOverrides);
    const targetUrl = config.upstreamUrl || `${baseUrl}/v1/decisions`;
    const apiKey = lease.credential.apiKey ?? lease.credential.accessToken ?? "";
    const upstreamReq = new Request(targetUrl, {
      method: "POST",
      headers: buildUpstreamHeaders(apiKey),
      body: upstreamBody,
    });

    const fetchResult = yield* transport.fetch("openrouter", upstreamReq).pipe(Effect.result);
    if (Either.isFailure(fetchResult)) {
      excludedAccountIds.push(lease.credential.accountId);
      if (attempt + 1 < maxAttempts) {
        const nextLeaseResult = yield* deps.coordinator
          .failAndReacquire(
            {
              leaseId: lease.leaseId,
              accountId: lease.credential.accountId,
              provider: "openrouter",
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
      return {
        response: anthropicErrorResponse(502, "api_error", fetchResult.failure.message),
        onComplete: deps.coordinator.complete({
          leaseId: lease.leaseId,
          accountId: lease.credential.accountId,
          provider: "openrouter",
          status: 502,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          error: fetchResult.failure.message,
        }),
      } satisfies ProxyHandlerResult;
    }

    const resp = fetchResult.success;
    if (isRetryableStatus(resp.status) && attempt + 1 < maxAttempts) {
      excludedAccountIds.push(lease.credential.accountId);
      const nextLeaseResult = yield* deps.coordinator
        .failAndReacquire(
          {
            leaseId: lease.leaseId,
            accountId: lease.credential.accountId,
            provider: "openrouter",
            status: resp.status,
            reason: failureReasonFromStatus(resp.status, false),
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
  const rawReply = yield* Effect.promise(() => finalResponse.text());
  const finishedAt = yield* Clock.currentTimeMillis;
  const latencyMs = finishedAt - startedAt;

  if (finalResponse.status < 200 || finalResponse.status >= 300) {
    const detail = errorMessage(rawReply) || `upstream returned status ${finalResponse.status}`;
    const errType = finalResponse.status === 429 ? "rate_limit_error" : "api_error";
    const onComplete = Effect.all([
      deps.coordinator.complete({
        leaseId: lease.leaseId,
        accountId: lease.credential.accountId,
        provider: "openrouter",
        status: finalResponse.status,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        error: detail,
      }),
      deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "jev",
        provider: "openrouter",
        model: config.model,
        account: lease.credential.accountName,
        accountType: lease.credential.accountType,
        identity,
        ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
        status: finalResponse.status,
        latencyMs,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        questions: questionCount,
        error: detail,
      }),
    ]).pipe(Effect.asVoid);

    return {
      response: anthropicErrorResponse(finalResponse.status, errType, detail),
      onComplete,
    } satisfies ProxyHandlerResult;
  }

  const parsedReplyResult = yield* parseReply(rawReply).pipe(Effect.result);
  if (Either.isFailure(parsedReplyResult)) {
    const detail = parsedReplyResult.failure.message;
    const onComplete = deps.coordinator.complete({
      leaseId: lease.leaseId,
      accountId: lease.credential.accountId,
      provider: "openrouter",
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

  const reply = parsedReplyResult.success;
  const answersResult = yield* parseAnswers(reply, jevRequest).pipe(Effect.result);
  if (Either.isFailure(answersResult)) {
    const detail = answersResult.failure.message;
    const onComplete = Effect.all([
      deps.coordinator.complete({
        leaseId: lease.leaseId,
        accountId: lease.credential.accountId,
        provider: "openrouter",
        status: 502,
        inputTokens: reply.usage.inputTokens,
        outputTokens: reply.usage.outputTokens,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        error: detail,
      }),
      deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "jev",
        provider: "openrouter",
        model: reply.model || config.model,
        account: lease.credential.accountName,
        accountType: lease.credential.accountType,
        identity,
        ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
        status: 502,
        latencyMs,
        inputTokens: reply.usage.inputTokens,
        outputTokens: reply.usage.outputTokens,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        questions: questionCount,
        error: detail,
      }),
    ]).pipe(Effect.asVoid);

    return {
      response: anthropicErrorResponse(502, "api_error", detail),
      onComplete,
    } satisfies ProxyHandlerResult;
  }

  const effectiveModel = reply.model || config.model;
  let costUsd: number | undefined;
  let costSource: JevCostSource = COST_UNKNOWN;

  if (reply.usage.costUsd !== undefined) {
    costUsd = reply.usage.costUsd;
    costSource = COST_REPORTED;
  } else {
    const pricer = pricerFromRoutePricing(effectiveModel, config.pricing ?? lease.route?.pricing);
    const est = pricer?.estimateUsd(effectiveModel, {
      inputTokens: reply.usage.inputTokens,
      outputTokens: reply.usage.outputTokens,
      cacheCreationInputTokens: 0,
      cacheCreation5m: 0,
      cacheCreation1h: 0,
      cacheReadInputTokens: 0,
    });
    if (est?.known) {
      costUsd = est.usd;
      costSource = COST_ESTIMATED;
    }
  }

  const responsePayload: JevResponse = {
    model: effectiveModel,
    answers: answersResult.success,
    ...(costUsd !== undefined ? { costUsd } : {}),
    costSource,
    latencyMs,
  };

  const onComplete = Effect.all([
    deps.coordinator.complete({
      leaseId: lease.leaseId,
      accountId: lease.credential.accountId,
      provider: "openrouter",
      status: 200,
      inputTokens: reply.usage.inputTokens,
      outputTokens: reply.usage.outputTokens,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      ...(costUsd !== undefined ? { costUsd } : {}),
    }),
    deps.logRecorder.appendRequest({
      id: requestId,
      timestampMs: startedAt,
      kind: "jev",
      provider: "openrouter",
      model: effectiveModel,
      account: lease.credential.accountName,
      accountType: lease.credential.accountType,
      identity,
      ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
      ...(deps.traceId ? { traceId: deps.traceId } : {}),
      status: 200,
      latencyMs,
      inputTokens: reply.usage.inputTokens,
      outputTokens: reply.usage.outputTokens,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      ...(costUsd !== undefined ? { costUsd } : {}),
      questions: questionCount,
    }),
  ]).pipe(Effect.asVoid);

  return {
    response: new Response(encodeJson(responsePayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
    onComplete,
  } satisfies ProxyHandlerResult;
});
