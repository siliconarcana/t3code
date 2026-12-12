import type { ProviderId } from "@lathe/iris-contract/status";

import { estimateUsd, type Usage } from "./billing.ts";
import { OpenAIPricer, type OpenAICostEstimate, type OpenAIRate } from "./openai.ts";

interface PrefixRate {
  readonly prefix: string;
  readonly rate: OpenAIRate;
}

// Ordered most-specific prefix first so variants like `gpt-5.4-mini` match before `gpt-5.4`.
const CODEX_LIST_RATES: ReadonlyArray<PrefixRate> = [
  { prefix: "gpt-6.3-astra", rate: { inUsd: 8.0, outUsd: 40.0, cachedInUsd: 0.4 } },
  { prefix: "gpt-6.2-astra", rate: { inUsd: 8.0, outUsd: 40.0, cachedInUsd: 0.4 } },
  { prefix: "gpt-6.2-sol", rate: { inUsd: 2.0, outUsd: 10.0, cachedInUsd: 0.1 } },
  { prefix: "gpt-6.1-terra", rate: { inUsd: 1.0, outUsd: 5.0, cachedInUsd: 0.05 } },
  { prefix: "gpt-6.1-sol", rate: { inUsd: 2.0, outUsd: 10.0, cachedInUsd: 0.1 } },
  { prefix: "gpt-6-astra", rate: { inUsd: 10.0, outUsd: 50.0, cachedInUsd: 1.0 } },
  { prefix: "gpt-6-luna", rate: { inUsd: 0.1, outUsd: 0.5, cachedInUsd: 0.01 } },
  { prefix: "gpt-6-sol", rate: { inUsd: 2.0, outUsd: 10.0, cachedInUsd: 0.2 } },
  { prefix: "gpt-5.6-cyber", rate: { inUsd: 12.5, outUsd: 75.0, cachedInUsd: 1.25 } },
  { prefix: "gpt-5.6-sol", rate: { inUsd: 5.5, outUsd: 33.0, cachedInUsd: 0.55 } },
  { prefix: "gpt-5.6-terra", rate: { inUsd: 2.0, outUsd: 12.0, cachedInUsd: 0.2 } },
  { prefix: "gpt-5.6-luna", rate: { inUsd: 0.2, outUsd: 1.2, cachedInUsd: 0.02 } },
  { prefix: "gpt-5.5-pro", rate: { inUsd: 30.0, outUsd: 180.0, cachedInUsd: 0 } },
  { prefix: "gpt-5.5", rate: { inUsd: 5.0, outUsd: 30.0, cachedInUsd: 0.5 } },
  { prefix: "gpt-5.4-pro", rate: { inUsd: 30.0, outUsd: 180.0, cachedInUsd: 0 } },
  { prefix: "gpt-5.4-mini", rate: { inUsd: 0.75, outUsd: 4.5, cachedInUsd: 0.075 } },
  { prefix: "gpt-5.4-nano", rate: { inUsd: 0.2, outUsd: 1.25, cachedInUsd: 0.02 } },
  { prefix: "gpt-5.4", rate: { inUsd: 2.5, outUsd: 15.0, cachedInUsd: 0.25 } },
  { prefix: "gpt-5.3-codex", rate: { inUsd: 1.75, outUsd: 14.0, cachedInUsd: 0.175 } },
  { prefix: "gpt-5.2-pro", rate: { inUsd: 21.0, outUsd: 168.0, cachedInUsd: 0 } },
  { prefix: "gpt-5.2-codex", rate: { inUsd: 1.75, outUsd: 14.0, cachedInUsd: 0.175 } },
  { prefix: "gpt-5.2", rate: { inUsd: 1.75, outUsd: 14.0, cachedInUsd: 0.175 } },
  { prefix: "gpt-5.1-codex-mini", rate: { inUsd: 0.25, outUsd: 2.0, cachedInUsd: 0.03 } },
  { prefix: "gpt-5.1", rate: { inUsd: 1.25, outUsd: 10.0, cachedInUsd: 0.125 } },
  { prefix: "gpt-5-mini", rate: { inUsd: 0.25, outUsd: 2.0, cachedInUsd: 0.03 } },
  { prefix: "gpt-5-nano", rate: { inUsd: 0.05, outUsd: 0.4, cachedInUsd: 0.01 } },
  { prefix: "gpt-5", rate: { inUsd: 1.25, outUsd: 10.0, cachedInUsd: 0.125 } },
];

