import * as DateTime from "effect/DateTime";

import {
  FABLE_FAMILY,
  fableResetAtMs,
  fableUtilizationAt,
  modelFamily,
  type QuotaState,
  sharedResetAtMs,
  sharedUtilizationAt,
} from "../quota/quota.ts";

export const WINDOW_DAY = "day" as const;
export const WINDOW_MONTH = "month" as const;

export interface ApiSpendConfig {
  readonly capUsd: number;
  readonly window: string;
}

export interface SelectorAccount {
  readonly name: string;
  readonly type: "oauth" | "apikey" | "api_key";
  readonly provider?: string | undefined;
  readonly priority?: number | undefined;
  readonly disabled?: boolean | undefined;
}

export interface SelectorState {
  getQuota(name: string): QuotaState | undefined;
  spendInWindow(name: string, window: string, nowMs: number): number;
  totalSpendInWindowFor(
    window: string,
    nowMs: number,
    names?: Readonly<Record<string, boolean>> | undefined,
  ): number;
}

export interface SelectorLive {
  readonly inflight?: Readonly<Record<string, number>> | undefined;
  readonly pinned?: Readonly<Record<string, number>> | undefined;
  readonly pinCurrent?: boolean | undefined;
  readonly cooldown?: Readonly<Record<string, boolean>> | undefined;
  readonly circuits?: Readonly<Record<string, boolean>> | undefined;
  readonly operatorPin?: string | undefined;
  readonly stickyByClass?: Readonly<Record<string, string>> | undefined;
  readonly spendScope?: Readonly<Record<string, boolean>> | undefined;
  readonly spend?: ApiSpendConfig | undefined;
}

export interface SelectionDecision {
  readonly account: SelectorAccount | undefined;
  readonly exhausted: boolean;
  readonly reason: string;
}

export interface SelectorConfig {
  readonly threshold: number;
  readonly fableThreshold: number;
  readonly apiSpend: ApiSpendConfig;
}

export const spendBucket = (window: string, nowMs: number): string => {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs));
  const year = String(parts.year).padStart(4, "0");
  const month = String(parts.month).padStart(2, "0");
  if (window === WINDOW_MONTH) {
    return `${year}-${month}`;
  }
  const day = String(parts.day).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

export const modelClass = (model: string): string => {
  const fam = modelFamily(model);
  return fam !== "" ? fam : "default";
};

/**
 * In-memory implementation of SelectorState matching Go config.State semantics
 * for quota and per-bucket spend accounting.
 */
export class InMemorySelectorState implements SelectorState {
  private readonly quotas = new Map<string, QuotaState>();
  private readonly spends = new Map<string, Map<string, number>>();

  setQuota(name: string, quota: QuotaState): void {
    this.quotas.set(name, {
      ...quota,
      perModel: quota.perModel ? { ...quota.perModel } : undefined,
      perModelResetMs: quota.perModelResetMs ? { ...quota.perModelResetMs } : undefined,
    });
  }

  getQuota(name: string): QuotaState | undefined {
    const q = this.quotas.get(name);
    if (q === undefined) {
      return undefined;
    }
    return {
      ...q,
      perModel: q.perModel ? { ...q.perModel } : undefined,
      perModelResetMs: q.perModelResetMs ? { ...q.perModelResetMs } : undefined,
    };
  }

  recordSpend(name: string, window: string, nowMs: number, usd: number): void {
    let buckets = this.spends.get(name);
    if (buckets === undefined) {
      buckets = new Map<string, number>();
      this.spends.set(name, buckets);
    }
    const key = spendBucket(window, nowMs);
    buckets.set(key, (buckets.get(key) ?? 0) + usd);
  }

  spendInWindow(name: string, window: string, nowMs: number): number {
    return this.spends.get(name)?.get(spendBucket(window, nowMs)) ?? 0;
  }

