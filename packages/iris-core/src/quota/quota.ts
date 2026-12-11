import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const STATUS_UNKNOWN = "" as const;
export const STATUS_ALLOWED = "allowed" as const;
export const STATUS_ALLOWED_WARNING = "allowed_warning" as const;
export const STATUS_REJECTED = "rejected" as const;

export type QuotaStatus =
  | typeof STATUS_UNKNOWN
  | typeof STATUS_ALLOWED
  | typeof STATUS_ALLOWED_WARNING
  | typeof STATUS_REJECTED
  | (string & {});

export type QuotaKind = "RateLimit" | "QuotaRejection";

export interface QuotaWindow {
  readonly key: string;
  readonly status: QuotaStatus;
  readonly utilization: number;
  readonly hasUtil: boolean;
  readonly resetAtMs: number | undefined;
}

export interface QuotaSnapshot {
  readonly status: QuotaStatus;
  readonly windows: Readonly<Record<string, QuotaWindow>>;
}

export interface QuotaState {
  readonly util5h: number;
  readonly has5h: boolean;
  readonly reset5hMs?: number | undefined;
  readonly util7d: number;
  readonly has7d: boolean;
  readonly reset7dMs?: number | undefined;
  readonly perModel?: Readonly<Record<string, number>> | undefined;
  readonly perModelResetMs?: Readonly<Record<string, number>> | undefined;
  readonly credits?: boolean | undefined;
  readonly observedAtMs?: number | undefined;
}

export type HeaderInput =
  | Headers
  | Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;

export const FABLE_FAMILY = "fable";

const UNIFIED_PREFIX = "anthropic-ratelimit-unified-";

const FIELD_SUFFIXES: ReadonlySet<string> = new Set([
  "status",
  "utilization",
  "remaining",
  "reset",
]);

const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

const INTEGER_RE = /^[+-]?\d+$/;

const clamp01 = (f: number): number => {
  if (f < 0) return 0;
  if (f > 1) return 1;
  return f;
};

const parseStrictFloat = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
};

const parseStrictInt = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (!INTEGER_RE.test(trimmed)) {
    return undefined;
  }
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) ? value : undefined;
};

export const parseResetMs = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }
  const num = parseStrictFloat(trimmed);
  if (num !== undefined) {
    const secs = Math.trunc(num);
    const nanos = Math.trunc((num - secs) * 1e9);
    return secs * 1000 + Math.trunc(nanos / 1e6);
  }
  if (RFC3339_RE.test(trimmed)) {
    const dt = DateTime.make(trimmed);
    if (Option.isSome(dt)) {
      return DateTime.toEpochMillis(dt.value);
    }
  }
  return undefined;
};

const iterHeaders = (
  headers: HeaderInput,
  visit: (name: string, firstValue: string) => void,
): void => {
  if (headers instanceof Headers) {
    headers.forEach((value, name) => {
      visit(name, value);
    });
    return;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    if (typeof value === "string") {
      visit(name, value);
    } else if (value.length > 0 && value[0] !== undefined) {
      visit(name, value[0]);
    }
  }
};

const getHeader = (headers: HeaderInput, targetName: string): string => {
  if (headers instanceof Headers) {
    return headers.get(targetName) ?? "";
  }
  const lower = targetName.toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== lower || value === undefined) {
      continue;
    }
    if (typeof value === "string") {
      return value;
    }
    return value[0] ?? "";
  }
  return "";
};

interface MutableWindow {
  key: string;
  status: QuotaStatus;
  utilization: number;
  hasUtil: boolean;
  resetAtMs: number | undefined;
}

