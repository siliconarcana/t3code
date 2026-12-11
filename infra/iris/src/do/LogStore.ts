import type { LogEntrySummary } from "@lathe/iris-contract/events";
import type { AccountType, ProviderId } from "@lathe/iris-contract/status";
import type {
  SpendGroupBy,
  SpendRollupBucket,
  SpendRollupMetrics,
  SpendRollupQuery,
  SpendRollupResponse,
  SpendRollupRow,
} from "@lathe/iris-contract/spend";
import { estimateProviderListPriceUsd } from "@lathe/iris-core/billing";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface RequestLogInput {
  readonly id: string;
  readonly timestampMs: number;
  readonly kind: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly account: string;
  readonly accountType: AccountType;
  readonly identity: string;
  readonly environmentId?: string;
  readonly traceId?: string;
  readonly status: number;
  readonly latencyMs: number;
  readonly ttftMs?: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly costUsd?: number;
  readonly questions?: number;
  readonly error?: string;
}

export interface QuotaObservationInput {
  readonly atMs: number;
  readonly account: string;
  readonly window: string;
  readonly utilization: number;
  readonly resetAtMs?: number;
}

export interface RecentRequestsQuery {
  readonly limit?: number;
  readonly provider?: ProviderId;
  readonly account?: string;
  readonly identity?: string;
  readonly errorsOnly?: boolean;
}

export interface SpendRollupImportRow {
  readonly hourMs: number;
  readonly kind: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly account: string;
  readonly accountType: AccountType;
  readonly identity: string;
  readonly reqCount: number;
  readonly errCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly costUsd: number;
  readonly costUnknownCount: number;
  readonly questions: number;
}

export const migrate = Effect.gen(function* () {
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
  yield* sql`CREATE INDEX IF NOT EXISTS requests_at_idx ON requests (at DESC)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS quota_obs (
      at INTEGER NOT NULL,
      account TEXT NOT NULL,
      win TEXT NOT NULL,
      util REAL NOT NULL,
      reset_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS quota_obs_at_idx ON quota_obs (at DESC)`;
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
  yield* sql`
    CREATE TABLE IF NOT EXISTS import_batches (
      batch_id TEXT PRIMARY KEY,
      imported_at INTEGER NOT NULL
    )
  `;
});

export const appendRequest = Effect.fn("LogStore.appendRequest")(function* (
  entry: RequestLogInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const hourMs = Math.floor(entry.timestampMs / HOUR_MS) * HOUR_MS;
  const errCount = entry.status >= 400 || entry.error !== undefined ? 1 : 0;
  const costUsd = entry.costUsd ?? 0;
  const costUnknown = entry.costUsd === undefined ? 1 : 0;
  const questions = entry.questions ?? 0;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT OR REPLACE INTO requests (
          id, at, kind, provider, model, account, account_type, identity,
          environment_id, trace_id, status, latency_ms, ttft_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
          cost_usd, questions, error
        ) VALUES (
          ${entry.id}, ${entry.timestampMs}, ${entry.kind}, ${entry.provider},
          ${entry.model}, ${entry.account}, ${entry.accountType}, ${entry.identity},
          ${entry.environmentId ?? null}, ${entry.traceId ?? null}, ${entry.status},
          ${entry.latencyMs}, ${entry.ttftMs ?? null}, ${entry.inputTokens},
          ${entry.outputTokens}, ${entry.cacheReadTokens}, ${entry.cacheCreationTokens},
          ${entry.costUsd ?? null}, ${questions}, ${entry.error ?? null}
        )
      `;
      yield* sql`
        INSERT INTO spend_rollups_hourly (
          hour_ms, kind, provider, model, account, account_type, identity,
          req_count, err_count, input_tokens, output_tokens,
          cache_read_tokens, cache_creation_tokens, cost_usd,
          cost_unknown_count, questions
        ) VALUES (
          ${hourMs}, ${entry.kind}, ${entry.provider}, ${entry.model},
          ${entry.account}, ${entry.accountType}, ${entry.identity},
          1, ${errCount}, ${entry.inputTokens}, ${entry.outputTokens},
          ${entry.cacheReadTokens}, ${entry.cacheCreationTokens}, ${costUsd},
          ${costUnknown}, ${questions}
        )
        ON CONFLICT (hour_ms, kind, provider, model, account, account_type, identity)
        DO UPDATE SET
          req_count = req_count + 1,
          err_count = err_count + excluded.err_count,
          input_tokens = input_tokens + excluded.input_tokens,
          output_tokens = output_tokens + excluded.output_tokens,
          cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
          cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
          cost_usd = cost_usd + excluded.cost_usd,
          cost_unknown_count = cost_unknown_count + excluded.cost_unknown_count,
          questions = questions + excluded.questions
      `;
    }),
  );
});

export const appendQuotaObservation = Effect.fn("LogStore.appendQuotaObservation")(function* (
  obs: QuotaObservationInput,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO quota_obs (at, account, win, util, reset_at)
    VALUES (${obs.atMs}, ${obs.account}, ${obs.window}, ${obs.utilization}, ${obs.resetAtMs ?? null})
  `;
});

