import type { BackupSnapshotManifest, BackupSnapshotReason } from "@lathe/iris-contract/backup";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as GatewayStore from "../do/GatewayStore.ts";

export const BACKUP_FORMAT = "iris-gateway-backup" as const;
export const BACKUP_SCHEMA_VERSION = 1 as const;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const BackupSnapshotErrorReason = Schema.Literals([
  "invalid_utf8",
  "invalid_envelope",
  "unsupported_version",
  "checksum_mismatch",
  "invalid_payload",
  "invalid_binary",
]);
export type BackupSnapshotErrorReason = typeof BackupSnapshotErrorReason.Type;

export class BackupSnapshotError extends Schema.TaggedError<BackupSnapshotError>()(
  "BackupSnapshotError",
  {
    reason: BackupSnapshotErrorReason,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

const AccountBackupRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  alias: Schema.NullOr(Schema.String),
  provider: Schema.String,
  type: Schema.String,
  priority: Schema.Int,
  disabled: Schema.Int,
  pending_login: Schema.Int,
  created_at: Schema.Int,
  updated_at: Schema.Int,
});

const CredentialBackupRow = Schema.Struct({
  account_id: Schema.String,
  cipher_blob_b64: Schema.String,
  iv_b64: Schema.String,
  key_version: Schema.Int,
  fingerprint: Schema.String,
  account_ext_id: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.Int),
  updated_at: Schema.Int,
});

const QuotaStateBackupRow = Schema.Struct({
  account_id: Schema.String,
  util_5h: Schema.NullOr(Schema.Number),
  has_5h: Schema.Int,
  reset_5h: Schema.NullOr(Schema.Int),
  util_7d: Schema.NullOr(Schema.Number),
  has_7d: Schema.Int,
  reset_7d: Schema.NullOr(Schema.Int),
  per_model_json: Schema.NullOr(Schema.String),
  credits: Schema.NullOr(Schema.Int),
  observed_at: Schema.Int,
});

const AccountHealthBackupRow = Schema.Struct({
  account_id: Schema.String,
  state: Schema.String,
  fingerprint: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  detected_at: Schema.Int,
});

const ResetCreditsBackupRow = Schema.Struct({
  account_id: Schema.String,
  weekly: Schema.Int,
  usable_now: Schema.Int,
  fable: Schema.Int,
  next_weekly_json: Schema.NullOr(Schema.String),
  next_fable_json: Schema.NullOr(Schema.String),
  checked_at: Schema.Int,
});

const RouteBackupRow = Schema.Struct({
  kind: Schema.String,
  from_model: Schema.String,
  to_model: Schema.String,
  provider: Schema.String,
  pricing_json: Schema.NullOr(Schema.String),
  updated_at: Schema.Int,
});

const SettingBackupRow = Schema.Struct({
  key: Schema.String,
  value_json: Schema.String,
  updated_at: Schema.Int,
});

const IdentityNameBackupRow = Schema.Struct({
  identity: Schema.String,
  display_name: Schema.String,
});

const RetiredAccountBackupRow = Schema.Struct({
  id: Schema.String,
  retired_at: Schema.Int,
});

const SpendLedgerWindowBackupRow = Schema.Struct({
  provider: Schema.String,
  account_id: Schema.String,
  window_key: Schema.String,
  spend_usd: Schema.Number,
  updated_at: Schema.Int,
});

export const BackupTables = Schema.Struct({
  accounts: Schema.Array(AccountBackupRow),
  credentials: Schema.Array(CredentialBackupRow),
  quota_state: Schema.Array(QuotaStateBackupRow),
  account_health: Schema.Array(AccountHealthBackupRow),
  reset_credits: Schema.Array(ResetCreditsBackupRow),
  routes: Schema.Array(RouteBackupRow),
  settings: Schema.Array(SettingBackupRow),
  identity_names: Schema.Array(IdentityNameBackupRow),
  retired_accounts: Schema.Array(RetiredAccountBackupRow),
  spend_ledger_window: Schema.Array(SpendLedgerWindowBackupRow),
});
export type BackupTables = typeof BackupTables.Type;

