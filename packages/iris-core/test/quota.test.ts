import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  classifyQuota429,
  fableUtilizationAt,
  governingUtilization,
  modelFamily,
  normalizeFamily,
  parseAntigravityModelsQuota,
  parseAntigravityQuotaSummary,
  parseCodexQuotaHeaders,
  parseQuotaHeaders,
  sharedUtilizationAt,
  snapshotToQuotaState,
} from "../src/quota/index.ts";

const GO_ZERO_TIME = "0001-01-01T00:00:00Z";

const QuotaGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    modelFamilies: Schema.Record(Schema.String, Schema.String),
    parseAndClassify: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        headers: Schema.Record(Schema.String, Schema.String),
        snapshot: Schema.Struct({
          Status: Schema.String,
          Windows: Schema.Record(
            Schema.String,
            Schema.Struct({
              Key: Schema.String,
              Status: Schema.String,
              Utilization: Schema.Number,
              HasUtil: Schema.Boolean,
              ResetAt: Schema.String,
            }),
          ),
        }),
        classifyKind: Schema.String,
        classifyRetryAfterSeconds: Schema.Number,
      }),
    ),
  }),
);

const decodeQuotaGolden = Schema.decodeUnknownEffect(QuotaGoldenSchema);

const loadQuotaGolden = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
  const raw = yield* fs.readFileString(path.join(goldenDir, "quota.json"));
  return yield* decodeQuotaGolden(raw);
});

describe("quota", () => {
  it.effect("matches 100% of quota.json golden cases", () =>
    Effect.gen(function* () {
      const golden = yield* loadQuotaGolden;

      for (const [model, expectedFamily] of Object.entries(golden.modelFamilies)) {
        expect(modelFamily(model), `modelFamily:${model}`).toBe(expectedFamily);
      }

      for (const tc of golden.parseAndClassify) {
        const snap = parseQuotaHeaders(tc.headers);
        expect(snap.status, `status:${tc.name}`).toBe(tc.snapshot.Status);
        expect(Object.keys(snap.windows).sort(), `windowKeys:${tc.name}`).toEqual(
          Object.keys(tc.snapshot.Windows).sort(),
        );

        for (const [winKey, expectedWin] of Object.entries(tc.snapshot.Windows)) {
          const got = snap.windows[winKey];
          expect(got, `window:${tc.name}:${winKey}`).toBeDefined();
          expect(got!.key).toBe(expectedWin.Key);
          expect(got!.status).toBe(expectedWin.Status);
          expect(got!.utilization).toBeCloseTo(expectedWin.Utilization, 12);
          expect(got!.hasUtil).toBe(expectedWin.HasUtil);
          if (expectedWin.ResetAt === GO_ZERO_TIME) {
            expect(got!.resetAtMs).toBeUndefined();
          } else {
            const expectedMs = DateTime.toEpochMillis(DateTime.makeUnsafe(expectedWin.ResetAt));
            expect(got!.resetAtMs, `resetAt:${tc.name}:${winKey}`).toBe(expectedMs);
          }
        }

        const classified = classifyQuota429(tc.headers);
        expect(classified.kind, `classifyKind:${tc.name}`).toBe(tc.classifyKind);
        expect(classified.retryAfterMs / 1000, `classifyRetry:${tc.name}`).toBe(
          tc.classifyRetryAfterSeconds,
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("handles governing utilization, Codex credits/headers, Antigravity quota, and window rollover", () => {
    expect(normalizeFamily("mythos")).toBe("fable");
    expect(normalizeFamily("novel-bucket")).toBe("novel-bucket");

    const nowMs = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-11T15:00:00Z"));
    const snap = parseQuotaHeaders({
      "anthropic-ratelimit-unified-5h-utilization": "30",
      "anthropic-ratelimit-unified-7d-utilization": "50",
      "anthropic-ratelimit-unified-7d-fable-utilization": "97",
      "anthropic-ratelimit-unified-7d-sonnet-utilization": "10",
    });
    expect(governingUtilization(snap, "claude-fable-5")).toEqual({ util: 0.97, ok: true });
    expect(governingUtilization(snap, "claude-sonnet-4-6")).toEqual({ util: 0.5, ok: true });

    const st = snapshotToQuotaState(snap, nowMs);
    expect(fableUtilizationAt(st, nowMs)).toEqual({ util: 0.97, ok: true });

    const rolledOver = sharedUtilizationAt(
      { util5h: 0.99, has5h: true, reset5hMs: nowMs - 1000, util7d: 0.2, has7d: true },
      nowMs,
    );
    expect(rolledOver).toEqual({ util: 0.2, ok: true });

    const codex = parseCodexQuotaHeaders(
      {
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-after-seconds": "1800",
        "x-codex-credits-has-credits": "true",
        "x-codex-credits-balance": "12.5",
      },
      nowMs,
    );
    expect(codex.observed).toBe(true);
    expect(codex.state.has5h).toBe(true);
    expect(codex.state.util5h).toBe(1);
    expect(codex.state.reset5hMs).toBe(nowMs + 1_800_000);
    expect(codex.state.credits).toBe(true);

    const agSummary = parseAntigravityQuotaSummary(
      '{"buckets":[{"bucketId":"gemini-pro","window":"5h","remainingFraction":0.4,"resetTime":"2026-12-11T19:00:00Z"},{"bucketId":"gemini-argon-1","window":"weekly","remainingFraction":0.25}]}',
    );
    expect(agSummary.ok).toBe(true);
    expect(agSummary.state.util5h).toBeCloseTo(0.6, 12);
    expect(agSummary.state.perModel?.["gemini-argon-1"]).toBeCloseTo(0.75, 12);

    const agModels = parseAntigravityModelsQuota(
      '{"models":{"gemini-4-neon":{"modelProvider":"MODEL_PROVIDER_GOOGLE","quotaInfo":{"remainingFraction":0.8,"resetTime":"2026-12-11T19:00:00Z"},"weeklyQuotaInfo":{"remainingFraction":0.5}}}}',
    );
    expect(agModels.ok).toBe(true);
    expect(agModels.state.util5h).toBeCloseTo(0.2, 12);
    expect(agModels.state.util7d).toBeCloseTo(0.5, 12);
  });
});
