import * as Cloudflare from "@alchemy.run/cloudflare";
import { IRIS_EGRESS_ALLOWED_HOSTS } from "@lathe/iris-core/egress/hmac";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  IRIS_PRIMARY_DO_LOCATION_HINT,
  IRIS_WORKER_OBSERVABILITY,
  IrisDeploymentConfig,
} from "./deploymentConfig.ts";
import * as ConnectDO from "./do/ConnectDO.ts";
import * as GatewayDO from "./do/GatewayDO.ts";
import * as HookInboxDO from "./do/HookInboxDO.ts";
import * as LogDO from "./do/LogDO.ts";
import {
  IrisApnsDeliveryDeadLetterQueue,
  IrisApnsDeliveryQueue,
  IrisFcmDeliveryDeadLetterQueue,
  IrisFcmDeliveryQueue,
} from "./queues.ts";
import { IrisBackupsBucket } from "./storage.ts";

export class IrisWorker extends Cloudflare.Worker<IrisWorker, {}>()("IrisWorker") {}

export const layer = IrisWorker.make(
  IrisDeploymentConfig.pipe(
    Effect.map(({ publicDomain }) => ({
      main: import.meta.filename,
      compatibility: {
        date: "2026-05-22",
        flags: ["nodejs_compat"],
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
    const alchemyRuntimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;

    // Reference bindings in Phase 0 so Alchemy wires every declared resource into the Worker env.
    void backupsBucket;
    void apnsSender;
    void fcmSender;
    void hookInboxNamespace;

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
        stream.pipe(
          Stream.runForEach((message) =>
            Effect.logDebug("Iris APNs delivery skeleton received message", {
              id: message.id,
            }),
          ),
        ),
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
        stream.pipe(
          Stream.runForEach((message) =>
            Effect.logDebug("Iris FCM delivery skeleton received message", {
              id: message.id,
            }),
          ),
        ),
    );

    const fetch = Effect.gen(function* () {
      const request = yield* Cloudflare.Workers.Request;
      const url = new URL(request.url);

      if (url.pathname === "/healthz") {
        const gateway = gatewayNamespace.getByName("singleton", {
          locationHint: IRIS_PRIMARY_DO_LOCATION_HINT,
        });
        const logs = logNamespace.getByName("singleton", {
          locationHint: IRIS_PRIMARY_DO_LOCATION_HINT,
        });
        const connect = connectNamespace.getByName("singleton", {
          locationHint: IRIS_PRIMARY_DO_LOCATION_HINT,
        });

        const [snapshot, requestCount, environments] = yield* Effect.all([
          gateway.getSnapshot(),
          logs.countRequests(),
          connect.listEnvironments("healthcheck"),
        ]).pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext));

        return HttpServerResponse.jsonUnsafe({
          ok: true,
          stage: config.stage,
          domain: config.publicDomain,
          auth: {
            mode: "keycloak-oidc",
            issuer: config.keycloakIssuer,
            clientId: config.keycloakClientId,
            audience: config.keycloakAudience,
          },
          gatewayVersion: snapshot.version,
          loggedRequests: requestCount,
          connectedEnvironments: environments.length,
          egressAllowedHosts: IRIS_EGRESS_ALLOWED_HOSTS.size,
        });
      }

      return HttpServerResponse.jsonUnsafe(
        {
          error: "not_implemented",
          phase: 0,
          path: url.pathname,
        },
        { status: 501 },
      );
    });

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
