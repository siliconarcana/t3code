import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type {
  BackupRestoreResult,
  BackupSnapshotManifest,
  BackupSnapshotReason,
  LegacyImportPreview,
  LegacyImportResult,
} from "@lathe/iris-contract/backup";
import type { ConnectedEnvironmentView } from "@lathe/iris-contract/connect";
import type { GatewayDelta } from "@lathe/iris-contract/events";
import type { ReloginMethod, ReloginSessionView } from "@lathe/iris-contract/relogin";
import type { IrisSettings, IrisSettingsPatch } from "@lathe/iris-contract/settings";
import type {
  AccountState,
  AccountStatus,
  EgressMode,
  EgressPolicy,
  GatewaySnapshot,
  ProviderId,
  Route,
  RouteKind,
  UsageWindow,
} from "@lathe/iris-contract/status";
import {
  CredentialCryptoLayer,
  decryptCredential,
  encryptCredential,
  fingerprintCredential,
  parseCredentialKey,
} from "@lathe/iris-core/crypto";
import {
  applyDevicePollOutcome,
  cancelReloginSession,
  checkIdentityMatch,
  defaultMethodForProvider,
  expireReloginSession,
  generateOAuthState,
  generatePkce,
  generateSessionId,
  isSessionRetained,
  type ReloginSession,
  reopenPasteSession,
  startDeviceRelogin,
  startPasteRelogin,
  submitPasteCode,
  toReloginSessionView,
} from "@lathe/iris-core/relogin";
import type * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  exportGatewaySnapshot,
  importLegacyModelProxy,
  previewLegacyModelProxy,
  restoreGatewaySnapshot,
  verifyAndDecodeBackupSnapshot,
} from "../backup/index.ts";
import { makeEgressTransportLayer } from "../egress/EgressTransportLive.ts";
import {
  buildAnthropicAuthorizeUrl,
  buildAntigravityAuthorizeUrl,
  exchangeAnthropicCode,
  exchangeAntigravityCode,
  exchangeOpenAIDeviceGrant,
  isTerminalOpenAIRefreshError,
  isTerminalRefreshError,
  needsRefreshAt,
  type OAuthToken,
  pollOpenAIDeviceCode,
  refreshAnthropicToken,
  refreshAntigravityToken,
  refreshOpenAICodexToken,
  requestOpenAIDeviceCode,
} from "../oauth/index.ts";
import type {
  AcquiredLease,
  LeaseAcquireInput,
  LeaseCompletionInput,
  LeaseFailureInput,
} from "../proxy/types.ts";
import { IrisBackupsBucket } from "../storage.ts";
import * as GatewayStore from "./GatewayStore.ts";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export type LeaseAcquireResult =
  | { readonly ok: true; readonly lease: AcquiredLease }
  | {
      readonly ok: false;
      readonly status: number;
      readonly errorType: string;
      readonly detail: string;
      readonly retryAfterSec?: number;
    };

