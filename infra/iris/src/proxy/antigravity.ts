import { estimateProviderListPriceUsd } from "@lathe/iris-core/billing";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import { extractModel } from "@lathe/iris-core/message";
import { extractUsage as extractAntigravityUsage } from "@lathe/iris-core/translate/antigravity";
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
  LeaseUnavailableError,
  leaseUnavailableResponse,
  mergeHeadTailBytes,
  type ProxyHandlerDeps,
  type ProxyHandlerResult,
  readRequestBytes,
  resolveUpstreamBaseUrl,
} from "./types.ts";
import { DEFAULT_TAP_LIMIT_BYTES, tapResponseStream } from "./usageTap.ts";

const ANTIGRAVITY_PREFIX = "/antigravity";
const ANTIGRAVITY_RPC_POOL_KEY = "antigravity-rpc";
const isLeaseUnavailableError = Schema.is(LeaseUnavailableError);

function classifyAntigravityKind(upstreamPath: string): string {
  if (
    upstreamPath.includes(":streamGenerateContent") ||
    upstreamPath.includes(":generateContent")
  ) {
    return "messages";
  }
  if (upstreamPath.includes(":countTokens")) {
    return "count_tokens";
  }
  return "antigravity_rpc";
}

function buildAntigravityCcpaRequest(params: {
  readonly incoming: Request;
  readonly upstreamPath: string;
  readonly body: Uint8Array | undefined;
  readonly lease: AcquiredLease;
  readonly upstreamOverrides?: ProxyHandlerDeps["upstreamOverrides"];
}): Request {
  const url = new URL(params.incoming.url);
  const baseUrl = resolveUpstreamBaseUrl(
    "antigravity",
    params.lease.credential,
    params.upstreamOverrides,
  );
  const headers = copyRequestHeaders(params.incoming.headers, [
    "authorization",
    "x-api-key",
    "accept-encoding",
  ]);
  headers.set("authorization", `Bearer ${params.lease.credential.accessToken ?? ""}`);
  headers.set("accept-encoding", "identity");
  if (!headers.has("user-agent")) {
    headers.set("user-agent", ANTIGRAVITY_USER_AGENT);
  }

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
 * Native Antigravity CCPA proxy for `/antigravity/v1internal:*` and `/antigravity/v1/*`.
 */
export const handleAntigravityRequest = Effect.fn("iris.proxy.antigravity")(function* (
  request: Request,
  deps: ProxyHandlerDeps,
) {
  const transport = yield* EgressTransport;
  const startedAt = yield* Clock.currentTimeMillis;
  const requestId = yield* generateRequestId();
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_PRECOMMIT_ATTEMPTS);

  const url = new URL(request.url);
  if (!url.pathname.startsWith(ANTIGRAVITY_PREFIX)) {
    return {
      response: anthropicErrorResponse(
        404,
        "not_found_error",
        `unsupported antigravity path: ${url.pathname}`,
      ),
      onComplete: Effect.void,
    } satisfies ProxyHandlerResult;
  }

  const upstreamPath = url.pathname.slice(ANTIGRAVITY_PREFIX.length);
  if (!upstreamPath.startsWith("/v1internal") && !upstreamPath.startsWith("/v1")) {
    return {
      response: anthropicErrorResponse(
        404,
        "not_found_error",
        `unsupported antigravity path: ${url.pathname}`,
      ),
      onComplete: Effect.void,
    } satisfies ProxyHandlerResult;
  }

  const kind = classifyAntigravityKind(upstreamPath);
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
  const poolModel = kind === "messages" && model !== "" ? model : ANTIGRAVITY_RPC_POOL_KEY;
  const identity = deps.identity ?? "";

  const acquireBase = {
    provider: "antigravity" as const,
    model: poolModel,
    ...(identity !== "" ? { identity } : {}),
  };

  const initialLeaseResult = yield* deps.coordinator.acquire(acquireBase).pipe(Effect.result);
  if (Either.isFailure(initialLeaseResult)) {
    return {
      response: leaseUnavailableResponse(initialLeaseResult.failure),
      onComplete: deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind,
        provider: "antigravity",
        model,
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

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const upstreamReq = buildAntigravityCcpaRequest({
      incoming: request,
      upstreamPath,
      body,
      lease,
      upstreamOverrides: deps.upstreamOverrides,
    });

    const fetchResult = yield* transport.fetch("antigravity", upstreamReq).pipe(Effect.result);
    if (Either.isFailure(fetchResult)) {
      excludedAccountIds.push(lease.credential.accountId);
      if (attempt + 1 < maxAttempts) {
        const nextLeaseResult = yield* deps.coordinator
          .failAndReacquire(
            {
              leaseId: lease.leaseId,
              accountId: lease.credential.accountId,
              provider: "antigravity",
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
          provider: "antigravity",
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
            provider: "antigravity",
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

  if (!finalResponse.body) {
    const onComplete = Effect.all([
      deps.coordinator.complete({
        leaseId: lease.leaseId,
        accountId: lease.credential.accountId,
        provider: "antigravity",
        status: finalResponse.status,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      }),
      deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind,
        provider: "antigravity",
        model,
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
      kind === "messages" && finalResponse.status >= 200 && finalResponse.status < 300
        ? extractAntigravityUsage(usageBytes)
        : { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 };
    const costEst =
      kind === "messages" && finalResponse.status >= 200 && finalResponse.status < 300
        ? estimateProviderListPriceUsd("antigravity", model, {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheCreationInputTokens: 0,
            cacheCreation5m: 0,
            cacheCreation1h: 0,
            cacheReadInputTokens: usage.cacheReadInputTokens,
          })
        : { usd: 0, known: false };
    const costUsd = costEst.known ? costEst.usd : undefined;

    yield* deps.coordinator.complete({
      leaseId: lease.leaseId,
      accountId: lease.credential.accountId,
      provider: "antigravity",
      status: finalResponse.status,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadInputTokens,
      cacheCreationTokens: 0,
      ...(costUsd !== undefined ? { costUsd } : {}),
    });

    yield* deps.logRecorder.appendRequest({
      id: requestId,
      timestampMs: startedAt,
      kind,
      provider: "antigravity",
      model,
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
      cacheCreationTokens: 0,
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