interface RollupHourlyRow {
  readonly hour_ms: number;
  readonly kind: string;
  readonly provider: string;
  readonly model: string;
  readonly account: string;
  readonly account_type: string;
  readonly identity: string;
  readonly req_count: number;
  readonly err_count: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_creation_tokens: number;
  readonly cost_usd: number;
  readonly cost_unknown_count: number;
  readonly questions: number;
}

function groupValue(row: RollupHourlyRow, groupBy: SpendGroupBy): string {
  switch (groupBy) {
    case "provider":
      return row.provider;
    case "model":
      return row.model;
    case "account":
      return row.account;
    case "account_type":
      return row.account_type;
    case "identity":
      return row.identity;
    case "kind":
      return row.kind;
  }
}

export const querySpendRollups = Effect.fn("LogStore.querySpendRollups")(function* (
  query: SpendRollupQuery,
) {
  const sql = yield* SqlClient.SqlClient;
  const bucket: SpendRollupBucket = query.bucket ?? "total";
  const fromHour = Math.floor(query.fromMs / HOUR_MS) * HOUR_MS;
  const toHour = Math.floor(query.toMs / HOUR_MS) * HOUR_MS;

  const rawRows = yield* sql<RollupHourlyRow>`
    SELECT hour_ms, kind, provider, model, account, account_type, identity,
           req_count, err_count, input_tokens, output_tokens,
           cache_read_tokens, cache_creation_tokens, cost_usd,
           cost_unknown_count, questions
    FROM spend_rollups_hourly
    WHERE hour_ms >= ${fromHour}
      AND hour_ms <= ${toHour}
      ${query.provider !== undefined ? sql`AND provider = ${query.provider}` : sql``}
      ${query.model !== undefined ? sql`AND model = ${query.model}` : sql``}
      ${query.account !== undefined ? sql`AND account = ${query.account}` : sql``}
      ${query.accountType !== undefined ? sql`AND account_type = ${query.accountType}` : sql``}
      ${query.identity !== undefined ? sql`AND identity = ${query.identity}` : sql``}
    ORDER BY hour_ms ASC
  `;

  interface MutableMetrics {
    bucketMs: number | undefined;
    groupKey: string;
    reqCount: number;
    errCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    costUsd: number;
    costUnknownCount: number;
    questions: number;
  }

  const totals: MutableMetrics = {
    bucketMs: undefined,
    groupKey: "total",
    reqCount: 0,
    errCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    costUnknownCount: 0,
    questions: 0,
  };
  const grouped = new Map<string, MutableMetrics>();

  for (const row of rawRows) {
    const key = groupValue(row, query.groupBy);
    const bucketMs =
      bucket === "hour"
        ? row.hour_ms
        : bucket === "day"
          ? Math.floor(row.hour_ms / DAY_MS) * DAY_MS
          : undefined;
    const mapKey = bucketMs === undefined ? key : `${bucketMs}:${key}`;
    let acc = grouped.get(mapKey);
    if (!acc) {
      acc = {
        bucketMs,
        groupKey: key,
        reqCount: 0,
        errCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUsd: 0,
        costUnknownCount: 0,
        questions: 0,
      };
      grouped.set(mapKey, acc);
    }

    acc.reqCount += row.req_count;
    acc.errCount += row.err_count;
    acc.inputTokens += row.input_tokens;
    acc.outputTokens += row.output_tokens;
    acc.cacheReadTokens += row.cache_read_tokens;
    acc.cacheCreationTokens += row.cache_creation_tokens;
    acc.costUsd += row.cost_usd;
    acc.costUnknownCount += row.cost_unknown_count;
    acc.questions += row.questions;

    totals.reqCount += row.req_count;
    totals.errCount += row.err_count;
    totals.inputTokens += row.input_tokens;
    totals.outputTokens += row.output_tokens;
    totals.cacheReadTokens += row.cache_read_tokens;
    totals.cacheCreationTokens += row.cache_creation_tokens;
    totals.costUsd += row.cost_usd;
    totals.costUnknownCount += row.cost_unknown_count;
    totals.questions += row.questions;
  }

  const rows: Array<SpendRollupRow> = [...grouped.values()].map((item) => ({
    ...(item.bucketMs !== undefined ? { bucketMs: item.bucketMs } : {}),
    groupKey: item.groupKey,
    reqCount: item.reqCount,
    errCount: item.errCount,
    inputTokens: item.inputTokens,
    outputTokens: item.outputTokens,
    cacheReadTokens: item.cacheReadTokens,
    cacheCreationTokens: item.cacheCreationTokens,
    costUsd: item.costUsd,
    costUnknownCount: item.costUnknownCount,
    questions: item.questions,
  }));

  const responseTotals: SpendRollupMetrics = {
    reqCount: totals.reqCount,
    errCount: totals.errCount,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheCreationTokens: totals.cacheCreationTokens,
    costUsd: totals.costUsd,
    costUnknownCount: totals.costUnknownCount,
    questions: totals.questions,
  };

  const response: SpendRollupResponse = {
    fromMs: query.fromMs,
    toMs: query.toMs,
    groupBy: query.groupBy,
    bucket,
    rows,
    totals: responseTotals,
  };
  return response;
});