const applyField = (window: MutableWindow, field: string, val: string): void => {
  switch (field) {
    case "status":
      window.status = val.trim().toLowerCase();
      break;
    case "utilization": {
      const f = parseStrictFloat(val);
      if (f !== undefined) {
        // Values > 1 are unambiguously percentages (0-100); values <= 1 are fractions.
        window.utilization = clamp01(f > 1 ? f / 100 : f);
        window.hasUtil = true;
      }
      break;
    }
    case "remaining": {
      const f = parseStrictFloat(val);
      if (f !== undefined && f >= 0 && f <= 1) {
        window.utilization = clamp01(1 - f);
        window.hasUtil = true;
      }
      break;
    }
    case "reset": {
      const ms = parseResetMs(val);
      if (ms !== undefined) {
        window.resetAtMs = ms;
      }
      break;
    }
  }
};

/**
 * Extracts an Anthropic unified rate-limit snapshot from HTTP response headers.
 */
export const parseQuotaHeaders = (headers: HeaderInput): QuotaSnapshot => {
  let status: QuotaStatus = STATUS_UNKNOWN;
  const windows: Record<string, MutableWindow> = {};

  iterHeaders(headers, (name, val) => {
    const lower = name.toLowerCase();
    if (!lower.startsWith(UNIFIED_PREFIX)) {
      return;
    }
    const rest = lower.slice(UNIFIED_PREFIX.length);

    let field = rest;
    let windowKey = "";
    const lastDash = rest.lastIndexOf("-");
    if (lastDash >= 0) {
      const maybeField = rest.slice(lastDash + 1);
      if (FIELD_SUFFIXES.has(maybeField)) {
        field = maybeField;
        windowKey = rest.slice(0, lastDash);
      }
    }

    if (windowKey === "") {
      if (field === "status") {
        status = val.toLowerCase();
      }
      return;
    }
    if (!FIELD_SUFFIXES.has(field)) {
      return;
    }

    let w = windows[windowKey];
    if (w === undefined) {
      w = {
        key: windowKey,
        status: STATUS_UNKNOWN,
        utilization: 0,
        hasUtil: false,
        resetAtMs: undefined,
      };
      windows[windowKey] = w;
    }
    applyField(w, field, val);
  });

  return { status, windows };
};

/**
 * Maps a model id to its dedicated weekly bucket family ("fable", "sonnet",
 * "opus", "haiku"), or "" when none applies. Mythos folds into "fable".
 */
export const modelFamily = (model: string): string => {
  const m = model.toLowerCase();
  if (m.includes(FABLE_FAMILY) || m.includes("mythos")) {
    return FABLE_FAMILY;
  }
  if (m.includes("sonnet")) {
    return "sonnet";
  }
  if (m.includes("opus")) {
    return "opus";
  }
  if (m.includes("haiku")) {
    return "haiku";
  }
  return "";
};

/**
 * Normalizes an upstream per-model bucket token onto the family key used by
 * selection and state, passing unknown families through unchanged.
 */
export const normalizeFamily = (family: string): string => {
  const f = modelFamily(family);
  return f !== "" ? f : family;
};

export interface UtilizationReading {
  readonly util: number;
  readonly ok: boolean;
}

/**
 * Returns the highest utilization among the windows gating a model: 5h, 7d,
 * and the model's dedicated weekly bucket if present.
 */
export const governingUtilization = (
  snapshot: QuotaSnapshot,
  model: string,
): UtilizationReading => {
  const keys = ["5h", "7d"];
  const fam = modelFamily(model);
  if (fam !== "") {
    keys.push(`7d-${fam}`);
  }
  let util = 0;
  let ok = false;
  for (const k of keys) {
    const w = snapshot.windows[k];
    if (w !== undefined && w.hasUtil) {
      if (!ok || w.utilization > util) {
        util = w.utilization;
      }
      ok = true;
    }
  }
  return { util, ok };
};

/**
 * Returns the highest utilization across the general 5h and 7d windows.
 */
export const generalUtilization = (snapshot: QuotaSnapshot): UtilizationReading => {
  let util = 0;
  let ok = false;
  for (const k of ["5h", "7d"]) {
    const w = snapshot.windows[k];
    if (w !== undefined && w.hasUtil) {
      if (!ok || w.utilization > util) {
        util = w.utilization;
      }
      ok = true;
    }
  }
  return { util, ok };
};

