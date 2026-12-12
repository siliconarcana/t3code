import type { ConnectedEnvironmentView } from "@lathe/iris-contract/connect";
import * as Clock from "effect/Clock";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  extractBearerToken,
  KeycloakAuth,
  type KeycloakAuthError,
  type KeycloakPrincipal,
} from "../auth/keycloak.ts";
import type * as ConnectStore from "../do/ConnectStore.ts";
import type * as HookInboxStore from "../do/HookInboxStore.ts";
import {
  computeDpopAccessTokenHash,
  type DpopReplayStore,
  verifyAndConsumeDpopProof,
} from "./dpop.ts";
import {
  type Ed25519PrivateKeyInput,
  signMintBootstrapRequest,
  verifyEnvironmentLinkProof,
} from "./ed25519.ts";
import { MANAGED_ENDPOINT_KEY_PATTERN, validateEndpointUrl } from "./tunnels.ts";

const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_HOOK_BODY_BYTES = 5 * 1_048_576;

const STRIPPED_HOOK_HEADERS = new Set([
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
  "traceparent",
  "tracestate",
  "b3",
]);

const HOOK_ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH"]);

export interface MobileDeviceSummary {
  readonly deviceId: string;
  readonly label: string;
  readonly platform: "ios" | "android";
  readonly pushToken: string | null;
  readonly apsEnvironment: string | null;
  readonly updatedAt: number;
}

export interface ConnectStoreAdapter extends DpopReplayStore {
  readonly upsertEnvironmentLink: (input: ConnectStore.EnvironmentLinkInput) => Effect.Effect<void>;
  readonly revokeEnvironmentLink: (
    userId: string,
    environmentId: string,
    revokedAt: number,
  ) => Effect.Effect<boolean>;
  readonly listEnvironments: (
    userId: string,
  ) => Effect.Effect<ReadonlyArray<ConnectedEnvironmentView>>;
  readonly upsertMobileDevice: (device: ConnectStore.MobileDeviceInput) => Effect.Effect<void>;
  readonly listMobileDevices?: (
    userId: string,
  ) => Effect.Effect<ReadonlyArray<MobileDeviceSummary>>;
}

export interface HookInboxAdapter {
  readonly hold: (
    endpointKey: string,
    hook: HookInboxStore.HeldHook,
    baseUrl: string,
  ) => Effect.Effect<boolean>;
  readonly wake: (endpointKey: string, baseUrl: string) => Effect.Effect<boolean>;
  readonly clear: (endpointKey: string) => Effect.Effect<void>;
  readonly pendingCount: (endpointKey: string) => Effect.Effect<number>;
}

export interface MintBootstrapAdapterResult {
  readonly bootstrapToken?: string;
  readonly credential?: string;
  readonly expiresAt?: number;
}

export interface ConnectRouterDependencies {
  readonly connect: ConnectStoreAdapter;
  readonly hookInbox: HookInboxAdapter;
  readonly irisIssuer: string;
  readonly mintPrivateKey?: Ed25519PrivateKeyInput;
  readonly requireAccessTokenHash?: boolean;
  readonly allowLoopbackCleartext?: boolean;
  readonly resolveHookTarget?: (endpointKey: string) => Effect.Effect<string | null>;
  readonly mintBootstrap?: (input: {
    readonly userId: string;
    readonly environment: ConnectedEnvironmentView;
    readonly clientProofKeyThumbprint: string;
    readonly deviceId?: string;
  }) => Effect.Effect<MintBootstrapAdapterResult>;
}

