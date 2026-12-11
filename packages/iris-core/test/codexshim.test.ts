import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  CodexShimNames,
  CodexShimUnrestorableError,
  CodexShimUnsupportedError,
  MAX_NAME_LENGTH,
  restoreJson,
  restoreSse,
  restoreStream,
  rewriteRequest,
  TERMINAL_ERROR_CODE,
} from "../src/codexshim/index.ts";

const ReverseEntrySchema = Schema.Struct({
  name: Schema.String,
  namespace: Schema.String,
});

const CodexShimCaseSchema = Schema.Struct({
  name: Schema.String,
  input: Schema.String,
  expected: Schema.String,
  changed: Schema.Boolean,
  flattened: Schema.Int,
  shortened: Schema.Int,
  dropped: Schema.NullOr(Schema.Array(Schema.String)),
  reverseMap: Schema.NullOr(Schema.Record(Schema.String, ReverseEntrySchema)),
  restoreIn: Schema.optional(Schema.String),
  restoreOut: Schema.optional(Schema.String),
  streamIn: Schema.optional(Schema.String),
  streamOut: Schema.optional(Schema.String),
});

const CodexShimGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    cases: Schema.Array(CodexShimCaseSchema),
  }),
);

const decodeGolden = Schema.decodeUnknownEffect(CodexShimGoldenSchema);

const TestLayer = Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto);

const chunkString = (input: string, size: number): ReadonlyArray<string> => {
  const chunks: Array<string> = [];
  for (let i = 0; i < input.length; i += size) {
    chunks.push(input.slice(i, i + size));
  }
  return chunks;
};

