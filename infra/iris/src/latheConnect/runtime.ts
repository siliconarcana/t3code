/**
 * Lathe Connect: upstream's relay (`infra/relay`) composed for Lathe. The handlers, middleware and
 * domain services are upstream's, imported unchanged; this module only supplies what differs per
 * deployment, so the graph mirrors `infra/relay/src/worker.ts` and the compiler flags any service
 * upstream adds that is not provided here.
 */
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { RelayApi } from "@lathe/contracts/relay";

import * as AccountDeletion from "../../../relay/src/accounts/AccountDeletion.ts";
import * as AccountEmails from "../../../relay/src/accounts/AccountEmails.ts";
import * as AgentActivityPublisher from "../../../relay/src/agentActivity/AgentActivityPublisher.ts";
import * as AgentActivityRows from "../../../relay/src/agentActivity/AgentActivityRows.ts";
import * as ApnsClient from "../../../relay/src/agentActivity/ApnsClient.ts";
import * as ApnsDeliveries from "../../../relay/src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../../../relay/src/agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "../../../relay/src/agentActivity/ApnsProviderTokens.ts";
import * as DeliveryAttempts from "../../../relay/src/agentActivity/DeliveryAttempts.ts";
import * as Devices from "../../../relay/src/agentActivity/Devices.ts";
import * as FcmAssertionSigner from "../../../relay/src/agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "../../../relay/src/agentActivity/FcmClient.ts";
import * as FcmDeliveries from "../../../relay/src/agentActivity/FcmDeliveries.ts";
import * as FcmDeliveryQueueSender from "../../../relay/src/agentActivity/FcmDeliveryQueueSender.ts";
import * as LiveActivities from "../../../relay/src/agentActivity/LiveActivities.ts";
import * as MobileRegistrations from "../../../relay/src/agentActivity/MobileRegistrations.ts";
import * as CloudMintSigner from "../../../relay/src/auth/CloudMintSigner.ts";
import * as DpopProofs from "../../../relay/src/auth/DpopProofs.ts";
import * as RelayTokens from "../../../relay/src/auth/RelayTokens.ts";
import * as RelayConfiguration from "../../../relay/src/Config.ts";
import * as RelayDb from "../../../relay/src/db.ts";
import * as CloudflareApiPause from "../../../relay/src/environments/CloudflareApiPause.ts";
import * as EnvironmentConnector from "../../../relay/src/environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "../../../relay/src/environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "../../../relay/src/environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../../../relay/src/environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "../../../relay/src/environments/EnvironmentPublishSignatures.ts";
import * as HostRequests from "../../../relay/src/environments/HostRequests.ts";
import * as ManagedEndpointAllocations from "../../../relay/src/environments/ManagedEndpointAllocations.ts";
import type * as ManagedEndpointProvider from "../../../relay/src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../../../relay/src/environments/ManagedEndpointReaper.ts";
import * as ManagedTunnelLimits from "../../../relay/src/environments/ManagedTunnelLimits.ts";
import * as HeldHooks from "../../../relay/src/hooks/HeldHooks.ts";
import * as HookForwarder from "../../../relay/src/hooks/HookForwarder.ts";
import * as HookInbox from "../../../relay/src/hooks/HookInbox.ts";
import * as RelayHttpApi from "../../../relay/src/http/Api.ts";
import * as T3ChatAccounts from "../../../relay/src/t3chat/T3ChatAccounts.ts";
import * as WebCrypto from "../../../relay/src/WebCrypto.ts";

/** Platform pieces that differ between the Worker and tests. */
export interface LatheConnectPlatform<EP, RP, EA, RA> {
  readonly db: RelayDb.RelayDb["Service"];
  readonly settings: Effect.Effect<RelayConfiguration.RelayConfiguration["Service"]>;
  readonly accountEmail: Parameters<typeof AccountEmails.layer>[0];
  readonly hookInbox: HookInbox.HookInbox["Service"];
  /** `ManagedEndpointProvider.layerCloudflareBindings(...)` in the Worker, which also exposes its clients. */
  readonly managedEndpointProvider: Layer.Layer<
    | ManagedEndpointProvider.ManagedEndpointProvider
    | ManagedEndpointProvider.ManagedEndpointTunnelClient
    | ManagedEndpointProvider.ManagedEndpointDnsClient,
    EP,
    RP
  >;
  /** `ApnsDeliveryQueue.layerCloudflareQueues(...)` in the Worker. */
  readonly apnsDeliveryQueue: Layer.Layer<ApnsDeliveryQueue.ApnsDeliveryQueue, EA, RA>;
  readonly fcmDeliveryQueueSender: FcmDeliveryQueueSender.FcmDeliveryQueueSender["Service"];
  readonly allow: {
    readonly hook: (key: string) => Effect.Effect<boolean>;
    readonly hookEndpoint: (key: string) => Effect.Effect<boolean>;
    readonly hostRequestCreate: (key: string) => Effect.Effect<boolean>;
    readonly agentActivityPublish: (key: string) => Effect.Effect<boolean>;
  };
}

export const layerWebcrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const layerHttpPlatformNotSupported = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (response) => Effect.succeed(response),
  },
  fileResponse: Effect.fn("HttpPlatform.fileResponse")(function () {
    return Effect.die("Lathe Connect does not serve filesystem responses");
  }),
  fileWebResponse: Effect.fn("HttpPlatform.fileWebResponse")(function () {
    return Effect.die("Lathe Connect does not serve file responses");
  }),
});

