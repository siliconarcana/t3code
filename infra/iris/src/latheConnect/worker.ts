/**
 * The Lathe Connect Worker: binds Cloudflare resources and hands them to the upstream relay graph
 * in `runtime.ts`. A separate Worker from the Iris gateway, so a relay fault cannot reach
 * inference.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as zeroTrust from "@distilled.cloud/cloudflare/zero-trust";
import * as Alchemy from "alchemy";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Unify from "effect/Unify";
import * as HttpMiddleware from "effect/http/HttpMiddleware";

import * as AccountDeletion from "../../../relay/src/accounts/AccountDeletion.ts";
import * as AccountEmails from "../../../relay/src/accounts/AccountEmails.ts";
import * as AgentActivityPublisher from "../../../relay/src/agentActivity/AgentActivityPublisher.ts";
import * as AgentActivityRows from "../../../relay/src/agentActivity/AgentActivityRows.ts";
import * as ApnsDeliveries from "../../../relay/src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../../../relay/src/agentActivity/ApnsDeliveryQueue.ts";
import * as DeliveryAttempts from "../../../relay/src/agentActivity/DeliveryAttempts.ts";
import * as Devices from "../../../relay/src/agentActivity/Devices.ts";
import * as FcmDeliveryQueueConsumer from "../../../relay/src/agentActivity/FcmDeliveryQueueConsumer.ts";
import * as LiveActivities from "../../../relay/src/agentActivity/LiveActivities.ts";
import * as DpopProofs from "../../../relay/src/auth/DpopProofs.ts";
import * as RelayConfiguration from "../../../relay/src/Config.ts";
import {
  MANAGED_ENDPOINT_ZONE_OWNER_STAGE,
  RELAY_WORKER_OBSERVABILITY,
} from "../../../relay/src/deploymentConfig.ts";
import * as EnvironmentCredentials from "../../../relay/src/environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../../../relay/src/environments/EnvironmentLinks.ts";
import * as HostRequests from "../../../relay/src/environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../../../relay/src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../../../relay/src/environments/ManagedEndpointReaper.ts";
import type * as ManagedTunnelBinding from "../../../relay/src/environments/ManagedTunnelBinding.ts";
import * as HookForwarder from "../../../relay/src/hooks/HookForwarder.ts";
import * as HookInbox from "../../../relay/src/hooks/HookInbox.ts";
import * as HookInboxObject from "../../../relay/src/hooks/HookInboxObject.ts";
import * as Observability from "../../../relay/src/observability.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
  RelayFcmDeliveryQueue,
} from "../../../relay/src/queues.ts";
import { LatheConnectDeploymentConfig, LatheConnectZone } from "./config.ts";
import { LatheConnectHyperdrive } from "./database.ts";
import { makeLatheConnectRuntime } from "./runtime.ts";

const CloudMintKeyPair = Alchemy.KeyPair("LatheConnectCloudMintKeyPair");
const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom(
  "LatheConnectApnsDeliveryJobSigningSecret",
  {
    bytes: 32,
  },
);

const optionalRedacted = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Config.map((value) =>
      Option.getOrUndefined(
        Option.filter(value, (secret) => Redacted.value(secret).trim().length > 0),
      ),
    ),
  );

/**
 * Tunnel and DNS clients authenticated by one pre-minted runtime token (Tunnel and DNS on the
 * zone only), instead of Alchemy's per-Worker minted token, which would need a deploy credential
 * allowed to create API tokens. Mirrors upstream's `ManagedTunnelBinding` client.
 */
const makeCloudflareClients = (options: {
  readonly token: Redacted.Redacted<string>;
  readonly accountId: string;
  readonly zoneId: Effect.Effect<string>;
}) => {
  const value = Effect.succeed(options.token);
  const accountId = Effect.succeed(options.accountId);
  const tunnelAuth = Cloudflare.Tunnel.makeTunnelAuth({ value, accountId });
  const tunnels: ManagedTunnelBinding.ManagedTunnelClient = {
    ...Cloudflare.Tunnel.readWriteClient(tunnelAuth),
    disconnect: Effect.fn("Cloudflare.Tunnel.disconnect")(function* (
      tunnelId: string,
      tunnelSecret: string,
    ) {
      yield* tunnelAuth.authorize(
        zeroTrust.patchTunnelCloudflared({ accountId: options.accountId, tunnelId, tunnelSecret }),
      );
      yield* tunnelAuth.authorize(
        zeroTrust.deleteTunnelCloudflaredConnection({ accountId: options.accountId, tunnelId }),
      );
    }),
  };
  const dns = Cloudflare.DNS.dnsReadWriteClient(
    Cloudflare.DNS.makeDnsAuth({ value }),
    options.zoneId,
  );
  return { tunnels, dns };
};