describe("codexshim", () => {
  it.effect("matches 100% of golden fixture cases byte for byte", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
      const raw = yield* fs.readFileString(path.join(goldenDir, "codexshim.json"));
      const fixture = yield* decodeGolden(raw);

      expect(fixture.cases).toHaveLength(5);

      for (const tc of fixture.cases) {
        const res = yield* rewriteRequest(tc.input);
        expect(res.body, `body mismatch in ${tc.name}`).toBe(tc.expected);
        expect(res.changed, `changed mismatch in ${tc.name}`).toBe(tc.changed);
        expect(res.flattened, `flattened mismatch in ${tc.name}`).toBe(tc.flattened);
        expect(res.shortened, `shortened mismatch in ${tc.name}`).toBe(tc.shortened);
        expect(res.dropped, `dropped mismatch in ${tc.name}`).toEqual(tc.dropped ?? []);

        if (tc.reverseMap === null) {
          expect(res.names, `expected no reverseMap in ${tc.name}`).toBeUndefined();
        } else {
          expect(res.names, `expected reverseMap in ${tc.name}`).toBeDefined();
          const gotRev: Record<string, { name: string; namespace: string }> = {};
          for (const [shim, tool] of res.names?.entries() ?? []) {
            gotRev[shim] = { name: tool.name, namespace: tool.namespace };
          }
          expect(gotRev, `reverseMap mismatch in ${tc.name}`).toEqual(tc.reverseMap);
        }

        if (tc.restoreIn !== undefined && tc.restoreOut !== undefined) {
          const restored = yield* restoreJson(tc.restoreIn, res.names);
          expect(restored, `restoreJson mismatch in ${tc.name}`).toBe(tc.restoreOut);
        }

        if (tc.streamIn !== undefined && tc.streamOut !== undefined) {
          const restoredSse = yield* restoreSse(tc.streamIn, res.names);
          expect(restoredSse, `restoreSse mismatch in ${tc.name}`).toBe(tc.streamOut);

          const streamed = yield* Stream.fromIterable(chunkString(tc.streamIn, 7)).pipe(
            (s) => restoreStream(s, res.names),
            Stream.mkString,
          );
          expect(streamed, `restoreStream chunked mismatch in ${tc.name}`).toBe(tc.streamOut);
        }
      }
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("rewrites tool_choice when forced hosted search or emptied tools", () =>
    Effect.gen(function* () {
      const onlySearch =
        '{"model":"m","tools":[{"type":"web_search_preview"}],"tool_choice":"required"}';
      const r1 = yield* rewriteRequest(onlySearch);
      expect(r1.changed).toBe(true);
      expect(r1.dropped).toEqual(["web_search_preview"]);
      expect(r1.body).toBe('{"model":"m","tools":[],"tool_choice":"auto"}');

      const forcedSearch =
        '{"model":"m","tools":[{"type":"web_search"},{"type":"function","name":"shell"}],"tool_choice":{"type":"web_search"}}';
      const r2 = yield* rewriteRequest(forcedSearch);
      expect(r2.body).toBe(
        '{"model":"m","tools":[{"type":"function","name":"shell"}],"tool_choice":"auto"}',
      );

      const forcedNs =
        '{"model":"m","tools":[{"type":"namespace","name":"mcp__cal","tools":[{"type":"function","name":"list"}]}],"tool_choice":{"type":"function","name":"list","namespace":"mcp__cal"}}';
      const r3 = yield* rewriteRequest(forcedNs);
      expect(r3.body).toBe(
        '{"model":"m","tools":[{"type":"function","name":"mcp__cal__list"}],"tool_choice":{"type":"function","name":"mcp__cal__list"}}',
      );
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("disambiguates flattened tool name colliding with a top-level tool", () =>
    Effect.gen(function* () {
      const body =
        '{"tools":[{"type":"function","name":"ns__run"},{"type":"namespace","name":"ns","tools":[{"type":"function","name":"run"}]}]}';
      const res = yield* rewriteRequest(body);
      expect(res.changed).toBe(true);
      expect(res.flattened).toBe(1);
      expect(res.names?.size).toBe(1);
      const entries = [...(res.names?.entries() ?? [])];
      expect(entries).toHaveLength(1);
      const [shim, orig] = entries[0]!;
      expect(shim).not.toBe("ns__run");
      expect(shim.length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
      expect(orig).toEqual({ namespace: "ns", name: "run" });
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("rejects unsupported namespace shapes with CodexShimUnsupportedError", () =>
    Effect.gen(function* () {
      const badShapes = [
        '{"tools":[{"type":"namespace","tools":[]}]}',
        '{"tools":[{"type":"namespace","name":"ns","tools":"not-a-list"}]}',
        '{"tools":[{"type":"namespace","name":"ns","tools":[123]}]}',
        '{"tools":[{"type":"namespace","name":"ns","tools":[{"type":"web_search","name":"x"}]}]}',
        '{"tools":[{"type":"namespace","name":"ns","tools":[{"type":"function"}]}]}',
      ];
      for (const body of badShapes) {
        const err = yield* Effect.flip(rewriteRequest(body));
        expect(err).toBeInstanceOf(CodexShimUnsupportedError);
        expect(err.message).toContain("unsupported Codex tool shape for a routed model:");
      }
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect(
    "fails restoreJson and emits response.failed in restoreStream on conflicting namespace",
    () =>
      Effect.gen(function* () {
        const names = new CodexShimNames(
          new Map([["mcp__cal__create", { namespace: "mcp__cal", name: "create" }]]),
        );
        const badReply =
          '{"id":"resp_1","output":[{"type":"function_call","name":"mcp__cal__create","namespace":"other_ns","arguments":"{}"}]}';

        const jsonErr = yield* Effect.flip(restoreJson(badReply, names));
        expect(jsonErr).toBeInstanceOf(CodexShimUnrestorableError);
        expect(jsonErr.message).toContain("other_ns");

        const badSse = `event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"function_call","name":"mcp__cal__create","namespace":"other_ns","arguments":"{}"}}\n\n`;
        const collected: Array<string> = [];
        const streamErr = yield* Effect.flip(
          restoreStream(Stream.make(badSse), names).pipe(
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                collected.push(chunk);
              }),
            ),
          ),
        );
        expect(streamErr).toBeInstanceOf(CodexShimUnrestorableError);
        const emitted = collected.join("");
        expect(emitted).toContain("event: response.failed\n");
        expect(emitted).toContain(`"code":"${TERMINAL_ERROR_CODE}"`);
      }),
  );

  it.effect("enforces maxEventBytes on restoreStream", () =>
    Effect.gen(function* () {
      const names = new CodexShimNames(
        new Map([["mcp__cal__create", { namespace: "mcp__cal", name: "create" }]]),
      );
      const hugeLine = `data: {"padding":"${"a".repeat(200)}"}\n\n`;
      const collected: Array<string> = [];
      const err = yield* Effect.flip(
        restoreStream(Stream.make(hugeLine), names, { maxEventBytes: 64 }).pipe(
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              collected.push(chunk);
            }),
          ),
        ),
      );
      expect(err).toBeInstanceOf(CodexShimUnrestorableError);
      expect(err.message).toContain("cannot be held to restore it");
      expect(collected.join("")).toContain("event: response.failed\n");
    }),
  );

  it.effect("restores argument events and preserves non-JSON / unchanged bodies", () =>
    Effect.gen(function* () {
      const unchanged = yield* rewriteRequest("not json");
      expect(unchanged.changed).toBe(false);
      expect(unchanged.body).toBe("not json");

      const names = new CodexShimNames(
        new Map([["mcp__cal__create", { namespace: "mcp__cal", name: "create" }]]),
      );
      const argEvent =
        '{"type":"response.function_call_arguments.done","name":"mcp__cal__create","arguments":"{}"}';
      const restored = yield* restoreJson(argEvent, names);
      expect(restored).toBe(
        '{"type":"response.function_call_arguments.done","name":"create","namespace":"mcp__cal","arguments":"{}"}',
      );
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});
