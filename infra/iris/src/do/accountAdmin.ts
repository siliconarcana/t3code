import type { AddAccountPayload } from "@lathe/iris-contract/rpc";
import { type AccountStatus, accountTypeForProvider } from "@lathe/iris-contract/status";

import type { StoredAccount } from "./GatewayStore.ts";

const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/u;

type Refusal<Code extends string> = {
  readonly ok: false;
  readonly code: Code;
  readonly detail: string;
};

export type NewAccountPlan =
  | {
      readonly ok: true;
      readonly account: StoredAccount;
      readonly apiKey: string | undefined;
    }
  | Refusal<"invalid_argument" | "name_taken">;

export function planNewAccount(
  input: AddAccountPayload,
  existing: ReadonlyArray<StoredAccount>,
  at: { readonly id: string; readonly nowMs: number },
): NewAccountPlan {
  const name = input.name.trim();
  if (!ACCOUNT_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      code: "invalid_argument",
      detail:
        "Account names start with a letter or digit and use only letters, digits, and . _ @ + - (64 characters at most)",
    };
  }
  const lowered = name.toLowerCase();
  if (existing.some((account) => account.name.toLowerCase() === lowered)) {
    return { ok: false, code: "name_taken", detail: `An account named '${name}' already exists` };
  }

  const type = accountTypeForProvider(input.provider);
  const apiKey = input.apiKey?.trim();
  if (type === "api_key" && !apiKey) {
    return { ok: false, code: "invalid_argument", detail: "This provider needs an API key" };
  }
  if (type === "oauth" && apiKey !== undefined) {
    return {
      ok: false,
      code: "invalid_argument",
      detail: "This provider signs in with OAuth and takes no API key",
    };
  }

  const lastPriority = existing
    .filter((account) => account.provider === input.provider)
    .reduce((max, account) => Math.max(max, account.priority), 0);

  return {
    ok: true,
    account: {
      id: at.id,
      name,
      provider: input.provider,
      type,
      priority: lastPriority + 1,
      disabled: false,
      pendingLogin: type === "oauth",
      createdAt: at.nowMs,
      updatedAt: at.nowMs,
    },
    apiKey: type === "api_key" ? apiKey : undefined,
  };
}

export function newAccountStatus(account: StoredAccount): AccountStatus {
  return {
    id: account.id,
    name: account.name,
    ...(account.alias !== undefined ? { alias: account.alias } : {}),
    provider: account.provider,
    type: account.type,
    priority: account.priority,
    state: account.pendingLogin ? "pending_login" : account.disabled ? "paused" : "ready",
    disabled: account.disabled,
    pinned: false,
    inflight: 0,
    windows: [],
    health: { state: "ok" },
  };
}

export function checkAccountRemovable(
  account: StoredAccount,
  inflight: number,
): { readonly ok: true } | Refusal<"busy"> {
  if (inflight > 0) {
    return {
      ok: false,
      code: "busy",
      detail: `${account.name} is serving ${inflight} request${inflight === 1 ? "" : "s"}. Pause it, then remove it once they finish.`,
    };
  }
  return { ok: true };
}
