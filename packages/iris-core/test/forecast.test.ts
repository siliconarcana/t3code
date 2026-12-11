import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  createTracker,
  HORIZON_MS,
  HOUR_MS,
  KIND_AT,
  KIND_BEYOND_HORIZON,
  KIND_IDLE,
  KIND_UNKNOWN,
  simulate,
  WINDOW_5H,
} from "../src/forecast/index.ts";

const RunwayGoldenSchema = Schema.Struct({
  kind: Schema.String,
  at: Schema.optional(Schema.String),
});

const ForecastGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    t0: Schema.String,
    now: Schema.String,
    forecast: Schema.Struct({
      workloadRatePerHour: Schema.Number,
      fableRatePerHour: Schema.Number,
      spendRateUsdPerHour: Schema.Number,
      apiSpendRateUsdPerHour: Schema.Number,
      fleet: RunwayGoldenSchema,
      fable: RunwayGoldenSchema,
      api: RunwayGoldenSchema,
    }),
    accounts: Schema.Record(
      Schema.String,
      Schema.Struct({
        spendRateUsdPerHour: Schema.optional(Schema.Number),
        windows: Schema.optional(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              ratePerHour: Schema.Number,
              runway: RunwayGoldenSchema,
            }),
          ),
        ),
      }),
    ),
  }),
);

const decodeForecastGolden = Schema.decodeUnknownEffect(ForecastGoldenSchema);

const loadForecastGolden = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
  const raw = yield* fs.readFileString(path.join(goldenDir, "forecast.json"));
  return yield* decodeForecastGolden(raw);
});

const expectRunwayMatches = (
  got: { readonly kind: string; readonly atMs?: number | undefined },
  expected: { readonly kind: string; readonly at?: string | undefined },
  label: string,
) => {
  expect(got.kind, `${label}.kind`).toBe(expected.kind);
  if (expected.at === undefined) {
    expect(got.atMs, `${label}.atMs`).toBeUndefined();
  } else {
    const expectedMs = DateTime.toEpochMillis(DateTime.makeUnsafe(expected.at));
    expect(got.atMs, `${label}.atMs`).toBe(expectedMs);
  }
};

