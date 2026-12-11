import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type { LogEntrySummary } from "@lathe/iris-contract/events";
import type { SpendRollupQuery, SpendRollupResponse } from "@lathe/iris-contract/spend";
import type * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as LogStore from "./LogStore.ts";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export class LogDO extends Cloudflare.DurableObject<
  LogDO,
  {
    readonly appendRequest: (entry: LogStore.RequestLogInput) => Call<void>;
    readonly appendQuotaObservation: (obs: LogStore.QuotaObservationInput) => Call<void>;
    readonly querySpendRollups: (query: SpendRollupQuery) => Call<SpendRollupResponse>;
    readonly listRecentRequests: (
      query?: LogStore.RecentRequestsQuery,
    ) => Call<ReadonlyArray<LogEntrySummary>>;
    readonly countRequests: () => Call<number>;
    readonly pruneOlderThan: (cutoffMs: number) => Call<number>;
    readonly importSpendRollupsBatch: (input: {
      readonly batchId: string;
      readonly rows: ReadonlyArray<LogStore.SpendRollupImportRow>;
    }) => Call<{
      readonly batchId: string;
      readonly applied: boolean;
      readonly rowsUpserted: number;
    }>;
    readonly importHistoricalRequestsBatch: (
      rows: ReadonlyArray<LogStore.RequestLogInput>,
    ) => Call<{ readonly insertedCount: number; readonly totalCount: number }>;
    readonly backfillUnknownCosts: () => Call<{
      readonly rollupsUpdated: number;
      readonly requestsUpdated: number;
      readonly addedUsd: number;
    }>;
  }
>()("LogDO") {}

export const layer = LogDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(LogStore.migrate);

      return {
        appendRequest: Effect.fn("LogDO.appendRequest")(function* (
          entry: LogStore.RequestLogInput,
        ) {
          yield* run(LogStore.appendRequest(entry));
        }),
        appendQuotaObservation: Effect.fn("LogDO.appendQuotaObservation")(function* (
          obs: LogStore.QuotaObservationInput,
        ) {
          yield* run(LogStore.appendQuotaObservation(obs));
        }),
        querySpendRollups: Effect.fn("LogDO.querySpendRollups")(function* (
          query: SpendRollupQuery,
        ) {
          return yield* run(LogStore.querySpendRollups(query));
        }),
        listRecentRequests: Effect.fn("LogDO.listRecentRequests")(function* (
          query?: LogStore.RecentRequestsQuery,
        ) {
          return yield* run(LogStore.listRecentRequests(query));
        }),
        countRequests: Effect.fn("LogDO.countRequests")(function* () {
          return yield* run(LogStore.countRequests);
        }),
        pruneOlderThan: Effect.fn("LogDO.pruneOlderThan")(function* (cutoffMs: number) {
          return yield* run(LogStore.pruneOlderThan(cutoffMs));
        }),
        importSpendRollupsBatch: Effect.fn("LogDO.importSpendRollupsBatch")(function* (input: {
          readonly batchId: string;
          readonly rows: ReadonlyArray<LogStore.SpendRollupImportRow>;
        }) {
          const nowMs = yield* Clock.currentTimeMillis;
          return yield* run(
            LogStore.importSpendRollupsBatch({
              batchId: input.batchId,
              importedAtMs: nowMs,
              rows: input.rows,
            }),
          );
        }),
        importHistoricalRequestsBatch: Effect.fn("LogDO.importHistoricalRequestsBatch")(function* (
          rows: ReadonlyArray<LogStore.RequestLogInput>,
        ) {
          return yield* run(LogStore.importHistoricalRequestsBatch(rows));
        }),
        backfillUnknownCosts: Effect.fn("LogDO.backfillUnknownCosts")(function* () {
          return yield* run(LogStore.backfillUnknownCosts());
        }),
      };
    });
  }),
);
