import type { UpdateAccountPayload } from "@lathe/iris-contract/rpc";
import type { AccountStatus } from "@lathe/iris-contract/status";
import { useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { accountDisplayName } from "../lib/format.ts";

interface EditAccountPanelProps {
  readonly account: AccountStatus;
  readonly rpc: IrisRpcClient;
  readonly onClose: () => void;
  readonly onNotify: (message: string) => void;
}

export function EditAccountPanel({ account, rpc, onClose, onNotify }: EditAccountPanelProps) {
  const [alias, setAlias] = useState(account.alias ?? "");
  const [priority, setPriority] = useState(String(account.priority));
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usesApiKey = account.type === "api_key";

  const submit = async () => {
    if (busy) return;
    const payload: { -readonly [K in keyof UpdateAccountPayload]: UpdateAccountPayload[K] } = {
      accountName: account.name,
    };
    const nextAlias = alias.trim();
    if (nextAlias !== (account.alias ?? "")) payload.alias = nextAlias === "" ? null : nextAlias;
    const nextPriority = priority.trim() === "" ? Number.NaN : Number(priority);
    if (!Number.isInteger(nextPriority) || nextPriority < 0 || nextPriority > 999) {
      setError("Priority is a whole number from 0 to 999");
      return;
    }
    if (nextPriority !== account.priority) payload.priority = nextPriority;
    if (apiKey.trim() !== "") payload.apiKey = apiKey.trim();
    if (Object.keys(payload).length === 1) {
      onClose();
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const saved = await rpc.updateAccount(payload);
      onNotify(
        saved.keyReplaced
          ? `Saved ${saved.alias ?? saved.accountName} with its new key`
          : `Saved ${saved.alias ?? saved.accountName}`,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the account");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="my-2 flex flex-col gap-2.5 rounded-lg border border-[var(--line)] bg-[var(--background)] px-3.5 py-3 md:col-span-full"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <div>
        <div className="font-medium text-[var(--foreground)]">
          Edit {accountDisplayName(account)}
        </div>
        <div className="text-[12.5px] text-[var(--fg-soft)]">
          Logs and spend stay filed under <span className="iris-mono">{account.name}</span>. Lower
          priority numbers are tried first.
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-[12px] text-[var(--fg-soft)]">
          Name
          <input
            type="text"
            className="iris-input"
            value={alias}
            placeholder={account.name}
            onChange={(event) => setAlias(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            autoFocus
          />
        </label>
        <label className="flex w-[96px] flex-col gap-1 text-[12px] text-[var(--fg-soft)]">
          Priority
          <input
            type="number"
            className="iris-input iris-num"
            value={priority}
            min={0}
            max={999}
            step={1}
            onChange={(event) => setPriority(event.target.value)}
          />
        </label>
        {usesApiKey ? (
          <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-[12px] text-[var(--fg-soft)]">
            New API key
            <input
              type="password"
              className="iris-input iris-mono"
              value={apiKey}
              placeholder="Leave blank to keep the current key"
              onChange={(event) => setApiKey(event.target.value)}
              autoComplete="off"
            />
          </label>
        ) : null}
        <button type="submit" className="iris-btn iris-btn-primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className="iris-btn iris-btn-ghost" onClick={onClose}>
          Cancel
        </button>
      </div>
      {error ? <div className="text-[12.5px] text-[var(--destructive)]">{error}</div> : null}
    </form>
  );
}
