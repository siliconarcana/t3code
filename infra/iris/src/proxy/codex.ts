import type { ProviderId } from "@lathe/iris-contract/status";
import { EMPTY_USAGE, estimateProviderListPriceUsd } from "@lathe/iris-core/billing";
import {
  type CodexShimNames,
  createStreamRestorer,
  restoreJson,
  rewriteRequest,
  TERMINAL_ERROR_CODE,
} from "@lathe/iris-core/codexshim";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import { extractModel, insertField, setModel } from "@lathe/iris-core/message";
import { parseCodexQuotaHeaders } from "@lathe/iris-core/quota";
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

export const DEFAULT_CODEX_MAX_OUTPUT_TOKENS = 32_768;

const CODEX_ACTOR_AUTHORIZATION_HEADER = "x-openai-actor-authorization";

const CODEX_PATH_MAP: Readonly<
  Record<string, { readonly upstreamPath: string; readonly kind: string }>
> = {
  "/codex/v1/responses": {
    upstreamPath: "/backend-api/codex/responses",
    kind: "messages",
  },
  "/codex/v1/responses/compact": {
    upstreamPath: "/backend-api/codex/responses/compact",
    kind: "codex_tool",
  },
  "/codex/v1/models": {
    upstreamPath: "/backend-api/codex/models",
    kind: "codex_tool",
  },
  "/codex/v1/images/generations": {
    upstreamPath: "/backend-api/codex/images/generations",
    kind: "codex_tool",
  },
  "/codex/v1/images/edits": {
    upstreamPath: "/backend-api/codex/images/edits",
    kind: "codex_tool",
  },
  "/codex/v1/alpha/search": {
    upstreamPath: "/backend-api/codex/alpha/search",
    kind: "codex_tool",
  },
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const isLeaseUnavailableError = Schema.is(LeaseUnavailableError);

function resolveCodexSessionId(headers: Headers): string {
  return (headers.get("session_id") ?? headers.get("x-session-id") ?? "").trim();
}

function buildNativeCodexRequest(params: {
  readonly incoming: Request;
  readonly upstreamPath: string;
  readonly body: Uint8Array;
  readonly lease: AcquiredLease;
  readonly upstreamOverrides?: Partial<Readonly<Record<ProviderId, string>>> | undefined;
}): Request {
  const url = new URL(params.incoming.url);
  const baseUrl = resolveUpstreamBaseUrl(
    "openai_codex",
    params.lease.credential,
    params.upstreamOverrides,
  );
  const headers = copyRequestHeaders(params.incoming.headers, [
    "authorization",
    "x-api-key",
    CODEX_ACTOR_AUTHORIZATION_HEADER,
    "accept-encoding",
  ]);
  headers.set("authorization", `Bearer ${params.lease.credential.accessToken ?? ""}`);
  headers.set("accept-encoding", "identity");
  if (params.lease.credential.accountExtId) {
    headers.set("chatgpt-account-id", params.lease.credential.accountExtId);
  }
  const method = params.incoming.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && params.body.byteLength > 0;
  const bodyCopy = hasBody ? new Uint8Array(params.body.byteLength) : undefined;
  if (bodyCopy) {
    bodyCopy.set(params.body);
  }

  return new Request(`${baseUrl}${params.upstreamPath}${url.search}`, {
    method,
    headers,
    ...(bodyCopy !== undefined ? { body: bodyCopy } : {}),
  });
}

function buildOpenRouterCodexRequest(params: {
  readonly body: Uint8Array;
  readonly lease: AcquiredLease;
  readonly sessionId: string;
  readonly upstreamOverrides?: Partial<Readonly<Record<ProviderId, string>>> | undefined;
}): Request {
  const baseUrl = resolveUpstreamBaseUrl(
    "openrouter",
    params.lease.credential,
    params.upstreamOverrides,
  );
  const headers = new Headers({
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
    "accept-encoding": "identity",
    authorization: `Bearer ${params.lease.credential.apiKey ?? params.lease.credential.accessToken ?? ""}`,
  });
  if (params.sessionId !== "") {
    headers.set("x-session-id", params.sessionId);
  }
  const bodyCopy = new Uint8Array(params.body.byteLength);
  bodyCopy.set(params.body);

  return new Request(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers,
    body: bodyCopy,
  });
}

