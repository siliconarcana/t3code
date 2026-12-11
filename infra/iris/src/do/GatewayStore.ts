import { BackupSnapshotManifest } from "@lathe/iris-contract/backup";
import { defaultIrisSettings, IrisSettings } from "@lathe/iris-contract/settings";
import type {
  AccountHealth,
  AccountHealthState,
  AccountType,
  EgressPolicy,
  ProviderId,
  ResetCredits,
  Route,
  RouteKind,
  RoutePricing,
  UsageWindow,
} from "@lathe/iris-contract/status";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const RoutePricingJson = Schema.fromJsonString(
  Schema.Struct({
    inputPerMillionUsd: Schema.Number,
    outputPerMillionUsd: Schema.Number,
    cacheReadPerMillionUsd: Schema.optional(Schema.Number),
    cacheWritePerMillionUsd: Schema.optional(Schema.Number),
  }),
);
const encodePricing = Schema.encodeSync(RoutePricingJson);
const decodePricing = Schema.decodeUnknownOption(RoutePricingJson);

const PerModelUsageJson = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      key: Schema.String,
      utilization: Schema.Number,
      hasData: Schema.Boolean,
      resetsAt: Schema.optional(Schema.Int),
    }),
  ),
);
const encodePerModel = Schema.encodeSync(PerModelUsageJson);
const decodePerModel = Schema.decodeUnknownOption(PerModelUsageJson);

const ResetScheduleJson = Schema.fromJsonString(
  Schema.Struct({ amount: Schema.Int, at: Schema.Int }),
);
const encodeSchedule = Schema.encodeSync(ResetScheduleJson);
const decodeSchedule = Schema.decodeUnknownOption(ResetScheduleJson);

const EgressPolicyJson = Schema.fromJsonString(
  Schema.Struct({
    providers: Schema.Record(
      Schema.Literals(["anthropic", "openai_codex", "openai_api", "openrouter", "antigravity"]),
      Schema.Literals(["fly-relay", "direct"]),
    ),
    flyShimRegion: Schema.optional(Schema.String),
    flyShimLastWakeMs: Schema.optional(Schema.Int),
    updatedAt: Schema.Int,
  }),
);
const encodeEgressPolicy = Schema.encodeSync(EgressPolicyJson);
const decodeEgressPolicy = Schema.decodeUnknownOption(EgressPolicyJson);

const IrisSettingsJson = Schema.fromJsonString(IrisSettings);
const encodeIrisSettings = Schema.encodeSync(IrisSettingsJson);
const decodeIrisSettings = Schema.decodeUnknownOption(IrisSettingsJson);

const BackupManifestListJson = Schema.fromJsonString(Schema.Array(BackupSnapshotManifest));
const encodeBackupManifestList = Schema.encodeSync(BackupManifestListJson);
const decodeBackupManifestList = Schema.decodeUnknownOption(BackupManifestListJson);

