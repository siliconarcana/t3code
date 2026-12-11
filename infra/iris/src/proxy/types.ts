import type { AccountType, ProviderId, RouteKind, RoutePricing } from "@lathe/iris-contract/status";
import {
  EMPTY_USAGE,
  extractUsageOpenAI,
  OpenAIPricer,
  type OpenAIRate,
  type Usage,
} from "@lathe/iris-core/billing";
import type { QuotaState } from "@lathe/iris-core/quota";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { RequestLogInput } from "../do/LogStore.ts";

export const DEFAULT_UPSTREAM_URLS: Readonly<Record<ProviderId, string>> = {
  anthropic: "https://api.anthropic.com",
  openai_codex: "https://chatgpt.com",
  openai_api: "https://api.openai.com",
  openrouter: "https://openrouter.ai/api",
  antigravity: "https://daily-cloudcode-pa.googleapis.com",
};

export const DEFAULT_MAX_PRECOMMIT_ATTEMPTS = 3;

const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504, 529]);

const HOP_BY_HOP_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const HOP_BY_HOP_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface LeasedCredential {
  readonly accountId: string;
  readonly accountName: string;
  readonly provider: ProviderId;
  readonly accountType: AccountType;
  readonly accessToken?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly accountUuid?: string | undefined;
  readonly accountExtId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly upstreamBaseUrl?: string | undefined;
}

export interface LeaseRouteTarget {
  readonly provider: ProviderId;
  readonly targetModel: string;
  readonly routeKind?: RouteKind | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly pricing?: RoutePricing | undefined;
}

export interface AcquiredLease {
  readonly leaseId: string;
  readonly credential: LeasedCredential;
  readonly route?: LeaseRouteTarget | undefined;
  readonly reservedUsd?: number | undefined;
}

export interface LeaseAcquireInput {
  readonly provider: ProviderId;
  readonly model: string;
  readonly routeKind?: RouteKind | undefined;
  readonly identity?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly excludeAccountIds?: ReadonlyArray<string> | undefined;
  readonly reservationUsd?: number | undefined;
}

export type LeaseFailureReason =
  | "rate_limit"
  | "quota_rejected"
  | "upstream_5xx"
  | "auth_error"
  | "transport_error";

export interface LeaseFailureInput {
  readonly leaseId: string;
  readonly accountId: string;
  readonly provider: ProviderId;
  readonly status: number;
  readonly retryAfterMs?: number | undefined;
  readonly quota?: QuotaState | undefined;
  readonly reason: LeaseFailureReason;
  readonly detail?: string | undefined;
}

export interface LeaseCompletionInput {
  readonly leaseId: string;
  readonly accountId: string;
  readonly provider: ProviderId;
  readonly status: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly costUsd?: number | undefined;
  readonly quota?: QuotaState | undefined;
  readonly error?: string | undefined;
}

export class ProxyBodyReadError extends Schema.TaggedError<ProxyBodyReadError>()(
  "ProxyBodyReadError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class LeaseUnavailableError extends Schema.TaggedError<LeaseUnavailableError>()(
  "LeaseUnavailableError",
  {
    status: Schema.Int,
    errorType: Schema.String,
    detail: Schema.String,
    retryAfterSec: Schema.optional(Schema.Int),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface GatewayLeaseCoordinator {
  readonly acquire: (
    input: LeaseAcquireInput,
  ) => Effect.Effect<AcquiredLease, LeaseUnavailableError>;
  readonly failAndReacquire: (
    failure: LeaseFailureInput,
    nextInput: LeaseAcquireInput,
  ) => Effect.Effect<AcquiredLease, LeaseUnavailableError>;
  readonly complete: (input: LeaseCompletionInput) => Effect.Effect<void>;
}

export interface LogRecorder {
  readonly appendRequest: (entry: RequestLogInput) => Effect.Effect<void>;
}

export interface ProxyHandlerDeps {
  readonly coordinator: GatewayLeaseCoordinator;
  readonly logRecorder: LogRecorder;
  readonly identity?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly maxAttempts?: number | undefined;
  readonly upstreamOverrides?: Partial<Readonly<Record<ProviderId, string>>> | undefined;
}

export interface ProxyHandlerResult {
  readonly response: Response;
  readonly onComplete: Effect.Effect<void>;
}

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS_CODES.has(status);
}

export function resolveUpstreamBaseUrl(
  provider: ProviderId,
  credential: LeasedCredential,
  overrides?: Partial<Readonly<Record<ProviderId, string>>>,
): string {
  const raw =
    credential.upstreamBaseUrl || overrides?.[provider] || DEFAULT_UPSTREAM_URLS[provider];
  return raw.replace(/\/+$/u, "");
}

export function copyRequestHeaders(
  source: Headers,
  extraDrop: ReadonlyArray<string> = [],
): Headers {
  const drop = new Set(HOP_BY_HOP_REQUEST_HEADERS);
  for (const name of extraDrop) {
    drop.add(name.toLowerCase());
  }
  const out = new Headers();
  source.forEach((value, key) => {
    if (!drop.has(key.toLowerCase())) {
      out.append(key, value);
    }
  });
  return out;
}

export function copyResponseHeaders(
  source: Headers,
  extraDrop: ReadonlyArray<string> = [],
): Headers {
  const drop = new Set(HOP_BY_HOP_RESPONSE_HEADERS);
  for (const name of extraDrop) {
    drop.add(name.toLowerCase());
  }
  const out = new Headers();
  source.forEach((value, key) => {
    if (!drop.has(key.toLowerCase())) {
      out.append(key, value);
    }
  });
  return out;
}

export function encodeJson(value: unknown): string {
  return JSON.stringify(value);
}

export function anthropicErrorResponse(
  status: number,
  errorType: string,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
  code?: string,
): Response {
  const errorObj: Record<string, string> = {
    type: errorType,
    message,
    ...(code !== undefined ? { code } : {}),
  };
  const headers = new Headers({
    "content-type": "application/json",
    ...extraHeaders,
  });
  return new Response(encodeJson({ type: "error", error: errorObj }), {
    status,
    headers,
  });
}

export function leaseUnavailableResponse(err: LeaseUnavailableError): Response {
  const headers =
    err.retryAfterSec !== undefined
      ? { "retry-after": String(Math.max(1, err.retryAfterSec)) }
      : undefined;
  return anthropicErrorResponse(err.status, err.errorType, err.detail, headers);
}

export const generateRequestId = Effect.fn("iris.proxy.generateRequestId")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(12);
  return `req_${Hex.encode(bytes)}`;
});

