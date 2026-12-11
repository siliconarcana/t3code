import type { AddAccountPayload, UpdateAccountPayload } from "@lathe/iris-contract/rpc";
import { type AccountStatus, accountTypeForProvider } from "@lathe/iris-contract/status";

import type { StoredAccount } from "./GatewayStore.ts";

const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/u;
const MAX_ALIAS_LENGTH = 64;
const MAX_PRIORITY = 999;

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

export type AccountUpdatePlan =
  | {
      readonly ok: true;
      readonly account: StoredAccount;
      readonly apiKey: string | undefined;
    }
  | Refusal<"account_not_found" | "invalid_argument" | "name_taken">;

export function planAccountUpdate(
  input: UpdateAccountPayload,
  existing: ReadonlyArray<StoredAccount>,
  nowMs: number,
): AccountUpdatePlan {
  const account = existing.find((candidate) => candidate.name === input.accountName);
  if (!account) {
    return {
      ok: false,
      code: "account_not_found",
      detail: `Account '${input.accountName}' not found`,
    };
  }

  let alias = account.alias;
  if (input.alias !== undefined) {
    const trimmed = input.alias?.trim() ?? "";
    const lowered = trimmed.toLowerCase();
    if (trimmed.length > MAX_ALIAS_LENGTH || /\p{Cc}/u.test(trimmed)) {
      return {
        ok: false,
        code: "invalid_argument",
        detail: `Names are ${MAX_ALIAS_LENGTH} characters at most, on one line`,
      };
    }
    const clash = existing.find(
      (other) =>
        other.id !== account.id &&
        lowered.length > 0 &&
        (other.name.toLowerCase() === lowered || other.alias?.toLowerCase() === lowered),
    );
    if (clash) {
      return {
        ok: false,
        code: "name_taken",
        detail: `Another account is already called '${trimmed}'`,
      };
    }
    alias = lowered.length === 0 || lowered === account.name.toLowerCase() ? undefined : trimmed;
  }

  const priority = input.priority ?? account.priority;
  if (!Number.isInteger(priority) || priority < 0 || priority > MAX_PRIORITY) {
    return {
      ok: false,
      code: "invalid_argument",
      detail: `Priority is a whole number from 0 to ${MAX_PRIORITY}`,
    };
  }

  const apiKey = input.apiKey?.trim();
  if (apiKey !== undefined && account.type !== "api_key") {
    return {
      ok: false,
      code: "invalid_argument",
      detail: "This account signs in with OAuth and takes no API key",
    };
  }
  if (apiKey !== undefined && apiKey.length === 0) {
    return { ok: false, code: "invalid_argument", detail: "The new API key is empty" };
  }

  const { alias: _previousAlias, ...rest } = account;
  return {
    ok: true,
    account: {
      ...rest,
      ...(alias !== undefined ? { alias } : {}),
      priority,
      updatedAt: nowMs,
    },
    apiKey,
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