export interface StoredAccount {
  readonly id: string;
  readonly name: string;
  readonly alias?: string;
  readonly provider: ProviderId;
  readonly type: AccountType;
  readonly priority: number;
  readonly disabled: boolean;
  readonly pendingLogin: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredCredential {
  readonly accountId: string;
  readonly cipherBlob: Uint8Array;
  readonly iv: Uint8Array;
  readonly keyVersion: number;
  readonly fingerprint: string;
  readonly accountExtId?: string;
  readonly expiresAt?: number;
  readonly updatedAt: number;
}

export interface StoredQuotaState {
  readonly accountId: string;
  readonly util5h?: number;
  readonly has5h: boolean;
  readonly reset5h?: number;
  readonly util7d?: number;
  readonly has7d: boolean;
  readonly reset7d?: number;
  readonly perModel?: Readonly<Record<string, UsageWindow>>;
  readonly credits?: number;
  readonly observedAt: number;
}

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      alias TEXT,
      provider TEXT NOT NULL,
      type TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      pending_login INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS credentials (
      account_id TEXT PRIMARY KEY,
      cipher_blob BLOB NOT NULL,
      iv BLOB NOT NULL,
      key_version INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      account_ext_id TEXT,
      expires_at INTEGER,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS quota_state (
      account_id TEXT PRIMARY KEY,
      util_5h REAL,
      has_5h INTEGER NOT NULL DEFAULT 0,
      reset_5h INTEGER,
      util_7d REAL,
      has_7d INTEGER NOT NULL DEFAULT 0,
      reset_7d INTEGER,
      per_model_json TEXT,
      credits INTEGER,
      observed_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS account_health (
      account_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      fingerprint TEXT,
      message TEXT,
      detected_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS reset_credits (
      account_id TEXT PRIMARY KEY,
      weekly INTEGER NOT NULL DEFAULT 0,
      usable_now INTEGER NOT NULL DEFAULT 0,
      fable INTEGER NOT NULL DEFAULT 0,
      next_weekly_json TEXT,
      next_fable_json TEXT,
      checked_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS routes (
      kind TEXT NOT NULL,
      from_model TEXT NOT NULL,
      to_model TEXT NOT NULL,
      provider TEXT NOT NULL,
      pricing_json TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (kind, from_model)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS identity_names (
      identity TEXT PRIMARY KEY,
      display_name TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS retired_accounts (
      id TEXT PRIMARY KEY,
      retired_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS spend_ledger_window (
      provider TEXT NOT NULL,
      account_id TEXT NOT NULL,
      window_key TEXT NOT NULL,
      spend_usd REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider, account_id, window_key)
    )
  `;
});

export const upsertAccount = Effect.fn("GatewayStore.upsertAccount")(function* (
  account: StoredAccount,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO accounts (
      id, name, alias, provider, type, priority, disabled, pending_login, created_at, updated_at
    ) VALUES (
      ${account.id}, ${account.name}, ${account.alias ?? null}, ${account.provider},
      ${account.type}, ${account.priority}, ${account.disabled ? 1 : 0},
      ${account.pendingLogin ? 1 : 0}, ${account.createdAt}, ${account.updatedAt}
    )
    ON CONFLICT (id) DO UPDATE SET
      name = excluded.name,
      alias = excluded.alias,
      provider = excluded.provider,
      type = excluded.type,
      priority = excluded.priority,
      disabled = excluded.disabled,
      pending_login = excluded.pending_login,
      updated_at = excluded.updated_at
  `;
});

export const listAccounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly id: string;
    readonly name: string;
    readonly alias: string | null;
    readonly provider: ProviderId;
    readonly type: AccountType;
    readonly priority: number;
    readonly disabled: number;
    readonly pending_login: number;
    readonly created_at: number;
    readonly updated_at: number;
  }>`
    SELECT id, name, alias, provider, type, priority, disabled, pending_login, created_at, updated_at
    FROM accounts
    ORDER BY priority ASC, name ASC
  `;
  return rows.map((row): StoredAccount => ({
    id: row.id,
    name: row.name,
    ...(row.alias !== null ? { alias: row.alias } : {}),
    provider: row.provider,
    type: row.type,
    priority: row.priority,
    disabled: row.disabled !== 0,
    pendingLogin: row.pending_login !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
});

export const setAccountDisabled = Effect.fn("GatewayStore.setAccountDisabled")(function* (
  name: string,
  disabled: boolean,
  updatedAt: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string }>`
    UPDATE accounts
    SET disabled = ${disabled ? 1 : 0}, updated_at = ${updatedAt}
    WHERE name = ${name}
    RETURNING id
  `;
  return rows[0]?.id ?? null;
});

export const retireAccount = Effect.fn("GatewayStore.retireAccount")(function* (
  id: string,
  retiredAt: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT OR REPLACE INTO retired_accounts (id, retired_at) VALUES (${id}, ${retiredAt})`;
      yield* sql`DELETE FROM credentials WHERE account_id = ${id}`;
      yield* sql`DELETE FROM quota_state WHERE account_id = ${id}`;
      yield* sql`DELETE FROM account_health WHERE account_id = ${id}`;
      yield* sql`DELETE FROM reset_credits WHERE account_id = ${id}`;
      yield* sql`DELETE FROM accounts WHERE id = ${id}`;
    }),
  );
});

export const isAccountRetired = Effect.fn("GatewayStore.isAccountRetired")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string }>`
    SELECT id FROM retired_accounts WHERE id = ${id} LIMIT 1
  `;
  return rows.length > 0;
});

export const putCredential = Effect.fn("GatewayStore.putCredential")(function* (
  cred: StoredCredential,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO credentials (
      account_id, cipher_blob, iv, key_version, fingerprint, account_ext_id, expires_at, updated_at
    ) VALUES (
      ${cred.accountId}, ${cred.cipherBlob}, ${cred.iv}, ${cred.keyVersion},
      ${cred.fingerprint}, ${cred.accountExtId ?? null}, ${cred.expiresAt ?? null}, ${cred.updatedAt}
    )
    ON CONFLICT (account_id) DO UPDATE SET
      cipher_blob = excluded.cipher_blob,
      iv = excluded.iv,
      key_version = excluded.key_version,
      fingerprint = excluded.fingerprint,
      account_ext_id = excluded.account_ext_id,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at
  `;
});

export const getCredential = Effect.fn("GatewayStore.getCredential")(function* (accountId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly account_id: string;
    readonly cipher_blob: Uint8Array;
    readonly iv: Uint8Array;
    readonly key_version: number;
    readonly fingerprint: string;
    readonly account_ext_id: string | null;
    readonly expires_at: number | null;
    readonly updated_at: number;
  }>`
    SELECT account_id, cipher_blob, iv, key_version, fingerprint, account_ext_id, expires_at, updated_at
    FROM credentials
    WHERE account_id = ${accountId}
  `;
  const row = rows[0];
  if (!row) return null;
  const cred: StoredCredential = {
    accountId: row.account_id,
    cipherBlob: row.cipher_blob,
    iv: row.iv,
    keyVersion: row.key_version,
    fingerprint: row.fingerprint,
    ...(row.account_ext_id !== null ? { accountExtId: row.account_ext_id } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    updatedAt: row.updated_at,
  };
  return cred;
});

export const upsertQuotaState = Effect.fn("GatewayStore.upsertQuotaState")(function* (
  state: StoredQuotaState,
) {
  const sql = yield* SqlClient.SqlClient;
  const perModelJson = state.perModel ? encodePerModel(state.perModel) : null;
  yield* sql`
    INSERT INTO quota_state (
      account_id, util_5h, has_5h, reset_5h, util_7d, has_7d, reset_7d,
      per_model_json, credits, observed_at
    ) VALUES (
      ${state.accountId}, ${state.util5h ?? null}, ${state.has5h ? 1 : 0}, ${state.reset5h ?? null},
      ${state.util7d ?? null}, ${state.has7d ? 1 : 0}, ${state.reset7d ?? null},
      ${perModelJson}, ${state.credits ?? null}, ${state.observedAt}
    )
    ON CONFLICT (account_id) DO UPDATE SET
      util_5h = excluded.util_5h,
      has_5h = excluded.has_5h,
      reset_5h = excluded.reset_5h,
      util_7d = excluded.util_7d,
      has_7d = excluded.has_7d,
      reset_7d = excluded.reset_7d,
      per_model_json = excluded.per_model_json,
      credits = excluded.credits,
      observed_at = excluded.observed_at
  `;
});

export const listQuotaStates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly account_id: string;
    readonly util_5h: number | null;
    readonly has_5h: number;
    readonly reset_5h: number | null;
    readonly util_7d: number | null;
    readonly has_7d: number;
    readonly reset_7d: number | null;
    readonly per_model_json: string | null;
    readonly credits: number | null;
    readonly observed_at: number;
  }>`
    SELECT account_id, util_5h, has_5h, reset_5h, util_7d, has_7d, reset_7d,
           per_model_json, credits, observed_at
    FROM quota_state
  `;
  const map = new Map<string, StoredQuotaState>();
  for (const row of rows) {
    const perModel =
      row.per_model_json !== null
        ? Option.getOrUndefined(decodePerModel(row.per_model_json))
        : undefined;
    map.set(row.account_id, {
      accountId: row.account_id,
      ...(row.util_5h !== null ? { util5h: row.util_5h } : {}),
      has5h: row.has_5h !== 0,
      ...(row.reset_5h !== null ? { reset5h: row.reset_5h } : {}),
      ...(row.util_7d !== null ? { util7d: row.util_7d } : {}),
      has7d: row.has_7d !== 0,
      ...(row.reset_7d !== null ? { reset7d: row.reset_7d } : {}),
      ...(perModel !== undefined ? { perModel } : {}),
      ...(row.credits !== null ? { credits: row.credits } : {}),
      observedAt: row.observed_at,
    });
  }
  return map;
});

export const upsertAccountHealth = Effect.fn("GatewayStore.upsertAccountHealth")(function* (
  accountId: string,
  health: AccountHealth,
  detectedAt: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO account_health (account_id, state, fingerprint, message, detected_at)
    VALUES (
      ${accountId}, ${health.state}, ${health.fingerprint ?? null},
      ${health.message ?? null}, ${health.detectedAt ?? detectedAt}
    )
    ON CONFLICT (account_id) DO UPDATE SET
      state = excluded.state,
      fingerprint = excluded.fingerprint,
      message = excluded.message,
      detected_at = excluded.detected_at
  `;
});

export const listAccountHealth = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly account_id: string;
    readonly state: AccountHealthState;
    readonly fingerprint: string | null;
    readonly message: string | null;
    readonly detected_at: number;
  }>`SELECT account_id, state, fingerprint, message, detected_at FROM account_health`;
  const map = new Map<string, AccountHealth>();
  for (const row of rows) {
    map.set(row.account_id, {
      state: row.state,
      ...(row.fingerprint !== null ? { fingerprint: row.fingerprint } : {}),
      ...(row.message !== null ? { message: row.message } : {}),
      detectedAt: row.detected_at,
    });
  }
  return map;
});

export const upsertResetCredits = Effect.fn("GatewayStore.upsertResetCredits")(function* (
  accountId: string,
  credits: ResetCredits,
  checkedAt: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO reset_credits (
      account_id, weekly, usable_now, fable, next_weekly_json, next_fable_json, checked_at
    ) VALUES (
      ${accountId}, ${credits.weekly}, ${credits.usableNow}, ${credits.fable},
      ${credits.nextWeekly ? encodeSchedule(credits.nextWeekly) : null},
      ${credits.nextFable ? encodeSchedule(credits.nextFable) : null},
      ${credits.checkedAt ?? checkedAt}
    )
    ON CONFLICT (account_id) DO UPDATE SET
      weekly = excluded.weekly,
      usable_now = excluded.usable_now,
      fable = excluded.fable,
      next_weekly_json = excluded.next_weekly_json,
      next_fable_json = excluded.next_fable_json,
      checked_at = excluded.checked_at
  `;
});

export const listResetCredits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly account_id: string;
    readonly weekly: number;
    readonly usable_now: number;
    readonly fable: number;
    readonly next_weekly_json: string | null;
    readonly next_fable_json: string | null;
    readonly checked_at: number;
  }>`
    SELECT account_id, weekly, usable_now, fable, next_weekly_json, next_fable_json, checked_at
    FROM reset_credits
  `;
  const map = new Map<string, ResetCredits>();
  for (const row of rows) {
    const nextWeekly =
      row.next_weekly_json !== null
        ? Option.getOrUndefined(decodeSchedule(row.next_weekly_json))
        : undefined;
    const nextFable =
      row.next_fable_json !== null
        ? Option.getOrUndefined(decodeSchedule(row.next_fable_json))
        : undefined;
    map.set(row.account_id, {
      weekly: row.weekly,
      usableNow: row.usable_now,
      fable: row.fable,
      ...(nextWeekly !== undefined ? { nextWeekly } : {}),
      ...(nextFable !== undefined ? { nextFable } : {}),
      checkedAt: row.checked_at,
    });
  }
  return map;
});

