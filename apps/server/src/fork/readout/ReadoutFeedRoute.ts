/**
 * Fork: readouts. `POST /api/readouts` takes newline-delimited `ReadoutUpdate`s from a process an
 * agent started, authenticated by the thread's feed token. See docs/internals/readouts.md.
 */
import { ReadoutUpdate } from "@lathe/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ReadoutFeed from "./ReadoutFeed.ts";
import * as ReadoutHub from "./ReadoutHub.ts";

// A full readout is a few KB; a body holds a handful of updates at most.
export const READOUT_FEED_MAX_BODY_BYTES = 64 * 1024;

const decodeLine = Schema.decodeUnknownResult(Schema.fromJsonString(ReadoutUpdate));

const reply = (status: number, body: Record<string, unknown>) =>
  HttpServerResponse.jsonUnsafe(body, { status });

const bearerToken = (header: string | undefined) => {
  const match = header === undefined ? null : /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
};

const handler = Effect.fn("ReadoutFeedRoute.handler")(function* (
  feed: ReadoutFeed.ReadoutFeedShape,
  hub: ReadoutHub.ReadoutHubShape,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // Every browser request that could reach here carries Origin; the feed is for processes.
  if (request.headers["origin"] !== undefined) return reply(403, { error: "Forbidden" });
  const token = bearerToken(request.headers["authorization"]);
  const threadId =
    token === undefined
      ? undefined
      : yield* feed.verify(token).pipe(Effect.orElseSucceed(() => undefined));
  if (threadId === undefined) return reply(401, { error: "Unauthorized" });

  const body = yield* request.text.pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(READOUT_FEED_MAX_BODY_BYTES),
    ),
    Effect.option,
  );
  if (Option.isNone(body) || body.value.length > READOUT_FEED_MAX_BODY_BYTES) {
    return reply(413, { error: `A request holds at most ${READOUT_FEED_MAX_BODY_BYTES} bytes.` });
  }

  const kindParam = new URL(request.url, "http://feed").searchParams.get("kind");
  if (kindParam !== null && kindParam !== "command") {
    return reply(400, { error: `Unknown readout kind: ${kindParam}` });
  }
  const options = kindParam === null ? undefined : { kind: "command" as const };

  const updates: Array<ReadoutUpdate> = [];
  for (const [index, line] of body.value.split("\n").entries()) {
    if (line.trim() === "") continue;
    const decoded = decodeLine(line);
    if (Result.isFailure(decoded)) {
      return reply(400, { error: `line ${index + 1}: ${decoded.failure.message}` });
    }
    updates.push(decoded.success);
  }

  const readouts: Array<{ id: string; state: string }> = [];
  for (const update of updates) {
    const applied = yield* hub.update(threadId, update, options).pipe(Effect.result);
    if (Result.isFailure(applied)) {
      return reply(409, { error: applied.failure.message, applied: readouts.length });
    }
    readouts.push({ id: applied.success.id, state: applied.success.state });
  }
  return reply(200, { readouts });
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const feed = yield* ReadoutFeed.ReadoutFeed;
    const hub = yield* ReadoutHub.ReadoutHub;
    return HttpRouter.add("POST", ReadoutFeed.READOUT_FEED_PATH, handler(feed, hub));
  }),
);
