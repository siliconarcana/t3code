import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  estimateProviderListPriceUsd,
  estimateRequestMaximumUsd,
  estimateUsd,
  extractUsage,
  extractUsageOpenAI,
  OpenAIPricer,
} from "../src/billing/index.ts";

const UsageGoldenSchema = Schema.Struct({
  InputTokens: Schema.Number,
  OutputTokens: Schema.Number,
  CacheCreationInputTokens: Schema.Number,
  CacheCreation5m: Schema.Number,
  CacheCreation1h: Schema.Number,
  CacheReadInputTokens: Schema.Number,
});

const BillingGoldenSchema = Schema.fromJsonString(
  Schema.Struct({
    estimateRequestMax: Schema.Struct({
      model: Schema.String,
      body: Schema.String,
      maxUsd: Schema.Number,
      ok: Schema.Boolean,
    }),
    extractUsageAnthropicJSON: Schema.Struct({
      input: Schema.String,
      usage: UsageGoldenSchema,
      sonnetUsd: Schema.Number,
      opusUsd: Schema.Number,
      legacyOpus41Usd: Schema.Number,
      fableUsd: Schema.Number,
    }),
    extractUsageAnthropicSSE: Schema.Struct({
      input: Schema.String,
      usage: UsageGoldenSchema,
      haikuUsd: Schema.Number,
    }),
    extractUsageOpenAI: Schema.Struct({
      input: Schema.String,
      usage: UsageGoldenSchema,
      knownPriceUsd: Schema.Number,
      knownOk: Schema.Boolean,
      unknownPriceUsd: Schema.Number,
      unknownOk: Schema.Boolean,
    }),
  }),
);

const decodeBillingGolden = Schema.decodeUnknownEffect(BillingGoldenSchema);

const loadBillingGolden = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const goldenDir = yield* path.fromFileUrl(new URL("./golden", import.meta.url));
  const raw = yield* fs.readFileString(path.join(goldenDir, "billing.json"));
  return yield* decodeBillingGolden(raw);
});

const toGoldenUsage = (u: ReturnType<typeof extractUsage>) => ({
  InputTokens: u.inputTokens,
  OutputTokens: u.outputTokens,
  CacheCreationInputTokens: u.cacheCreationInputTokens,
  CacheCreation5m: u.cacheCreation5m,
  CacheCreation1h: u.cacheCreation1h,
  CacheReadInputTokens: u.cacheReadInputTokens,
});

