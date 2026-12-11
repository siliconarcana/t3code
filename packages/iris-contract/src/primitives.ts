import * as Schema from "effect/Schema";

export const ProviderId = Schema.Literals([
  "anthropic",
  "openai_codex",
  "openai_api",
  "openrouter",
  "antigravity",
]);
export type ProviderId = typeof ProviderId.Type;

export const AccountType = Schema.Literals(["oauth", "api_key"]);
export type AccountType = typeof AccountType.Type;

export function accountTypeForProvider(provider: ProviderId): AccountType {
  return provider === "openrouter" || provider === "openai_api" ? "api_key" : "oauth";
}