const UpsertEnvironmentBody = Schema.Struct({
  environmentId: Schema.String.check(Schema.isNonEmpty()),
  label: Schema.String.check(Schema.isNonEmpty()),
  publicKey: Schema.String.check(Schema.isNonEmpty()),
  endpointHttp: Schema.String.check(Schema.isNonEmpty()),
  endpointWs: Schema.String.check(Schema.isNonEmpty()),
  providerKind: Schema.Literals(["manual", "cloudflare_tunnel", "lathe_relay"]),
  notificationsEnabled: Schema.optionalKey(Schema.Boolean),
  liveActivitiesEnabled: Schema.optionalKey(Schema.Boolean),
  managedTunnelsEnabled: Schema.optionalKey(Schema.Boolean),
  holdWebhooksEnabled: Schema.optionalKey(Schema.Boolean),
  createdByDeviceId: Schema.optionalKey(Schema.String),
  linkProof: Schema.optionalKey(Schema.String),
});

const ConnectEnvironmentBody = Schema.Struct({
  deviceId: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
});

const RegisterMobileDeviceBody = Schema.Struct({
  deviceId: Schema.String.check(Schema.isNonEmpty()),
  label: Schema.String.check(Schema.isNonEmpty()),
  platform: Schema.Literals(["ios", "android"]),
  pushToken: Schema.optionalKey(Schema.String),
  pushToStartToken: Schema.optionalKey(Schema.String),
  apsEnvironment: Schema.optionalKey(Schema.Literals(["sandbox", "production"])),
  preferences: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const WakeHookInboxBody = Schema.Struct({
  baseUrl: Schema.String.check(Schema.isNonEmpty()),
});

const decodeJsonObject = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function jsonResponse(
  body: unknown,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(body, {
    status,
    ...(headers !== undefined ? { headers } : {}),
  });
}

function authErrorResponse(
  error: KeycloakAuthError,
  dpopChallenge = false,
): HttpServerResponse.HttpServerResponse {
  const status = error.reason === "missing_role" ? 403 : 401;
  return jsonResponse(
    {
      error: "unauthorized",
      reason: error.reason,
      detail: error.detail,
    },
    status,
    dpopChallenge && status === 401 ? { "www-authenticate": "DPoP" } : undefined,
  );
}

const authenticateRequest = Effect.fn("iris.connect.router.authenticateRequest")(function* (
  request: Request,
  dpopChallenge = false,
) {
  const auth = yield* KeycloakAuth;
  return yield* auth.verifyAuthorizationHeader(request.headers.get("authorization")).pipe(
    Effect.map(
      (principal): Result.Result<KeycloakPrincipal, HttpServerResponse.HttpServerResponse> =>
        Result.succeed(principal),
    ),
    Effect.catch((error) => Effect.succeed(Result.fail(authErrorResponse(error, dpopChallenge)))),
  );
});

const readTextBody = (request: Request, maxBytes: number) =>
  Effect.tryPromise({
    try: async () => {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        return null;
      }
      return new TextDecoder().decode(bytes);
    },
    catch: () => "read_failed" as const,
  });

const readBinaryBody = (request: Request, maxBytes: number) =>
  Effect.tryPromise({
    try: async () => {
      const bytes = new Uint8Array(await request.arrayBuffer());
      return bytes.byteLength > maxBytes ? null : bytes;
    },
    catch: () => "read_failed" as const,
  });

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function collectHookHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (STRIPPED_HOOK_HEADERS.has(lower) || lower.startsWith("x-b3-")) {
      return;
    }
    out[lower] = value;
  });
  return out;
}

export function isConnectRoutePath(pathname: string): boolean {
  return pathname === "/connect" || pathname.startsWith("/connect/");
}

