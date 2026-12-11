import { describe, expect, it } from "@effect/vitest";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";

import { projectSnapshotToV1Status } from "./v1.ts";

const TS = 1_765_465_200_000;

describe("@lathe/iris compat/v1", () => {
  it("projects GatewaySnapshot onto legacy modelproxy /api/status shape", () => {
    const snapshot: GatewaySnapshot = {
      version: 2,
      capturedAt: TS,
      inflightTotal: 1,
      accounts: [
        {
          id: "acc-1",
          name: "claude-1",
          provider: "anthropic",
          type: "oauth",
          priority: 1,
          state: "live",
          disabled: false,
          pinned: false,
          inflight: 1,
          windows: [
            { key: "5h", utilization: 0.45, hasData: true, resetsAt: TS + 3_600_000 },
            { key: "7d", utilization: 0.2, hasData: true, resetsAt: TS + 86_400_000 },
          ],
          resetCredits: { weekly: 2, usableNow: 1, fable: 1 },
          health: { state: "ok" },
        },
        {
          id: "acc-2",
          name: "codex-1",
          provider: "openai_codex",
          type: "oauth",
          priority: 2,
          state: "ready",
          disabled: false,
          pinned: false,
          inflight: 0,
          windows: [{ key: "5h", utilization: 0.1, hasData: true }],
          purchasedCredits: 500,
          health: { state: "ok" },
        },
      ],
      routes: [
        {
          kind: "codex",
          fromModel: "gpt-5.4",
          toModel: "openai/gpt-5.4",
          provider: "openrouter",
          updatedAt: TS,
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
        updatedAt: TS,
      },
      fleetRunway: {
        workloadRatePerHour: 0.1,
        fableRatePerHour: 0,
        spendRateUsdPerHour: 0,
        apiSpendRateUsdPerHour: 0,
        fleet: { exhaustsAt: TS + 10_800_000, hoursRemaining: 3, exhausted: false },
        fable: { exhausted: false },
        api: { exhausted: false },
        computedAt: TS,
      },
      activeLogins: [],
      connectedEnvironments: [],
    };

    const v1 = projectSnapshotToV1Status(snapshot);
    expect(v1.current).toBe("claude-1");
    expect(v1.inflightTotal).toBe(1);
    expect(v1.forecast.fleet.kind).toBe("at");
    expect(v1.accounts).toHaveLength(2);
    expect(v1.accounts[0]?.provider).toBe("anthropic");
    expect(v1.accounts[0]?.resetCredits?.weekly).toBe(2);
    expect(v1.accounts[1]?.provider).toBe("openai");
    expect(v1.accounts[1]?.credits).toBe(true);
    expect(v1.routes[0]).toEqual({
      kind: "codex",
      from: "gpt-5.4",
      to: "openai/gpt-5.4",
      provider: "openrouter",
    });
  });
});