export const upsertRoute = Effect.fn("GatewayStore.upsertRoute")(function* (route: Route) {
  const sql = yield* SqlClient.SqlClient;
  const pricingJson = route.pricing ? encodePricing(route.pricing) : null;
  yield* sql`
    INSERT INTO routes (kind, from_model, to_model, provider, pricing_json, updated_at)
    VALUES (${route.kind}, ${route.fromModel}, ${route.toModel}, ${route.provider}, ${pricingJson}, ${route.updatedAt})
    ON CONFLICT (kind, from_model) DO UPDATE SET
      to_model = excluded.to_model,
      provider = excluded.provider,
      pricing_json = excluded.pricing_json,
      updated_at = excluded.updated_at
  `;
});

export const deleteRoute = Effect.fn("GatewayStore.deleteRoute")(function* (
  kind: RouteKind,
  fromModel: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const deleted = yield* sql<{ readonly from_model: string }>`
    DELETE FROM routes WHERE kind = ${kind} AND from_model = ${fromModel} RETURNING from_model
  `;
  return deleted.length > 0;
});

export const listRoutes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly kind: RouteKind;
    readonly from_model: string;
    readonly to_model: string;
    readonly provider: ProviderId;
    readonly pricing_json: string | null;
    readonly updated_at: number;
  }>`SELECT kind, from_model, to_model, provider, pricing_json, updated_at FROM routes ORDER BY kind, from_model`;
  return rows.map((row): Route => {
    const pricing: RoutePricing | undefined =
      row.pricing_json !== null
        ? Option.getOrUndefined(decodePricing(row.pricing_json))
        : undefined;
    return {
      kind: row.kind,
      fromModel: row.from_model,
      toModel: row.to_model,
      provider: row.provider,
      ...(pricing !== undefined ? { pricing } : {}),
      updatedAt: row.updated_at,
    };
  });
});

