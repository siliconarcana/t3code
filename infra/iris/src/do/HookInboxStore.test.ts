import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@lathe/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as HookInboxStore from "./HookInboxStore.ts";

const BASE_URL = "https://env.tunnels.ainslies.us/";
const START_MS = 1_765_465_200_000;

const hook = (id: string, overrides: Partial<HookInboxStore.HeldHook> = {}) =>
  Effect.map(Clock.currentTimeMillis, (now): HookInboxStore.HeldHook => ({
    id,
    receivedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    method: "POST",
    rawHookId: "hook-1",
    hookKey: "hook-1",
    rawToken: "tok%2Fen",
    query: "a=1",
    headers: { "content-type": "application/json", "x-sig": "s" },
    body: new Uint8Array([0, 255, 10]),
    ...overrides,
  }));

const deliverer = (outcome: (hook: HookInboxStore.HeldHook) => HookInboxStore.DeliveryOutcome) => {
  const sent: Array<{ readonly baseUrl: string; readonly hook: HookInboxStore.HeldHook }> = [];
  const send = (baseUrl: string, held: HookInboxStore.HeldHook) =>
    Effect.sync(() => {
      sent.push({ baseUrl, hook: held });
      return outcome(held);
    });
  return { sent, send };
};

const withInbox = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  TestClock.setTime(START_MS).pipe(
    Effect.andThen(HookInboxStore.migrate),
    Effect.andThen(effect),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

describe("HookInboxStore", () => {
  it.effect.each(["delivered", "busy", "unreachable"] as const)(
    "stops a prefetched batch cleared during a %s send",
    (outcome) =>
      withInbox(
        Effect.gen(function* () {
          for (const id of ["first", "second", "third"]) {
            yield* HookInboxStore.hold(yield* hook(id), BASE_URL);
          }
          expect(yield* HookInboxStore.pendingCount).toBe(3);

          const started = yield* Deferred.make<void>();
          const released = yield* Deferred.make<void>();
          const sent: Array<string> = [];
          const run = yield* HookInboxStore.deliverDue((_baseUrl, held) =>
            Effect.gen(function* () {
              sent.push(held.id);
              if (held.id === "first") {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(released);
              }
              return outcome;
            }),
          ).pipe(Effect.forkChild);

          yield* Deferred.await(started);
          yield* HookInboxStore.clear;
          yield* Deferred.succeed(released, undefined);

          const nextAt = yield* Fiber.join(run);
          expect(sent).toEqual(["first"]);
          expect(nextAt).toBeNull();
          expect(yield* HookInboxStore.pendingCount).toBe(0);
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql`SELECT id FROM held_hooks`).toEqual([]);
          expect(yield* sql`SELECT id FROM held_hooks_target`).toEqual([]);
        }),
      ),
  );

  it.effect("delivers held requests oldest first, byte for byte", () =>
    withInbox(
      Effect.gen(function* () {
        const first = yield* hook("first");
        expect(yield* HookInboxStore.hold(first, BASE_URL)).not.toBeNull();
        yield* HookInboxStore.hold(yield* hook("second"), BASE_URL);
        expect(yield* HookInboxStore.pendingCount).toBe(2);

        const { sent, send } = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent.map((entry) => entry.hook.id)).toEqual(["first", "second"]);
        expect(sent[0]).toEqual({ baseUrl: BASE_URL, hook: first });
        expect(yield* HookInboxStore.pendingCount).toBe(0);
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent).toHaveLength(2);
      }),
    ),
  );

  it.effect("backs off exponentially after 18 unreachable failures and resets on wake", () =>
    withInbox(
      Effect.gen(function* () {
        expect(yield* HookInboxStore.wake(BASE_URL)).toBe(false);
        yield* HookInboxStore.hold(yield* hook("first"), BASE_URL);
        const offline = deliverer(() => "unreachable");
        const now = yield* Clock.currentTimeMillis;

        // First 18 failures retry every 10 seconds.
        for (let attempt = 1; attempt <= 18; attempt++) {
          expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 10_000);
        }
        // Failure 19 enters exponential backoff (30s, 60s, 120s, 240s, 480s, capped at 600s).
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 30_000);
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 60_000);
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 120_000);
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 240_000);
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 480_000);
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 600_000);
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 600_000);

        const newBaseUrl = "https://env-new.tunnels.ainslies.us/";
        expect(yield* HookInboxStore.wake(newBaseUrl)).toBe(true);
        // Backoff was reset by wake, so the next failure returns to 10s and targets the new URL.
        const afterWake = deliverer(() => "unreachable");
        expect(yield* HookInboxStore.deliverDue(afterWake.send)).toBe(now + 10_000);
        expect(afterWake.sent[0]?.baseUrl).toBe(newBaseUrl);
      }),
    ),
  );

  it.effect("lets other hooks through while one hook is busy", () =>
    withInbox(
      Effect.gen(function* () {
        const stuck = { rawHookId: "stuck", hookKey: "stuck" };
        yield* HookInboxStore.hold(yield* hook("stuck-1", stuck), BASE_URL);
        yield* HookInboxStore.hold(yield* hook("other-1"), BASE_URL);
        yield* HookInboxStore.hold(yield* hook("stuck-2", stuck), BASE_URL);

        const busy = deliverer((held) => (held.hookKey === "stuck" ? "busy" : "delivered"));
        const now = yield* Clock.currentTimeMillis;
        expect(yield* HookInboxStore.deliverDue(busy.send)).toBe(now);
        expect(busy.sent.map((entry) => entry.hook.id)).toEqual(["stuck-1", "other-1"]);
        expect(yield* HookInboxStore.deliverDue(busy.send)).toBe(
          now + HookInboxStore.BUSY_RETRY_MS,
        );

        const drained = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(drained.send)).toBeNull();
        expect(drained.sent.map((entry) => entry.hook.id)).toEqual(["stuck-1", "stuck-2"]);
      }),
    ),
  );

  it.effect("reaches a hook queued behind busy hooks full backlogs in the same run", () =>
    withInbox(
      Effect.gen(function* () {
        for (const name of ["stuck-a", "stuck-b"]) {
          const stuck = { rawHookId: name, hookKey: name };
          for (let index = 0; index < HookInboxStore.HOOK_INBOX_MAX_PER_HOOK; index++) {
            yield* HookInboxStore.hold(yield* hook(`${name}-${index}`, stuck), BASE_URL);
          }
        }
        yield* HookInboxStore.hold(yield* hook("other-1"), BASE_URL);
        const busy = deliverer((held) => (held.hookKey.startsWith("stuck") ? "busy" : "delivered"));
        yield* HookInboxStore.deliverDue(busy.send);
        expect(busy.sent.map((entry) => entry.hook.id)).toEqual([
          "stuck-a-0",
          "stuck-b-0",
          "other-1",
        ]);
      }),
    ),
  );

  it.effect("drops expired requests older than 24h before delivering fresh ones", () =>
    withInbox(
      Effect.gen(function* () {
        yield* HookInboxStore.hold(yield* hook("old"), BASE_URL);
        yield* TestClock.setTime(START_MS + HookInboxStore.HOOK_INBOX_TTL_MS + 1_000);
        yield* HookInboxStore.hold(yield* hook("fresh"), BASE_URL);

        const { sent, send } = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent.map((entry) => entry.hook.id)).toEqual(["fresh"]);
        expect(yield* HookInboxStore.pendingCount).toBe(0);
      }),
    ),
  );

  it.effect("drops a held request with corrupted headers without stalling", () =>
    withInbox(
      Effect.gen(function* () {
        yield* HookInboxStore.hold(yield* hook("broken"), BASE_URL);
        yield* HookInboxStore.hold(yield* hook("fine"), BASE_URL);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE held_hooks SET headers = 'not json' WHERE id = 'broken'`;
        const { sent, send } = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent.map((entry) => entry.hook.id)).toEqual(["fine"]);
      }),
    ),
  );

  it.effect("enforces per-hook cap, total cap, byte cap, and duplicate id rejection", () =>
    withInbox(
      Effect.gen(function* () {
        // Per-hook cap and duplicate id check
        const first = yield* hook("a-0");
        expect(yield* HookInboxStore.hold(first, BASE_URL)).not.toBeNull();
        expect(yield* HookInboxStore.hold(first, BASE_URL)).toBeNull();
        for (let index = 1; index < HookInboxStore.HOOK_INBOX_MAX_PER_HOOK; index++) {
          expect(yield* HookInboxStore.hold(yield* hook(`a-${index}`), BASE_URL)).not.toBeNull();
        }
        expect(yield* HookInboxStore.hold(yield* hook("a-overflow"), BASE_URL)).toBeNull();

        // Fill remaining hooks up to total cap (10 hooks * 100 = 1000)
        for (let h = 2; h <= 10; h++) {
          const hookName = `hook-${h}`;
          for (let index = 0; index < HookInboxStore.HOOK_INBOX_MAX_PER_HOOK; index++) {
            expect(
              yield* HookInboxStore.hold(
                yield* hook(`${hookName}-${index}`, { rawHookId: hookName, hookKey: hookName }),
                BASE_URL,
              ),
            ).not.toBeNull();
          }
        }
        expect(yield* HookInboxStore.pendingCount).toBe(HookInboxStore.HOOK_INBOX_MAX_REQUESTS);
        expect(
          yield* HookInboxStore.hold(
            yield* hook("over-total", { rawHookId: "hook-11", hookKey: "hook-11" }),
            BASE_URL,
          ),
        ).toBeNull();

        // Byte cap check after clearing
        yield* HookInboxStore.clear;
        const big = new Uint8Array(HookInboxStore.HOOK_INBOX_MAX_BYTES - 10);
        expect(
          yield* HookInboxStore.hold(yield* hook("big", { body: big }), BASE_URL),
        ).not.toBeNull();
        const small = new Uint8Array(11);
        expect(
          yield* HookInboxStore.hold(
            yield* hook("small", { rawHookId: "x", hookKey: "x", body: small }),
            BASE_URL,
          ),
        ).toBeNull();
      }),
    ),
  );
});
