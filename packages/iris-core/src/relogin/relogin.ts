import type { ProviderId } from "@lathe/iris-contract/status";
import {
  reloginMethodForProvider,
  type ReloginMethod,
  type ReloginSessionStatus,
  type ReloginSessionView,
} from "@lathe/iris-contract/relogin";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";

export const PASTE_TTL_MS = 10 * 60 * 1000;
export const DEVICE_TTL_MS = 15 * 60 * 1000;
export const RETENTION_MS = 2 * 60 * 1000;

export const EMAIL_CODE_MESSAGE =
  "That is Claude's email sign-in code: enter it on Claude's sign-in page. " +
  "After you approve, Claude shows a long code with a # in it; paste that here.";

const textEncoder = new TextEncoder();

export const ReloginErrorCode = Schema.Literals([
  "session_not_found",
  "bad_code",
  "email_code",
  "provider_unavailable",
  "wrong_mode",
  "busy",
  "identity_mismatch",
  "save_failed",
  "exchange_failed",
  "install_failed",
  "denied",
]);
export type ReloginErrorCode = typeof ReloginErrorCode.Type;

export class ReloginError extends Schema.TaggedError<ReloginError>()("ReloginError", {
  code: ReloginErrorCode,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface ReloginIdentity {
  readonly accountUuid?: string | undefined;
  readonly orgUuid?: string | undefined;
  readonly accountId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly email?: string | undefined;
}

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

export interface ReloginSession {
  readonly sessionId: string;
  readonly accountName: string;
  readonly provider: ProviderId;
  readonly method: ReloginMethod;
  readonly status: ReloginSessionStatus;
  readonly authorizeUrl?: string | undefined;
  readonly verificationUri?: string | undefined;
  readonly userCode?: string | undefined;
  readonly deviceAuthId?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly state?: string | undefined;
  readonly pkceVerifier?: string | undefined;
  readonly pkceChallenge?: string | undefined;
  readonly triedCodes: ReadonlyArray<string>;
  readonly expectedIdentity?: ReloginIdentity | undefined;
  readonly errorCode?: ReloginErrorCode | undefined;
  readonly error?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly updatedAt: number;
  readonly endedAt?: number | undefined;
}

export function isTerminalReloginStatus(status: ReloginSessionStatus): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "expired" || status === "cancelled"
  );
}

export function resolveReloginMethod(
  provider: ProviderId,
  requested: ReloginMethod | undefined,
):
  | { readonly ok: true; readonly method: ReloginMethod }
  | { readonly ok: false; readonly code: "wrong_mode"; readonly detail: string } {
  const method = reloginMethodForProvider(provider);
  if (requested === undefined || requested === method) {
    return { ok: true, method };
  }
  return {
    ok: false,
    code: "wrong_mode",
    detail:
      method === "device"
        ? "This account signs in with a device code"
        : "This account signs in by pasting the code from its provider's sign-in page",
  };
}

export function isSessionRetained(
  session: ReloginSession,
  nowMs: number,
  retentionMs: number = RETENTION_MS,
): boolean {
  if (!isTerminalReloginStatus(session.status)) {
    return true;
  }
  const endedAt = session.endedAt ?? session.updatedAt;
  return nowMs <= endedAt + retentionMs;
}

export function toReloginSessionView(session: ReloginSession): ReloginSessionView {
  return {
    sessionId: session.sessionId,
    accountName: session.accountName,
    provider: session.provider,
    method: session.method,
    status: session.status,
    ...(session.authorizeUrl !== undefined ? { authorizeUrl: session.authorizeUrl } : {}),
    ...(session.verificationUri !== undefined ? { verificationUri: session.verificationUri } : {}),
    ...(session.userCode !== undefined ? { userCode: session.userCode } : {}),
    ...(session.error !== undefined ? { error: session.error } : {}),
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    updatedAt: session.updatedAt,
  };
}

export const generatePkce = Effect.fn("iris.relogin.generatePkce")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const bytes = yield* random.randomBytes(32);
  const verifier = Base64Url.encode(bytes);
  const hashed = yield* digest.digest(Digest.sha256, textEncoder.encode(verifier));
  const challenge = Base64Url.encode(hashed);
  return { verifier, challenge } satisfies PkcePair;
});

export const generateOAuthState = Effect.fn("iris.relogin.generateOAuthState")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(32);
  return Base64Url.encode(bytes);
});