/**
 * Returns the earliest known reset epoch milliseconds across all windows.
 */
export const soonestResetMs = (snapshot: QuotaSnapshot): number | undefined => {
  let soonest: number | undefined;
  for (const w of Object.values(snapshot.windows)) {
    if (w.resetAtMs === undefined) {
      continue;
    }
    if (soonest === undefined || w.resetAtMs < soonest) {
      soonest = w.resetAtMs;
    }
  }
  return soonest;
};

export interface ClassifyResult {
  readonly kind: QuotaKind;
  readonly retryAfterMs: number;
}

/**
 * Classifies a 429 response as a QuotaRejection (rotate) or transient
 * RateLimit (pause/retry), returning the retry-after hint in milliseconds.
 */
export const classifyQuota429 = (headers: HeaderInput, nowMs?: number): ClassifyResult => {
  if (getHeader(headers, "anthropic-ratelimit-unified-status").toLowerCase() === STATUS_REJECTED) {
    return { kind: "QuotaRejection", retryAfterMs: 0 };
  }
  let retryAfterMs = 0;
  const ra = getHeader(headers, "retry-after").trim();
  if (ra !== "") {
    const secs = parseStrictInt(ra);
    if (secs !== undefined) {
      retryAfterMs = secs * 1000;
    } else if (nowMs !== undefined) {
      const dt = DateTime.make(ra);
      if (Option.isSome(dt)) {
        retryAfterMs = DateTime.toEpochMillis(dt.value) - nowMs;
      }
    }
  }
  return { kind: "RateLimit", retryAfterMs };
};

export const isWindowElapsed = (resetMs: number | undefined, nowMs: number): boolean =>
  resetMs !== undefined && nowMs >= resetMs;

export const soonerOfMs = (a: number | undefined, b: number | undefined): number | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a < b ? a : b;
};

/**
 * Returns the highest still-current utilization across 5h and 7d shared windows,
 * ignoring any window whose reset time has already elapsed.
 */
export const sharedUtilizationAt = (q: QuotaState, nowMs: number): UtilizationReading => {
  let util = 0;
  let ok = false;
  if (q.has5h && !isWindowElapsed(q.reset5hMs, nowMs)) {
    util = q.util5h;
    ok = true;
  }
  if (q.has7d && !isWindowElapsed(q.reset7dMs, nowMs) && (!ok || q.util7d > util)) {
    util = q.util7d;
    ok = true;
  }
  return { util, ok };
};

/**
 * Returns the still-current utilization of the dedicated Fable weekly bucket,
 * falling back to reset7dMs when the bucket has no reset of its own.
 */
export const fableUtilizationAt = (q: QuotaState, nowMs: number): UtilizationReading => {
  const perModel = q.perModel;
  if (perModel === undefined || !(FABLE_FAMILY in perModel)) {
    return { util: 0, ok: false };
  }
  const u = perModel[FABLE_FAMILY]!;
  const reset = q.perModelResetMs?.[FABLE_FAMILY] ?? q.reset7dMs;
  if (isWindowElapsed(reset, nowMs)) {
    return { util: 0, ok: false };
  }
  return { util: u, ok: true };
};

export const fableResetAtMs = (q: QuotaState): number | undefined =>
  q.perModelResetMs?.[FABLE_FAMILY] ?? q.reset7dMs;

export const sharedResetAtMs = (q: QuotaState): number | undefined =>
  soonerOfMs(q.reset5hMs, q.reset7dMs);

/**
 * Converts a parsed Anthropic unified header snapshot into a QuotaState.
 */
