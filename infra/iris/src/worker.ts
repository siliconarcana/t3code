import * as Cloudflare from "@alchemy.run/cloudflare";
import { ReloginMethod } from "@lathe/iris-contract/relogin";
import {
  AddAccountPayload,
  RemoveAccountPayload,
  UpdateAccountPayload,
} from "@lathe/iris-contract/rpc";
import { IrisSettingsPatch } from "@lathe/iris-contract/settings";
import type { SpendRollupQuery } from "@lathe/iris-contract/spend";
import { EgressMode, ProviderId, Route, RouteKind } from "@lathe/iris-contract/status";
import { IRIS_EGRESS_ALLOWED_HOSTS } from "@lathe/iris-core/egress/hmac";
import * as Alchemy from "alchemy";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Jwks from "effect/jose/Jwks";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  extractRequestToken,
  KeycloakAuth,
  keycloakJwksUrl,
  makeKeycloakAuthLayer,
} from "./auth/keycloak.ts";
import { projectSnapshotToV1Status } from "./compat/v1.ts";
import {
  consumeApnsQueueStream,
  consumeFcmQueueStream,
  isConnectRoutePath,
  makeConnectRouter,
} from "./connect/index.ts";
import {
  IRIS_PRIMARY_DO_LOCATION_HINT,
  IRIS_WORKER_OBSERVABILITY,
  IrisDeploymentConfig,
} from "./deploymentConfig.ts";
import * as ConnectDO from "./do/ConnectDO.ts";
import * as GatewayDO from "./do/GatewayDO.ts";
import type { AccountAdminResult } from "./do/GatewayDO.ts";
import * as HookInboxDO from "./do/HookInboxDO.ts";
import * as LogDO from "./do/LogDO.ts";
import { makeEgressTransportLayer } from "./egress/EgressTransportLive.ts";
import { renderIrisPrometheusMetrics } from "./o11y/metrics.ts";
import { exportOtlpSpan } from "./o11y/otlp.ts";
import {
  handleAnthropicMessages,
  handleAntigravityRequest,
  handleCodexRequest,
  handleJevDecide,
  handleOpenRouterRequest,
  LeaseUnavailableError,
  type GatewayLeaseCoordinator,
  type LogRecorder,
} from "./proxy/index.ts";
import {
  IrisApnsDeliveryDeadLetterQueue,
  IrisApnsDeliveryQueue,
  IrisFcmDeliveryDeadLetterQueue,
  IrisFcmDeliveryQueue,
} from "./queues.ts";
import { IrisBackupsBucket } from "./storage.ts";

const layerWebCrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const PinAccountPayload = Schema.Struct({ accountName: Schema.NullOr(Schema.String) });
const SetDisabledPayload = Schema.Struct({
  accountName: Schema.String,
  disabled: Schema.Boolean,
});
const UpsertRoutePayload = Schema.Struct({ route: Route });
const DeleteRoutePayload = Schema.Struct({ kind: RouteKind, fromModel: Schema.String });
const SetEgressPayload = Schema.Struct({ provider: ProviderId, mode: EgressMode });
const ImportLegacyPayload = Schema.Struct({
  configJson: Schema.String,
  stateJson: Schema.optional(Schema.String),
});
const StartReloginPayload = Schema.Struct({
  accountName: Schema.String,
  method: Schema.optional(ReloginMethod),
});
const SubmitReloginCodePayload = Schema.Struct({
  sessionId: Schema.String,
  codeOrUrl: Schema.String,
});
const SessionIdPayload = Schema.Struct({
  sessionId: Schema.String,
});
const RestoreBackupPayload = Schema.Struct({
  key: Schema.optional(Schema.String),
});
const RedeemResetCreditPayload = Schema.Struct({
  requestId: Schema.String,
  accountName: Schema.String,
  creditKind: Schema.Literals(["weekly", "fable"]),
});
const ListRecentRequestsPayload = Schema.Struct({
  limit: Schema.optional(Schema.Int),
  provider: Schema.optional(ProviderId),
  account: Schema.optional(Schema.String),
  statusMin: Schema.optional(Schema.Int),
});
const SpendQueryPayload = Schema.Struct({
  fromMs: Schema.Int,
  toMs: Schema.Int,
  groupBy: Schema.Literals(["provider", "model", "account", "account_type", "identity", "kind"]),
  bucket: Schema.optional(Schema.Literals(["hour", "day", "total"])),
  provider: Schema.optional(ProviderId),
  model: Schema.optional(Schema.String),
  account: Schema.optional(Schema.String),
  accountType: Schema.optional(Schema.Literals(["oauth", "api_key"])),
  identity: Schema.optional(Schema.String),
});
const ImportHistoricalRollupsPayload = Schema.Struct({
  batchId: Schema.String,
  rows: Schema.Array(
    Schema.Struct({
      hourMs: Schema.Int,
      kind: Schema.String,
      provider: ProviderId,
      model: Schema.String,
      account: Schema.String,
      accountType: Schema.Literals(["oauth", "api_key"]),
      identity: Schema.String,
      reqCount: Schema.Int,
      errCount: Schema.Int,
      inputTokens: Schema.Int,
      outputTokens: Schema.Int,
      cacheReadTokens: Schema.Int,
      cacheCreationTokens: Schema.Int,
      costUsd: Schema.Number,
      costUnknownCount: Schema.Int,
      questions: Schema.Int,
    }),
  ),
});
const ImportHistoricalRequestsPayload = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      timestampMs: Schema.Int,
      kind: Schema.String,
      provider: ProviderId,
      model: Schema.String,
      account: Schema.String,
      accountType: Schema.Literals(["oauth", "api_key"]),
      identity: Schema.String,
      status: Schema.Int,
      latencyMs: Schema.Int,
      inputTokens: Schema.Int,
      outputTokens: Schema.Int,
      cacheReadTokens: Schema.Int,
      cacheCreationTokens: Schema.Int,
      costUsd: Schema.optional(Schema.Number),
      questions: Schema.optional(Schema.Int),
      error: Schema.optional(Schema.String),
    }),
  ),
});

