import { useAtomValue } from "@effect/atom-react";
import type { AccountStatus } from "@lathe/iris-contract/status";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { ProviderIcon } from "../components/ProviderIcon.tsx";
import {
  accountDisplayName,
  deriveAccountDisplayWindows,
  formatCountdown,
  formatRunwayHours,
  formatUsd,
  getWindowBarTone,
  isProviderBilled,
  selectTightestWindow,
  sortAccountsByAvailability,
} from "../lib/format.ts";
import {
  attentionAccountsAtom,
  gatewaySnapshotAtom,
  irisSettingsAtom,
} from "../state/gatewayAtoms.ts";

interface MiniViewProps {
  readonly onOpenCommandPalette: () => void;
}

const FIT_NARROW_BREAKPOINT_PX = 310;

function miniDotClass(state: AccountStatus["state"]): string {
  switch (state) {
    case "live":
      return "bg-[var(--success)]";
    case "ready":
      return "shadow-[inset_0_0_0_1.5px_var(--fg-faint)]";
    case "cooling":
      return "bg-[var(--info)]";
    case "paused":
      return "bg-[var(--fg-faint)]";
    case "reauthentication_required":
      return "bg-[var(--warning)]";
    case "entitlement_suspended":
      return "bg-[var(--destructive)]";
    case "pending_login":
      return "bg-[var(--primary)]";
  }
}

function miniBarClass(tone: "normal" | "warn" | "crit"): string {
  if (tone === "crit") return "bg-[var(--destructive)]";
  if (tone === "warn") return "bg-[var(--warning)]";
  return "bg-[var(--fill)]";
}