interface RequestRow {
  readonly id: string;
  readonly at: number;
  readonly kind: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly account: string;
  readonly identity: string;
  readonly environment_id: string | null;
  readonly trace_id: string | null;
  readonly status: number;
  readonly latency_ms: number;
  readonly ttft_ms: number | null;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_creation_tokens: number;
  readonly cost_usd: number | null;
  readonly error: string | null;
}

export const listRecentRequests = Effect.fn("LogStore.listRecentRequests")(function* (
  query: RecentRequestsQuery = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 1_000);
  const rows = yield* sql<RequestRow>`
    SELECT id, at, kind, provider, model, account, identity, environment_id, trace_id,
           status, latency_ms, ttft_ms, input_tokens, output_tokens,
           cache_read_tokens, cache_creation_tokens, cost_usd, error
    FROM requests
    WHERE 1 = 1
      ${query.provider !== undefined ? sql`AND provider = ${query.provider}` : sql``}
      ${query.account !== undefined ? sql`AND account = ${query.account}` : sql``}
      ${query.identity !== undefined ? sql`AND identity = ${query.identity}` : sql``}
      ${query.errorsOnly ? sql`AND (status >= 400 OR error IS NOT NULL)` : sql``}
    ORDER BY at DESC
    LIMIT ${limit}
  `;

  return rows.map((row): LogEntrySummary => ({
    id: row.id,
    timestampMs: row.at,
    kind: row.kind,
    provider: row.provider,
    model: row.model,
    account: row.account,
    ...(row.identity ? { identity: row.identity } : {}),
    ...(row.environment_id !== null ? { environmentId: row.environment_id } : {}),
    status: row.status,
    latencyMs: row.latency_ms,
    ...(row.ttft_ms !== null ? { ttftMs: row.ttft_ms } : {}),
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheCreationTokens: row.cache_creation_tokens,
    ...(row.cost_usd !== null ? { costUsd: row.cost_usd } : {}),
    ...(row.trace_id !== null ? { traceId: row.trace_id } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
  }));
});

export const countRequests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`SELECT count(*) AS count FROM requests`;
  return rows[0]?.count ?? 0;
});

export const pruneOlderThan = Effect.fn("LogStore.pruneOlderThan")(function* (cutoffMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const deletedRequests = yield* sql<{ readonly id: string }>`
    DELETE FROM requests WHERE at < ${cutoffMs} RETURNING id
  `;
  yield* sql`DELETE FROM quota_obs WHERE at < ${cutoffMs}`;
  return deletedRequests.length;
});

export const importSpendRollupsBatch = Effect.fn("LogStore.importSpendRollupsBatch")(
  function* (input: {
    readonly batchId: string;
    readonly importedAtMs: number;
    readonly rows: ReadonlyArray<SpendRollupImportRow>;
  }) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* sql<{ readonly batch_id: string }>`
        SELECT batch_id FROM import_batches WHERE batch_id = ${input.batchId}
      `;
        if (existing.length > 0) {
          return { batchId: input.batchId, applied: false, rowsUpserted: 0 };
        }

        yield* sql`
        INSERT INTO import_batches (batch_id, imported_at)
        VALUES (${input.batchId}, ${input.importedAtMs})
      `;

        for (const row of input.rows) {
          yield* sql`
          INSERT INTO spend_rollups_hourly (
            hour_ms, kind, provider, model, account, account_type, identity,
            req_count, err_count, input_tokens, output_tokens,
            cache_read_tokens, cache_creation_tokens, cost_usd,
            cost_unknown_count, questions
          ) VALUES (
            ${row.hourMs}, ${row.kind}, ${row.provider}, ${row.model},
            ${row.account}, ${row.accountType}, ${row.identity},
            ${row.reqCount}, ${row.errCount}, ${row.inputTokens}, ${row.outputTokens},
            ${row.cacheReadTokens}, ${row.cacheCreationTokens}, ${row.costUsd},
            ${row.costUnknownCount}, ${row.questions}
          )
          ON CONFLICT (hour_ms, kind, provider, model, account, account_type, identity)
          DO UPDATE SET
            req_count = req_count + excluded.req_count,
            err_count = err_count + excluded.err_count,
            input_tokens = input_tokens + excluded.input_tokens,
            output_tokens = output_tokens + excluded.output_tokens,
            cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
            cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
            cost_usd = cost_usd + excluded.cost_usd,
            cost_unknown_count = cost_unknown_count + excluded.cost_unknown_count,
            questions = questions + excluded.questions
        `;
        }

        return { batchId: input.batchId, applied: true, rowsUpserted: input.rows.length };
      }),
    );
  },
);