// Lathe does not forward expo-observe telemetry. Answer 204 so the app drops it without retrying.
export const layerMobileTelemetryDisabled = HttpApiBuilder.group(
  RelayApi,
  "mobileTelemetry",
  (handlers) =>
    Effect.succeed(
      handlers.handleRaw("ingest", () => Effect.succeed(HttpServerResponse.empty({ status: 204 }))),
    ),
);

export const makeLatheConnectRuntime = <EP, RP, EA, RA>(
  platform: LatheConnectPlatform<EP, RP, EA, RA>,
) => {
  const layerRuntime = Layer.empty.pipe(
    Layer.provideMerge(MobileRegistrations.layer),
    Layer.provideMerge(AgentActivityPublisher.layer),
    Layer.provideMerge(EnvironmentConnector.layer),
    Layer.provideMerge(
      HostRequests.layer.pipe(
        Layer.provideMerge(EnvironmentLinker.layer),
        Layer.provideMerge(
          Layer.mergeAll(HostRequests.layerStore, HostRequests.layerClerkAccountAddresses),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        EnvironmentPublishSignatures.layer,
        ManagedEndpointReaper.layer,
        HeldHooks.layer,
        AccountDeletion.layer.pipe(Layer.provide(AccountEmails.layer(platform.accountEmail))),
      ),
    ),
    Layer.provideMerge(platform.managedEndpointProvider),
    Layer.provideMerge(DpopProofs.layer),
    Layer.provideMerge(ApnsDeliveries.layer),
    Layer.provideMerge(
      FcmDeliveries.layer.pipe(
        Layer.provide(
          Layer.succeed(
            FcmDeliveryQueueSender.FcmDeliveryQueueSender,
            platform.fcmDeliveryQueueSender,
          ),
        ),
        Layer.provideMerge(
          FcmClient.layer.pipe(
            Layer.provide(FcmAssertionSigner.layer),
            Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
          ),
        ),
      ),
    ),
    Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
    Layer.provideMerge(platform.apnsDeliveryQueue),
    Layer.provideMerge(
      Layer.mergeAll(
        AgentActivityRows.layer,
        Devices.layer,
        Layer.succeed(HookInbox.HookInbox, platform.hookInbox),
      ),
    ),
    Layer.provideMerge(EnvironmentCredentials.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        CloudflareApiPause.layer,
        EnvironmentLinks.layer,
        ManagedEndpointAllocations.layer,
        ManagedTunnelLimits.layer,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, T3ChatAccounts.layer)),
    Layer.provideMerge(DeliveryAttempts.layer),
    Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
    Layer.provideMerge(
      RelayDb.RelayTransactions.layer.pipe(
        Layer.provideMerge(Layer.succeed(RelayDb.RelayDb, platform.db)),
      ),
    ),
    Layer.provideMerge(Layer.effect(RelayConfiguration.RelayConfiguration, platform.settings)),
    Layer.provideMerge(layerWebcrypto),
  );

  const layerApp = Layer.mergeAll(
    Layer.mergeAll(
      RelayHttpApi.layerHealthApi,
      RelayHttpApi.layerMetadataApi,
      RelayHttpApi.layerMobileApi,
      RelayHttpApi.layerClientApi,
      RelayHttpApi.layerTokenApi,
      RelayHttpApi.layerDpopClientApi,
      RelayHttpApi.layerServerApi,
      RelayHttpApi.layerHostEnrollmentApi,
    ).pipe(
      Layer.provide(
        Layer.succeed(HostRequests.HostRequestRateLimiter, {
          allowCreate: platform.allow.hostRequestCreate,
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentActivityPublisher.AgentActivityPublishRateLimiter, {
          allow: platform.allow.agentActivityPublish,
        }),
      ),
    ),
    HookForwarder.layerApi.pipe(
      Layer.provide(HookForwarder.layer),
      Layer.provide(
        Layer.succeed(HookForwarder.HookRateLimiter, {
          allowHook: platform.allow.hook,
          allowEndpoint: platform.allow.hookEndpoint,
        }),
      ),
    ),
    layerMobileTelemetryDisabled,
    AccountDeletion.layerApi,
  ).pipe(
    Layer.provideMerge(RelayHttpApi.layerClientAuth),
    Layer.provideMerge(RelayHttpApi.layerDpopClientAuth),
    Layer.provideMerge(RelayHttpApi.layerEnvironmentAuth),
    Layer.provide(layerRuntime),
  );

  const layerHttp = Layer.merge(
    Layer.mergeAll(
      HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(
        Layer.provide(layerApp),
      ),
      RelayHttpApi.layerDocsRedirectRoute,
    ).pipe(Layer.provide([Etag.layerWeak, layerHttpPlatformNotSupported, RelayHttpApi.layerCors])),
    RelayHttpApi.layerNotFoundRoute,
  );

  const httpEffect = layerHttp.pipe(
    HttpRouter.toHttpEffect,
    Effect.provideService(HttpRouter.RouterConfig, RelayHttpApi.RELAY_HTTP_ROUTER_CONFIG),
    RelayHttpApi.withoutCapturedParentSpan,
    Effect.map((handler) => RelayHttpApi.traceRelayHttpRequestWith(handler, Layer.empty)),
  );

  return { layerRuntime, layerApp, layerHttp, httpEffect };
};