const GEMINI_LIST_RATES: ReadonlyArray<PrefixRate> = [
  { prefix: "gemini-4-argon", rate: { inUsd: 4.0, outUsd: 20.0, cachedInUsd: 0.2 } },
  { prefix: "gemini-4-carbon", rate: { inUsd: 4.0, outUsd: 20.0, cachedInUsd: 0.2 } },
  { prefix: "gemini-4-neon", rate: { inUsd: 3.0, outUsd: 15.0, cachedInUsd: 0.15 } },
  { prefix: "gemini-4-hydrogen", rate: { inUsd: 1.5, outUsd: 7.5, cachedInUsd: 0.075 } },
  { prefix: "gemini-3.8-flash", rate: { inUsd: 0.825, outUsd: 4.125, cachedInUsd: 0.0825 } },
  { prefix: "gemini-3.7-flash", rate: { inUsd: 0.75, outUsd: 3.75, cachedInUsd: 0.075 } },
  { prefix: "gemini-3.6-flash", rate: { inUsd: 0.75, outUsd: 3.75, cachedInUsd: 0.075 } },
  { prefix: "gemini-3.5-flash-lite", rate: { inUsd: 0.3, outUsd: 2.5, cachedInUsd: 0.03 } },
  { prefix: "gemini-3.5-flash", rate: { inUsd: 1.5, outUsd: 9.0, cachedInUsd: 0.15 } },
  { prefix: "gemini-3.1-flash-lite", rate: { inUsd: 0.25, outUsd: 1.5, cachedInUsd: 0.025 } },
  { prefix: "gemini-3.1-pro", rate: { inUsd: 2.0, outUsd: 12.0, cachedInUsd: 0.2 } },
  { prefix: "gemini-3-pro", rate: { inUsd: 2.0, outUsd: 12.0, cachedInUsd: 0.2 } },
  { prefix: "gemini-3-flash", rate: { inUsd: 0.5, outUsd: 3.0, cachedInUsd: 0.05 } },
  { prefix: "gemini-2.5-flash-lite", rate: { inUsd: 0.1, outUsd: 0.4, cachedInUsd: 0.01 } },
  { prefix: "gemini-2.5-flash", rate: { inUsd: 0.3, outUsd: 2.5, cachedInUsd: 0.03 } },
  { prefix: "gemini-2.5-pro", rate: { inUsd: 1.25, outUsd: 10.0, cachedInUsd: 0.125 } },
];

function stripVendorPrefix(model: string): string {
  const lower = model.trim().toLowerCase();
  const slash = lower.indexOf("/");
  return slash >= 0 ? lower.slice(slash + 1) : lower;
}

function matchPrefixRate(model: string, table: ReadonlyArray<PrefixRate>): OpenAIRate | undefined {
  const normalized = stripVendorPrefix(model);
  if (normalized === "") return undefined;
  for (const entry of table) {
    if (normalized.startsWith(entry.prefix)) {
      return entry.rate;
    }
  }
  return undefined;
}

export function lookupDefaultCodexRate(model: string): OpenAIRate | undefined {
  return matchPrefixRate(model, CODEX_LIST_RATES);
}

export function lookupDefaultGeminiRate(model: string): OpenAIRate | undefined {
  return matchPrefixRate(model, GEMINI_LIST_RATES);
}

/**
 * Estimates list-price equivalent USD cost for subscription providers
 * (Anthropic, OpenAI Codex, Antigravity/Gemini) when no route-specific
 * pricing table is configured. OpenRouter stays strictly route-priced.
 */
export function estimateProviderListPriceUsd(
  provider: ProviderId,
  model: string,
  usage: Usage,
): OpenAICostEstimate {
  if (provider === "anthropic") {
    return { usd: estimateUsd(model, usage), known: true };
  }
  if (provider === "openai_codex" || provider === "openai_api") {
    const rate = lookupDefaultCodexRate(model);
    if (!rate) return { usd: 0, known: false };
    return new OpenAIPricer({ [model]: rate }).estimateUsd(model, usage);
  }
  if (provider === "antigravity") {
    const rate = lookupDefaultGeminiRate(model);
    if (!rate) return { usd: 0, known: false };
    return new OpenAIPricer({ [model]: rate }).estimateUsd(model, usage);
  }
  return { usd: 0, known: false };
}