export const importHistoricalRequestsBatch = Effect.fn("LogStore.importHistoricalRequestsBatch")(
  function* (rows: ReadonlyArray<RequestLogInput>) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        let inserted = 0;
        for (const entry of rows) {
          const res = yield* sql<{ readonly id: string }>`
            INSERT OR IGNORE INTO requests (
              id, at, kind, provider, model, account, account_type, identity,
              environment_id, trace_id, status, latency_ms, ttft_ms,
              input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
              cost_usd, questions, error
            ) VALUES (
              ${entry.id}, ${entry.timestampMs}, ${entry.kind}, ${entry.provider},
              ${entry.model}, ${entry.account}, ${entry.accountType}, ${entry.identity},
              ${entry.environmentId ?? null}, ${entry.traceId ?? null}, ${entry.status},
              ${entry.latencyMs}, ${entry.ttftMs ?? null}, ${entry.inputTokens},
              ${entry.outputTokens}, ${entry.cacheReadTokens}, ${entry.cacheCreationTokens},
              ${entry.costUsd ?? null}, ${entry.questions ?? 0}, ${entry.error ?? null}
            )
            RETURNING id
          `;
          if (res.length > 0) inserted += 1;
        }
        return { insertedCount: inserted, totalCount: rows.length };
      }),
    );
  },
);

export const backfillUnknownCosts = Effect.fn("LogStore.backfillUnknownCosts")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rollupCandidates = yield* sql<RollupHourlyRow>`
        SELECT hour_ms, kind, provider, model, account, account_type, identity,
               req_count, err_count, input_tokens, output_tokens,
               cache_read_tokens, cache_creation_tokens, cost_usd,
               cost_unknown_count, questions
        FROM spend_rollups_hourly
        WHERE cost_usd = 0
          AND provider IN ('openai_codex', 'antigravity', 'openai_api')
          AND (input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_creation_tokens > 0)
      `;

      let rollupsUpdated = 0;
      let addedUsd = 0;
      for (const row of rollupCandidates) {
        const est = estimateProviderListPriceUsd(row.provider as ProviderId, row.model, {
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheCreationInputTokens: row.cache_creation_tokens,
          cacheCreation5m: 0,
          cacheCreation1h: 0,
          cacheReadInputTokens: row.cache_read_tokens,
        });
        if (!est.known || est.usd <= 0) continue;
        yield* sql`
          UPDATE spend_rollups_hourly
          SET cost_usd = ${est.usd}, cost_unknown_count = 0
          WHERE hour_ms = ${row.hour_ms}
            AND kind = ${row.kind}
            AND provider = ${row.provider}
            AND model = ${row.model}
            AND account = ${row.account}
            AND account_type = ${row.account_type}
            AND identity = ${row.identity}
        `;
        rollupsUpdated += 1;
        addedUsd += est.usd;
      }

      const requestCandidates = yield* sql<{
        readonly id: string;
        readonly provider: ProviderId;
        readonly model: string;
        readonly input_tokens: number;
        readonly output_tokens: number;
        readonly cache_read_tokens: number;
        readonly cache_creation_tokens: number;
      }>`
        SELECT id, provider, model, input_tokens, output_tokens,
               cache_read_tokens, cache_creation_tokens
        FROM requests
        WHERE (cost_usd IS NULL OR cost_usd = 0)
          AND provider IN ('openai_codex', 'antigravity', 'openai_api')
          AND (input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_creation_tokens > 0)
      `;

      let requestsUpdated = 0;
      for (const row of requestCandidates) {
        const est = estimateProviderListPriceUsd(row.provider, row.model, {
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheCreationInputTokens: row.cache_creation_tokens,
          cacheCreation5m: 0,
          cacheCreation1h: 0,
          cacheReadInputTokens: row.cache_read_tokens,
        });
        if (!est.known || est.usd <= 0) continue;
        yield* sql`
          UPDATE requests SET cost_usd = ${est.usd} WHERE id = ${row.id}
        `;
        requestsUpdated += 1;
      }

      return { rollupsUpdated, requestsUpdated, addedUsd };
    }),
  );
});
