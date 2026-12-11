import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

const migrateLogs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      account TEXT NOT NULL,
      account_type TEXT NOT NULL,
      identity TEXT NOT NULL,
      environment_id TEXT,
      trace_id TEXT,
      status INTEGER NOT NULL,
      latency_ms INTEGER NOT NULL,
      ttft_ms INTEGER,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      questions INTEGER NOT NULL DEFAULT 0,
      error TEXT
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS requests_at_idx ON requests (at)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS quota_obs (
      at INTEGER NOT NULL,
      account TEXT NOT NULL,
      win TEXT NOT NULL,
      util REAL NOT NULL,
      reset_at INTEGER
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS spend_rollups_hourly (
      hour_ms INTEGER NOT NULL,
      kind TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      account TEXT NOT NULL,
      account_type TEXT NOT NULL,
      identity TEXT NOT NULL,
      req_count INTEGER NOT NULL DEFAULT 0,
      err_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      cost_unknown_count INTEGER NOT NULL DEFAULT 0,
      questions INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour_ms, kind, provider, model, account, account_type, identity)
    )
  `;
});

export class LogDO extends Cloudflare.DurableObject<
  LogDO,
  {
    readonly countRequests: () => Call<number>;
  }
>()("LogDO") {}

export const layer = LogDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(migrateLogs);

      return {
        countRequests: Effect.fn("LogDO.countRequests")(function* () {
          const rows = yield* run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql<{ readonly count: number }>`SELECT count(*) AS count FROM requests`;
            }),
          );
          return rows[0]?.count ?? 0;
        }),
      };
    });
  }),
);
