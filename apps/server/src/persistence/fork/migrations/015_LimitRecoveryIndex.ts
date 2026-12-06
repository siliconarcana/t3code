import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { LIMIT_RECOVERY_AUTO_RESUME_CONDITION } from "../limitRecoveryIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_limit_recovery_idx
      ON orchestration_v2_projection_threads(thread_id)
      WHERE deleted_at IS NULL AND ${LIMIT_RECOVERY_AUTO_RESUME_CONDITION}
  `);
});
