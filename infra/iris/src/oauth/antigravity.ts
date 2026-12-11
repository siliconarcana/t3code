import { EgressTransport } from "@lathe/iris-core/egress/transport";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  encodeJsonRecord,
  OAuthProtocolError,
  type OAuthToken,
  parseEndpointError,
  parseTokenResponse,
  readBoundedResponseText,
} from "./shared.ts";

export const ANTIGRAVITY_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/auth";
export const ANTIGRAVITY_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const ANTIGRAVITY_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
export const ANTIGRAVITY_REDIRECT_URI = "https://antigravity.google/oauth-callback";
export const ANTIGRAVITY_API_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
// Supplied at runtime via Worker secrets ANTIGRAVITY_OAUTH_CLIENT_ID / ANTIGRAVITY_OAUTH_CLIENT_SECRET.
export const ANTIGRAVITY_CLIENT_ID = "";
export const ANTIGRAVITY_CLIENT_SECRET = "";
export const ANTIGRAVITY_SCOPES =
  "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs https://www.googleapis.com/auth/aicode openid";
export const ANTIGRAVITY_USER_AGENT =
  "antigravity/cli/1.5.18 (aidev_client; os_type=linux; arch=amd64)";

export interface AntigravityOAuthOptions {
  readonly authorizeUrl?: string | undefined;
  readonly tokenUrl?: string | undefined;
  readonly userInfoUrl?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly redirectUri?: string | undefined;
  readonly scopes?: string | undefined;
  readonly onboardPollDelayMs?: number | undefined;
}

export interface AntigravityUserInfo {
  readonly id: string;
  readonly email: string;
}

function resolveAuthorizeUrl(options?: AntigravityOAuthOptions): string {
  return options?.authorizeUrl && options.authorizeUrl !== ""
    ? options.authorizeUrl
    : ANTIGRAVITY_AUTHORIZE_URL;
}

function resolveTokenUrl(options?: AntigravityOAuthOptions): string {
  return options?.tokenUrl && options.tokenUrl !== "" ? options.tokenUrl : ANTIGRAVITY_TOKEN_URL;
}

function resolveUserInfoUrl(options?: AntigravityOAuthOptions): string {
  return options?.userInfoUrl && options.userInfoUrl !== ""
    ? options.userInfoUrl
    : ANTIGRAVITY_USERINFO_URL;
}

function resolveApiBaseUrl(options?: AntigravityOAuthOptions): string {
  const raw = options?.apiBaseUrl !== undefined ? options.apiBaseUrl : ANTIGRAVITY_API_BASE_URL;
  return raw.replace(/\/+$/u, "");
}

function resolveClientId(options?: AntigravityOAuthOptions): string {
  return options?.clientId && options.clientId !== "" ? options.clientId : ANTIGRAVITY_CLIENT_ID;
}

function resolveClientSecret(options?: AntigravityOAuthOptions): string {
  return options?.clientSecret !== undefined ? options.clientSecret : ANTIGRAVITY_CLIENT_SECRET;
}

function resolveRedirectUri(options?: AntigravityOAuthOptions): string {
  return options?.redirectUri && options.redirectUri !== ""
    ? options.redirectUri
    : ANTIGRAVITY_REDIRECT_URI;
}

function resolveScopes(options?: AntigravityOAuthOptions): string {
  return options?.scopes && options.scopes !== "" ? options.scopes : ANTIGRAVITY_SCOPES;
}

export function buildAntigravityAuthorizeUrl(
  params: {
    readonly state: string;
    readonly challenge: string;
  },
  options?: AntigravityOAuthOptions,
): string {
  const query = new URLSearchParams({
    access_type: "offline",
    client_id: resolveClientId(options),
    code_challenge: params.challenge,
    code_challenge_method: "S256",
    prompt: "consent",
    redirect_uri: resolveRedirectUri(options),
    response_type: "code",
    scope: resolveScopes(options),
    state: params.state,
  });
  return `${resolveAuthorizeUrl(options)}?${query.toString()}`;
}

