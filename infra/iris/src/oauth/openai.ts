import { EgressTransport } from "@lathe/iris-core/egress/transport";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  encodeJsonRecord,
  isTerminalOpenAIRefreshError,
  OAuthProtocolError,
  type OAuthToken,
  parseEndpointError,
  parseTokenResponse,
  readBoundedResponseText,
} from "./shared.ts";

export const OPENAI_CODEX_ISSUER = "https://auth.openai.com";
export const OPENAI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const MIN_DEVICE_POLL_INTERVAL_MS = 1_000;

export { isTerminalOpenAIRefreshError };

export interface OpenAIOAuthOptions {
  readonly issuer?: string | undefined;
  readonly tokenUrl?: string | undefined;
  readonly clientId?: string | undefined;
}

export interface OpenAIDeviceCode {
  readonly deviceAuthId: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly intervalMs: number;
}

export interface OpenAIDeviceGrant {
  readonly authorizationCode: string;
  readonly codeVerifier: string;
}

export class OpenAIDevicePendingError extends Schema.TaggedError<OpenAIDevicePendingError>()(
  "OpenAIDevicePendingError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class OpenAIDeviceUnavailableError extends Schema.TaggedError<OpenAIDeviceUnavailableError>()(
  "OpenAIDeviceUnavailableError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class OpenAIDeviceStatusError extends Schema.TaggedError<OpenAIDeviceStatusError>()(
  "OpenAIDeviceStatusError",
  {
    statusCode: Schema.Int,
  },
) {
  override get message(): string {
    return `device authorization failed with status ${this.statusCode}`;
  }

  get isFinal(): boolean {
    return Math.floor(this.statusCode / 100) === 4;
  }
}

function resolveIssuer(options?: OpenAIOAuthOptions): string {
  const raw = options?.issuer && options.issuer !== "" ? options.issuer : OPENAI_CODEX_ISSUER;
  return raw.replace(/\/+$/u, "");
}

function resolveTokenUrl(options?: OpenAIOAuthOptions): string {
  if (options?.tokenUrl && options.tokenUrl !== "") {
    return options.tokenUrl;
  }
  if (options?.issuer && options.issuer !== "") {
    return `${resolveIssuer(options)}/oauth/token`;
  }
  return OPENAI_CODEX_TOKEN_URL;
}

function resolveClientId(options?: OpenAIOAuthOptions): string {
  return options?.clientId && options.clientId !== "" ? options.clientId : OPENAI_CODEX_CLIENT_ID;
}

const DeviceCodeResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    device_auth_id: Schema.optional(Schema.String),
    user_code: Schema.optional(Schema.String),
    usercode: Schema.optional(Schema.String),
    interval: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  }),
);

const decodeDeviceCodeResponse = Schema.decodeUnknownOption(DeviceCodeResponseSchema);

const DevicePollResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    authorization_code: Schema.optional(Schema.String),
    code_verifier: Schema.optional(Schema.String),
  }),
);

const decodeDevicePollResponse = Schema.decodeUnknownOption(DevicePollResponseSchema);

function parsePollIntervalMs(raw: number | string | undefined): number {
  let seconds = 0;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    seconds = Math.trunc(raw);
  } else if (typeof raw === "string") {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isSafeInteger(parsed)) {
      seconds = parsed;
    }
  }
  const ms = seconds * 1_000;
  return ms > MIN_DEVICE_POLL_INTERVAL_MS ? ms : MIN_DEVICE_POLL_INTERVAL_MS;
}

export const refreshOpenAICodexToken = Effect.fn("iris.oauth.openai.refresh")(function* (
  refreshToken: string,
  options?: OpenAIOAuthOptions,
) {
  const transport = yield* EgressTransport;
  const request = new Request(resolveTokenUrl(options), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: encodeJsonRecord({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: resolveClientId(options),
    }),
  });
  const response = yield* transport.fetch("openai_codex", request);
  const rawBody = yield* readBoundedResponseText("openai_codex", response);
  if (response.status !== 200) {
    return yield* parseEndpointError("openai_codex", response.status, rawBody);
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const token = yield* Effect.fromResult(parseTokenResponse("openai_codex", rawBody, nowMs));
  const normalized: OAuthToken = token.refreshToken === "" ? { ...token, refreshToken } : token;
  return normalized;
});