export function readRequestBytes(request: Request): Effect.Effect<Uint8Array, ProxyBodyReadError> {
  return Effect.tryPromise({
    try: async () => new Uint8Array(await request.arrayBuffer()),
    catch: (cause) =>
      new ProxyBodyReadError({
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

export function drainResponseBody(response: Response): Effect.Effect<void> {
  if (!response.body) {
    return Effect.void;
  }
  return Effect.tryPromise({
    try: () => response.body!.cancel(),
    catch: () => undefined,
  }).pipe(Effect.ignore);
}

export function mergeHeadTailBytes(
  head: Uint8Array,
  tail: Uint8Array,
  truncated: boolean,
): Uint8Array {
  if (!truncated) {
    return head;
  }
  const newline = textEncoder.encode("\n");
  const out = new Uint8Array(head.byteLength + newline.byteLength + tail.byteLength);
  out.set(head, 0);
  out.set(newline, head.byteLength);
  out.set(tail, head.byteLength + newline.byteLength);
  return out;
}

export function pricerFromRoutePricing(
  model: string,
  pricing: RoutePricing | undefined,
): OpenAIPricer | undefined {
  if (!pricing) {
    return undefined;
  }
  const rate: OpenAIRate = {
    inUsd: pricing.inputPerMillionUsd,
    outUsd: pricing.outputPerMillionUsd,
    ...(pricing.cacheReadPerMillionUsd !== undefined
      ? { cachedInUsd: pricing.cacheReadPerMillionUsd }
      : {}),
    ...(pricing.cacheWritePerMillionUsd !== undefined
      ? { cacheWriteUsd: pricing.cacheWritePerMillionUsd }
      : {}),
  };
  return new OpenAIPricer({ [model]: rate });
}

const OpenAIUsageObjSchema = Schema.fromJsonString(
  Schema.Struct({
    input_tokens: Schema.optional(Schema.Number),
    prompt_tokens: Schema.optional(Schema.Number),
    output_tokens: Schema.optional(Schema.Number),
    completion_tokens: Schema.optional(Schema.Number),
    input_tokens_details: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          cached_tokens: Schema.optional(Schema.Number),
        }),
      ),
    ),
    prompt_tokens_details: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          cached_tokens: Schema.optional(Schema.Number),
        }),
      ),
    ),
  }),
);
const decodeOpenAIUsageObj = Schema.decodeUnknownOption(OpenAIUsageObjSchema);

function balancedObjectAfter(text: string, from: number): string | undefined {
  const start = text.indexOf("{", from);
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return undefined;
}

function safeInt(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

/**
 * Extracts OpenAI Responses or Chat Completions usage from either a single JSON
 * body or an SSE stream (such as response.completed events).
 */
export function extractUsageOpenAIAny(body: Uint8Array | string): Usage {
  const direct = extractUsageOpenAI(body);
  if (direct.inputTokens + direct.outputTokens + direct.cacheReadInputTokens > 0) {
    return direct;
  }
  const text = typeof body === "string" ? body : textDecoder.decode(body);
  const needle = '"usage"';
  let best: Usage = EMPTY_USAGE;
  let pos = 0;
  for (;;) {
    const idx = text.indexOf(needle, pos);
    if (idx < 0) {
      break;
    }
    pos = idx + needle.length;
    const slice = balancedObjectAfter(text, pos);
    if (!slice) {
      continue;
    }
    const parsed = decodeOpenAIUsageObj(slice);
    if (Option.isNone(parsed)) {
      continue;
    }
    const u = parsed.value;
    const cached = Math.max(
      safeInt(u.input_tokens_details?.cached_tokens),
      safeInt(u.prompt_tokens_details?.cached_tokens),
    );
    const totalIn = Math.max(safeInt(u.input_tokens), safeInt(u.prompt_tokens));
    const fresh = Math.max(0, totalIn - cached);
    const out = Math.max(safeInt(u.output_tokens), safeInt(u.completion_tokens));
    if (fresh + out + cached > best.inputTokens + best.outputTokens + best.cacheReadInputTokens) {
      best = {
        inputTokens: fresh,
        outputTokens: out,
        cacheCreationInputTokens: 0,
        cacheCreation5m: 0,
        cacheCreation1h: 0,
        cacheReadInputTokens: cached,
      };
    }
  }
  return best;
}

export function isSseContentType(headers: Headers): boolean {
  const ct = (headers.get("content-type") ?? "").toLowerCase();
  return ct.includes("text/event-stream");
}

export function failureReasonFromStatus(
  status: number,
  quotaRejected: boolean,
): LeaseFailureReason {
  if (status === 429) {
    return quotaRejected ? "quota_rejected" : "rate_limit";
  }
  if (status === 401 || status === 403) {
    return "auth_error";
  }
  return "upstream_5xx";
}
