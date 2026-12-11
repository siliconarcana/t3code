import { reloginMethodForProvider } from "@lathe/iris-contract/relogin";
import {
  type AccountStatus,
  accountTypeForProvider,
  type ProviderId,
} from "@lathe/iris-contract/status";
import { useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { providerLabel, suggestAccountName } from "../lib/format.ts";

interface AddAccountPanelProps {
  readonly provider: ProviderId;
  readonly accounts: ReadonlyArray<AccountStatus>;
  readonly rpc: IrisRpcClient;
  readonly onClose: () => void;
  readonly onNotify: (message: string) => void;
}

export function AddAccountPanel({
  provider,
  accounts,
  rpc,
  onClose,
  onNotify,
}: AddAccountPanelProps) {
  const [name, setName] = useState(() => suggestAccountName(accounts, provider));
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const label = providerLabel(provider);
  const usesApiKey = accountTypeForProvider(provider) === "api_key";
  const ready = name.trim().length > 0 && (!usesApiKey || apiKey.trim().length > 0);

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    let added: AccountStatus;
    try {
      added = await rpc.addAccount({
        provider,
        name: name.trim(),
        ...(usesApiKey ? { apiKey: apiKey.trim() } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add the account");
      setBusy(false);
      return;
    }

    if (usesApiKey) {
      onNotify(`Added ${added.name} to the ${label} pool`);
    } else {
      try {
        await rpc.startRelogin(added.name, reloginMethodForProvider(provider));
        onNotify(`Added ${added.name}. Finish signing in under Needs attention.`);
      } catch {
        onNotify(`Added ${added.name}. Choose Sign in under Needs attention to finish.`);
      }
    }
    setBusy(false);
    onClose();
  };

  return (
    <form
      className="my-2 flex flex-col gap-2.5 rounded-lg border border-[var(--line)] bg-[var(--background)] px-3.5 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div>
        <div className="font-medium text-[var(--foreground)]">
          {`Add ${/^[aeiou]/iu.test(label) ? "an" : "a"} ${label} account`}
        </div>
        <div className="text-[12.5px] text-[var(--fg-soft)]">
          {usesApiKey
            ? "The key is stored encrypted in the gateway and the account starts serving right away."
            : `Next, you sign in to ${label} as this account. It joins the pool once signed in.`}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label="Account name"
          className="iris-input iris-mono min-w-[200px] flex-1"
          value={name}
          onChange={(event) => setName(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        {usesApiKey ? (
          <input
            type="password"
            aria-label="API key"
            className="iris-input iris-mono min-w-[200px] flex-1"
            value={apiKey}
            placeholder={`${label} API key`}
            onChange={(event) => setApiKey(event.target.value)}
            autoComplete="off"
          />
        ) : null}
        <button type="submit" className="iris-btn iris-btn-primary" disabled={busy || !ready}>
          {busy ? "Adding…" : usesApiKey ? "Add account" : `Add and sign in`}
        </button>
        <button type="button" className="iris-btn iris-btn-ghost" onClick={onClose}>
          Cancel
        </button>
      </div>
      {error ? <div className="text-[12.5px] text-[var(--destructive)]">{error}</div> : null}
    </form>
  );
}
