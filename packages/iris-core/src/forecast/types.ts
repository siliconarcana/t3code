export const KIND_AT = "at" as const;
export const KIND_IDLE = "idle" as const;
export const KIND_BEYOND_HORIZON = "beyondHorizon" as const;
export const KIND_RESETS_FIRST = "resetsFirst" as const;
export const KIND_UNKNOWN = "unknown" as const;
export const KIND_DISABLED = "disabled" as const;

export type RunwayKind =
  | typeof KIND_AT
  | typeof KIND_IDLE
  | typeof KIND_BEYOND_HORIZON
  | typeof KIND_RESETS_FIRST
  | typeof KIND_UNKNOWN
  | typeof KIND_DISABLED;

export const WINDOW_5H = "5h" as const;
export const WINDOW_7D = "7d" as const;

export const HOUR_MS = 3_600_000;
export const HALF_LIFE_MS = 30 * 60 * 1000;
export const MIN_SPACING_MS = 1000;
export const PERSIST_EVERY_MS = 30_000;
export const RATE_EPSILON = 1e-4;
export const SPEND_EPSILON = 1e-6;
export const HORIZON_MS = 7 * 24 * HOUR_MS;
export const TAU_HOURS = HALF_LIFE_MS / HOUR_MS / Math.LN2;

export interface Runway {
  readonly kind: RunwayKind;
  readonly atMs?: number | undefined;
}

export interface WindowForecast {
  readonly ratePerHour: number;
  readonly runway: Runway;
}

export interface AccountForecast {
  readonly windows?: Readonly<Record<string, WindowForecast>> | undefined;
  readonly spendRateUsdPerHour?: number | undefined;
}

export interface Forecast {
  readonly workloadRatePerHour: number;
  readonly fableRatePerHour: number;
  readonly spendRateUsdPerHour: number;
  readonly apiSpendRateUsdPerHour: number;
  readonly fleet: Runway;
  readonly fable: Runway;
  readonly api: Runway;
  readonly accounts: Readonly<Record<string, AccountForecast>>;
}

export interface WindowInput {
  readonly util: number;
  readonly resetMs?: number | undefined;
}

export interface AccountInput {
  readonly name: string;
  readonly provider?: string | undefined;
  readonly subscription: boolean;
  readonly enabled: boolean;
  readonly windows?: Readonly<Record<string, WindowInput>> | undefined;
}

export interface SnapshotInput {
  readonly nowMs: number;
  readonly threshold: number;
  readonly fableThreshold: number;
  readonly accounts: ReadonlyArray<AccountInput>;
  readonly apiProvider?: string | undefined;
  readonly apiCapUsd: number;
  readonly spendWindow: string;
  readonly totalSpendUsd: number;
}
