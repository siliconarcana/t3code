import { useAtom, useAtomValue } from "@effect/atom-react";
import type { AccountStatus, ProviderId } from "@lathe/iris-contract/status";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { AddAccountPanel } from "../components/AddAccountPanel.tsx";
import { EditAccountPanel } from "../components/EditAccountPanel.tsx";
import { ProviderIcon } from "../components/ProviderIcon.tsx";
import { ReloginWizard } from "../components/ReloginWizard.tsx";
import {
  accountDisplayName,
  accountStateLabel,
  createClientRequestId,
  deriveAccountDisplayWindows,
  formatCountdown,
  formatRunwayHours,
  formatUsd,
  getWindowBarTone,
  isProviderBilled,
  PROVIDER_ORDER,
  sortAccountsByAvailability,
  providerLabel,
} from "../lib/format.ts";
import {
  attentionAccountsAtom,
  gatewaySnapshotAtom,
  irisSettingsAtom,
} from "../state/gatewayAtoms.ts";
import { addAccountProviderAtom, editAccountIdAtom } from "../state/uiAtoms.ts";

interface CockpitViewProps {
  readonly rpc: IrisRpcClient;
  readonly onNotify: (message: string) => void;
}

function stateDotStyle(state: AccountStatus["state"]): {
  readonly dotClass: string;
  readonly textClass: string;
} {
  switch (state) {
    case "live":
      return { dotClass: "bg-[var(--success)]", textClass: "text-[var(--success)]" };
    case "ready":
      return {
        dotClass: "shadow-[inset_0_0_0_1.5px_var(--fg-faint)]",
        textClass: "text-[var(--foreground)]",
      };
    case "cooling":
      return { dotClass: "bg-[var(--info)]", textClass: "text-[var(--info)]" };
    case "paused":
      return { dotClass: "bg-[var(--fg-faint)]", textClass: "text-[var(--foreground)]" };
    case "reauthentication_required":
      return { dotClass: "bg-[var(--warning)]", textClass: "text-[var(--warning)]" };
    case "entitlement_suspended":
      return { dotClass: "bg-[var(--destructive)]", textClass: "text-[var(--destructive)]" };
    case "pending_login":
      return { dotClass: "bg-[var(--primary)]", textClass: "text-[var(--primary)]" };
  }
}

function barFillClass(tone: "normal" | "warn" | "crit"): string {
  if (tone === "crit") return "bg-[var(--destructive)]";
  if (tone === "warn") return "bg-[var(--warning)]";
  return "bg-[var(--fill)]";
}

function egressLabel(mode: "fly-relay" | "direct" | undefined): string {
  return mode === "direct" ? "Direct" : "Relay";
}