describe("billing", () => {
  it.effect("matches 100% of billing.json golden cases", () =>
    Effect.gen(function* () {
      const golden = yield* loadBillingGolden;

      const jsonUsage = extractUsage(golden.extractUsageAnthropicJSON.input);
      expect(toGoldenUsage(jsonUsage)).toEqual(golden.extractUsageAnthropicJSON.usage);
      expect(estimateUsd("claude-sonnet-4-6", jsonUsage)).toBeCloseTo(
        golden.extractUsageAnthropicJSON.sonnetUsd,
        12,
      );
      expect(estimateUsd("claude-opus-4-6", jsonUsage)).toBeCloseTo(
        golden.extractUsageAnthropicJSON.opusUsd,
        12,
      );
      expect(estimateUsd("claude-opus-4-1-20250805", jsonUsage)).toBeCloseTo(
        golden.extractUsageAnthropicJSON.legacyOpus41Usd,
        12,
      );
      expect(estimateUsd("claude-fable-5", jsonUsage)).toBeCloseTo(
        golden.extractUsageAnthropicJSON.fableUsd,
        12,
      );

      const sseUsage = extractUsage(golden.extractUsageAnthropicSSE.input);
      expect(toGoldenUsage(sseUsage)).toEqual(golden.extractUsageAnthropicSSE.usage);
      expect(estimateUsd("claude-haiku-4-5-20251001", sseUsage)).toBeCloseTo(
        golden.extractUsageAnthropicSSE.haikuUsd,
        12,
      );

      const oaUsage = extractUsageOpenAI(golden.extractUsageOpenAI.input);
      expect(toGoldenUsage(oaUsage)).toEqual(golden.extractUsageOpenAI.usage);

      const pricer = new OpenAIPricer({
        "gpt-5.4": {
          inUsd: 2.5,
          cachedInUsd: 0.25,
          outUsd: 10.0,
          longContextThresholdTokens: 200_000,
          longContextInMult: 2.0,
          longContextOutMult: 1.5,
        },
      });
      const known = pricer.estimateUsd("gpt-5.4", oaUsage);
      expect(known.known).toBe(golden.extractUsageOpenAI.knownOk);
      expect(known.usd).toBeCloseTo(golden.extractUsageOpenAI.knownPriceUsd, 12);

      const unknown = pricer.estimateUsd("gpt-unknown", oaUsage);
      expect(unknown.known).toBe(golden.extractUsageOpenAI.unknownOk);
      expect(unknown.usd).toBe(golden.extractUsageOpenAI.unknownPriceUsd);

      const maxEst = estimateRequestMaximumUsd(
        golden.estimateRequestMax.model,
        golden.estimateRequestMax.body,
      );
      expect(maxEst.ok).toBe(golden.estimateRequestMax.ok);
      expect(maxEst.usd).toBeCloseTo(golden.estimateRequestMax.maxUsd, 12);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("enforces long-context surcharges and rejects unbounded requests", () => {
    const pricer = new OpenAIPricer({
      "gpt-5.6-sol": {
        inUsd: 5,
        outUsd: 30,
        cacheWrite1hUsd: 6,
        longContextThresholdTokens: 272_000,
        longContextInMult: 2,
        longContextOutMult: 1.5,
      },
    });
    const over = pricer.estimateUsd("gpt-5.6-sol", {
      inputTokens: 300_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 0,
      cacheCreation5m: 0,
      cacheCreation1h: 0,
      cacheReadInputTokens: 0,
    });
    expect(over.known).toBe(true);
    expect(over.usd).toBeCloseTo((300_000 * 5 * 2) / 1e6 + 30 * 1.5, 12);

    expect(estimateRequestMaximumUsd("claude-sonnet-4-6", "{}").ok).toBe(false);
    expect(pricer.estimateRequestMaximumUsd("gpt-5.6-sol", "{}").ok).toBe(false);
    expect(
      pricer.estimateRequestMaximumUsd(
        "gpt-5.6-sol",
        '{"model":"gpt-5.6-sol","max_output_tokens":1000}',
      ).ok,
    ).toBe(true);
  });

  it("estimates list-price USD for Codex and Gemini/Antigravity models by prefix", () => {
    const codexEst = estimateProviderListPriceUsd("openai_codex", "gpt-6.2-sol", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 0,
      cacheCreation5m: 0,
      cacheCreation1h: 0,
      cacheReadInputTokens: 10_000_000,
    });
    expect(codexEst.known).toBe(true);
    // $2 in + $10 out + 10 * $0.10 cache read = $13
    expect(codexEst.usd).toBeCloseTo(13.0, 12);

    const geminiEst = estimateProviderListPriceUsd("antigravity", "gemini-4-neon-high", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 0,
      cacheCreation5m: 0,
      cacheCreation1h: 0,
      cacheReadInputTokens: 10_000_000,
    });
    expect(geminiEst.known).toBe(true);
    // $3 in + $15 out + 10 * $0.15 cache read = $19.50
    expect(geminiEst.usd).toBeCloseTo(19.5, 12);

    const unknownEst = estimateProviderListPriceUsd("antigravity", "unknown", {
      inputTokens: 100,
      outputTokens: 100,
      cacheCreationInputTokens: 0,
      cacheCreation5m: 0,
      cacheCreation1h: 0,
      cacheReadInputTokens: 0,
    });
    expect(unknownEst.known).toBe(false);
    expect(unknownEst.usd).toBe(0);
  });
});