  totalSpendInWindowFor(
    window: string,
    nowMs: number,
    names?: Readonly<Record<string, boolean>> | undefined,
  ): number {
    const key = spendBucket(window, nowMs);
    let total = 0;
    for (const [name, buckets] of this.spends.entries()) {
      if (names !== undefined && !names[name]) {
        continue;
      }
      total += buckets.get(key) ?? 0;
    }
    return total;
  }
}

const isOAuth = (a: SelectorAccount): boolean => a.type === "oauth";
const isApiKey = (a: SelectorAccount): boolean => a.type === "apikey" || a.type === "api_key";

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareSoonerReset = (a: number | undefined, b: number | undefined): number => {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  return a < b ? -1 : 1;
};

const dropCooling = (
  pool: ReadonlyArray<SelectorAccount>,
  cooling: Readonly<Record<string, boolean>> | undefined,
): {
  readonly pool: ReadonlyArray<SelectorAccount>;
  readonly dropped: Readonly<Record<string, boolean>>;
} => {
  if (cooling === undefined) {
    return { pool, dropped: {} };
  }
  const kept: Array<SelectorAccount> = [];
  const dropped: Record<string, boolean> = {};
  let anyDropped = false;
  for (const a of pool) {
    if (cooling[a.name]) {
      dropped[a.name] = true;
      anyDropped = true;
      continue;
    }
    kept.push(a);
  }
  if (!anyDropped || kept.length === 0) {
    return { pool, dropped: {} };
  }
  return { pool: kept, dropped };
};

const stickyHolds = (
  name: string,
  pool: ReadonlyArray<SelectorAccount>,
  inflight: Readonly<Record<string, number>> | undefined,
): boolean => {
  if (inflight === undefined) {
    return true;
  }
  let hasAny = false;
  let least = Number.POSITIVE_INFINITY;
  for (const a of pool) {
    const n = inflight[a.name] ?? 0;
    if (n > 0) {
      hasAny = true;
    }
    if (n < least) {
      least = n;
    }
  }
  if (!hasAny) {
    return true;
  }
  return (inflight[name] ?? 0) <= least + 1;
};

const byName = (
  pool: ReadonlyArray<SelectorAccount>,
  name: string,
): SelectorAccount | undefined => {
  if (name === "") {
    return undefined;
  }
  for (const a of pool) {
    if (a.name === name) {
      return a;
    }
  }
  return undefined;
};

/**
 * Selects an account under the tier policy: subscriptions first (sunk cost),
 * spilling to metered API keys only when subscriptions are spent and the
 * configured spend cap has headroom.
 */
export class Selector {
  readonly threshold: number;
  readonly fableThreshold: number;
  readonly apiSpend: ApiSpendConfig;

  constructor(config: SelectorConfig) {
    this.threshold = config.threshold;
    this.fableThreshold = config.fableThreshold;
    this.apiSpend = config.apiSpend;
  }

  private spendConfig(live: SelectorLive): ApiSpendConfig {
    return live.spend ?? this.apiSpend;
  }

  private subEligible(
    account: SelectorAccount,
    state: SelectorState,
    model: string,
    nowMs: number,
  ): boolean {
    const q = state.getQuota(account.name);
    if (q === undefined) {
      return true;
    }
    if (q.credits) {
      return true;
    }
    const shared = sharedUtilizationAt(q, nowMs);
    if (shared.ok && shared.util >= this.threshold) {
      return false;
    }
    if (modelFamily(model) === FABLE_FAMILY) {
      const fable = fableUtilizationAt(q, nowMs);
      if (fable.ok && fable.util >= this.fableThreshold) {
        return false;
      }
    }
    return true;
  }

  private apiEligible(state: SelectorState, nowMs: number, live: SelectorLive): boolean {
    const spend = this.spendConfig(live);
    if (spend.capUsd < 0) {
      return true;
    }
    if (spend.capUsd === 0) {
      return false;
    }
    return state.totalSpendInWindowFor(spend.window, nowMs, live.spendScope) < spend.capUsd;
  }

