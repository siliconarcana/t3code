import type { AccountStatus, ProviderId, Route, UsageWindow } from "@lathe/iris-contract/status";
import type { DisplaySettings } from "@lathe/iris-contract/settings";

export const PROVIDER_ORDER: ReadonlyArray<ProviderId> = [
  "anthropic",
  "openai_codex",
  "antigravity",
  "openrouter",
  "openai_api",
];

export const PROVIDER_META: Record<
  ProviderId,
  { readonly label: string; readonly chartColor: string; readonly billed: boolean }
> = {
  anthropic: { label: "Claude", chartColor: "var(--c-claude)", billed: false },
  openai_codex: { label: "Codex", chartColor: "var(--c-codex)", billed: false },
  antigravity: { label: "Antigravity", chartColor: "var(--c-ag)", billed: false },
  openrouter: { label: "OpenRouter", chartColor: "var(--c-or)", billed: true },
  openai_api: { label: "OpenAI API", chartColor: "var(--c-codex)", billed: true },
};

export function providerLabel(provider: ProviderId): string {
  return PROVIDER_META[provider].label;
}

export function accountDisplayName(account: Pick<AccountStatus, "name" | "alias">): string {
  return account.alias ?? account.name;
}

/** Logs and spend rollups are filed under the account name, so views look up its display name. */
export function displayNamesByAccountName(
  accounts: ReadonlyArray<Pick<AccountStatus, "name" | "alias">>,
): ReadonlyMap<string, string> {
  return new Map(accounts.map((account) => [account.name, accountDisplayName(account)] as const));
}

export function isProviderBilled(provider: ProviderId): boolean {
  return PROVIDER_META[provider].billed;
}

export function formatCountdown(targetMs: number | undefined, nowMs: number): string {
  if (targetMs === undefined) return "";
  const diffSec = Math.max(0, Math.round((targetMs - nowMs) / 1_000));
  if (diffSec === 0) return "now";
  if (diffSec < 60) return `${diffSec}s`;
  const totalMin = Math.floor(diffSec / 60);
  if (totalMin < 60) {
    const remSec = diffSec % 60;
    return totalMin < 15 && remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  }
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatRelativeAge(timestampMs: number | undefined, nowMs: number): string {
  if (timestampMs === undefined) return "-";
  const diffSec = Math.max(0, Math.round((nowMs - timestampMs) / 1_000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec} s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} d ago`;
}

export function formatRunwayHours(hours: number | undefined, exhausted: boolean): string {
  if (exhausted) return "Exhausted";
  if (hours === undefined || !Number.isFinite(hours)) return "Idle";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} m`;
  if (hours < 48) return `${hours >= 10 ? Math.round(hours) : hours.toFixed(1)} h`;
  return `${(hours / 24).toFixed(1)} d`;
}

const INT_FORMATTER = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 0,
});

