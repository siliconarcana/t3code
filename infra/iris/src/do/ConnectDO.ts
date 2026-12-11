import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type { ConnectedEnvironmentView } from "@lathe/iris-contract/connect";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

const migrateConnect = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS environment_links (
      user_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      label TEXT NOT NULL,
      public_key TEXT NOT NULL,
      endpoint_http TEXT NOT NULL,
      endpoint_ws TEXT NOT NULL,
      provider_kind TEXT NOT NULL,
      notifications_enabled INTEGER NOT NULL DEFAULT 0,
      live_activities_enabled INTEGER NOT NULL DEFAULT 0,
      managed_tunnels_enabled INTEGER NOT NULL DEFAULT 0,
      hold_webhooks_enabled INTEGER NOT NULL DEFAULT 0,
      created_by_device_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      revoked_at INTEGER,
      PRIMARY KEY (user_id, environment_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS managed_endpoint_allocations (
      user_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      hostname TEXT NOT NULL UNIQUE,
      tunnel_id TEXT NOT NULL,
      tunnel_name TEXT NOT NULL,
      dns_record_id TEXT,
      ready_at INTEGER,
      tunnel_released_at INTEGER,
      origin_json TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, environment_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS environment_credentials (
      credential_id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      credential_hash TEXT NOT NULL,
      revoked_at INTEGER
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS dpop_proofs (
      thumbprint TEXT NOT NULL,
      jti TEXT NOT NULL,
      iat INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (thumbprint, jti)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS upstream_api_pauses (
      api TEXT PRIMARY KEY,
      paused_until_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS managed_tunnel_limits (
      user_id TEXT PRIMARY KEY,
      max_tunnels INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mobile_devices (
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      label TEXT NOT NULL,
      platform TEXT NOT NULL,
      push_token TEXT,
      push_to_start_token TEXT,
      aps_environment TEXT,
      preferences_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, device_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS live_activities (
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      activity_push_token TEXT,
      last_aggregate_json TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, device_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS agent_activity_rows (
      environment_id TEXT NOT NULL,
      environment_public_key TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS delivery_attempts (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_job_id TEXT,
      status_code INTEGER,
      error TEXT
    )
  `;
});

export class ConnectDO extends Cloudflare.DurableObject<
  ConnectDO,
  {
    readonly listEnvironments: (userId: string) => Call<ReadonlyArray<ConnectedEnvironmentView>>;
  }
>()("ConnectDO") {}

export const layer = ConnectDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(migrateConnect);

      return {
        listEnvironments: Effect.fn("ConnectDO.listEnvironments")(function* (userId: string) {
          const rows = yield* run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql<{
                readonly environment_id: string;
                readonly label: string;
                readonly endpoint_http: string;
                readonly endpoint_ws: string;
                readonly provider_kind: "manual" | "cloudflare_tunnel" | "t3_relay";
                readonly updated_at: number;
              }>`
                SELECT environment_id, label, endpoint_http, endpoint_ws, provider_kind, updated_at
                FROM environment_links
                WHERE user_id = ${userId} AND revoked_at IS NULL
              `;
            }),
          );
          return rows.map((row): ConnectedEnvironmentView => ({
            environmentId: row.environment_id,
            label: row.label,
            status: "offline",
            endpointHttp: row.endpoint_http,
            endpointWs: row.endpoint_ws,
            providerKind: row.provider_kind,
            tunnelReady: false,
            lastSeenAt: row.updated_at,
          }));
        }),
      };
    });
  }),
);
