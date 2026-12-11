import * as Schema from "effect/Schema";

import { ProviderId } from "./primitives.ts";

export const ReloginMethod = Schema.Literals(["paste", "device"]);
export type ReloginMethod = typeof ReloginMethod.Type;

// Each OAuth provider has one sign-in flow. The device flow is OpenAI's.
export function reloginMethodForProvider(provider: ProviderId): ReloginMethod {
  return provider === "openai_codex" ? "device" : "paste";
}

export const ReloginSessionStatus = Schema.Literals([
  "pending",
  "awaiting_user",
  "verifying",
  "succeeded",
  "failed",
  "expired",
  "cancelled",
]);
export type ReloginSessionStatus = typeof ReloginSessionStatus.Type;

export const ReloginSessionView = Schema.Struct({
  sessionId: Schema.String,
  accountName: Schema.String,
  provider: ProviderId,
  method: ReloginMethod,
  status: ReloginSessionStatus,
  authorizeUrl: Schema.optional(Schema.String),
  verificationUri: Schema.optional(Schema.String),
  userCode: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
  updatedAt: Schema.Int,
});
export type ReloginSessionView = typeof ReloginSessionView.Type;