export const snapshotToQuotaState = (snapshot: QuotaSnapshot, nowMs: number): QuotaState => {
  const w5h = snapshot.windows["5h"];
  const w7d = snapshot.windows["7d"];
  const perModel: Record<string, number> = {};
  const perModelResetMs: Record<string, number> = {};
  let hasPerModel = false;
  let hasPerModelReset = false;

  for (const [key, w] of Object.entries(snapshot.windows)) {
    if (!w.hasUtil) {
      continue;
    }
    let rawFamily: string | undefined;
    if (key.startsWith("7d-")) {
      rawFamily = key.slice(3);
    } else if (key.startsWith("7d_")) {
      rawFamily = key.slice(3);
    }
    if (rawFamily === undefined || rawFamily === "") {
      continue;
    }
    const fam = normalizeFamily(rawFamily);
    perModel[fam] = w.utilization;
    hasPerModel = true;
    if (w.resetAtMs !== undefined) {
      perModelResetMs[fam] = w.resetAtMs;
      hasPerModelReset = true;
    }
  }

  return {
    util5h: w5h?.hasUtil ? w5h.utilization : 0,
    has5h: w5h?.hasUtil ?? false,
    reset5hMs: w5h?.resetAtMs,
    util7d: w7d?.hasUtil ? w7d.utilization : 0,
    has7d: w7d?.hasUtil ?? false,
    reset7dMs: w7d?.resetAtMs,
    perModel: hasPerModel ? perModel : undefined,
    perModelResetMs: hasPerModelReset ? perModelResetMs : undefined,
    observedAtMs: nowMs,
  };
};

const parseCodexPercent = (raw: string): number | undefined => {
  const value = parseStrictFloat(raw);
  if (value === undefined) {
    return undefined;
  }
  if (value < 0) return 0;
  if (value > 100) return 1;
  return value / 100;
};

const parseCodexResetMs = (
  headers: HeaderInput,
  prefix: string,
  nowMs: number,
): number | undefined => {
  const secs = parseStrictInt(getHeader(headers, `${prefix}reset-after-seconds`));
  if (secs === undefined || secs < 0) {
    return undefined;
  }
  return nowMs + secs * 1000;
};

export interface CodexCreditsReading {
  readonly credits: boolean;
  readonly ok: boolean;
}

/**
 * Reads Codex purchased-credits backstop headers (x-codex-credits-*).
 * ok is false when the headers are absent so callers preserve prior state.
 */
export const parseCodexCredits = (headers: HeaderInput): CodexCreditsReading => {
  const raw = getHeader(headers, "x-codex-credits-has-credits").trim();
  if (raw === "") {
    return { credits: false, ok: false };
  }
  if (raw.toLowerCase() !== "true") {
    return { credits: false, ok: true };
  }
  if (getHeader(headers, "x-codex-credits-unlimited").trim().toLowerCase() === "true") {
    return { credits: true, ok: true };
  }
  const balance = parseStrictFloat(getHeader(headers, "x-codex-credits-balance"));
  if (balance === undefined) {
    return { credits: true, ok: true };
  }
  return { credits: balance > 0, ok: true };
};

export interface CodexQuotaParseResult {
  readonly state: QuotaState;
  readonly observed: boolean;
}

/**
 * Parses Codex x-codex-primary-* / x-codex-secondary-* and x-codex-credits-*
 * headers onto an existing (or fresh) QuotaState.
 */
