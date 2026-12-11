import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  buildUpstreamBody,
  buildUpstreamHeaders,
  decodeRequest,
  errorMessage,
  JevInvalidAnswerError,
  JevInvalidRequestError,
  MAX_ERROR_MESSAGE,
  MAX_REQUEST_BYTES,
  parseAnswers,
  parseReply,
} from "../src/jev/index.ts";

const InvalidRequestCaseSchema = Schema.Struct({
  name: Schema.String,
  body: Schema.String,
  error: Schema.String,
});

const JevGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    invalidRequests: Schema.Array(InvalidRequestCaseSchema),
    valid: Schema.Struct({
      model: Schema.String,
      request: Schema.Unknown,
      upstreamBody: Schema.Unknown,
      replyRaw: Schema.Unknown,
      answers: Schema.Record(Schema.String, Schema.Unknown),
      usage: Schema.Struct({
        InputTokens: Schema.Int,
        OutputTokens: Schema.Int,
        CostUSD: Schema.Number,
      }),
    }),
  }),
);

const decodeGolden = Schema.decodeUnknownEffect(JevGoldenSchema);

const encodeJson = (value: unknown): string => JSON.stringify(value);
const decodeJson = (raw: string): unknown => JSON.parse(raw);

describe("jev", () => {
  it.effect("matches 100% of golden fixture invalidRequests and valid decision flow", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
      const raw = yield* fs.readFileString(path.join(goldenDir, "jev.json"));
      const fixture = yield* decodeGolden(raw);

      expect(fixture.invalidRequests).toHaveLength(7);
      for (const tc of fixture.invalidRequests) {
        const err = yield* Effect.flip(decodeRequest(tc.body));
        expect(err, `error class in ${tc.name}`).toBeInstanceOf(JevInvalidRequestError);
        expect(err.message, `error message in ${tc.name}`).toBe(tc.error);
      }

      const reqJson = encodeJson(fixture.valid.request);
      const decoded = yield* decodeRequest(reqJson);

      const upstream = buildUpstreamBody(fixture.valid.model, decoded);
      expect(decodeJson(upstream)).toEqual(fixture.valid.upstreamBody);
      expect(upstream).toBe(encodeJson(fixture.valid.upstreamBody));

      const replyRaw = encodeJson(fixture.valid.replyRaw);
      const reply = yield* parseReply(replyRaw);
      expect(reply.model).toBe("typesafe/jev-1.13-20260917");
      expect(reply.usage.inputTokens).toBe(fixture.valid.usage.InputTokens);
      expect(reply.usage.outputTokens).toBe(fixture.valid.usage.OutputTokens);
      expect(reply.usage.costUsd).toBe(fixture.valid.usage.CostUSD);

      const answers = yield* parseAnswers(reply, decoded);
      expect(answers).toEqual(fixture.valid.answers);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("enforces request size bound, unknown fields, and criteria constraints", () =>
    Effect.gen(function* () {
      const oversized = `{"state":"${"x".repeat(MAX_REQUEST_BYTES)}","questions":{"q":{"type":"noul","instructions":"ok"}}}`;
      const sizeErr = yield* Effect.flip(decodeRequest(oversized));
      expect(sizeErr.message).toContain(`the limit is ${MAX_REQUEST_BYTES}`);

      const unknownField =
        '{"state":"s","extra":1,"questions":{"q":{"type":"noul","instructions":"ok"}}}';
      const fieldErr = yield* Effect.flip(decodeRequest(unknownField));
      expect(fieldErr.message).toContain('unknown field "extra"');

      const blankInstructions =
        '{"state":"s","questions":{"q":{"type":"noul","instructions":"   "}}}';
      const instrErr = yield* Effect.flip(decodeRequest(blankInstructions));
      expect(instrErr.message).toContain(
        "questions.q.instructions: must be a non-empty string, object or array",
      );

      const emptyOption =
        '{"state":"s","questions":{"q":{"type":"choice","instructions":"pick","criteria":{"":null,"a":null}}}}';
      const optErr = yield* Effect.flip(decodeRequest(emptyOption));
      expect(optErr.message).toContain("a choice may not offer an empty option");

      const blankLevel =
        '{"state":"s","questions":{"q":{"type":"score","instructions":"rate","criteria":["low","  "]}}}';
      const lvlErr = yield* Effect.flip(decodeRequest(blankLevel));
      expect(lvlErr.message).toContain("criteria[1]: a level must be a non-blank string");
    }),
  );

  it.effect("validates reply envelopes and answer ranges strictly", () =>
    Effect.gen(function* () {
      const req = yield* decodeRequest(
        '{"state":{"cmd":"ls"},"questions":{"ok":{"type":"noul","instructions":"safe?"},"tier":{"type":"choice","instructions":"tier","criteria":{"a":null,"b":null}},"lvl":{"type":"score","instructions":"lvl","criteria":["low","high"]}}}',
      );

      const notObjErr = yield* Effect.flip(parseReply("[]"));
      expect(notObjErr).toBeInstanceOf(JevInvalidAnswerError);
      expect(notObjErr.message).toContain("the reply is not a decisions reply");

      const badUsageReply = yield* parseReply(
        '{"model":123,"answers":{"ok":{"type":"noul","noul":0}},"usage":{"input_tokens":-5,"output_tokens":"bad","cost":-1}}',
      );
      expect(badUsageReply.model).toBe("");
      expect(badUsageReply.usage).toEqual({ inputTokens: 0, outputTokens: 0 });

      const missingErr = yield* Effect.flip(parseAnswers(badUsageReply, req));
      expect(missingErr.message).toContain("answers.lvl: missing");

      const extraReply = yield* parseReply(
        '{"model":"m","answers":{"ok":{"type":"noul","noul":0},"tier":{"type":"choice","choice":"a","probabilities":{"a":1,"b":0},"confidence":1},"lvl":{"type":"score","score":0,"probabilities":{"0":1,"1":0},"confidence":0},"ghost":{"type":"noul","noul":0.5}}}',
      );
      const extraErr = yield* Effect.flip(parseAnswers(extraReply, req));
      expect(extraErr.message).toContain("answers.ghost: no such question was asked");

      const validZerosReply = yield* parseReply(
        '{"model":"m","answers":{"ok":{"type":"noul","noul":0,"extra":1},"tier":{"type":"choice","choice":"a","probabilities":{"a":0,"b":1},"confidence":0},"lvl":{"type":"score","score":0,"probabilities":{"0":1,"1":0},"confidence":0}}}',
      );
      const answers = yield* parseAnswers(validZerosReply, req);
      expect(answers["ok"]).toEqual({ type: "noul", noul: 0 });
      expect(answers["tier"]?.confidence).toBe(0);
      expect(answers["lvl"]?.score).toBe(0);
    }),
  );

  it("extracts and bounds upstream error messages and builds upstream headers", () => {
    expect(errorMessage('{"error":{"message":"  bad   request\\nnow  "}}')).toBe("bad request now");
    expect(errorMessage('{"error":"plain error"}')).toBe("plain error");
    expect(errorMessage('{"message":"top message"}')).toBe("top message");
    expect(errorMessage('{"detail":"detail text"}')).toBe("detail text");
    expect(errorMessage("raw failure body")).toBe("raw failure body");

    const longBody = "a".repeat(MAX_ERROR_MESSAGE + 50);
    const truncated = errorMessage(longBody);
    expect(truncated.endsWith("...")).toBe(true);
    expect(truncated.length).toBe(MAX_ERROR_MESSAGE + 3);

    expect(buildUpstreamHeaders("sk-test")).toEqual({
      "content-type": "application/json",
      accept: "application/json",
      "accept-encoding": "identity",
      authorization: "Bearer sk-test",
    });
  });
});
