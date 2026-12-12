import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpTraceContext from "effect/http/HttpTraceContext";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HookInboxStore from "./HookInboxStore.ts";

const RELAY_DELIVERY_ID_HEADER = "x-lathe-relay-delivery-id";
const RELAY_RECEIVED_AT_HEADER = "x-lathe-relay-received-at";
const MAX_RESPONSE_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 8_000;
const TUNNEL_OFFLINE_STATUS = 530;
const UNREACHABLE_STATUSES = new Set([502, 503, 504, TUNNEL_OFFLINE_STATUS]);
// Retry queue-full (429) and handling failures (500); the environment deduplicates delivery ids.
const BUSY_STATUSES = new Set([429, 500]);
const RUN_FAILURE_RETRY_MS = 60_000;
const OUTCOME_PATTERN = /^[a-z_]{1,32}$/;

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export class HookInboxDO extends Cloudflare.DurableObject<
  HookInboxDO,
  {
    readonly hold: (hook: HookInboxStore.HeldHook, baseUrl: string) => Call<boolean>;
    readonly wake: (baseUrl: string) => Call<boolean>;
    readonly clear: () => Call<void>;
    readonly pendingCount: () => Call<number>;
  }
>()("HookInboxDO") {}

class ResponseTooLarge extends Schema.TaggedError<ResponseTooLarge>()("ResponseTooLarge", {}) {}

// Wrap HttpClientError so spans record the failure reason without leaking the hook token URL.
class UpstreamRequestFailed extends Schema.TaggedError<UpstreamRequestFailed>()(
  "UpstreamRequestFailed",
  { reason: Schema.String },
) {}

const readCapped = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return response.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) return Effect.fail(new ResponseTooLarge());
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.map(() => {
        const body = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.length;
        }
        return body;
      }),
      Effect.catchIf(
        (error) => error._tag === "HttpClientError" && error.reason._tag === "EmptyBodyError",
        () => Effect.succeed(new Uint8Array(0)),
      ),
    );
  });

const sendUpstream = Effect.fn("HookInboxDO.sendUpstream")(function* (
  baseUrl: string,
  hook: HookInboxStore.HeldHook,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const parent = yield* Effect.currentSpan.pipe(Effect.option);
  const headers: Record<string, string> = {
    ...hook.headers,
    ...(Option.isSome(parent) ? HttpTraceContext.toHeaders(parent.value) : {}),
    [RELAY_DELIVERY_ID_HEADER]: hook.id,
    [RELAY_RECEIVED_AT_HEADER]: hook.receivedAt,
  };
  let request = HttpClientRequest.make(hook.method as "GET" | "POST" | "PUT" | "PATCH")(
    `${base}api/hooks/${hook.rawHookId}/${hook.rawToken}${hook.query ? `?${hook.query}` : ""}`,
    { headers },
  );
  if (HttpMethod.hasBody(request.method)) {
    request = HttpClientRequest.bodyUint8Array(request, hook.body, headers["content-type"]);
  }
  return yield* httpClient.execute(request).pipe(
    Effect.flatMap((response) =>
      readCapped(response).pipe(
        Effect.map(() => {
          const outcome = response.headers["x-lathe-hook-outcome"];
          return {
            status: response.status,
            outcome: outcome !== undefined && OUTCOME_PATTERN.test(outcome) ? outcome : undefined,
          };
        }),
      ),
    ),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.catchTags({
      HttpClientError: (error) =>
        Effect.fail(new UpstreamRequestFailed({ reason: error.reason._tag })),
    }),
    // Disable client tracing so url.full never leaks the raw webhook token.
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.timeoutOption(Duration.millis(UPSTREAM_TIMEOUT_MS)),
  );
});