export const parseCodexQuotaHeaders = (
  headers: HeaderInput,
  nowMs: number,
  current?: QuotaState,
): CodexQuotaParseResult => {
  const hasSnapshot =
    getHeader(headers, "x-codex-primary-window-minutes") !== "" ||
    getHeader(headers, "x-codex-secondary-window-minutes") !== "";

  let util5h = hasSnapshot ? 0 : (current?.util5h ?? 0);
  let has5h = hasSnapshot ? false : (current?.has5h ?? false);
  let reset5hMs = hasSnapshot ? undefined : current?.reset5hMs;
  let util7d = hasSnapshot ? 0 : (current?.util7d ?? 0);
  let has7d = hasSnapshot ? false : (current?.has7d ?? false);
  let reset7dMs = hasSnapshot ? undefined : current?.reset7dMs;
  let credits = current?.credits;
  let observed = hasSnapshot;

  for (const prefix of ["x-codex-primary-", "x-codex-secondary-"]) {
    const util = parseCodexPercent(getHeader(headers, `${prefix}used-percent`));
    if (util === undefined) {
      continue;
    }
    const windowMinutes = parseStrictInt(getHeader(headers, `${prefix}window-minutes`));
    if (windowMinutes === undefined) {
      continue;
    }
    if (windowMinutes === 300) {
      util5h = util;
      has5h = true;
      reset5hMs = parseCodexResetMs(headers, prefix, nowMs);
      observed = true;
    } else if (windowMinutes === 10080) {
      util7d = util;
      has7d = true;
      reset7dMs = parseCodexResetMs(headers, prefix, nowMs);
      observed = true;
    }
  }

  const creditsReading = parseCodexCredits(headers);
  if (creditsReading.ok) {
    credits = creditsReading.credits;
    observed = true;
  }

  return {
    observed,
    state: {
      util5h,
      has5h,
      reset5hMs,
      util7d,
      has7d,
      reset7dMs,
      perModel: current?.perModel,
      perModelResetMs: current?.perModelResetMs,
      credits,
      observedAtMs: observed ? nowMs : current?.observedAtMs,
    },
  };
};

const AntigravityBucketSchema = Schema.Struct({
  bucketId: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remainingFraction: Schema.optional(Schema.NullOr(Schema.Number)),
  resetTime: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});

const AntigravityQuotaSummarySchema = Schema.fromJsonString(
  Schema.Struct({
    groups: Schema.optional(
      Schema.Array(
        Schema.Struct({
          buckets: Schema.optional(Schema.Array(AntigravityBucketSchema)),
        }),
      ),
    ),
    buckets: Schema.optional(Schema.Array(AntigravityBucketSchema)),
  }),
);

const AntigravityQuotaInfoSchema = Schema.Struct({
  remainingFraction: Schema.optional(Schema.NullOr(Schema.Number)),
  resetTime: Schema.optional(Schema.String),
});

const AntigravityModelsQuotaSchema = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          modelProvider: Schema.optional(Schema.String),
          quotaInfo: Schema.optional(Schema.NullOr(AntigravityQuotaInfoSchema)),
          weeklyQuotaInfo: Schema.optional(Schema.NullOr(AntigravityQuotaInfoSchema)),
        }),
      ),
    ),
  }),
);

const decodeAntigravitySummary = Schema.decodeUnknownOption(AntigravityQuotaSummarySchema);
const decodeAntigravityModels = Schema.decodeUnknownOption(AntigravityModelsQuotaSchema);

export interface AntigravityQuotaParseResult {
  readonly state: QuotaState;
  readonly ok: boolean;
}

const emptyQuotaState: QuotaState = {
  util5h: 0,
  has5h: false,
  util7d: 0,
  has7d: false,
};

/**
 * Parses Antigravity v1internal:retrieveUserQuotaSummary JSON into QuotaState.
 */
