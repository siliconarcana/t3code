import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * SQLite uses a partial or expression index only when the query spells the same predicate, so
 * each predicate here is copied exactly into its query. json_valid keeps a malformed payload
 * writable. The `lathe_` prefix keeps the names clear of indexes upstream adds later.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // No new turn_items index: building one scans the whole table, which took 82s on a 23 GB
  // database, so its queries use the existing indexes instead.
  // Recovery kinds "runtime" and "restart-continuations".
  yield* sql`
    CREATE INDEX IF NOT EXISTS lathe_provider_sessions_live_idx
    ON orchestration_v2_projection_provider_sessions(thread_id)
    WHERE status NOT IN ('stopped', 'error')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS lathe_provider_sessions_error_extensions_idx
    ON orchestration_v2_projection_provider_sessions(provider_session_id)
    WHERE status = 'error' AND CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.extensionStatuses') > 0
      ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS lathe_provider_threads_active_idx
    ON orchestration_v2_projection_provider_threads(thread_id)
    WHERE status = 'active'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS lathe_subagents_native_live_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE origin = 'provider_native' AND status IN ('pending', 'running', 'waiting')
  `;
  // ProjectionStore.getLimitRecoveryWakeAt.
  yield* sql`
    CREATE INDEX IF NOT EXISTS lathe_threads_limit_auto_resume_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL AND CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.limitRecovery.autoResume') = 1
      ELSE 0 END
  `;
  // ProjectionStore.getThreadWorktreePaths: covering, so no payload is read.
  yield* sql`
    CREATE INDEX IF NOT EXISTS lathe_threads_live_worktree_path_idx
    ON orchestration_v2_projection_threads(
      thread_id,
      archived_at,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
  `;
  // Worktree reads guard removal, so a malformed payload must still fail them; this finds one cheaply.
  yield* sql`
    CREATE INDEX IF NOT EXISTS lathe_threads_malformed_payload_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE json_valid(payload_json) = 0
  `;
  // LegacyV1ThreadImporter.reconcileShells: imported threads that miss a later field.
  yield* sql`
    CREATE INDEX IF NOT EXISTS lathe_threads_legacy_repair_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN
      json_type(payload_json, '$.pinnedAt') IS NULL
      OR json_type(payload_json, '$.pinOrderKey') IS NULL
      OR json_type(payload_json, '$.snoozedUntil') IS NULL
      OR json_type(payload_json, '$.snoozedAt') IS NULL
      OR json_type(payload_json, '$.unsettledAt') IS NULL
      OR json_type(payload_json, '$.linkedPullRequest') IS NULL
      OR json_type(payload_json, '$.pullRequests') IS NULL
      OR json_type(payload_json, '$.branchPullRequest') IS NULL
      OR json_type(payload_json, '$.activeOrderKey') IS NULL
      ELSE 0 END
  `;
});
