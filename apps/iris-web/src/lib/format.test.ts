import { describe, expect, it } from "@effect/vitest";
import type { AccountStatus, Route } from "@lathe/iris-contract/status";

import {
  deriveAccountDisplayWindows,
  formatCountdown,
  formatInt,
  formatRunwayHours,
  formatTokensCompact,
  formatUsd,
  getWindowBarTone,
  joinRoutesWithFallbacks,
  selectTightestWindow,
  sortAccountsByAvailability,
  suggestAccountName,
} from "./format.ts";

const NOW = 1_765_465_200_000;

function makeAccount(overrides: Partial<AccountStatus> = {}): AccountStatus {
  return {
    id: "acc-1",
    name: "claude-max-1",
    provider: "anthropic",
    type: "oauth",
    priority: 1,
    state: "live",
    disabled: false,
    pinned: false,
    inflight: 2,
    windows: [
      { key: "7d", utilization: 0.48, hasData: true, resetsAt: NOW + 3 * 86_400_000 },
      { key: "5h", utilization: 0.64, hasData: true, resetsAt: NOW + 102 * 60_000 },
    ],
    perModel: {
      fable: { key: "fable", utilization: 0.31, hasData: true, resetsAt: NOW + 5 * 86_400_000 },
    },
    health: { state: "ok" },
    ...overrides,
  };
}

describe("@lathe/iris-web format helpers", () => {
  it("orders 5h, 7d, and Fable windows consistently and picks tightest window", () => {
    const account = makeAccount();
    const windows = deriveAccountDisplayWindows(account);
    expect(windows.map((w) => w.label)).toEqual(["5h", "7d", "Fable"]);
    expect(selectTightestWindow(account)?.label).toBe("5h");
  });

  it("sorts accounts from most available to most saturated", () => {
    const usage = (utilization: number) => [{ key: "5h", utilization, hasData: true }];
    const accounts = [
      makeAccount({ name: "signed-out", state: "reauthentication_required", windows: [] }),
      makeAccount({ name: "busy", windows: usage(0.9), perModel: undefined }),
      makeAccount({ name: "cooling", state: "cooling", windows: usage(0.2), perModel: undefined }),
      makeAccount({ name: "paused", state: "paused", windows: usage(0.1), perModel: undefined }),
      makeAccount({
        name: "idle-low-priority",
        priority: 4,
        windows: usage(0.1),
        perModel: undefined,
      }),
      makeAccount({ name: "idle", priority: 2, windows: usage(0.1), perModel: undefined }),
      makeAccount({
        name: "fable-capped",
        windows: usage(0.05),
        perModel: { fable: { key: "fable", utilization: 0.97, hasData: true } },
      }),
      makeAccount({
        name: "metered",
        provider: "openrouter",
        type: "api_key",
        windows: [],
        perModel: undefined,
        spend: { windowKey: "Today", spendUsd: 25, capUsd: 50 },
      }),
    ];

    expect(sortAccountsByAvailability(accounts).map((a) => a.name)).toEqual([
      "idle",
      "idle-low-priority",
      "metered",
      "busy",
      "fable-capped",
      "cooling",
      "paused",
      "signed-out",
    ]);
  });

  it("suggests the next free account name in the provider's own naming pattern", () => {
    const named = (name: string, provider: AccountStatus["provider"] = "anthropic") =>
      makeAccount({ name, provider });
    expect(
      suggestAccountName(
        [
          named("claude-2@ainslies.us"),
          named("claude-4@ainslies.us"),
          named("codex-7", "openai_codex"),
        ],
        "anthropic",
      ),
    ).toBe("claude-5@ainslies.us");
    expect(suggestAccountName([named("codex-7", "openai_codex")], "openai_codex")).toBe("codex-8");
    expect(suggestAccountName([], "antigravity")).toBe("antigravity-1");
    expect(suggestAccountName([named("openrouter-1", "anthropic")], "openrouter")).toBe(
      "openrouter-2",
    );
  });

  it("evaluates quota bar color thresholds against DisplaySettings", () => {
    const display = { quotaBarAmberPercent: 70, quotaBarRedPercent: 90 };
    expect(getWindowBarTone(0.64, display)).toBe("normal");
    expect(getWindowBarTone(0.74, display)).toBe("warn");
    expect(getWindowBarTone(0.95, display)).toBe("crit");
  });

  it("joins fallback routes inline onto model and codex routes", () => {
    const routes: ReadonlyArray<Route> = [
      {
        kind: "model",
        fromModel: "claude-opus-5-5",
        toModel: "claude-opus-5-5",
        provider: "anthropic",
        updatedAt: NOW,
      },
      {
        kind: "fallback",
        fromModel: "claude-opus-5-5",
        toModel: "anthropic/claude-opus-5-5",
        provider: "openrouter",
        pricing: { inputPerMillionUsd: 5, outputPerMillionUsd: 25 },
        updatedAt: NOW,
      },
      {
        kind: "codex",
        fromModel: "gpt-5.5-codex",
        toModel: "gpt-5.5-codex",
        provider: "openai_codex",
        updatedAt: NOW,
      },
      {
        kind: "fallback",
        fromModel: "gpt-5.5-codex",
        toModel: "openai/gpt-5.5-codex",
        provider: "openrouter",
        updatedAt: NOW,
      },
      {
        kind: "fallback",
        fromModel: "orphan-model",
        toModel: "openrouter/orphan",
        provider: "openrouter",
        updatedAt: NOW,
      },
    ];

    const joined = joinRoutesWithFallbacks(routes);
    expect(joined.modelRoutes).toHaveLength(1);
    expect(joined.modelRoutes[0]?.fallback?.toModel).toBe("anthropic/claude-opus-5-5");
    expect(joined.codexRoutes).toHaveLength(1);
    expect(joined.codexRoutes[0]?.fallback?.toModel).toBe("openai/gpt-5.5-codex");
    expect(joined.orphanFallbacks.map((r) => r.fromModel)).toEqual(["orphan-model"]);
  });

  it("formats countdowns, runways, tokens, and USD cleanly", () => {
    expect(formatCountdown(NOW + 11 * 60_000 + 48_000, NOW)).toBe("11m 48s");
    expect(formatCountdown(NOW + 3 * 86_400_000 + 14 * 3_600_000, NOW)).toBe("3d 14h");
    expect(formatRunwayHours(18.4, false)).toBe("18 h");
    expect(formatRunwayHours(6.6, false)).toBe("6.6 h");
    expect(formatRunwayHours(undefined, true)).toBe("Exhausted");
    expect(formatTokensCompact(48_200)).toBe("48.2k");
    expect(formatTokensCompact(18_400_000)).toBe("18.4M");
    expect(formatTokensCompact(100_523_080_160)).toBe("100.5B");
    expect(formatInt(600_930)).toBe("600,930");
    expect(formatUsd(18.42)).toBe("$18.42");
    expect(formatUsd(109_762.23)).toBe("$109,762.23");
    expect(formatUsd(5_000, 0)).toBe("$5,000");
    expect(formatUsd(0.003)).toBe("$0.0030");
  });
});