export const parseAntigravityQuotaSummary = (raw: string): AntigravityQuotaParseResult => {
  const parsed = decodeAntigravitySummary(raw);
  if (Option.isNone(parsed)) {
    return { state: emptyQuotaState, ok: false };
  }
  const payload = parsed.value;
  const all: Array<typeof AntigravityBucketSchema.Type> = [];
  for (const g of payload.groups ?? []) {
    if (g.buckets) {
      all.push(...g.buckets);
    }
  }
  if (all.length === 0 && payload.buckets) {
    all.push(...payload.buckets);
  }

  let has5h = false;
  let util5h = 0;
  let reset5hMs: number | undefined;
  let has7d = false;
  let util7d = 0;
  let reset7dMs: number | undefined;
  const perModel: Record<string, number> = {};
  const perModelResetMs: Record<string, number> = {};
  let hasPerModel = false;
  let hasPerModelReset = false;
  let anyFound = false;

  for (const b of all) {
    const remRaw = b.remainingFraction;
    if (b.disabled || remRaw === undefined || remRaw === null || Number.isNaN(remRaw)) {
      continue;
    }
    const util = 1 - clamp01(remRaw);
    const resetMs = b.resetTime ? parseResetMs(b.resetTime) : undefined;
    anyFound = true;
    const bucketId = b.bucketId ?? "";
    const isPrimaryGemini =
      bucketId.startsWith("gemini-") &&
      !bucketId.startsWith("gemini-argon-") &&
      !bucketId.startsWith("gemini-carbon-");

    if (b.window === "5h") {
      if (!has5h || (isPrimaryGemini && util >= util5h)) {
        has5h = true;
        util5h = util;
        reset5hMs = resetMs;
      }
    } else if (b.window === "weekly") {
      if (!has7d || (isPrimaryGemini && util >= util7d)) {
        has7d = true;
        util7d = util;
        reset7dMs = resetMs;
      }
    }

    if (b.window === "weekly" && !isPrimaryGemini && bucketId !== "") {
      const prev = perModel[bucketId];
      if (prev === undefined || util > prev) {
        perModel[bucketId] = util;
        hasPerModel = true;
        if (resetMs !== undefined) {
          perModelResetMs[bucketId] = resetMs;
          hasPerModelReset = true;
        }
      }
    }
  }

  return {
    ok: anyFound,
    state: {
      util5h,
      has5h,
      reset5hMs,
      util7d,
      has7d,
      reset7dMs,
      perModel: hasPerModel ? perModel : undefined,
      perModelResetMs: hasPerModelReset ? perModelResetMs : undefined,
    },
  };
};

/**
 * Parses Antigravity fetchAvailableModels JSON into QuotaState.
 */
export const parseAntigravityModelsQuota = (raw: string): AntigravityQuotaParseResult => {
  const parsed = decodeAntigravityModels(raw);
  if (Option.isNone(parsed)) {
    return { state: emptyQuotaState, ok: false };
  }
  let has5h = false;
  let util5h = 0;
  let reset5hMs: number | undefined;
  let has7d = false;
  let util7d = 0;
  let reset7dMs: number | undefined;
  let anyFound = false;

  for (const [id, m] of Object.entries(parsed.value.models ?? {})) {
    if (m.modelProvider !== "MODEL_PROVIDER_GOOGLE" && !id.startsWith("gemini-")) {
      continue;
    }
    const qInfo = m.quotaInfo;
    if (
      qInfo !== undefined &&
      qInfo !== null &&
      qInfo.remainingFraction !== undefined &&
      qInfo.remainingFraction !== null
    ) {
      const util = 1 - clamp01(qInfo.remainingFraction);
      anyFound = true;
      if (!has5h || util > util5h) {
        has5h = true;
        util5h = util;
        const ms = qInfo.resetTime ? parseResetMs(qInfo.resetTime) : undefined;
        if (ms !== undefined) {
          reset5hMs = ms;
        }
      }
    }
    const wInfo = m.weeklyQuotaInfo;
    if (
      wInfo !== undefined &&
      wInfo !== null &&
      wInfo.remainingFraction !== undefined &&
      wInfo.remainingFraction !== null
    ) {
      const util = 1 - clamp01(wInfo.remainingFraction);
      anyFound = true;
      if (!has7d || util > util7d) {
        has7d = true;
        util7d = util;
        const ms = wInfo.resetTime ? parseResetMs(wInfo.resetTime) : undefined;
        if (ms !== undefined) {
          reset7dMs = ms;
        }
      }
    }
  }

  return {
    ok: anyFound,
    state: {
      util5h,
      has5h,
      reset5hMs,
      util7d,
      has7d,
      reset7dMs,
    },
  };
};