export const generateSessionId = Effect.fn("iris.relogin.generateSessionId")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(16);
  return Hex.encode(bytes);
});

export interface ParsedAuthCode {
  readonly code: string;
  readonly state: string;
}

export function parseAuthCode(pasted: string): ParsedAuthCode {
  const trimmed = pasted.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      const code = (parsed.searchParams.get("code") ?? "").trim();
      if (code !== "") {
        return {
          code,
          state: (parsed.searchParams.get("state") ?? "").trim(),
        };
      }
    } catch {
      // Fall through to hash-delimited or bare code parsing.
    }
  }
  const hashIndex = trimmed.indexOf("#");
  if (hashIndex >= 0) {
    return {
      code: trimmed.slice(0, hashIndex),
      state: trimmed.slice(hashIndex + 1),
    };
  }
  return { code: trimmed, state: "" };
}

export function looksLikeEmailCode(code: string): boolean {
  let digits = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code.charCodeAt(i);
    if (ch >= 0x30 && ch <= 0x39) {
      digits++;
    } else if (ch !== 0x2d && ch !== 0x20) {
      return false;
    }
  }
  return digits >= 4 && digits <= 10;
}

export function checkIdentityMatch(params: {
  readonly accountName: string;
  readonly provider: ProviderId;
  readonly expected?: ReloginIdentity | undefined;
  readonly actual?: ReloginIdentity | undefined;
}): ReloginError | undefined {
  if (!params.expected || !params.actual) {
    return undefined;
  }
  const useAccountId =
    params.provider === "openai_codex" ||
    params.provider === "openai_api" ||
    params.provider === "antigravity";
  const want = useAccountId
    ? (params.expected.accountId ?? "")
    : (params.expected.accountUuid ?? "");
  const have = useAccountId ? (params.actual.accountId ?? "") : (params.actual.accountUuid ?? "");
  if (want === "" || have === "" || want === have) {
    return undefined;
  }
  const who = params.actual.email ? `${params.actual.email} (${have})` : have;
  return new ReloginError({
    code: "identity_mismatch",
    detail: `signed in as a different account: signed in as ${who}, but ${params.accountName} belongs to ${want}`,
  });
}

export function startPasteRelogin(params: {
  readonly sessionId: string;
  readonly accountName: string;
  readonly provider: ProviderId;
  readonly authorizeUrl: string;
  readonly state: string;
  readonly pkceVerifier: string;
  readonly pkceChallenge?: string | undefined;
  readonly expectedIdentity?: ReloginIdentity | undefined;
  readonly nowMs: number;
  readonly ttlMs?: number | undefined;
}): ReloginSession {
  const ttlMs = params.ttlMs ?? PASTE_TTL_MS;
  return {
    sessionId: params.sessionId,
    accountName: params.accountName,
    provider: params.provider,
    method: "paste",
    status: "awaiting_user",
    authorizeUrl: params.authorizeUrl,
    state: params.state,
    pkceVerifier: params.pkceVerifier,
    ...(params.pkceChallenge !== undefined ? { pkceChallenge: params.pkceChallenge } : {}),
    triedCodes: [],
    ...(params.expectedIdentity !== undefined ? { expectedIdentity: params.expectedIdentity } : {}),
    createdAt: params.nowMs,
    expiresAt: params.nowMs + ttlMs,
    updatedAt: params.nowMs,
  };
}

export function startDeviceRelogin(params: {
  readonly sessionId: string;
  readonly accountName: string;
  readonly provider: ProviderId;
  readonly verificationUri: string;
  readonly userCode: string;
  readonly deviceAuthId: string;
  readonly pollIntervalMs?: number | undefined;
  readonly expectedIdentity?: ReloginIdentity | undefined;
  readonly nowMs: number;
  readonly ttlMs?: number | undefined;
}): ReloginSession {
  const ttlMs = params.ttlMs ?? DEVICE_TTL_MS;
  return {
    sessionId: params.sessionId,
    accountName: params.accountName,
    provider: params.provider,
    method: "device",
    status: "awaiting_user",
    verificationUri: params.verificationUri,
    userCode: params.userCode,
    deviceAuthId: params.deviceAuthId,
    ...(params.pollIntervalMs !== undefined ? { pollIntervalMs: params.pollIntervalMs } : {}),
    triedCodes: [],
    ...(params.expectedIdentity !== undefined ? { expectedIdentity: params.expectedIdentity } : {}),
    createdAt: params.nowMs,
    expiresAt: params.nowMs + ttlMs,
    updatedAt: params.nowMs,
  };
}

