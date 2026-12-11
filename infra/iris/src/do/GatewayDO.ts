import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type { BackupSnapshotManifest } from "@lathe/iris-contract/backup";
import type { ConnectedEnvironmentView } from "@lathe/iris-contract/connect";
import type { GatewayDelta } from "@lathe/iris-contract/events";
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
  parseCredentialKey,
} from "@lathe/iris-core/crypto";
import type * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  exportGatewaySnapshot,
  importLegacyModelProxy,
  type LegacyImportReport,
} from "../backup/index.ts";
import { needsRefreshAt } from "../oauth/index.ts";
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
const decodeStoredCredentialJson = Schema.decodeUnknownOption(StoredCredentialJsonSchema);

const LEASE_TTL_MS = 10 * 60_000;
const DEFAULT_COOLDOWN_MS = 60_000;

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
    readonly createBackupSnapshot: () => Call<BackupSnapshotManifest>;
    readonly listBackupSnapshots: () => Call<ReadonlyArray<BackupSnapshotManifest>>;
    readonly importLegacyState: (input: {
      readonly configJson: string;
      readonly stateJson?: string;
    }) => Call<LegacyImportReport>;
    readonly fetch: Cloudflare.DurableObjectShape["fetch"];
  }
>()("GatewayDO") {}

export const layer = GatewayDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const backupsBucket = yield* Cloudflare.R2.ReadWriteBucket(yield* IrisBackupsBucket);
    const kekConfig = yield* Config.option(Config.Redacted("IRIS_CREDENTIAL_KEK")).pipe(
      Effect.orDie,
    );

    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provide(Layer.mergeAll(layerSql, CredentialCryptoLayer, Digest.layerWebCrypto)),
          Effect.orDie,
        );
      yield* run(GatewayStore.migrate);

      let pinnedAccountName: string | null = null;
      const activeLeases = new Map<string, ActiveLease>();
      const inflightByAccount = new Map<string, number>();
      const cooldownByAccount = new Map<string, number>();
      const circuitOpenByAccount = new Map<string, number>();
      const connectedEnvironments = new Map<string, ConnectedEnvironmentView>();
      const backupManifests: Array<BackupSnapshotManifest> = [];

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
        const [storedAccounts, quotas, healths, resetCreditsMap, routes, egressPolicy] = yield* run(
          Effect.all([
            GatewayStore.listAccounts,
            GatewayStore.listQuotaStates,
            GatewayStore.listAccountHealth,
            GatewayStore.listResetCredits,
            GatewayStore.listRoutes,
            GatewayStore.getEgressPolicy(now),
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

        const snapshot: GatewaySnapshot = {
          version: 2,
          capturedAt: now,
          inflightTotal,
          accounts,
          routes,
          egressPolicy,
          activeLogins: [],
          connectedEnvironments: [...connectedEnvironments.values()],
        };
        return snapshot;
      });

      const doAcquireLease = Effect.fn("GatewayDO.doAcquireLease")(function* (
        input: LeaseAcquireInput,
      ) {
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

        const cred = parsedCred.value;
        if (
          cred.type === "oauth" &&
          cred.expiresAt !== undefined &&
          needsRefreshAt(cred.expiresAt, 5 * 60_000, now)
        ) {
          yield* Effect.logDebug("Leased OAuth credential nearing expiry", {
            accountId: chosen.id,
            provider: chosen.provider,
          });
        }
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

      const runBackupSnapshot = Effect.fn("GatewayDO.runBackupSnapshot")(function* () {
        const exported = yield* run(exportGatewaySnapshot());
        yield* backupsBucket.put("snapshots/latest.bin", exported.bytes).pipe(Effect.orDie);
        yield* backupsBucket.put(exported.manifest.key, exported.bytes).pipe(Effect.orDie);
        backupManifests.unshift(exported.manifest);
        if (backupManifests.length > 50) backupManifests.length = 50;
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

        createBackupSnapshot: runBackupSnapshot,

        listBackupSnapshots: Effect.fn("GatewayDO.listBackupSnapshots")(() =>
          Effect.succeed(backupManifests),
        ),

        importLegacyState: Effect.fn("GatewayDO.importLegacyState")(function* (input: {
          readonly configJson: string;
          readonly stateJson?: string;
        }) {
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
          yield* runBackupSnapshot();
          return report;
        }),

        fetch: Effect.gen(function* () {
          const [response, socket] = yield* Cloudflare.upgrade();
          const snapshot = yield* buildSnapshot();
          yield* socket.send(encodeJsonUnknown({ _tag: "Snapshot", snapshot })).pipe(Effect.ignore);
          return response;
        }),
      };
    });
  }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
);
