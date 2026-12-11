import type { ProviderId } from "@lathe/iris-contract/status";
import type { EgressTransportError } from "@lathe/iris-core/egress/transport";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const DEFAULT_OAUTH_RESPONSE_MAX_BYTES = 1024 * 1024;

const textDecoder = new TextDecoder();

export interface OAuthIdentity {
  readonly accountUuid?: string | undefined;
  readonly orgUuid?: string | undefined;
  readonly accountId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly email?: string | undefined;
}

export interface OAuthToken {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly identity: OAuthIdentity;
}

export class OAuthTokenEndpointError extends Schema.TaggedError<OAuthTokenEndpointError>()(
  "OAuthTokenEndpointError",
  {
    provider: Schema.String,
    statusCode: Schema.Int,
    code: Schema.String,
    description: Schema.String,
  },
) {
  override get message(): string {
    if (this.code === "") {
      return `oauth token request (${this.provider}): status ${this.statusCode}: ${this.description}`;
    }
    if (this.description === "") {
      return `oauth token request (${this.provider}): status ${this.statusCode}: ${this.code}`;
    }
    return `oauth token request (${this.provider}): status ${this.statusCode}: ${this.code}: ${this.description}`;
  }
}

export class OAuthProtocolError extends Schema.TaggedError<OAuthProtocolError>()(
  "OAuthProtocolError",
  {
    provider: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `oauth protocol error (${this.provider}): ${this.detail}`;
  }
}

export type OAuthError = OAuthTokenEndpointError | OAuthProtocolError | EgressTransportError;

const TERMINAL_REFRESH_CODES: ReadonlySet<string> = new Set([
  "invalid_grant",
  "refresh_token_expired",
  "refresh_token_reused",
  "refresh_token_invalidated",
]);

const isTokenEndpointError = Schema.is(OAuthTokenEndpointError);

export function isTerminalRefreshError(err: unknown): boolean {
  return isTokenEndpointError(err) && TERMINAL_REFRESH_CODES.has(err.code);
}

export function isTerminalOpenAIRefreshError(err: unknown): boolean {
  if (isTokenEndpointError(err) && err.statusCode === 401) {
    return true;
  }
  return isTerminalRefreshError(err);
}

export function needsRefreshAt(expiresAtMs: number, withinMs: number, nowMs: number): boolean {
  if (expiresAtMs <= 0) {
    return true;
  }
  return nowMs + withinMs >= expiresAtMs;
}

export const needsRefresh = Effect.fn("iris.oauth.needsRefresh")(function* (
  expiresAtMs: number,
  withinMs: number,
) {
  const nowMs = yield* Clock.currentTimeMillis;
  return needsRefreshAt(expiresAtMs, withinMs, nowMs);
});

const IdTokenClaimsSchema = Schema.fromJsonString(
  Schema.Struct({
    sub: Schema.optional(Schema.String),
    email: Schema.optional(Schema.String),
    "https://api.openai.com/auth": Schema.optional(
      Schema.Struct({
        chatgpt_account_id: Schema.optional(Schema.String),
      }),
    ),
  }),
);

const decodeIdTokenClaims = Schema.decodeUnknownOption(IdTokenClaimsSchema);

export function identityFromIdToken(idToken: string): OAuthIdentity {
  const parts = idToken.split(".");
  const rawPayload = parts[1];
  if (rawPayload === undefined || rawPayload === "") {
    return {};
  }
  const decoded = Base64Url.decode(rawPayload);
  if (Result.isFailure(decoded)) {
    return {};
  }
  const claims = decodeIdTokenClaims(textDecoder.decode(decoded.success));
  if (Option.isNone(claims)) {
    return {};
  }
  const accountId =
    claims.value["https://api.openai.com/auth"]?.chatgpt_account_id || claims.value.sub || "";
  const email = claims.value.email ?? "";
  return {
    ...(accountId !== "" ? { accountId } : {}),
    ...(email !== "" ? { email } : {}),
  };
}

const TokenResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.optional(Schema.String),
    refresh_token: Schema.optional(Schema.String),
    expires_in: Schema.optional(Schema.Number),
    id_token: Schema.optional(Schema.String),
    account: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          uuid: Schema.optional(Schema.String),
          email_address: Schema.optional(Schema.String),
        }),
      ),
    ),
    organization: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          uuid: Schema.optional(Schema.String),
        }),
      ),
    ),
  }),
);

