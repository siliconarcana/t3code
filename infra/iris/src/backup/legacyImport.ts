import type {
  LegacyImportAccountDiff,
  LegacyImportPreview,
  LegacyImportRouteDiff,
  LegacyImportSettingDiff,
} from "@lathe/iris-contract/backup";
import type {
  AccountHealthState,
  AccountType,
  ProviderId,
  ResetCredits,
  Route,
  RoutePricing,
  UsageWindow,
} from "@lathe/iris-contract/status";
import { encryptCredential, fingerprintCredential } from "@lathe/iris-core/crypto";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as GatewayStore from "../do/GatewayStore.ts";

export class LegacyImportError extends Schema.TaggedError<LegacyImportError>()(
  "LegacyImportError",
  {
    reason: Schema.Literals([
      "invalid_config_json",
      "invalid_state_json",
      "invalid_account",
      "invalid_envelope",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

const LegacyModelPriceSchema = Schema.Struct({
  inUsd: Schema.optional(Schema.Number),
  cachedInUsd: Schema.optional(Schema.Number),
  cacheWriteUsd: Schema.optional(Schema.Number),
  cacheWrite1hUsd: Schema.optional(Schema.Number),
  outUsd: Schema.optional(Schema.Number),
});

const LegacyProviderConfigSchema = Schema.Struct({
  baseUrl: Schema.optional(Schema.String),
  capUsd: Schema.optional(Schema.Number),
  window: Schema.optional(Schema.String),
  pricing: Schema.optional(Schema.Record(Schema.String, LegacyModelPriceSchema)),
});

const LegacyAccountSchema = Schema.Struct({
  name: Schema.String,
  alias: Schema.optional(Schema.String),
  pendingLogin: Schema.optional(Schema.Boolean),
  type: Schema.String,
  provider: Schema.optional(Schema.String),
  priority: Schema.optional(Schema.Number),
  disabled: Schema.optional(Schema.Boolean),
  accessToken: Schema.optional(Schema.String),
  refreshToken: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.Number),
  accountUuid: Schema.optional(Schema.String),
  orgUuid: Schema.optional(Schema.String),
  accountId: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  apiKey: Schema.optional(Schema.String),
});

const LegacyRouteSchema = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  provider: Schema.optional(Schema.String),
  maxOutputTokens: Schema.optional(Schema.Number),
});

const LegacyConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    upstream: Schema.optional(Schema.String),
    switchThreshold: Schema.optional(Schema.Number),
    fableThreshold: Schema.optional(Schema.Number),
    probeSeconds: Schema.optional(Schema.Number),
    runwayWarnMinutes: Schema.optional(Schema.Number),
    apiSpend: Schema.optional(
      Schema.Struct({
        capUsd: Schema.optional(Schema.Number),
        window: Schema.optional(Schema.String),
      }),
    ),
    openai: Schema.optional(LegacyProviderConfigSchema),
    openrouter: Schema.optional(LegacyProviderConfigSchema),
    codex: Schema.optional(Schema.Struct({ baseUrl: Schema.optional(Schema.String) })),
    antigravity: Schema.optional(Schema.Struct({ baseUrl: Schema.optional(Schema.String) })),
    jev: Schema.optional(Schema.Unknown),
    modelRoutes: Schema.optional(Schema.Array(LegacyRouteSchema)),
    fallbackRoutes: Schema.optional(Schema.Array(LegacyRouteSchema)),
    codexRoutes: Schema.optional(Schema.Array(LegacyRouteSchema)),
    accounts: Schema.optional(Schema.Array(LegacyAccountSchema)),
  }),
);

const LegacyQuotaStateSchema = Schema.Struct({
  util5h: Schema.optional(Schema.Number),
  has5h: Schema.optional(Schema.Boolean),
  reset5h: Schema.optional(Schema.String),
  util7d: Schema.optional(Schema.Number),
  has7d: Schema.optional(Schema.Boolean),
  reset7d: Schema.optional(Schema.String),
  perModel: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  perModelReset: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  credits: Schema.optional(Schema.Boolean),
  observedAt: Schema.optional(Schema.String),
});

