import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { modelFamily } from "../quota/quota.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly cacheCreation5m: number;
  readonly cacheCreation1h: number;
  readonly cacheReadInputTokens: number;
}

export const EMPTY_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheCreation5m: 0,
  cacheCreation1h: 0,
  cacheReadInputTokens: 0,
};

interface Price {
  readonly inUsd: number;
  readonly outUsd: number;
}

const CACHE_WRITE_5M_MULT = 1.25;
const CACHE_WRITE_1H_MULT = 2.0;
const CACHE_READ_MULT = 0.1;
const PER_MILLION = 1_000_000.0;

const PRICES: Readonly<Record<string, Price>> = {
  haiku: { inUsd: 1.0, outUsd: 5.0 },
  sonnet: { inUsd: 3.0, outUsd: 15.0 },
  opus: { inUsd: 5.0, outUsd: 25.0 },
  fable: { inUsd: 10.0, outUsd: 50.0 },
};

const LEGACY_PRICES: ReadonlyArray<{ readonly prefix: string; readonly rate: Price }> = [
  { prefix: "claude-opus-4-1", rate: { inUsd: 15.0, outUsd: 75.0 } },
  { prefix: "claude-opus-4-0", rate: { inUsd: 15.0, outUsd: 75.0 } },
  { prefix: "claude-opus-4-2025", rate: { inUsd: 15.0, outUsd: 75.0 } },
  { prefix: "claude-3-opus", rate: { inUsd: 15.0, outUsd: 75.0 } },
  { prefix: "claude-3-5-haiku", rate: { inUsd: 0.8, outUsd: 4.0 } },
  { prefix: "claude-3-haiku", rate: { inUsd: 0.25, outUsd: 1.25 } },
];

const FALLBACK_PRICE: Price = { inUsd: 15.0, outUsd: 75.0 };

const priceFor = (model: string): Price => {
  const m = model.toLowerCase();
  for (const legacy of LEGACY_PRICES) {
    if (m.startsWith(legacy.prefix)) {
      return legacy.rate;
    }
  }
  const fam = modelFamily(model);
  const byFamily = PRICES[fam];
  if (byFamily !== undefined) {
    return byFamily;
  }
  return FALLBACK_PRICE;
};

/**
 * Returns the estimated USD cost of token usage for an Anthropic model.
 * Cache writes bill per TTL when broken down; bare totals bill at the 5m rate.
 */
export const estimateUsd = (model: string, u: Usage): number => {
  const p = priceFor(model);
  let cacheWrite =
    u.cacheCreation5m * CACHE_WRITE_5M_MULT + u.cacheCreation1h * CACHE_WRITE_1H_MULT;
  if (u.cacheCreation5m === 0 && u.cacheCreation1h === 0) {
    cacheWrite = u.cacheCreationInputTokens * CACHE_WRITE_5M_MULT;
  }
  const cost =
    u.inputTokens * p.inUsd +
    u.outputTokens * p.outUsd +
    cacheWrite * p.inUsd +
    u.cacheReadInputTokens * p.inUsd * CACHE_READ_MULT;
  return cost / PER_MILLION;
};

const MaxTokensBodySchema = Schema.fromJsonString(
  Schema.Struct({
    max_tokens: Schema.optional(Schema.Number),
  }),
);

const decodeMaxTokens = Schema.decodeUnknownOption(MaxTokensBodySchema);

export interface RequestMaximumEstimate {
  readonly usd: number;
  readonly ok: boolean;
}

const toUtf8StringAndLength = (
  body: Uint8Array | string,
): { readonly text: string; readonly byteLength: number } => {
  if (typeof body === "string") {
    return { text: body, byteLength: textEncoder.encode(body).byteLength };
  }
  return { text: textDecoder.decode(body), byteLength: body.byteLength };
};

/**
 * Returns a conservative upper-bound USD reservation for an Anthropic request
 * before it is sent. Rejects bodies with missing or non-positive max_tokens.
 */
export const estimateRequestMaximumUsd = (
  model: string,
  body: Uint8Array | string,
): RequestMaximumEstimate => {
  const { text, byteLength } = toUtf8StringAndLength(body);
  const parsed = decodeMaxTokens(text);
  if (Option.isNone(parsed)) {
    return { usd: 0, ok: false };
  }
  const maxTokens = parsed.value.max_tokens;
  if (maxTokens === undefined || !Number.isInteger(maxTokens) || maxTokens <= 0) {
    return { usd: 0, ok: false };
  }
  return {
    usd: estimateUsd(model, {
      inputTokens: byteLength,
      cacheCreationInputTokens: byteLength,
      cacheCreation5m: 0,
      cacheCreation1h: byteLength,
      cacheReadInputTokens: 0,
      outputTokens: maxTokens,
    }),
    ok: true,
  };
};

const AnthropicUsageObjectSchema = Schema.fromJsonString(
  Schema.Struct({
    input_tokens: Schema.optional(Schema.Number),
    output_tokens: Schema.optional(Schema.Number),
    cache_creation_input_tokens: Schema.optional(Schema.Number),
    cache_creation: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          ephemeral_5m_input_tokens: Schema.optional(Schema.Number),
          ephemeral_1h_input_tokens: Schema.optional(Schema.Number),
        }),
      ),
    ),
    cache_read_input_tokens: Schema.optional(Schema.Number),
  }),
);

const decodeAnthropicUsageObject = Schema.decodeUnknownOption(AnthropicUsageObjectSchema);

const objectAfter = (s: string, from: number): string | undefined => {
  const start = s.indexOf("{", from);
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const c = s[i]!;
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (c === "\\") {
        esc = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
    } else if (c === "{") {
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        return s.slice(start, i + 1);
      }
    }
  }
  return undefined;
};

const safeInt = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) ? Math.trunc(value) : 0;

/**
 * Scans an Anthropic JSON response or SSE stream for "usage" objects and
 * returns the maximum of each token counter seen.
 */
export const extractUsage = (body: Uint8Array | string): Usage => {
  const s = typeof body === "string" ? body : textDecoder.decode(body);
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheCreationInputTokens = 0;
  let cacheCreation5m = 0;
  let cacheCreation1h = 0;
  let cacheReadInputTokens = 0;

  const needle = '"usage"';
  for (let i = 0; ;) {
    const j = s.indexOf(needle, i);
    if (j < 0) {
      break;
    }
    i = j + needle.length;
    const obj = objectAfter(s, i);
    if (obj === undefined) {
      continue;
    }
    const parsed = decodeAnthropicUsageObject(obj);
    if (Option.isNone(parsed)) {
      continue;
    }
    const u = parsed.value;
    inputTokens = Math.max(inputTokens, safeInt(u.input_tokens));
    outputTokens = Math.max(outputTokens, safeInt(u.output_tokens));
    cacheCreationInputTokens = Math.max(
      cacheCreationInputTokens,
      safeInt(u.cache_creation_input_tokens),
    );
    cacheCreation5m = Math.max(
      cacheCreation5m,
      safeInt(u.cache_creation?.ephemeral_5m_input_tokens),
    );
    cacheCreation1h = Math.max(
      cacheCreation1h,
      safeInt(u.cache_creation?.ephemeral_1h_input_tokens),
    );
    cacheReadInputTokens = Math.max(cacheReadInputTokens, safeInt(u.cache_read_input_tokens));
  }

  return {
    inputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheCreation5m,
    cacheCreation1h,
    cacheReadInputTokens,
  };
};