  private bestSub(
    pool: ReadonlyArray<SelectorAccount>,
    state: SelectorState,
    model: string,
    nowMs: number,
    pinned: Readonly<Record<string, number>> | undefined,
    inflight: Readonly<Record<string, number>> | undefined,
  ): SelectorAccount {
    const isFable = modelFamily(model) === FABLE_FAMILY;
    const quotas = new Map<string, QuotaState | undefined>();
    for (const a of pool) {
      quotas.set(a.name, state.getQuota(a.name));
    }
    const sorted = [...pool].sort((a, b) => {
      const pinDiff = (pinned?.[a.name] ?? 0) - (pinned?.[b.name] ?? 0);
      if (pinDiff !== 0) return pinDiff;

      const inflightDiff = (inflight?.[a.name] ?? 0) - (inflight?.[b.name] ?? 0);
      if (inflightDiff !== 0) return inflightDiff;

      const prioDiff = (a.priority ?? 0) - (b.priority ?? 0);
      if (prioDiff !== 0) return prioDiff;

      const qa = quotas.get(a.name);
      const qb = quotas.get(b.name);
      const fua = qa ? fableUtilizationAt(qa, nowMs).util : 0;
      const fub = qb ? fableUtilizationAt(qb, nowMs).util : 0;

      if (isFable) {
        const resetDiff = compareSoonerReset(
          qa ? fableResetAtMs(qa) : undefined,
          qb ? fableResetAtMs(qb) : undefined,
        );
        if (resetDiff !== 0) return resetDiff;
        if (fua !== fub) return fua < fub ? -1 : 1;
        return compareStrings(a.name, b.name);
      }

      if (fua !== fub) return fua > fub ? -1 : 1;

      const sharedResetDiff = compareSoonerReset(
        qa ? sharedResetAtMs(qa) : undefined,
        qb ? sharedResetAtMs(qb) : undefined,
      );
      if (sharedResetDiff !== 0) return sharedResetDiff;

      const sua = qa ? sharedUtilizationAt(qa, nowMs).util : 0;
      const sub = qb ? sharedUtilizationAt(qb, nowMs).util : 0;
      if (sua !== sub) return sua < sub ? -1 : 1;

      return compareStrings(a.name, b.name);
    });
    return sorted[0]!;
  }

  private bestApi(
    pool: ReadonlyArray<SelectorAccount>,
    state: SelectorState,
    nowMs: number,
    pinned: Readonly<Record<string, number>> | undefined,
    inflight: Readonly<Record<string, number>> | undefined,
    live: SelectorLive,
  ): SelectorAccount {
    const window = this.spendConfig(live).window;
    const sorted = [...pool].sort((a, b) => {
      const pinDiff = (pinned?.[a.name] ?? 0) - (pinned?.[b.name] ?? 0);
      if (pinDiff !== 0) return pinDiff;

      const inflightDiff = (inflight?.[a.name] ?? 0) - (inflight?.[b.name] ?? 0);
      if (inflightDiff !== 0) return inflightDiff;

      const prioDiff = (a.priority ?? 0) - (b.priority ?? 0);
      if (prioDiff !== 0) return prioDiff;

      const sa = state.spendInWindow(a.name, window, nowMs);
      const sb = state.spendInWindow(b.name, window, nowMs);
      if (sa !== sb) return sa < sb ? -1 : 1;

      return compareStrings(a.name, b.name);
    });
    return sorted[0]!;
  }

