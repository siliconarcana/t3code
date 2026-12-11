import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";
import type * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

const migrateGateway = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      alias TEXT,
      provider TEXT NOT NULL,
      type TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      pending_login INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS credentials (
      account_id TEXT PRIMARY KEY,
      cipher_blob BLOB NOT NULL,
      iv BLOB NOT NULL,
      key_version INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      account_ext_id TEXT,
      expires_at INTEGER,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS quota_state (
      account_id TEXT PRIMARY KEY,
      util_5h REAL,
      has_5h INTEGER NOT NULL DEFAULT 0,
      reset_5h INTEGER,
      util_7d REAL,
      has_7d INTEGER NOT NULL DEFAULT 0,
      reset_7d INTEGER,
      per_model_json TEXT,
      credits INTEGER,
      observed_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS account_health (
      account_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      fingerprint TEXT,
      message TEXT,
      detected_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS reset_credits (
      account_id TEXT PRIMARY KEY,
      weekly INTEGER NOT NULL DEFAULT 0,
      usable_now INTEGER NOT NULL DEFAULT 0,
      fable INTEGER NOT NULL DEFAULT 0,
      next_weekly_json TEXT,
      next_fable_json TEXT,
      checked_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS routes (
      kind TEXT NOT NULL,
      from_model TEXT NOT NULL,
      to_model TEXT NOT NULL,
      provider TEXT NOT NULL,
      pricing_json TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (kind, from_model)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS identity_names (
      identity TEXT PRIMARY KEY,
      display_name TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS retired_accounts (
      id TEXT PRIMARY KEY,
      retired_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS spend_ledger_window (
      provider TEXT NOT NULL,
      account_id TEXT NOT NULL,
      window_key TEXT NOT NULL,
      spend_usd REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider, account_id, window_key)
    )
  `;
});

export class GatewayDO extends Cloudflare.DurableObject<
  GatewayDO,
  {
    readonly getSnapshot: () => Call<GatewaySnapshot>;
  }
>()("GatewayDO") {}

export const layer = GatewayDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(migrateGateway);

      return {
        getSnapshot: Effect.fn("GatewayDO.getSnapshot")(function* () {
          const now = yield* Clock.currentTimeMillis;
          const snapshot: GatewaySnapshot = {
            version: 2,
            capturedAt: now,
            inflightTotal: 0,
            accounts: [],
            routes: [],
            egressPolicy: {
              providers: {
                anthropic: "fly-relay",
                openai_codex: "fly-relay",
                openai_api: "direct",
                openrouter: "direct",
                antigravity: "fly-relay",
              },
              updatedAt: now,
            },
            activeLogins: [],
            connectedEnvironments: [],
          };
          return snapshot;
        }),
      };
    });
  }),
);