const ACCOUNT_ADMIN_STATUS: Readonly<Record<string, number>> = {
  account_not_found: 404,
  name_taken: 409,
  busy: 409,
};

function accountAdminResponse<A>(result: AccountAdminResult<A>) {
  return result.ok
    ? HttpServerResponse.jsonUnsafe(result.value)
    : HttpServerResponse.jsonUnsafe(
        { code: result.code, detail: result.detail },
        { status: ACCOUNT_ADMIN_STATUS[result.code] ?? 400 },
      );
}

const decodePinPayload = Schema.decodeUnknownOption(PinAccountPayload);
const decodeSetDisabledPayload = Schema.decodeUnknownOption(SetDisabledPayload);
const decodeAddAccountPayload = Schema.decodeUnknownOption(AddAccountPayload);
const decodeRemoveAccountPayload = Schema.decodeUnknownOption(RemoveAccountPayload);
const decodeUpdateAccountPayload = Schema.decodeUnknownOption(UpdateAccountPayload);
const decodeUpsertRoutePayload = Schema.decodeUnknownOption(UpsertRoutePayload);
const decodeDeleteRoutePayload = Schema.decodeUnknownOption(DeleteRoutePayload);
const decodeSetEgressPayload = Schema.decodeUnknownOption(SetEgressPayload);
const decodeImportLegacyPayload = Schema.decodeUnknownOption(ImportLegacyPayload);
const decodeStartReloginPayload = Schema.decodeUnknownOption(StartReloginPayload);
const decodeSubmitReloginCodePayload = Schema.decodeUnknownOption(SubmitReloginCodePayload);
const decodeSessionIdPayload = Schema.decodeUnknownOption(SessionIdPayload);
const decodeRestoreBackupPayload = Schema.decodeUnknownOption(RestoreBackupPayload);
const decodeRedeemResetCreditPayload = Schema.decodeUnknownOption(RedeemResetCreditPayload);
const decodeUpdateSettingsPayload = Schema.decodeUnknownOption(IrisSettingsPatch);
const decodeListRecentRequestsPayload = Schema.decodeUnknownOption(ListRecentRequestsPayload);
const decodeSpendQueryPayload = Schema.decodeUnknownOption(SpendQueryPayload);
const decodeImportHistoricalRollupsPayload = Schema.decodeUnknownOption(
  ImportHistoricalRollupsPayload,
);
const decodeImportHistoricalRequestsPayload = Schema.decodeUnknownOption(
  ImportHistoricalRequestsPayload,
);
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

const PushJobSigningSecret = Alchemy.makeRandom("IrisPushJobSigningSecret", { bytes: 32 });

export class IrisWorker extends Cloudflare.Worker<IrisWorker, {}>()("IrisWorker") {}

