import { assert, describe, it } from "@effect/vitest";
import { ReadoutError, type ReadoutUpdate, ThreadId } from "@lathe/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";

import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import * as ReadoutFeed from "./ReadoutFeed.ts";
import * as ReadoutFeedRoute from "./ReadoutFeedRoute.ts";
import * as ReadoutHub from "./ReadoutHub.ts";

const THREAD = ThreadId.make("thread-feed");

const harness = Effect.gen(function* () {
  const received: Array<{ threadId: ThreadId; update: ReadoutUpdate; kind?: string }> = [];
  const feed = ReadoutFeed.fromSigner(
    yield* PayloadSigner.fromSecret(new Uint8Array(32).fill(7)).pipe(
      Effect.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    ReadoutFeedRoute.layer.pipe(
      Layer.provide(Layer.succeed(ReadoutFeed.ReadoutFeed, feed)),
      Layer.provide(
        Layer.mock(ReadoutHub.ReadoutHub)({
          update: (threadId, update, options) => {
            if (update.id === "full") {
              return Effect.fail(new ReadoutError({ message: "8 readouts are already running." }));
            }
            received.push({
              threadId,
              update,
              ...(options?.kind === undefined ? {} : { kind: options.kind }),
            });
            return Effect.succeed({
              id: update.id,
              title: update.title ?? update.id,
              state: update.state ?? "running",
              startedAt: "2026-12-04T12:00:00.000Z",
              updatedAt: "2026-12-04T12:00:00.000Z",
            });
          },
        }),
      ),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(NodeServices.layer),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const context = yield* Layer.build(NodeServices.layer);
  const token = yield* feed.token(THREAD);
  const post = (body: string, headers: Record<string, string> = {}, query = "") =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://127.0.0.1${ReadoutFeed.READOUT_FEED_PATH}${query}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, ...headers },
          body,
        }),
        context,
      );
      return { status: response.status, body: await response.text() };
    });
  return { post, received };
});

describe("ReadoutFeedRoute", () => {
  it.effect("applies each NDJSON line to the token's thread, in order", () =>
    Effect.gen(function* () {
      const { post, received } = yield* harness;
      const response = yield* post(
        [
          JSON.stringify({ id: "tests", title: "Tests", progress: { value: 1, max: 4 } }),
          "",
          JSON.stringify({ id: "tests", progress: { value: 2, max: 4 }, sparkPush: [3] }),
        ].join("\n"),
      );
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(JSON.parse(response.body), {
        readouts: [
          { id: "tests", state: "running" },
          { id: "tests", state: "running" },
        ],
      });
      assert.deepStrictEqual(
        received.map(({ threadId, update }) => [threadId, update.progress?.value]),
        [
          [THREAD, 1],
          [THREAD, 2],
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("marks the readouts of a command it follows", () =>
    Effect.gen(function* () {
      const { post, received } = yield* harness;
      const line = JSON.stringify({ id: "check" });
      assert.strictEqual((yield* post(line, {}, "?kind=command")).status, 200);
      assert.strictEqual((yield* post(line)).status, 200);
      assert.strictEqual((yield* post(line, {}, "?kind=other")).status, 400);
      assert.deepStrictEqual(
        received.map((entry) => entry.kind),
        ["command", undefined],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses browsers, missing or foreign tokens, and applies nothing", () =>
    Effect.gen(function* () {
      const { post, received } = yield* harness;
      const line = JSON.stringify({ id: "tests" });
      assert.strictEqual((yield* post(line, { origin: "https://evil.example" })).status, 403);
      assert.strictEqual((yield* post(line, { authorization: "" })).status, 401);
      assert.strictEqual(
        (yield* post(line, { authorization: "Bearer dGhyZWFk.c2ln" })).status,
        401,
      );
      assert.lengthOf(received, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects the whole body when any line is not a readout update", () =>
    Effect.gen(function* () {
      const { post, received } = yield* harness;
      const response = yield* post(
        [JSON.stringify({ id: "tests" }), JSON.stringify({ id: "bad id!" })].join("\n"),
      );
      assert.strictEqual(response.status, 400);
      assert.include(JSON.parse(response.body).error, "line 2");
      assert.lengthOf(received, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("stops at the first update the hub refuses and says why", () =>
    Effect.gen(function* () {
      const { post, received } = yield* harness;
      const response = yield* post(
        [
          JSON.stringify({ id: "a" }),
          JSON.stringify({ id: "full" }),
          JSON.stringify({ id: "b" }),
        ].join("\n"),
      );
      assert.strictEqual(response.status, 409);
      assert.deepStrictEqual(JSON.parse(response.body), {
        error: "8 readouts are already running.",
        applied: 1,
      });
      assert.deepStrictEqual(
        received.map(({ update }) => update.id),
        ["a"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("caps a request's size", () =>
    Effect.gen(function* () {
      const { post } = yield* harness;
      const response = yield* post("x".repeat(ReadoutFeedRoute.READOUT_FEED_MAX_BODY_BYTES + 1));
      assert.strictEqual(response.status, 413);
    }).pipe(Effect.scoped),
  );
});