const decodeTokenResponse = Schema.decodeUnknownOption(TokenResponseSchema);

const EndpointErrorSchema = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.optional(Schema.Unknown),
    error_description: Schema.optional(Schema.String),
  }),
);

const decodeEndpointError = Schema.decodeUnknownOption(EndpointErrorSchema);

function truncateString(text: string, maxLen: number): string {
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseEndpointError(
  provider: ProviderId,
  statusCode: number,
  rawBody: string,
): OAuthTokenEndpointError {
  const parsed = decodeEndpointError(rawBody);
  if (Option.isNone(parsed)) {
    return new OAuthTokenEndpointError({
      provider,
      statusCode,
      code: "",
      description: truncateString(rawBody, 256),
    });
  }
  const rawErr = parsed.value.error;
  const description = parsed.value.error_description ?? "";
  if (typeof rawErr === "string") {
    return new OAuthTokenEndpointError({
      provider,
      statusCode,
      code: rawErr,
      description,
    });
  }
  if (isPlainRecord(rawErr)) {
    const code = typeof rawErr["code"] === "string" ? rawErr["code"] : "";
    const message = typeof rawErr["message"] === "string" ? rawErr["message"] : "";
    if (code !== "") {
      return new OAuthTokenEndpointError({
        provider,
        statusCode,
        code,
        description: description !== "" ? description : message,
      });
    }
  }
  return new OAuthTokenEndpointError({
    provider,
    statusCode,
    code: "",
    description: truncateString(rawBody, 256),
  });
}

export function parseTokenResponse(
  provider: ProviderId,
  rawBody: string,
  nowMs: number,
): Result.Result<OAuthToken, OAuthProtocolError> {
  const parsed = decodeTokenResponse(rawBody);
  if (Option.isNone(parsed)) {
    return Result.fail(
      new OAuthProtocolError({
        provider,
        detail: "oauth token request: failed to parse JSON response",
      }),
    );
  }
  const data = parsed.value;
  const accessToken = data.access_token ?? "";
  if (accessToken === "") {
    return Result.fail(
      new OAuthProtocolError({
        provider,
        detail: "oauth token request: response missing access_token",
      }),
    );
  }
  let identity: OAuthIdentity;
  if (data.id_token !== undefined && data.id_token !== "") {
    identity = identityFromIdToken(data.id_token);
  } else {
    const accountUuid = data.account?.uuid ?? "";
    const orgUuid = data.organization?.uuid ?? "";
    const email = data.account?.email_address ?? "";
    identity = {
      ...(accountUuid !== "" ? { accountUuid } : {}),
      ...(orgUuid !== "" ? { orgUuid } : {}),
      ...(email !== "" ? { email } : {}),
    };
  }
  const expiresIn =
    data.expires_in !== undefined && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? Math.trunc(data.expires_in)
      : 0;
  return Result.succeed({
    accessToken,
    refreshToken: data.refresh_token ?? "",
    expiresAt: expiresIn > 0 ? nowMs + expiresIn * 1000 : 0,
    identity,
  });
}

export function encodeJsonRecord(record: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(record);
}

export function readBoundedResponseText(
  provider: ProviderId,
  response: Response,
  maxBytes: number = DEFAULT_OAUTH_RESPONSE_MAX_BYTES,
): Effect.Effect<string, OAuthProtocolError> {
  return Effect.tryPromise({
    try: async () => {
      if (!response.body) {
        const text = await response.text();
        return text.length > maxBytes ? text.slice(0, maxBytes) : text;
      }
      const reader = response.body.getReader();
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value.byteLength === 0) {
            continue;
          }
          const remaining = maxBytes - total;
          if (remaining <= 0) {
            await reader.cancel();
            break;
          }
          if (value.byteLength <= remaining) {
            chunks.push(value);
            total += value.byteLength;
          } else {
            chunks.push(value.subarray(0, remaining));
            total += remaining;
            await reader.cancel();
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return textDecoder.decode(out);
    },
    catch: (cause) =>
      new OAuthProtocolError({
        provider,
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}
