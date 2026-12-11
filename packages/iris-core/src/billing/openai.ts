import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { EMPTY_USAGE, type RequestMaximumEstimate, type Usage } from "./billing.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const PER_MILLION = 1_000_000.0;

export interface OpenAIRate {
  readonly inUsd: number;
  readonly cachedInUsd?: number | undefined;
  readonly cacheWriteUsd?: number | undefined;
  readonly cacheWrite1hUsd?: number | undefined;
  readonly outUsd: number;
  readonly longContextThresholdTokens?: number | undefined;
  readonly longContextInMult?: number | undefined;
  readonly longContextOutMult?: number | undefined;
}

export interface OpenAICostEstimate {
  readonly usd: number;
  readonly known: boolean;
}

const MaxOutputTokensBodySchema = Schema.fromJsonString(
  Schema.Struct({
    max_output_tokens: Schema.optional(Schema.Number),
  }),
);

const decodeMaxOutputTokens = Schema.decodeUnknownOption(MaxOutputTokensBodySchema);

const OpenAIUsageReplySchema = Schema.fromJsonString(
  Schema.Struct({
    usage: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          input_tokens: Schema.optional(Schema.Number),
          output_tokens: Schema.optional(Schema.Number),
          input_tokens_details: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                cached_tokens: Schema.optional(Schema.Number),
              }),
            ),
          ),
        }),
      ),
    ),
  }),
);

const decodeOpenAIUsageReply = Schema.decodeUnknownOption(OpenAIUsageReplySchema);

const safeInt = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) ? Math.trunc(value) : 0;

/**
 * Prices OpenAI / OpenRouter models from an operator-supplied table. Models
 * absent from the table report known: false rather than zero.
 */
export class OpenAIPricer {
  readonly prices: Readonly<Record<string, OpenAIRate>>;

  constructor(prices: Readonly<Record<string, OpenAIRate>>) {
    this.prices = prices;
  }

  estimateUsd(model: string, u: Usage): OpenAICostEstimate {
    const cacheWrites = Math.max(u.cacheCreationInputTokens, u.cacheCreation5m + u.cacheCreation1h);
    return this.estimateBoundUsd(model, u, u.inputTokens + u.cacheReadInputTokens + cacheWrites);
  }

  estimateBoundUsd(model: string, u: Usage, promptTokens: number): OpenAICostEstimate {
    const rate = this.prices[model];
    if (rate === undefined) {
      return { usd: 0, known: false };
    }
    let inMult = 1.0;
    let outMult = 1.0;
    const threshold = rate.longContextThresholdTokens ?? 0;
    if (threshold > 0 && promptTokens > threshold) {
      if ((rate.longContextInMult ?? 0) > 0) {
        inMult = rate.longContextInMult!;
      }
      if ((rate.longContextOutMult ?? 0) > 0) {
        outMult = rate.longContextOutMult!;
      }
    }
    const cachedInUsd = rate.cachedInUsd ?? 0;
    const cacheWriteUsd = rate.cacheWriteUsd ?? 0;
    const cacheWrite1hUsd = rate.cacheWrite1hUsd ?? 0;

    let cost =
      u.inputTokens * rate.inUsd * inMult +
      u.outputTokens * rate.outUsd * outMult +
      u.cacheReadInputTokens * cachedInUsd * inMult;
    let cacheWrite = u.cacheCreation5m * cacheWriteUsd + u.cacheCreation1h * cacheWrite1hUsd;
    if (u.cacheCreation5m === 0 && u.cacheCreation1h === 0) {
      cacheWrite = u.cacheCreationInputTokens * cacheWriteUsd;
    }
    cost += cacheWrite * inMult;
    return { usd: cost / PER_MILLION, known: true };
  }

  estimateRequestMaximumUsd(model: string, body: Uint8Array | string): RequestMaximumEstimate {
    if (this.prices[model] === undefined) {
      return { usd: 0, ok: false };
    }
    const text = typeof body === "string" ? body : textDecoder.decode(body);
    const byteLength =
      typeof body === "string" ? textEncoder.encode(body).byteLength : body.byteLength;
    const parsed = decodeMaxOutputTokens(text);
    if (Option.isNone(parsed)) {
      return { usd: 0, ok: false };
    }
    const maxOutputTokens = parsed.value.max_output_tokens;
    if (
      maxOutputTokens === undefined ||
      !Number.isInteger(maxOutputTokens) ||
      maxOutputTokens <= 0
    ) {
      return { usd: 0, ok: false };
    }
    const est = this.estimateUsd(model, {
      ...EMPTY_USAGE,
      inputTokens: byteLength,
      outputTokens: maxOutputTokens,
    });
    return { usd: est.usd, ok: est.known };
  }
}

/**
 * Reads token usage from an OpenAI Responses JSON payload, splitting cached
 * tokens out of input_tokens so the result is comparable with Anthropic usage.
 */
export const extractUsageOpenAI = (body: Uint8Array | string): Usage => {
  const text = typeof body === "string" ? body : textDecoder.decode(body);
  const parsed = decodeOpenAIUsageReply(text);
  if (Option.isNone(parsed) || parsed.value.usage === undefined || parsed.value.usage === null) {
    return EMPTY_USAGE;
  }
  const usage = parsed.value.usage;
  const cached = safeInt(usage.input_tokens_details?.cached_tokens);
  const totalInput = safeInt(usage.input_tokens);
  const fresh = Math.max(0, totalInput - cached);
  return {
    inputTokens: fresh,
    outputTokens: safeInt(usage.output_tokens),
    cacheCreationInputTokens: 0,
    cacheCreation5m: 0,
    cacheCreation1h: 0,
    cacheReadInputTokens: cached,
  };
};
