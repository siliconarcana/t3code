import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

import { relayPublicDomainForStage } from "../../../relay/src/deploymentConfig.ts";

export const LATHE_CONNECT_DEFAULT_ZONE_NAME = "lathe.codes";

/** Hostnames follow upstream's stage naming: `relay.<zone>` in prod, `relay-<stage>.<zone>` otherwise. */
export const LatheConnectDeploymentConfig = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const zoneName = yield* Config.String("LATHE_CONNECT_ZONE_NAME").pipe(
    Config.withDefault(LATHE_CONNECT_DEFAULT_ZONE_NAME),
  );
  const relayPublicDomain = relayPublicDomainForStage(stage, zoneName);
  return {
    stage,
    zoneName,
    relayPublicDomain,
    relayPublicOrigin: `https://${relayPublicDomain}`,
  };
});

// The zone carries the relay, the hosted app and machine tunnels. It is referenced, never owned:
// retain keeps a stack destroy from deleting it.
export const LatheConnectZone = LatheConnectDeploymentConfig.pipe(
  Effect.flatMap(({ zoneName }) =>
    Cloudflare.Zone.Zone("LatheConnectZone", { name: zoneName }).pipe(
      adopt(true),
      RemovalPolicy.retain(),
    ),
  ),
);
