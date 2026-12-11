import { describe, expect, it } from "@effect/vitest";
import type { GatewayDelta } from "@lathe/iris-contract/events";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";

import {
  applyIrisV2Delta,
  irisV2WebSocketUrl,
  projectIrisV2SnapshotToModelproxyStatus,
} from "./irisV2Api.ts";
import { mapModelproxyStatus } from "./modelproxyApi.ts";

const baseSnapshot: GatewaySnapshot = {
  version: 2,
  capturedAt: 1_800_000_000_000,
  inflightTotal: 1,
  accounts: [
    {
      id: "acct_1",
      name: "claude-1@ainslies.us",
      provider: "anthropic",
      type: "oauth",
      priority: 1,
      state: "live",
      disabled: false,
      pinned: true,
      inflight: 1,
      windows: [
        { key: "5h", utilization: 0.42, hasData: true, resetsAt: 1_800_003_600_000 },
        { key: "7d", utilization: 0.65, hasData: true, resetsAt: 1_800_500_000_000 },
      ],
      health: { state: "ok" },
      observedAt: 1_800_000_000_000,
    },
    {
      id: "acct_or",
      name: "openrouter-main",
      provider: "openrouter",
      type: "api_key",
      priority: 10,
      state: "ready",
      disabled: false,
      pinned: false,
      inflight: 0,
      windows: [],
      spend: { windowKey: "day", spendUsd: 12.5, capUsd: 199 },
      health: { state: "ok" },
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
    updatedAt: 1_800_000_000_000,
  },
  activeLogins: [],
  connectedEnvironments: [],
};

describe("irisV2Api", () => {
  it("projects GatewaySnapshot into ModelproxyStatus compatible with mapModelproxyStatus", () => {
    const projected = projectIrisV2SnapshotToModelproxyStatus(baseSnapshot);
    expect(projected.current).toBe("claude-1@ainslies.us");
    expect(projected.inflightTotal).toBe(1);
    expect(projected.accounts).toHaveLength(2);
    expect(projected.routes).toEqual([
      { kind: "model", from: "glm-5.3", to: "z-ai/glm-5.3", provider: "openrouter" },
    ]);

    const mapped = mapModelproxyStatus(projected, {
      checkedAt: "2026-12-11T00:00:00.000Z",
      nowMs: 1_800_000_000_000,
    });
    expect(mapped.proxy.current).toBe("claude-1@ainslies.us");
    expect(mapped.accounts).toHaveLength(1);
    expect(mapped.proxy.fallback?.[0]?.spendUsd).toBe(12.5);
  });

  it("applies quota, inflight, and state deltas cleanly", () => {
    const quotaDelta: GatewayDelta = {
      _tag: "AccountQuotaPatched",
      accountId: "acct_1",
      windows: [{ key: "5h", utilization: 0.77, hasData: true, resetsAt: 1_800_003_600_000 }],
      observedAt: 1_800_000_010_000,
    };
    const inflightDelta: GatewayDelta = {
      _tag: "InflightDelta",
      accountId: "acct_1",
      inflight: 3,
      inflightTotal: 3,
      updatedAt: 1_800_000_020_000,
    };

    const next = applyIrisV2Delta(applyIrisV2Delta(baseSnapshot, quotaDelta), inflightDelta);
    const projected = projectIrisV2SnapshotToModelproxyStatus(next);
    expect(projected.inflightTotal).toBe(3);
    expect(projected.accounts[0]?.util5h).toBe(0.77);
    expect(projected.accounts[0]?.inflight).toBe(3);
  });

  it("builds wss URL for Iris v2 /v2/ws endpoint", () => {
    expect(irisV2WebSocketUrl("https://iris.ainslies.us", "tok-123")).toBe(
      "wss://iris.ainslies.us/v2/ws?token=tok-123",
    );
  });
});
