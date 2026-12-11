import { describe, expect, it } from "@effect/vitest";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  parseAnthropicUsageBody,
  probeAnthropicUsage,
  probeCodexResetCredits,
  redeemAnthropicResetCreditUpstream,
} from "./quotaProbe.ts";

const NOW_MS = 1_797_000_000_000;

describe("quotaProbe", () => {
  it("parses Anthropic 5h, 7d, Fable per-model limits, and cedar_ember reset grants", () => {
    const raw = JSON.stringify({
      five_hour: { utilization: 64.5, resets_at: "2026-12-12T00:00:00Z" },
      seven_day: { utilization: 82.0, resets_at: "2026-12-18T00:00:00Z" },
      limits: [
        {
          kind: "weekly_scoped",
          percent: 33.0,
          resets_at: "2026-12-18T00:00:00Z",
          scope: { model: { display_name: "Claude Fable 5" } },
        },
      ],
      cedar_ember: {
        eligible: true,
        next_grant_id: "grant-weekly-2",
        grants: [
          {
            id: "grant-weekly-1",
            resets_left: 1,
            ends_at: "2026-12-25T00:00:00Z",
            paused: false,
            usable_now: true,
            clears: ["seven_day"],
          },
          {
            id: "grant-weekly-2",
            resets_left: 2,
            ends_at: "2026-12-30T00:00:00Z",
            paused: false,
            usable_now: true,
            clears: ["seven_day"],
          },
          {
            id: "grant-fable-1",
            resets_left: 1,
            ends_at: "2026-12-20T00:00:00Z",
            paused: false,
            usable_now: true,
            clears: ["seven_day_overage_included"],
          },
        ],
      },
    });

    const parsed = parseAnthropicUsageBody(raw, NOW_MS);
    expect(Option.isSome(parsed)).toBe(true);
    if (Option.isSome(parsed)) {
      expect(parsed.value.quota.has5h).toBe(true);
      expect(parsed.value.quota.util5h).toBeCloseTo(0.645);
      expect(parsed.value.quota.util7d).toBeCloseTo(0.82);
      expect(parsed.value.quota.perModel?.fable?.utilization).toBeCloseTo(0.33);
      expect(parsed.value.resetCredits?.weekly).toBe(3);
      expect(parsed.value.resetCredits?.usableNow).toBe(3);
      expect(parsed.value.resetCredits?.fable).toBe(1);
      expect(parsed.value.nextWeeklyGrantId).toBe("grant-weekly-2");
      expect(parsed.value.nextFableGrantId).toBe("grant-fable-1");
    }
  });

  it.effect(
    "probes Anthropic & Codex and redeems Anthropic reset credits via EgressTransport",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const seenUrls: Array<string> = [];
        const mockTransport = Layer.succeed(EgressTransport, {
          fetch: (_provider, req) =>
            Effect.sync(() => {
              seenUrls.push(req.url);
              if (req.url.includes("/api/oauth/usage")) {
                return new Response(
                  JSON.stringify({
                    five_hour: { utilization: 12, resets_at: "2026-12-12T00:00:00Z" },
                    seven_day: { utilization: 40, resets_at: "2026-12-18T00:00:00Z" },
                  }),
                  { status: 200 },
                );
              }
              if (req.url.includes("/backend-api/wham/usage")) {
                return new Response(
                  JSON.stringify({
                    rate_limit_reset_credits: { available_count: 2, applicable_available_count: 1 },
                  }),
                  { status: 200 },
                );
              }
              if (req.url.includes("/reset_rate_limits")) {
                return new Response(JSON.stringify({ result: "reset" }), { status: 200 });
              }
              return new Response("not found", { status: 404 });
            }),
        });

        const ant = yield* probeAnthropicUsage("tok-ant").pipe(Effect.provide(mockTransport));
        expect(ant.quota.util5h).toBeCloseTo(0.12);

        const codex = yield* probeCodexResetCredits("tok-codex", "acct-1").pipe(
          Effect.provide(mockTransport),
        );
        expect(codex?.weekly).toBe(2);
        expect(codex?.usableNow).toBe(1);

        const outcome = yield* redeemAnthropicResetCreditUpstream({
          accessToken: "tok-ant",
          orgUuid: "org-123",
          grantId: "grant-1",
          requestId: "req-1",
        }).pipe(Effect.provide(mockTransport));
        expect(outcome).toBe("reset");
        expect(seenUrls).toHaveLength(3);
      }),
  );
});
