import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

import { irisResourceNameForStage } from "../deploymentConfig.ts";

// Upstream's committed migrations, applied as they arrive with each upstream sync.
const RELAY_MIGRATIONS = { dir: "../relay/migrations/postgres", table: "relay_migrations" };

/**
 * One single-node PS-5 per stage: the relay is off the data path and a personal fleet is small.
 * The databases are created by hand and adopted so the Alchemy token can stay scoped to them.
 */
export const LatheConnectDatabase = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const database = yield* Planetscale.PostgresDatabase("LatheConnectDatabase", {
    name: irisResourceNameForStage("lathe-connect", stage),
    region: { slug: "us-east" },
    clusterSize: "PS_5",
    arch: "arm",
    replicas: 0,
    migrations: RELAY_MIGRATIONS,
  }).pipe(adopt(true), RemovalPolicy.retain());

  const runtimeRole = yield* Planetscale.PostgresRole("LatheConnectRuntimeRole", {
    database,
    inheritedRoles: ["pg_read_all_data", "pg_write_all_data"],
  });

  return { database, runtimeRole };
});

export const LatheConnectHyperdrive = Effect.gen(function* () {
  const { runtimeRole } = yield* LatheConnectDatabase;
  return yield* Cloudflare.Hyperdrive.Connection("LatheConnectHyperdrive", {
    origin: runtimeRole.origin,
    caching: { disabled: true },
    // PS-5 is 1/16 vCPU; a small pool keeps Postgres backends cheap.
    originConnectionLimit: 10,
  });
});