const deliver = (baseUrl: string, hook: HookInboxStore.HeldHook) =>
  sendUpstream(baseUrl, hook).pipe(
    Effect.result,
    Effect.map((result) => {
      if (Result.isFailure(result)) {
        return { outcome: "unreachable" as const, reason: result.failure._tag };
      }
      if (Option.isNone(result.success)) {
        return { outcome: "unreachable" as const, reason: "timeout" };
      }
      const status = result.success.value.status;
      const upstreamOutcome = result.success.value.outcome;
      const outcome: HookInboxStore.DeliveryOutcome = UNREACHABLE_STATUSES.has(status)
        ? "unreachable"
        : BUSY_STATUSES.has(status)
          ? "busy"
          : "delivered";
      return { outcome, reason: `status ${status}`, upstreamOutcome };
    }),
    Effect.tap(({ upstreamOutcome }) =>
      upstreamOutcome === undefined
        ? Effect.void
        : Effect.annotateCurrentSpan({ "iris.hook.upstream_outcome": upstreamOutcome }),
    ),
    Effect.tap(({ outcome, reason }) =>
      outcome === "delivered"
        ? Effect.void
        : Effect.logInfo("Held webhook not delivered yet", {
            outcome,
            reason,
            deliveryId: hook.id,
          }),
    ),
    Effect.map(({ outcome }) => outcome),
    Effect.provide(FetchHttpClient.layer),
  );

const withInboxSpan =
  (name: string, inboxId: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.withSpan(name, { root: true, attributes: { "iris.hook.endpoint_key": inboxId } }),
    );

export const layer = HookInboxDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const inboxId = state.raw.id.name ?? state.raw.id.toString();
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(HookInboxStore.migrate);

      const scheduleBy = Effect.fn("HookInboxDO.scheduleBy")(function* (at: number) {
        const current = yield* state.storage.getAlarm();
        if (current === null || current > at) yield* state.storage.setAlarm(at);
      });

      return {
        hold: Effect.fnUntraced(
          function* (hook: HookInboxStore.HeldHook, baseUrl: string) {
            const dueAt = yield* run(HookInboxStore.hold(hook, baseUrl));
            yield* Effect.annotateCurrentSpan({ "iris.inbox.stored": dueAt !== null });
            if (dueAt === null) return false;
            yield* scheduleBy(dueAt);
            return true;
          },
          withInboxSpan("iris.inbox.hold", inboxId),
        ),
        wake: Effect.fnUntraced(
          function* (baseUrl: string) {
            const pending = yield* run(HookInboxStore.wake(baseUrl));
            yield* Effect.annotateCurrentSpan({ "iris.inbox.pending": pending });
            if (pending) yield* state.storage.setAlarm(yield* Clock.currentTimeMillis);
            return pending;
          },
          withInboxSpan("iris.inbox.wake", inboxId),
        ),
        clear: Effect.fnUntraced(
          function* () {
            yield* run(HookInboxStore.clear);
            yield* state.storage.deleteAlarm();
          },
          withInboxSpan("iris.inbox.clear", inboxId),
        ),
        pendingCount: Effect.fnUntraced(
          function* () {
            return yield* run(HookInboxStore.pendingCount);
          },
          withInboxSpan("iris.inbox.pendingCount", inboxId),
        ),
        alarm: () =>
          run(HookInboxStore.deliverDue(deliver)).pipe(
            // Backoff must not push back an earlier run scheduled by a concurrent wake.
            Effect.flatMap((nextAt) => (nextAt === null ? Effect.void : scheduleBy(nextAt))),
            Effect.catchCause((cause) =>
              Effect.logWarning("Held webhook delivery run failed", { cause }).pipe(
                Effect.andThen(Effect.annotateCurrentSpan({ "iris.inbox.run_result": "failed" })),
                Effect.andThen(Clock.currentTimeMillis),
                Effect.flatMap((now) => scheduleBy(now + RUN_FAILURE_RETRY_MS)),
              ),
            ),
            withInboxSpan("iris.inbox.deliver", inboxId),
          ),
      };
    });
  }),
);