export const layer = IrisWorker.make(
  IrisDeploymentConfig.pipe(
    Effect.map(({ publicDomain }) => ({
      main: import.meta.filename,
      compatibility: {
        date: "2026-05-22",
        flags: ["nodejs_compat"],
      },
      assets: {
        directory: "../../apps/iris-web/dist",
        notFoundHandling: "single-page-application" as const,
        runWorkerFirst: [
          "/healthz",
          "/metrics",
          "/v1/*",
          "/v2/*",
          "/alpha/*",
          "/codex/*",
          "/openrouter/*",
          "/antigravity/*",
          "/connect/*",
          "/api/*",
        ],
      },
      domain: publicDomain,
      observability: IRIS_WORKER_OBSERVABILITY,
    })),
    Effect.orDie,
  ),
  Effect.gen(function* () {
    const config = yield* IrisDeploymentConfig.pipe(Effect.orDie);
    const gatewayNamespace = yield* GatewayDO.GatewayDO;
    const logNamespace = yield* LogDO.LogDO;
    const connectNamespace = yield* ConnectDO.ConnectDO;
    const hookInboxNamespace = yield* HookInboxDO.HookInboxDO;

    const backupsBucket = yield* Cloudflare.R2.ReadWriteBucket(yield* IrisBackupsBucket);
    const apnsDeliveryQueue = yield* IrisApnsDeliveryQueue;
    const apnsDeliveryDeadLetterQueue = yield* IrisApnsDeliveryDeadLetterQueue;
    const fcmDeliveryQueue = yield* IrisFcmDeliveryQueue;
    const fcmDeliveryDeadLetterQueue = yield* IrisFcmDeliveryDeadLetterQueue;

    const apnsSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);
    const pushJobSigningSecretRef = yield* yield* PushJobSigningSecret;
    const alchemyRuntimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;

    const flyShimOrigin = yield* Config.String("IRIS_EGRESS_SHIM_URL").pipe(
      Config.withDefault("https://iris-egress-ainslies.fly.dev"),
      Effect.orDie,
    );
    const egressSecretOption = yield* Config.option(Config.Redacted("EGRESS_SHARED_SECRET")).pipe(
      Effect.orDie,
    );
    const egressSharedSecret = Option.getOrElse(egressSecretOption, () =>
      Redacted.make("iris-dev-egress-secret"),
    );
    const jevEnabled = yield* Config.Boolean("IRIS_JEV_ENABLED").pipe(
      Config.withDefault(true),
      Effect.orDie,
    );
    const jevModel = yield* Config.String("IRIS_JEV_MODEL").pipe(
      Config.withDefault("typesafe/jev-1.13"),
      Effect.orDie,
    );
    const metricsTokenOption = yield* Config.option(Config.Redacted("IRIS_METRICS_TOKEN")).pipe(
      Effect.orDie,
    );
    const otlpEndpointOption = yield* Config.option(
      Config.String("OTEL_EXPORTER_OTLP_ENDPOINT"),
    ).pipe(Effect.orDie);
    const otlpAuthHeaderOption = yield* Config.option(
      Config.Redacted("OTEL_EXPORTER_OTLP_AUTH_HEADER"),
    ).pipe(Effect.orDie);

    void apnsSender;
    void fcmSender;
    void backupsBucket;

    const getGatewayStub = () =>
      gatewayNamespace.getByName("singleton", {
        locationHint: IRIS_PRIMARY_DO_LOCATION_HINT,
      });
    const getLogStub = () =>
      logNamespace.getByName("singleton", {
        locationHint: IRIS_PRIMARY_DO_LOCATION_HINT,
      });
    const getConnectStub = () =>
      connectNamespace.getByName("singleton", {
        locationHint: IRIS_PRIMARY_DO_LOCATION_HINT,
      });

    const provideAlchemy = <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
      effect.pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext));

    const layerAuth = makeKeycloakAuthLayer({
      issuer: config.keycloakIssuer,
      ...(config.keycloakAudience !== undefined ? { audience: config.keycloakAudience } : {}),
      ...(config.keycloakRequiredRole !== undefined
        ? { allowedRoles: [config.keycloakRequiredRole, "iris-admin"] }
        : {}),
    }).pipe(
      Layer.provide(
        Jwks.layerRemote({
          url: keycloakJwksUrl(config.keycloakIssuer),
        }).pipe(
          Layer.provide(
            FetchHttpClient.layer.pipe(
              Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
            ),
          ),
          Layer.orDie,
        ),
      ),
      Layer.provide(layerWebCrypto),
    );

    const layerEgress = makeEgressTransportLayer({
      flyShimOrigin,
      sharedSecret: egressSharedSecret,
      resolveMode: (provider) =>
        provideAlchemy(getGatewayStub().getEgressPolicy()).pipe(
          Effect.map((policy) => policy.providers[provider] ?? "fly-relay"),
          Effect.catchCause(() => Effect.succeed("fly-relay" as const)),
        ),
    }).pipe(Layer.provide(layerWebCrypto));

    const layerRuntime = Layer.mergeAll(layerWebCrypto, layerAuth, layerEgress);

    const coordinator: GatewayLeaseCoordinator = {
      acquire: (input) =>
        provideAlchemy(getGatewayStub().acquireLease(input)).pipe(
          Effect.flatMap((result) =>
            result.ok
              ? Effect.succeed(result.lease)
              : Effect.fail(
                  new LeaseUnavailableError({
                    status: result.status,
                    errorType: result.errorType,
                    detail: result.detail,
                    ...(result.retryAfterSec !== undefined
                      ? { retryAfterSec: result.retryAfterSec }
                      : {}),
                  }),
                ),
          ),
        ),
      failAndReacquire: (failure, nextInput) =>
        provideAlchemy(getGatewayStub().failAndReacquireLease(failure, nextInput)).pipe(
          Effect.flatMap((result) =>
            result.ok
              ? Effect.succeed(result.lease)
              : Effect.fail(
                  new LeaseUnavailableError({
                    status: result.status,
                    errorType: result.errorType,
                    detail: result.detail,
                    ...(result.retryAfterSec !== undefined
                      ? { retryAfterSec: result.retryAfterSec }
                      : {}),
                  }),
                ),
          ),
        ),
      complete: (input) => provideAlchemy(getGatewayStub().completeLease(input)),
    };

    const logRecorder: LogRecorder = {
      appendRequest: (entry) => provideAlchemy(getLogStub().appendRequest(entry)),
    };

    const connectRouter = makeConnectRouter({
      irisIssuer: config.publicOrigin,
      connect: {
        upsertEnvironmentLink: (input) =>
          provideAlchemy(getConnectStub().upsertEnvironmentLink(input)),
        revokeEnvironmentLink: (userId, environmentId, revokedAt) =>
          provideAlchemy(getConnectStub().revokeEnvironmentLink(userId, environmentId, revokedAt)),
        listEnvironments: (userId) => provideAlchemy(getConnectStub().listEnvironments(userId)),
        recordDpopProof: (params) => provideAlchemy(getConnectStub().recordDpopProof(params)),
        upsertMobileDevice: (device) => provideAlchemy(getConnectStub().upsertMobileDevice(device)),
      },
      hookInbox: {
        hold: (endpointKey, hook, baseUrl) =>
          provideAlchemy(hookInboxNamespace.getByName(endpointKey).hold(hook, baseUrl)),
        wake: (endpointKey, baseUrl) =>
          provideAlchemy(hookInboxNamespace.getByName(endpointKey).wake(baseUrl)),
        clear: (endpointKey) => provideAlchemy(hookInboxNamespace.getByName(endpointKey).clear()),
        pendingCount: (endpointKey) =>
          provideAlchemy(hookInboxNamespace.getByName(endpointKey).pendingCount()),
      },
    });

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      apnsDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "5 seconds",
        retryDelay: "30 seconds",
        deadLetterQueue: apnsDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        Effect.gen(function* () {
          const signingSecret = yield* pushJobSigningSecretRef;
          return yield* consumeApnsQueueStream(
            stream,
            (job) =>
              Effect.logInfo("Iris APNs delivery queued job", {
                jobId: job.jobId,
                kind: job.kind,
                deviceId: job.target.deviceId,
              }),
            { secret: signingSecret },
          );
        }).pipe(Effect.provide(layerWebCrypto)),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      fcmDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        Effect.gen(function* () {
          const signingSecret = yield* pushJobSigningSecretRef;
          return yield* consumeFcmQueueStream(
            stream,
            (job) =>
              Effect.logInfo("Iris FCM delivery queued job", {
                jobId: job.jobId,
                kind: job.kind,
                deviceId: job.target.deviceId,
              }),
            { secret: signingSecret },
          );
        }).pipe(Effect.provide(layerWebCrypto)),
    );

    const fetch = Effect.gen(function* () {
      const request = yield* Cloudflare.Workers.Request;
      const executionContext = yield* Cloudflare.Workers.WorkerExecutionContext;
      const url = new URL(request.url);

      if (url.pathname === "/healthz") {
        const [snapshot, requestCount, environments] = yield* provideAlchemy(
          Effect.all([
            getGatewayStub().getSnapshot(),
            getLogStub().countRequests(),
            getConnectStub().listEnvironments("healthcheck"),
          ]),
        );

        return HttpServerResponse.jsonUnsafe({
          ok: true,
          stage: config.stage,
          domain: config.publicDomain,
          auth: {
            mode: "keycloak-oidc",
            issuer: config.keycloakIssuer,
            clientId: config.keycloakClientId,
            ...(config.keycloakAudience !== undefined ? { audience: config.keycloakAudience } : {}),
            ...(config.keycloakRequiredRole !== undefined
              ? { requiredRole: config.keycloakRequiredRole }
              : {}),
          },
          gatewayVersion: snapshot.version,
          loggedRequests: requestCount,
          connectedEnvironments: environments.length,
          egressAllowedHosts: IRIS_EGRESS_ALLOWED_HOSTS.size,
        });
      }

      if (url.pathname === "/metrics" && request.method === "GET") {
        const rawMetricsToken = extractRequestToken(request, { allowQueryToken: false });
        const staticAuthorized =
          rawMetricsToken !== null &&
          Option.isSome(metricsTokenOption) &&
          constantTimeStringEqual(rawMetricsToken, Redacted.value(metricsTokenOption.value));

        if (!staticAuthorized) {
          if (rawMetricsToken === null) {
            return HttpServerResponse.text("unauthorized\n", { status: 401 });
          }
          const auth = yield* KeycloakAuth;
          const verified = yield* auth.verifyBearerToken(rawMetricsToken).pipe(Effect.result);
          if (Result.isFailure(verified)) {
            return HttpServerResponse.text("unauthorized\n", { status: 401 });
          }
        }

        const nowMs = yield* Clock.currentTimeMillis;
        const fromMs = nowMs - 24 * 60 * 60 * 1000;
        const [snapshot, backups, totalLoggedRequests, providerRollup24h, accountRollup24h] =
          yield* provideAlchemy(
            Effect.all([
              getGatewayStub().getSnapshot(),
              getGatewayStub().listBackupSnapshots(),
              getLogStub().countRequests(),
              getLogStub().querySpendRollups({
                fromMs,
                toMs: nowMs,
                groupBy: "provider",
                bucket: "total",
              }),
              getLogStub().querySpendRollups({
                fromMs,
                toMs: nowMs,
                groupBy: "account",
                bucket: "total",
              }),
            ]),
          );

        const metricsBody = renderIrisPrometheusMetrics({
          stage: config.stage,
          domain: config.publicDomain,
          snapshot,
          providerRollup24h,
          accountRollup24h,
          backups,
          totalLoggedRequests,
          nowMs,
        });

        return HttpServerResponse.text(metricsBody, {
          headers: {
            "content-type": "text/plain; version=0.0.4; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }

      if (isConnectRoutePath(url.pathname)) {
        return yield* connectRouter.handle(request);
      }

      const auth = yield* KeycloakAuth;
      const rawToken = extractRequestToken(request, {
        allowQueryToken: url.pathname === "/v2/ws",
      });
      if (rawToken === null) {
        return HttpServerResponse.jsonUnsafe(
          {
            code: "unauthorized",
            reason: "missing_token",
            detail: "Missing Authorization: Bearer or x-api-key token",
          },
          { status: 401 },
        );
      }
      const principalResult = yield* auth.verifyBearerToken(rawToken).pipe(Effect.result);

      if (Result.isFailure(principalResult)) {
        return HttpServerResponse.jsonUnsafe(
          {
            code: "unauthorized",
            reason: principalResult.failure.reason,
            detail: principalResult.failure.detail,
          },
          { status: 401 },
        );
      }

      const principal = principalResult.success;

      if (url.pathname === "/v2/ws") {
        const httpReq = HttpServerRequest.fromWeb(request);
        return yield* provideAlchemy(getGatewayStub().fetch(httpReq));
      }

      if (url.pathname === "/api/status" && request.method === "GET") {
        const snapshot = yield* provideAlchemy(getGatewayStub().getSnapshot());
        return HttpServerResponse.jsonUnsafe(projectSnapshotToV1Status(snapshot), {
          headers: { "x-iris-gateway-version": "2" },
        });
      }

      if (url.pathname === "/api/status/stream" && request.method === "GET") {
        const snapshot = yield* provideAlchemy(getGatewayStub().getSnapshot());
        const v1 = projectSnapshotToV1Status(snapshot);
        const encoded = `event: status\ndata: ${encodeJsonUnknown(v1)}\n\n: keepalive\n\n`;
        return HttpServerResponse.text(encoded, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            "x-iris-gateway-version": "2",
          },
        });
      }

      if (url.pathname.startsWith("/v2/rpc/") && request.method === "POST") {
        return yield* Effect.gen(function* () {
          const procedure = decodeURIComponent(url.pathname.slice("/v2/rpc/".length));
          const rawBody = yield* Effect.tryPromise({
            try: (): Promise<string> => request.text(),
            catch: () => "",
          }).pipe(Effect.orElseSucceed(() => ""));
          const parsedBody =
            rawBody.trim().length > 0 ? Option.getOrUndefined(decodeJsonUnknown(rawBody)) : {};

          switch (procedure) {
            case "gateway.getSnapshot":
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getGatewayStub().getSnapshot()),
              );
            case "gateway.pinAccount": {
              const payload = decodePinPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid pinAccount payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getGatewayStub().pinAccount(payload.value.accountName)),
              );
            }
            case "gateway.setAccountDisabled": {
              const payload = decodeSetDisabledPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid setAccountDisabled payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(
                  getGatewayStub().setAccountDisabled(
                    payload.value.accountName,
                    payload.value.disabled,
                  ),
                ),
              );
            }
            case "gateway.addAccount": {
              const payload = decodeAddAccountPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid addAccount payload" },
                  { status: 400 },
                );
              }
              return accountAdminResponse(
                yield* provideAlchemy(getGatewayStub().addAccount(payload.value)),
              );
            }
            case "gateway.updateAccount": {
              const payload = decodeUpdateAccountPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid updateAccount payload" },
                  { status: 400 },
                );
              }
              return accountAdminResponse(
                yield* provideAlchemy(getGatewayStub().updateAccount(payload.value)),
              );
            }
            case "gateway.removeAccount": {
              const payload = decodeRemoveAccountPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid removeAccount payload" },
                  { status: 400 },
                );
              }
              return accountAdminResponse(
                yield* provideAlchemy(getGatewayStub().removeAccount(payload.value)),
              );
            }
            case "gateway.upsertRoute": {
              const payload = decodeUpsertRoutePayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid upsertRoute payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getGatewayStub().upsertRoute(payload.value.route)),
              );
            }
            case "gateway.deleteRoute": {
              const payload = decodeDeleteRoutePayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid deleteRoute payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(
                  getGatewayStub().deleteRoute(payload.value.kind, payload.value.fromModel),
                ),
              );
            }
            case "gateway.setEgressPolicy": {
              const payload = decodeSetEgressPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid setEgressPolicy payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(
                  getGatewayStub().setEgressMode(payload.value.provider, payload.value.mode),
                ),
              );
            }
            case "gateway.startRelogin": {
              const payload = decodeStartReloginPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid startRelogin payload" },
                  { status: 400 },
                );
              }
              const res = yield* provideAlchemy(
                getGatewayStub().startRelogin({
                  accountName: payload.value.accountName,
                  ...(payload.value.method !== undefined ? { method: payload.value.method } : {}),
                }),
              );
              return HttpServerResponse.jsonUnsafe(res, { status: res.ok ? 200 : 400 });
            }
            case "gateway.submitReloginCode": {
              const payload = decodeSubmitReloginCodePayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid submitReloginCode payload" },
                  { status: 400 },
                );
              }
              const res = yield* provideAlchemy(getGatewayStub().submitReloginCode(payload.value));
              return HttpServerResponse.jsonUnsafe(res, { status: res.ok ? 200 : 400 });
            }
            case "gateway.pollReloginDevice": {
              const payload = decodeSessionIdPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid pollReloginDevice payload" },
                  { status: 400 },
                );
              }
              const res = yield* provideAlchemy(getGatewayStub().pollReloginDevice(payload.value));
              return HttpServerResponse.jsonUnsafe(res, { status: res.ok ? 200 : 400 });
            }
            case "gateway.cancelRelogin": {
              const payload = decodeSessionIdPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid cancelRelogin payload" },
                  { status: 400 },
                );
              }
              const res = yield* provideAlchemy(getGatewayStub().cancelRelogin(payload.value));
              return HttpServerResponse.jsonUnsafe(res, { status: res.ok ? 200 : 400 });
            }
            case "gateway.getSettings":
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getGatewayStub().getSettings()),
              );
            case "gateway.updateSettings": {
              const payload = decodeUpdateSettingsPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid updateSettings payload" },
                  { status: 400 },
                );
              }
              const res = yield* provideAlchemy(getGatewayStub().updateSettings(payload.value));
              if (!res.ok) {
                return HttpServerResponse.jsonUnsafe(
                  { code: res.code, detail: res.detail },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(res.settings);
            }
            case "gateway.probeNow":
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getGatewayStub().probeNow()),
              );
            case "gateway.redeemResetCredit": {
              const payload = decodeRedeemResetCreditPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid redeemResetCredit payload" },
                  { status: 400 },
                );
              }
              const res = yield* provideAlchemy(getGatewayStub().redeemResetCredit(payload.value));
              if (!res.ok) {
                return HttpServerResponse.jsonUnsafe(
                  { code: res.code, detail: res.detail },
                  { status: res.code === "not_found" ? 404 : 409 },
                );
              }
              return HttpServerResponse.jsonUnsafe({
                accepted: res.accepted,
                requestId: res.requestId,
              });
            }
            case "logs.listRecentRequests": {
              const payload = decodeListRecentRequestsPayload(parsedBody);
              const raw = Option.isSome(payload) ? payload.value : {};
              const query = {
                ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
                ...(raw.provider !== undefined ? { provider: raw.provider } : {}),
                ...(raw.account !== undefined ? { account: raw.account } : {}),
                ...(raw.statusMin !== undefined ? { statusMin: raw.statusMin } : {}),
              };
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getLogStub().listRecentRequests(query)),
              );
            }
            case "logs.querySpendRollups": {
              const payload = decodeSpendQueryPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid querySpendRollups payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(
                  getLogStub().querySpendRollups(payload.value as SpendRollupQuery),
                ),
              );
            }
            case "connect.listEnvironments":
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getConnectStub().listEnvironments(principal.subject)),
              );
            case "ops.createBackupSnapshot":
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getGatewayStub().createBackupSnapshot("manual")),
              );
            case "ops.listBackupSnapshots":
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getGatewayStub().listBackupSnapshots()),
              );
            case "ops.restoreBackupSnapshot": {
              const payload = decodeRestoreBackupPayload(parsedBody);
              const key = Option.isSome(payload) ? payload.value.key : undefined;
              const res = yield* provideAlchemy(getGatewayStub().restoreBackupSnapshot(key));
              if (!res.ok) {
                return HttpServerResponse.jsonUnsafe(
                  { code: res.code, detail: res.detail },
                  { status: res.code === "not_found" ? 404 : 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(res.restored);
            }
            case "ops.previewLegacyImport": {
              const payload = decodeImportLegacyPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid previewLegacyImport payload" },
                  { status: 400 },
                );
              }
              const res = yield* provideAlchemy(
                getGatewayStub().previewLegacyImport({
                  configJson: payload.value.configJson,
                  ...(payload.value.stateJson !== undefined
                    ? { stateJson: payload.value.stateJson }
                    : {}),
                }),
              );
              if (!res.ok) {
                return HttpServerResponse.jsonUnsafe(
                  { code: res.code, detail: res.detail },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(res.preview);
            }
            case "ops.importLegacyState": {
              const payload = decodeImportLegacyPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid importLegacyState payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(
                  getGatewayStub().importLegacyState({
                    configJson: payload.value.configJson,
                    ...(payload.value.stateJson !== undefined
                      ? { stateJson: payload.value.stateJson }
                      : {}),
                  }),
                ),
              );
            }
            case "ops.importHistoricalRollups": {
              const payload = decodeImportHistoricalRollupsPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid importHistoricalRollups payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getLogStub().importSpendRollupsBatch(payload.value)),
              );
            }
            case "ops.importHistoricalRequests": {
              const payload = decodeImportHistoricalRequestsPayload(parsedBody);
              if (Option.isNone(payload)) {
                return HttpServerResponse.jsonUnsafe(
                  { code: "invalid_argument", detail: "Invalid importHistoricalRequests payload" },
                  { status: 400 },
                );
              }
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(
                  getLogStub().importHistoricalRequestsBatch(
                    payload.value.rows.map((r) => ({
                      id: r.id,
                      timestampMs: r.timestampMs,
                      kind: r.kind,
                      provider: r.provider,
                      model: r.model,
                      account: r.account,
                      accountType: r.accountType,
                      identity: r.identity,
                      status: r.status,
                      latencyMs: r.latencyMs,
                      inputTokens: r.inputTokens,
                      outputTokens: r.outputTokens,
                      cacheReadTokens: r.cacheReadTokens,
                      cacheCreationTokens: r.cacheCreationTokens,
                      ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
                      ...(r.questions !== undefined ? { questions: r.questions } : {}),
                      ...(r.error !== undefined ? { error: r.error } : {}),
                    })),
                  ),
                ),
              );
            }
            case "ops.backfillUnknownCosts":
              return HttpServerResponse.jsonUnsafe(
                yield* provideAlchemy(getLogStub().backfillUnknownCosts()),
              );
            default:
              return HttpServerResponse.jsonUnsafe(
                { code: "not_found", detail: `Unknown RPC procedure '${procedure}'` },
                { status: 404 },
              );
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                { code: "internal", detail: Cause.pretty(cause) },
                { status: 500 },
              ),
            ),
          ),
        );
      }

      const proxyDeps = {
        coordinator,
        logRecorder,
        identity: principal.identity,
      };

      const runProxy = Effect.fn("iris.worker.runProxy")(function* (
        spanName: string,
        effect: Effect.Effect<
          { readonly response: Response; readonly onComplete: Effect.Effect<void> },
          never,
          never
        >,
      ) {
        const startMs = yield* Clock.currentTimeMillis;
        const handled = yield* effect;
        const endMs = yield* Clock.currentTimeMillis;
        const completion = Option.isSome(otlpEndpointOption)
          ? handled.onComplete.pipe(
              Effect.andThen(
                exportOtlpSpan(
                  {
                    endpoint: otlpEndpointOption.value,
                    ...(Option.isSome(otlpAuthHeaderOption)
                      ? { authHeader: Redacted.value(otlpAuthHeaderOption.value) }
                      : {}),
                    serviceName: "iris-gateway",
                    serviceStage: config.stage,
                  },
                  {
                    name: spanName,
                    startMs,
                    endMs,
                    statusOk: handled.response.status < 500,
                    attributes: {
                      "http.method": request.method,
                      "http.route": url.pathname,
                      "http.status_code": handled.response.status,
                      "iris.identity": principal.identity,
                    },
                  },
                ).pipe(
                  Effect.provide(
                    Layer.mergeAll(SecureRandom.layerWebCrypto, FetchHttpClient.layer),
                  ),
                ),
              ),
              Effect.ignore,
            )
          : handled.onComplete.pipe(Effect.ignore);
        yield* executionContext.waitUntil(completion);
        return HttpServerResponse.fromWeb(handled.response);
      });

      if (url.pathname === "/v1/messages" || url.pathname === "/v1/messages/count_tokens") {
        return yield* runProxy(
          "iris.proxy.anthropic",
          handleAnthropicMessages(request, proxyDeps).pipe(Effect.provide(layerRuntime)),
        );
      }

      if (url.pathname === "/v1/jev/decide" || url.pathname === "/alpha/decisions") {
        return yield* runProxy(
          "iris.proxy.jev",
          handleJevDecide(request, { enabled: jevEnabled, model: jevModel }, proxyDeps).pipe(
            Effect.provide(layerRuntime),
          ),
        );
      }

      if (url.pathname.startsWith("/codex/v1/")) {
        return yield* runProxy(
          "iris.proxy.codex",
          handleCodexRequest(request, proxyDeps).pipe(Effect.provide(layerRuntime)),
        );
      }

      if (url.pathname.startsWith("/openrouter/v1/")) {
        return yield* runProxy(
          "iris.proxy.openrouter",
          handleOpenRouterRequest(request, proxyDeps).pipe(Effect.provide(layerRuntime)),
        );
      }

      if (url.pathname.startsWith("/antigravity/")) {
        return yield* runProxy(
          "iris.proxy.antigravity",
          handleAntigravityRequest(request, proxyDeps).pipe(Effect.provide(layerRuntime)),
        );
      }

      return HttpServerResponse.jsonUnsafe(
        {
          error: "not_found",
          path: url.pathname,
        },
        { status: 404 },
      );
    }).pipe(Effect.provide(layerRuntime));

    return { fetch };
  }).pipe(
    Effect.provide(
      Layer.empty.pipe(
        Layer.provideMerge(Cloudflare.R2.ReadWriteBucketBinding),
        Layer.provideMerge(Cloudflare.Queues.WriteQueueBinding),
        Layer.provideMerge(Cloudflare.Queues.EventSourceLive),
        Layer.provideMerge(GatewayDO.layer),
        Layer.provideMerge(LogDO.layer),
        Layer.provideMerge(ConnectDO.layer),
        Layer.provideMerge(HookInboxDO.layer),
      ),
    ),
  ),
);

export default layer;
