import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  createOpenAIStreamTranslator,
  OPENAI_STREAM_TRUNCATED_MESSAGE,
  OpenAIUnsupportedError,
  translateRequest,
  translateResponse,
  translateStream,
} from "../src/translate/openai/index.ts";

const OpenAIGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    requests: Schema.Array(
      Schema.Struct({
        errorContains: Schema.optional(Schema.String),
        expected: Schema.optional(Schema.Unknown),
        input: Schema.Unknown,
        name: Schema.String,
        targetModel: Schema.String,
        unsupported: Schema.optional(Schema.Boolean),
      }),
    ),
    responses: Schema.Array(
      Schema.Struct({
        expected: Schema.Unknown,
        input: Schema.Unknown,
        name: Schema.String,
        requestedModel: Schema.String,
      }),
    ),
    streams: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        requestedModel: Schema.String,
        sseIn: Schema.String,
        sseOut: Schema.String,
        started: Schema.Boolean,
        truncated: Schema.Boolean,
        usage: Schema.Struct({
          CacheReadInputTokens: Schema.Number,
          InputTokens: Schema.Number,
          OutputTokens: Schema.Number,
        }),
      }),
    ),
  }),
);

const decodeOpenAIGolden = Schema.decodeUnknownEffect(OpenAIGoldenSchema);

const loadGolden = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
  const raw = yield* fs.readFileString(path.join(goldenDir, "openai_translate.json"));
  return yield* decodeOpenAIGolden(raw);
});

const sse = (payload: Record<string, unknown>): string =>
  `event: ${String(payload.type)}\ndata: ${JSON.stringify(payload)}\n\n`;

interface ParsedSseEvent {
  readonly name: string;
  readonly data: Record<string, unknown>;
}

const parseAnthropicSse = (raw: string): ReadonlyArray<ParsedSseEvent> => {
  const out: Array<ParsedSseEvent> = [];
  for (const frame of raw.split("\n\n")) {
    const trimmed = frame.trim();
    if (trimmed === "") {
      continue;
    }
    let name = "";
    let data = "";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event: ")) {
        name = line.slice("event: ".length);
      } else if (line.startsWith("data: ")) {
        data = line.slice("data: ".length);
      }
    }
    out.push({
      data: data === "" ? {} : (JSON.parse(data) as Record<string, unknown>),
      name,
    });
  }
  return out;
};