const LegacyAccountHealthSchema = Schema.Struct({
  state: Schema.String,
  detectedAt: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  credentialFingerprint: Schema.optional(Schema.String),
});

const LegacyResetCreditSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.String),
});

const LegacyResetCreditsSchema = Schema.Struct({
  weekly: Schema.optional(Schema.Number),
  usableNow: Schema.optional(Schema.Number),
  fable: Schema.optional(Schema.Number),
  nextWeekly: Schema.optional(Schema.NullOr(LegacyResetCreditSchema)),
  nextFable: Schema.optional(Schema.NullOr(LegacyResetCreditSchema)),
  checkedAt: Schema.optional(Schema.String),
});

const LegacyAccountStateSchema = Schema.Struct({
  quota: Schema.optional(LegacyQuotaStateSchema),
  spend: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  health: Schema.optional(Schema.NullOr(LegacyAccountHealthSchema)),
  resetCredits: Schema.optional(Schema.NullOr(LegacyResetCreditsSchema)),
});

const LegacyStateSchema = Schema.fromJsonString(
  Schema.Struct({
    accounts: Schema.optional(Schema.Record(Schema.String, LegacyAccountStateSchema)),
  }),
);

const decodeLegacyConfig = Schema.decodeUnknownOption(LegacyConfigSchema);
const decodeLegacyState = Schema.decodeUnknownOption(LegacyStateSchema);

export interface StoredCredentialPayload {
  readonly type: AccountType;
  readonly accessToken?: string | undefined;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly accountUuid?: string | undefined;
  readonly orgUuid?: string | undefined;
  readonly accountId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly apiKey?: string | undefined;
}

const CredentialPayloadJson = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literals(["oauth", "api_key"]),
    accessToken: Schema.optional(Schema.String),
    refreshToken: Schema.optional(Schema.String),
    expiresAt: Schema.optional(Schema.Number),
    accountUuid: Schema.optional(Schema.String),
    orgUuid: Schema.optional(Schema.String),
    accountId: Schema.optional(Schema.String),
    projectId: Schema.optional(Schema.String),
    apiKey: Schema.optional(Schema.String),
  }),
);
const encodeCredentialPayload = Schema.encodeSync(CredentialPayloadJson);

const GenericSettingsJson = Schema.fromJsonString(Schema.Unknown);
const encodeSettingsJson = Schema.encodeSync(GenericSettingsJson);

function parseRfc3339Ms(raw: string | undefined): number | undefined {
  if (!raw || raw.trim() === "") {
    return undefined;
  }
  const dt = DateTime.make(raw.trim());
  if (Option.isNone(dt)) {
    return undefined;
  }
  const ms = DateTime.toEpochMillis(dt.value);
  // Ignore Go zero time ("0001-01-01T00:00:00Z").
  return ms > 0 ? ms : undefined;
}

function normalizeAccountType(raw: string): AccountType | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === "oauth" || lower === "subscription") {
    return "oauth";
  }
  if (lower === "apikey" || lower === "api_key" || lower === "api") {
    return "api_key";
  }
  return undefined;
}

function normalizeAccountProvider(raw: string | undefined, accountType: AccountType): ProviderId {
  const lower = (raw ?? "").trim().toLowerCase();
  switch (lower) {
    case "":
    case "anthropic":
      return "anthropic";
    case "openai":
      return accountType === "oauth" ? "openai_codex" : "openai_api";
    case "openai_codex":
      return "openai_codex";
    case "openai_api":
      return "openai_api";
    case "openrouter":
      return "openrouter";
    case "antigravity":
      return "antigravity";
    default:
      return "anthropic";
  }
}

function normalizeRouteProvider(
  raw: string | undefined,
  kind: "model" | "fallback" | "codex",
): ProviderId {
  const lower = (raw ?? "").trim().toLowerCase();
  if (kind === "codex" && lower === "") {
    return "openrouter";
  }
  switch (lower) {
    case "":
    case "anthropic":
      return "anthropic";
    case "openai":
    case "openai_api":
      return "openai_api";
    case "openai_codex":
      return "openai_codex";
    case "openrouter":
      return "openrouter";
    case "antigravity":
      return "antigravity";
    default:
      return "anthropic";
  }
}

