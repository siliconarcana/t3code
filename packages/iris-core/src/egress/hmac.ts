import * as Clock from "effect/Clock";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const IRIS_EGRESS_TARGET_HEADER = "x-iris-egress-target";
export const IRIS_EGRESS_TS_HEADER = "x-iris-egress-ts";
export const IRIS_EGRESS_SIG_HEADER = "x-iris-egress-sig";
export const IRIS_EGRESS_METHOD_HEADER = "x-iris-egress-method";

export const IRIS_EGRESS_REPLAY_WINDOW_MS = 30_000;

export const IRIS_EGRESS_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "api.anthropic.com",
  "platform.claude.com",
  "chatgpt.com",
  "auth.openai.com",
  "api.openai.com",
  "openrouter.ai",
  "daily-cloudcode-pa.googleapis.com",
  "oauth2.googleapis.com",
  "www.googleapis.com",
]);

export const EgressAuthErrorReason = Schema.Literals([
  "missing_header",
  "invalid_target",
  "host_not_allowed",
  "invalid_timestamp",
  "timestamp_out_of_window",
  "invalid_signature",
  "crypto_error",
]);
export type EgressAuthErrorReason = typeof EgressAuthErrorReason.Type;

export class EgressAuthError extends Schema.TaggedError<EgressAuthError>()("EgressAuthError", {
  reason: EgressAuthErrorReason,
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export type EgressSignedHeaders = {
  readonly [IRIS_EGRESS_TARGET_HEADER]: string;
  readonly [IRIS_EGRESS_TS_HEADER]: string;
  readonly [IRIS_EGRESS_SIG_HEADER]: string;
  readonly [IRIS_EGRESS_METHOD_HEADER]: string;
};

export interface VerifiedEgressRequest {
  readonly method: string;
  readonly target: string;
  readonly targetUrl: URL;
  readonly timestampMs: number;
}

const textEncoder = new TextEncoder();

export function canonicalEgressPayload(
  method: string,
  target: string,
  timestampMs: number,
): string {
  return `${method.toUpperCase()}\n${target}\n${timestampMs}`;
}

export const validateEgressTarget = Effect.fn("iris.egress.validateTarget")(function* (
  rawTarget: string,
  allowedHosts: ReadonlySet<string> = IRIS_EGRESS_ALLOWED_HOSTS,
) {
  const url = yield* Effect.try({
    try: () => new URL(rawTarget),
    catch: () =>
      new EgressAuthError({
        reason: "invalid_target",
        detail: "Egress target is not a valid URL",
      }),
  });
  if (url.protocol !== "https:") {
    return yield* new EgressAuthError({
      reason: "invalid_target",
      detail: `Egress target must use https (got ${url.protocol})`,
    });
  }
  if (url.username !== "" || url.password !== "") {
    return yield* new EgressAuthError({
      reason: "invalid_target",
      detail: "Egress target must not embed credentials",
    });
  }
  const hostname = url.hostname.toLowerCase();
  if (!allowedHosts.has(hostname)) {
    return yield* new EgressAuthError({
      reason: "host_not_allowed",
      detail: `Upstream host '${hostname}' is not in the egress allowlist`,
    });
  }
  return url;
});

const importHmacKey = (secret: Redacted.Redacted<string>) =>
  Mac.key(Mac.hmacSha256, textEncoder.encode(Redacted.value(secret))).pipe(
    Effect.mapError(
      (error) =>
        new EgressAuthError({
          reason: "crypto_error",
          detail: error.message,
        }),
    ),
  );

export const signEgressRequest = Effect.fn("iris.egress.signRequest")(function* (params: {
  readonly method: string;
  readonly target: string;
  readonly secret: Redacted.Redacted<string>;
  readonly timestampMs?: number;
  readonly allowedHosts?: ReadonlySet<string>;
}) {
  yield* validateEgressTarget(params.target, params.allowedHosts);
  const method = params.method.toUpperCase();
  const timestampMs =
    params.timestampMs === undefined ? yield* Clock.currentTimeMillis : params.timestampMs;
  const mac = yield* Mac.Mac;
  const key = yield* importHmacKey(params.secret);
  const payload = textEncoder.encode(canonicalEgressPayload(method, params.target, timestampMs));
  const tag = yield* mac.sign(key, payload).pipe(
    Effect.mapError(
      (error) =>
        new EgressAuthError({
          reason: "crypto_error",
          detail: error.message,
        }),
    ),
  );
  const headers: EgressSignedHeaders = {
    [IRIS_EGRESS_TARGET_HEADER]: params.target,
    [IRIS_EGRESS_TS_HEADER]: String(timestampMs),
    [IRIS_EGRESS_SIG_HEADER]: Hex.encode(tag),
    [IRIS_EGRESS_METHOD_HEADER]: method,
  };
  return headers;
});

const readHeader = (
  headers: Headers | Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined => {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && value !== undefined) {
      return value;
    }
  }
  return undefined;
};

export const verifyEgressRequest = Effect.fn("iris.egress.verifyRequest")(function* (params: {
  readonly headers: Headers | Readonly<Record<string, string | undefined>>;
  readonly secret: Redacted.Redacted<string>;
  readonly replayWindowMs?: number;
  readonly allowedHosts?: ReadonlySet<string>;
}) {
  const target = readHeader(params.headers, IRIS_EGRESS_TARGET_HEADER)?.trim();
  const tsHeader = readHeader(params.headers, IRIS_EGRESS_TS_HEADER)?.trim();
  const sigHeader = readHeader(params.headers, IRIS_EGRESS_SIG_HEADER)?.trim();
  const methodHeader = readHeader(params.headers, IRIS_EGRESS_METHOD_HEADER)?.trim();

  if (!target || !tsHeader || !sigHeader || !methodHeader) {
    return yield* new EgressAuthError({
      reason: "missing_header",
      detail: "Missing one or more required X-Iris-Egress-* authentication headers",
    });
  }

  const targetUrl = yield* validateEgressTarget(target, params.allowedHosts);

  if (!/^\d+$/.test(tsHeader)) {
    return yield* new EgressAuthError({
      reason: "invalid_timestamp",
      detail: "X-Iris-Egress-Ts must be an integer Unix millisecond timestamp",
    });
  }
  const timestampMs = Number(tsHeader);
  if (!Number.isSafeInteger(timestampMs)) {
    return yield* new EgressAuthError({
      reason: "invalid_timestamp",
      detail: "X-Iris-Egress-Ts is out of safe integer range",
    });
  }

  const nowMs = yield* Clock.currentTimeMillis;
  const replayWindowMs = params.replayWindowMs ?? IRIS_EGRESS_REPLAY_WINDOW_MS;
  if (Math.abs(nowMs - timestampMs) > replayWindowMs) {
    return yield* new EgressAuthError({
      reason: "timestamp_out_of_window",
      detail: `Timestamp skew exceeds ${replayWindowMs}ms replay window`,
    });
  }

  const decodedSig = Hex.decode(sigHeader);
  if (Result.isFailure(decodedSig) || decodedSig.success.byteLength !== 32) {
    return yield* new EgressAuthError({
      reason: "invalid_signature",
      detail: "X-Iris-Egress-Sig must be a 64-character hex SHA-256 HMAC",
    });
  }

  const method = methodHeader.toUpperCase();
  const mac = yield* Mac.Mac;
  const key = yield* importHmacKey(params.secret);
  const payload = textEncoder.encode(canonicalEgressPayload(method, target, timestampMs));
  const valid = yield* mac.verify(key, decodedSig.success, payload).pipe(
    Effect.mapError(
      (error) =>
        new EgressAuthError({
          reason: "crypto_error",
          detail: error.message,
        }),
    ),
  );
  if (!valid) {
    return yield* new EgressAuthError({
      reason: "invalid_signature",
      detail: "HMAC-SHA256 signature verification failed",
    });
  }

  const verified: VerifiedEgressRequest = {
    method,
    target,
    targetUrl,
    timestampMs,
  };
  return verified;
});
