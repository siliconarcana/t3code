import {
  HOUR_MS,
  KIND_AT,
  KIND_BEYOND_HORIZON,
  KIND_IDLE,
  KIND_UNKNOWN,
  RATE_EPSILON,
  type Runway,
} from "./types.ts";

export interface SimAccount {
  readonly headroom: number;
  readonly rate: number;
  readonly resetMs?: number | undefined;
}

interface Refill {
  readonly atMs: number;
  readonly gain: number;
}

export const hoursToMs = (hours: number): number => Math.trunc(hours * HOUR_MS);

/**
 * Predicts when the pooled headroom across accounts empties at the summed
 * drain rate, accounting for scheduled window resets and steady-state refills.
 */
export const simulate = (
  nowMs: number,
  threshold: number,
  accounts: ReadonlyArray<SimAccount>,
  periodMs: number,
  horizonMs: number,
): Runway => {
  if (accounts.length === 0) {
    return { kind: KIND_UNKNOWN };
  }
  let pool = 0;
  let poolMax = 0;
  let totalRate = 0;
  const refills: Array<Refill> = [];
  const endMs = nowMs + horizonMs;
  const periodHours = periodMs / HOUR_MS;

  for (const a of accounts) {
    pool += a.headroom;
    poolMax += threshold;
    totalRate += a.rate;
    if (a.resetMs === undefined || a.resetMs <= nowMs || a.resetMs > endMs) {
      continue;
    }
    refills.push({ atMs: a.resetMs, gain: threshold - a.headroom });
    let steady = a.rate * periodHours;
    if (steady > threshold) {
      steady = threshold;
    }
    for (let atMs = a.resetMs + periodMs; atMs < endMs; atMs += periodMs) {
      refills.push({ atMs, gain: steady });
    }
  }

  if (totalRate < RATE_EPSILON) {
    return { kind: KIND_IDLE };
  }

  refills.sort((a, b) => a.atMs - b.atMs);
  let tMs = nowMs;
  for (const r of refills) {
    const need = totalRate * ((r.atMs - tMs) / HOUR_MS);
    if (pool <= need) {
      return { kind: KIND_AT, atMs: tMs + hoursToMs(pool / totalRate) };
    }
    pool -= need;
    pool += r.gain;
    if (pool > poolMax) {
      pool = poolMax;
    }
    tMs = r.atMs;
  }

  const remainingNeed = totalRate * ((endMs - tMs) / HOUR_MS);
  if (pool <= remainingNeed) {
    return { kind: KIND_AT, atMs: tMs + hoursToMs(pool / totalRate) };
  }
  return { kind: KIND_BEYOND_HORIZON };
};