function normalizeHealthState(raw: string): AccountHealthState {
  switch (raw) {
    case "reauthentication_required":
    case "entitlement_suspended":
    case "degraded":
    case "ok":
      return raw;
    default:
      return "degraded";
  }
}

function toRoutePricing(
  price: typeof LegacyModelPriceSchema.Type | undefined,
): RoutePricing | undefined {
  if (!price) {
    return undefined;
  }
  return {
    inputPerMillionUsd: price.inUsd ?? 0,
    outputPerMillionUsd: price.outUsd ?? 0,
    ...(price.cachedInUsd !== undefined ? { cacheReadPerMillionUsd: price.cachedInUsd } : {}),
    ...(price.cacheWriteUsd !== undefined ? { cacheWritePerMillionUsd: price.cacheWriteUsd } : {}),
  };
}

export interface LegacyImportOptions {
  readonly configJson: string;
  readonly stateJson?: string | undefined;
  readonly encryptionKey: Redacted.Redacted<Uint8Array>;
  readonly keyVersion: number;
}

export interface LegacyImportReport {
  readonly accountsImported: number;
  readonly credentialsEncrypted: number;
  readonly quotaStatesImported: number;
  readonly routesImported: number;
  readonly settingsWritten: number;
  readonly spendEntriesImported: number;
}

/**
 * Parses the Go gateway (Iris v1) config.json (plus optional state.json), encrypts
 * plaintext OAuth/API credentials with AES-256-GCM, and populates GatewayStore.
 */