export const BackupSnapshotPayload = Schema.Struct({
  schemaVersion: Schema.Int,
  keyVersion: Schema.Int,
  createdAt: Schema.Int,
  tables: BackupTables,
});
export type BackupSnapshotPayload = typeof BackupSnapshotPayload.Type;

export const BackupSnapshotEnvelope = Schema.Struct({
  format: Schema.Literal(BACKUP_FORMAT),
  schemaVersion: Schema.Int,
  checksumAlgorithm: Schema.Literal("sha256"),
  checksumHex: Schema.String,
  payloadJson: Schema.String,
});
export type BackupSnapshotEnvelope = typeof BackupSnapshotEnvelope.Type;

const PayloadJsonCodec = Schema.fromJsonString(BackupSnapshotPayload);
const EnvelopeJsonCodec = Schema.fromJsonString(BackupSnapshotEnvelope);

const encodePayloadJson = Schema.encodeSync(PayloadJsonCodec);
const decodePayloadJson = Schema.decodeUnknownOption(PayloadJsonCodec);
const encodeEnvelopeJson = Schema.encodeSync(EnvelopeJsonCodec);
const decodeEnvelopeJson = Schema.decodeUnknownOption(EnvelopeJsonCodec);

export interface ExportGatewaySnapshotOptions {
  readonly key?: string | undefined;
  readonly keyVersion?: number | undefined;
  readonly reason?: BackupSnapshotReason | undefined;
}

export interface ExportedGatewaySnapshot {
  readonly envelope: BackupSnapshotEnvelope;
  readonly payload: BackupSnapshotPayload;
  readonly json: string;
  readonly bytes: Uint8Array;
  readonly manifest: BackupSnapshotManifest;
}

export interface VerifiedBackupSnapshot {
  readonly envelope: BackupSnapshotEnvelope;
  readonly payload: BackupSnapshotPayload;
  readonly decodedCredentials: ReadonlyArray<{
    readonly row: typeof CredentialBackupRow.Type;
    readonly cipherBlob: Uint8Array;
    readonly iv: Uint8Array;
  }>;
}

export interface RestoredGatewaySnapshot {
  readonly schemaVersion: number;
  readonly keyVersion: number;
  readonly createdAt: number;
  readonly accountCount: number;
  readonly credentialCount: number;
  readonly routeCount: number;
  readonly checksumHex: string;
}

function toUint8Array(value: Uint8Array | ArrayBuffer | ReadonlyArray<number>): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return new Uint8Array(value);
}

export const serializeBackupPayload = Effect.fn("iris.backup.serializePayload")(function* (
  payload: BackupSnapshotPayload,
  key?: string,
  reason?: BackupSnapshotReason,
) {
  const digest = yield* Digest.Digest;
  const payloadJson = encodePayloadJson(payload);
  const checksumHex = yield* digest.digestHex(Digest.sha256, textEncoder.encode(payloadJson));
  const envelope: BackupSnapshotEnvelope = {
    format: BACKUP_FORMAT,
    schemaVersion: payload.schemaVersion,
    checksumAlgorithm: "sha256",
    checksumHex,
    payloadJson,
  };
  const json = encodeEnvelopeJson(envelope);
  const bytes = textEncoder.encode(json);
  const resolvedKey =
    key && key !== ""
      ? key
      : `backups/gateway-${payload.createdAt}-${checksumHex.slice(0, 12)}.json`;

  const manifest: BackupSnapshotManifest = {
    key: resolvedKey,
    schemaVersion: payload.schemaVersion,
    keyVersion: payload.keyVersion,
    createdAt: payload.createdAt,
    sizeBytes: bytes.byteLength,
    accountCount: payload.tables.accounts.length,
    routeCount: payload.tables.routes.length,
    ...(reason !== undefined ? { reason } : {}),
  };

  return {
    envelope,
    payload,
    json,
    bytes,
    manifest,
  } satisfies ExportedGatewaySnapshot;
});

