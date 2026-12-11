import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const GoldenManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    sourceRepo: Schema.Literal("iris-v1-go"),
    files: Schema.Array(Schema.String),
  }),
);

const GoldenPayloadSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

const decodeManifest = Schema.decodeUnknownEffect(GoldenManifestSchema);
const decodePayload = Schema.decodeUnknownEffect(GoldenPayloadSchema);

const EXPECTED_TOP_LEVEL_KEYS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "antigravity_translate.json": ["request", "response", "stream"],
  "billing.json": [
    "estimateRequestMax",
    "extractUsageAnthropicJSON",
    "extractUsageAnthropicSSE",
    "extractUsageOpenAI",
  ],
  "codexshim.json": ["cases"],
  "forecast.json": ["accounts", "forecast", "now", "t0"],
  "jev.json": ["invalidRequests", "valid"],
  "message.json": ["extract", "insertField", "rewriteAccountUUID", "setModel", "stripModelSuffix"],
  "openai_translate.json": ["requests", "responses", "streams"],
  "quota.json": ["modelFamilies", "parseAndClassify"],
  "selector.json": ["apiSpend", "cases", "fableThreshold", "now", "threshold"],
};

describe("Go gateway (Iris v1) golden fixtures", () => {
  it.effect("loads and validates manifest.json and all 9 golden fixture files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));

      const entries = (yield* fs.readDirectory(goldenDir))
        .filter((name) => name.endsWith(".json"))
        .sort();
      expect(entries).toHaveLength(10);

      const manifestRaw = yield* fs.readFileString(path.join(goldenDir, "manifest.json"));
      const manifest = yield* decodeManifest(manifestRaw);

      expect(manifest.files).toHaveLength(9);
      expect([...manifest.files, "manifest.json"].sort()).toEqual(entries);

      for (const fileName of manifest.files) {
        const raw = yield* fs.readFileString(path.join(goldenDir, fileName));
        const parsed = yield* decodePayload(raw);
        const expectedKeys = EXPECTED_TOP_LEVEL_KEYS[fileName];
        expect(expectedKeys, `Unexpected fixture file ${fileName}`).toBeDefined();
        for (const key of expectedKeys ?? []) {
          expect(parsed[key], `Missing key '${key}' in ${fileName}`).toBeDefined();
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
