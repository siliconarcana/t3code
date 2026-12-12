// oxlint-disable effecttsgo/layer-merge-all-with-dependencies -- Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { LatheConnectDeploymentConfig } from "./src/latheConnect/config.ts";
import { LatheConnectDatabase } from "./src/latheConnect/database.ts";
import * as LatheConnectWorker from "./src/latheConnect/worker.ts";

// Its own stack: deploying Lathe Connect never redeploys the Iris gateway, and the reverse.
export default Alchemy.Stack(
  "LatheConnect",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Planetscale.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const config = yield* LatheConnectDeploymentConfig;
    const { database } = yield* LatheConnectDatabase;
    const worker = yield* LatheConnectWorker.LatheConnect;
    return {
      stage: config.stage,
      relayOrigin: config.relayPublicOrigin,
      zoneName: config.zoneName,
      databaseName: database.name,
      workerName: worker.workerName,
      url: worker.url,
    };
  }).pipe(Effect.provide(LatheConnectWorker.layer)),
);