export const importLegacyGatewayState = Effect.fn("iris.backup.importLegacyGatewayState")(
  function* (options: LegacyImportOptions) {
    const cfgOpt = decodeLegacyConfig(options.configJson);
    if (Option.isNone(cfgOpt)) {
      return yield* new LegacyImportError({
        reason: "invalid_config_json",
        detail: "Legacy config.json could not be parsed",
      });
    }
    const cfg = cfgOpt.value;

    let legacyState: typeof LegacyStateSchema.Type | undefined;
    if (options.stateJson !== undefined && options.stateJson.trim() !== "") {
      const stateOpt = decodeLegacyState(options.stateJson);
      if (Option.isNone(stateOpt)) {
        return yield* new LegacyImportError({
          reason: "invalid_state_json",
          detail: "Legacy state.json could not be parsed",
        });
      }
      legacyState = stateOpt.value;
    }

    const sql = yield* SqlClient.SqlClient;
    const nowMs = yield* Clock.currentTimeMillis;
    yield* GatewayStore.migrate;

    const preparedAccounts: Array<{
      readonly account: GatewayStore.StoredAccount;
      readonly credential?: GatewayStore.StoredCredential | undefined;
    }> = [];

    for (const rawAccount of cfg.accounts ?? []) {
      const accountType = normalizeAccountType(rawAccount.type);
      if (!accountType) {
        return yield* new LegacyImportError({
          reason: "invalid_account",
          detail: `Account '${rawAccount.name}' has unsupported type '${rawAccount.type}'`,
        });
      }
      const provider = normalizeAccountProvider(rawAccount.provider, accountType);
      const id = `legacy:${rawAccount.name}`;
      const storedAccount: GatewayStore.StoredAccount = {
        id,
        name: rawAccount.name,
        ...(rawAccount.alias ? { alias: rawAccount.alias } : {}),
        provider,
        type: accountType,
        priority: Math.trunc(rawAccount.priority ?? 0),
        disabled: rawAccount.disabled ?? false,
        pendingLogin: rawAccount.pendingLogin ?? false,
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      const hasSecret =
        accountType === "oauth"
          ? Boolean(rawAccount.accessToken || rawAccount.refreshToken)
          : Boolean(rawAccount.apiKey);

      let storedCredential: GatewayStore.StoredCredential | undefined;
      if (hasSecret) {
        const payload: StoredCredentialPayload =
          accountType === "oauth"
            ? {
                type: "oauth",
                ...(rawAccount.accessToken ? { accessToken: rawAccount.accessToken } : {}),
                ...(rawAccount.refreshToken ? { refreshToken: rawAccount.refreshToken } : {}),
                ...(rawAccount.expiresAt !== undefined && rawAccount.expiresAt > 0
                  ? { expiresAt: Math.trunc(rawAccount.expiresAt) }
                  : {}),
                ...(rawAccount.accountUuid ? { accountUuid: rawAccount.accountUuid } : {}),
                ...(rawAccount.orgUuid ? { orgUuid: rawAccount.orgUuid } : {}),
                ...(rawAccount.accountId ? { accountId: rawAccount.accountId } : {}),
                ...(rawAccount.projectId ? { projectId: rawAccount.projectId } : {}),
              }
            : {
                type: "api_key",
                ...(rawAccount.apiKey ? { apiKey: rawAccount.apiKey } : {}),
              };

        const fingerprintMaterial =
          accountType === "oauth"
            ? rawAccount.refreshToken || rawAccount.accessToken || ""
            : rawAccount.apiKey || "";
        const fingerprint = yield* fingerprintCredential(Redacted.make(fingerprintMaterial));
        const envelope = yield* encryptCredential({
          accountId: id,
          plaintext: Redacted.make(encodeCredentialPayload(payload)),
          keyVersion: options.keyVersion,
          key: options.encryptionKey,
        });

        const cipherRes = Base64.decode(envelope.ciphertext);
        const ivRes = Base64.decode(envelope.iv);
        if (Result.isFailure(cipherRes) || Result.isFailure(ivRes)) {
          return yield* new LegacyImportError({
            reason: "invalid_envelope",
            detail: `Failed to decode encrypted envelope for account '${rawAccount.name}'`,
          });
        }

        const accountExtId =
          rawAccount.accountUuid || rawAccount.accountId || rawAccount.projectId || undefined;
        storedCredential = {
          accountId: id,
          cipherBlob: cipherRes.success,
          iv: ivRes.success,
          keyVersion: envelope.keyVersion,
          fingerprint,
          ...(accountExtId !== undefined ? { accountExtId } : {}),
          ...(rawAccount.expiresAt !== undefined && rawAccount.expiresAt > 0
            ? { expiresAt: Math.trunc(rawAccount.expiresAt) }
            : {}),
          updatedAt: nowMs,
        };
      }

      preparedAccounts.push({
        account: storedAccount,
        credential: storedCredential,
      });
    }

    const routesToInsert: Array<Route> = [];
    const openAiPricing = cfg.openai?.pricing ?? {};
    const openRouterPricing = cfg.openrouter?.pricing ?? {};

    const lookupPricing = (provider: ProviderId, model: string): RoutePricing | undefined => {
      if (provider === "openai_api") {
        return toRoutePricing(openAiPricing[model]);
      }
      if (provider === "openrouter") {
        return toRoutePricing(openRouterPricing[model]);
      }
      return undefined;
    };

    for (const r of cfg.modelRoutes ?? []) {
      const provider = normalizeRouteProvider(r.provider, "model");
      const pricing = lookupPricing(provider, r.to);
      routesToInsert.push({
        kind: "model",
        fromModel: r.from,
        toModel: r.to,
        provider,
        ...(pricing ? { pricing } : {}),
        updatedAt: nowMs,
      });
    }

    for (const r of cfg.fallbackRoutes ?? []) {
      const provider = normalizeRouteProvider(r.provider, "fallback");
      const pricing = lookupPricing(provider, r.to);
      routesToInsert.push({
        kind: "fallback",
        fromModel: r.from,
        toModel: r.to,
        provider,
        ...(pricing ? { pricing } : {}),
        updatedAt: nowMs,
      });
    }

    for (const r of cfg.codexRoutes ?? []) {
      const provider = normalizeRouteProvider(r.provider, "codex");
      const pricing = lookupPricing(provider, r.to);
      routesToInsert.push({
        kind: "codex",
        fromModel: r.from,
        toModel: r.to,
        provider,
        ...(pricing ? { pricing } : {}),
        updatedAt: nowMs,
      });
    }

    const settingsEntries: Array<{ readonly key: string; readonly value: unknown }> = [
      {
        key: "thresholds",
        value: {
          switchThreshold: cfg.switchThreshold ?? 0.9,
          fableThreshold: cfg.fableThreshold ?? 0.98,
          probeSeconds: cfg.probeSeconds ?? 60,
          runwayWarnMinutes: cfg.runwayWarnMinutes ?? 30,
        },
      },
      {
        key: "spend_caps",
        value: {
          anthropicApi: cfg.apiSpend ?? { capUsd: 0, window: "day" },
          openai: {
            baseUrl: cfg.openai?.baseUrl,
            capUsd: cfg.openai?.capUsd ?? 0,
            window: cfg.openai?.window ?? "day",
          },
          openrouter: {
            baseUrl: cfg.openrouter?.baseUrl,
            capUsd: cfg.openrouter?.capUsd ?? 0,
            window: cfg.openrouter?.window ?? "day",
          },
        },
      },
      {
        key: "upstreams",
        value: {
          anthropic: cfg.upstream ?? "https://api.anthropic.com",
          codex: cfg.codex?.baseUrl ?? "https://chatgpt.com",
          openai: cfg.openai?.baseUrl ?? "https://api.openai.com",
          openrouter: cfg.openrouter?.baseUrl ?? "https://openrouter.ai/api",
          antigravity: cfg.antigravity?.baseUrl ?? "https://daily-cloudcode-pa.googleapis.com",
        },
      },
    ];
    if (cfg.jev !== undefined) {
      settingsEntries.push({ key: "jev", value: cfg.jev });
    }

    let quotaStatesImported = 0;
    let spendEntriesImported = 0;

    yield* sql.withTransaction(
      Effect.gen(function* () {
        const accountByName = new Map<string, GatewayStore.StoredAccount>();

        for (const item of preparedAccounts) {
          yield* GatewayStore.upsertAccount(item.account);
          accountByName.set(item.account.name, item.account);
          if (item.credential) {
            yield* GatewayStore.putCredential(item.credential);
          }
        }

        if (legacyState?.accounts) {
          for (const [accountName, st] of Object.entries(legacyState.accounts)) {
            const account = accountByName.get(accountName);
            if (!account) {
              continue;
            }

            if (st.quota) {
              const perModel: Record<string, UsageWindow> = {};
              if (st.quota.perModel) {
                for (const [family, utilization] of Object.entries(st.quota.perModel)) {
                  const resetsAt = parseRfc3339Ms(st.quota.perModelReset?.[family]);
                  perModel[family] = {
                    key: family,
                    utilization,
                    hasData: true,
                    ...(resetsAt !== undefined ? { resetsAt } : {}),
                  };
                }
              }
              const reset5h = parseRfc3339Ms(st.quota.reset5h);
              const reset7d = parseRfc3339Ms(st.quota.reset7d);
              const observedAt = parseRfc3339Ms(st.quota.observedAt) ?? nowMs;
              yield* GatewayStore.upsertQuotaState({
                accountId: account.id,
                ...(st.quota.util5h !== undefined ? { util5h: st.quota.util5h } : {}),
                has5h: st.quota.has5h ?? false,
                ...(reset5h !== undefined ? { reset5h } : {}),
                ...(st.quota.util7d !== undefined ? { util7d: st.quota.util7d } : {}),
                has7d: st.quota.has7d ?? false,
                ...(reset7d !== undefined ? { reset7d } : {}),
                ...(Object.keys(perModel).length > 0 ? { perModel } : {}),
                ...(st.quota.credits !== undefined ? { credits: st.quota.credits ? 1 : 0 } : {}),
                observedAt,
              });
              quotaStatesImported += 1;
            }

            if (st.health) {
              const detectedAt = parseRfc3339Ms(st.health.detectedAt) ?? nowMs;
              yield* GatewayStore.upsertAccountHealth(
                account.id,
                {
                  state: normalizeHealthState(st.health.state),
                  ...(st.health.credentialFingerprint
                    ? { fingerprint: st.health.credentialFingerprint }
                    : {}),
                  ...(st.health.message ? { message: st.health.message } : {}),
                  detectedAt,
                },
                detectedAt,
              );
            }

            if (st.resetCredits) {
              const checkedAt = parseRfc3339Ms(st.resetCredits.checkedAt) ?? nowMs;
              const nextWeeklyAt = parseRfc3339Ms(st.resetCredits.nextWeekly?.expiresAt);
              const nextFableAt = parseRfc3339Ms(st.resetCredits.nextFable?.expiresAt);
              const rc: ResetCredits = {
                weekly: Math.trunc(st.resetCredits.weekly ?? 0),
                usableNow: Math.trunc(st.resetCredits.usableNow ?? 0),
                fable: Math.trunc(st.resetCredits.fable ?? 0),
                ...(nextWeeklyAt !== undefined
                  ? { nextWeekly: { amount: 1, at: nextWeeklyAt } }
                  : {}),
                ...(nextFableAt !== undefined ? { nextFable: { amount: 1, at: nextFableAt } } : {}),
                checkedAt,
              };
              yield* GatewayStore.upsertResetCredits(account.id, rc, checkedAt);
            }

            if (st.spend) {
              for (const [windowKey, deltaUsd] of Object.entries(st.spend)) {
                if (Number.isFinite(deltaUsd) && deltaUsd > 0) {
                  yield* GatewayStore.addWindowSpend({
                    provider: account.provider,
                    accountId: account.id,
                    windowKey,
                    deltaUsd,
                    updatedAt: nowMs,
                  });
                  spendEntriesImported += 1;
                }
              }
            }
          }
        }

        for (const route of routesToInsert) {
          yield* GatewayStore.upsertRoute(route);
        }

        for (const setting of settingsEntries) {
          yield* sql`
          INSERT INTO settings (key, value_json, updated_at)
          VALUES (${setting.key}, ${encodeSettingsJson(setting.value)}, ${nowMs})
          ON CONFLICT (key) DO UPDATE SET
            value_json = excluded.value_json,
            updated_at = excluded.updated_at
        `;
        }
      }),
    );

    return {
      accountsImported: preparedAccounts.length,
      credentialsEncrypted: preparedAccounts.filter((item) => item.credential !== undefined).length,
      quotaStatesImported,
      routesImported: routesToInsert.length,
      settingsWritten: settingsEntries.length,
      spendEntriesImported,
    } satisfies LegacyImportReport;
  },
);

/**
 * Dry-run preview of importing a Go gateway (Iris v1) config.json (+ optional state.json)
 * against the current GatewayStore contents without mutating any table.
 */
export const previewLegacyGatewayImport = Effect.fn("iris.backup.previewLegacyGatewayImport")(
  function* (input: { readonly configJson: string; readonly stateJson?: string | undefined }) {
    const cfgOpt = decodeLegacyConfig(input.configJson);
    if (Option.isNone(cfgOpt)) {
      return yield* new LegacyImportError({
        reason: "invalid_config_json",
        detail: "Legacy config.json could not be parsed against expected schema",
      });
    }
    const cfg = cfgOpt.value;

    let state: typeof LegacyStateSchema.Type | undefined;
    if (input.stateJson !== undefined && input.stateJson.trim() !== "") {
      const stateOpt = decodeLegacyState(input.stateJson);
      if (Option.isNone(stateOpt)) {
        return yield* new LegacyImportError({
          reason: "invalid_state_json",
          detail: "Legacy state.json could not be parsed against expected schema",
        });
      }
      state = stateOpt.value;
    }

    const [existingAccounts, existingRoutes] = yield* Effect.all([
      GatewayStore.listAccounts,
      GatewayStore.listRoutes,
    ]);

    const existingByName = new Map(existingAccounts.map((a) => [a.name, a]));
    const existingRouteByKey = new Map(existingRoutes.map((r) => [`${r.kind}:${r.fromModel}`, r]));

    const warnings: Array<string> = [];
    const accountDiffs: Array<LegacyImportAccountDiff> = [];
    for (const rawAcct of cfg.accounts ?? []) {
      const name = rawAcct.name.trim();
      if (name === "") {
        warnings.push("Skipped account entry with empty name");
        continue;
      }
      const accountType = normalizeAccountType(rawAcct.type);
      if (!accountType) {
        warnings.push(`Account '${name}' has unsupported type '${rawAcct.type}'`);
        continue;
      }
      const provider = normalizeAccountProvider(rawAcct.provider, accountType);
      const hasCredential =
        accountType === "oauth"
          ? Boolean(rawAcct.accessToken || rawAcct.refreshToken)
          : Boolean(rawAcct.apiKey);
      const prev = existingByName.get(name);
      const action = !prev
        ? ("add" as const)
        : prev.provider !== provider ||
            prev.type !== accountType ||
            prev.disabled !== Boolean(rawAcct.disabled) ||
            hasCredential
          ? ("update" as const)
          : ("unchanged" as const);
      accountDiffs.push({
        name,
        provider,
        type: accountType,
        action,
        hasCredential,
      });
    }

    const routeDiffs: Array<LegacyImportRouteDiff> = [];
    const collectRoutes = (
      kind: "model" | "fallback" | "codex",
      list: ReadonlyArray<typeof LegacyRouteSchema.Type> | undefined,
    ) => {
      for (const r of list ?? []) {
        const fromModel = r.from.trim();
        const toModel = r.to.trim();
        if (fromModel === "" || toModel === "") {
          warnings.push(`Skipped ${kind} route with empty from/to model`);
          continue;
        }
        const provider = normalizeRouteProvider(r.provider, kind);
        const prev = existingRouteByKey.get(`${kind}:${fromModel}`);
        const action = !prev
          ? ("add" as const)
          : prev.toModel === toModel && prev.provider === provider
            ? ("unchanged" as const)
            : ("update" as const);
        routeDiffs.push({
          kind,
          fromModel,
          toModel,
          provider,
          action,
          ...(prev && prev.toModel !== toModel ? { previousToModel: prev.toModel } : {}),
        });
      }
    };
    collectRoutes("model", cfg.modelRoutes);
    collectRoutes("fallback", cfg.fallbackRoutes);
    collectRoutes("codex", cfg.codexRoutes);

    const settingDiffs: Array<LegacyImportSettingDiff> = [];
    if (cfg.switchThreshold !== undefined || cfg.fableThreshold !== undefined) {
      settingDiffs.push({
        key: "rotation.thresholds",
        action: "update",
        summary: `switch=${Math.round((cfg.switchThreshold ?? 0.99) * 100)}%, fable=${Math.round((cfg.fableThreshold ?? 0.98) * 100)}%`,
      });
    }
    if (cfg.openrouter?.capUsd !== undefined && cfg.openrouter.capUsd > 0) {
      settingDiffs.push({
        key: "openrouter.capUsd",
        action: "update",
        summary: `$${cfg.openrouter.capUsd} / ${cfg.openrouter.window ?? "day"}`,
      });
    }
    if (cfg.openai?.capUsd !== undefined && cfg.openai.capUsd > 0) {
      settingDiffs.push({
        key: "openai.capUsd",
        action: "update",
        summary: `$${cfg.openai.capUsd} / ${cfg.openai.window ?? "day"}`,
      });
    }
    if (cfg.jev !== undefined) {
      settingDiffs.push({
        key: "jev",
        action: "update",
        summary: "Jev decision router config",
      });
    }

    let quotaStatesCount = 0;
    let spendEntriesCount = 0;
    if (state?.accounts) {
      for (const entry of Object.values(state.accounts)) {
        if (entry.quota) quotaStatesCount += 1;
        if (entry.spend) {
          for (const deltaUsd of Object.values(entry.spend)) {
            if (Number.isFinite(deltaUsd) && deltaUsd > 0) spendEntriesCount += 1;
          }
        }
      }
    }

    return {
      accounts: accountDiffs,
      routes: routeDiffs,
      settings: settingDiffs,
      quotaStatesCount,
      spendEntriesCount,
      warnings,
    } satisfies LegacyImportPreview;
  },
);
