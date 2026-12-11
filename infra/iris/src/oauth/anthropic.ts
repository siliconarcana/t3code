import { EgressTransport } from "@lathe/iris-core/egress/transport";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import {
  encodeJsonRecord,
  isTerminalRefreshError,
  type OAuthToken,
  parseEndpointError,
  parseTokenResponse,
  readBoundedResponseText,
} from "./shared.ts";

export const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
export const ANTHROPIC_AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
export const ANTHROPIC_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
export const ANTHROPIC_SCOPES = "user:inference user:profile";

export interface AnthropicOAuthOptions {
  readonly tokenUrl?: string | undefined;
  readonly clientId?: string | undefined;
  readonly authorizeUrl?: string | undefined;
  readonly redirectUri?: string | undefined;
  readonly scopes?: string | undefined;
}

export { isTerminalRefreshError };

function resolveClientId(options?: AnthropicOAuthOptions): string {
  return options?.clientId && options.clientId !== "" ? options.clientId : ANTHROPIC_CLIENT_ID;
}

function resolveTokenUrl(options?: AnthropicOAuthOptions): string {
  return options?.tokenUrl && options.tokenUrl !== "" ? options.tokenUrl : ANTHROPIC_TOKEN_URL;
}

function resolveAuthorizeUrl(options?: AnthropicOAuthOptions): string {
  return options?.authorizeUrl && options.authorizeUrl !== ""
    ? options.authorizeUrl
    : ANTHROPIC_AUTHORIZE_URL;
}

function resolveRedirectUri(options?: AnthropicOAuthOptions): string {
  return options?.redirectUri && options.redirectUri !== ""
    ? options.redirectUri
    : ANTHROPIC_REDIRECT_URI;
}

function resolveScopes(options?: AnthropicOAuthOptions): string {
  return options?.scopes && options.scopes !== "" ? options.scopes : ANTHROPIC_SCOPES;
}

/**
 * Builds Claude Code's PKCE browser authorization URL preserving exact parameter order.
 */
export function buildAnthropicAuthorizeUrl(
  params: {
    readonly state: string;
    readonly challenge: string;
  },
  options?: AnthropicOAuthOptions,
): string {
  const query = [
    "code=true",
    `client_id=${encodeURIComponent(resolveClientId(options))}`,
    "response_type=code",
    `redirect_uri=${encodeURIComponent(resolveRedirectUri(options))}`,
    `scope=${encodeURIComponent(resolveScopes(options))}`,
    `code_challenge=${encodeURIComponent(params.challenge)}`,
    "code_challenge_method=S256",
    `state=${encodeURIComponent(params.state)}`,
  ].join("&");
  return `${resolveAuthorizeUrl(options)}?${query}`;
}

const postAnthropicToken = Effect.fn("iris.oauth.anthropic.postToken")(function* (
  payload: Readonly<Record<string, string>>,
  options?: AnthropicOAuthOptions,
) {
  const transport = yield* EgressTransport;
  const request = new Request(resolveTokenUrl(options), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: encodeJsonRecord(payload),
  });
  const response = yield* transport.fetch("anthropic", request);
  const rawBody = yield* readBoundedResponseText("anthropic", response);
  if (response.status !== 200) {
    return yield* parseEndpointError("anthropic", response.status, rawBody);
  }
  const nowMs = yield* Clock.currentTimeMillis;
  return yield* Effect.fromResult(parseTokenResponse("anthropic", rawBody, nowMs));
});

export const refreshAnthropicToken = Effect.fn("iris.oauth.anthropic.refresh")(function* (
  refreshToken: string,
  options?: AnthropicOAuthOptions,
) {
  const token = yield* postAnthropicToken(
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: resolveClientId(options),
    },
    options,
  );
  const normalized: OAuthToken = token.refreshToken === "" ? { ...token, refreshToken } : token;
  return normalized;
});

export const exchangeAnthropicCode = Effect.fn("iris.oauth.anthropic.exchangeCode")(function* (
  params: {
    readonly code: string;
    readonly state?: string | undefined;
    readonly verifier: string;
  },
  options?: AnthropicOAuthOptions,
) {
  const form: Record<string, string> = {
    grant_type: "authorization_code",
    code: params.code,
    client_id: resolveClientId(options),
    redirect_uri: resolveRedirectUri(options),
    code_verifier: params.verifier,
  };
  if (params.state !== undefined && params.state !== "") {
    form["state"] = params.state;
  }
  return yield* postAnthropicToken(form, options);
});
