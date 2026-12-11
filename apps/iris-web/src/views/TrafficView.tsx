import { useAtomValue } from "@effect/atom-react";
import type { LogEntrySummary } from "@lathe/iris-contract/events";
import type { ProviderId } from "@lathe/iris-contract/status";
import { useEffect, useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { ProviderIcon } from "../components/ProviderIcon.tsx";
import {
  displayNamesByAccountName,
  formatLatencyMs,
  formatTimeOfDay,
  formatTokensCompact,
  formatUsd,
  isProviderBilled,
  PROVIDER_ORDER,
  providerLabel,
} from "../lib/format.ts";
import {
  gatewaySnapshotAtom,
  irisSettingsAtom,
  mergeRecentLogs,
  recentLogsAtom,
} from "../state/gatewayAtoms.ts";

interface TrafficViewProps {
  readonly rpc: IrisRpcClient;
  readonly onNotify: (message: string) => void;
}

export function TrafficView({ rpc, onNotify }: TrafficViewProps) {
  const liveLogs = useAtomValue(recentLogsAtom);
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const settings = useAtomValue(irisSettingsAtom);

  const [fetchedLogs, setFetchedLogs] = useState<ReadonlyArray<LogEntrySummary>>([]);
  const [loading, setLoading] = useState(true);
  const [paused, setPaused] = useState(false);
  const [pausedSnapshot, setPausedSnapshot] = useState<ReadonlyArray<LogEntrySummary> | null>(null);

  const [providerFilter, setProviderFilter] = useState<ProviderId | "all">("all");
  const [accountFilter, setAccountFilter] = useState<string>("all");
  const [machineFilter, setMachineFilter] = useState<string>("all");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void rpc
      .listRecentRequests({ limit: 100 })
      .then((entries) => {
        if (!cancelled) {
          setFetchedLogs(entries);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoading(false);
          onNotify(err instanceof Error ? err.message : "Failed to load recent traffic");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, onNotify]);

  const combinedLogs =
    paused && pausedSnapshot ? pausedSnapshot : mergeRecentLogs(fetchedLogs, liveLogs);

  const envLabelById = new Map(
    (snapshot?.connectedEnvironments ?? []).map((env) => [env.environmentId, env.label] as const),
  );

  const callerLabel = (entry: LogEntrySummary): string => {
    if (entry.environmentId && envLabelById.has(entry.environmentId)) {
      return envLabelById.get(entry.environmentId)!;
    }
    return entry.identity ?? entry.environmentId ?? "-";
  };

  const displayByAccount = displayNamesByAccountName(snapshot?.accounts ?? []);
  const accountLabel = (account: string) => displayByAccount.get(account) ?? account;
  const accounts = [...new Set(combinedLogs.map((l) => l.account))].toSorted((a, b) =>
    accountLabel(a).localeCompare(accountLabel(b)),
  );
  const machines = [
    ...new Set(combinedLogs.map((l) => callerLabel(l)).filter((m) => m !== "-")),
  ].toSorted();

  const filtered = combinedLogs.filter((entry) => {
    if (providerFilter !== "all" && entry.provider !== providerFilter) return false;
    if (accountFilter !== "all" && entry.account !== accountFilter) return false;
    if (machineFilter !== "all" && callerLabel(entry) !== machineFilter) return false;
    if (errorsOnly && entry.status < 400 && !entry.error) return false;
    return true;
  });

  const selected = filtered.find((entry) => entry.id === selectedId) ?? null;

  const togglePause = () => {
    if (paused) {
      setPaused(false);
      setPausedSnapshot(null);
    } else {
      setPausedSnapshot(combinedLogs);
      setPaused(true);
    }
  };

  const refreshLogs = async () => {
    setLoading(true);
    try {
      const entries = await rpc.listRecentRequests({ limit: 100 });
      setFetchedLogs(entries);
      if (paused) setPausedSnapshot(entries);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Refresh failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Facet filter bar */}
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="iris-chip">
          Provider
          <select
            aria-label="Filter by provider"
            value={providerFilter}
            onChange={(event) => setProviderFilter(event.target.value as ProviderId | "all")}
            className="border-0 bg-transparent font-medium text-[var(--foreground)] outline-none"
          >
            <option value="all">All</option>
            {PROVIDER_ORDER.map((provider) => (
              <option key={provider} value={provider}>
                {providerLabel(provider)}
              </option>
            ))}
          </select>
        </label>

        <label className="iris-chip">
          Account
          <select
            aria-label="Filter by account"
            value={accountFilter}
            onChange={(event) => setAccountFilter(event.target.value)}
            className="border-0 bg-transparent font-medium text-[var(--foreground)] outline-none"
          >
            <option value="all">All</option>
            {accounts.map((account) => (
              <option key={account} value={account}>
                {accountLabel(account)}
              </option>
            ))}
          </select>
        </label>

        <label className="iris-chip">
          Machine
          <select
            aria-label="Filter by machine"
            value={machineFilter}
            onChange={(event) => setMachineFilter(event.target.value)}
            className="border-0 bg-transparent font-medium text-[var(--foreground)] outline-none"
          >
            <option value="all">All</option>
            {machines.map((machine) => (
              <option key={machine} value={machine}>
                {machine}
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          className="iris-chip"
          data-active={errorsOnly}
          onClick={() => setErrorsOnly((cur) => !cur)}
        >
          Errors only
        </button>

        <div className="ml-auto flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[12.5px] text-[var(--fg-soft)]">
            <span
              className={`inline-block h-[7px] w-[7px] rounded-full ${
                paused ? "bg-[var(--warning)]" : "bg-[var(--success)]"
              }`}
            />
            {paused ? "Paused" : `Live · ${filtered.length}`}
          </span>
          <button type="button" className="iris-btn" onClick={() => void refreshLogs()}>
            {loading ? "Loading…" : "Refresh"}
          </button>
          <button type="button" className="iris-btn" onClick={togglePause}>
            {paused ? "Resume" : "Pause"}
          </button>
        </div>
      </div>

      {/* Main layout: table + slide-in inspector on wide screens */}
      <div
        className={`grid gap-4 ${selected ? "lg:grid-cols-[minmax(0,1fr)_340px]" : "grid-cols-1"}`}
      >
        <div className="min-w-0">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr className="text-left text-[12px] font-medium text-[var(--fg-faint)]">
                  <th className="py-1.5 pr-2 font-medium">Time</th>
                  <th className="px-2 py-1.5 font-medium">Model</th>
                  <th className="px-2 py-1.5 font-medium">Account</th>
                  <th className="px-2 py-1.5 font-medium">Machine</th>
                  <th className="px-2 py-1.5 text-right font-medium">Status</th>
                  <th className="px-2 py-1.5 text-right font-medium">Latency</th>
                  <th className="px-2 py-1.5 text-right font-medium">In / out</th>
                  <th className="py-1.5 pl-2 text-right font-medium">Cost</th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td
                      colSpan={8}
                      className="border-b border-[var(--line)] py-6 text-center text-[var(--fg-faint)]"
                    >
                      {loading ? "Loading recent requests…" : "No matching requests recorded yet."}
                    </td>
                  </tr>
                ) : (
                  filtered.map((entry) => {
                    const isSelected = entry.id === selectedId;
                    const billed = isProviderBilled(entry.provider);
                    const statusClass =
                      entry.status >= 500 || entry.status === 403 || entry.status === 401
                        ? "text-[var(--destructive)]"
                        : entry.status === 429 || entry.status >= 400
                          ? "text-[var(--warning)]"
                          : "";
                    const showCost =
                      billed || settings.display.showListPriceEquivalents
                        ? entry.costUsd !== undefined
                          ? formatUsd(entry.costUsd)
                          : "-"
                        : "$0.00";

                    return (
                      <tr
                        key={entry.id}
                        onClick={() => setSelectedId(isSelected ? null : entry.id)}
                        className={`cursor-pointer border-b border-[var(--line)] ${
                          isSelected
                            ? "bg-[color-mix(in_srgb,var(--primary)_12%,transparent)]"
                            : "hover:bg-[var(--secondary)]"
                        }`}
                      >
                        <td className="iris-num py-1.5 pr-2 whitespace-nowrap text-[var(--fg-soft)]">
                          {formatTimeOfDay(entry.timestampMs)}
                        </td>
                        <td className="px-2 py-1.5 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1.5">
                            <ProviderIcon provider={entry.provider} size={15} />
                            <span className="iris-mono">{entry.model}</span>
                          </span>
                        </td>
                        <td className="px-2 py-1.5 whitespace-nowrap">
                          {accountLabel(entry.account)}
                        </td>
                        <td className="px-2 py-1.5 whitespace-nowrap text-[var(--fg-soft)]">
                          {callerLabel(entry)}
                        </td>
                        <td
                          className={`iris-num px-2 py-1.5 text-right font-medium ${statusClass}`}
                        >
                          {entry.status}
                        </td>
                        <td className="iris-num px-2 py-1.5 text-right whitespace-nowrap">
                          {formatLatencyMs(entry.latencyMs)}
                        </td>
                        <td className="iris-num px-2 py-1.5 text-right whitespace-nowrap">
                          {entry.inputTokens > 0 || entry.outputTokens > 0
                            ? `${formatTokensCompact(entry.inputTokens + entry.cacheReadTokens)} / ${formatTokensCompact(entry.outputTokens)}`
                            : "-"}
                        </td>
                        <td
                          className={`iris-num py-1.5 pl-2 text-right whitespace-nowrap ${
                            billed
                              ? "font-medium text-[var(--foreground)]"
                              : "text-[var(--fg-soft)]"
                          }`}
                        >
                          {showCost}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {settings.display.showListPriceEquivalents ? (
            <div className="mt-2 text-[12.5px] text-[var(--fg-faint)]">
              Gray costs are list-price equivalents on subscription accounts. Only metered providers
              (OpenRouter / OpenAI API) are billed.
            </div>
          ) : null}
        </div>

        {/* Request Inspector Panel */}
        {selected ? (
          <aside className="flex flex-col gap-3 self-start rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] p-3.5">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="font-semibold">
                  Request at {formatTimeOfDay(selected.timestampMs)}
                </div>
                <div className="text-[12.5px] text-[var(--fg-soft)]">
                  <span className="iris-mono">{selected.model}</span> from {callerLabel(selected)}
                </div>
              </div>
              <button
                type="button"
                className="iris-btn iris-btn-ghost px-2 py-0.5 text-[12px]"
                onClick={() => setSelectedId(null)}
              >
                Close
              </button>
            </div>

            <div className="space-y-1.5 border-y border-[var(--line)] py-2.5 text-[12.5px]">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className={`inline-block h-[7px] w-[7px] rounded-full ${
                      selected.status >= 400 ? "bg-[var(--warning)]" : "bg-[var(--success)]"
                    }`}
                  />
                  <span className="font-medium">{accountLabel(selected.account)}</span>
                </span>
                <span className="iris-num text-[var(--fg-soft)]">
                  HTTP {selected.status} · {formatLatencyMs(selected.latencyMs)}
                </span>
              </div>
              {selected.ttftMs !== undefined ? (
                <div className="text-[var(--fg-soft)]">
                  First token after{" "}
                  <span className="iris-num">{formatLatencyMs(selected.ttftMs)}</span>
                </div>
              ) : null}
              {selected.error ? (
                <div className="rounded bg-[var(--destructive-surface)] px-2 py-1 text-[12px] text-[var(--destructive)]">
                  {selected.error}
                </div>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-2.5 text-[12.5px]">
              <div>
                <div className="text-[11.5px] text-[var(--fg-faint)]">Input</div>
                <div className="iris-num font-medium">{selected.inputTokens.toLocaleString()}</div>
              </div>
              <div>
                <div className="text-[11.5px] text-[var(--fg-faint)]">Cache read</div>
                <div className="iris-num font-medium">
                  {selected.cacheReadTokens.toLocaleString()}
                </div>
              </div>
              <div>
                <div className="text-[11.5px] text-[var(--fg-faint)]">Cache write</div>
                <div className="iris-num font-medium">
                  {selected.cacheCreationTokens.toLocaleString()}
                </div>
              </div>
              <div>
                <div className="text-[11.5px] text-[var(--fg-faint)]">Output</div>
                <div className="iris-num font-medium">{selected.outputTokens.toLocaleString()}</div>
              </div>
            </div>

            {selected.traceId ? (
              <div className="flex items-center justify-between gap-2 border-t border-[var(--line)] pt-2.5">
                <span className="iris-mono truncate text-[11.5px] text-[var(--fg-faint)]">
                  trace {selected.traceId.slice(0, 16)}
                </span>
                <button
                  type="button"
                  className="iris-btn px-2.5 py-1 text-[12px]"
                  onClick={() => {
                    void navigator.clipboard?.writeText(selected.traceId!);
                    onNotify(`Copied trace ID ${selected.traceId}`);
                  }}
                >
                  Copy trace ID
                </button>
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>
    </div>
  );
}