describe("openai protocol translator", () => {
  it.effect("matches all 7 golden request fixtures", () =>
    Effect.gen(function* () {
      const golden = yield* loadGolden;
      expect(golden.requests).toHaveLength(7);

      for (const tc of golden.requests) {
        const inputJson = JSON.stringify(tc.input);
        if (tc.errorContains !== undefined) {
          const err = yield* Effect.flip(translateRequest(inputJson, tc.targetModel));
          expect(err.message, tc.name).toContain(tc.errorContains);
          if (tc.unsupported === true) {
            expect(err, tc.name).toBeInstanceOf(OpenAIUnsupportedError);
          }
        } else {
          const out = yield* translateRequest(inputJson, tc.targetModel);
          expect(JSON.parse(out), tc.name).toEqual(tc.expected);
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("matches all 2 golden non-streaming response fixtures", () =>
    Effect.gen(function* () {
      const golden = yield* loadGolden;
      expect(golden.responses).toHaveLength(2);

      for (const tc of golden.responses) {
        const out = yield* translateResponse(JSON.stringify(tc.input), tc.requestedModel);
        expect(JSON.parse(out), tc.name).toEqual(tc.expected);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("matches all 2 golden SSE stream fixtures byte-for-byte", () =>
    Effect.gen(function* () {
      const golden = yield* loadGolden;
      expect(golden.streams).toHaveLength(2);

      for (const tc of golden.streams) {
        const out = yield* translateStream(tc.sseIn, tc.requestedModel);
        expect(out.sseOut, tc.name).toBe(tc.sseOut);
        expect(out.result.started, tc.name).toBe(tc.started);
        expect(out.result.usage.inputTokens, tc.name).toBe(tc.usage.InputTokens);
        expect(out.result.usage.outputTokens, tc.name).toBe(tc.usage.OutputTokens);
        expect(out.result.usage.cacheReadInputTokens, tc.name).toBe(tc.usage.CacheReadInputTokens);
        expect(out.error?.truncated ?? false, tc.name).toBe(tc.truncated);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("translates request edge cases (schemas, thinking buckets, tool results, errors)", () =>
    Effect.gen(function* () {
      const normalized = yield* translateRequest(
        JSON.stringify({
          max_tokens: 100,
          messages: [
            {
              content: [
                { signature: "sig-abc", thinking: "pondering", type: "thinking" },
                { data: "enc", type: "redacted_thinking" },
                { id: "call_1", input: {}, name: "Read", type: "tool_use" },
              ],
              role: "assistant",
            },
            {
              content: [
                {
                  content: [{ text: "permission denied", type: "text" }, { type: "image" }],
                  is_error: true,
                  tool_use_id: "call_1",
                  type: "tool_result",
                },
                { text: "now fix it", type: "text" },
              ],
              role: "user",
            },
          ],
          model: "m",
          stream: true,
          temperature: 0,
          thinking: { budget_tokens: 40, type: "enabled" },
          tool_choice: { type: "any" },
          tools: [
            {
              input_schema: {
                items: { type: "object" },
                properties: { nested: { type: "object" } },
                type: "object",
              },
              name: "NoArgs",
            },
          ],
        }),
        "gpt-5.4",
      );
      const parsed = JSON.parse(normalized) as Record<string, unknown>;
      expect(parsed.stream).toBe(true);
      expect(parsed.temperature).toBe(0);
      expect(parsed.tool_choice).toBe("required");
      expect(parsed.reasoning).toEqual({ effort: "low" });
      expect(normalized).not.toContain("sig-abc");
      expect(normalized).not.toContain("pondering");

      const tools = parsed.tools as Array<Record<string, unknown>>;
      const params = tools[0]?.parameters as Record<string, unknown>;
      const nested = (params.properties as Record<string, unknown>).nested as Record<
        string,
        unknown
      >;
      expect(nested.properties).toEqual({});
      expect((params.items as Record<string, unknown>).properties).toEqual({});

      const inputItems = parsed.input as Array<Record<string, unknown>>;
      expect(inputItems.map((it) => it.type ?? `message:${String(it.role)}`)).toEqual([
        "function_call",
        "function_call_output",
        "message:user",
      ]);
      expect(inputItems[1]?.output).toBe(
        "[tool error] permission denied\n[image omitted: not representable in a tool result]",
      );

      const disabled = JSON.parse(
        yield* translateRequest(
          JSON.stringify({
            max_tokens: 10,
            messages: [{ content: "hi", role: "user" }],
            model: "m",
            thinking: { type: "disabled" },
          }),
          "gpt-5.4",
        ),
      ) as Record<string, unknown>;
      expect("reasoning" in disabled).toBe(false);
      expect("stream" in disabled).toBe(false);

      const stopSeqErr = yield* Effect.flip(
        translateRequest(
          JSON.stringify({
            max_tokens: 10,
            messages: [{ content: "hi", role: "user" }],
            model: "m",
            stop_sequences: ["END"],
          }),
          "gpt-5.4",
        ),
      );
      expect(stopSeqErr).toBeInstanceOf(OpenAIUnsupportedError);
      expect(stopSeqErr.message).toContain("stop_sequences");

      const topPErr = yield* Effect.flip(
        translateRequest(
          JSON.stringify({
            max_tokens: 10,
            messages: [{ content: "hi", role: "user" }],
            model: "m",
            top_p: 0.5,
          }),
          "gpt-5.4",
        ),
      );
      expect(topPErr).toBeInstanceOf(OpenAIUnsupportedError);
      expect(topPErr.message).toContain("top_p");
    }),
  );

  it.effect("surfaces refusal and malformed tool arguments in non-streaming responses", () =>
    Effect.gen(function* () {
      const refusalOut = JSON.parse(
        yield* translateResponse(
          JSON.stringify({
            id: "",
            output: [
              {
                content: [{ refusal: "I cannot help with that.", type: "refusal" }],
                role: "assistant",
                type: "message",
              },
            ],
            status: "completed",
            usage: {
              input_tokens: 10,
              input_tokens_details: { cached_tokens: 20 },
              output_tokens: 5,
            },
          }),
          "gpt-sol",
        ),
      ) as Record<string, unknown>;
      expect(refusalOut.id).toBe("msg_openai");
      expect(refusalOut.stop_reason).toBe("refusal");
      expect(refusalOut.content).toEqual([{ text: "I cannot help with that.", type: "text" }]);
      expect((refusalOut.usage as Record<string, unknown>).input_tokens).toBe(0);

      const badArgsOut = JSON.parse(
        yield* translateResponse(
          JSON.stringify({
            id: "resp_bad",
            output: [
              {
                arguments: "{not-json",
                call_id: "call_x",
                name: "Bash",
                type: "function_call",
              },
            ],
            status: "completed",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          "gpt-sol",
        ),
      ) as Record<string, unknown>;
      expect(badArgsOut.content).toEqual([
        {
          id: "call_x",
          input: { _raw_arguments: "{not-json" },
          name: "Bash",
          type: "tool_use",
        },
      ]);
    }),
  );

  it.effect("streams text, interleaved tool calls, reasoning omission, and CRLF framing", () =>
    Effect.gen(function* () {
      const streamIn =
        sse({ response: { id: "r", model: "m" }, type: "response.created" }) +
        sse({
          item: { id: "rs_1", type: "reasoning" },
          output_index: 0,
          type: "response.output_item.added",
        }) +
        sse({
          item: { encrypted_content: "secret", id: "rs_1", type: "reasoning" },
          output_index: 0,
          type: "response.output_item.done",
        }) +
        sse({
          item: { id: "msg_1", role: "assistant", type: "message" },
          output_index: 1,
          type: "response.output_item.added",
        }) +
        sse({ delta: "Hello", item_id: "msg_1", type: "response.output_text.delta" }) +
        sse({ item: { id: "msg_1" }, type: "response.output_item.done" }) +
        sse({
          item: { call_id: "call_a", id: "fc_a", name: "Read", type: "function_call" },
          output_index: 2,
          type: "response.output_item.added",
        }) +
        sse({
          item: { call_id: "call_b", id: "fc_b", name: "Write", type: "function_call" },
          output_index: 3,
          type: "response.output_item.added",
        }) +
        sse({
          delta: '{"a":',
          item_id: "fc_a",
          type: "response.function_call_arguments.delta",
        }) +
        sse({
          delta: '{"b":',
          item_id: "fc_b",
          type: "response.function_call_arguments.delta",
        }) +
        sse({ delta: "1}", item_id: "fc_a", type: "response.function_call_arguments.delta" }) +
        sse({ delta: "2}", item_id: "fc_b", type: "response.function_call_arguments.delta" }) +
        sse({
          response: {
            status: "completed",
            usage: {
              input_tokens: 100,
              input_tokens_details: { cached_tokens: 40 },
              output_tokens: 20,
            },
          },
          type: "response.completed",
        });

      const out = yield* translateStream(streamIn, "gpt-sol");
      expect(out.error).toBeUndefined();
      expect(out.result.started).toBe(true);
      expect(out.result.usage).toEqual({
        cacheReadInputTokens: 40,
        inputTokens: 60,
        outputTokens: 20,
      });
      expect(out.sseOut).not.toContain("secret");

      const events = parseAnthropicSse(out.sseOut);
      expect(events[0]?.name).toBe("message_start");
      expect(events[events.length - 1]?.name).toBe("message_stop");

      const stopIndexes = events
        .filter((e) => e.name === "content_block_stop")
        .map((e) => e.data.index);
      expect(stopIndexes).toEqual([0, 1, 2]);

      const partialByIndex = new Map<number, string>();
      for (const e of events) {
        if (e.name === "content_block_delta") {
          const delta = e.data.delta as Record<string, unknown>;
          if (delta.type === "input_json_delta") {
            const idx = e.data.index as number;
            partialByIndex.set(idx, (partialByIndex.get(idx) ?? "") + String(delta.partial_json));
          }
        }
      }
      expect(JSON.parse(partialByIndex.get(1) ?? "")).toEqual({ a: 1 });
      expect(JSON.parse(partialByIndex.get(2) ?? "")).toEqual({ b: 2 });

      const crlfPayload =
        'event: response.created\r\ndata: {"type":"response.created","response":{"id":"r"}}\r\n\r\n' +
        'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","item_id":"m1","delta":"crlf"}\r\n\r\n' +
        'event: response.completed\r\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1,"output_tokens":2}}}\r\n\r\n';

      const encoder = new TextEncoder();
      const bytes = encoder.encode(crlfPayload);
      const chunks: Array<string> = [];
      const translator = createOpenAIStreamTranslator("m", (frame) => {
        chunks.push(frame);
      });
      for (let i = 0; i < bytes.length; i += 7) {
        translator.push(bytes.subarray(i, i + 7));
      }
      const chunked = translator.finish();
      expect(chunked.error).toBeUndefined();
      expect(chunks.join("")).toContain("crlf");
    }),
  );

  it.effect("handles stream errors, failed response usage, late deltas, and orphan args", () =>
    Effect.gen(function* () {
      const failedIn =
        sse({ response: { id: "r" }, type: "response.created" }) +
        sse({ delta: "partial", item_id: "m1", type: "response.output_text.delta" }) +
        sse({
          response: {
            status: "failed",
            usage: {
              input_tokens: 50000,
              input_tokens_details: { cached_tokens: 10000 },
              output_tokens: 4000,
            },
          },
          type: "response.failed",
        });
      const failedOut = yield* translateStream(failedIn, "m");
      expect(failedOut.error).toBeDefined();
      expect(failedOut.error?.truncated).toBe(false);
      expect(failedOut.result.usage).toEqual({
        cacheReadInputTokens: 10000,
        inputTokens: 40000,
        outputTokens: 4000,
      });

      const orphanIn =
        sse({ response: { id: "r" }, type: "response.created" }) +
        sse({
          delta: '{"a":1}',
          item_id: "ghost",
          type: "response.function_call_arguments.delta",
        });
      const orphanOut = yield* translateStream(orphanIn, "m");
      expect(orphanOut.error?.message).toContain("ghost");
      expect(orphanOut.sseOut).toContain("event: error");

      const lateIn =
        sse({ response: { id: "r" }, type: "response.created" }) +
        sse({ delta: "first", item_id: "m1", type: "response.output_text.delta" }) +
        sse({ item: { id: "m1" }, type: "response.output_item.done" }) +
        sse({ delta: "late", item_id: "m1", type: "response.output_text.delta" });
      const lateOut = yield* translateStream(lateIn, "m");
      expect(lateOut.error?.message).toContain("after its block closed");

      const malformedIn =
        sse({ response: { id: "r" }, type: "response.created" }) +
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":"not-an-object"}\n\n';
      const malformedOut = yield* translateStream(malformedIn, "m");
      expect(malformedOut.error?.message).toContain("parse output item");

      const emptyOut = yield* translateStream("", "m");
      expect(emptyOut.error?.truncated).toBe(true);
      expect(emptyOut.error?.message).toBe(OPENAI_STREAM_TRUNCATED_MESSAGE);
    }),
  );
});