export const defaultEgressPolicy = (nowMs: number): EgressPolicy => ({
  providers: {
    anthropic: "fly-relay",
    openai_codex: "fly-relay",
    openai_api: "direct",
    openrouter: "direct",
    antigravity: "fly-relay",
  },
  updatedAt: nowMs,
});

export const getEgressPolicy = Effect.fn("GatewayStore.getEgressPolicy")(function* (nowMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly value_json: string }>`
    SELECT value_json FROM settings WHERE key = 'egress_policy'
  `;
  const raw = rows[0]?.value_json;
  if (!raw) return defaultEgressPolicy(nowMs);
  return Option.getOrElse(decodeEgressPolicy(raw), () => defaultEgressPolicy(nowMs));
});

export const putEgressPolicy = Effect.fn("GatewayStore.putEgressPolicy")(function* (
  policy: EgressPolicy,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO settings (key, value_json, updated_at)
    VALUES ('egress_policy', ${encodeEgressPolicy(policy)}, ${policy.updatedAt})
    ON CONFLICT (key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `;
});

export const getIrisSettings = Effect.fn("GatewayStore.getIrisSettings")(function* (nowMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly value_json: string }>`
    SELECT value_json FROM settings WHERE key = 'iris_settings'
  `;
  const raw = rows[0]?.value_json;
  if (!raw) return defaultIrisSettings(nowMs);
  return Option.getOrElse(decodeIrisSettings(raw), () => defaultIrisSettings(nowMs));
});

export const putIrisSettings = Effect.fn("GatewayStore.putIrisSettings")(function* (
  settings: IrisSettings,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO settings (key, value_json, updated_at)
    VALUES ('iris_settings', ${encodeIrisSettings(settings)}, ${settings.updatedAt})
    ON CONFLICT (key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `;
});

export const listBackupManifests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly value_json: string }>`
    SELECT value_json FROM settings WHERE key = 'backup_manifests'
  `;
  const raw = rows[0]?.value_json;
  if (!raw) return [] as ReadonlyArray<BackupSnapshotManifest>;
  return Option.getOrElse(
    decodeBackupManifestList(raw),
    () => [] as ReadonlyArray<BackupSnapshotManifest>,
  );
});

