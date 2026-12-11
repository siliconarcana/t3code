import type { BackupSnapshotManifest } from "@lathe/iris-contract/backup";
import type { SpendRollupResponse } from "@lathe/iris-contract/spend";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function labels(map: Readonly<Record<string, string>>): string {
  const entries = Object.entries(map);
  if (entries.length === 0) return "";
  return `{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",")}}`;
}

function metricLine(
  name: string,
  value: number,
  labelMap?: Readonly<Record<string, string>>,
): string {
  const safeVal = Number.isFinite(value) ? value : 0;
  return `${name}${labelMap ? labels(labelMap) : ""} ${safeVal}`;
}

export interface IrisMetricsInput {
  readonly stage: string;
  readonly domain: string;
  readonly snapshot: GatewaySnapshot;
  readonly providerRollup24h: SpendRollupResponse;
  readonly accountRollup24h: SpendRollupResponse;
  readonly backups: ReadonlyArray<BackupSnapshotManifest>;
  readonly totalLoggedRequests: number;
  readonly nowMs: number;
}

/**
 * Renders live Iris v2 GatewayDO + LogDO state as Prometheus text exposition
 * (text/plain; version=0.0.4) for scraping by EKS Prometheus / Alloy.
 */
export function renderIrisPrometheusMetrics(input: IrisMetricsInput): string {
  const lines: Array<string> = [];
  const base = { stage: input.stage, domain: input.domain };

  lines.push("# HELP iris_up 1 when the Iris v2 gateway Worker and DOs are healthy.");
  lines.push("# TYPE iris_up gauge");
  lines.push(metricLine("iris_up", 1, base));

  lines.push("# HELP iris_inflight_total Active in-flight proxied requests across all accounts.");
  lines.push("# TYPE iris_inflight_total gauge");
  lines.push(metricLine("iris_inflight_total", input.snapshot.inflightTotal, base));

  lines.push("# HELP iris_logged_requests_total Total requests logged in LogDO.");
  lines.push("# TYPE iris_logged_requests_total counter");
  lines.push(metricLine("iris_logged_requests_total", input.totalLoggedRequests, base));

  lines.push("# HELP iris_routes_total Active configured routes by kind.");
  lines.push("# TYPE iris_routes_total gauge");
  const routeCounts = new Map<string, number>();
  for (const r of input.snapshot.routes) {
    routeCounts.set(r.kind, (routeCounts.get(r.kind) ?? 0) + 1);
  }
  for (const [kind, count] of routeCounts) {
    lines.push(metricLine("iris_routes_total", count, { ...base, kind }));
  }

  lines.push(
    "# HELP iris_account_healthy 1 if account is enabled and healthy (ready/live/cooling), 0 otherwise.",
  );
  lines.push("# TYPE iris_account_healthy gauge");
  lines.push("# HELP iris_account_reauth_required 1 if account requires OAuth re-authentication.");
  lines.push("# TYPE iris_account_reauth_required gauge");
  lines.push("# HELP iris_account_inflight In-flight requests on this account.");
  lines.push("# TYPE iris_account_inflight gauge");
  lines.push(
    "# HELP iris_account_utilization Quota utilization fraction (0..1) per account and window.",
  );
  lines.push("# TYPE iris_account_utilization gauge");
  lines.push("# HELP iris_account_reset_credits Banked reset credits per account and kind.");
  lines.push("# TYPE iris_account_reset_credits gauge");

  for (const acct of input.snapshot.accounts) {
    const acctLabels = {
      ...base,
      account: acct.name,
      provider: acct.provider,
      type: acct.type,
    };
    const isHealthy =
      !acct.disabled &&
      acct.state !== "reauthentication_required" &&
      acct.state !== "entitlement_suspended" &&
      acct.state !== "pending_login"
        ? 1
        : 0;
    const needsReauth = acct.state === "reauthentication_required" ? 1 : 0;

    lines.push(metricLine("iris_account_healthy", isHealthy, acctLabels));
    lines.push(metricLine("iris_account_reauth_required", needsReauth, acctLabels));
    lines.push(metricLine("iris_account_inflight", acct.inflight, acctLabels));

    for (const w of acct.windows) {
      if (w.hasData) {
        lines.push(
          metricLine("iris_account_utilization", w.utilization, { ...acctLabels, window: w.key }),
        );
      }
    }
    for (const [family, w] of Object.entries(acct.perModel ?? {})) {
      if (w.hasData) {
        lines.push(
          metricLine("iris_account_utilization", w.utilization, { ...acctLabels, window: family }),
        );
      }
    }
    if (acct.resetCredits) {
      lines.push(
        metricLine("iris_account_reset_credits", acct.resetCredits.weekly, {
          ...acctLabels,
          kind: "weekly",
        }),
      );
      lines.push(
        metricLine("iris_account_reset_credits", acct.resetCredits.usableNow, {
          ...acctLabels,
          kind: "usable_now",
        }),
      );
      lines.push(
        metricLine("iris_account_reset_credits", acct.resetCredits.fable, {
          ...acctLabels,
          kind: "fable",
        }),
      );
    }
  }

  lines.push(
    "# HELP iris_fleet_runway_hours Estimated hours until quota exhaustion (NaN omitted; -1 if idle/beyond horizon).",
  );
  lines.push("# TYPE iris_fleet_runway_hours gauge");
  lines.push("# HELP iris_fleet_spend_rate_usd_per_hour EWMA spend rate in USD/hour.");
  lines.push("# TYPE iris_fleet_spend_rate_usd_per_hour gauge");
  if (input.snapshot.fleetRunway) {
    const rw = input.snapshot.fleetRunway;
    const emitEstimate = (scope: string, est: typeof rw.fleet) => {
      const val = est.exhausted ? 0 : (est.hoursRemaining ?? -1);
      lines.push(metricLine("iris_fleet_runway_hours", val, { ...base, scope }));
    };
    emitEstimate("fleet", rw.fleet);
    emitEstimate("fable", rw.fable);
    emitEstimate("api", rw.api);
    lines.push(
      metricLine("iris_fleet_spend_rate_usd_per_hour", rw.spendRateUsdPerHour, {
        ...base,
        scope: "all",
      }),
    );
    lines.push(
      metricLine("iris_fleet_spend_rate_usd_per_hour", rw.apiSpendRateUsdPerHour, {
        ...base,
        scope: "api",
      }),
    );
  }

  lines.push("# HELP iris_requests_24h Requests over the last 24 hours by provider.");
  lines.push("# TYPE iris_requests_24h gauge");
  lines.push("# HELP iris_request_errors_24h Error responses over the last 24 hours by provider.");
  lines.push("# TYPE iris_request_errors_24h gauge");
  lines.push(
    "# HELP iris_tokens_24h Tokens processed over the last 24 hours by provider and direction.",
  );
  lines.push("# TYPE iris_tokens_24h gauge");
  lines.push(
    "# HELP iris_spend_usd_24h Estimated or billed USD spend over the last 24 hours by provider.",
  );
  lines.push("# TYPE iris_spend_usd_24h gauge");

  for (const row of input.providerRollup24h.rows) {
    const pLabels = { ...base, provider: row.groupKey };
    lines.push(metricLine("iris_requests_24h", row.reqCount, pLabels));
    lines.push(metricLine("iris_request_errors_24h", row.errCount, pLabels));
    lines.push(metricLine("iris_tokens_24h", row.inputTokens, { ...pLabels, direction: "input" }));
    lines.push(
      metricLine("iris_tokens_24h", row.outputTokens, { ...pLabels, direction: "output" }),
    );
    lines.push(
      metricLine("iris_tokens_24h", row.cacheReadTokens, { ...pLabels, direction: "cache_read" }),
    );
    lines.push(
      metricLine("iris_tokens_24h", row.cacheCreationTokens, {
        ...pLabels,
        direction: "cache_creation",
      }),
    );
    lines.push(metricLine("iris_spend_usd_24h", row.costUsd, pLabels));
  }

  lines.push("# HELP iris_account_spend_usd_24h USD spend over the last 24 hours per account.");
  lines.push("# TYPE iris_account_spend_usd_24h gauge");
  for (const row of input.accountRollup24h.rows) {
    lines.push(
      metricLine("iris_account_spend_usd_24h", row.costUsd, { ...base, account: row.groupKey }),
    );
  }

  lines.push("# HELP iris_backup_count Persisted encrypted R2 backup manifests.");
  lines.push("# TYPE iris_backup_count gauge");
  lines.push(metricLine("iris_backup_count", input.backups.length, base));

  const latestBackup = input.backups[0];
  lines.push(
    "# HELP iris_backup_last_timestamp_seconds Unix timestamp of the most recent R2 backup.",
  );
  lines.push("# TYPE iris_backup_last_timestamp_seconds gauge");
  lines.push(
    metricLine(
      "iris_backup_last_timestamp_seconds",
      latestBackup ? Math.floor(latestBackup.createdAt / 1000) : 0,
      base,
    ),
  );

  lines.push("# HELP iris_backup_age_seconds Age in seconds of the most recent R2 backup.");
  lines.push("# TYPE iris_backup_age_seconds gauge");
  lines.push(
    metricLine(
      "iris_backup_age_seconds",
      latestBackup ? Math.max(0, Math.floor((input.nowMs - latestBackup.createdAt) / 1000)) : -1,
      base,
    ),
  );

  lines.push("# HELP iris_egress_fly_mode 1 if provider uses fly-relay egress, 0 if direct.");
  lines.push("# TYPE iris_egress_fly_mode gauge");
  for (const [provider, mode] of Object.entries(input.snapshot.egressPolicy.providers)) {
    lines.push(
      metricLine("iris_egress_fly_mode", mode === "fly-relay" ? 1 : 0, { ...base, provider }),
    );
  }

  return `${lines.join("\n")}\n`;
}