export function expireReloginSession(session: ReloginSession, nowMs: number): ReloginSession {
  const waiting = session.status === "pending" || session.status === "awaiting_user";
  if (waiting && nowMs > session.expiresAt) {
    return {
      ...session,
      status: "expired",
      errorCode: undefined,
      error: "the login timed out",
      updatedAt: nowMs,
      endedAt: nowMs,
    };
  }
  return session;
}

export type CancelReloginResult =
  | { readonly ok: true; readonly session: ReloginSession }
  | { readonly ok: false; readonly session: ReloginSession; readonly error: ReloginError };

export function cancelReloginSession(session: ReloginSession, nowMs: number): CancelReloginResult {
  const current = expireReloginSession(session, nowMs);
  if (isTerminalReloginStatus(current.status)) {
    return {
      ok: false,
      session: current,
      error: new ReloginError({
        code: "session_not_found",
        detail: "login session not found or expired",
      }),
    };
  }
  return {
    ok: true,
    session: {
      ...current,
      status: "cancelled",
      updatedAt: nowMs,
      endedAt: nowMs,
    },
  };
}

export type SubmitPasteCodeResult =
  | {
      readonly ok: true;
      readonly session: ReloginSession;
      readonly code: string;
      readonly state: string;
      readonly pkceVerifier: string;
    }
  | {
      readonly ok: false;
      readonly session: ReloginSession;
      readonly error: ReloginError;
    };

export function submitPasteCode(
  session: ReloginSession,
  codeOrUrl: string,
  nowMs: number,
): SubmitPasteCodeResult {
  const current = expireReloginSession(session, nowMs);
  if (current.method !== "paste") {
    return {
      ok: false,
      session: current,
      error: new ReloginError({
        code: "wrong_mode",
        detail: "this login does not take a pasted code",
      }),
    };
  }
  if (current.status === "verifying") {
    return {
      ok: false,
      session: current,
      error: new ReloginError({
        code: "busy",
        detail: "a code is already being exchanged",
      }),
    };
  }
  if (isTerminalReloginStatus(current.status)) {
    return {
      ok: false,
      session: current,
      error: new ReloginError({
        code: "session_not_found",
        detail: "login session not found or expired",
      }),
    };
  }

  const { code, state } = parseAuthCode(codeOrUrl);

  if (current.provider !== "antigravity" && state === "" && looksLikeEmailCode(code)) {
    const error = new ReloginError({
      code: "email_code",
      detail: EMAIL_CODE_MESSAGE,
    });
    return {
      ok: false,
      session: {
        ...current,
        errorCode: "email_code",
        error: EMAIL_CODE_MESSAGE,
        updatedAt: nowMs,
      },
      error,
    };
  }

  const wrongState = state !== "" && current.state !== undefined && state !== current.state;
  const alreadyTried = current.triedCodes.includes(code);
  if (code === "" || wrongState || alreadyTried) {
    const error = new ReloginError({
      code: "bad_code",
      detail: "that code did not work",
    });
    return {
      ok: false,
      session: {
        ...current,
        errorCode: "bad_code",
        error: "that code did not work",
        updatedAt: nowMs,
      },
      error,
    };
  }

  const nextSession: ReloginSession = {
    ...current,
    status: "verifying",
    triedCodes: [...current.triedCodes, code],
    errorCode: undefined,
    error: undefined,
    updatedAt: nowMs,
  };
  return {
    ok: true,
    session: nextSession,
    code,
    state: current.state ?? "",
    pkceVerifier: current.pkceVerifier ?? "",
  };
}

export function reopenPasteSession(
  session: ReloginSession,
  params: {
    readonly kind: "bad_code" | "provider_unavailable";
    readonly unburnCode?: string | undefined;
    readonly nowMs: number;
  },
): ReloginSession {
  if (isTerminalReloginStatus(session.status)) {
    return session;
  }
  const triedCodes =
    params.kind === "provider_unavailable" && params.unburnCode !== undefined
      ? session.triedCodes.filter((c) => c !== params.unburnCode)
      : session.triedCodes;
  const message =
    params.kind === "provider_unavailable"
      ? "login provider unavailable"
      : "that code did not work";
  return {
    ...session,
    status: "awaiting_user",
    triedCodes,
    errorCode: params.kind,
    error: message,
    updatedAt: params.nowMs,
  };
}

