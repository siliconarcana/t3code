import { EMPTY_USAGE, extractUsage } from "@lathe/iris-core/billing";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import { extractModel } from "@lathe/iris-core/message";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Either from "effect/Result";
import * as Schema from "effect/Schema";

import {
  type AcquiredLease,
  anthropicErrorResponse,
  copyRequestHeaders,
  copyResponseHeaders,
  DEFAULT_MAX_PRECOMMIT_ATTEMPTS,
  drainResponseBody,
  extractUsageOpenAIAny,
  failureReasonFromStatus,
  generateRequestId,
  isRetryableStatus,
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

const OPENROUTER_PREFIX = "/openrouter";
const isLeaseUnavailableError = Schema.is(LeaseUnavailableError);

function buildOpenRouterRequest(params: {
  readonly incoming: Request;
  readonly upstreamPath: string;
  readonly body: Uint8Array | undefined;
  readonly lease: AcquiredLease;
  readonly upstreamOverrides?: ProxyHandlerDeps["upstreamOverrides"];
}): Request {
  const url = new URL(params.incoming.url);
  const baseUrl = resolveUpstreamBaseUrl(
    "openrouter",
    params.lease.credential,
    params.upstreamOverrides,
  );
  const headers = copyRequestHeaders(params.incoming.headers, [
    "authorization",
    "x-api-key",
    "accept-encoding",
  ]);
  headers.set(
    "authorization",
    `Bearer ${params.lease.credential.apiKey ?? params.lease.credential.accessToken ?? ""}`,
  );
  headers.set("accept-encoding", "identity");

  const hasBody =
    params.body !== undefined &&
    params.incoming.method !== "GET" &&
    params.incoming.method !== "HEAD";
  const bodyCopy = hasBody ? new Uint8Array(params.body!) : undefined;

  return new Request(`${baseUrl}${params.upstreamPath}${url.search}`, {
    method: params.incoming.method,
    headers,
    ...(bodyCopy !== undefined ? { body: bodyCopy } : {}),
  });
}

/**
 * Native metered OpenRouter proxy for `/openrouter/v1/*`.
 */
export const handleOpenRouterRequest = Effect.fn("iris.proxy.openrouter")(function* (
  request: Request,
  deps: ProxyHandlerDeps,
) {
  const transport = yield* EgressTransport;
  const startedAt = yield* Clock.currentTimeMillis;
  const requestId = yield* generateRequestId();
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_PRECOMMIT_ATTEMPTS);

  const url = new URL(request.url);
  if (!url.pathname.startsWith(`${OPENROUTER_PREFIX}/v1/`)) {
    return {
      response: anthropicErrorResponse(
        404,
        "not_found_error",
        `unsupported openrouter path: ${url.pathname}`,
      ),
      onComplete: Effect.void,
    } satisfies ProxyHandlerResult;
  }

  const upstreamPath = url.pathname.slice(OPENROUTER_PREFIX.length);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let body: Uint8Array | undefined;
  if (hasBody) {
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
    body = rawBodyResult.success;
  }

  const model = body ? extractModel(body) : "";
  const identity = deps.identity ?? "";
  const acquireBase = {
    provider: "openrouter" as const,
    model,
    ...(identity !== "" ? { identity } : {}),
  };

  const initialLeaseResult = yield* deps.coordinator.acquire(acquireBase).pipe(Effect.result);
  if (Either.isFailure(initialLeaseResult)) {
    return {
      response: leaseUnavailableResponse(initialLeaseResult.failure),
      onComplete: deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "openrouter",
        provider: "openrouter",
        model,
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
        error: initialLeaseResult.failure.detail,
      }),
    } satisfies ProxyHandlerResult;
  }

  let lease = initialLeaseResult.success;
  const excludedAccountIds: Array<string> = [];
  let upstreamResponse: Response | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const upstreamReq = buildOpenRouterRequest({
      incoming: request,
      upstreamPath,
      body,
      lease,
      upstreamOverrides: deps.upstreamOverrides,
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
  const committedAtMs = yield* Clock.currentTimeMillis;
  const ttftMs = committedAtMs - startedAt;
  const responseHeaders = copyResponseHeaders(finalResponse.headers);
  const activeModel = lease.route?.targetModel || model;
  const pricer = pricerFromRoutePricing(activeModel, lease.route?.pricing);

  if (!finalResponse.body) {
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
      }),
      deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: "openrouter",
        provider: "openrouter",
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

    let usage = EMPTY_USAGE;
    if (finalResponse.status >= 200 && finalResponse.status < 300) {
      const openAiUsage = extractUsageOpenAIAny(usageBytes);
      if (
        openAiUsage.inputTokens + openAiUsage.outputTokens + openAiUsage.cacheReadInputTokens >
        0
      ) {
        usage = openAiUsage;
      } else {
        usage = extractUsage(usageBytes);
      }
    }

    const costEst = pricer?.estimateUsd(activeModel, usage);
    const costUsd = costEst?.known ? costEst.usd : undefined;

    yield* deps.coordinator.complete({
      leaseId: lease.leaseId,
      accountId: lease.credential.accountId,
      provider: "openrouter",
      status: finalResponse.status,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadInputTokens,
      cacheCreationTokens: usage.cacheCreationInputTokens,
      ...(costUsd !== undefined ? { costUsd } : {}),
    });

    yield* deps.logRecorder.appendRequest({
      id: requestId,
      timestampMs: startedAt,
      kind: "openrouter",
      provider: "openrouter",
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
