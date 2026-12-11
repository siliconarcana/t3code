import { describe, expect, it } from "@effect/vitest";

import { renderIrisPrometheusMetrics } from "./metrics.ts";

describe("renderIrisPrometheusMetrics", () => {
  it("renders Prometheus exposition metrics for accounts, runway, spend, and backups", () => {
    const text = renderIrisPrometheusMetrics({
      stage: "prod",
      domain: "iris.ainslies.us",
      nowMs: 1_800_003_600_000,
      totalLoggedRequests: 150,
      snapshot: {
        version: 2,
        capturedAt: 1_800_003_600_000,
        inflightTotal: 2,
        accounts: [
          {
            id: "a1",
            name: "claude-1@ainslies.us",
            provider: "anthropic",
            type: "oauth",
            priority: 1,
            state: "live",
            disabled: false,
            pinned: false,
            inflight: 2,
            windows: [
              { key: "5h", utilization: 0.42, hasData: true },
              { key: "7d", utilization: 0.71, hasData: true },
            ],
            resetCredits: { weekly: 2, usableNow: 1, fable: 1, checkedAt: 1_800_003_600_000 },
            health: { state: "ok" },
          },
          {
            id: "a2",
            name: "claude-4@ainslies.us",
            provider: "anthropic",
            type: "oauth",
            priority: 4,
            state: "reauthentication_required",
            disabled: false,
            pinned: false,
            inflight: 0,
            windows: [],
            health: { state: "reauthentication_required" },
          },
        ],
        routes: [
          {
            kind: "model",
            fromModel: "glm-5.3",
            toModel: "z-ai/glm-5.3",
            provider: "openrouter",
            updatedAt: 1_800_000_000_000,
          },
        ],
        egressPolicy: {
          providers: {
            anthropic: "fly-relay",
            openai_codex: "fly-relay",
            openai_api: "direct",
            openrouter: "direct",
            antigravity: "fly-relay",
          },
          updatedAt: 1_800_003_600_000,
        },
        fleetRunway: {
          workloadRatePerHour: 0.08,
          fableRatePerHour: 0.02,
          spendRateUsdPerHour: 1.5,
          apiSpendRateUsdPerHour: 0.2,
          fleet: { exhaustsAt: 1_800_021_600_000, hoursRemaining: 5, exhausted: false },
          fable: { hoursRemaining: 12, exhausted: false },
          api: { exhausted: false },
          computedAt: 1_800_003_600_000,
        },
        activeLogins: [],
        connectedEnvironments: [],
      },
      providerRollup24h: {
        fromMs: 1_799_917_200_000,
        toMs: 1_800_003_600_000,
        groupBy: "provider",
        bucket: "total",
        rows: [
          {
            bucketMs: 1_799_917_200_000,
            groupKey: "anthropic",
            reqCount: 120,
            errCount: 1,
            inputTokens: 50000,
            outputTokens: 8000,
            cacheReadTokens: 400000,
            cacheCreationTokens: 12000,
            costUsd: 6.4,
            costUnknownCount: 0,
            questions: 0,
          },
        ],
        totals: {
          reqCount: 120,
          errCount: 1,
          inputTokens: 50000,
          outputTokens: 8000,
          cacheReadTokens: 400000,
          cacheCreationTokens: 12000,
          costUsd: 6.4,
          costUnknownCount: 0,
          questions: 0,
        },
      },
      accountRollup24h: {
        fromMs: 1_799_917_200_000,
        toMs: 1_800_003_600_000,
        groupBy: "account",
        bucket: "total",
        rows: [
          {
            bucketMs: 1_799_917_200_000,
            groupKey: "claude-1@ainslies.us",
            reqCount: 120,
            errCount: 1,
            inputTokens: 50000,
            outputTokens: 8000,
            cacheReadTokens: 400000,
            cacheCreationTokens: 12000,
            costUsd: 6.4,
            costUnknownCount: 0,
            questions: 0,
          },
        ],
        totals: {
          reqCount: 120,
          errCount: 1,
          inputTokens: 50000,
          outputTokens: 8000,
          cacheReadTokens: 400000,
          cacheCreationTokens: 12000,
          costUsd: 6.4,
          costUnknownCount: 0,
          questions: 0,
        },
      },
      backups: [
        {
          key: "backups/gateway-1.json",
          schemaVersion: 1,
          keyVersion: 1,
          createdAt: 1_800_000_000_000,
          sizeBytes: 24800,
          accountCount: 2,
          routeCount: 1,
          reason: "manual",
        },
      ],
    });

    expect(text).toContain('iris_up{stage="prod",domain="iris.ainslies.us"} 1');
    expect(text).toContain(
      'iris_account_reauth_required{stage="prod",domain="iris.ainslies.us",account="claude-4@ainslies.us",provider="anthropic",type="oauth"} 1',
    );
    expect(text).toContain(
      'iris_account_utilization{stage="prod",domain="iris.ainslies.us",account="claude-1@ainslies.us",provider="anthropic",type="oauth",window="5h"} 0.42',
    );
    expect(text).toContain(
      'iris_fleet_runway_hours{stage="prod",domain="iris.ainslies.us",scope="fleet"} 5',
    );
    expect(text).toContain('iris_backup_age_seconds{stage="prod",domain="iris.ainslies.us"} 3600');
  });
});
