import { describe, expect, it } from "@effect/vitest";

import { checkAccountRemovable, newAccountStatus, planNewAccount } from "./accountAdmin.ts";
import type { StoredAccount } from "./GatewayStore.ts";

const TS = 1_765_465_200_000;

function stored(overrides: Partial<StoredAccount>): StoredAccount {
  return {
    id: "legacy:claude-1",
    name: "claude-1",
    provider: "anthropic",
    type: "oauth",
    priority: 1,
    disabled: false,
    pendingLogin: false,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

const existing = [
  stored({}),
  stored({ id: "legacy:claude-4", name: "claude-4@ainslies.us", priority: 4 }),
  stored({ id: "legacy:codex-1", name: "codex-1", provider: "openai_codex", priority: 9 }),
];

describe("account admin rules", () => {
  it("adds an OAuth account waiting for sign-in, after its provider's last priority", () => {
    const plan = planNewAccount(
      { provider: "anthropic", name: "  claude-5@ainslies.us " },
      existing,
      { id: "iris:abc", nowMs: TS },
    );
    expect(plan).toEqual({
      ok: true,
      account: stored({
        id: "iris:abc",
        name: "claude-5@ainslies.us",
        priority: 5,
        pendingLogin: true,
      }),
      apiKey: undefined,
    });
  });

  it("adds an API-key account ready to serve and keeps the trimmed key", () => {
    const plan = planNewAccount(
      { provider: "openrouter", name: "or-2", apiKey: " sk-or-123 " },
      existing,
      { id: "iris:def", nowMs: TS },
    );
    expect(plan.ok && plan.account.type).toBe("api_key");
    expect(plan.ok && plan.account.pendingLogin).toBe(false);
    expect(plan.ok && plan.account.priority).toBe(1);
    expect(plan.ok && plan.apiKey).toBe("sk-or-123");
  });

  it("refuses bad names, taken names, and keys given to the wrong kind of account", () => {
    const at = { id: "iris:x", nowMs: TS };
    expect(planNewAccount({ provider: "anthropic", name: "" }, existing, at)).toMatchObject({
      ok: false,
      code: "invalid_argument",
    });
    expect(
      planNewAccount({ provider: "anthropic", name: "has space" }, existing, at),
    ).toMatchObject({ ok: false, code: "invalid_argument" });
    expect(planNewAccount({ provider: "anthropic", name: "Claude-1" }, existing, at)).toMatchObject(
      { ok: false, code: "name_taken" },
    );
    expect(planNewAccount({ provider: "openrouter", name: "or-1" }, existing, at)).toMatchObject({
      ok: false,
      code: "invalid_argument",
    });
    expect(
      planNewAccount({ provider: "anthropic", name: "claude-9", apiKey: "sk" }, existing, at),
    ).toMatchObject({ ok: false, code: "invalid_argument" });
  });

  it("projects a new account for clients without usage data", () => {
    const status = newAccountStatus(stored({ id: "iris:abc", pendingLogin: true }));
    expect(status).toMatchObject({
      id: "iris:abc",
      state: "pending_login",
      inflight: 0,
      windows: [],
      pinned: false,
      health: { state: "ok" },
    });
  });

  it("refuses to remove an account while it is serving requests", () => {
    expect(checkAccountRemovable(stored({}), 2)).toMatchObject({ ok: false, code: "busy" });
    expect(checkAccountRemovable(stored({}), 0)).toEqual({ ok: true });
  });
});
