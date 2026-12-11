import * as DateTime from "effect/DateTime";

import { FABLE_FAMILY, isWindowElapsed } from "../quota/quota.ts";
import { hoursToMs, type SimAccount, simulate } from "./sim.ts";
import {
  type AccountForecast,
  type Forecast,
  HORIZON_MS,
  HOUR_MS,
  KIND_AT,
  KIND_BEYOND_HORIZON,
  KIND_DISABLED,
  KIND_IDLE,
  KIND_RESETS_FIRST,
  KIND_UNKNOWN,
  MIN_SPACING_MS,
  PERSIST_EVERY_MS,
  RATE_EPSILON,
  type Runway,
  type SnapshotInput,
  SPEND_EPSILON,
  TAU_HOURS,
  WINDOW_5H,
  WINDOW_7D,
  type WindowForecast,
  type WindowInput,
} from "./types.ts";

interface WindowState {
  lastUtil: number;
  lastAtMs: number;
  rate: number;
  lastPersistMs: number;
}

interface SpendState {
  rate: number;
  lastAtMs: number | undefined;
}

const spendRateAt = (st: SpendState | undefined, nowMs: number): number => {
  if (st === undefined || st.lastAtMs === undefined) {
    return 0;
  }
  if (nowMs > st.lastAtMs) {
    return st.rate * Math.exp(-(nowMs - st.lastAtMs) / HOUR_MS / TAU_HOURS);
  }
  return st.rate;
};

export const clampHeadroom = (threshold: number, util: number): number => {
  const h = threshold - util;
  if (h < 0) return 0;
  if (h > threshold) return threshold;
  return h;
};

export const windowRunway = (
  nowMs: number,
  threshold: number,
  w: WindowInput,
  rate: number,
): Runway => {
  if (w.util >= threshold) {
    return { kind: KIND_AT, atMs: nowMs };
  }
  if (rate < RATE_EPSILON) {
    return { kind: KIND_IDLE };
  }
  const atMs = nowMs + hoursToMs((threshold - w.util) / rate);
  if (w.resetMs !== undefined && w.resetMs > nowMs && w.resetMs < atMs) {
    return { kind: KIND_RESETS_FIRST, atMs: w.resetMs };
  }
  if (atMs > nowMs + HORIZON_MS) {
    return { kind: KIND_BEYOND_HORIZON };
  }
  return { kind: KIND_AT, atMs };
};

export const earlierRunway = (a: Runway, b: Runway): Runway => {
  if (a.kind === KIND_AT && b.kind === KIND_AT) {
    if (b.atMs !== undefined && (a.atMs === undefined || b.atMs < a.atMs)) {
      return b;
    }
    return a;
  }
  if (a.kind === KIND_AT) return a;
  if (b.kind === KIND_AT) return b;
  if (a.kind === KIND_BEYOND_HORIZON || b.kind === KIND_BEYOND_HORIZON) {
    return { kind: KIND_BEYOND_HORIZON };
  }
  if (a.kind === KIND_IDLE || b.kind === KIND_IDLE) {
    return { kind: KIND_IDLE };
  }
  return { kind: KIND_UNKNOWN };
};

export const nextRolloverMs = (window: string, nowMs: number): number => {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs));
  if (window === "month") {
    const nextMonth =
      parts.month === 12
        ? { year: parts.year + 1, month: 1, day: 1 }
        : { year: parts.year, month: parts.month + 1, day: 1 };
    return DateTime.toEpochMillis(DateTime.makeUnsafe(nextMonth));
  }
  const startOfDay = DateTime.makeUnsafe({
    year: parts.year,
    month: parts.month,
    day: parts.day,
  });
  return DateTime.toEpochMillis(DateTime.add(startOfDay, { days: 1 }));
};

export const apiRunway = (
  nowMs: number,
  capUsd: number,
  spentUsd: number,
  ratePerHour: number,
  window: string,
): Runway => {
  if (capUsd <= 0) {
    return { kind: KIND_DISABLED };
  }
  if (spentUsd >= capUsd) {
    return { kind: KIND_AT, atMs: nowMs };
  }
  if (ratePerHour < SPEND_EPSILON) {
    return { kind: KIND_IDLE };
  }
  const atMs = nowMs + hoursToMs((capUsd - spentUsd) / ratePerHour);
  const rollover = nextRolloverMs(window, nowMs);
  if (rollover < atMs) {
    return { kind: KIND_RESETS_FIRST, atMs: rollover };
  }
  if (atMs > nowMs + HORIZON_MS) {
    return { kind: KIND_BEYOND_HORIZON };
  }
  return { kind: KIND_AT, atMs };
};

/**
 * Ingests quota and spend observations and maintains EWMA consumption rates
 * for per-account, fleet, Fable, and API spend runway predictions.
 */
export class Tracker {
  private readonly windows = new Map<string, Map<string, WindowState>>();
  private readonly spend = new Map<string, SpendState>();

