import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  extractModel,
  extractSessionId,
  extractUserId,
  insertField,
  rewriteAccountUuid,
  setModel,
  stripModelSuffix,
} from "../src/message/index.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const MessageGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    extract: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        body: Schema.String,
        model: Schema.String,
        userId: Schema.String,
        sessionId: Schema.String,
      }),
    ),
    insertField: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        body: Schema.String,
        key: Schema.String,
        value: Schema.String,
        expected: Schema.String,
        inserted: Schema.Boolean,
      }),
    ),
    rewriteAccountUUID: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        body: Schema.String,
        uuid: Schema.String,
        expected: Schema.String,
        unchanged: Schema.Boolean,
      }),
    ),
    setModel: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        body: Schema.String,
        target: Schema.String,
        expected: Schema.String,
        ok: Schema.Boolean,
      }),
    ),
    stripModelSuffix: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        body: Schema.String,
        expected: Schema.String,
      }),
    ),
  }),
);

const decodeMessageGolden = Schema.decodeUnknownEffect(MessageGoldenSchema);

const loadMessageGolden = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
  const raw = yield* fs.readFileString(path.join(goldenDir, "message.json"));
  return yield* decodeMessageGolden(raw);
});

describe("message", () => {
  it.effect("matches 100% of message.json golden cases", () =>
    Effect.gen(function* () {
      const golden = yield* loadMessageGolden;

      for (const tc of golden.extract) {
        const bytes = textEncoder.encode(tc.body);
        expect(extractModel(bytes), `extract.model:${tc.name}`).toBe(tc.model);
        expect(extractUserId(bytes), `extract.userId:${tc.name}`).toBe(tc.userId);
        expect(extractSessionId(bytes), `extract.sessionId:${tc.name}`).toBe(tc.sessionId);
      }

      for (const tc of golden.rewriteAccountUUID) {
        const bytes = textEncoder.encode(tc.body);
        const out = rewriteAccountUuid(bytes, tc.uuid);
        expect(textDecoder.decode(out), `rewriteAccountUUID:${tc.name}`).toBe(tc.expected);
        expect(textDecoder.decode(out) === tc.body, `rewriteAccountUUID.unchanged:${tc.name}`).toBe(
          tc.unchanged,
        );
        if (tc.unchanged) {
          expect(out).toBe(bytes);
        }
      }

      for (const tc of golden.setModel) {
        const bytes = textEncoder.encode(tc.body);
        const res = setModel(bytes, tc.target);
        expect(textDecoder.decode(res.body), `setModel.body:${tc.name}`).toBe(tc.expected);
        expect(res.ok, `setModel.ok:${tc.name}`).toBe(tc.ok);
      }

      for (const tc of golden.stripModelSuffix) {
        const bytes = textEncoder.encode(tc.body);
        const out = stripModelSuffix(bytes);
        expect(textDecoder.decode(out), `stripModelSuffix:${tc.name}`).toBe(tc.expected);
      }

      for (const tc of golden.insertField) {
        const bytes = textEncoder.encode(tc.body);
        const res = insertField(bytes, tc.key, tc.value);
        expect(textDecoder.decode(res.body), `insertField.body:${tc.name}`).toBe(tc.expected);
        expect(res.inserted, `insertField.inserted:${tc.name}`).toBe(tc.inserted);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("handles nested model fields, legacy session UUIDs, and non-object insertField rejections", () => {
    const nested = textEncoder.encode(
      '{"max_tokens":10,"messages":[{"content":[{"id":"t1","input":{"model":"claude-opus-4-8","prompt":"cat"},"name":"gen","type":"tool_use"}],"role":"assistant"}],"model":"claude-opus-4-8"}',
    );
    const rewritten = setModel(nested, "claude-opus-5");
    expect(rewritten.ok).toBe(true);
    expect(textDecoder.decode(rewritten.body)).toBe(
      '{"max_tokens":10,"messages":[{"content":[{"id":"t1","input":{"model":"claude-opus-4-8","prompt":"cat"},"name":"gen","type":"tool_use"}],"role":"assistant"}],"model":"claude-opus-5"}',
    );

    const legacyBody = textEncoder.encode(
      '{"model":"claude-fable-5","metadata":{"user_id":"user_ab12cd34_account_11111111-2222-3333-4444-555555555555_session_aaaabbbb-cccc-dddd-eeee-ffff00001111"}}',
    );
    expect(extractSessionId(legacyBody)).toBe("aaaabbbb-cccc-dddd-eeee-ffff00001111");

    for (const invalid of ["[]", "not json", "", '{"model":', '{"model":"m","x":null}']) {
      const bytes = textEncoder.encode(invalid);
      const res = insertField(bytes, "x", "1");
      expect(res.inserted).toBe(false);
      expect(res.body).toBe(bytes);
    }

    const leadingWs = textEncoder.encode(' \n{ "model":"m"}');
    const inserted = insertField(leadingWs, "max_output_tokens", "32768");
    expect(inserted.inserted).toBe(true);
    expect(textDecoder.decode(inserted.body)).toBe(' \n{"max_output_tokens":32768, "model":"m"}');
  });
});
