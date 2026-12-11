import type { ReloginMethod, ReloginSessionView } from "@lathe/iris-contract/relogin";
import { useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { formatCountdown } from "../lib/format.ts";

interface ReloginWizardProps {
  readonly accountName: string;
  readonly activeSession: ReloginSessionView | undefined;
  readonly rpc: IrisRpcClient;
  readonly nowMs: number;
  readonly onClose: () => void;
  readonly onNotify: (message: string) => void;
}

export function ReloginWizard({
  accountName,
  activeSession,
  rpc,
  nowMs,
  onClose,
  onNotify,
}: ReloginWizardProps) {
  const [localSession, setLocalSession] = useState<ReloginSessionView | undefined>(undefined);
  const [codeInput, setCodeInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const session = activeSession ?? localSession;

  const startSession = async (method: ReloginMethod) => {
    setBusy(true);
    setError(null);
    try {
      const started = await rpc.startRelogin(accountName, method);
      setLocalSession(started);
      onNotify(`Started ${method} sign-in for ${accountName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start sign-in");
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async () => {
    if (!session || codeInput.trim().length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await rpc.submitReloginCode(session.sessionId, codeInput.trim());
      setLocalSession(updated);
      if (updated.status === "succeeded") {
        onNotify(`${accountName} signed in and returned to the pool`);
        onClose();
      } else if (updated.error) {
        setError(updated.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to verify callback code");
    } finally {
      setBusy(false);
    }
  };

  const pollDevice = async () => {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await rpc.pollReloginDevice(session.sessionId);
      setLocalSession(updated);
      if (updated.status === "succeeded") {
        onNotify(`${accountName} approved and returned to the pool`);
        onClose();
      } else if (updated.error) {
        setError(updated.error);
      } else {
        onNotify(`Still waiting for approval (${updated.status})`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Device poll failed");
    } finally {
      setBusy(false);
    }
  };

  const cancelSession = async () => {
    if (session) {
      setBusy(true);
      try {
        await rpc.cancelRelogin(session.sessionId);
        setLocalSession(undefined);
      } catch {
        // Ignore cancel errors if session already expired.
      } finally {
        setBusy(false);
      }
    }
    onClose();
  };

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      onNotify(`Copied ${code}`);
    } catch {
      onNotify("Select and copy the code manually");
    }
  };

  if (!session) {
    return (
      <div className="mt-1 mb-2 ml-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--line)] bg-[var(--background)] px-3.5 py-3">
        <div>
          <div className="font-medium text-[var(--foreground)]">
            Sign in again for <span className="iris-mono">{accountName}</span>
          </div>
          <div className="text-[12.5px] text-[var(--fg-soft)]">
            Choose device code (best for OpenAI / Codex) or paste callback URL.
          </div>
          {error ? <div className="mt-1 text-[12px] text-[var(--destructive)]">{error}</div> : null}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="iris-btn iris-btn-primary"
            disabled={busy}
            onClick={() => void startSession("device")}
          >
            {busy ? "Starting…" : "Device code"}
          </button>
          <button
            type="button"
            className="iris-btn"
            disabled={busy}
            onClick={() => void startSession("paste")}
          >
            Paste callback URL
          </button>
          <button type="button" className="iris-btn iris-btn-ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const expiresIn = formatCountdown(session.expiresAt, nowMs);

  return (
    <div className="mt-1 mb-2 ml-6 flex flex-col gap-3 rounded-lg border border-[var(--line)] bg-[var(--background)] px-3.5 py-3">
      {session.method === "device" ? (
        <div className="flex flex-wrap items-center justify-between gap-5">
          <ol className="m-0 flex-1 list-decimal space-y-1 pl-4 text-[13px]">
            <li>
              Open{" "}
              {session.verificationUri ? (
                <a
                  href={session.verificationUri}
                  target="_blank"
                  rel="noreferrer"
                  className="font-semibold text-[var(--foreground)] underline decoration-[var(--line)] underline-offset-2"
                >
                  {session.verificationUri.replace(/^https?:\/\//u, "")}
                </a>
              ) : (
                <span className="font-semibold">the provider verification page</span>
              )}{" "}
              as <span className="iris-mono">{accountName}</span>.
            </li>
            <li className="text-[var(--fg-soft)]">
              Enter the code below. Expires in{" "}
              <span className="iris-num">{expiresIn || "soon"}</span>. Iris clears this row once
              approved.
            </li>
          </ol>
          <div className="flex flex-col items-end gap-1.5">
            {session.userCode ? (
              <div className="iris-mono text-[20px] font-semibold tracking-[0.1em] text-[var(--foreground)]">
                {session.userCode}
              </div>
            ) : null}
            <div className="flex items-center gap-2">
              {session.userCode ? (
                <button
                  type="button"
                  className="iris-btn"
                  onClick={() => void copyCode(session.userCode!)}
                >
                  Copy code
                </button>
              ) : null}
              <button
                type="button"
                className="iris-btn iris-btn-primary"
                disabled={busy}
                onClick={() => void pollDevice()}
              >
                {busy ? "Checking…" : "Check approval"}
              </button>
            </div>
            <button
              type="button"
              className="border-0 bg-transparent p-0 text-[12px] text-[var(--fg-soft)] underline hover:text-[var(--foreground)]"
              disabled={busy}
              onClick={() => void startSession("paste")}
            >
              Paste a callback URL instead
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
            <span>
              1. Open{" "}
              {session.authorizeUrl ? (
                <a
                  href={session.authorizeUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="font-semibold text-[var(--primary)] underline underline-offset-2"
                >
                  authorize page ↗
                </a>
              ) : (
                "the authorize link"
              )}{" "}
              as <span className="iris-mono">{accountName}</span>, then paste the redirected
              callback URL or code below.
            </span>
            <button
              type="button"
              className="border-0 bg-transparent p-0 text-[12px] text-[var(--fg-soft)] underline hover:text-[var(--foreground)]"
              disabled={busy}
              onClick={() => void startSession("device")}
            >
              Use device code instead
            </button>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              className="iris-input iris-mono flex-1"
              value={codeInput}
              onChange={(event) => setCodeInput(event.target.value)}
              placeholder="http://localhost:1455/auth/callback?code=..."
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void submitCode();
                }
              }}
            />
            <button
              type="button"
              className="iris-btn iris-btn-primary"
              disabled={busy || codeInput.trim().length === 0}
              onClick={() => void submitCode()}
            >
              {busy ? "Verifying…" : "Verify & save"}
            </button>
          </div>
        </div>
      )}

      {error || session.error ? (
        <div className="text-[12.5px] text-[var(--destructive)]">{error ?? session.error}</div>
      ) : null}

      <div className="flex items-center justify-between text-[12px] text-[var(--fg-faint)]">
        <span className="iris-mono">
          session {session.sessionId.slice(0, 8)} · {session.status}
        </span>
        <button
          type="button"
          className="border-0 bg-transparent p-0 text-[12px] text-[var(--fg-soft)] hover:text-[var(--foreground)]"
          disabled={busy}
          onClick={() => void cancelSession()}
        >
          Cancel sign-in
        </button>
      </div>
    </div>
  );
}