export function CockpitView({ rpc, onNotify }: CockpitViewProps) {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const settings = useAtomValue(irisSettingsAtom);
  const attentionAccounts = useAtomValue(attentionAccountsAtom);
  const [openReloginAccount, setOpenReloginAccount] = useState<string | null>(null);
  const [busyAccount, setBusyAccount] = useState<string | null>(null);
  const [expandedDetailsId, setExpandedDetailsId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [addingProvider, setAddingProvider] = useAtom(addAccountProviderAtom);
  const [editingAccountId, setEditingAccountId] = useAtom(editAccountIdAtom);

  if (!snapshot) {
    return (
      <div className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] p-6 text-[var(--fg-soft)]">
        Connecting to Iris Gateway…
      </div>
    );
  }

  const nowMs = snapshot.capturedAt;

  const meteredAccounts = snapshot.accounts.filter((a) => isProviderBilled(a.provider));
  const meteredSpendUsd = meteredAccounts.reduce((sum, a) => sum + (a.spend?.spendUsd ?? 0), 0);
  const meteredCapUsd = meteredAccounts.reduce((sum, a) => sum + (a.spend?.capUsd ?? 0), 0);

  const activeLoginByAccount = new Map(
    snapshot.activeLogins
      .filter(
        (s) => s.status === "pending" || s.status === "awaiting_user" || s.status === "verifying",
      )
      .map((s) => [s.accountName, s] as const),
  );

  const runAccountAction = async (key: string, fn: () => Promise<void>, successMessage: string) => {
    setBusyAccount(key);
    try {
      await fn();
      onNotify(successMessage);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusyAccount(null);
    }
  };

  const providersWithContent: ReadonlyArray<ProviderId> = PROVIDER_ORDER.filter(
    (provider) =>
      provider !== "openai_api" ||
      addingProvider === provider ||
      snapshot.accounts.some((a) => a.provider === provider),
  );

  return (
    <div className="flex flex-col gap-[18px]">
      {/* 4-column summary bar */}
      <section className="grid grid-cols-2 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] md:grid-cols-4">
        <div className="px-3.5 py-2.5">
          <div className="text-[12.5px] text-[var(--fg-soft)]">In flight</div>
          <div className="iris-num text-[19px] leading-snug font-semibold">
            {snapshot.inflightTotal}{" "}
            <small className="text-[13px] font-normal text-[var(--fg-soft)]">
              {snapshot.inflightTotal === 1 ? "request" : "requests"}
            </small>
          </div>
        </div>
        <div className="border-l border-[var(--line)] px-3.5 py-2.5">
          <div className="text-[12.5px] text-[var(--fg-soft)]">Fleet runway</div>
          <div className="iris-num text-[19px] leading-snug font-semibold">
            {formatRunwayHours(
              snapshot.fleetRunway?.fleet.hoursRemaining,
              snapshot.fleetRunway?.fleet.exhausted ?? false,
            )}{" "}
            {snapshot.fleetRunway?.fable.hoursRemaining !== undefined ? (
              <small className="text-[13px] font-normal text-[var(--fg-soft)]">
                Fable{" "}
                {formatRunwayHours(
                  snapshot.fleetRunway.fable.hoursRemaining,
                  snapshot.fleetRunway.fable.exhausted,
                )}
              </small>
            ) : null}
          </div>
        </div>
        <div className="border-t border-[var(--line)] px-3.5 py-2.5 md:border-t-0 md:border-l">
          <div className="text-[12.5px] text-[var(--fg-soft)]">Metered spend</div>
          <div className="iris-num text-[19px] leading-snug font-semibold">
            {formatUsd(meteredSpendUsd)}{" "}
            {meteredCapUsd > 0 ? (
              <small className="text-[13px] font-normal text-[var(--fg-soft)]">
                / {formatUsd(meteredCapUsd, 0)}
              </small>
            ) : null}
          </div>
        </div>
        <div className="border-t border-l border-[var(--line)] px-3.5 py-2.5 md:border-t-0">
          <div className="text-[12.5px] text-[var(--fg-soft)]">Relay</div>
          <div className="iris-num text-[19px] leading-snug font-semibold">
            {snapshot.egressPolicy.flyShimLastWakeMs !== undefined ? "Warm" : "Standby"}{" "}
            <small className="text-[13px] font-normal text-[var(--fg-soft)]">
              {snapshot.egressPolicy.flyShimLastWakeMs !== undefined
                ? `${snapshot.egressPolicy.flyShimLastWakeMs} ms`
                : (snapshot.egressPolicy.flyShimRegion ?? "iad")}
            </small>
          </div>
        </div>
      </section>

      {/* Needs Attention banner */}
      {attentionAccounts.length > 0 ? (
        <section
          aria-label="Needs attention"
          className="rounded-[var(--radius)] bg-[var(--warning-surface)] px-3.5 py-1.5"
        >
          {attentionAccounts.map((account, index) => {
            const isPending = account.state === "pending_login";
            const isReauth = isPending || account.state === "reauthentication_required";
            const activeSession = activeLoginByAccount.get(account.name);
            const wizardOpen = openReloginAccount === account.name || activeSession !== undefined;
            const detailsOpen = expandedDetailsId === account.id;

            return (
              <div
                key={account.id}
                className={index > 0 ? "border-t border-[var(--line)]" : undefined}
              >
                <div className="flex flex-wrap items-center gap-2.5 py-1.5">
                  <ProviderIcon provider={account.provider} size={15} />
                  <div className="min-w-0 flex-1 text-[13.5px]">
                    <b className="font-semibold">{accountDisplayName(account)}</b>{" "}
                    {isPending
                      ? "is waiting for sign-in."
                      : isReauth
                        ? "is signed out."
                        : "is suspended."}{" "}
                    <span className="text-[var(--fg-soft)]">
                      {account.health.message ??
                        (isPending
                          ? "It joins the pool once signed in."
                          : isReauth
                            ? "Token revoked, requests skip it."
                            : "Entitlement suspended, excluded from pool.")}
                    </span>
                  </div>
                  {isReauth ? (
                    <button
                      type="button"
                      className="iris-btn iris-btn-primary"
                      onClick={() =>
                        setOpenReloginAccount((cur) => (cur === account.name ? null : account.name))
                      }
                    >
                      {wizardOpen ? "Hide sign-in" : isPending ? "Sign in" : "Sign in again"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="iris-btn"
                      onClick={() =>
                        setExpandedDetailsId((cur) => (cur === account.id ? null : account.id))
                      }
                    >
                      {detailsOpen ? "Hide details" : "Details"}
                    </button>
                  )}
                </div>

                {isReauth && wizardOpen ? (
                  <ReloginWizard
                    accountName={account.name}
                    provider={account.provider}
                    activeSession={activeSession}
                    rpc={rpc}
                    nowMs={nowMs}
                    onClose={() => setOpenReloginAccount(null)}
                    onNotify={onNotify}
                  />
                ) : null}

                {!isReauth && detailsOpen ? (
                  <div className="mt-1 mb-2 ml-6 rounded-lg border border-[var(--line)] bg-[var(--background)] px-3.5 py-2.5 text-[12.5px] text-[var(--fg-soft)]">
                    <div>
                      <b className="text-[var(--foreground)]">Health state:</b>{" "}
                      {account.health.state}
                    </div>
                    {account.health.message ? (
                      <div className="mt-1">{account.health.message}</div>
                    ) : null}
                    <div className="mt-1 text-[var(--fg-faint)]">
                      Resolve billing or workspace access with the upstream provider, then pause and
                      resume or sign in again to re-enable this slot.
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </section>
      ) : null}

      {/* Provider swimlanes share one grid so the name and action columns fit their widest content */}
      <div className="flex flex-col gap-[18px] md:grid md:grid-cols-[minmax(140px,max-content)_repeat(3,minmax(100px,1fr))_fit-content(176px)] md:gap-x-4 lg:grid-cols-[minmax(160px,max-content)_repeat(3,minmax(120px,1fr))_max-content]">
        {providersWithContent.map((provider) => {
          const providerAccounts = sortAccountsByAvailability(
            snapshot.accounts.filter((a) => a.provider === provider),
          );
          const servingCount = providerAccounts.filter(
            (a) => a.state === "live" || a.state === "ready",
          ).length;
          const egressMode = snapshot.egressPolicy.providers[provider];

          return (
            <section
              key={provider}
              className="flex flex-col md:col-span-full md:grid md:grid-cols-subgrid"
            >
              <div className="flex items-center gap-2 border-b border-[var(--line)] pb-1.5 md:col-span-full">
                <ProviderIcon provider={provider} size={18} />
                <h2 className="m-0 text-[14.5px] font-semibold">{providerLabel(provider)}</h2>
                <span className="ml-auto text-[12.5px] text-[var(--fg-soft)]">
                  {isProviderBilled(provider)
                    ? `metered · ${egressLabel(egressMode)}`
                    : `${servingCount} of ${providerAccounts.length} serving · ${egressLabel(egressMode)}`}
                </span>
                <button
                  type="button"
                  className="iris-btn iris-btn-ghost px-2 py-0.5 text-[12px]"
                  aria-expanded={addingProvider === provider}
                  onClick={() => setAddingProvider((cur) => (cur === provider ? null : provider))}
                >
                  + Add
                </button>
              </div>

              {addingProvider === provider ? (
                <div className="md:col-span-full">
                  <AddAccountPanel
                    key={provider}
                    provider={provider}
                    accounts={snapshot.accounts}
                    rpc={rpc}
                    onClose={() => setAddingProvider(null)}
                    onNotify={onNotify}
                  />
                </div>
              ) : null}

              {providerAccounts.length === 0 ? (
                <div className="border-b border-[var(--line)] py-3 text-[13px] text-[var(--fg-faint)] md:col-span-full">
                  No accounts configured in this pool.
                </div>
              ) : (
                providerAccounts.map((account) => {
                  const { dotClass, textClass } = stateDotStyle(account.state);
                  const windows = deriveAccountDisplayWindows(account);
                  const isPaused = account.state === "paused";
                  const isReauth =
                    account.state === "reauthentication_required" ||
                    account.state === "pending_login";
                  const isSuspended = account.state === "entitlement_suspended";
                  const usableCredits = account.resetCredits?.usableNow ?? 0;
                  const cooldownRemaining = formatCountdown(
                    account.cooldownUntil ?? account.circuitOpenUntil,
                    nowMs,
                  );
                  const isBusy = busyAccount === account.id;
                  const displayName = accountDisplayName(account);
                  const isEditing = editingAccountId === account.id;

                  return (
                    <div
                      key={account.id}
                      className="grid grid-cols-1 items-center gap-3 border-b border-[var(--line)] px-0.5 py-2 md:col-span-full md:grid-cols-subgrid md:gap-4"
                    >
                      {/* Account identity & honest state */}
                      <div className="min-w-0 md:max-w-[360px]">
                        <div className="flex items-center gap-1.5 truncate text-[14px] font-medium">
                          <button
                            type="button"
                            className="cursor-pointer truncate text-left hover:underline"
                            aria-expanded={isEditing}
                            onClick={() => setEditingAccountId(isEditing ? null : account.id)}
                          >
                            {displayName}
                          </button>
                        </div>
                        <div className="flex items-center gap-1.5 text-[12.5px] whitespace-nowrap text-[var(--fg-soft)]">
                          <span
                            className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full ${dotClass}`}
                          />
                          <b className={`font-medium ${textClass}`}>
                            {accountStateLabel(account.state)}
                          </b>
                          {account.state === "live" && account.inflight > 0 ? (
                            <span className="iris-num">· {account.inflight} req</span>
                          ) : null}
                          {account.state === "cooling" && cooldownRemaining ? (
                            <span className="iris-num">· {cooldownRemaining}</span>
                          ) : null}
                          {account.state === "paused" ? <span>by you</span> : null}
                          {account.pinned ? <span className="iris-tag">Pinned</span> : null}
                          {account.purchasedCredits !== undefined &&
                          account.purchasedCredits > 0 ? (
                            <span className="iris-num">· {account.purchasedCredits} cr</span>
                          ) : null}
                        </div>
                      </div>

                      {/* Middle 3 columns: quota windows, metered spend, or blocked explanation */}
                      {isReauth ? (
                        <div className="text-[12.5px] text-[var(--fg-faint)] md:col-span-3">
                          Usage unknown until signed in
                        </div>
                      ) : isSuspended ? (
                        <div className="text-[12.5px] text-[var(--fg-faint)] md:col-span-3">
                          {account.health.message ??
                            "Out of the pool until the entitlement is restored"}
                        </div>
                      ) : windows.length === 0 && account.spend ? (
                        <>
                          <div className={`md:col-span-2 ${isPaused ? "opacity-45" : ""}`}>
                            <div className="flex items-baseline gap-1.5 text-[12.5px] whitespace-nowrap">
                              <span className="text-[var(--fg-soft)]">
                                {account.spend.windowKey}
                              </span>
                              <b className="iris-num font-semibold">
                                {formatUsd(account.spend.spendUsd)}
                                {account.spend.capUsd !== undefined
                                  ? ` / ${formatUsd(account.spend.capUsd, 0)}`
                                  : ""}
                              </b>
                              {snapshot.fleetRunway?.apiSpendRateUsdPerHour ? (
                                <span className="iris-num ml-auto text-[var(--fg-faint)]">
                                  {formatUsd(snapshot.fleetRunway.apiSpendRateUsdPerHour)}/h
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-1 h-[5px] overflow-hidden rounded-full bg-[var(--track)]">
                              <div
                                className={`h-full rounded-full ${barFillClass(
                                  account.spend.capUsd
                                    ? getWindowBarTone(
                                        account.spend.spendUsd / account.spend.capUsd,
                                        settings.display,
                                      )
                                    : "normal",
                                )}`}
                                style={{
                                  width: `${Math.min(
                                    100,
                                    account.spend.capUsd
                                      ? Math.round(
                                          (account.spend.spendUsd / account.spend.capUsd) * 100,
                                        )
                                      : 0,
                                  )}%`,
                                }}
                              />
                            </div>
                          </div>
                          <div className="hidden md:block" />
                        </>
                      ) : (
                        <>
                          {[0, 1, 2].map((slotIndex) => {
                            const win = windows[slotIndex];
                            if (!win) {
                              return <div key={slotIndex} className="hidden md:block" />;
                            }
                            const pct = Math.round(win.utilization * 100);
                            const tone = getWindowBarTone(win.utilization, settings.display);
                            const resetStr = formatCountdown(win.resetsAt, nowMs);
                            return (
                              <div key={win.key} className={isPaused ? "opacity-45" : undefined}>
                                <div className="flex items-baseline gap-1.5 text-[12.5px] whitespace-nowrap">
                                  <span className="text-[var(--fg-soft)]">{win.label}</span>
                                  <b className="iris-num font-semibold">{pct}%</b>
                                  {resetStr ? (
                                    <span className="iris-num ml-auto text-[var(--fg-faint)]">
                                      {resetStr}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="mt-1 h-[5px] overflow-hidden rounded-full bg-[var(--track)]">
                                  <div
                                    className={`h-full rounded-full ${barFillClass(tone)}`}
                                    style={{ width: `${Math.min(100, pct)}%` }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </>
                      )}

                      {/* Action column */}
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        {usableCredits > 0 ? (
                          <button
                            type="button"
                            className="iris-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void runAccountAction(
                                account.id,
                                async () => {
                                  await rpc.redeemResetCredit({
                                    requestId: createClientRequestId(),
                                    accountName: account.name,
                                    creditKind: "weekly",
                                  });
                                },
                                `Redeeming 7d reset credit on ${displayName}`,
                              )
                            }
                          >
                            Redeem 7d
                          </button>
                        ) : null}

                        {isReauth ? (
                          <button
                            type="button"
                            className="iris-btn"
                            onClick={() => setOpenReloginAccount(account.name)}
                          >
                            Sign in
                          </button>
                        ) : isPaused ? (
                          <button
                            type="button"
                            className="iris-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void runAccountAction(
                                account.id,
                                async () => {
                                  await rpc.setAccountDisabled(account.name, false);
                                },
                                `Resumed ${displayName}`,
                              )
                            }
                          >
                            Resume
                          </button>
                        ) : isSuspended ? null : (
                          <>
                            {isProviderBilled(provider) ? (
                              <Link to="/spend" className="iris-btn no-underline">
                                Edit cap
                              </Link>
                            ) : (
                              <button
                                type="button"
                                className="iris-btn iris-btn-ghost px-2 py-1 text-[12px]"
                                disabled={isBusy}
                                onClick={() =>
                                  void runAccountAction(
                                    account.id,
                                    async () => {
                                      await rpc.pinAccount(account.pinned ? null : account.name);
                                    },
                                    account.pinned
                                      ? `Unpinned ${displayName}`
                                      : `Pinned ${displayName}`,
                                  )
                                }
                              >
                                {account.pinned ? "Unpin" : "Pin"}
                              </button>
                            )}
                            <button
                              type="button"
                              className="iris-btn iris-btn-ghost px-2 py-1 text-[12px]"
                              disabled={isBusy}
                              onClick={() =>
                                void runAccountAction(
                                  account.id,
                                  async () => {
                                    await rpc.setAccountDisabled(account.name, true);
                                  },
                                  `Paused ${displayName}`,
                                )
                              }
                            >
                              Pause
                            </button>
                          </>
                        )}

                        {isPaused || isReauth || isSuspended ? (
                          confirmRemoveId === account.id ? (
                            <button
                              type="button"
                              className="iris-btn iris-btn-danger px-2 py-1 text-[12px]"
                              aria-label={`Confirm removing ${displayName} and its stored credential`}
                              disabled={isBusy}
                              ref={(button) => button?.focus()}
                              onBlur={() => setConfirmRemoveId(null)}
                              onClick={() =>
                                void runAccountAction(
                                  account.id,
                                  async () => {
                                    setConfirmRemoveId(null);
                                    await rpc.removeAccount(account.name);
                                  },
                                  `Removed ${displayName}`,
                                )
                              }
                            >
                              Confirm
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="iris-btn iris-btn-ghost px-2 py-1 text-[12px]"
                              disabled={isBusy}
                              onClick={() => setConfirmRemoveId(account.id)}
                            >
                              Remove
                            </button>
                          )
                        ) : null}
                      </div>

                      {isEditing ? (
                        <EditAccountPanel
                          key={account.id}
                          account={account}
                          rpc={rpc}
                          onClose={() => setEditingAccountId(null)}
                          onNotify={onNotify}
                        />
                      ) : null}
                    </div>
                  );
                })
              )}
            </section>
          );
        })}
      </div>

      {/* Connected Machines strip */}
      <footer className="flex flex-wrap items-center gap-3.5 pt-1 text-[12.5px] text-[var(--fg-soft)]">
        <Link
          to="/machines"
          className="text-[var(--fg-soft)] no-underline hover:text-[var(--foreground)]"
        >
          Machines
        </Link>
        {snapshot.connectedEnvironments.length === 0 ? (
          <span className="text-[var(--fg-faint)]">No machines connected yet</span>
        ) : (
          snapshot.connectedEnvironments.map((env) => (
            <Link
              key={env.environmentId}
              to="/machines"
              className="inline-flex items-center gap-1.5 text-[13px] text-[var(--foreground)] no-underline hover:underline"
            >
              <span
                className={`inline-block h-[7px] w-[7px] rounded-full ${
                  env.status === "online"
                    ? "bg-[var(--success)]"
                    : env.status === "degraded"
                      ? "bg-[var(--warning)]"
                      : "shadow-[inset_0_0_0_1.5px_var(--fg-faint)]"
                }`}
              />
              {env.label}
            </Link>
          ))
        )}
      </footer>
    </div>
  );
}
