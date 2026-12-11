import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  ANTIGRAVITY_STREAM_TRUNCATED_MESSAGE,
  AntigravityStreamTruncatedError,
  AntigravityUnsupportedError,
  createAntigravityStreamTranslator,
  extractUsage,
  translateRequest,
  translateResponse,
  translateStream,
} from "../src/translate/antigravity/index.ts";

const AntigravityUsageSchema = Schema.Struct({
  CacheReadInputTokens: Schema.Number,
  InputTokens: Schema.Number,
  OutputTokens: Schema.Number,
});

const AntigravityGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    request: Schema.Struct({
      expected: Schema.Record(Schema.String, Schema.Unknown),
      input: Schema.Unknown,
      projectId: Schema.String,
      stream: Schema.Boolean,
      targetModel: Schema.String,
    }),
    response: Schema.Struct({
      expected: Schema.Unknown,
      input: Schema.Unknown,
      model: Schema.String,
      usage: AntigravityUsageSchema,
    }),
    stream: Schema.Struct({
      model: Schema.String,
      sseIn: Schema.String,
      sseOut: Schema.String,
      started: Schema.Boolean,
      usage: AntigravityUsageSchema,
    }),
  }),
);

const decodeAntigravityGolden = Schema.decodeUnknownEffect(AntigravityGoldenSchema);

const loadGolden = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
  const raw = yield* fs.readFileString(path.join(goldenDir, "antigravity_translate.json"));
  return yield* decodeAntigravityGolden(raw);
});