describe("forecast", () => {
  it.effect("matches 100% of forecast.json golden cases", () =>
    Effect.gen(function* () {
      const golden = yield* loadForecastGolden;

      const t0Ms = DateTime.toEpochMillis(DateTime.makeUnsafe(golden.t0));
      const nowMs = DateTime.toEpochMillis(DateTime.makeUnsafe(golden.now));
      const minuteMs = 60_000;

      const tr = createTracker();
      tr.observe("sub-a", WINDOW_5H, 0.2, t0Ms);
      tr.observe("sub-a", WINDOW_5H, 0.4, t0Ms + 30 * minuteMs);
      tr.observe("sub-a", WINDOW_5H, 0.6, t0Ms + 60 * minuteMs);
      tr.observeSpend("api-1", 2.0, t0Ms);
      tr.observeSpend("api-1", 2.0, t0Ms + 30 * minuteMs);
      tr.observeSpend("api-1", 2.0, t0Ms + 60 * minuteMs);

      const snap = tr.snapshot({
        nowMs,
        threshold: 0.9,
        fableThreshold: 0.85,
        apiProvider: "anthropic",
        apiCapUsd: 20.0,
        spendWindow: "day",
        totalSpendUsd: 6.0,
        accounts: [
          {
            name: "sub-a",
            provider: "anthropic",
            subscription: true,
            enabled: true,
            windows: {
              [WINDOW_5H]: { util: 0.6, resetMs: nowMs + 4 * HOUR_MS },
            },
          },
          {
            name: "sub-b",
            provider: "anthropic",
            subscription: true,
            enabled: true,
            windows: {
              [WINDOW_5H]: { util: 0.1, resetMs: nowMs + 4 * HOUR_MS },
            },
          },
          {
            name: "api-1",
            provider: "anthropic",
            subscription: false,
            enabled: true,
          },
        ],
      });

      expect(snap.workloadRatePerHour).toBeCloseTo(golden.forecast.workloadRatePerHour, 12);
      expect(snap.fableRatePerHour).toBeCloseTo(golden.forecast.fableRatePerHour, 12);
      expect(snap.spendRateUsdPerHour).toBeCloseTo(golden.forecast.spendRateUsdPerHour, 12);
      expect(snap.apiSpendRateUsdPerHour).toBeCloseTo(golden.forecast.apiSpendRateUsdPerHour, 12);
      expectRunwayMatches(snap.fleet, golden.forecast.fleet, "fleet");
      expectRunwayMatches(snap.fable, golden.forecast.fable, "fable");
      expectRunwayMatches(snap.api, golden.forecast.api, "api");

      expect(Object.keys(snap.accounts).sort()).toEqual(Object.keys(golden.accounts).sort());
      for (const [acctName, expectedAcct] of Object.entries(golden.accounts)) {
        const gotAcct = snap.accounts[acctName]!;
        if (expectedAcct.spendRateUsdPerHour !== undefined) {
          expect(gotAcct.spendRateUsdPerHour).toBeCloseTo(expectedAcct.spendRateUsdPerHour, 12);
        } else {
          expect(gotAcct.spendRateUsdPerHour).toBeUndefined();
        }
        if (expectedAcct.windows !== undefined) {
          expect(Object.keys(gotAcct.windows ?? {}).sort()).toEqual(
            Object.keys(expectedAcct.windows).sort(),
          );
          for (const [winKey, expectedWin] of Object.entries(expectedAcct.windows)) {
            const gotWin = gotAcct.windows![winKey]!;
            expect(gotWin.ratePerHour).toBeCloseTo(expectedWin.ratePerHour, 12);
            expectRunwayMatches(gotWin.runway, expectedWin.runway, `${acctName}.${winKey}`);
          }
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("handles simulator refill cadence, negative-delta re-anchor, and persist throttling", () => {
    const t0Ms = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-07-10T12:00:00Z"));
    expect(simulate(t0Ms, 0.9, [], 5 * HOUR_MS, HORIZON_MS).kind).toBe(KIND_UNKNOWN);
    expect(simulate(t0Ms, 0.9, [{ headroom: 0.5, rate: 0 }], 5 * HOUR_MS, HORIZON_MS).kind).toBe(
      KIND_IDLE,
    );
    expect(
      simulate(
        t0Ms,
        0.9,
        [{ headroom: 0.9, rate: 0.05, resetMs: t0Ms + HOUR_MS }],
        5 * HOUR_MS,
        HORIZON_MS,
      ).kind,
    ).toBe(KIND_BEYOND_HORIZON);

    const refilled = simulate(
      t0Ms,
      0.9,
      [{ headroom: 0.2, rate: 0.2, resetMs: t0Ms + 30 * 60_000 }],
      5 * HOUR_MS,
      HORIZON_MS,
    );
    expect(refilled.kind).toBe(KIND_AT);
    expect(Math.abs((refilled.atMs ?? 0) - (t0Ms + 4.5 * HOUR_MS))).toBeLessThanOrEqual(1);

    const tr = createTracker();
    expect(tr.observe("a", WINDOW_5H, 0.8, t0Ms)).toBe(true);
    expect(tr.observe("a", WINDOW_5H, 0.85, t0Ms + 500)).toBe(false);
    expect(tr.rateFor("a", WINDOW_5H)).toBe(0);
    expect(tr.observe("a", WINDOW_5H, 0.05, t0Ms + 60_000)).toBe(true);
    expect(tr.rateFor("a", WINDOW_5H)).toBe(0);
    expect(tr.observe("a", WINDOW_5H, 0.06, t0Ms + 70_000)).toBe(false);
    expect(tr.rateFor("a", WINDOW_5H)).toBeGreaterThan(0);
  });
});