function formatFixedNumber(value: number, digits: number): string {
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export function formatInt(count: number): string {
  if (!Number.isFinite(count)) return "-";
  return INT_FORMATTER.format(Math.round(count));
}

export function formatUsd(amount: number | undefined, precision?: number): string {
  if (amount === undefined || !Number.isFinite(amount)) return "-";
  const digits = precision !== undefined ? precision : amount > 0 && amount < 0.01 ? 4 : 2;
  const sign = amount < 0 ? "-" : "";
  return `${sign}$${formatFixedNumber(Math.abs(amount), digits)}`;
}

export function formatTokensCompact(count: number): string {
  if (!Number.isFinite(count)) return "-";
  const abs = Math.abs(count);
  const sign = count < 0 ? "-" : "";
  if (abs >= 1_000_000_000) {
    const val = abs / 1_000_000_000;
    return `${sign}${formatFixedNumber(val, val >= 10 ? 1 : 2)}B`;
  }
  if (abs >= 1_000_000) {
    const val = abs / 1_000_000;
    return `${sign}${formatFixedNumber(val, val >= 10 ? 1 : 2)}M`;
  }
  if (abs >= 1_000) {
    return `${sign}${formatFixedNumber(abs / 1_000, 1)}k`;
  }
  return formatInt(count);
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatLatencyMs(ms: number | undefined): string {
  if (ms === undefined) return "-";
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
}

export function formatTimeOfDay(timestampMs: number): string {
  const date = new Date(timestampMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export type BarTone = "normal" | "warn" | "crit";

export function getWindowBarTone(
  utilization: number,
  display: Pick<DisplaySettings, "quotaBarAmberPercent" | "quotaBarRedPercent">,
): BarTone {
  const pct = utilization * 100;
  if (pct >= display.quotaBarRedPercent) return "crit";
  if (pct >= display.quotaBarAmberPercent) return "warn";
  return "normal";
}

export interface DisplayWindow {
  readonly key: string;
  readonly label: string;
  readonly utilization: number;
  readonly resetsAt?: number;
}

function normalizeWindowLabel(key: string): string {
  const lower = key.toLowerCase();
  if (lower === "5h" || lower === "5_hour") return "5h";
  if (lower === "7d" || lower === "7_day" || lower === "weekly") return "7d";
  if (lower === "fable" || lower.includes("opus") || lower.includes("fable")) return "Fable";
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("sonnet")) return "Sonnet";
  return key.length > 10 ? key.slice(0, 10) : key;
}

export function deriveAccountDisplayWindows(account: AccountStatus): ReadonlyArray<DisplayWindow> {
  const byKey = new Map<string, DisplayWindow>();
  for (const win of account.windows) {
    if (!win.hasData) continue;
    byKey.set(win.key, {
      key: win.key,
      label: normalizeWindowLabel(win.key),
      utilization: Math.max(0, Math.min(1, win.utilization)),
      ...(win.resetsAt !== undefined ? { resetsAt: win.resetsAt } : {}),
    });
  }
  if (account.perModel) {
    for (const [modelKey, win] of Object.entries(account.perModel)) {
      if (!win.hasData) continue;
      const label = normalizeWindowLabel(modelKey);
      if (!byKey.has(modelKey) && ![...byKey.values()].some((w) => w.label === label)) {
        byKey.set(modelKey, {
          key: modelKey,
          label,
          utilization: Math.max(0, Math.min(1, win.utilization)),
          ...(win.resetsAt !== undefined ? { resetsAt: win.resetsAt } : {}),
        });
      }
    }
  }
  const ordered = [...byKey.values()];
  const rank = (label: string) => {
    if (label === "5h") return 0;
    if (label === "7d") return 1;
    if (label === "Fable") return 2;
    return 3;
  };
  ordered.sort((a, b) => rank(a.label) - rank(b.label));
  return ordered.slice(0, 3);
}

export function selectTightestWindow(account: AccountStatus): DisplayWindow | undefined {
  const windows = deriveAccountDisplayWindows(account);
  if (windows.length === 0) return undefined;
  return windows.reduce((max, cur) => (cur.utilization > max.utilization ? cur : max));
}

const AVAILABILITY_TIER: Record<AccountStatus["state"], number> = {
  live: 0,
  ready: 0,
  cooling: 1,
  pending_login: 2,
  paused: 3,
  entitlement_suspended: 4,
  reauthentication_required: 4,
};

function accountSaturation(account: AccountStatus): number {
  const windowPeak = selectTightestWindow(account)?.utilization ?? 0;
  const spend = account.spend;
  const spendRatio =
    spend?.capUsd !== undefined && spend.capUsd > 0
      ? Math.min(1, spend.spendUsd / spend.capUsd)
      : 0;
  return Math.max(windowPeak, spendRatio);
}

export function sortAccountsByAvailability(
  accounts: ReadonlyArray<AccountStatus>,
): ReadonlyArray<AccountStatus> {
  return accounts.toSorted(
    (a, b) =>
      AVAILABILITY_TIER[a.state] - AVAILABILITY_TIER[b.state] ||
      accountSaturation(a) - accountSaturation(b) ||
      a.priority - b.priority ||
      a.name.localeCompare(b.name),
  );
}

const DEFAULT_NAME_PREFIX: Record<ProviderId, string> = {
  anthropic: "claude",
  openai_codex: "codex",
  antigravity: "antigravity",
  openrouter: "openrouter",
  openai_api: "openai",
};

// Splits a name around the last number before any "@", e.g. "claude-4@x" -> ["claude-", 4, "@x"].
function splitNumberedName(name: string): [string, number, string] | undefined {
  const at = name.indexOf("@");
  const local = at === -1 ? name : name.slice(0, at);
  const match = /^(.*?)(\d+)(\D*)$/u.exec(local);
  if (!match) return undefined;
  return [match[1]!, Number(match[2]), `${match[3]!}${at === -1 ? "" : name.slice(at)}`];
}

export function suggestAccountName(
  accounts: ReadonlyArray<AccountStatus>,
  provider: ProviderId,
): string {
  let template: [string, string] = [`${DEFAULT_NAME_PREFIX[provider]}-`, ""];
  let next = 1;
  for (const account of accounts) {
    if (account.provider !== provider) continue;
    const parts = splitNumberedName(account.name);
    if (parts && parts[1] + 1 > next) {
      template = [parts[0], parts[2]];
      next = parts[1] + 1;
    }
  }
  const taken = new Set(accounts.map((account) => account.name.toLowerCase()));
  while (taken.has(`${template[0]}${next}${template[1]}`.toLowerCase())) next += 1;
  return `${template[0]}${next}${template[1]}`;
}

export interface JoinedModelRoute {
  readonly route: Route;
  readonly fallback: Route | undefined;
}

export function joinRoutesWithFallbacks(routes: ReadonlyArray<Route>): {
  readonly modelRoutes: ReadonlyArray<JoinedModelRoute>;
  readonly codexRoutes: ReadonlyArray<JoinedModelRoute>;
  readonly orphanFallbacks: ReadonlyArray<Route>;
} {
  const fallbackByModel = new Map<string, Route>();
  for (const route of routes) {
    if (route.kind === "fallback") {
      fallbackByModel.set(route.fromModel, route);
    }
  }

  const matchedFallbacks = new Set<string>();
  const modelRoutes: Array<JoinedModelRoute> = [];
  const codexRoutes: Array<JoinedModelRoute> = [];

  for (const route of routes) {
    if (route.kind === "model") {
      const fb = fallbackByModel.get(route.fromModel);
      if (fb) matchedFallbacks.add(fb.fromModel);
      modelRoutes.push({ route, fallback: fb });
    } else if (route.kind === "codex") {
      const fb = fallbackByModel.get(route.fromModel);
      if (fb) matchedFallbacks.add(fb.fromModel);
      codexRoutes.push({ route, fallback: fb });
    }
  }

  const orphanFallbacks = routes.filter(
    (route) => route.kind === "fallback" && !matchedFallbacks.has(route.fromModel),
  );

  return { modelRoutes, codexRoutes, orphanFallbacks };
}

export function accountStateLabel(state: AccountStatus["state"]): string {
  switch (state) {
    case "live":
      return "Live";
    case "ready":
      return "Ready";
    case "cooling":
      return "Cooling";
    case "paused":
      return "Paused";
    case "reauthentication_required":
      return "Reauth required";
    case "entitlement_suspended":
      return "Suspended";
    case "pending_login":
      return "Signing in";
  }
}

export function getWindowByKey(
  windows: ReadonlyArray<UsageWindow>,
  key: string,
): UsageWindow | undefined {
  return windows.find((w) => w.key === key && w.hasData);
}

export function createClientRequestId(): string {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