describe("antigravity CCPA protocol translator", () => {
  it.effect("matches golden request fixture including generated requestId shape", () =>
    Effect.gen(function* () {
      const golden = yield* loadGolden;
      const tc = golden.request;

      const translated = yield* translateRequest(
        JSON.stringify(tc.input),
        tc.targetModel,
        tc.projectId,
      );
      expect(translated.stream).toBe(tc.stream);

      const parsed = JSON.parse(translated.body) as Record<string, unknown>;
      expect(typeof parsed.requestId).toBe("string");
      expect(String(parsed.requestId)).toMatch(/^agent-[0-9a-f]{16}$/);

      parsed.requestId = "<generated:agent-hex16>";
      expect(parsed).toEqual(tc.expected);

      const deterministic = yield* translateRequest(
        JSON.stringify(tc.input),
        tc.targetModel,
        tc.projectId,
        { generateHex: (n) => "ab".repeat(n) },
      );
      const detParsed = JSON.parse(deterministic.body) as Record<string, unknown>;
      expect(detParsed.requestId).toBe("agent-abababababababab");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("matches golden non-streaming response fixture", () =>
    Effect.gen(function* () {
      const golden = yield* loadGolden;
      const tc = golden.response;

      const translated = yield* translateResponse(JSON.stringify(tc.input), tc.model);
      expect(JSON.parse(translated.body)).toEqual(tc.expected);
      expect(translated.usage).toEqual({
        cacheReadInputTokens: tc.usage.CacheReadInputTokens,
        inputTokens: tc.usage.InputTokens,
        outputTokens: tc.usage.OutputTokens,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("matches golden SSE stream fixture byte-for-byte", () =>
    Effect.gen(function* () {
      const golden = yield* loadGolden;
      const tc = golden.stream;

      const translated = yield* translateStream(tc.sseIn, tc.model);
      expect(translated.error).toBeUndefined();
      expect(translated.sseOut).toBe(tc.sseOut);
      expect(translated.result.started).toBe(tc.started);
      expect(translated.result.usage).toEqual({
        cacheReadInputTokens: tc.usage.CacheReadInputTokens,
        inputTokens: tc.usage.InputTokens,
        outputTokens: tc.usage.OutputTokens,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "translates request edge cases (merging turns, schema sanitization, images, tool_choice)",
    () =>
      Effect.gen(function* () {
        const res = yield* translateRequest(
          JSON.stringify({
            max_tokens: 0,
            messages: [
              { content: "part 1", role: "user" },
              {
                content: [
                  {
                    source: { data: "AAAA", media_type: "", type: "base64" },
                    type: "image",
                  },
                ],
                role: "user",
              },
              {
                content: [{ id: "tu_1", input: {}, name: "ping", type: "tool_use" }],
                role: "assistant",
              },
              {
                content: [
                  {
                    content: [
                      { text: "boom", type: "text" },
                      {
                        source: { data: "BBBB", media_type: "image/jpeg", type: "base64" },
                        type: "image",
                      },
                    ],
                    is_error: true,
                    tool_use_id: "tu_1",
                    type: "tool_result",
                  },
                ],
                role: "user",
              },
            ],
            model: "gemini-fallback",
            stop_sequences: ["STOP"],
            system: "Stay sharp.",
            temperature: 0,
            thinking: { type: "adaptive" },
            tool_choice: { name: "ping", type: "tool" },
            tools: [
              {
                input_schema: {
                  anyOf: [{ const: "fixed", title: "Const" }],
                  items: { additionalProperties: false, type: "string" },
                  type: "object",
                },
                name: "ping",
              },
            ],
            top_k: 40,
            top_p: 0.9,
          }),
          "",
          "",
          { generateHex: () => "0123456789abcdef" },
        );

        const parsed = JSON.parse(res.body) as Record<string, unknown>;
        expect(parsed.model).toBe("gemini-fallback");
        expect("project" in parsed).toBe(false);
        expect(parsed.requestId).toBe("agent-0123456789abcdef");

        const req = parsed.request as Record<string, unknown>;
        expect(req.systemInstruction).toEqual({ parts: [{ text: "Stay sharp." }], role: "user" });
        expect(req.toolConfig).toEqual({
          functionCallingConfig: { allowedFunctionNames: ["ping"], mode: "ANY" },
        });
        expect(req.generationConfig).toEqual({
          stopSequences: ["STOP"],
          temperature: 0,
          thinkingConfig: { includeThoughts: true },
          topK: 40,
          topP: 0.9,
        });

        const contents = req.contents as Array<Record<string, unknown>>;
        expect(contents).toHaveLength(3);
        expect(contents[0]).toEqual({
          parts: [{ text: "part 1" }, { inlineData: { data: "AAAA", mimeType: "image/png" } }],
          role: "user",
        });
        expect(contents[1]).toEqual({
          parts: [{ functionCall: { id: "tu_1", name: "ping" } }],
          role: "model",
        });
        expect(contents[2]).toEqual({
          parts: [
            { functionResponse: { id: "tu_1", name: "ping", response: { error: "boom" } } },
            { inlineData: { data: "BBBB", mimeType: "image/jpeg" } },
          ],
          role: "user",
        });

        const tools = req.tools as Array<Record<string, unknown>>;
        const decls = tools[0]?.functionDeclarations as Array<Record<string, unknown>>;
        expect(decls[0]?.parameters).toEqual({
          anyOf: [{ enum: ["fixed"] }],
          items: { type: "string" },
          type: "object",
        });

        const badImageErr = yield* Effect.flip(
          translateRequest(
            JSON.stringify({
              messages: [
                {
                  content: [{ source: { type: "url", url: "https://x" }, type: "image" }],
                  role: "user",
                },
              ],
              model: "m",
            }),
            "m",
            "p",
          ),
        );
        expect(badImageErr).toBeInstanceOf(AntigravityUnsupportedError);
        expect(badImageErr.message).toContain("image.url");
      }),
  );

  it.effect(
    "handles bare response, generated IDs, stream tool calls, truncation, and extractUsage",
    () =>
      Effect.gen(function* () {
        const bare = yield* translateResponse(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { args: { z: 1, a: 2 }, name: "run" } }],
                  role: "model",
                },
                finishReason: "MAX_TOKENS",
              },
            ],
            usageMetadata: {
              cachedContentTokenCount: 100,
              candidatesTokenCount: 12,
              promptTokenCount: 50,
              thoughtsTokenCount: 8,
            },
          }),
          "gemini-4",
          { generateHex: () => "deadbeef0102030405060708" },
        );
        const bareObj = JSON.parse(bare.body) as Record<string, unknown>;
        expect(bareObj.id).toBe("msg_deadbeef0102030405060708");
        expect(bareObj.stop_reason).toBe("tool_use");
        expect(bareObj.content).toEqual([
          {
            id: "toolu_deadbeef0102030405060708",
            input: { a: 2, z: 1 },
            name: "run",
            type: "tool_use",
          },
        ]);
        expect(bare.usage).toEqual({
          cacheReadInputTokens: 100,
          inputTokens: 0,
          outputTokens: 20,
        });

        const toolSse =
          'data: {"response":{"responseId":"msg_keep","candidates":[{"content":{"parts":[{"text":"Wait"}]}}]}}\n\n' +
          "data: invalid-json\n\n" +
          'data: {"response":{"responseId":"msg_keep","candidates":[{"content":{"parts":[{"functionCall":{"name":"bash","args":{"b":2,"a":1}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":30,"cachedContentTokenCount":10,"candidatesTokenCount":7,"thoughtsTokenCount":3}}}\n\n' +
          "data: [DONE]\n\n";

        const encoder = new TextEncoder();
        const bytes = encoder.encode(toolSse);
        const frames: Array<string> = [];
        const translator = createAntigravityStreamTranslator(
          "gemini-4",
          (frame) => {
            frames.push(frame);
          },
          { generateHex: () => "11223344556677889900aabb" },
        );
        for (let i = 0; i < bytes.length; i += 11) {
          translator.push(bytes.subarray(i, i + 11));
        }
        const streamRes = translator.finish();
        expect(streamRes.error).toBeUndefined();
        expect(streamRes.result.usage).toEqual({
          cacheReadInputTokens: 10,
          inputTokens: 20,
          outputTokens: 10,
        });
        const sseOut = frames.join("");
        expect(sseOut).toContain('"id":"msg_keep"');
        expect(sseOut).toContain('"id":"toolu_11223344556677889900aabb"');
        expect(sseOut).toContain('"partial_json":"{\\"a\\":1,\\"b\\":2}"');
        expect(sseOut).toContain('"stop_reason":"tool_use"');

        const truncated = yield* translateStream(
          'data: {"response":{"responseId":"r3","candidates":[{"content":{"parts":[{"text":"cut"}]}}]}}\n\n',
          "gemini-4",
        );
        expect(truncated.error).toBeInstanceOf(AntigravityStreamTruncatedError);
        expect(truncated.error?.message).toBe(ANTIGRAVITY_STREAM_TRUNCATED_MESSAGE);
        expect(truncated.sseOut).not.toContain("event: error");

        const extracted = extractUsage(
          'data: {"response":{"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}}\n\n' +
            'data: {"response":{"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":25,"candidatesTokenCount":40,"thoughtsTokenCount":5}}}\n\n',
        );
        expect(extracted).toEqual({
          cacheReadInputTokens: 25,
          inputTokens: 75,
          outputTokens: 45,
        });
        expect(extractUsage("no metadata here")).toEqual({
          cacheReadInputTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
        });
      }),
  );
});