function pipeCodexRestoredSse(
  source: ReadableStream<Uint8Array>,
  names: CodexShimNames,
): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly restoreError: Promise<string | undefined>;
} {
  let resolveErr!: (value: string | undefined) => void;
  const restoreError = new Promise<string | undefined>((resolve) => {
    resolveErr = resolve;
  });

  const restorer = createStreamRestorer(names);
  const decoder = new TextDecoder();
  let capturedErr: string | undefined;

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      if (text.length === 0) {
        return;
      }
      const step = restorer.push(text);
      if (step.output.length > 0) {
        controller.enqueue(textEncoder.encode(step.output));
      }
      if (step.error && capturedErr === undefined) {
        capturedErr = step.error.message;
      }
    },
    flush(controller) {
      const tail = decoder.decode();
      if (tail.length > 0) {
        const tailStep = restorer.push(tail);
        if (tailStep.output.length > 0) {
          controller.enqueue(textEncoder.encode(tailStep.output));
        }
        if (tailStep.error && capturedErr === undefined) {
          capturedErr = tailStep.error.message;
        }
      }
      const endStep = restorer.finish();
      if (endStep.output.length > 0) {
        controller.enqueue(textEncoder.encode(endStep.output));
      }
      if (endStep.error && capturedErr === undefined) {
        capturedErr = endStep.error.message;
      }
      resolveErr(capturedErr);
    },
  });

  return {
    stream: source.pipeThrough(transform),
    restoreError,
  };
}

/**
 * Handles native `/codex/v1/responses` (and standalone Codex tool endpoints)
 * as well as OpenRouter-routed Codex turns using `@lathe/iris-core/codexshim`.
 */