  select(
    accounts: ReadonlyArray<SelectorAccount>,
    state: SelectorState,
    model: string,
    current: string,
    nowMs: number,
    live: SelectorLive = {},
  ): SelectionDecision {
    const subs: Array<SelectorAccount> = [];
    const apis: Array<SelectorAccount> = [];
    const circuits = live.circuits;
    for (const a of accounts) {
      if (a.disabled || circuits?.[a.name]) {
        continue;
      }
      if (isOAuth(a)) {
        subs.push(a);
      } else if (isApiKey(a)) {
        apis.push(a);
      }
    }

    const effectiveCurrent =
      current !== "" ? current : (live.stickyByClass?.[modelClass(model)] ?? "");

    const subEligible = subs.filter((a) => this.subEligible(a, state, model, nowMs));
    const apiEligible = apis.filter(() => this.apiEligible(state, nowMs, live));

    if (live.operatorPin !== undefined && live.operatorPin !== "") {
      const pinnedSub = byName(subEligible, live.operatorPin);
      if (pinnedSub !== undefined) {
        return {
          account: pinnedSub,
          exhausted: false,
          reason: "operator pin: account pinned by operator",
        };
      }
      const pinnedApi = byName(apiEligible, live.operatorPin);
      if (pinnedApi !== undefined) {
        return {
          account: pinnedApi,
          exhausted: false,
          reason: "operator pin: account pinned by operator",
        };
      }
    }

    if (subEligible.length > 0) {
      const { pool, dropped } = dropCooling(subEligible, live.cooldown);
      const sticky = byName(pool, effectiveCurrent);
      if (
        sticky !== undefined &&
        (live.pinCurrent || stickyHolds(effectiveCurrent, pool, live.inflight))
      ) {
        return {
          account: sticky,
          exhausted: false,
          reason: "sticky: current subscription under threshold",
        };
      }
      const best = this.bestSub(pool, state, model, nowMs, live.pinned, live.inflight);
      if (dropped[effectiveCurrent]) {
        return {
          account: best,
          exhausted: false,
          reason: "rotated: current account cooling down after a transient failure",
        };
      }
      return {
        account: best,
        exhausted: false,
        reason: "rotated to subscription under the model-aware drain policy",
      };
    }

    if (apiEligible.length > 0) {
      const { pool, dropped } = dropCooling(apiEligible, live.cooldown);
      const sticky = byName(pool, effectiveCurrent);
      if (
        sticky !== undefined &&
        (live.pinCurrent || stickyHolds(effectiveCurrent, pool, live.inflight))
      ) {
        return {
          account: sticky,
          exhausted: false,
          reason: "sticky: current API-key account under spend cap",
        };
      }
      const best = this.bestApi(pool, state, nowMs, live.pinned, live.inflight, live);
      if (dropped[effectiveCurrent]) {
        return {
          account: best,
          exhausted: false,
          reason: "rotated: current account cooling down after a transient failure",
        };
      }
      return {
        account: best,
        exhausted: false,
        reason: "spilled to API-key account (subscriptions spent)",
      };
    }

    return {
      account: undefined,
      exhausted: true,
      reason: "all subscriptions spent and API spend cap reached",
    };
  }
}

/**
 * Returns the enabled subscription with the most shared headroom, skipping
 * cooling accounts unless that would empty the pool.
 */
export const leastSpent = (
  accounts: ReadonlyArray<SelectorAccount>,
  state: SelectorState,
  nowMs: number,
  cooling?: Readonly<Record<string, boolean>> | undefined,
  circuits?: Readonly<Record<string, boolean>> | undefined,
): SelectorAccount | undefined => {
  const subs = accounts.filter((a) => isOAuth(a) && !a.disabled && !circuits?.[a.name]);
  const { pool } = dropCooling(subs, cooling);
  let best: SelectorAccount | undefined;
  let bestUtil = 0;
  for (const a of pool) {
    let util = 0;
    const q = state.getQuota(a.name);
    if (q !== undefined) {
      const shared = sharedUtilizationAt(q, nowMs);
      if (shared.ok) {
        util = shared.util;
      }
    }
    if (best === undefined || util < bestUtil) {
      best = a;
      bestUtil = util;
    }
  }
  return best;
};
