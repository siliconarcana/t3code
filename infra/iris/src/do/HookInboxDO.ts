import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

const migrateHookInbox = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS held_hooks (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      received_at TEXT NOT NULL,
      method TEXT NOT NULL,
      raw_hook_id TEXT NOT NULL,
      raw_token TEXT NOT NULL,
      hook_key TEXT NOT NULL,
      query TEXT NOT NULL,
      headers TEXT NOT NULL,
      body BLOB NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS held_hooks_hook ON held_hooks (hook_key)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS held_hooks_target (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      base_url TEXT NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0
    )
  `;
});

export class HookInboxDO extends Cloudflare.DurableObject<
  HookInboxDO,
  {
    readonly pendingCount: () => Call<number>;
    readonly clear: () => Call<void>;
  }
>()("HookInboxDO") {}

export const layer = HookInboxDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(migrateHookInbox);

      return {
        pendingCount: Effect.fn("HookInboxDO.pendingCount")(function* () {
          const rows = yield* run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql<{ readonly count: number }>`
                SELECT count(*) AS count FROM held_hooks
              `;
            }),
          );
          return rows[0]?.count ?? 0;
        }),
        clear: Effect.fn("HookInboxDO.clear")(function* () {
          yield* run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`DELETE FROM held_hooks`;
              yield* sql`DELETE FROM held_hooks_target`;
            }),
          );
          yield* state.storage.deleteAlarm();
        }),
      };
    });
  }),
);