export const handleCodexRequest = Effect.fn("iris.proxy.codex")(function* (
  request: Request,
  deps: ProxyHandlerDeps,
) {
  const transport = yield* EgressTransport;
  const startedAt = yield* Clock.currentTimeMillis;
  const requestId = yield* generateRequestId();
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_PRECOMMIT_ATTEMPTS);

  const url = new URL(request.url);
  const pathSpec = CODEX_PATH_MAP[url.pathname];
  if (!pathSpec) {
    return {
      response: anthropicErrorResponse(
        404,
        "not_found_error",
        `unsupported codex path: ${url.pathname}`,
      ),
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

  const rawBody = rawBodyResult.success;
  const requestedModel = extractModel(rawBody);
  const sessionId = resolveCodexSessionId(request.headers);
  const identity = deps.identity || sessionId || "";
  const isResponsesTurn = pathSpec.kind === "messages";
  const poolModel = isResponsesTurn ? requestedModel : "codex-tool";

  const acquireBase = {
    provider: "openai_codex" as const,
    model: poolModel,
    ...(isResponsesTurn ? { routeKind: "codex" as const } : {}),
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
        kind: pathSpec.kind,
        provider: "openai_codex",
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
  const activeProvider: ProviderId = lease.route?.provider ?? lease.credential.provider;
  const isRoutedOpenRouter = isResponsesTurn && activeProvider === "openrouter";

  let outgoingBody = rawBody;
  let activeModel = lease.route?.targetModel || requestedModel;
  let shimNames: CodexShimNames | undefined;

  if (isRoutedOpenRouter) {
    const modelRewritten = setModel(rawBody, activeModel);
    if (!modelRewritten.ok) {
      const detail = "the Codex route could not rewrite the request model";
      return {
        response: anthropicErrorResponse(502, "api_error", detail),
        onComplete: deps.coordinator.complete({
          leaseId: lease.leaseId,
          accountId: lease.credential.accountId,
          provider: "openrouter",
          status: 502,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          error: detail,
        }),
      } satisfies ProxyHandlerResult;
    }

    const shimResult = yield* rewriteRequest(textDecoder.decode(modelRewritten.body)).pipe(
      Effect.result,
    );
    if (Either.isFailure(shimResult)) {
      const detail = shimResult.failure.message;
      const onComplete = Effect.all([
        deps.coordinator.complete({
          leaseId: lease.leaseId,
          accountId: lease.credential.accountId,
          provider: "openrouter",
          status: 400,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          error: detail,
        }),
        deps.logRecorder.appendRequest({
          id: requestId,
          timestampMs: startedAt,
          kind: pathSpec.kind,
          provider: "openrouter",
          model: activeModel,
          account: lease.credential.accountName,
          accountType: lease.credential.accountType,
          identity,
          ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
          ...(deps.traceId ? { traceId: deps.traceId } : {}),
          status: 400,
          latencyMs: (yield* Clock.currentTimeMillis) - startedAt,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          error: detail,
        }),
      ]).pipe(Effect.asVoid);
      return {
        response: anthropicErrorResponse(400, "invalid_request_error", detail),
        onComplete,
      } satisfies ProxyHandlerResult;
    }

    shimNames = shimResult.success.names;
    const outputBound = lease.route?.maxOutputTokens ?? DEFAULT_CODEX_MAX_OUTPUT_TOKENS;
    const bounded = insertField(
      textEncoder.encode(shimResult.success.body),
      "max_output_tokens",
      String(outputBound),
    );
    outgoingBody = bounded.body;
  }

  const excludedAccountIds: Array<string> = [];
  let upstreamResponse: Response | undefined;
  const targetProvider: ProviderId = isRoutedOpenRouter ? "openrouter" : "openai_codex";

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const upstreamReq = isRoutedOpenRouter
      ? buildOpenRouterCodexRequest({
          body: outgoingBody,
          lease,
          sessionId,
          upstreamOverrides: deps.upstreamOverrides,
        })
      : buildNativeCodexRequest({
          incoming: request,
          upstreamPath: pathSpec.upstreamPath,
          body: outgoingBody,
          lease,
          upstreamOverrides: deps.upstreamOverrides,
        });

    const fetchResult = yield* transport.fetch(targetProvider, upstreamReq).pipe(Effect.result);
    const attemptNowMs = yield* Clock.currentTimeMillis;

    if (Either.isFailure(fetchResult)) {
      excludedAccountIds.push(lease.credential.accountId);
      if (attempt + 1 < maxAttempts) {
        const nextLeaseResult = yield* deps.coordinator
          .failAndReacquire(
            {
              leaseId: lease.leaseId,
              accountId: lease.credential.accountId,
              provider: targetProvider,
              status: 502,
              reason: "transport_error",
              detail: fetchResult.failure.message,
            },
            {
              ...acquireBase,
              provider: targetProvider,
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
          provider: targetProvider,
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
      const codexQuota =
        targetProvider === "openai_codex"
          ? parseCodexQuotaHeaders(resp.headers, attemptNowMs)
          : undefined;
      excludedAccountIds.push(lease.credential.accountId);
      const nextLeaseResult = yield* deps.coordinator
        .failAndReacquire(
          {
            leaseId: lease.leaseId,
            accountId: lease.credential.accountId,
            provider: targetProvider,
            status: resp.status,
            ...(codexQuota?.observed ? { quota: codexQuota.state } : {}),
            reason: failureReasonFromStatus(resp.status, false),
          },
          {
            ...acquireBase,
            provider: targetProvider,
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

  const codexQuota =
    targetProvider === "openai_codex"
      ? parseCodexQuotaHeaders(finalResponse.headers, committedAtMs)
      : undefined;
  const observedQuota = codexQuota?.observed ? codexQuota.state : undefined;
  const pricer = pricerFromRoutePricing(activeModel, lease.route?.pricing);

  // Routed OpenRouter non-streaming JSON response requiring tool name restoration.
  if (
    isRoutedOpenRouter &&
    shimNames &&
    shimNames.size > 0 &&
    !isSseContentType(finalResponse.headers) &&
    finalResponse.status >= 200 &&
    finalResponse.status < 300
  ) {
    const rawText = yield* Effect.promise(() => finalResponse.text());
    const usage = extractUsageOpenAIAny(rawText);
    const routeEst = pricer?.estimateUsd(activeModel, usage);
    const listEst =
      routeEst?.known === true
        ? routeEst
        : estimateProviderListPriceUsd(targetProvider, activeModel, usage);
    const costUsd = listEst.known ? listEst.usd : undefined;
    const restoredResult = yield* restoreJson(rawText, shimNames).pipe(Effect.result);
    const finishedAt = yield* Clock.currentTimeMillis;

    if (Either.isFailure(restoredResult)) {
      const detail = restoredResult.failure.message;
      const onComplete = Effect.all([
        deps.coordinator.complete({
          leaseId: lease.leaseId,
          accountId: lease.credential.accountId,
          provider: targetProvider,
          status: 400,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadInputTokens,
          cacheCreationTokens: 0,
          ...(costUsd !== undefined ? { costUsd } : {}),
          error: detail,
        }),
        deps.logRecorder.appendRequest({
          id: requestId,
          timestampMs: startedAt,
          kind: pathSpec.kind,
          provider: targetProvider,
          model: activeModel,
          account: lease.credential.accountName,
          accountType: lease.credential.accountType,
          identity,
          ...(deps.environmentId ? { environmentId: deps.environmentId } : {}),
          ...(deps.traceId ? { traceId: deps.traceId } : {}),
          status: 400,
          latencyMs: finishedAt - startedAt,
          ttftMs,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadInputTokens,
          cacheCreationTokens: 0,
          ...(costUsd !== undefined ? { costUsd } : {}),
          error: detail,
        }),
      ]).pipe(Effect.asVoid);

      return {
        response: anthropicErrorResponse(
          400,
          "invalid_request_error",
          detail,
          undefined,
          TERMINAL_ERROR_CODE,
        ),
        onComplete,
      } satisfies ProxyHandlerResult;
    }

    const headers = copyResponseHeaders(finalResponse.headers, ["content-length"]);
    const onComplete = Effect.all([
      deps.coordinator.complete({
        leaseId: lease.leaseId,
        accountId: lease.credential.accountId,
        provider: targetProvider,
        status: finalResponse.status,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        cacheCreationTokens: 0,
        ...(costUsd !== undefined ? { costUsd } : {}),
      }),
      deps.logRecorder.appendRequest({
        id: requestId,
        timestampMs: startedAt,
        kind: pathSpec.kind,
        provider: targetProvider,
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
        cacheCreationTokens: 0,
        ...(costUsd !== undefined ? { costUsd } : {}),
      }),
    ]).pipe(Effect.asVoid);

    return {
      response: new Response(restoredResult.success, {
        status: finalResponse.status,
        headers,
      }),
      onComplete,
    } satisfies ProxyHandlerResult;
  }

  const responseHeaders = copyResponseHeaders(
    finalResponse.headers,
    isRoutedOpenRouter && shimNames ? ["content-length"] : [],
  );

  if (!finalResponse.body) {
    const onComplete = Effect.all([
      deps.coordinator.complete({
        leaseId: lease.leaseId,
        accountId: lease.credential.accountId,
        provider: targetProvider,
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
        kind: pathSpec.kind,
        provider: targetProvider,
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

  // Tap upstream bytes before restoration so usage extraction always sees upstream payload.
  const tap = tapResponseStream(finalResponse.body, DEFAULT_TAP_LIMIT_BYTES);
  const restoredSse =
    isRoutedOpenRouter &&
    shimNames !== undefined &&
    shimNames.size > 0 &&
    isSseContentType(finalResponse.headers) &&
    finalResponse.status >= 200 &&
    finalResponse.status < 300
      ? pipeCodexRestoredSse(tap.stream, shimNames)
      : undefined;
  const outgoingStream = restoredSse ? restoredSse.stream : tap.stream;

  const onComplete = Effect.gen(function* () {
    const captured = yield* Effect.promise(() => tap.capture);
    const restoreErr = restoredSse
      ? yield* Effect.promise(() => restoredSse.restoreError)
      : undefined;
    const finishedAt = yield* Clock.currentTimeMillis;

    const usageBytes = mergeHeadTailBytes(captured.head, captured.tail, captured.truncated);
    const usage =
      isResponsesTurn && finalResponse.status >= 200 && finalResponse.status < 300
        ? extractUsageOpenAIAny(usageBytes)
        : EMPTY_USAGE;
    const routeEst = pricer?.estimateUsd(activeModel, usage);
    const listEst =
      routeEst?.known === true
        ? routeEst
        : estimateProviderListPriceUsd(targetProvider, activeModel, usage);
    const costUsd = listEst.known ? listEst.usd : undefined;

    yield* deps.coordinator.complete({
      leaseId: lease.leaseId,
      accountId: lease.credential.accountId,
      provider: targetProvider,
      status: finalResponse.status,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadInputTokens,
      cacheCreationTokens: 0,
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(observedQuota ? { quota: observedQuota } : {}),
      ...(restoreErr ? { error: restoreErr } : {}),
    });

    yield* deps.logRecorder.appendRequest({
      id: requestId,
      timestampMs: startedAt,
      kind: pathSpec.kind,
      provider: targetProvider,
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
      cacheCreationTokens: 0,
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(restoreErr ? { error: restoreErr } : {}),
    });
  });

  return {
    response: new Response(outgoingStream, {
      status: finalResponse.status,
      headers: responseHeaders,
    }),
    onComplete,
  } satisfies ProxyHandlerResult;
});