export class LatheConnect extends Cloudflare.Worker<LatheConnect, {}>()("LatheConnect") {}

export const layer = LatheConnect.make(
  LatheConnectDeploymentConfig.pipe(
    Effect.map(({ relayPublicDomain }) => ({
      main: import.meta.filename,
      compatibility: { date: "2026-05-22", flags: ["nodejs_compat"] },
      // Requests run several queries in sequence; run next to the database, not at the edge.
      placement: { region: "aws:us-east-1" },
      domain: relayPublicDomain,
      observability: RELAY_WORKER_OBSERVABILITY,
    })),
    Effect.orDie,
  ),
  Effect.gen(function* () {
    const { relayPublicOrigin, stage, zoneName } = yield* LatheConnectDeploymentConfig;
    const zone = yield* LatheConnectZone;
    const apnsDeliveryQueue = yield* RelayApnsDeliveryQueue;
    const apnsDeliveryDeadLetterQueue = yield* RelayApnsDeliveryDeadLetterQueue;
    const fcmDeliveryQueue = yield* RelayFcmDeliveryQueue;
    const fcmDeliveryDeadLetterQueue = yield* RelayFcmDeliveryDeadLetterQueue;
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;

    const apnsEnabled = yield* Config.Boolean("LATHE_CONNECT_APNS_ENABLED").pipe(
      Config.withDefault(false),
    );
    const apnsCredentials = apnsEnabled
      ? {
          environment: yield* Config.schema(
            RelayConfiguration.ApnsEnvironment,
            "LATHE_CONNECT_APNS_ENVIRONMENT",
          ),
          teamId: yield* Config.String("LATHE_CONNECT_APNS_TEAM_ID"),
          keyId: yield* Config.String("LATHE_CONNECT_APNS_KEY_ID"),
          bundleId: yield* Config.String("LATHE_CONNECT_APNS_BUNDLE_ID"),
          privateKey: yield* Config.Redacted("LATHE_CONNECT_APNS_PRIVATE_KEY"),
        }
      : null;
    const fcmServiceAccount = yield* optionalRedacted("LATHE_CONNECT_FCM_SERVICE_ACCOUNT");
    const clerkSecretKey = yield* Config.Redacted("LATHE_CONNECT_CLERK_SECRET_KEY");
    const clerkPublishableKey = yield* Config.String("LATHE_CONNECT_CLERK_PUBLISHABLE_KEY");
    const clerkJwtAudience = yield* Config.String("LATHE_CONNECT_CLERK_JWT_AUDIENCE").pipe(
      Config.withDefault("lathe-connect"),
    );
    const clerkWebhookSigningSecret = yield* optionalRedacted(
      "LATHE_CONNECT_CLERK_WEBHOOK_SIGNING_SECRET",
    );
    const managedEndpointCleanupMode = yield* RelayConfiguration.managedEndpointCleanupModeConfig;

    const apnsDeliveryJobSigningSecret = yield* randomApnsDeliveryJobSigningSecret;
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);
    const cloudMintPrivateKey = yield* cloudMintKeyPair.privateKey;
    const cloudMintPublicKey = yield* cloudMintKeyPair.publicKey;

    const hyperdriveConnection = yield* LatheConnectHyperdrive;
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(hyperdriveConnection);
    // Named statements collide behind Hyperdrive transaction pooling (Effect-TS/effect#8320).
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, { client: { prepare: false } });

    const cloudflare = makeCloudflareClients({
      token: yield* Config.Redacted("LATHE_CONNECT_CLOUDFLARE_RUNTIME_TOKEN"),
      accountId: yield* Config.String("LATHE_CONNECT_CLOUDFLARE_ACCOUNT_ID"),
      zoneId: yield* zone.zoneId,
    });
    const rateLimit = (
      name: string,
      namespaceId: number,
      limit: { readonly limit: number; readonly periodSeconds: 10 | 60 },
    ) =>
      Cloudflare.RateLimit(name, {
        namespaceId,
        simple: { limit: limit.limit, period: limit.periodSeconds },
      });
    const hookRateLimit = yield* rateLimit(
      "HOOK_RATE_LIMIT",
      1001,
      HookForwarder.RELAY_HOOK_RATE_LIMIT,
    );
    const hookEndpointRateLimit = yield* rateLimit(
      "HOOK_ENDPOINT_RATE_LIMIT",
      1002,
      HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT,
    );
    const hostRequestCreateRateLimit = yield* rateLimit(
      "HOST_REQUEST_CREATE_RATE_LIMIT",
      1004,
      HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT,
    );
    const agentActivityPublishRateLimit = yield* rateLimit(
      "AGENT_ACTIVITY_PUBLISH_RATE_LIMIT",
      1005,
      AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT,
    );
    const hookInboxes = yield* HookInboxObject.HookInboxObject;

    const alchemyRuntimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const inRuntime = <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
      Effect.provideService(effect, Alchemy.RuntimeContext, alchemyRuntimeContext);

    // Every stage sends from the production subdomain; only production owns it.
    const accountEmailSender = AccountEmails.accountEmailSender(zoneName);
    if (stage === MANAGED_ENDPOINT_ZONE_OWNER_STAGE) {
      yield* Cloudflare.Email.SendingSubdomain("LatheConnectAccountEmailDomain", {
        zoneId: zone.zoneId,
        name: accountEmailSender.domain,
        previewEnabled: false,
      });
    }
    const accountEmail = yield* Cloudflare.Email.Send(
      yield* Cloudflare.Email.SendEmail("ACCOUNT_EMAIL", {
        allowedSenderAddresses: [accountEmailSender.address],
      }),
    );
    const managedEndpointZoneName = yield* zone.name;

    const settings = Effect.gen(function* () {
      return RelayConfiguration.RelayConfiguration.of({
        relayIssuer: relayPublicOrigin,
        ...(fcmServiceAccount ? { fcmServiceAccount } : {}),
        apns: apnsCredentials,
        apnsDeliveryJobSigningSecret: yield* apnsDeliveryJobSigningSecret,
        clerkSecretKey,
        clerkPublishableKey,
        clerkJwtAudience,
        ...(clerkWebhookSigningSecret ? { clerkWebhookSigningSecret } : {}),
        cloudMintPrivateKey: yield* cloudMintPrivateKey,
        cloudMintPublicKey: yield* cloudMintPublicKey,
        managedEndpointBaseDomain: yield* managedEndpointZoneName,
        managedEndpointNamespace: stage,
        managedEndpointCleanupMode,
      });
    });

    const inboxCall =
      <A>(operation: HookInbox.HookInboxError["operation"], endpointKey: string) =>
      (effect: Effect.Effect<A, never, Alchemy.RuntimeContext>) =>
        inRuntime(effect).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new HookInbox.HookInboxError({ operation, endpointKey, cause: Cause.squash(cause) }),
            ),
          ),
        );

    // Fails open: a limiter outage must not drop webhooks or host requests.
    const allowWith =
      (limiter: typeof hookRateLimit, failedOpenAttribute: string) =>
      (key: string): Effect.Effect<boolean> =>
        inRuntime(limiter.limit({ key })).pipe(
          Effect.map((result) => result.success),
          Effect.catch((error) =>
            Effect.logWarning("Rate limiter unavailable", { error: error.message }).pipe(
              Effect.andThen(Effect.annotateCurrentSpan({ [failedOpenAttribute]: true })),
              Effect.as(true),
            ),
          ),
        );

    const runtime = makeLatheConnectRuntime({
      db,
      settings,
      accountEmail: {
        from: accountEmailSender.address,
        send: (message) => inRuntime(accountEmail.send(message)),
      },
      hookInbox: {
        hold: ({ endpointKey, baseUrl, hook }) =>
          hookInboxes
            .getByName(endpointKey)
            .hold(hook, baseUrl)
            .pipe(inboxCall("hold", endpointKey)),
        wake: ({ endpointKey, baseUrl }) =>
          hookInboxes.getByName(endpointKey).wake(baseUrl).pipe(inboxCall("wake", endpointKey)),
        clear: ({ endpointKey }) =>
          hookInboxes.getByName(endpointKey).clear().pipe(inboxCall("clear", endpointKey)),
      },
      managedEndpointProvider: ManagedEndpointProvider.layerCloudflareBindings(
        cloudflare.tunnels,
        cloudflare.dns,
        alchemyRuntimeContext,
      ),
      apnsDeliveryQueue: ApnsDeliveryQueue.layerCloudflareQueues(
        apnsDeliveryQueueSender,
        alchemyRuntimeContext,
      ),
      fcmDeliveryQueueSender: { send: (body) => inRuntime(fcmDeliveryQueueSender.send(body)) },
      allow: {
        hook: allowWith(hookRateLimit, "relay.hook.rate_limiter_failed_open"),
        hookEndpoint: allowWith(hookEndpointRateLimit, "relay.hook.rate_limiter_failed_open"),
        hostRequestCreate: allowWith(
          hostRequestCreateRateLimit,
          "relay.host_requests.rate_limiter_failed_open",
        ),
        agentActivityPublish: allowWith(
          agentActivityPublishRateLimit,
          "relay.agent_activity.rate_limiter_failed_open",
        ),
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
        Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
          deliveries.processBatch(stream),
        ).pipe(Effect.provide(runtime.layerRuntime)),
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
          Stream.withSpan("relay.fcm_delivery_queue.process_batch"),
          Stream.runForEach(FcmDeliveryQueueConsumer.processMessage),
          Effect.provide(runtime.layerRuntime),
        ),
    );

    // Upstream's five-minute sweep, minus its PlanetScale CPU sampling.
    yield* Cloudflare.Workers.cron("*/5 * * * *", () =>
      Effect.all(
        [
          Effect.partition(
            [
              DpopProofs.DpopProofReplay.use((proofs) => proofs.pruneExpired),
              AgentActivityRows.AgentActivityRows.use((rows) => rows.prune),
              DeliveryAttempts.DeliveryAttempts.use((attempts) => attempts.pruneExpired),
              HostRequests.HostRequests.use((requests) => requests.pruneExpired),
              LiveActivities.LiveActivities.use((activities) => activities.clearExpiredAggregates),
              Devices.Devices.use((devices) => devices.pruneTokenless),
              EnvironmentLinks.EnvironmentLinks.use((links) => links.pruneRevoked),
              EnvironmentCredentials.EnvironmentCredentials.use(
                (credentials) => credentials.pruneRevoked,
              ),
            ],
            (cleanup) => Unify.unify(cleanup),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.flatMap(([, failures]) =>
              failures.length > 0
                ? Effect.logWarning("Failed to prune expired relay state", {
                    failures: failures.map((failure) => failure._tag),
                  })
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to prune expired relay state", { cause }),
            ),
          ),
          AccountDeletion.AccountDeletion.pipe(
            Effect.flatMap((accounts) => accounts.processPending.pipe(Effect.timeout("2 minutes"))),
            Effect.tap((result) =>
              result.failed > 0
                ? Effect.logError("Account deletions failed; retrying next sweep", result)
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logError("Failed to process account deletions", { cause }),
            ),
          ),
          ManagedEndpointReaper.ManagedEndpointReaper.pipe(
            Effect.flatMap((reaper) => reaper.sweep.pipe(Effect.timeout("2 minutes"))),
            Effect.tap((result) =>
              result.scanned > 0
                ? Effect.logInfo("Finished managed tunnel cleanup", result)
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to clean up inactive managed tunnels", { cause }),
            ),
          ),
          AgentActivityPublisher.AgentActivityPublisher.pipe(
            Effect.flatMap((publisher) => publisher.endIdleLiveActivities),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to end idle Live Activities", { cause }),
            ),
          ),
        ],
        { concurrency: 4, discard: true },
      ).pipe(
        Effect.withSpan("relay.cron.prune_expired_state"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(runtime.layerRuntime),
      ),
    );

    const fetch = runtime.httpEffect.pipe(
      Effect.map((handler) => handler.pipe(Observability.withSchemaErrorSpanAttributes)),
    );
    return { fetch };
  }).pipe(
    Effect.provide(
      Layer.empty.pipe(
        Layer.provideMerge(Cloudflare.Hyperdrive.ConnectBinding),
        Layer.provideMerge(Cloudflare.Workers.CronEventSourceLive),
        Layer.provideMerge(Cloudflare.Queues.WriteQueueBinding),
        Layer.provideMerge(Cloudflare.Queues.EventSourceLive),
        Layer.provideMerge(Cloudflare.Workers.RateLimitBinding),
        Layer.provideMerge(Cloudflare.Email.SendBinding),
        Layer.provideMerge(HookInboxObject.layer),
        // Upstream's relay applies its own redacting request span; disable the runtime duplicate.
        Layer.provideMerge(
          Alchemy.Telemetry.layer(Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)),
        ),
      ),
    ),
  ),
);

export default layer;