const sendAntigravityTokenForm = Effect.fn("iris.oauth.antigravity.sendTokenForm")(function* (
  form: URLSearchParams,
  options?: AntigravityOAuthOptions,
) {
  const transport = yield* EgressTransport;
  const request = new Request(resolveTokenUrl(options), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: form.toString(),
  });
  const response = yield* transport.fetch("antigravity", request);
  const rawBody = yield* readBoundedResponseText("antigravity", response);
  if (response.status !== 200) {
    return yield* parseEndpointError("antigravity", response.status, rawBody);
  }
  const nowMs = yield* Clock.currentTimeMillis;
  return yield* Effect.fromResult(parseTokenResponse("antigravity", rawBody, nowMs));
});

const UserInfoSchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.String),
    sub: Schema.optional(Schema.String),
    email: Schema.optional(Schema.String),
  }),
);
const decodeUserInfo = Schema.decodeUnknownOption(UserInfoSchema);

export const fetchAntigravityUserInfo = Effect.fn("iris.oauth.antigravity.fetchUserInfo")(
  function* (accessToken: string, options?: AntigravityOAuthOptions) {
    const transport = yield* EgressTransport;
    const request = new Request(resolveUserInfoUrl(options), {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
      },
    });
    const response = yield* transport.fetch("antigravity", request);
    const rawBody = yield* readBoundedResponseText("antigravity", response, 64 * 1024);
    if (response.status !== 200) {
      return yield* new OAuthProtocolError({
        provider: "antigravity",
        detail: `google userinfo: status ${response.status}`,
      });
    }
    const parsed = decodeUserInfo(rawBody);
    if (Option.isNone(parsed)) {
      return yield* new OAuthProtocolError({
        provider: "antigravity",
        detail: "google userinfo: failed to parse JSON response",
      });
    }
    const id = (parsed.value.id || parsed.value.sub || "").trim();
    const email = (parsed.value.email ?? "").trim();
    return { id, email } satisfies AntigravityUserInfo;
  },
);

const GenericJsonObjectSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(GenericJsonObjectSchema);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractProjectIdFromRecord(data: Readonly<Record<string, unknown>>): string {
  for (const key of ["cloudaicompanionProject", "projectId", "project"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
    if (isPlainRecord(value) && typeof value["id"] === "string" && value["id"].trim() !== "") {
      return value["id"].trim();
    }
  }
  return "";
}

export function extractCcpaProjectId(raw: string): string {
  const parsed = decodeJsonObject(raw);
  if (Option.isNone(parsed)) {
    return "";
  }
  return extractProjectIdFromRecord(parsed.value);
}

const LoadCodeAssistTierSchema = Schema.fromJsonString(
  Schema.Struct({
    currentTier: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          id: Schema.optional(Schema.String),
        }),
      ),
    ),
    allowedTiers: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.optional(Schema.String),
          isDefault: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  }),
);
const decodeLoadCodeAssistTier = Schema.decodeUnknownOption(LoadCodeAssistTierSchema);

function defaultAntigravityTier(raw: string): string {
  const parsed = decodeLoadCodeAssistTier(raw);
  if (Option.isSome(parsed)) {
    for (const tier of parsed.value.allowedTiers ?? []) {
      const id = (tier.id ?? "").trim();
      if (tier.isDefault && id !== "") {
        return id;
      }
    }
    const currentId = (parsed.value.currentTier?.id ?? "").trim();
    if (currentId !== "") {
      return currentId;
    }
  }
  return "free-tier";
}

const OnboardResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    done: Schema.optional(Schema.Boolean),
    response: Schema.optional(Schema.Unknown),
  }),
);
const decodeOnboardResponse = Schema.decodeUnknownOption(OnboardResponseSchema);

const postCcpa = Effect.fn("iris.oauth.antigravity.postCcpa")(function* (
  endpoint: string,
  accessToken: string,
  body: string,
) {
  const transport = yield* EgressTransport;
  const request = new Request(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": ANTIGRAVITY_USER_AGENT,
    },
    body,
  });
  const response = yield* transport.fetch("antigravity", request);
  const rawBody = yield* readBoundedResponseText("antigravity", response);
  if (response.status < 200 || response.status >= 300) {
    return yield* new OAuthProtocolError({
      provider: "antigravity",
      detail: `ccpa ${endpoint}: status ${response.status}: ${rawBody.trim()}`,
    });
  }
  return rawBody;
});