const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const StoredCredentialJsonSchema = Schema.fromJsonString(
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
const encodeStoredCredentialJson = Schema.encodeSync(StoredCredentialJsonSchema);
const decodeStoredCredentialJson = Schema.decodeUnknownOption(StoredCredentialJsonSchema);
type StoredCredentialJson = typeof StoredCredentialJsonSchema.Type;

export type ReloginActionResult =
  | { readonly ok: true; readonly session: ReloginSessionView }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export type RestoreBackupResult =
  | { readonly ok: true; readonly restored: BackupRestoreResult }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export type PreviewImportActionResult =
  | { readonly ok: true; readonly preview: LegacyImportPreview }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export type UpdateSettingsResult =
  | { readonly ok: true; readonly settings: IrisSettings }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export type RedeemResetCreditResult =
  | { readonly ok: true; readonly accepted: boolean; readonly requestId: string }
  | { readonly ok: false; readonly code: string; readonly detail: string };

const LEASE_TTL_MS = 10 * 60_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const TRANSIENT_REFRESH_COOLDOWN_MS = 30_000;
const BACKUP_ALARM_INTERVAL_MS = 6 * 60 * 60 * 1_000;

interface ActiveLease {
  readonly leaseId: string;
  readonly accountId: string;
  readonly provider: ProviderId;
  readonly acquiredAt: number;
}

function deriveAccountState(params: {
  readonly account: GatewayStore.StoredAccount;
  readonly healthState: "ok" | "reauthentication_required" | "entitlement_suspended" | "degraded";
  readonly inflight: number;
  readonly cooldownUntil: number | undefined;
  readonly circuitOpenUntil: number | undefined;
  readonly nowMs: number;
}): AccountState {
  if (params.account.pendingLogin) return "pending_login";
  if (params.healthState === "reauthentication_required") return "reauthentication_required";
  if (params.healthState === "entitlement_suspended") return "entitlement_suspended";
  if (params.account.disabled) return "paused";
  if (
    (params.cooldownUntil !== undefined && params.cooldownUntil > params.nowMs) ||
    (params.circuitOpenUntil !== undefined && params.circuitOpenUntil > params.nowMs)
  ) {
    return "cooling";
  }
  return params.inflight > 0 ? "live" : "ready";
}

function quotaToWindows(
  quota: GatewayStore.StoredQuotaState | undefined,
): ReadonlyArray<UsageWindow> {
  if (!quota) return [];
  const windows: Array<UsageWindow> = [];
  if (quota.has5h && quota.util5h !== undefined) {
    windows.push({
      key: "5h",
      utilization: quota.util5h,
      hasData: true,
      ...(quota.reset5h !== undefined ? { resetsAt: quota.reset5h } : {}),
    });
  }
  if (quota.has7d && quota.util7d !== undefined) {
    windows.push({
      key: "7d",
      utilization: quota.util7d,
      hasData: true,
      ...(quota.reset7d !== undefined ? { resetsAt: quota.reset7d } : {}),
    });
  }
  return windows;
}

export class GatewayDO extends Cloudflare.DurableObject<
  GatewayDO,
  {
    readonly getSnapshot: () => Call<GatewaySnapshot>;
    readonly getEgressPolicy: () => Call<EgressPolicy>;
    readonly setEgressMode: (provider: ProviderId, mode: EgressMode) => Call<EgressPolicy>;
    readonly upsertAccount: (account: GatewayStore.StoredAccount) => Call<void>;
    readonly pinAccount: (
      accountName: string | null,
    ) => Call<{ readonly pinnedAccount: string | null }>;
    readonly setAccountDisabled: (
      accountName: string,
      disabled: boolean,
    ) => Call<{ readonly accountName: string; readonly disabled: boolean }>;
    readonly upsertRoute: (route: Route) => Call<Route>;
    readonly deleteRoute: (
      kind: RouteKind,
      fromModel: string,
    ) => Call<{ readonly deleted: boolean }>;
    readonly notifyEnvironmentPresence: (environment: ConnectedEnvironmentView) => Call<void>;
    readonly acquireLease: (input: LeaseAcquireInput) => Call<LeaseAcquireResult>;
    readonly failAndReacquireLease: (
      failure: LeaseFailureInput,
      nextInput: LeaseAcquireInput,
    ) => Call<LeaseAcquireResult>;
    readonly completeLease: (input: LeaseCompletionInput) => Call<void>;
    readonly createBackupSnapshot: (reason?: BackupSnapshotReason) => Call<BackupSnapshotManifest>;
    readonly listBackupSnapshots: () => Call<ReadonlyArray<BackupSnapshotManifest>>;
    readonly restoreBackupSnapshot: (key?: string) => Call<RestoreBackupResult>;
    readonly getSettings: () => Call<IrisSettings>;
    readonly updateSettings: (patch: IrisSettingsPatch) => Call<UpdateSettingsResult>;
    readonly redeemResetCredit: (input: {
      readonly requestId: string;
      readonly accountName: string;
      readonly creditKind: "weekly" | "fable";
    }) => Call<RedeemResetCreditResult>;
    readonly startRelogin: (input: {
      readonly accountName: string;
      readonly method?: ReloginMethod;
    }) => Call<ReloginActionResult>;
    readonly submitReloginCode: (input: {
      readonly sessionId: string;
      readonly codeOrUrl: string;
    }) => Call<ReloginActionResult>;
    readonly pollReloginDevice: (input: {
      readonly sessionId: string;
    }) => Call<ReloginActionResult>;
    readonly cancelRelogin: (input: { readonly sessionId: string }) => Call<ReloginActionResult>;
    readonly previewLegacyImport: (input: {
      readonly configJson: string;
      readonly stateJson?: string;
    }) => Call<PreviewImportActionResult>;
    readonly importLegacyState: (input: {
      readonly configJson: string;
      readonly stateJson?: string;
    }) => Call<LegacyImportResult>;
    readonly fetch: Cloudflare.DurableObjectShape["fetch"];
    readonly alarm: Cloudflare.DurableObjectShape["alarm"];
  }
>()("GatewayDO") {}

export const layer = GatewayDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const backupsBucket = yield* Cloudflare.R2.ReadWriteBucket(yield* IrisBackupsBucket);
    const kekConfig = yield* Config.option(Config.Redacted("IRIS_CREDENTIAL_KEK")).pipe(
      Effect.orDie,
    );
    const flyShimOrigin = yield* Config.String("IRIS_EGRESS_SHIM_URL").pipe(
      Config.withDefault("https://iris-egress-ainslies.fly.dev"),
      Effect.orDie,
    );
    const egressSecretOption = yield* Config.option(Config.Redacted("EGRESS_SHARED_SECRET")).pipe(
      Effect.orDie,
    );
    const egressSharedSecret = Option.getOrElse(egressSecretOption, () =>
      Redacted.make("iris-dev-egress-secret"),
    );

    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));
      const layerBase = Layer.mergeAll(
        layerSql,
        CredentialCryptoLayer,
        Digest.layerWebCrypto,
        layerMac,
      );
      const run = <A, E, R extends Layer.Success<typeof layerBase>>(
        effect: Effect.Effect<A, E, R>,
      ) => effect.pipe(Effect.provide(layerBase), Effect.orDie);
      const layerEgress = makeEgressTransportLayer({
        flyShimOrigin,
        sharedSecret: egressSharedSecret,
        resolveMode: Effect.fn("GatewayDO.resolveEgressMode")(function* (provider) {
          const now = yield* Clock.currentTimeMillis;
          const policy = yield* run(GatewayStore.getEgressPolicy(now));
          return policy.providers[provider] ?? "fly-relay";
        }),
      }).pipe(Layer.provide(layerMac));

      yield* run(GatewayStore.migrate);

      let pinnedAccountName: string | null = null;
      let lastBackupAt = 0;
      const activeLeases = new Map<string, ActiveLease>();
      const inflightByAccount = new Map<string, number>();
      const cooldownByAccount = new Map<string, number>();
      const circuitOpenByAccount = new Map<string, number>();
      const connectedEnvironments = new Map<string, ConnectedEnvironmentView>();
      const refreshSemaphores = new Map<string, Semaphore.Semaphore>();
      const reloginSessions = new Map<string, ReloginSession>();

      const getRefreshSemaphore = (accountId: string): Semaphore.Semaphore => {
        const existing = refreshSemaphores.get(accountId);
        if (existing) return existing;
        const created = Semaphore.makeUnsafe(1);
        refreshSemaphores.set(accountId, created);
        return created;
      };

      const persistOAuthToken = Effect.fn("GatewayDO.persistOAuthToken")(function* (params: {
        readonly account: GatewayStore.StoredAccount;
        readonly existingCred?: StoredCredentialJson | undefined;
        readonly token: OAuthToken;
        readonly nowMs: number;
      }) {
        const updatedCred: StoredCredentialJson = {
          type: "oauth",
          accessToken: params.token.accessToken,
          refreshToken: params.token.refreshToken || params.existingCred?.refreshToken || "",
          expiresAt: params.token.expiresAt,
          ...(params.token.identity.accountUuid !== undefined
            ? { accountUuid: params.token.identity.accountUuid }
            : params.existingCred?.accountUuid !== undefined
              ? { accountUuid: params.existingCred.accountUuid }
              : {}),
          ...(params.token.identity.orgUuid !== undefined
            ? { orgUuid: params.token.identity.orgUuid }
            : params.existingCred?.orgUuid !== undefined
              ? { orgUuid: params.existingCred.orgUuid }
              : {}),
          ...(params.token.identity.accountId !== undefined
            ? { accountId: params.token.identity.accountId }
            : params.existingCred?.accountId !== undefined
              ? { accountId: params.existingCred.accountId }
              : {}),
          ...(params.token.identity.projectId !== undefined
            ? { projectId: params.token.identity.projectId }
            : params.existingCred?.projectId !== undefined
              ? { projectId: params.existingCred.projectId }
              : {}),
        };

        const encodedJson = encodeStoredCredentialJson(updatedCred);
        yield* run(
          Effect.gen(function* () {
            const kek = yield* resolveKek();
            const envelope = yield* encryptCredential({
              accountId: params.account.id,
              plaintext: Redacted.make(encodedJson),
              key: kek,
              keyVersion: 1,
            });
            const fingerprint = yield* fingerprintCredential(
              Redacted.make(updatedCred.refreshToken || updatedCred.accessToken || encodedJson),
            );
            const cipherBytes = Base64.decode(envelope.ciphertext);
            const ivBytes = Base64.decode(envelope.iv);
            if (Result.isFailure(cipherBytes) || Result.isFailure(ivBytes)) {
              return;
            }
            const extId = updatedCred.accountId ?? updatedCred.accountUuid;
            yield* GatewayStore.putCredential({
              accountId: params.account.id,
              cipherBlob: cipherBytes.success,
              iv: ivBytes.success,
              keyVersion: envelope.keyVersion,
              fingerprint,
              ...(extId !== undefined ? { accountExtId: extId } : {}),
              expiresAt: params.token.expiresAt,
              updatedAt: params.nowMs,
            });
            yield* GatewayStore.upsertAccountHealth(
              params.account.id,
              { state: "ok" },
              params.nowMs,
            );
          }),
        );
        return updatedCred;
      });

      const refreshOAuthCredential = Effect.fn("GatewayDO.refreshOAuthCredential")(function* (
        account: GatewayStore.StoredAccount,
        currentCred: StoredCredentialJson,
      ) {
        return yield* getRefreshSemaphore(account.id).withPermits(1)(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const latestStored = yield* run(GatewayStore.getCredential(account.id));
            let latestCred = currentCred;
            if (latestStored) {
              const latestText = yield* run(
                Effect.gen(function* () {
                  const kek = yield* resolveKek();
                  return yield* decryptCredential({
                    accountId: account.id,
                    envelope: {
                      keyVersion: latestStored.keyVersion,
                      iv: Base64.encode(latestStored.iv),
                      ciphertext: Base64.encode(latestStored.cipherBlob),
                    },
                    keys: { [latestStored.keyVersion]: kek },
                  });
                }),
              );
              const parsedLatest = decodeStoredCredentialJson(Redacted.value(latestText));
              if (Option.isSome(parsedLatest)) {
                latestCred = parsedLatest.value;
              }
            }

            if (
              latestCred.expiresAt !== undefined &&
              !needsRefreshAt(latestCred.expiresAt, 5 * 60_000, now)
            ) {
              return { ok: true as const, cred: latestCred };
            }

            const refreshToken = latestCred.refreshToken;
            if (!refreshToken) {
              return { ok: true as const, cred: latestCred };
            }

            const refreshEffect =
              account.provider === "anthropic"
                ? refreshAnthropicToken(refreshToken)
                : account.provider === "openai_codex"
                  ? refreshOpenAICodexToken(refreshToken)
                  : account.provider === "antigravity"
                    ? refreshAntigravityToken(refreshToken)
                    : undefined;

            if (!refreshEffect) {
              return { ok: true as const, cred: latestCred };
            }

            const refreshResult = yield* refreshEffect.pipe(
              Effect.provide(layerEgress),
              Effect.result,
            );

            if (Result.isSuccess(refreshResult)) {
              const updated = yield* persistOAuthToken({
                account,
                existingCred: latestCred,
                token: refreshResult.success,
                nowMs: now,
              });
              return { ok: true as const, cred: updated };
            }

            const err = refreshResult.failure;
            const isTerminal =
              account.provider === "openai_codex"
                ? isTerminalOpenAIRefreshError(err)
                : isTerminalRefreshError(err);

            if (isTerminal) {
              yield* run(
                GatewayStore.upsertAccountHealth(
                  account.id,
                  {
                    state: "reauthentication_required",
                    message: err.message,
                    detectedAt: now,
                  },
                  now,
                ),
              );
              yield* broadcastDelta({
                _tag: "AccountStateChanged",
                accountId: account.id,
                state: "reauthentication_required",
                disabled: account.disabled,
                pinned: pinnedAccountName === account.name,
                health: {
                  state: "reauthentication_required",
                  message: err.message,
                  detectedAt: now,
                },
                updatedAt: now,
              });
              return { ok: false as const, detail: err.message };
            }

            if (latestCred.expiresAt !== undefined && latestCred.expiresAt > now) {
              return { ok: true as const, cred: latestCred };
            }

            cooldownByAccount.set(account.id, now + TRANSIENT_REFRESH_COOLDOWN_MS);
            return { ok: false as const, detail: err.message };
          }),
        );
      });

      const sweepExpiredLeases = (nowMs: number) => {
        for (const [leaseId, lease] of activeLeases) {
          if (nowMs - lease.acquiredAt > LEASE_TTL_MS) {
            activeLeases.delete(leaseId);
            const cur = inflightByAccount.get(lease.accountId) ?? 0;
            inflightByAccount.set(lease.accountId, Math.max(0, cur - 1));
          }
        }
      };

      const totalInflight = (): number => {
        let sum = 0;
        for (const count of inflightByAccount.values()) sum += count;
        return sum;
      };

      const broadcastDelta = Effect.fn("GatewayDO.broadcastDelta")(function* (delta: GatewayDelta) {
        const sockets = yield* state.getWebSockets();
        if (sockets.length === 0) return;
        const payload = encodeJsonUnknown({ _tag: "Delta", delta });
        for (const socket of sockets) {
          yield* socket.send(payload).pipe(Effect.ignore);
        }
      });

      const resolveKek = () =>
        Option.isSome(kekConfig)
          ? parseCredentialKey(kekConfig.value)
          : parseCredentialKey(Redacted.make("0".repeat(64)));

      const buildSnapshot = Effect.fn("GatewayDO.buildSnapshot")(function* () {
        const now = yield* Clock.currentTimeMillis;
        sweepExpiredLeases(now);
        const [storedAccounts, quotas, healths, resetCreditsMap, routes, egressPolicy, settings] =
          yield* run(
            Effect.all([
              GatewayStore.listAccounts,
              GatewayStore.listQuotaStates,
              GatewayStore.listAccountHealth,
              GatewayStore.listResetCredits,
              GatewayStore.listRoutes,
              GatewayStore.getEgressPolicy(now),
              GatewayStore.getIrisSettings(now),
            ]),
          );

        let inflightTotal = 0;
        const accounts: Array<AccountStatus> = storedAccounts.map((account) => {
          const inflight = inflightByAccount.get(account.id) ?? 0;
          inflightTotal += inflight;
          const cooldownUntil = cooldownByAccount.get(account.id);
          const circuitOpenUntil = circuitOpenByAccount.get(account.id);
          const quota = quotas.get(account.id);
          const health = healths.get(account.id) ?? { state: "ok" as const };
          const resetCredits = resetCreditsMap.get(account.id);

          return {
            id: account.id,
            name: account.name,
            ...(account.alias !== undefined ? { alias: account.alias } : {}),
            provider: account.provider,
            type: account.type,
            priority: account.priority,
            state: deriveAccountState({
              account,
              healthState: health.state,
              inflight,
              cooldownUntil,
              circuitOpenUntil,
              nowMs: now,
            }),
            disabled: account.disabled,
            pinned: pinnedAccountName === account.name,
            inflight,
            ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
            ...(circuitOpenUntil !== undefined ? { circuitOpenUntil } : {}),
            windows: quotaToWindows(quota),
            ...(quota?.perModel !== undefined ? { perModel: quota.perModel } : {}),
            ...(quota?.credits !== undefined ? { purchasedCredits: quota.credits } : {}),
            ...(resetCredits !== undefined ? { resetCredits } : {}),
            health,
            ...(quota !== undefined ? { observedAt: quota.observedAt } : {}),
          };
        });

        const activeLogins: Array<ReloginSessionView> = [];
        for (const [sessionId, session] of reloginSessions) {
          const checked = expireReloginSession(session, now);
          if (!isSessionRetained(checked, now)) {
            reloginSessions.delete(sessionId);
            continue;
          }
          if (checked !== session) {
            reloginSessions.set(sessionId, checked);
          }
          activeLogins.push(toReloginSessionView(checked));
        }

        const snapshot: GatewaySnapshot = {
          version: 2,
          capturedAt: now,
          inflightTotal,
          accounts,
          routes,
          egressPolicy,
          settings,
          activeLogins,
          connectedEnvironments: [...connectedEnvironments.values()],
        };
        return snapshot;
      });

      const doAcquireLease: (input: LeaseAcquireInput) => Call<LeaseAcquireResult> = Effect.fn(
        "GatewayDO.doAcquireLease",
      )(function* (input: LeaseAcquireInput) {
        const now = yield* Clock.currentTimeMillis;
        sweepExpiredLeases(now);
        const [accounts, routes, healths, quotas] = yield* run(
          Effect.all([
            GatewayStore.listAccounts,
            GatewayStore.listRoutes,
            GatewayStore.listAccountHealth,
            GatewayStore.listQuotaStates,
          ]),
        );

        const matchedRoute = routes.find(
          (route) =>
            route.fromModel === input.model &&
            (input.routeKind !== undefined
              ? route.kind === input.routeKind
              : route.kind === "model"),
        );
        const targetProvider = matchedRoute?.provider ?? input.provider;
        const excluded = new Set(input.excludeAccountIds ?? []);

        const candidates = accounts
          .filter((account) => {
            if (account.provider !== targetProvider) return false;
            if (account.disabled || account.pendingLogin) return false;
            if (excluded.has(account.id)) return false;
            const health = healths.get(account.id);
            if (
              health?.state === "reauthentication_required" ||
              health?.state === "entitlement_suspended"
            ) {
              return false;
            }
            const cooldownUntil = cooldownByAccount.get(account.id);
            if (cooldownUntil !== undefined && cooldownUntil > now) return false;
            const circuitOpenUntil = circuitOpenByAccount.get(account.id);
            if (circuitOpenUntil !== undefined && circuitOpenUntil > now) return false;
            return true;
          })
          .sort((a, b) => {
            const aPinned = pinnedAccountName === a.name ? 0 : 1;
            const bPinned = pinnedAccountName === b.name ? 0 : 1;
            if (aPinned !== bPinned) return aPinned - bPinned;
            if (a.priority !== b.priority) return a.priority - b.priority;
            const aUtil = quotas.get(a.id)?.util5h ?? 0;
            const bUtil = quotas.get(b.id)?.util5h ?? 0;
            return aUtil - bUtil;
          });

        const chosen = candidates[0];
        if (!chosen) {
          return {
            ok: false as const,
            status: 503,
            errorType: "overloaded_error",
            detail: `No healthy accounts available for provider '${targetProvider}'`,
            retryAfterSec: 15,
          };
        }

        const storedCred = yield* run(GatewayStore.getCredential(chosen.id));
        if (!storedCred) {
          return {
            ok: false as const,
            status: 503,
            errorType: "authentication_error",
            detail: `Account '${chosen.name}' has no stored credential`,
          };
        }

        const decryptedText = yield* run(
          Effect.gen(function* () {
            const kek = yield* resolveKek();
            return yield* decryptCredential({
              accountId: chosen.id,
              envelope: {
                keyVersion: storedCred.keyVersion,
                iv: Base64.encode(storedCred.iv),
                ciphertext: Base64.encode(storedCred.cipherBlob),
              },
              keys: { [storedCred.keyVersion]: kek },
            });
          }),
        );
        const parsedCred = decodeStoredCredentialJson(Redacted.value(decryptedText));
        if (Option.isNone(parsedCred)) {
          return {
            ok: false as const,
            status: 500,
            errorType: "api_error",
            detail: `Stored credential payload for '${chosen.name}' is malformed`,
          };
        }

        let cred = parsedCred.value;
        if (
          cred.type === "oauth" &&
          cred.refreshToken &&
          cred.expiresAt !== undefined &&
          needsRefreshAt(cred.expiresAt, 5 * 60_000, now)
        ) {
          const refreshed = yield* refreshOAuthCredential(chosen, cred);
          if (!refreshed.ok) {
            return yield* doAcquireLease({
              ...input,
              excludeAccountIds: [...(input.excludeAccountIds ?? []), chosen.id],
            });
          }
          cred = refreshed.cred;
        }

        const leaseBytes = yield* run(
          Effect.flatMap(SecureRandom.SecureRandom, (rng) => rng.randomBytes(12)),
        );
        const leaseId = `lease_${Hex.encode(leaseBytes)}`;
        activeLeases.set(leaseId, {
          leaseId,
          accountId: chosen.id,
          provider: targetProvider,
          acquiredAt: now,
        });
        const nextInflight = (inflightByAccount.get(chosen.id) ?? 0) + 1;
        inflightByAccount.set(chosen.id, nextInflight);

        yield* broadcastDelta({
          _tag: "InflightDelta",
          accountId: chosen.id,
          inflight: nextInflight,
          inflightTotal: totalInflight(),
          updatedAt: now,
        });

        const okResult: LeaseAcquireResult = {
          ok: true,
          lease: {
            leaseId,
            credential: {
              accountId: chosen.id,
              accountName: chosen.name,
              provider: chosen.provider,
              accountType: chosen.type,
              ...(cred.accessToken !== undefined ? { accessToken: cred.accessToken } : {}),
              ...(cred.apiKey !== undefined ? { apiKey: cred.apiKey } : {}),
              ...(cred.accountUuid !== undefined ? { accountUuid: cred.accountUuid } : {}),
              ...(cred.accountId !== undefined
                ? { accountExtId: cred.accountId }
                : storedCred.accountExtId !== undefined
                  ? { accountExtId: storedCred.accountExtId }
                  : {}),
              ...(cred.projectId !== undefined ? { projectId: cred.projectId } : {}),
            },
            ...(matchedRoute
              ? {
                  route: {
                    provider: matchedRoute.provider,
                    targetModel: matchedRoute.toModel,
                    routeKind: matchedRoute.kind,
                    ...(matchedRoute.pricing ? { pricing: matchedRoute.pricing } : {}),
                  },
                }
              : {}),
          },
        };
        return okResult;
      });

      const releaseLease = Effect.fn("GatewayDO.releaseLease")(function* (
        leaseId: string,
        accountId: string,
        nowMs: number,
      ) {
        if (!activeLeases.delete(leaseId)) return;
        const nextInflight = Math.max(0, (inflightByAccount.get(accountId) ?? 0) - 1);
        inflightByAccount.set(accountId, nextInflight);
        yield* broadcastDelta({
          _tag: "InflightDelta",
          accountId,
          inflight: nextInflight,
          inflightTotal: totalInflight(),
          updatedAt: nowMs,
        });
      });

      const runBackupSnapshot = Effect.fn("GatewayDO.runBackupSnapshot")(function* (
        reason: BackupSnapshotReason = "manual",
      ) {
        const now = yield* Clock.currentTimeMillis;
        const currentSettings = yield* run(GatewayStore.getIrisSettings(now));
        const exported = yield* run(exportGatewaySnapshot({ reason }));
        yield* backupsBucket.put("snapshots/latest.bin", exported.bytes).pipe(Effect.orDie);
        yield* backupsBucket.put(exported.manifest.key, exported.bytes).pipe(Effect.orDie);
        lastBackupAt = now;
        yield* run(
          GatewayStore.recordBackupManifest(
            exported.manifest,
            currentSettings.backups.retentionCount,
          ),
        );
        if (currentSettings.backups.dailySnapshotEnabled) {
          yield* Effect.tryPromise({
            try: () => state.raw.storage.setAlarm(now + BACKUP_ALARM_INTERVAL_MS),
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }
        return exported.manifest;
      });

      return {
        getSnapshot: buildSnapshot,

        getEgressPolicy: Effect.fn("GatewayDO.getEgressPolicy")(function* () {
          const now = yield* Clock.currentTimeMillis;
          return yield* run(GatewayStore.getEgressPolicy(now));
        }),

        setEgressMode: Effect.fn("GatewayDO.setEgressMode")(function* (
          provider: ProviderId,
          mode: EgressMode,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const current = yield* run(GatewayStore.getEgressPolicy(now));
          const updated: EgressPolicy = {
            ...current,
            providers: {
              ...current.providers,
              [provider]: mode,
            },
            updatedAt: now,
          };
          yield* run(GatewayStore.putEgressPolicy(updated));
          return updated;
        }),

        upsertAccount: Effect.fn("GatewayDO.upsertAccount")(function* (
          account: GatewayStore.StoredAccount,
        ) {
          const retired = yield* run(GatewayStore.isAccountRetired(account.id));
          if (retired) return;
          yield* run(GatewayStore.upsertAccount(account));
        }),

        pinAccount: Effect.fn("GatewayDO.pinAccount")((accountName: string | null) =>
          Effect.sync(() => {
            pinnedAccountName = accountName;
            return { pinnedAccount: pinnedAccountName };
          }),
        ),

        setAccountDisabled: Effect.fn("GatewayDO.setAccountDisabled")(function* (
          accountName: string,
          disabled: boolean,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const accountId = yield* run(GatewayStore.setAccountDisabled(accountName, disabled, now));
          if (accountId !== null) {
            yield* broadcastDelta({
              _tag: "AccountStateChanged",
              accountId,
              state: disabled ? "paused" : "ready",
              disabled,
              pinned: pinnedAccountName === accountName,
              health: { state: "ok" },
              updatedAt: now,
            });
          }
          return { accountName, disabled };
        }),

        upsertRoute: Effect.fn("GatewayDO.upsertRoute")(function* (route: Route) {
          yield* run(GatewayStore.upsertRoute(route));
          yield* broadcastDelta({ _tag: "RouteUpserted", route });
          return route;
        }),

        deleteRoute: Effect.fn("GatewayDO.deleteRoute")(function* (
          kind: RouteKind,
          fromModel: string,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const deleted = yield* run(GatewayStore.deleteRoute(kind, fromModel));
          if (deleted) {
            yield* broadcastDelta({
              _tag: "RouteDeleted",
              kind,
              fromModel,
              deletedAt: now,
            });
          }
          return { deleted };
        }),

        notifyEnvironmentPresence: Effect.fn("GatewayDO.notifyEnvironmentPresence")(function* (
          environment: ConnectedEnvironmentView,
        ) {
          connectedEnvironments.set(environment.environmentId, environment);
          yield* broadcastDelta({
            _tag: "EnvironmentPresenceChanged",
            environment,
          });
        }),

        acquireLease: doAcquireLease,

        failAndReacquireLease: Effect.fn("GatewayDO.failAndReacquireLease")(function* (
          failure: LeaseFailureInput,
          nextInput: LeaseAcquireInput,
        ) {
          const now = yield* Clock.currentTimeMillis;
          yield* releaseLease(failure.leaseId, failure.accountId, now);

          if (failure.reason === "rate_limit" || failure.reason === "quota_rejected") {
            const cooldownUntil = now + (failure.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
            cooldownByAccount.set(failure.accountId, cooldownUntil);
          } else if (failure.reason === "auth_error") {
            yield* run(
              GatewayStore.upsertAccountHealth(
                failure.accountId,
                {
                  state: "reauthentication_required",
                  ...(failure.detail ? { message: failure.detail } : {}),
                  detectedAt: now,
                },
                now,
              ),
            );
          }

          return yield* doAcquireLease({
            ...nextInput,
            excludeAccountIds: [...(nextInput.excludeAccountIds ?? []), failure.accountId],
          });
        }),

        completeLease: Effect.fn("GatewayDO.completeLease")(function* (
          input: LeaseCompletionInput,
        ) {
          const now = yield* Clock.currentTimeMillis;
          yield* releaseLease(input.leaseId, input.accountId, now);

          if (input.quota) {
            const quotaRow: GatewayStore.StoredQuotaState = {
              accountId: input.accountId,
              ...(input.quota.has5h ? { util5h: input.quota.util5h } : {}),
              has5h: input.quota.has5h,
              ...(input.quota.reset5hMs !== undefined ? { reset5h: input.quota.reset5hMs } : {}),
              ...(input.quota.has7d ? { util7d: input.quota.util7d } : {}),
              has7d: input.quota.has7d,
              ...(input.quota.reset7dMs !== undefined ? { reset7d: input.quota.reset7dMs } : {}),
              observedAt: now,
            };
            yield* run(GatewayStore.upsertQuotaState(quotaRow));
            yield* broadcastDelta({
              _tag: "AccountQuotaPatched",
              accountId: input.accountId,
              windows: quotaToWindows(quotaRow),
              observedAt: now,
            });
          }

          if (input.costUsd !== undefined && input.costUsd > 0) {
            const windowKey = "current";
            const totalSpend = yield* run(
              GatewayStore.addWindowSpend({
                provider: input.provider,
                accountId: input.accountId,
                windowKey,
                deltaUsd: input.costUsd,
                updatedAt: now,
              }),
            );
            yield* broadcastDelta({
              _tag: "SpendUpdated",
              accountId: input.accountId,
              provider: input.provider,
              spend: { windowKey, spendUsd: totalSpend },
              updatedAt: now,
            });
          }
        }),

        createBackupSnapshot: Effect.fn("GatewayDO.createBackupSnapshot")(function* (
          reason: BackupSnapshotReason = "manual",
        ) {
          return yield* runBackupSnapshot(reason);
        }),

        listBackupSnapshots: Effect.fn("GatewayDO.listBackupSnapshots")(function* () {
          return yield* run(GatewayStore.listBackupManifests);
        }),

        restoreBackupSnapshot: Effect.fn("GatewayDO.restoreBackupSnapshot")(function* (
          key?: string,
        ) {
          const objectKey = key && key.trim().length > 0 ? key.trim() : "snapshots/latest.bin";
          const object = yield* backupsBucket.get(objectKey).pipe(Effect.orDie);
          if (!object) {
            return {
              ok: false as const,
              code: "not_found",
              detail: `Backup object '${objectKey}' not found in R2`,
            };
          }
          const rawBytes = new Uint8Array(yield* object.arrayBuffer().pipe(Effect.orDie));
          const verified = yield* verifyAndDecodeBackupSnapshot(rawBytes).pipe(
            Effect.provide(layerBase),
            Effect.result,
          );
          if (Result.isFailure(verified)) {
            return {
              ok: false as const,
              code: "invalid_argument",
              detail: verified.failure.message,
            };
          }

          // Always snapshot current state first so the restore can be undone.
          const preRestoreSnapshot = yield* runBackupSnapshot("pre_restore");
          const priorManifests = yield* run(GatewayStore.listBackupManifests);
          const restored = yield* run(restoreGatewaySnapshot(rawBytes));
          const now = yield* Clock.currentTimeMillis;
          const restoredSettings = yield* run(GatewayStore.getIrisSettings(now));
          for (const manifest of [...priorManifests].reverse()) {
            yield* run(
              GatewayStore.recordBackupManifest(manifest, restoredSettings.backups.retentionCount),
            );
          }
          yield* broadcastDelta({ _tag: "SettingsUpdated", settings: restoredSettings });
          const result: BackupRestoreResult = {
            restoredKey: objectKey,
            preRestoreSnapshot,
            ...restored,
          };
          return { ok: true as const, restored: result };
        }),

        getSettings: Effect.fn("GatewayDO.getSettings")(function* () {
          const now = yield* Clock.currentTimeMillis;
          return yield* run(GatewayStore.getIrisSettings(now));
        }),

        updateSettings: Effect.fn("GatewayDO.updateSettings")(function* (patch: IrisSettingsPatch) {
          const now = yield* Clock.currentTimeMillis;
          const current = yield* run(GatewayStore.getIrisSettings(now));
          const next: IrisSettings = {
            display: {
              miniLayout: patch.display?.miniLayout ?? current.display.miniLayout,
              quotaBarAmberPercent:
                patch.display?.quotaBarAmberPercent ?? current.display.quotaBarAmberPercent,
              quotaBarRedPercent:
                patch.display?.quotaBarRedPercent ?? current.display.quotaBarRedPercent,
              showListPriceEquivalents:
                patch.display?.showListPriceEquivalents ?? current.display.showListPriceEquivalents,
            },
            rotation: {
              moveOffThresholdPercent:
                patch.rotation?.moveOffThresholdPercent ?? current.rotation.moveOffThresholdPercent,
              probeIntervalSec:
                patch.rotation?.probeIntervalSec ?? current.rotation.probeIntervalSec,
              autoRedeemResetCredits:
                patch.rotation?.autoRedeemResetCredits ?? current.rotation.autoRedeemResetCredits,
            },
            backups: {
              dailySnapshotEnabled:
                patch.backups?.dailySnapshotEnabled ?? current.backups.dailySnapshotEnabled,
              retentionCount: patch.backups?.retentionCount ?? current.backups.retentionCount,
            },
            updatedAt: now,
          };

          if (
            next.display.quotaBarAmberPercent < 0 ||
            next.display.quotaBarRedPercent > 100 ||
            next.display.quotaBarAmberPercent >= next.display.quotaBarRedPercent
          ) {
            return {
              ok: false as const,
              code: "invalid_argument",
              detail: "Quota bar thresholds must satisfy 0 <= amber < red <= 100",
            };
          }
          if (
            next.rotation.moveOffThresholdPercent < 1 ||
            next.rotation.moveOffThresholdPercent > 100
          ) {
            return {
              ok: false as const,
              code: "invalid_argument",
              detail: "Move-off threshold must be between 1 and 100 percent",
            };
          }
          if (next.rotation.probeIntervalSec < 10 || next.rotation.probeIntervalSec > 3600) {
            return {
              ok: false as const,
              code: "invalid_argument",
              detail: "Probe interval must be between 10 and 3600 seconds",
            };
          }
          if (next.backups.retentionCount < 1 || next.backups.retentionCount > 100) {
            return {
              ok: false as const,
              code: "invalid_argument",
              detail: "Backup retention count must be between 1 and 100",
            };
          }

          yield* run(GatewayStore.putIrisSettings(next));
          yield* broadcastDelta({ _tag: "SettingsUpdated", settings: next });
          return { ok: true as const, settings: next };
        }),

        redeemResetCredit: Effect.fn("GatewayDO.redeemResetCredit")(function* (input: {
          readonly requestId: string;
          readonly accountName: string;
          readonly creditKind: "weekly" | "fable";
        }) {
          const now = yield* Clock.currentTimeMillis;
          const [accounts, resetCreditsMap] = yield* run(
            Effect.all([GatewayStore.listAccounts, GatewayStore.listResetCredits]),
          );
          const account = accounts.find((a) => a.name === input.accountName);
          if (!account) {
            return {
              ok: false as const,
              code: "not_found",
              detail: `Account '${input.accountName}' not found`,
            };
          }
          const current = resetCreditsMap.get(account.id);
          const available =
            input.creditKind === "fable" ? (current?.fable ?? 0) : (current?.usableNow ?? 0);
          if (!current || available <= 0) {
            return {
              ok: false as const,
              code: "conflict",
              detail: `No redeemable ${input.creditKind} reset credits available for '${account.name}'`,
            };
          }

          const updated = {
            ...current,
            weekly:
              input.creditKind === "weekly" ? Math.max(0, current.weekly - 1) : current.weekly,
            usableNow:
              input.creditKind === "weekly"
                ? Math.max(0, current.usableNow - 1)
                : current.usableNow,
            fable: input.creditKind === "fable" ? Math.max(0, current.fable - 1) : current.fable,
            checkedAt: now,
          };
          yield* run(GatewayStore.upsertResetCredits(account.id, updated, now));
          yield* broadcastDelta({
            _tag: "ResetCreditSettled",
            requestId: input.requestId,
            accountId: account.id,
            creditKind: input.creditKind,
            succeeded: true,
            resetCredits: updated,
            settledAt: now,
          });
          return { ok: true as const, accepted: true, requestId: input.requestId };
        }),

        startRelogin: Effect.fn("GatewayDO.startRelogin")(function* (input: {
          readonly accountName: string;
          readonly method?: ReloginMethod;
        }) {
          const now = yield* Clock.currentTimeMillis;
          const accounts = yield* run(GatewayStore.listAccounts);
          const account = accounts.find((a) => a.name === input.accountName);
          if (!account) {
            return {
              ok: false as const,
              code: "account_not_found",
              detail: `Account '${input.accountName}' not found`,
            };
          }
          if (account.type !== "oauth") {
            return {
              ok: false as const,
              code: "wrong_mode",
              detail: `Account '${account.name}' uses API key authentication`,
            };
          }

          const method = input.method ?? defaultMethodForProvider(account.provider);
          const sessionId = yield* run(generateSessionId());

          let session: ReloginSession;
          if (method === "device" || account.provider === "openai_codex") {
            const deviceRes = yield* requestOpenAIDeviceCode().pipe(
              Effect.provide(layerEgress),
              Effect.result,
            );
            if (Result.isFailure(deviceRes)) {
              return {
                ok: false as const,
                code: "provider_unavailable",
                detail: deviceRes.failure.message,
              };
            }
            session = startDeviceRelogin({
              sessionId,
              accountName: account.name,
              provider: account.provider,
              verificationUri: deviceRes.success.verificationUrl,
              userCode: deviceRes.success.userCode,
              deviceAuthId: deviceRes.success.deviceAuthId,
              pollIntervalMs: deviceRes.success.intervalMs,
              nowMs: now,
            });
          } else {
            const [pkce, oauthState] = yield* run(
              Effect.all([generatePkce(), generateOAuthState()]),
            );
            const authorizeUrl =
              account.provider === "antigravity"
                ? buildAntigravityAuthorizeUrl({ state: oauthState, challenge: pkce.challenge })
                : buildAnthropicAuthorizeUrl({ state: oauthState, challenge: pkce.challenge });
            session = startPasteRelogin({
              sessionId,
              accountName: account.name,
              provider: account.provider,
              authorizeUrl,
              state: oauthState,
              pkceVerifier: pkce.verifier,
              pkceChallenge: pkce.challenge,
              nowMs: now,
            });
          }

          reloginSessions.set(sessionId, session);
          const view = toReloginSessionView(session);
          yield* broadcastDelta({ _tag: "LoginSessionUpdated", session: view });
          return { ok: true as const, session: view };
        }),

        submitReloginCode: Effect.fn("GatewayDO.submitReloginCode")(function* (input: {
          readonly sessionId: string;
          readonly codeOrUrl: string;
        }) {
          const now = yield* Clock.currentTimeMillis;
          const existing = reloginSessions.get(input.sessionId);
          if (!existing) {
            return {
              ok: false as const,
              code: "session_not_found",
              detail: "login session not found or expired",
            };
          }

          const submitted = submitPasteCode(existing, input.codeOrUrl, now);
          reloginSessions.set(input.sessionId, submitted.session);
          if (!submitted.ok) {
            yield* broadcastDelta({
              _tag: "LoginSessionUpdated",
              session: toReloginSessionView(submitted.session),
            });
            return {
              ok: false as const,
              code: submitted.error.code,
              detail: submitted.error.detail,
            };
          }

          const exchangeRes =
            submitted.session.provider === "antigravity"
              ? yield* exchangeAntigravityCode({
                  code: submitted.code,
                  verifier: submitted.pkceVerifier,
                }).pipe(Effect.provide(layerEgress), Effect.result)
              : yield* exchangeAnthropicCode({
                  code: submitted.code,
                  state: submitted.state,
                  verifier: submitted.pkceVerifier,
                }).pipe(Effect.provide(layerEgress), Effect.result);

          if (Result.isFailure(exchangeRes)) {
            const reopened = reopenPasteSession(submitted.session, {
              kind: "bad_code",
              nowMs: now,
            });
            reloginSessions.set(input.sessionId, reopened);
            yield* broadcastDelta({
              _tag: "LoginSessionUpdated",
              session: toReloginSessionView(reopened),
            });
            return {
              ok: false as const,
              code: "exchange_failed",
              detail: exchangeRes.failure.message,
            };
          }

          const mismatch = checkIdentityMatch({
            accountName: submitted.session.accountName,
            provider: submitted.session.provider,
            expected: submitted.session.expectedIdentity,
            actual: exchangeRes.success.identity,
          });
          if (mismatch) {
            const failed: ReloginSession = {
              ...submitted.session,
              status: "failed",
              errorCode: mismatch.code,
              error: mismatch.detail,
              updatedAt: now,
              endedAt: now,
            };
            reloginSessions.set(input.sessionId, failed);
            yield* broadcastDelta({
              _tag: "LoginSessionUpdated",
              session: toReloginSessionView(failed),
            });
            return { ok: false as const, code: mismatch.code, detail: mismatch.detail };
          }

          const accounts = yield* run(GatewayStore.listAccounts);
          const account = accounts.find((a) => a.name === submitted.session.accountName);
          if (!account) {
            return {
              ok: false as const,
              code: "account_not_found",
              detail: `Account '${submitted.session.accountName}' no longer exists`,
            };
          }

          yield* persistOAuthToken({
            account,
            token: exchangeRes.success,
            nowMs: now,
          });
          if (account.pendingLogin) {
            yield* run(
              GatewayStore.upsertAccount({ ...account, pendingLogin: false, updatedAt: now }),
            );
          }

          const succeeded: ReloginSession = {
            ...submitted.session,
            status: "succeeded",
            updatedAt: now,
            endedAt: now,
          };
          reloginSessions.set(input.sessionId, succeeded);
          const view = toReloginSessionView(succeeded);
          yield* broadcastDelta({ _tag: "LoginSessionUpdated", session: view });
          yield* broadcastDelta({
            _tag: "AccountStateChanged",
            accountId: account.id,
            state: account.disabled ? "paused" : "ready",
            disabled: account.disabled,
            pinned: pinnedAccountName === account.name,
            health: { state: "ok" },
            updatedAt: now,
          });
          yield* runBackupSnapshot();
          return { ok: true as const, session: view };
        }),

        pollReloginDevice: Effect.fn("GatewayDO.pollReloginDevice")(function* (input: {
          readonly sessionId: string;
        }) {
          const now = yield* Clock.currentTimeMillis;
          const existing = reloginSessions.get(input.sessionId);
          if (!existing || !existing.deviceAuthId || !existing.userCode) {
            return {
              ok: false as const,
              code: "session_not_found",
              detail: "device login session not found or expired",
            };
          }

          const pollRes = yield* pollOpenAIDeviceCode({
            deviceAuthId: existing.deviceAuthId,
            userCode: existing.userCode,
          }).pipe(Effect.provide(layerEgress), Effect.result);

          if (Result.isFailure(pollRes)) {
            const err = pollRes.failure;
            const outcome =
              err._tag === "OpenAIDevicePendingError"
                ? ({ kind: "pending" } as const)
                : err._tag === "OpenAIDeviceStatusError" && err.isFinal
                  ? ({ kind: "denied", detail: err.message } as const)
                  : ({ kind: "transient_error" } as const);
            const transition = applyDevicePollOutcome(existing, outcome, now);
            reloginSessions.set(input.sessionId, transition.session);
            const view = toReloginSessionView(transition.session);
            if (transition.action === "stop") {
              yield* broadcastDelta({ _tag: "LoginSessionUpdated", session: view });
            }
            return { ok: true as const, session: view };
          }

          const transition = applyDevicePollOutcome(existing, { kind: "approved" }, now);
          reloginSessions.set(input.sessionId, transition.session);
          if (transition.action !== "exchange") {
            return { ok: true as const, session: toReloginSessionView(transition.session) };
          }

          const grantRes = yield* exchangeOpenAIDeviceGrant(pollRes.success).pipe(
            Effect.provide(layerEgress),
            Effect.result,
          );
          if (Result.isFailure(grantRes)) {
            const failed: ReloginSession = {
              ...transition.session,
              status: "failed",
              errorCode: "exchange_failed",
              error: grantRes.failure.message,
              updatedAt: now,
              endedAt: now,
            };
            reloginSessions.set(input.sessionId, failed);
            const view = toReloginSessionView(failed);
            yield* broadcastDelta({ _tag: "LoginSessionUpdated", session: view });
            return {
              ok: false as const,
              code: "exchange_failed",
              detail: grantRes.failure.message,
            };
          }

          const accounts = yield* run(GatewayStore.listAccounts);
          const account = accounts.find((a) => a.name === existing.accountName);
          if (!account) {
            return {
              ok: false as const,
              code: "account_not_found",
              detail: `Account '${existing.accountName}' no longer exists`,
            };
          }

          yield* persistOAuthToken({
            account,
            token: grantRes.success,
            nowMs: now,
          });
          if (account.pendingLogin) {
            yield* run(
              GatewayStore.upsertAccount({ ...account, pendingLogin: false, updatedAt: now }),
            );
          }

          const succeeded: ReloginSession = {
            ...transition.session,
            status: "succeeded",
            updatedAt: now,
            endedAt: now,
          };
          reloginSessions.set(input.sessionId, succeeded);
          const view = toReloginSessionView(succeeded);
          yield* broadcastDelta({ _tag: "LoginSessionUpdated", session: view });
          yield* broadcastDelta({
            _tag: "AccountStateChanged",
            accountId: account.id,
            state: account.disabled ? "paused" : "ready",
            disabled: account.disabled,
            pinned: pinnedAccountName === account.name,
            health: { state: "ok" },
            updatedAt: now,
          });
          yield* runBackupSnapshot();
          return { ok: true as const, session: view };
        }),

        cancelRelogin: Effect.fn("GatewayDO.cancelRelogin")(function* (input: {
          readonly sessionId: string;
        }) {
          const now = yield* Clock.currentTimeMillis;
          const existing = reloginSessions.get(input.sessionId);
          if (!existing) {
            return {
              ok: false as const,
              code: "session_not_found",
              detail: "login session not found or expired",
            };
          }
          const cancelled = cancelReloginSession(existing, now);
          reloginSessions.set(input.sessionId, cancelled.session);
          const view = toReloginSessionView(cancelled.session);
          yield* broadcastDelta({ _tag: "LoginSessionUpdated", session: view });
          if (!cancelled.ok) {
            return {
              ok: false as const,
              code: cancelled.error.code,
              detail: cancelled.error.detail,
            };
          }
          return { ok: true as const, session: view };
        }),

        previewLegacyImport: Effect.fn("GatewayDO.previewLegacyImport")(function* (input: {
          readonly configJson: string;
          readonly stateJson?: string;
        }) {
          const previewRes = yield* previewLegacyModelProxy({
            configJson: input.configJson,
            ...(input.stateJson !== undefined ? { stateJson: input.stateJson } : {}),
          }).pipe(Effect.provide(layerBase), Effect.result);
          if (Result.isFailure(previewRes)) {
            return {
              ok: false as const,
              code: "invalid_argument",
              detail: previewRes.failure.message,
            };
          }
          return { ok: true as const, preview: previewRes.success };
        }),

        importLegacyState: Effect.fn("GatewayDO.importLegacyState")(function* (input: {
          readonly configJson: string;
          readonly stateJson?: string;
        }) {
          const existingAccounts = yield* run(GatewayStore.listAccounts);
          const preImportSnapshot =
            existingAccounts.length > 0 ? yield* runBackupSnapshot("pre_import") : undefined;
          const report = yield* run(
            Effect.gen(function* () {
              const kek = yield* resolveKek();
              return yield* importLegacyModelProxy({
                configJson: input.configJson,
                ...(input.stateJson !== undefined ? { stateJson: input.stateJson } : {}),
                encryptionKey: kek,
                keyVersion: 1,
              });
            }),
          );
          yield* runBackupSnapshot("manual");
          const result: LegacyImportResult = {
            ...report,
            ...(preImportSnapshot !== undefined ? { preImportSnapshot } : {}),
          };
          return result;
        }),

        fetch: Effect.gen(function* () {
          const [response, socket] = yield* Cloudflare.upgrade();
          const snapshot = yield* buildSnapshot();
          yield* socket.send(encodeJsonUnknown({ _tag: "Snapshot", snapshot })).pipe(Effect.ignore);
          return response;
        }),

        alarm: Effect.fn("GatewayDO.alarm")(function* () {
          const now = yield* Clock.currentTimeMillis;
          for (const [sessionId, session] of reloginSessions) {
            const checked = expireReloginSession(session, now);
            if (!isSessionRetained(checked, now)) {
              reloginSessions.delete(sessionId);
            } else {
              reloginSessions.set(sessionId, checked);
            }
          }
          const settings = yield* run(GatewayStore.getIrisSettings(now));
          if (settings.backups.dailySnapshotEnabled) {
            if (now - lastBackupAt >= BACKUP_ALARM_INTERVAL_MS) {
              yield* runBackupSnapshot("scheduled").pipe(Effect.ignore);
            } else {
              yield* Effect.tryPromise({
                try: () => state.raw.storage.setAlarm(now + BACKUP_ALARM_INTERVAL_MS),
                catch: () => undefined,
              }).pipe(Effect.ignore);
            }
          }
        }),
      };
    });
  }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
);