export const requestOpenAIDeviceCode = Effect.fn("iris.oauth.openai.requestDeviceCode")(function* (
  options?: OpenAIOAuthOptions,
) {
  const transport = yield* EgressTransport;
  const issuer = resolveIssuer(options);
  const request = new Request(`${issuer}/api/accounts/deviceauth/usercode`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: encodeJsonRecord({ client_id: resolveClientId(options) }),
  });
  const response = yield* transport.fetch("openai_codex", request);
  const rawBody = yield* readBoundedResponseText("openai_codex", response);
  if (response.status === 404) {
    return yield* new OpenAIDeviceUnavailableError({
      detail: "device code login is not enabled for this client",
    });
  }
  if (response.status < 200 || response.status >= 300) {
    return yield* new OAuthProtocolError({
      provider: "openai_codex",
      detail: `device code request failed with status ${response.status}`,
    });
  }
  const parsed = decodeDeviceCodeResponse(rawBody);
  if (Option.isNone(parsed)) {
    return yield* new OAuthProtocolError({
      provider: "openai_codex",
      detail: "device code request: failed to parse JSON response",
    });
  }
  const deviceAuthId = parsed.value.device_auth_id ?? "";
  const userCode = parsed.value.user_code || parsed.value.usercode || "";
  if (deviceAuthId === "" || userCode === "") {
    return yield* new OAuthProtocolError({
      provider: "openai_codex",
      detail: "device code request: response missing device_auth_id or user_code",
    });
  }
  return {
    deviceAuthId,
    userCode,
    verificationUrl: `${issuer}/codex/device`,
    intervalMs: parsePollIntervalMs(parsed.value.interval),
  } satisfies OpenAIDeviceCode;
});

export const pollOpenAIDeviceCode = Effect.fn("iris.oauth.openai.pollDeviceCode")(function* (
  code: Pick<OpenAIDeviceCode, "deviceAuthId" | "userCode">,
  options?: OpenAIOAuthOptions,
) {
  const transport = yield* EgressTransport;
  const issuer = resolveIssuer(options);
  const request = new Request(`${issuer}/api/accounts/deviceauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: encodeJsonRecord({
      device_auth_id: code.deviceAuthId,
      user_code: code.userCode,
    }),
  });
  const response = yield* transport.fetch("openai_codex", request);
  const rawBody = yield* readBoundedResponseText("openai_codex", response);
  if (response.status === 403 || response.status === 404) {
    return yield* new OpenAIDevicePendingError({
      detail: "device authorization pending",
    });
  }
  if (response.status < 200 || response.status >= 300) {
    return yield* new OpenAIDeviceStatusError({ statusCode: response.status });
  }
  const parsed = decodeDevicePollResponse(rawBody);
  if (Option.isNone(parsed)) {
    return yield* new OAuthProtocolError({
      provider: "openai_codex",
      detail: "device authorization: failed to parse JSON response",
    });
  }
  const authorizationCode = parsed.value.authorization_code ?? "";
  const codeVerifier = parsed.value.code_verifier ?? "";
  if (authorizationCode === "" || codeVerifier === "") {
    return yield* new OAuthProtocolError({
      provider: "openai_codex",
      detail: "device authorization: response missing authorization_code or code_verifier",
    });
  }
  return {
    authorizationCode,
    codeVerifier,
  } satisfies OpenAIDeviceGrant;
});

export const exchangeOpenAIDeviceGrant = Effect.fn("iris.oauth.openai.exchangeDeviceGrant")(
  function* (grant: OpenAIDeviceGrant, options?: OpenAIOAuthOptions) {
    const transport = yield* EgressTransport;
    const issuer = resolveIssuer(options);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: grant.authorizationCode,
      redirect_uri: `${issuer}/deviceauth/callback`,
      client_id: resolveClientId(options),
      code_verifier: grant.codeVerifier,
    });
    const request = new Request(resolveTokenUrl(options), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    });
    const response = yield* transport.fetch("openai_codex", request);
    const rawBody = yield* readBoundedResponseText("openai_codex", response);
    if (response.status !== 200) {
      return yield* parseEndpointError("openai_codex", response.status, rawBody);
    }
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.fromResult(parseTokenResponse("openai_codex", rawBody, nowMs));
  },
);