export function MiniView({ onOpenCommandPalette }: MiniViewProps) {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const settings = useAtomValue(irisSettingsAtom);
  const attentionAccounts = useAtomValue(attentionAccountsAtom);
  const containerRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(340);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined && width > 0) {
        setMeasuredWidth(width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const layoutMode = settings.display.miniLayout;
  const isNarrow =
    layoutMode === "narrow" || (layoutMode === "fit" && measuredWidth < FIT_NARROW_BREAKPOINT_PX);

  if (!snapshot) {
    return (
      <div
        ref={containerRef}
        className="mx-auto min-h-screen max-w-[420px] bg-[var(--background)] px-3.5 py-3 text-[13px] text-[var(--fg-soft)]"
      >
        Connecting to Iris…
      </div>
    );
  }

  const nowMs = snapshot.capturedAt;
  const meteredAccounts = snapshot.accounts.filter((a) => isProviderBilled(a.provider));
  const meteredSpendUsd = meteredAccounts.reduce((sum, a) => sum + (a.spend?.spendUsd ?? 0), 0);
  const meteredCapUsd = meteredAccounts.reduce((sum, a) => sum + (a.spend?.capUsd ?? 0), 0);

  const reauthAccount = attentionAccounts.find((a) => a.state === "reauthentication_required");
  const pausedCount = snapshot.accounts.filter((a) => a.state === "paused").length;
  const bankedResets = snapshot.accounts.reduce(
    (sum, a) => sum + (a.resetCredits?.usableNow ?? 0),
    0,
  );
  const visibleAccounts = sortAccountsByAvailability(
    snapshot.accounts.filter(
      (a) =>
        a.state !== "paused" &&
        a.state !== "reauthentication_required" &&
        !isProviderBilled(a.provider),
    ),
  );

  const runwayLabel = formatRunwayHours(
    snapshot.fleetRunway?.fleet.hoursRemaining,
    snapshot.fleetRunway?.fleet.exhausted ?? false,
  );

  return (
    <div
      ref={containerRef}
      data-mini-mode={isNarrow ? "narrow" : "docked"}
      className="mx-auto flex min-h-screen w-full max-w-[420px] flex-col bg-[var(--background)] px-3.5 py-3 text-[13px] leading-[1.4]"
    >
      {/* Top status bar */}
      <header className="mb-2.5 flex items-center gap-2">
        <Link
          to="/"
          aria-label="Open full Iris Control Plane"
          className="font-semibold text-[var(--foreground)] no-underline hover:underline"
        >
          Iris
        </Link>
        <span className="iris-num ml-auto text-[var(--fg-soft)]">
          <strong className="font-semibold text-[var(--foreground)]">
            {snapshot.inflightTotal}
          </strong>
          {isNarrow ? (
            <>
              {" "}
              · <strong className="font-semibold text-[var(--foreground)]">{runwayLabel}</strong>
            </>
          ) : (
            <>
              {" "}
              in flight ·{" "}
              <strong className="font-semibold text-[var(--foreground)]">{runwayLabel}</strong>{" "}
              runway
              {meteredCapUsd > 0 ? (
                <>
                  {" "}
                  ·{" "}
                  <strong className="font-semibold text-[var(--foreground)]">
                    {formatUsd(meteredSpendUsd, 0)}
                  </strong>
                  /{Math.round(meteredCapUsd)}
                </>
              ) : null}
            </>
          )}
        </span>
      </header>

      {/* Actionable alert bar */}
      {reauthAccount ? (
        <div className="mb-2 flex items-center gap-2 rounded-lg bg-[var(--warning-surface)] px-2 py-1.5">
          <ProviderIcon provider={reauthAccount.provider} size={14} />
          <span className="min-w-0 flex-1 truncate">
            {isNarrow
              ? accountDisplayName(reauthAccount)
              : `${accountDisplayName(reauthAccount)} signed out`}
          </span>
          <Link to="/" className="iris-btn iris-btn-primary px-2 py-0.5 text-[12px] no-underline">
            Sign in
          </Link>
        </div>
      ) : null}

      {/* Account rows */}
      <div className="divide-y divide-[var(--line)]">
        {visibleAccounts.length === 0 ? (
          <div className="py-4 text-center text-[12.5px] text-[var(--fg-faint)]">
            No active pool accounts
          </div>
        ) : (
          visibleAccounts.map((account) => {
            const dotClass = miniDotClass(account.state);
            const cooldownStr =
              account.state === "cooling"
                ? formatCountdown(account.cooldownUntil ?? account.circuitOpenUntil, nowMs)
                : "";
            const windows = deriveAccountDisplayWindows(account).slice(0, 2);
            const tightest = selectTightestWindow(account);

            return (
              <div
                key={account.id}
                className={`grid items-center gap-2 py-1.5 ${
                  isNarrow
                    ? "grid-cols-[14px_minmax(0,1fr)_48px]"
                    : "grid-cols-[14px_minmax(0,1fr)_64px_64px]"
                }`}
              >
                <ProviderIcon provider={account.provider} size={14} />
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  <span
                    className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full ${dotClass}`}
                  />
                  <span className="truncate">{accountDisplayName(account)}</span>
                  {!isNarrow && cooldownStr ? (
                    <span className="iris-num text-[11.5px] text-[var(--fg-faint)]">
                      {cooldownStr}
                    </span>
                  ) : null}
                </span>

                {account.state === "entitlement_suspended" ? (
                  <span
                    className={`text-[12px] text-[var(--fg-faint)] ${isNarrow ? "text-right" : "col-span-2"}`}
                  >
                    Suspended
                  </span>
                ) : isNarrow ? (
                  tightest ? (
                    <div>
                      <div className="iris-num flex justify-end text-[11.5px] font-semibold">
                        {Math.round(tightest.utilization * 100)}%
                      </div>
                      <div className="mt-0.5 h-1 overflow-hidden rounded-full bg-[var(--track)]">
                        <div
                          className={`h-full rounded-full ${miniBarClass(
                            getWindowBarTone(tightest.utilization, settings.display),
                          )}`}
                          style={{
                            width: `${Math.min(100, Math.round(tightest.utilization * 100))}%`,
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <span className="text-right text-[11.5px] text-[var(--fg-faint)]">-</span>
                  )
                ) : (
                  [0, 1].map((idx) => {
                    const win = windows[idx];
                    if (!win) return <div key={idx} />;
                    const pct = Math.round(win.utilization * 100);
                    return (
                      <div key={win.key}>
                        <div className="iris-num flex justify-between text-[11.5px] text-[var(--fg-soft)]">
                          <span>{win.label.slice(0, 3)}</span>
                          <b className="font-semibold text-[var(--foreground)]">{pct}%</b>
                        </div>
                        <div className="mt-0.5 h-1 overflow-hidden rounded-full bg-[var(--track)]">
                          <div
                            className={`h-full rounded-full ${miniBarClass(
                              getWindowBarTone(win.utilization, settings.display),
                            )}`}
                            style={{ width: `${Math.min(100, pct)}%` }}
                          />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Footer */}
      <footer className="mt-auto flex items-center justify-between pt-2.5 text-[12px] text-[var(--fg-faint)]">
        <span>
          {pausedCount > 0 ? `${pausedCount} paused` : "All active"}
          {bankedResets > 0 ? ` · ${bankedResets} reset banked` : ""}
        </span>
        <button
          type="button"
          className="border-0 bg-transparent p-0 text-[12px] text-[var(--fg-soft)] hover:text-[var(--foreground)]"
          onClick={onOpenCommandPalette}
        >
          ⌘K
        </button>
      </footer>
    </div>
  );
}