export const makeConnectRouter = (deps: ConnectRouterDependencies) => {
  const decodeUpsertEnv = decodeJsonObject(UpsertEnvironmentBody);
  const decodeConnectEnv = decodeJsonObject(ConnectEnvironmentBody);
  const decodeRegisterDevice = decodeJsonObject(RegisterMobileDeviceBody);
  const decodeWakeHook = decodeJsonObject(WakeHookInboxBody);

  const handleEnvironmentsCollection = Effect.fn("iris.connect.router.environments")(function* (
    request: Request,
  ) {
    const authResult = yield* authenticateRequest(request);
    if (Result.isFailure(authResult)) return authResult.failure;
    const principal = authResult.success;

    if (request.method === "GET") {
      const environments = yield* deps.connect.listEnvironments(principal.subject);
      return jsonResponse({ environments }, 200);
    }

    if (request.method === "POST") {
      const text = yield* readTextBody(request, MAX_JSON_BODY_BYTES).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (text === null) {
        return jsonResponse({ error: "payload_too_large" }, 413);
      }
      if (text === undefined || text.trim().length === 0) {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      const parsed = yield* decodeUpsertEnv(text).pipe(Effect.option);
      if (Option.isNone(parsed)) {
        return jsonResponse({ error: "invalid_request_body" }, 400);
      }
      const body = parsed.value;

      const httpCheck = validateEndpointUrl(body.endpointHttp, {
        allowedSchemes: ["https:", "http:"],
        ...(deps.allowLoopbackCleartext !== undefined
          ? { allowLoopbackCleartext: deps.allowLoopbackCleartext }
          : {}),
      });
      if (Result.isFailure(httpCheck)) {
        return jsonResponse(
          {
            error: "invalid_endpoint",
            reason: httpCheck.failure.reason,
            detail: httpCheck.failure.detail,
          },
          400,
        );
      }

      const wsCheck = validateEndpointUrl(body.endpointWs, {
        allowedSchemes: ["wss:", "ws:"],
        ...(deps.allowLoopbackCleartext !== undefined
          ? { allowLoopbackCleartext: deps.allowLoopbackCleartext }
          : {}),
      });
      if (Result.isFailure(wsCheck)) {
        return jsonResponse(
          {
            error: "invalid_endpoint",
            reason: wsCheck.failure.reason,
            detail: wsCheck.failure.detail,
          },
          400,
        );
      }

      if (body.linkProof !== undefined) {
        const verifiedProof = yield* verifyEnvironmentLinkProof({
          publicKey: body.publicKey,
          token: body.linkProof,
          irisIssuer: deps.irisIssuer,
          environmentId: body.environmentId,
          expectedEndpointHttp: body.endpointHttp,
          expectedEndpointWs: body.endpointWs,
          replayStore: deps.connect,
        }).pipe(Effect.result);
        if (Result.isFailure(verifiedProof)) {
          return jsonResponse(
            {
              error: "invalid_link_proof",
              reason: verifiedProof.failure.reason,
              detail: verifiedProof.failure.detail,
            },
            401,
          );
        }
      }

      const nowMs = yield* Clock.currentTimeMillis;
      yield* deps.connect.upsertEnvironmentLink({
        userId: principal.subject,
        environmentId: body.environmentId,
        label: body.label,
        publicKey: body.publicKey,
        endpointHttp: body.endpointHttp,
        endpointWs: body.endpointWs,
        providerKind: body.providerKind,
        notificationsEnabled: body.notificationsEnabled ?? false,
        liveActivitiesEnabled: body.liveActivitiesEnabled ?? false,
        managedTunnelsEnabled: body.managedTunnelsEnabled ?? false,
        holdWebhooksEnabled: body.holdWebhooksEnabled ?? false,
        ...(body.createdByDeviceId !== undefined
          ? { createdByDeviceId: body.createdByDeviceId }
          : {}),
        nowMs,
      });

      return jsonResponse({ ok: true, environmentId: body.environmentId }, 201);
    }

    return jsonResponse({ error: "method_not_allowed" }, 405);
  });

  const handleEnvironmentDelete = Effect.fn("iris.connect.router.deleteEnvironment")(function* (
    request: Request,
    environmentId: string,
  ) {
    const authResult = yield* authenticateRequest(request);
    if (Result.isFailure(authResult)) return authResult.failure;
    const principal = authResult.success;
    const nowMs = yield* Clock.currentTimeMillis;
    const revoked = yield* deps.connect.revokeEnvironmentLink(
      principal.subject,
      environmentId,
      nowMs,
    );
    if (!revoked) {
      return jsonResponse({ error: "environment_not_found", environmentId }, 404);
    }
    return jsonResponse({ ok: true, environmentId, revoked: true }, 200);
  });

  const handleEnvironmentConnect = Effect.fn("iris.connect.router.connectEnvironment")(function* (
    request: Request,
    environmentId: string,
  ) {
    const authResult = yield* authenticateRequest(request, true);
    if (Result.isFailure(authResult)) return authResult.failure;
    const principal = authResult.success;

    const bearerToken = extractBearerToken(request.headers.get("authorization"));
    const dpopResult = yield* verifyAndConsumeDpopProof({
      proof: request.headers.get("dpop"),
      method: request.method,
      url: request.url,
      replayStore: deps.connect,
      ...(deps.requireAccessTokenHash === true && bearerToken !== null
        ? { expectedAccessToken: bearerToken }
        : {}),
    }).pipe(Effect.result);

    if (Result.isFailure(dpopResult)) {
      return jsonResponse(
        {
          error: "invalid_dpop_proof",
          code: dpopResult.failure.code,
          detail: dpopResult.failure.detail,
        },
        401,
        { "www-authenticate": "DPoP" },
      );
    }

    const dpop = dpopResult.success;
    if (deps.requireAccessTokenHash !== true && dpop.ath !== undefined && bearerToken !== null) {
      const expectedAth = yield* computeDpopAccessTokenHash(bearerToken).pipe(Effect.result);
      if (Result.isFailure(expectedAth) || expectedAth.success !== dpop.ath) {
        return jsonResponse(
          {
            error: "invalid_dpop_proof",
            code: "access_token_hash_mismatch",
            detail: "DPoP ath claim does not match bearer access token",
          },
          401,
          { "www-authenticate": "DPoP" },
        );
      }
    }

    let deviceId: string | undefined;
    const text = yield* readTextBody(request, MAX_JSON_BODY_BYTES).pipe(
      Effect.orElseSucceed(() => ""),
    );
    if (text === null) {
      return jsonResponse({ error: "payload_too_large" }, 413);
    }
    if (text.trim().length > 0) {
      const parsed = yield* decodeConnectEnv(text).pipe(Effect.option);
      if (Option.isNone(parsed)) {
        return jsonResponse({ error: "invalid_request_body" }, 400);
      }
      deviceId = parsed.value.deviceId;
    }

    const environments = yield* deps.connect.listEnvironments(principal.subject);
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (environment === undefined) {
      return jsonResponse({ error: "environment_not_found", environmentId }, 404);
    }

    let mintPayload: MintBootstrapAdapterResult = {};
    if (deps.mintBootstrap !== undefined) {
      mintPayload = yield* deps.mintBootstrap({
        userId: principal.subject,
        environment,
        clientProofKeyThumbprint: dpop.thumbprint,
        ...(deviceId !== undefined ? { deviceId } : {}),
      });
    } else if (deps.mintPrivateKey !== undefined) {
      const signed = yield* signMintBootstrapRequest({
        privateKey: deps.mintPrivateKey,
        irisIssuer: deps.irisIssuer,
        userId: principal.subject,
        environmentId: environment.environmentId,
        clientProofKeyThumbprint: dpop.thumbprint,
        ...(deviceId !== undefined ? { deviceId } : {}),
      }).pipe(Effect.result);
      if (Result.isFailure(signed)) {
        return jsonResponse(
          {
            error: "mint_bootstrap_failed",
            reason: signed.failure.reason,
          },
          500,
        );
      }
      mintPayload = {
        bootstrapToken: signed.success.token,
        expiresAt: signed.success.claims.exp * 1_000,
      };
    }

    return jsonResponse(
      {
        environmentId: environment.environmentId,
        endpointHttp: environment.endpointHttp,
        endpointWs: environment.endpointWs,
        providerKind: environment.providerKind,
        clientProofKeyThumbprint: dpop.thumbprint,
        ...mintPayload,
      },
      200,
      {
        "cache-control": "no-store",
        pragma: "no-cache",
      },
    );
  });

  const handleDevices = Effect.fn("iris.connect.router.devices")(function* (request: Request) {
    const authResult = yield* authenticateRequest(request);
    if (Result.isFailure(authResult)) return authResult.failure;
    const principal = authResult.success;

    if (request.method === "GET") {
      const devices =
        deps.connect.listMobileDevices !== undefined
          ? yield* deps.connect.listMobileDevices(principal.subject)
          : [];
      return jsonResponse({ devices }, 200);
    }

    if (request.method === "POST" || request.method === "PUT") {
      const text = yield* readTextBody(request, MAX_JSON_BODY_BYTES).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (text === null) {
        return jsonResponse({ error: "payload_too_large" }, 413);
      }
      if (text === undefined || text.trim().length === 0) {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      const parsed = yield* decodeRegisterDevice(text).pipe(Effect.option);
      if (Option.isNone(parsed)) {
        return jsonResponse({ error: "invalid_request_body" }, 400);
      }
      const body = parsed.value;
      const nowMs = yield* Clock.currentTimeMillis;

      yield* deps.connect.upsertMobileDevice({
        userId: principal.subject,
        deviceId: body.deviceId,
        label: body.label,
        platform: body.platform,
        ...(body.pushToken !== undefined ? { pushToken: body.pushToken } : {}),
        ...(body.pushToStartToken !== undefined ? { pushToStartToken: body.pushToStartToken } : {}),
        ...(body.apsEnvironment !== undefined ? { apsEnvironment: body.apsEnvironment } : {}),
        preferencesJson: encodeUnknownJson(body.preferences ?? {}),
        updatedAt: nowMs,
      });

      return jsonResponse({ ok: true, deviceId: body.deviceId }, 200);
    }

    return jsonResponse({ error: "method_not_allowed" }, 405);
  });

  const handleHooks = Effect.fn("iris.connect.router.hooks")(function* (
    request: Request,
    url: URL,
    endpointKey: string,
    tailSegments: ReadonlyArray<string>,
  ) {
    if (!MANAGED_ENDPOINT_KEY_PATTERN.test(endpointKey)) {
      return jsonResponse({ error: "invalid_endpoint_key" }, 400);
    }

    if (tailSegments.length === 0 && request.method === "DELETE") {
      const authResult = yield* authenticateRequest(request);
      if (Result.isFailure(authResult)) return authResult.failure;
      yield* deps.hookInbox.clear(endpointKey);
      return jsonResponse({ ok: true, endpointKey, cleared: true }, 200);
    }

    if (tailSegments.length === 1 && tailSegments[0] === "status" && request.method === "GET") {
      const authResult = yield* authenticateRequest(request);
      if (Result.isFailure(authResult)) return authResult.failure;
      const pendingCount = yield* deps.hookInbox.pendingCount(endpointKey);
      return jsonResponse({ endpointKey, pendingCount }, 200);
    }

    if (tailSegments.length === 1 && tailSegments[0] === "wake" && request.method === "POST") {
      const authResult = yield* authenticateRequest(request);
      if (Result.isFailure(authResult)) return authResult.failure;
      const text = yield* readTextBody(request, MAX_JSON_BODY_BYTES).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (text === null) return jsonResponse({ error: "payload_too_large" }, 413);
      if (text === undefined || text.trim().length === 0) {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      const parsed = yield* decodeWakeHook(text).pipe(Effect.option);
      if (Option.isNone(parsed)) {
        return jsonResponse({ error: "invalid_request_body" }, 400);
      }
      const urlCheck = validateEndpointUrl(parsed.value.baseUrl, {
        allowedSchemes: ["https:", "http:"],
        ...(deps.allowLoopbackCleartext !== undefined
          ? { allowLoopbackCleartext: deps.allowLoopbackCleartext }
          : {}),
      });
      if (Result.isFailure(urlCheck)) {
        return jsonResponse(
          {
            error: "invalid_endpoint",
            reason: urlCheck.failure.reason,
            detail: urlCheck.failure.detail,
          },
          400,
        );
      }
      const woke = yield* deps.hookInbox.wake(endpointKey, parsed.value.baseUrl);
      return jsonResponse({ endpointKey, woke }, 200);
    }

    if (tailSegments.length === 2) {
      if (!HOOK_ALLOWED_METHODS.has(request.method.toUpperCase())) {
        return jsonResponse({ error: "method_not_allowed" }, 405);
      }
      const rawHookId = tailSegments[0]!;
      const rawToken = tailSegments[1]!;
      const baseUrl =
        deps.resolveHookTarget !== undefined ? yield* deps.resolveHookTarget(endpointKey) : null;
      if (baseUrl === null) {
        return jsonResponse({ error: "hook_endpoint_not_found" }, 404);
      }
      const body = yield* readBinaryBody(request, MAX_HOOK_BODY_BYTES).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (body === null) {
        return jsonResponse({ error: "payload_too_large" }, 413);
      }
      if (body === undefined) {
        return jsonResponse({ error: "invalid_body" }, 400);
      }

      const random = yield* SecureRandom.SecureRandom;
      const deliveryId = yield* random.uuidV4().pipe(Effect.orDie);
      const nowMs = yield* Clock.currentTimeMillis;
      const heldHook: HookInboxStore.HeldHook = {
        id: deliveryId,
        receivedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        method: request.method.toUpperCase(),
        rawHookId,
        rawToken,
        hookKey: safeDecodeSegment(rawHookId),
        query: url.search.startsWith("?") ? url.search.slice(1) : url.search,
        headers: collectHookHeaders(request.headers),
        body,
      };

      const stored = yield* deps.hookInbox.hold(endpointKey, heldHook, baseUrl);
      if (!stored) {
        return jsonResponse({ error: "hook_inbox_full", deliveryId }, 429);
      }
      return jsonResponse({ accepted: true, held: true, deliveryId }, 202);
    }

    return jsonResponse({ error: "not_found" }, 404);
  });

  const handle = Effect.fn("iris.connect.router.handle")(function* (
    request: Request,
  ): Effect.fn.Return<
    HttpServerResponse.HttpServerResponse,
    never,
    KeycloakAuth | Signature.Signature | Digest.Digest | SecureRandom.SecureRandom
  > {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
    if (segments[0] !== "connect") {
      return jsonResponse({ error: "not_found" }, 404);
    }

    if (segments.length === 2 && segments[1] === "environments") {
      return yield* handleEnvironmentsCollection(request);
    }

    if (segments.length === 3 && segments[1] === "environments") {
      const environmentId = safeDecodeSegment(segments[2]!);
      if (request.method === "DELETE") {
        return yield* handleEnvironmentDelete(request, environmentId);
      }
      return jsonResponse({ error: "method_not_allowed" }, 405);
    }

    if (segments.length === 4 && segments[1] === "environments" && segments[3] === "connect") {
      const environmentId = safeDecodeSegment(segments[2]!);
      if (request.method !== "POST") {
        return jsonResponse({ error: "method_not_allowed" }, 405);
      }
      return yield* handleEnvironmentConnect(request, environmentId);
    }

    if (segments.length === 2 && segments[1] === "devices") {
      return yield* handleDevices(request);
    }

    if (segments.length >= 3 && segments[1] === "hooks") {
      const endpointKey = segments[2]!;
      return yield* handleHooks(request, url, endpointKey, segments.slice(3));
    }

    return jsonResponse({ error: "not_found" }, 404);
  });

  return { handle };
};