/**
 * Exports all GatewayStore SQLite tables into a checksummed backup envelope.
 * Credentials are already AES-256-GCM encrypted at rest in SQLite, so the
 * serialized snapshot never contains plaintext OAuth tokens or API keys.
 */
export const exportGatewaySnapshot = Effect.fn("iris.backup.exportGatewaySnapshot")(function* (
  options?: ExportGatewaySnapshotOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const createdAt = yield* Clock.currentTimeMillis;

  const accounts = yield* sql<typeof AccountBackupRow.Type>`
    SELECT id, name, alias, provider, type, priority, disabled, pending_login, created_at, updated_at
    FROM accounts
    ORDER BY id ASC
  `;

  const rawCredentials = yield* sql<{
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
    ORDER BY account_id ASC
  `;

  const credentials: Array<typeof CredentialBackupRow.Type> = rawCredentials.map((row) => ({
    account_id: row.account_id,
    cipher_blob_b64: Base64.encode(toUint8Array(row.cipher_blob)),
    iv_b64: Base64.encode(toUint8Array(row.iv)),
    key_version: row.key_version,
    fingerprint: row.fingerprint,
    account_ext_id: row.account_ext_id,
    expires_at: row.expires_at,
    updated_at: row.updated_at,
  }));

  const quotaState = yield* sql<typeof QuotaStateBackupRow.Type>`
    SELECT account_id, util_5h, has_5h, reset_5h, util_7d, has_7d, reset_7d,
           per_model_json, credits, observed_at
    FROM quota_state
    ORDER BY account_id ASC
  `;

  const accountHealth = yield* sql<typeof AccountHealthBackupRow.Type>`
    SELECT account_id, state, fingerprint, message, detected_at
    FROM account_health
    ORDER BY account_id ASC
  `;

  const resetCredits = yield* sql<typeof ResetCreditsBackupRow.Type>`
    SELECT account_id, weekly, usable_now, fable, next_weekly_json, next_fable_json, checked_at
    FROM reset_credits
    ORDER BY account_id ASC
  `;

  const routes = yield* sql<typeof RouteBackupRow.Type>`
    SELECT kind, from_model, to_model, provider, pricing_json, updated_at
    FROM routes
    ORDER BY kind ASC, from_model ASC
  `;

  const settings = yield* sql<typeof SettingBackupRow.Type>`
    SELECT key, value_json, updated_at
    FROM settings
    ORDER BY key ASC
  `;

  const identityNames = yield* sql<typeof IdentityNameBackupRow.Type>`
    SELECT identity, display_name
    FROM identity_names
    ORDER BY identity ASC
  `;

  const retiredAccounts = yield* sql<typeof RetiredAccountBackupRow.Type>`
    SELECT id, retired_at
    FROM retired_accounts
    ORDER BY id ASC
  `;

  const spendLedgerWindow = yield* sql<typeof SpendLedgerWindowBackupRow.Type>`
    SELECT provider, account_id, window_key, spend_usd, updated_at
    FROM spend_ledger_window
    ORDER BY provider ASC, account_id ASC, window_key ASC
  `;

  let derivedKeyVersion = 1;
  for (const cred of credentials) {
    if (cred.key_version > derivedKeyVersion) {
      derivedKeyVersion = cred.key_version;
    }
  }

  const payload: BackupSnapshotPayload = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    keyVersion: options?.keyVersion ?? derivedKeyVersion,
    createdAt,
    tables: {
      accounts,
      credentials,
      quota_state: quotaState,
      account_health: accountHealth,
      reset_credits: resetCredits,
      routes,
      settings,
      identity_names: identityNames,
      retired_accounts: retiredAccounts,
      spend_ledger_window: spendLedgerWindow,
    },
  };

  return yield* serializeBackupPayload(payload, options?.key, options?.reason);
});

export const verifyAndDecodeBackupSnapshot = Effect.fn("iris.backup.verifyAndDecode")(function* (
  input: string | Uint8Array,
) {
  const rawJson =
    typeof input === "string"
      ? input
      : yield* Effect.try({
          try: () => textDecoder.decode(input),
          catch: () =>
            new BackupSnapshotError({
              reason: "invalid_utf8",
              detail: "Backup snapshot bytes are not valid UTF-8",
            }),
        });

  const envelopeOpt = decodeEnvelopeJson(rawJson);
  if (Option.isNone(envelopeOpt)) {
    return yield* new BackupSnapshotError({
      reason: "invalid_envelope",
      detail: "Backup snapshot envelope does not match expected schema",
    });
  }
  const envelope = envelopeOpt.value;
  if (envelope.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    return yield* new BackupSnapshotError({
      reason: "unsupported_version",
      detail: `Unsupported backup schemaVersion ${envelope.schemaVersion}`,
    });
  }

  const digest = yield* Digest.Digest;
  const actualChecksum = yield* digest.digestHex(
    Digest.sha256,
    textEncoder.encode(envelope.payloadJson),
  );
  if (actualChecksum !== envelope.checksumHex.toLowerCase()) {
    return yield* new BackupSnapshotError({
      reason: "checksum_mismatch",
      detail: `Expected SHA-256 ${envelope.checksumHex}, got ${actualChecksum}`,
    });
  }

  const payloadOpt = decodePayloadJson(envelope.payloadJson);
  if (Option.isNone(payloadOpt)) {
    return yield* new BackupSnapshotError({
      reason: "invalid_payload",
      detail: "Backup snapshot payload does not match expected table schema",
    });
  }
  const payload = payloadOpt.value;
  if (payload.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    return yield* new BackupSnapshotError({
      reason: "unsupported_version",
      detail: `Unsupported payload schemaVersion ${payload.schemaVersion}`,
    });
  }

  const decodedCredentials: Array<{
    readonly row: typeof CredentialBackupRow.Type;
    readonly cipherBlob: Uint8Array;
    readonly iv: Uint8Array;
  }> = [];

  for (const row of payload.tables.credentials) {
    const cipherRes = Base64.decode(row.cipher_blob_b64);
    const ivRes = Base64.decode(row.iv_b64);
    if (Result.isFailure(cipherRes) || Result.isFailure(ivRes)) {
      return yield* new BackupSnapshotError({
        reason: "invalid_binary",
        detail: `Invalid base64 credential blob for account ${row.account_id}`,
      });
    }
    decodedCredentials.push({
      row,
      cipherBlob: cipherRes.success,
      iv: ivRes.success,
    });
  }

  return {
    envelope,
    payload,
    decodedCredentials,
  } satisfies VerifiedBackupSnapshot;
});

export interface RestoreGatewaySnapshotOptions {
  readonly clearExisting?: boolean | undefined;
}

export const restoreGatewaySnapshot = Effect.fn("iris.backup.restoreGatewaySnapshot")(function* (
  input: string | Uint8Array,
  options?: RestoreGatewaySnapshotOptions,
) {
  const verified = yield* verifyAndDecodeBackupSnapshot(input);
  const sql = yield* SqlClient.SqlClient;
  yield* GatewayStore.migrate;

  const { tables } = verified.payload;
  const clearExisting = options?.clearExisting ?? true;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (clearExisting) {
        yield* sql`DELETE FROM accounts`;
        yield* sql`DELETE FROM credentials`;
        yield* sql`DELETE FROM quota_state`;
        yield* sql`DELETE FROM account_health`;
        yield* sql`DELETE FROM reset_credits`;
        yield* sql`DELETE FROM routes`;
        yield* sql`DELETE FROM settings`;
        yield* sql`DELETE FROM identity_names`;
        yield* sql`DELETE FROM retired_accounts`;
        yield* sql`DELETE FROM spend_ledger_window`;
      }

      for (const row of tables.accounts) {
        yield* sql`
          INSERT OR REPLACE INTO accounts (
            id, name, alias, provider, type, priority, disabled, pending_login, created_at, updated_at
          ) VALUES (
            ${row.id}, ${row.name}, ${row.alias}, ${row.provider}, ${row.type},
            ${row.priority}, ${row.disabled}, ${row.pending_login}, ${row.created_at}, ${row.updated_at}
          )
        `;
      }

      for (const { row, cipherBlob, iv } of verified.decodedCredentials) {
        yield* sql`
          INSERT OR REPLACE INTO credentials (
            account_id, cipher_blob, iv, key_version, fingerprint, account_ext_id, expires_at, updated_at
          ) VALUES (
            ${row.account_id}, ${cipherBlob}, ${iv}, ${row.key_version},
            ${row.fingerprint}, ${row.account_ext_id}, ${row.expires_at}, ${row.updated_at}
          )
        `;
      }

      for (const row of tables.quota_state) {
        yield* sql`
          INSERT OR REPLACE INTO quota_state (
            account_id, util_5h, has_5h, reset_5h, util_7d, has_7d, reset_7d,
            per_model_json, credits, observed_at
          ) VALUES (
            ${row.account_id}, ${row.util_5h}, ${row.has_5h}, ${row.reset_5h},
            ${row.util_7d}, ${row.has_7d}, ${row.reset_7d},
            ${row.per_model_json}, ${row.credits}, ${row.observed_at}
          )
        `;
      }

      for (const row of tables.account_health) {
        yield* sql`
          INSERT OR REPLACE INTO account_health (
            account_id, state, fingerprint, message, detected_at
          ) VALUES (
            ${row.account_id}, ${row.state}, ${row.fingerprint}, ${row.message}, ${row.detected_at}
          )
        `;
      }

      for (const row of tables.reset_credits) {
        yield* sql`
          INSERT OR REPLACE INTO reset_credits (
            account_id, weekly, usable_now, fable, next_weekly_json, next_fable_json, checked_at
          ) VALUES (
            ${row.account_id}, ${row.weekly}, ${row.usable_now}, ${row.fable},
            ${row.next_weekly_json}, ${row.next_fable_json}, ${row.checked_at}
          )
        `;
      }

      for (const row of tables.routes) {
        yield* sql`
          INSERT OR REPLACE INTO routes (
            kind, from_model, to_model, provider, pricing_json, updated_at
          ) VALUES (
            ${row.kind}, ${row.from_model}, ${row.to_model}, ${row.provider},
            ${row.pricing_json}, ${row.updated_at}
          )
        `;
      }

      for (const row of tables.settings) {
        yield* sql`
          INSERT OR REPLACE INTO settings (key, value_json, updated_at)
          VALUES (${row.key}, ${row.value_json}, ${row.updated_at})
        `;
      }

      for (const row of tables.identity_names) {
        yield* sql`
          INSERT OR REPLACE INTO identity_names (identity, display_name)
          VALUES (${row.identity}, ${row.display_name})
        `;
      }

      for (const row of tables.retired_accounts) {
        yield* sql`
          INSERT OR REPLACE INTO retired_accounts (id, retired_at)
          VALUES (${row.id}, ${row.retired_at})
        `;
      }

      for (const row of tables.spend_ledger_window) {
        yield* sql`
          INSERT OR REPLACE INTO spend_ledger_window (
            provider, account_id, window_key, spend_usd, updated_at
          ) VALUES (
            ${row.provider}, ${row.account_id}, ${row.window_key}, ${row.spend_usd}, ${row.updated_at}
          )
        `;
      }
    }),
  );

  return {
    schemaVersion: verified.payload.schemaVersion,
    keyVersion: verified.payload.keyVersion,
    createdAt: verified.payload.createdAt,
    accountCount: tables.accounts.length,
    credentialCount: tables.credentials.length,
    routeCount: tables.routes.length,
    checksumHex: verified.envelope.checksumHex,
  } satisfies RestoredGatewaySnapshot;
});
