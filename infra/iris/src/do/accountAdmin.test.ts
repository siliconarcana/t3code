import { describe, expect, it } from "@effect/vitest";

import {
  checkAccountRemovable,
  newAccountStatus,
  planAccountUpdate,
  planNewAccount,
} from "./accountAdmin.ts";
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

  it("renames by display name, reorders, and clears a name that matches the account's own", () => {
    const at = TS + 5_000;
    const plan = planAccountUpdate(
      { accountName: "claude-1", alias: "  Work Max  ", priority: 7 },
      existing,
      at,
    );
    expect(plan).toEqual({
      ok: true,
      account: stored({ alias: "Work Max", priority: 7, updatedAt: at }),
      apiKey: undefined,
    });

    const named = [stored({ alias: "Work Max" }), ...existing.slice(1)];
    for (const alias of [null, "   ", "CLAUDE-1"]) {
      const cleared = planAccountUpdate({ accountName: "claude-1", alias }, named, at);
      expect(cleared.ok && cleared.account.alias).toBeUndefined();
    }
    const untouched = planAccountUpdate({ accountName: "claude-1", priority: 2 }, named, at);
    expect(untouched.ok && untouched.account.alias).toBe("Work Max");
  });

  it("replaces the key on an API-key account only", () => {
    const keyed = [
      ...existing,
      stored({ id: "iris:or", name: "or-1", provider: "openrouter", type: "api_key" }),
    ];
    const plan = planAccountUpdate({ accountName: "or-1", apiKey: " sk-or-new " }, keyed, TS);
    expect(plan.ok && plan.apiKey).toBe("sk-or-new");
    expect(planAccountUpdate({ accountName: "or-1", apiKey: "  " }, keyed, TS)).toMatchObject({
      ok: false,
      code: "invalid_argument",
    });
    expect(planAccountUpdate({ accountName: "claude-1", apiKey: "sk" }, keyed, TS)).toMatchObject({
      ok: false,
      code: "invalid_argument",
    });
  });

  it("refuses unknown accounts, clashing names, and out-of-range priorities", () => {
    expect(planAccountUpdate({ accountName: "nobody", alias: "x" }, existing, TS)).toMatchObject({
      ok: false,
      code: "account_not_found",
    });
    expect(
      planAccountUpdate({ accountName: "claude-1", alias: "Codex-1" }, existing, TS),
    ).toMatchObject({ ok: false, code: "name_taken" });
    const named = [stored({}), stored({ id: "legacy:codex-1", name: "codex-1", alias: "Spare" })];
    expect(planAccountUpdate({ accountName: "claude-1", alias: "spare" }, named, TS)).toMatchObject(
      { ok: false, code: "name_taken" },
    );
    expect(
      planAccountUpdate({ accountName: "claude-1", alias: "x".repeat(65) }, existing, TS),
    ).toMatchObject({ ok: false, code: "invalid_argument" });
    expect(
      planAccountUpdate({ accountName: "claude-1", alias: "tab\there" }, existing, TS),
    ).toMatchObject({ ok: false, code: "invalid_argument" });
    for (const priority of [-1, 1.5, 1000]) {
      expect(planAccountUpdate({ accountName: "claude-1", priority }, existing, TS)).toMatchObject({
        ok: false,
        code: "invalid_argument",
      });
    }
  });
});
