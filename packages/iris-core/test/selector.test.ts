import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { FABLE_FAMILY } from "../src/quota/index.ts";
import {
  InMemorySelectorState,
  leastSpent,
  Selector,
  type SelectorAccount,
  type SelectorLive,
} from "../src/selector/index.ts";

const SelectorGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    now: Schema.String,
    threshold: Schema.Number,
    fableThreshold: Schema.Number,
    apiSpend: Schema.Struct({
      capUsd: Schema.Number,
      window: Schema.String,
    }),
    cases: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        model: Schema.String,
        current: Schema.String,
        chosen: Schema.String,
        exhausted: Schema.Boolean,
        reason: Schema.String,
      }),
    ),
  }),
);

const decodeSelectorGolden = Schema.decodeUnknownEffect(SelectorGoldenSchema);

const loadSelectorGolden = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
  const raw = yield* fs.readFileString(path.join(goldenDir, "selector.json"));
  return yield* decodeSelectorGolden(raw);
});

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

describe("selector", () => {
  it.effect("matches 100% of selector.json golden cases", () =>
    Effect.gen(function* () {
      const golden = yield* loadSelectorGolden;
      const nowMs = DateTime.toEpochMillis(DateTime.makeUnsafe(golden.now));

      const selector = new Selector({
        threshold: golden.threshold,
        fableThreshold: golden.fableThreshold,
        apiSpend: golden.apiSpend,
      });

      const accounts: ReadonlyArray<SelectorAccount> = [
        { name: "sub-a", type: "oauth", provider: "anthropic", priority: 1 },
        { name: "sub-b", type: "oauth", provider: "anthropic", priority: 2 },
        { name: "api-1", type: "apikey", provider: "anthropic", priority: 10 },
      ];
      const codexAccounts: ReadonlyArray<SelectorAccount> = [
        { name: "codex-a", type: "oauth", provider: "openai", priority: 1 },
      ];

      const st1 = new InMemorySelectorState();
      st1.setQuota("sub-a", {
        util5h: 0.5,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
      });
      st1.setQuota("sub-b", {
        util5h: 0.1,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
      });

      const st2 = new InMemorySelectorState();
      st2.setQuota("sub-a", {
        util5h: 0.92,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
      });
      st2.setQuota("sub-b", {
        util5h: 0.2,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
      });

      const st3 = new InMemorySelectorState();
      st3.setQuota("sub-a", {
        util5h: 0.95,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
      });
      st3.setQuota("sub-b", {
        util5h: 0,
        has5h: false,
        util7d: 0.96,
        has7d: true,
        reset7dMs: nowMs + 24 * HOUR_MS,
      });
      st3.recordSpend("api-1", "day", nowMs, 4.0);

      const st4 = new InMemorySelectorState();
      st4.setQuota("sub-a", {
        util5h: 0.95,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
      });
      st4.setQuota("sub-b", {
        util5h: 0,
        has5h: false,
        util7d: 0.96,
        has7d: true,
        reset7dMs: nowMs + 24 * HOUR_MS,
      });
      st4.recordSpend("api-1", "day", nowMs, 10.5);

      const st5 = new InMemorySelectorState();
      st5.setQuota("sub-a", {
        util5h: 0.99,
        has5h: true,
        reset5hMs: nowMs - MINUTE_MS,
        util7d: 0,
        has7d: false,
      });
      st5.setQuota("sub-b", {
        util5h: 0.4,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
      });

      const st6 = new InMemorySelectorState();
      st6.setQuota("sub-a", {
        util5h: 0.2,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
        perModel: { [FABLE_FAMILY]: 0.9 },
        perModelResetMs: { [FABLE_FAMILY]: nowMs + 48 * HOUR_MS },
      });
      st6.setQuota("sub-b", {
        util5h: 0.3,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
        perModel: { [FABLE_FAMILY]: 0.1 },
        perModelResetMs: { [FABLE_FAMILY]: nowMs + 48 * HOUR_MS },
      });

      const st7 = new InMemorySelectorState();
      st7.setQuota("codex-a", {
        util5h: 1.0,
        has5h: true,
        reset5hMs: nowMs + 2 * HOUR_MS,
        util7d: 0,
        has7d: false,
        credits: true,
      });

      const scenarios: Readonly<
        Record<
          string,
          {
            readonly accounts: ReadonlyArray<SelectorAccount>;
            readonly state: InMemorySelectorState;
            readonly live: SelectorLive;
          }
        >
      > = {
        sticky_under_threshold: { accounts, state: st1, live: { pinCurrent: true } },
        rotate_over_threshold: { accounts, state: st2, live: {} },
        cooldown_skips_cooling_sub: {
          accounts,
          state: st1,
          live: { cooldown: { "sub-a": true } },
        },
        spill_to_api_key_under_cap: { accounts, state: st3, live: {} },
        exhausted_when_cap_hit: { accounts, state: st4, live: {} },
        elapsed_reset_restores_headroom: { accounts, state: st5, live: {} },
        fable_bucket_rotates_for_fable: { accounts, state: st6, live: {} },
        fable_bucket_spent_keeps_sub_for_sonnet: {
          accounts,
          state: st6,
          live: { pinCurrent: true },
        },
        codex_credits_backstop: { accounts: codexAccounts, state: st7, live: {} },
      };

      expect(golden.cases).toHaveLength(9);
      for (const tc of golden.cases) {
        const scenario = scenarios[tc.name];
        expect(scenario, `missing scenario:${tc.name}`).toBeDefined();
        const decision = selector.select(
          scenario!.accounts,
          scenario!.state,
          tc.model,
          tc.current,
          nowMs,
          scenario!.live,
        );
        expect(decision.account?.name ?? "", `chosen:${tc.name}`).toBe(tc.chosen);
        expect(decision.exhausted, `exhausted:${tc.name}`).toBe(tc.exhausted);
        expect(decision.reason, `reason:${tc.name}`).toBe(tc.reason);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("supports stickyByClass, operatorPin, circuits, api_key alias, and leastSpent", () => {
    const nowMs = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-11T15:00:00Z"));
    const selector = new Selector({
      threshold: 0.9,
      fableThreshold: 0.98,
      apiSpend: { capUsd: 10, window: "day" },
    });
    const accounts: ReadonlyArray<SelectorAccount> = [
      { name: "sub-a", type: "oauth", priority: 1 },
      { name: "sub-b", type: "oauth", priority: 2 },
      { name: "api-1", type: "api_key", priority: 10 },
    ];
    const st = new InMemorySelectorState();
    st.setQuota("sub-a", { util5h: 0.4, has5h: true, util7d: 0, has7d: false });
    st.setQuota("sub-b", { util5h: 0.2, has5h: true, util7d: 0, has7d: false });

    const stickyClass = selector.select(accounts, st, "claude-sonnet-4-6", "", nowMs, {
      stickyByClass: { sonnet: "sub-b" },
    });
    expect(stickyClass.account?.name).toBe("sub-b");
    expect(stickyClass.reason).toBe("sticky: current subscription under threshold");

    const pinned = selector.select(accounts, st, "claude-sonnet-4-6", "sub-a", nowMs, {
      operatorPin: "sub-b",
    });
    expect(pinned.account?.name).toBe("sub-b");
    expect(pinned.reason).toBe("operator pin: account pinned by operator");

    const circuitOpen = selector.select(accounts, st, "claude-sonnet-4-6", "sub-a", nowMs, {
      circuits: { "sub-a": true },
    });
    expect(circuitOpen.account?.name).toBe("sub-b");

    const bothCircuitsOpen = selector.select(accounts, st, "claude-sonnet-4-6", "sub-a", nowMs, {
      circuits: { "sub-a": true, "sub-b": true },
    });
    expect(bothCircuitsOpen.account?.name).toBe("api-1");

    const least = leastSpent(accounts, st, nowMs, { "sub-b": true });
    expect(least?.name).toBe("sub-a");
  });
});
