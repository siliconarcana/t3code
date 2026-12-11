import { useAtomValue } from "@effect/atom-react";
import type { SpendGroupBy, SpendRollupResponse } from "@lathe/iris-contract/spend";
import type { ProviderId } from "@lathe/iris-contract/status";
import { useEffect, useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { ProviderIcon } from "../components/ProviderIcon.tsx";
import {
  displayNamesByAccountName,
  formatInt,
  formatRunwayHours,
  formatTokensCompact,
  formatUsd,
  isProviderBilled,
  PROVIDER_META,
  providerLabel,
} from "../lib/format.ts";
import { gatewaySnapshotAtom, irisSettingsAtom } from "../state/gatewayAtoms.ts";

interface SpendViewProps {
  readonly rpc: IrisRpcClient;
  readonly onNotify: (message: string) => void;
}

type RangeKey = "today" | "7d" | "30d";

const RANGE_HOURS: Record<RangeKey, number> = {
  today: 24,
  "7d": 24 * 7,
  "30d": 24 * 30,
};

const SERIES: ReadonlyArray<{
  readonly key: ProviderId;
  readonly label: string;
  readonly color: string;
}> = [
  { key: "anthropic", label: "Claude", color: "var(--c-claude)" },
  { key: "openai_codex", label: "Codex", color: "var(--c-codex)" },
  { key: "antigravity", label: "Antigravity", color: "var(--c-ag)" },
  { key: "openrouter", label: "OpenRouter", color: "var(--c-or)" },
];

function isKnownProvider(key: string): key is ProviderId {
  return key in PROVIDER_META;
}

export function SpendView({ rpc, onNotify }: SpendViewProps) {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const displayByAccount = displayNamesByAccountName(snapshot?.accounts ?? []);
  const settings = useAtomValue(irisSettingsAtom);

  const [range, setRange] = useState<RangeKey>("today");
  const [groupBy, setGroupBy] = useState<SpendGroupBy>("provider");
  const [viewMode, setViewMode] = useState<"chart" | "table">("chart");
  const [rollup, setRollup] = useState<SpendRollupResponse | null>(null);
  const [hourlyRollup, setHourlyRollup] = useState<SpendRollupResponse | null>(null);
  const [hoveredBucket, setHoveredBucket] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const toMs = Date.now();
    const fromMs = toMs - RANGE_HOURS[range] * 3_600_000;
    const bucket = range === "today" ? "hour" : "day";

    void Promise.all([
      rpc.querySpendRollups({ fromMs, toMs, groupBy, bucket: "total" }),
      rpc.querySpendRollups({ fromMs, toMs, groupBy: "provider", bucket }),
    ])
      .then(([summaryRes, seriesRes]) => {
        if (!cancelled) {
          setRollup(summaryRes);
          setHourlyRollup(seriesRes);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoading(false);
          onNotify(err instanceof Error ? err.message : "Failed to load spend rollups");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [range, groupBy, rpc, onNotify]);

  const meteredAccounts = (snapshot?.accounts ?? []).filter((a) => isProviderBilled(a.provider));
  const billedFromAccounts = meteredAccounts.reduce((sum, a) => sum + (a.spend?.spendUsd ?? 0), 0);
  const totalCapUsd = meteredAccounts.reduce((sum, a) => sum + (a.spend?.capUsd ?? 0), 0);

  const totalCostUsd = rollup?.totals.costUsd ?? 0;
  const billedFromRollup = (hourlyRollup?.rows ?? []).reduce(
    (sum, row) =>
      isKnownProvider(row.groupKey) && isProviderBilled(row.groupKey) ? sum + row.costUsd : sum,
    0,
  );
  const billedSpendUsd = billedFromRollup > 0 ? billedFromRollup : billedFromAccounts;
  const totalRequests = rollup?.totals.reqCount ?? 0;
  const totalErrors = rollup?.totals.errCount ?? 0;
  const errorPct = totalRequests > 0 ? ((totalErrors / totalRequests) * 100).toFixed(1) : "0.0";

  // Group hourly/daily rows by bucket timestamp for the stacked SVG chart
  const bucketMap = new Map<number, Record<ProviderId, number>>();
  for (const row of hourlyRollup?.rows ?? []) {
    const b = row.bucketMs ?? 0;
    if (!bucketMap.has(b)) {
      bucketMap.set(b, {
        anthropic: 0,
        openai_codex: 0,
        openai_api: 0,
        openrouter: 0,
        antigravity: 0,
      });
    }
    const entry = bucketMap.get(b)!;
    if (isKnownProvider(row.groupKey)) {
      entry[row.groupKey] += row.costUsd;
    }
  }
  const buckets = [...bucketMap.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([bucketMs, values]) => ({
      bucketMs,
      values,
      total: SERIES.reduce((sum, s) => sum + values[s.key], 0),
    }));

  const maxBucketTotal = Math.max(1, ...buckets.map((b) => b.total));
  const yCeiling = Math.ceil(maxBucketTotal / 5) * 5;
  const chartW = 700;
  const chartH = 170;
  const padL = Math.max(46, formatUsd(yCeiling, 0).length * 7 + 14);
  const padB = 22;
  const padT = 8;
  const innerH = chartH - padB - padT;
  const slotW = buckets.length > 0 ? (chartW - padL) / Math.max(buckets.length, 12) : 24;
  const barW = Math.max(6, Math.min(20, slotW - 6));

  const formatBucketLabel = (ms: number) => {
    const d = new Date(ms);
    if (range === "today") {
      return `${String(d.getHours()).padStart(2, "0")}:00`;
    }
    return `${d.getMonth() + 1}/${d.getDate()}`;
  };

  const sortedRows = [...(rollup?.rows ?? [])].toSorted((a, b) => b.costUsd - a.costUsd);
  const hovered = hoveredBucket !== null ? buckets[hoveredBucket] : undefined;

  return (
    <div className="flex flex-col gap-[18px]">
      {/* Filter & View Controls */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="iris-seg" role="group" aria-label="Time range">
          {(["today", "7d", "30d"] as const).map((key) => (
            <button
              key={key}
              type="button"
              className="iris-seg-btn"
              data-active={range === key}
              onClick={() => setRange(key)}
            >
              {key === "today" ? "Today" : key === "7d" ? "7 days" : "30 days"}
            </button>
          ))}
        </span>

        <label className="iris-chip">
          Group by
          <select
            aria-label="Group spend by"
            value={groupBy}
            onChange={(event) => setGroupBy(event.target.value as SpendGroupBy)}
            className="border-0 bg-transparent font-medium text-[var(--foreground)] outline-none"
          >
            <option value="provider">Provider</option>
            <option value="model">Model</option>
            <option value="account">Account</option>
            <option value="identity">Caller</option>
          </select>
        </label>

        <div className="ml-auto">
          <span className="iris-seg" role="group" aria-label="View mode">
            <button
              type="button"
              className="iris-seg-btn"
              data-active={viewMode === "chart"}
              onClick={() => setViewMode("chart")}
            >
              Chart
            </button>
            <button
              type="button"
              className="iris-seg-btn"
              data-active={viewMode === "table"}
              onClick={() => setViewMode("table")}
            >
              Table
            </button>
          </span>
        </div>
      </div>

      {/* 4 Summary Stats */}
      <section className="grid grid-cols-2 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] md:grid-cols-4">
        <div className="px-3.5 py-2.5">
          <div className="text-[12.5px] text-[var(--fg-soft)]">Billed</div>
          <div className="iris-num text-[19px] leading-snug font-semibold">
            {formatUsd(billedSpendUsd)}{" "}
            {totalCapUsd > 0 ? (
              <small className="text-[13px] font-normal text-[var(--fg-soft)]">
                / {formatUsd(totalCapUsd, 0)} cap
              </small>
            ) : null}
          </div>
        </div>
        <div className="border-l border-[var(--line)] px-3.5 py-2.5">
          <div className="text-[12.5px] text-[var(--fg-soft)]">List-price equivalent</div>
          <div className="iris-num text-[19px] leading-snug font-semibold">
            {settings.display.showListPriceEquivalents ? formatUsd(totalCostUsd) : "Hidden"}
          </div>
        </div>
        <div className="border-t border-[var(--line)] px-3.5 py-2.5 md:border-t-0 md:border-l">
          <div className="text-[12.5px] text-[var(--fg-soft)]">Requests</div>
          <div className="iris-num text-[19px] leading-snug font-semibold">
            {formatInt(totalRequests)}{" "}
            <small className="text-[13px] font-normal text-[var(--fg-soft)]">
              {errorPct}% errors
            </small>
          </div>
        </div>
        <div className="border-t border-l border-[var(--line)] px-3.5 py-2.5 md:border-t-0">
          <div className="text-[12.5px] text-[var(--fg-soft)]">Cap reached in</div>
          <div className="iris-num text-[19px] leading-snug font-semibold">
            {formatRunwayHours(
              snapshot?.fleetRunway?.api.hoursRemaining,
              snapshot?.fleetRunway?.api.exhausted ?? false,
            )}{" "}
            {snapshot?.fleetRunway?.apiSpendRateUsdPerHour ? (
              <small className="text-[13px] font-normal text-[var(--fg-soft)]">
                at {formatUsd(snapshot.fleetRunway.apiSpendRateUsdPerHour)}/h
              </small>
            ) : null}
          </div>
        </div>
      </section>

      {/* Stacked Cost Chart */}
      {viewMode === "chart" ? (
        <section>
          <div className="mb-2 flex flex-wrap items-center gap-2.5 border-b border-[var(--line)] pb-1.5">
            <h2 className="m-0 text-[14.5px] font-semibold">
              Cost by {range === "today" ? "hour" : "day"}
            </h2>
            <span className="text-[12.5px] text-[var(--fg-soft)]">
              list-price equivalent, all providers
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-3.5 text-[12.5px] text-[var(--fg-soft)]">
              {SERIES.map((s) => (
                <span key={s.key} className="inline-flex items-center gap-1.5">
                  <span
                    className="inline-block h-2.5 w-2.5 rounded-[2px] ring-1 ring-inset ring-[var(--border)]"
                    style={{ background: s.color }}
                  />
                  {s.label}
                </span>
              ))}
            </div>
          </div>

          {buckets.length === 0 ? (
            <div className="flex h-[170px] items-center justify-center rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] text-[13px] text-[var(--fg-faint)]">
              {loading ? "Loading spend rollups…" : "No spend recorded in this window."}
            </div>
          ) : (
            <div className="relative">
              <svg
                viewBox={`0 0 ${chartW} ${chartH}`}
                className="block h-[170px] w-full overflow-visible"
                role="img"
                aria-label="Stacked cost chart by provider"
              >
                {[0, 0.33, 0.66, 1].map((frac) => {
                  const val = Math.round(yCeiling * frac);
                  const yPos = padT + innerH * (1 - frac);
                  return (
                    <g key={frac}>
                      <line
                        x1={padL}
                        x2={chartW}
                        y1={yPos}
                        y2={yPos}
                        stroke="currentColor"
                        strokeOpacity={0.09}
                      />
                      <text
                        x={padL - 8}
                        y={yPos + 4}
                        textAnchor="end"
                        fontSize={11}
                        fill="currentColor"
                        fillOpacity={0.55}
                      >
                        {formatUsd(val, 0)}
                      </text>
                    </g>
                  );
                })}

                {buckets.map((bucket, idx) => {
                  const x = padL + idx * slotW + (slotW - barW) / 2;
                  let acc = 0;
                  const showLabel =
                    buckets.length <= 8 ||
                    idx === 0 ||
                    idx === buckets.length - 1 ||
                    idx % Math.ceil(buckets.length / 6) === 0;

                  return (
                    <g
                      key={bucket.bucketMs}
                      onMouseEnter={() => setHoveredBucket(idx)}
                      onMouseLeave={() => setHoveredBucket(null)}
                    >
                      {SERIES.map((series) => {
                        const v = bucket.values[series.key];
                        if (v <= 0) return null;
                        const y0 = padT + innerH * (1 - acc / yCeiling);
                        const y1 = padT + innerH * (1 - (acc + v) / yCeiling);
                        acc += v;
                        const h = Math.max(1, y0 - y1 - 1);
                        return (
                          <rect
                            key={series.key}
                            x={x}
                            y={y1}
                            width={barW}
                            height={h}
                            rx={2}
                            fill={series.color}
                          />
                        );
                      })}
                      <rect
                        x={padL + idx * slotW}
                        y={padT}
                        width={slotW}
                        height={innerH}
                        fill="transparent"
                      />
                      {showLabel ? (
                        <text
                          x={padL + idx * slotW + slotW / 2}
                          y={chartH - 4}
                          textAnchor="middle"
                          fontSize={11}
                          fill="currentColor"
                          fillOpacity={0.55}
                        >
                          {formatBucketLabel(bucket.bucketMs)}
                        </text>
                      ) : null}
                    </g>
                  );
                })}
              </svg>

              {hovered ? (
                <div className="pointer-events-none absolute top-2 right-2 rounded-md border border-[var(--line)] bg-[var(--popover)] px-2.5 py-2 text-[12px] text-[var(--popover-foreground)] shadow-lg">
                  <div className="mb-1 font-semibold">{formatBucketLabel(hovered.bucketMs)}</div>
                  {SERIES.map((s) => (
                    <div key={s.key} className="iris-num flex justify-between gap-4">
                      <span className="text-[var(--fg-soft)]">{s.label}</span>
                      <span>{formatUsd(hovered.values[s.key])}</span>
                    </div>
                  ))}
                  <div className="iris-num mt-1 flex justify-between gap-4 border-t border-[var(--line)] pt-1 font-semibold">
                    <span>Total</span>
                    <span>{formatUsd(hovered.total)}</span>
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {/* Breakdown Table */}
      <section className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr className="text-left text-[12px] font-medium text-[var(--fg-faint)]">
              <th className="py-1.5 pr-2 font-medium capitalize">{groupBy}</th>
              <th className="px-2 py-1.5 text-right font-medium">Requests</th>
              <th className="px-2 py-1.5 text-right font-medium">Tokens in / out</th>
              <th className="px-2 py-1.5 text-right font-medium">Cache read</th>
              <th className="w-[26%] px-2 py-1.5 font-medium">Share of cost</th>
              <th className="py-1.5 pl-2 text-right font-medium">Cost</th>
            </tr>
          </thead>
          <tbody>
            {sortedRows.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="border-b border-[var(--line)] py-4 text-center text-[var(--fg-faint)]"
                >
                  No rollup data for this timeframe.
                </td>
              </tr>
            ) : (
              sortedRows.map((row) => {
                const pct = totalCostUsd > 0 ? Math.round((row.costUsd / totalCostUsd) * 100) : 0;
                const providerKey =
                  groupBy === "provider" && isKnownProvider(row.groupKey) ? row.groupKey : null;
                const billed = providerKey ? isProviderBilled(providerKey) : false;
                const barColor = providerKey
                  ? PROVIDER_META[providerKey].chartColor
                  : "var(--fill)";

                return (
                  <tr key={row.groupKey} className="border-b border-[var(--line)]">
                    <td className="py-2 pr-2 whitespace-nowrap">
                      {providerKey ? (
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <ProviderIcon provider={providerKey} size={15} />
                          {providerLabel(providerKey)}
                        </span>
                      ) : (
                        <span className="iris-mono">
                          {groupBy === "account"
                            ? (displayByAccount.get(row.groupKey) ?? row.groupKey)
                            : row.groupKey}
                        </span>
                      )}
                    </td>
                    <td className="iris-num px-2 py-2 text-right">{formatInt(row.reqCount)}</td>
                    <td className="iris-num px-2 py-2 text-right whitespace-nowrap">
                      {formatTokensCompact(row.inputTokens)} /{" "}
                      {formatTokensCompact(row.outputTokens)}
                    </td>
                    <td className="iris-num px-2 py-2 text-right whitespace-nowrap">
                      {formatTokensCompact(row.cacheReadTokens)}
                    </td>
                    <td className="px-2 py-2">
                      <div className="h-[5px] overflow-hidden rounded-full bg-[var(--track)]">
                        <div
                          className="h-full rounded-full"
                          style={{ width: `${Math.min(100, pct)}%`, background: barColor }}
                        />
                      </div>
                    </td>
                    <td
                      className={`iris-num py-2 pl-2 text-right whitespace-nowrap ${
                        billed ? "font-semibold text-[var(--foreground)]" : "text-[var(--fg-soft)]"
                      }`}
                    >
                      {billed || settings.display.showListPriceEquivalents
                        ? formatUsd(row.costUsd)
                        : "$0.00"}
                      {billed ? <span className="iris-tag ml-1.5">billed</span> : null}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </section>

      {/* Bottom 2-column Runway & Metered Cap summary */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] px-3.5 py-3">
          <div className="flex items-center justify-between">
            <b className="font-semibold">Metered spend cap</b>
            <span className="iris-num font-semibold">
              {formatUsd(billedSpendUsd)}
              {totalCapUsd > 0 ? ` / ${formatUsd(totalCapUsd, 0)}` : ""}
            </span>
          </div>
          <div className="mt-2 h-[5px] overflow-hidden rounded-full bg-[var(--track)]">
            <div
              className="h-full rounded-full bg-[var(--c-or)]"
              style={{
                width: `${
                  totalCapUsd > 0
                    ? Math.min(100, Math.round((billedSpendUsd / totalCapUsd) * 100))
                    : 0
                }%`,
              }}
            />
          </div>
          <div className="mt-2 text-[12.5px] text-[var(--fg-faint)]">
            Fallback routes stop when the metered cap is reached. Subscription pool accounts are not
            affected.
          </div>
        </div>

        <div className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] px-3.5 py-3">
          <b className="font-semibold">Runway at the current pace</b>
          <table className="mt-1.5 w-full border-collapse text-[13px]">
            <tbody>
              <tr className="border-b border-[var(--line)]">
                <td className="py-1.5 text-[var(--fg-soft)]">Fleet, all windows</td>
                <td className="iris-num py-1.5 text-right font-medium">
                  {formatRunwayHours(
                    snapshot?.fleetRunway?.fleet.hoursRemaining,
                    snapshot?.fleetRunway?.fleet.exhausted ?? false,
                  )}
                </td>
              </tr>
              <tr className="border-b border-[var(--line)]">
                <td className="py-1.5 text-[var(--fg-soft)]">Fable weekly</td>
                <td className="iris-num py-1.5 text-right font-medium">
                  {formatRunwayHours(
                    snapshot?.fleetRunway?.fable.hoursRemaining,
                    snapshot?.fleetRunway?.fable.exhausted ?? false,
                  )}
                </td>
              </tr>
              <tr>
                <td className="py-1.5 text-[var(--fg-soft)]">API spend cap</td>
                <td className="iris-num py-1.5 text-right font-medium">
                  {formatRunwayHours(
                    snapshot?.fleetRunway?.api.hoursRemaining,
                    snapshot?.fleetRunway?.api.exhausted ?? false,
                  )}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