  /**
   * Folds one utilization observation into an account's window rate.
   * Returns true when this observation should be persisted.
   */
  observe(account: string, window: string, util: number, atMs: number): boolean {
    let ws = this.windows.get(account);
    if (ws === undefined) {
      ws = new Map<string, WindowState>();
      this.windows.set(account, ws);
    }
    const st = ws.get(window);
    if (st === undefined) {
      ws.set(window, {
        lastUtil: util,
        lastAtMs: atMs,
        rate: 0,
        lastPersistMs: atMs,
      });
      return true;
    }
    const dtMs = atMs - st.lastAtMs;
    if (dtMs < MIN_SPACING_MS) {
      return false;
    }
    const persist = atMs - st.lastPersistMs >= PERSIST_EVERY_MS;
    if (persist) {
      st.lastPersistMs = atMs;
    }
    const delta = util - st.lastUtil;
    st.lastUtil = util;
    st.lastAtMs = atMs;
    if (delta < 0) {
      return persist;
    }
    const dtHours = dtMs / HOUR_MS;
    const inst = delta / dtHours;
    const weight = 1 - Math.exp(-dtHours / TAU_HOURS);
    st.rate = weight * inst + (1 - weight) * st.rate;
    return persist;
  }

  /**
   * Folds one spend event (usd > 0) into an account's USD/hour rate using an
   * exponential kernel whose integral over time equals the event's cost.
   */
  observeSpend(account: string, usd: number, atMs: number): void {
    if (usd <= 0) {
      return;
    }
    let st = this.spend.get(account);
    if (st === undefined) {
      st = { rate: 0, lastAtMs: undefined };
      this.spend.set(account, st);
    }
    if (st.lastAtMs !== undefined && atMs > st.lastAtMs) {
      st.rate *= Math.exp(-(atMs - st.lastAtMs) / HOUR_MS / TAU_HOURS);
    }
    st.rate += usd / TAU_HOURS;
    st.lastAtMs = atMs;
  }

  /**
   * Returns the current EWMA utilization rate for an account window.
   */
  rateFor(account: string, window: string): number {
    return this.windows.get(account)?.get(window)?.rate ?? 0;
  }

  /**
   * Returns the account's spend rate in USD/hour decayed to nowMs.
   */
  spendRateFor(account: string, nowMs: number): number {
    return spendRateAt(this.spend.get(account), nowMs);
  }

  /**
   * Derives the full fleet, Fable, API, and per-account forecast snapshot.
   */
  snapshot(input: SnapshotInput): Forecast {
    const accountsOut: Record<string, AccountForecast> = {};
    const shared5h: Array<SimAccount> = [];
    const shared7d: Array<SimAccount> = [];
    const fable: Array<SimAccount> = [];
    let workloadRatePerHour = 0;
    let fableRatePerHour = 0;
    let spendRateUsdPerHour = 0;
    let apiSpendRateUsdPerHour = 0;
    const apiProvider = input.apiProvider ?? "";

    for (const a of input.accounts) {
      let windowsOut: Record<string, WindowForecast> | undefined;
      for (const [key, w] of Object.entries(a.windows ?? {})) {
        const thr = key === WINDOW_5H || key === WINDOW_7D ? input.threshold : input.fableThreshold;
        let rate = this.rateFor(a.name, key);
        let observed: WindowInput = w;
        if (isWindowElapsed(w.resetMs, input.nowMs)) {
          observed = { util: 0 };
          rate = 0;
        }
        if (windowsOut === undefined) {
          windowsOut = {};
        }
        windowsOut[key] = {
          ratePerHour: rate,
          runway: windowRunway(input.nowMs, thr, observed, rate),
        };
        if (!a.subscription || !a.enabled) {
          continue;
        }
        const sim: SimAccount = {
          headroom: clampHeadroom(thr, observed.util),
          rate,
          resetMs: observed.resetMs,
        };
        if (key === WINDOW_5H) {
          shared5h.push(sim);
          workloadRatePerHour += rate;
        } else if (key === WINDOW_7D) {
          shared7d.push(sim);
        } else if (key === FABLE_FAMILY) {
          fable.push(sim);
          fableRatePerHour += rate;
        }
      }

      const sr = spendRateAt(this.spend.get(a.name), input.nowMs);
      let acctSpendRate: number | undefined;
      if (sr > 0) {
        acctSpendRate = sr;
        spendRateUsdPerHour += sr;
        const acctProvider = a.provider ?? "";
        if (
          a.enabled &&
          (apiProvider === "" || acctProvider === "" || acctProvider === apiProvider)
        ) {
          apiSpendRateUsdPerHour += sr;
        }
      }

      if (windowsOut !== undefined || acctSpendRate !== undefined) {
        accountsOut[a.name] = {
          ...(windowsOut !== undefined ? { windows: windowsOut } : {}),
          ...(acctSpendRate !== undefined ? { spendRateUsdPerHour: acctSpendRate } : {}),
        };
      }
    }

    const fleet = earlierRunway(
      simulate(input.nowMs, input.threshold, shared5h, 5 * HOUR_MS, HORIZON_MS),
      simulate(input.nowMs, input.threshold, shared7d, 7 * 24 * HOUR_MS, HORIZON_MS),
    );
    const fableRunway = simulate(
      input.nowMs,
      input.fableThreshold,
      fable,
      7 * 24 * HOUR_MS,
      HORIZON_MS,
    );
    const api = apiRunway(
      input.nowMs,
      input.apiCapUsd,
      input.totalSpendUsd,
      apiSpendRateUsdPerHour,
      input.spendWindow,
    );

    return {
      workloadRatePerHour,
      fableRatePerHour,
      spendRateUsdPerHour,
      apiSpendRateUsdPerHour,
      fleet,
      fable: fableRunway,
      api,
      accounts: accountsOut,
    };
  }
}

export const createTracker = (): Tracker => new Tracker();