export type DevicePollOutcome =
  | { readonly kind: "pending" }
  | { readonly kind: "transient_error" }
  | { readonly kind: "denied"; readonly detail?: string | undefined }
  | { readonly kind: "approved" };

export type DevicePollTransition =
  | { readonly action: "continue"; readonly session: ReloginSession }
  | { readonly action: "exchange"; readonly session: ReloginSession }
  | { readonly action: "stop"; readonly session: ReloginSession; readonly error?: ReloginError };

export function applyDevicePollOutcome(
  session: ReloginSession,
  outcome: DevicePollOutcome,
  nowMs: number,
): DevicePollTransition {
  const current = expireReloginSession(session, nowMs);
  if (current.method !== "device") {
    return {
      action: "stop",
      session: current,
      error: new ReloginError({
        code: "wrong_mode",
        detail: "this login is not a device-code flow",
      }),
    };
  }
  if (isTerminalReloginStatus(current.status)) {
    return { action: "stop", session: current };
  }
  if (outcome.kind === "pending" || outcome.kind === "transient_error") {
    return { action: "continue", session: current };
  }
  if (outcome.kind === "denied") {
    const detail =
      outcome.detail ?? "the device code was denied or is no longer valid; start again";
    const error = new ReloginError({ code: "denied", detail });
    return {
      action: "stop",
      session: {
        ...current,
        status: "failed",
        errorCode: "denied",
        error: detail,
        updatedAt: nowMs,
        endedAt: nowMs,
      },
      error,
    };
  }
  return {
    action: "exchange",
    session: {
      ...current,
      status: "verifying",
      errorCode: undefined,
      error: undefined,
      updatedAt: nowMs,
    },
  };
}

export type ReloginExchangeOutcome =
  | {
      readonly kind: "token";
      readonly identity?: ReloginIdentity | undefined;
      readonly persisted?: boolean | undefined;
    }
  | { readonly kind: "exchange_failed" }
  | { readonly kind: "install_failed" };

export type CompleteReloginResult =
  | {
      readonly ok: true;
      readonly session: ReloginSession;
      readonly warning?: ReloginError | undefined;
    }
  | {
      readonly ok: false;
      readonly session: ReloginSession;
      readonly error: ReloginError;
    };

export function completeReloginExchange(
  session: ReloginSession,
  outcome: ReloginExchangeOutcome,
  nowMs: number,
): CompleteReloginResult {
  if (isTerminalReloginStatus(session.status)) {
    return {
      ok: false,
      session,
      error: new ReloginError({
        code: "session_not_found",
        detail: "login session not found or expired",
      }),
    };
  }

  if (outcome.kind === "exchange_failed") {
    const detail = "the approved login could not be exchanged; start again";
    const error = new ReloginError({ code: "exchange_failed", detail });
    return {
      ok: false,
      session: {
        ...session,
        status: "failed",
        errorCode: "exchange_failed",
        error: detail,
        updatedAt: nowMs,
        endedAt: nowMs,
      },
      error,
    };
  }

  if (outcome.kind === "install_failed") {
    const detail = "the credential could not be installed";
    const error = new ReloginError({ code: "install_failed", detail });
    return {
      ok: false,
      session: {
        ...session,
        status: "failed",
        errorCode: "install_failed",
        error: detail,
        updatedAt: nowMs,
        endedAt: nowMs,
      },
      error,
    };
  }

  const mismatch = checkIdentityMatch({
    accountName: session.accountName,
    provider: session.provider,
    expected: session.expectedIdentity,
    actual: outcome.identity,
  });
  if (mismatch) {
    return {
      ok: false,
      session: {
        ...session,
        status: "failed",
        errorCode: "identity_mismatch",
        error: mismatch.detail,
        updatedAt: nowMs,
        endedAt: nowMs,
      },
      error: mismatch,
    };
  }

  if (outcome.persisted === false) {
    const detail = "logged in, but the credential could not be saved";
    const warning = new ReloginError({ code: "save_failed", detail });
    return {
      ok: true,
      session: {
        ...session,
        status: "succeeded",
        errorCode: "save_failed",
        error: detail,
        updatedAt: nowMs,
        endedAt: nowMs,
      },
      warning,
    };
  }

  return {
    ok: true,
    session: {
      ...session,
      status: "succeeded",
      errorCode: undefined,
      error: undefined,
      updatedAt: nowMs,
      endedAt: nowMs,
    },
  };
}
