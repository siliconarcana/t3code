import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@lathe/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../../Migrations.ts";
import { runForkMigrations } from "../ForkMigrations.ts";
import { LIMIT_RECOVERY_AUTO_RESUME_CONDITION } from "../limitRecoveryIndex.ts";

const insertThread = (threadId: string, payload: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      )
      VALUES (
        ${threadId}, 'project-1', 'Thread', 'codex', 'full-access', 'default',
        '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z', ${payload}
      )
    `;
  });

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("015_LimitRecoveryIndex", (it) => {
  it.effect("keeps a thread with a malformed payload migratable and writable", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* insertThread("malformed-before", "{not json");
      yield* runForkMigrations();
      yield* insertThread("malformed-after", "{not json");
      yield* insertThread("recovering", '{"limitRecovery":{"autoResume":true}}');

      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND ${sql.literal(LIMIT_RECOVERY_AUTO_RESUME_CONDITION)}
      `;
      assert.deepEqual(
        rows.map((row) => row.thread_id),
        ["recovering"],
      );
    }),
  );

  it.effect("reads the limit recovery wake time from the partial index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN
          SELECT json_extract(payload_json, '$.limitRecovery.resetAt') AS reset_at,
            json_extract(payload_json, '$.snoozedUntil') AS snoozed_until
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND ${LIMIT_RECOVERY_AUTO_RESUME_CONDITION}`,
      );
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_threads_limit_recovery_idx"),
        ),
        `Expected the limit recovery index, got: ${JSON.stringify(plan)}`,
      );
    }),
  );
});
