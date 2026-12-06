import type { Readout, ReadoutProgress } from "@lathe/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatDuration } from "./orchestrationTimingCopy.ts";
import { readoutEta, type ReadoutPace } from "./readout.ts";

/** A running readout with no update for this long renders quiet. */
const READOUT_QUIET_AFTER_MS = 10_000;

/** Fewer decimals as the number grows, so 4.21 ms and 2,010 tests both read cleanly. */
export function formatReadoutNumber(value: number, locale?: string): string {
  const magnitude = Math.abs(value);
  const maximumFractionDigits = magnitude < 10 ? 2 : magnitude < 100 ? 1 : 0;
  return new Intl.NumberFormat(locale, { maximumFractionDigits }).format(value);
}

export function formatReadoutValue(value: number | string, locale?: string): string {
  return typeof value === "number" ? formatReadoutNumber(value, locale) : value;
}

/** Share of the way to `max`, or null for a count with no known end. */
export function readoutProgressFraction(progress: ReadoutProgress | undefined): number | null {
  if (progress?.max === undefined) return null;
  return Math.min(1, Math.max(0, progress.value / progress.max));
}

function formatReadoutSeconds(ms: number, resolve: M): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return resolve(msg`${{ seconds }}s`);
  return formatDuration(seconds * 1000, resolve);
}

function formatReadoutRate(perSecond: number, unit: string | undefined, resolve: M) {
  const rate = formatReadoutNumber(perSecond);
  return unit ? resolve(msg`${{ rate }} ${{ unit }}/s`) : resolve(msg`${{ rate }}/s`);
}

/** Longest count drawn as separate steps; past it a continuous bar reads better. */
const READOUT_MAX_SEGMENTS = 12;

/** A short whole-number count, such as phases, drawn as steps instead of one bar. */
export function readoutSegments(
  progress: ReadoutProgress | undefined,
): { readonly count: number; readonly done: number } | null {
  const max = progress?.max;
  if (progress === undefined || max === undefined) return null;
  if (!Number.isInteger(max) || !Number.isInteger(progress.value)) return null;
  if (max < 2 || max > READOUT_MAX_SEGMENTS) return null;
  return { count: max, done: Math.min(max, progress.value) };
}

export interface ReadoutClock {
  /** Time since the readout started, always ticking. */
  readonly elapsed: string;
  /** Time left, the rate, or how long ago it last moved once quiet; null when none applies. */
  readonly status: string | null;
  readonly quiet: boolean;
}

/**
 * The ticking parts of a running readout: how long it has run, and its status. The status is the
 * time left when the end is known, the rate for an open count, and how long ago it last moved once
 * it goes quiet. `nowMs` is on the server's clock, like the readout's timestamps.
 */
export function readoutClock(
  readout: Readout,
  pace: ReadoutPace | undefined,
  nowMs: number,
  resolve: M = mFallback,
): ReadoutClock {
  const elapsed = formatReadoutSeconds(nowMs - Date.parse(readout.startedAt), resolve);
  const silentMs = nowMs - Date.parse(readout.updatedAt);
  if (silentMs >= READOUT_QUIET_AFTER_MS) {
    const duration = formatReadoutSeconds(silentMs, resolve);
    return { elapsed, status: resolve(msg`updated ${{ duration }} ago`), quiet: true };
  }
  const eta = readoutEta(pace, readout);
  if (eta !== undefined && pace !== undefined) {
    const duration = formatReadoutSeconds(Math.max(0, eta - (nowMs - pace.atMs)), resolve);
    return { elapsed, status: resolve(msg`${{ duration }} left`), quiet: false };
  }
  if (readout.progress?.max === undefined && pace?.rate !== undefined && pace.rate > 0) {
    return {
      elapsed,
      status: formatReadoutRate(pace.rate * 1000, readout.progress?.unit, resolve),
      quiet: false,
    };
  }
  return { elapsed, status: null, quiet: false };
}

/** The frozen second line of a settled readout: count, how long it took, its pace, and detail. */
export function settledReadoutSummary(
  readout: Readout,
  resolve: M = mFallback,
  locale?: string,
): string {
  const { progress } = readout;
  const durationMs = Date.parse(readout.updatedAt) - Date.parse(readout.startedAt);
  const lastSpark = readout.spark?.values.at(-1);
  const count =
    progress === undefined
      ? lastSpark === undefined
        ? undefined
        : [formatReadoutNumber(lastSpark, locale), readout.spark?.unit].filter(Boolean).join(" ")
      : [
          progress.max === undefined || progress.max === progress.value
            ? formatReadoutNumber(progress.value, locale)
            : `${formatReadoutNumber(progress.value, locale)} / ${formatReadoutNumber(progress.max, locale)}`,
          progress.unit,
        ]
          .filter(Boolean)
          .join(" ");
  const rate =
    progress !== undefined && progress.value > 0 && durationMs >= 1000
      ? formatReadoutRate((progress.value / durationMs) * 1000, progress.unit, resolve)
      : undefined;
  return [
    count,
    Number.isFinite(durationMs) ? formatReadoutSeconds(durationMs, resolve) : undefined,
    rate,
    readout.detail,
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(" · ");
}

/** The numbers a collapsed pill shows: the count, or the latest trend value with its unit. */
export function readoutPillNumbers(readout: Readout, locale?: string): string | null {
  const { progress, spark } = readout;
  if (progress !== undefined) {
    const value = formatReadoutNumber(progress.value, locale);
    return progress.max === undefined
      ? [value, progress.unit].filter(Boolean).join(" ")
      : `${value} / ${formatReadoutNumber(progress.max, locale)}`;
  }
  const last = spark?.values.at(-1);
  if (last === undefined) return null;
  return [formatReadoutNumber(last, locale), spark?.unit].filter(Boolean).join(" ");
}

/** SVG path data for a trend line and the area under it, in a `width` by `height` box. */
export function readoutSparkPaths(
  values: ReadonlyArray<number>,
  width: number,
  height: number,
): { readonly line: string; readonly area: string } | null {
  if (values.length < 2) return null;
  let low = Infinity;
  let high = -Infinity;
  for (const value of values) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  // A flat series draws through the middle instead of dividing by zero.
  const span = high - low || 1;
  const offset = high === low ? 0.5 : 0;
  const inset = 2;
  const last = values.length - 1;
  const line = values
    .map((value, index) => {
      const x = (index / last) * width;
      const y = inset + (1 - ((value - low) / span + offset)) * (height - inset * 2);
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
  return { line, area: `${line} L${width} ${height} L0 ${height} Z` };
}

/** Bar heights as `scaleY` factors, with a sliver for zero so empty buckets stay visible. */
export function readoutBarScales(
  values: ReadonlyArray<number>,
  minSlots = 0,
): ReadonlyArray<number> {
  let max = 0;
  for (const value of values) max = Math.max(max, value);
  const scales = values.map((value) => (max === 0 ? 0.02 : Math.max(0.02, value / max)));
  // Empty slots keep a short, growing series from stretching each bar across the card.
  while (scales.length < minSlots) scales.push(0);
  return scales;
}