export const recordBackupManifest = Effect.fn("GatewayStore.recordBackupManifest")(function* (
  manifest: BackupSnapshotManifest,
  maxRetention: number = 30,
) {
  const sql = yield* SqlClient.SqlClient;
  const existing = yield* listBackupManifests;
  const limit = Math.max(1, Math.min(100, Math.trunc(maxRetention)));
  const updated = [manifest, ...existing.filter((m) => m.key !== manifest.key)].slice(0, limit);
  yield* sql`
    INSERT INTO settings (key, value_json, updated_at)
    VALUES ('backup_manifests', ${encodeBackupManifestList(updated)}, ${manifest.createdAt})
    ON CONFLICT (key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `;
  return updated;
});

export const addWindowSpend = Effect.fn("GatewayStore.addWindowSpend")(function* (params: {
  readonly provider: ProviderId;
  readonly accountId: string;
  readonly windowKey: string;
  readonly deltaUsd: number;
  readonly updatedAt: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly spend_usd: number }>`
    INSERT INTO spend_ledger_window (provider, account_id, window_key, spend_usd, updated_at)
    VALUES (${params.provider}, ${params.accountId}, ${params.windowKey}, ${params.deltaUsd}, ${params.updatedAt})
    ON CONFLICT (provider, account_id, window_key) DO UPDATE SET
      spend_usd = spend_usd + excluded.spend_usd,
      updated_at = excluded.updated_at
    RETURNING spend_usd
  `;
  return rows[0]?.spend_usd ?? params.deltaUsd;
});

export const getProviderWindowSpend = Effect.fn("GatewayStore.getProviderWindowSpend")(function* (
  provider: ProviderId,
  windowKey: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly total: number }>`
    SELECT coalesce(sum(spend_usd), 0) AS total
    FROM spend_ledger_window
    WHERE provider = ${provider} AND window_key = ${windowKey}
  `;
  return rows[0]?.total ?? 0;
});