export const fetchAntigravityProjectId = Effect.fn("iris.oauth.antigravity.fetchProjectId")(
  function* (accessToken: string, options?: AntigravityOAuthOptions) {
    const base = resolveApiBaseUrl(options);
    if (base === "") {
      return yield* new OAuthProtocolError({
        provider: "antigravity",
        detail: "antigravity project lookup: empty API base URL",
      });
    }
    const loadData = yield* postCcpa(
      `${base}/v1internal:loadCodeAssist`,
      accessToken,
      '{"metadata":{"ideType":"ANTIGRAVITY"}}',
    );
    const immediateProjectId = extractCcpaProjectId(loadData);
    if (immediateProjectId !== "") {
      return immediateProjectId;
    }

    const tierId = defaultAntigravityTier(loadData);
    const onboardBody = encodeJsonRecord({
      tierId,
      metadata: { ideType: "ANTIGRAVITY" },
    });
    const pollDelayMs = options?.onboardPollDelayMs ?? 1_000;

    for (let attempt = 0; attempt < 5; attempt++) {
      const onboardData = yield* postCcpa(
        `${base}/v1internal:onboardUser`,
        accessToken,
        onboardBody,
      );
      const parsed = decodeOnboardResponse(onboardData);
      if (Option.isSome(parsed) && parsed.value.done) {
        const inner = parsed.value.response;
        if (isPlainRecord(inner)) {
          const projectId = extractProjectIdFromRecord(inner);
          if (projectId !== "") {
            return projectId;
          }
        }
        return yield* new OAuthProtocolError({
          provider: "antigravity",
          detail: "antigravity onboardUser completed without a project id",
        });
      }
      if (attempt < 4 && pollDelayMs > 0) {
        yield* Effect.sleep(Duration.millis(pollDelayMs));
      }
    }

    return yield* new OAuthProtocolError({
      provider: "antigravity",
      detail: "antigravity onboardUser did not complete",
    });
  },
);

export const refreshAntigravityToken = Effect.fn("iris.oauth.antigravity.refresh")(function* (
  refreshToken: string,
  options?: AntigravityOAuthOptions,
) {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: resolveClientId(options),
  });
  const secret = resolveClientSecret(options);
  if (secret !== "") {
    form.set("client_secret", secret);
  }
  const token = yield* sendAntigravityTokenForm(form, options);
  const normalized: OAuthToken = token.refreshToken === "" ? { ...token, refreshToken } : token;
  return normalized;
});

export const exchangeAntigravityCode = Effect.fn("iris.oauth.antigravity.exchangeCode")(function* (
  params: {
    readonly code: string;
    readonly verifier?: string | undefined;
  },
  options?: AntigravityOAuthOptions,
) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    client_id: resolveClientId(options),
    redirect_uri: resolveRedirectUri(options),
  });
  const secret = resolveClientSecret(options);
  if (secret !== "") {
    form.set("client_secret", secret);
  }
  if (params.verifier !== undefined && params.verifier !== "") {
    form.set("code_verifier", params.verifier);
  }
  const token = yield* sendAntigravityTokenForm(form, options);
  let accountId = token.identity.accountId;
  let email = token.identity.email;
  let projectId = token.identity.projectId;

  if (!accountId || !email) {
    const userInfo = yield* fetchAntigravityUserInfo(token.accessToken, options).pipe(
      Effect.option,
    );
    if (Option.isSome(userInfo)) {
      if (!accountId && userInfo.value.id !== "") {
        accountId = userInfo.value.id;
      }
      if (!email && userInfo.value.email !== "") {
        email = userInfo.value.email;
      }
    }
  }

  if (resolveApiBaseUrl(options) !== "") {
    const discoveredProject = yield* fetchAntigravityProjectId(token.accessToken, options).pipe(
      Effect.option,
    );
    if (Option.isSome(discoveredProject) && discoveredProject.value !== "") {
      projectId = discoveredProject.value;
    }
  }

  return {
    ...token,
    identity: {
      ...token.identity,
      ...(accountId !== undefined && accountId !== "" ? { accountId } : {}),
      ...(email !== undefined && email !== "" ? { email } : {}),
      ...(projectId !== undefined && projectId !== "" ? { projectId } : {}),
    },
  } satisfies OAuthToken;
});
