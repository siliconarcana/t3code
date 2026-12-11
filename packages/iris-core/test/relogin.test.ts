import { ReloginSessionView } from "@lathe/iris-contract/relogin";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  applyDevicePollOutcome,
  cancelReloginSession,
  completeReloginExchange,
  DEVICE_TTL_MS,
  EMAIL_CODE_MESSAGE,
  expireReloginSession,
  generateOAuthState,
  generatePkce,
  generateSessionId,
  isSessionRetained,
  looksLikeEmailCode,
  parseAuthCode,
  PASTE_TTL_MS,
  reopenPasteSession,
  resolveReloginMethod,
  RETENTION_MS,
  startDeviceRelogin,
  startPasteRelogin,
  submitPasteCode,
  toReloginSessionView,
} from "../src/relogin/index.ts";

const decodeSessionView = Schema.decodeUnknownSync(ReloginSessionView);

const CryptoTestLayer = Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto);

const T0 = 1_791_288_000_000;

describe("relogin state machine", () => {
  it("signs each provider in with its own method and refuses another provider's flow", () => {
    expect(resolveReloginMethod("anthropic", undefined)).toEqual({ ok: true, method: "paste" });
    expect(resolveReloginMethod("antigravity", "paste")).toEqual({ ok: true, method: "paste" });
    expect(resolveReloginMethod("openai_codex", undefined)).toEqual({ ok: true, method: "device" });

    const claudeDevice = resolveReloginMethod("anthropic", "device");
    expect(claudeDevice.ok).toBe(false);
    if (!claudeDevice.ok) expect(claudeDevice.code).toBe("wrong_mode");
    expect(resolveReloginMethod("openai_codex", "paste").ok).toBe(false);
  });

  it("completes paste OAuth happy path and projects valid ReloginSessionView", () => {
    const started = startPasteRelogin({
      sessionId: "0123456789abcdef0123456789abcdef",
      accountName: "claude-1",
      provider: "anthropic",
      authorizeUrl: "https://claude.ai/oauth/authorize?state=csrf-123&code_challenge=ch-1",
      state: "csrf-123",
      pkceVerifier: "verifier-secret",
      expectedIdentity: { accountUuid: "acct-uuid-1" },
      nowMs: T0,
    });

    expect(started.status).toBe("awaiting_user");
    expect(started.expiresAt).toBe(T0 + PASTE_TTL_MS);

    const startView = decodeSessionView(toReloginSessionView(started));
    expect(startView.authorizeUrl).toContain("state=csrf-123");
    expect("pkceVerifier" in startView).toBe(false);
    expect("state" in startView).toBe(false);

    const submitted = submitPasteCode(started, "  auth-code-999#csrf-123\n", T0 + 5_000);
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) {
      return;
    }
    expect(submitted.code).toBe("auth-code-999");
    expect(submitted.state).toBe("csrf-123");
    expect(submitted.pkceVerifier).toBe("verifier-secret");
    expect(submitted.session.status).toBe("verifying");

    const busy = submitPasteCode(submitted.session, "another-code#csrf-123", T0 + 6_000);
    expect(busy.ok).toBe(false);
    if (!busy.ok) {
      expect(busy.error.code).toBe("busy");
    }

    const completed = completeReloginExchange(
      submitted.session,
      { kind: "token", identity: { accountUuid: "acct-uuid-1", email: "user@example.com" } },
      T0 + 7_000,
    );
    expect(completed.ok).toBe(true);
    expect(completed.session.status).toBe("succeeded");

    const doneView = decodeSessionView(toReloginSessionView(completed.session));
    expect(doneView.status).toBe("succeeded");
    expect(doneView.error).toBeUndefined();
  });

  it("parses callback URLs, hash-delimited codes, bare codes, and email codes", () => {
    expect(
      parseAuthCode(
        "  http://localhost:51121/oauth-callback?code=4%2F0AQlEd8&state=st-abc&scope=email  ",
      ),
    ).toEqual({ code: "4/0AQlEd8", state: "st-abc" });

    expect(parseAuthCode("https://example.com/cb?code=google-code")).toEqual({
      code: "google-code",
      state: "",
    });

    expect(parseAuthCode("  the-code#the-state\n")).toEqual({
      code: "the-code",
      state: "the-state",
    });

    expect(parseAuthCode("bare-code-token")).toEqual({
      code: "bare-code-token",
      state: "",
    });

    expect(looksLikeEmailCode("251063")).toBe(true);
    expect(looksLikeEmailCode("1234-5678")).toBe(true);
    expect(looksLikeEmailCode("123")).toBe(false);
    expect(looksLikeEmailCode("code-abc123")).toBe(false);
  });

  it("rejects email sign-in codes, wrong state, and duplicate codes while keeping paste session open", () => {
    const started = startPasteRelogin({
      sessionId: "sess-email",
      accountName: "claude-1",
      provider: "anthropic",
      authorizeUrl: "https://claude.ai/oauth/authorize?state=s1",
      state: "s1",
      pkceVerifier: "v1",
      nowMs: T0,
    });

    const emailAttempt = submitPasteCode(started, " 251063\n", T0 + 1_000);
    expect(emailAttempt.ok).toBe(false);
    if (!emailAttempt.ok) {
      expect(emailAttempt.error.code).toBe("email_code");
      expect(emailAttempt.session.status).toBe("awaiting_user");
      expect(emailAttempt.session.error).toBe(EMAIL_CODE_MESSAGE);
      expect(emailAttempt.session.triedCodes).toEqual([]);
    }

    const wrongState = submitPasteCode(started, "real-code#wrong-state", T0 + 2_000);
    expect(wrongState.ok).toBe(false);
    if (!wrongState.ok) {
      expect(wrongState.error.code).toBe("bad_code");
      expect(wrongState.session.status).toBe("awaiting_user");
    }

    const firstTry = submitPasteCode(started, "rejected-code#s1", T0 + 3_000);
    expect(firstTry.ok).toBe(true);
    if (!firstTry.ok) {
      return;
    }

    const reopenedBad = reopenPasteSession(firstTry.session, {
      kind: "bad_code",
      nowMs: T0 + 4_000,
    });
    expect(reopenedBad.status).toBe("awaiting_user");
    const duplicate = submitPasteCode(reopenedBad, "rejected-code#s1", T0 + 5_000);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe("bad_code");
    }

    const secondTry = submitPasteCode(reopenedBad, "flaky-code#s1", T0 + 6_000);
    expect(secondTry.ok).toBe(true);
    if (!secondTry.ok) {
      return;
    }
    const reopenedOutage = reopenPasteSession(secondTry.session, {
      kind: "provider_unavailable",
      unburnCode: "flaky-code",
      nowMs: T0 + 7_000,
    });
    const retryAfterOutage = submitPasteCode(reopenedOutage, "flaky-code#s1", T0 + 8_000);
    expect(retryAfterOutage.ok).toBe(true);
  });

  it("completes device OAuth happy path and handles pending, transient, denied, and wrong-mode", () => {
    const started = startDeviceRelogin({
      sessionId: "sess-dev-1",
      accountName: "codex-1",
      provider: "openai_codex",
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "ABCD-EFGH",
      deviceAuthId: "dev-auth-1",
      pollIntervalMs: 5_000,
      expectedIdentity: { accountId: "chatgpt-acct-1" },
      nowMs: T0,
    });

    expect(started.status).toBe("awaiting_user");
    expect(started.expiresAt).toBe(T0 + DEVICE_TTL_MS);

    const startView = decodeSessionView(toReloginSessionView(started));
    expect(startView.userCode).toBe("ABCD-EFGH");
    expect(startView.verificationUri).toBe("https://auth.openai.com/codex/device");

    const wrongMode = submitPasteCode(started, "some-code", T0 + 1_000);
    expect(wrongMode.ok).toBe(false);
    if (!wrongMode.ok) {
      expect(wrongMode.error.code).toBe("wrong_mode");
    }

    const p1 = applyDevicePollOutcome(started, { kind: "pending" }, T0 + 5_000);
    expect(p1.action).toBe("continue");
    expect(p1.session.status).toBe("awaiting_user");

    const p2 = applyDevicePollOutcome(p1.session, { kind: "transient_error" }, T0 + 10_000);
    expect(p2.action).toBe("continue");

    const denied = applyDevicePollOutcome(p2.session, { kind: "denied" }, T0 + 15_000);
    expect(denied.action).toBe("stop");
    expect(denied.session.status).toBe("failed");
    expect(denied.session.errorCode).toBe("denied");

    const approved = applyDevicePollOutcome(p2.session, { kind: "approved" }, T0 + 15_000);
    expect(approved.action).toBe("exchange");
    expect(approved.session.status).toBe("verifying");

    const done = completeReloginExchange(
      approved.session,
      { kind: "token", identity: { accountId: "chatgpt-acct-1" } },
      T0 + 16_000,
    );
    expect(done.ok).toBe(true);
    expect(done.session.status).toBe("succeeded");
    expect(decodeSessionView(toReloginSessionView(done.session)).status).toBe("succeeded");
  });

  it("handles session expiry and retention window", () => {
    const started = startPasteRelogin({
      sessionId: "sess-exp",
      accountName: "claude-1",
      provider: "anthropic",
      authorizeUrl: "https://claude.ai/oauth/authorize?state=s1",
      state: "s1",
      pkceVerifier: "v1",
      nowMs: T0,
    });

    const stillAlive = expireReloginSession(started, T0 + PASTE_TTL_MS);
    expect(stillAlive.status).toBe("awaiting_user");

    const expiredAt = T0 + PASTE_TTL_MS + 1_000;
    const expired = expireReloginSession(started, expiredAt);
    expect(expired.status).toBe("expired");
    expect(expired.error).toBe("the login timed out");
    expect(isSessionRetained(expired, expiredAt + RETENTION_MS)).toBe(true);
    expect(isSessionRetained(expired, expiredAt + RETENTION_MS + 1)).toBe(false);

    const lateSubmit = submitPasteCode(started, "late-code#s1", expiredAt);
    expect(lateSubmit.ok).toBe(false);
    if (!lateSubmit.ok) {
      expect(lateSubmit.error.code).toBe("session_not_found");
      expect(lateSubmit.session.status).toBe("expired");
    }
  });

  it("handles cancellation and prevents post-cancel credential installation", () => {
    const started = startPasteRelogin({
      sessionId: "sess-cancel",
      accountName: "claude-1",
      provider: "anthropic",
      authorizeUrl: "https://claude.ai/oauth/authorize?state=s1",
      state: "s1",
      pkceVerifier: "v1",
      nowMs: T0,
    });

    const cancelled = cancelReloginSession(started, T0 + 2_000);
    expect(cancelled.ok).toBe(true);
    expect(cancelled.session.status).toBe("cancelled");
    expect(decodeSessionView(toReloginSessionView(cancelled.session)).status).toBe("cancelled");

    const secondCancel = cancelReloginSession(cancelled.session, T0 + 3_000);
    expect(secondCancel.ok).toBe(false);
    if (!secondCancel.ok) {
      expect(secondCancel.error.code).toBe("session_not_found");
    }

    const lateInstall = completeReloginExchange(
      cancelled.session,
      { kind: "token", identity: { accountUuid: "acct-1" } },
      T0 + 4_000,
    );
    expect(lateInstall.ok).toBe(false);
    if (!lateInstall.ok) {
      expect(lateInstall.error.code).toBe("session_not_found");
    }
  });

  it("rejects identity mismatches and preserves save_failed completion semantics", () => {
    const claude = startPasteRelogin({
      sessionId: "sess-id-1",
      accountName: "claude-primary",
      provider: "anthropic",
      authorizeUrl: "https://claude.ai/oauth/authorize?state=s1",
      state: "s1",
      pkceVerifier: "v1",
      expectedIdentity: { accountUuid: "acct-expected" },
      nowMs: T0,
    });

    const mismatch = completeReloginExchange(
      claude,
      {
        kind: "token",
        identity: { accountUuid: "acct-other", email: "wrong@example.com" },
      },
      T0 + 1_000,
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe("identity_mismatch");
      expect(mismatch.session.status).toBe("failed");
      expect(mismatch.session.error).toContain("wrong@example.com (acct-other)");
      expect(mismatch.session.error).toContain("claude-primary belongs to acct-expected");
    }

    const codex = startDeviceRelogin({
      sessionId: "sess-id-2",
      accountName: "codex-1",
      provider: "openai_codex",
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "WXYZ-1234",
      deviceAuthId: "dev-2",
      expectedIdentity: { accountId: "chatgpt-expected" },
      nowMs: T0,
    });
    const codexMismatch = completeReloginExchange(
      codex,
      { kind: "token", identity: { accountId: "chatgpt-wrong" } },
      T0 + 2_000,
    );
    expect(codexMismatch.ok).toBe(false);
    if (!codexMismatch.ok) {
      expect(codexMismatch.error.code).toBe("identity_mismatch");
      expect(codexMismatch.session.status).toBe("failed");
    }

    const unpersisted = completeReloginExchange(
      claude,
      { kind: "token", identity: { accountUuid: "acct-expected" }, persisted: false },
      T0 + 3_000,
    );
    expect(unpersisted.ok).toBe(true);
    if (unpersisted.ok) {
      expect(unpersisted.session.status).toBe("succeeded");
      expect(unpersisted.warning?.code).toBe("save_failed");
      expect(unpersisted.session.errorCode).toBe("save_failed");
    }
  });

  it.effect("generates RFC 7636 PKCE pair, OAuth state, and 32-hex session ID", () =>
    Effect.gen(function* () {
      const pkce = yield* generatePkce();
      const state = yield* generateOAuthState();
      const sessionId = yield* generateSessionId();

      expect(pkce.verifier.length).toBe(43);
      expect(pkce.challenge.length).toBe(43);
      expect(pkce.verifier).not.toBe(pkce.challenge);
      expect(pkce.verifier).not.toContain("=");
      expect(pkce.challenge).not.toContain("=");
      expect(state.length).toBe(43);
      expect(sessionId).toMatch(/^[0-9a-f]{32}$/);
    }).pipe(Effect.provide(CryptoTestLayer)),
  );
});
