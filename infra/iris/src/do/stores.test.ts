import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@lathe/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";

import * as ConnectStore from "./ConnectStore.ts";
import * as GatewayStore from "./GatewayStore.ts";
import * as LogStore from "./LogStore.ts";

const TS = 1_765_465_200_000;

const withSqlite = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("@lathe/iris DO SQLite stores", () => {
  it.effect(
    "persists accounts, encrypted credentials, quota, routes, spend, and retirement in GatewayStore",
    () =>
      withSqlite(
        Effect.gen(function* () {
          yield* GatewayStore.migrate;

          yield* GatewayStore.upsertAccount({
            id: "acc-1",
            name: "claude-1",
            provider: "anthropic",
            type: "oauth",
            priority: 1,
            disabled: false,
            pendingLogin: false,
            createdAt: TS,
            updatedAt: TS,
          });
          yield* GatewayStore.putCredential({
            accountId: "acc-1",
            cipherBlob: new Uint8Array([1, 2, 3, 4]),
            iv: new Uint8Array([9, 8, 7, 6]),
            keyVersion: 1,
            fingerprint: "fp-abc",
            expiresAt: TS + 3_600_000,
            updatedAt: TS,
          });
          yield* GatewayStore.upsertQuotaState({
            accountId: "acc-1",
            util5h: 0.35,
            has5h: true,
            reset5h: TS + 18_000_000,
            util7d: 0.12,
            has7d: true,
            reset7d: TS + 604_800_000,
            observedAt: TS,
          });
          yield* GatewayStore.upsertRoute({
            kind: "codex",
            fromModel: "gpt-5.4",
            toModel: "openai/gpt-5.4",
            provider: "openrouter",
            pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
            updatedAt: TS,
          });
          yield* GatewayStore.addWindowSpend({
            provider: "openrouter",
            accountId: "or-1",
            windowKey: "2026-12-11",
            deltaUsd: 1.25,
            updatedAt: TS,
          });
          yield* GatewayStore.addWindowSpend({
            provider: "openrouter",
            accountId: "or-1",
            windowKey: "2026-12-11",
            deltaUsd: 0.75,
            updatedAt: TS + 1_000,
          });

          const accounts = yield* GatewayStore.listAccounts;
          expect(accounts).toHaveLength(1);
          expect(accounts[0]?.name).toBe("claude-1");

          const cred = yield* GatewayStore.getCredential("acc-1");
          expect(cred?.fingerprint).toBe("fp-abc");
          expect(cred?.keyVersion).toBe(1);

          const quotas = yield* GatewayStore.listQuotaStates;
          expect(quotas.get("acc-1")?.util5h).toBe(0.35);

          const routes = yield* GatewayStore.listRoutes;
          expect(routes).toHaveLength(1);
          expect(routes[0]?.pricing?.inputPerMillionUsd).toBe(2.5);

          const spend = yield* GatewayStore.getProviderWindowSpend("openrouter", "2026-12-11");
          expect(spend).toBeCloseTo(2.0);

          const policy = yield* GatewayStore.getEgressPolicy(TS);
          expect(policy.providers.openai_codex).toBe("fly-relay");
          yield* GatewayStore.putEgressPolicy({
            ...policy,
            providers: { ...policy.providers, openrouter: "fly-relay" },
            updatedAt: TS + 5_000,
          });
          expect((yield* GatewayStore.getEgressPolicy(TS + 5_000)).providers.openrouter).toBe(
            "fly-relay",
          );

          yield* GatewayStore.retireAccount("acc-1", TS + 10_000);
          expect(yield* GatewayStore.isAccountRetired("acc-1")).toBe(true);
          expect(yield* GatewayStore.listAccounts).toHaveLength(0);
        }),
      ),
  );

  it.effect(
    "updates requests and spend_rollups_hourly atomically in LogStore and prunes raw rows",
    () =>
      withSqlite(
        Effect.gen(function* () {
          yield* LogStore.migrate;

          yield* LogStore.appendRequest({
            id: "req-1",
            timestampMs: TS,
            kind: "messages",
            provider: "anthropic",
            model: "claude-opus-4-6",
            account: "claude-1",
            accountType: "oauth",
            identity: "zeus",
            traceId: "trace-1",
            status: 200,
            latencyMs: 850,
            ttftMs: 120,
            inputTokens: 10_000,
            outputTokens: 2_000,
            cacheReadTokens: 5_000,
            cacheCreationTokens: 1_000,
            costUsd: 0.42,
          });
          yield* LogStore.appendRequest({
            id: "req-2",
            timestampMs: TS + 60_000,
            kind: "messages",
            provider: "anthropic",
            model: "claude-opus-4-6",
            account: "claude-1",
            accountType: "oauth",
            identity: "zeus",
            status: 500,
            latencyMs: 300,
            inputTokens: 500,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            error: "upstream_error",
          });

          expect(yield* LogStore.countRequests).toBe(2);
          const recentErrors = yield* LogStore.listRecentRequests({ errorsOnly: true });
          expect(recentErrors).toHaveLength(1);
          expect(recentErrors[0]?.id).toBe("req-2");

          const rollup = yield* LogStore.querySpendRollups({
            fromMs: TS - 3_600_000,
            toMs: TS + 3_600_000,
            groupBy: "provider",
            bucket: "hour",
          });
          expect(rollup.rows).toHaveLength(1);
          expect(rollup.totals.reqCount).toBe(2);
          expect(rollup.totals.errCount).toBe(1);
          expect(rollup.totals.costUnknownCount).toBe(1);
          expect(rollup.totals.costUsd).toBeCloseTo(0.42);

          const pruned = yield* LogStore.pruneOlderThan(TS + 120_000);
          expect(pruned).toBe(2);
          expect(yield* LogStore.countRequests).toBe(0);
          // Hourly spend rollups survive raw request retention pruning.
          const postPruneRollup = yield* LogStore.querySpendRollups({
            fromMs: TS - 3_600_000,
            toMs: TS + 3_600_000,
            groupBy: "identity",
          });
          expect(postPruneRollup.totals.reqCount).toBe(2);

          // Idempotent historical rollup import adds once and skips duplicate batchId.
          const firstBatch = yield* LogStore.importSpendRollupsBatch({
            batchId: "legacy-batch-1",
            importedAtMs: TS + 200_000,
            rows: [
              {
                hourMs: Math.floor(TS / 3_600_000) * 3_600_000,
                kind: "messages",
                provider: "anthropic",
                model: "claude-opus-4-6",
                account: "claude-1",
                accountType: "oauth",
                identity: "zeus",
                reqCount: 10,
                errCount: 0,
                inputTokens: 50_000,
                outputTokens: 5_000,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
                costUsd: 1.5,
                costUnknownCount: 0,
                questions: 0,
              },
            ],
          });
          expect(firstBatch).toEqual({
            batchId: "legacy-batch-1",
            applied: true,
            rowsUpserted: 1,
          });
          const dupBatch = yield* LogStore.importSpendRollupsBatch({
            batchId: "legacy-batch-1",
            importedAtMs: TS + 201_000,
            rows: [
              {
                hourMs: Math.floor(TS / 3_600_000) * 3_600_000,
                kind: "messages",
                provider: "anthropic",
                model: "claude-opus-4-6",
                account: "claude-1",
                accountType: "oauth",
                identity: "zeus",
                reqCount: 10,
                errCount: 0,
                inputTokens: 50_000,
                outputTokens: 5_000,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
                costUsd: 1.5,
                costUnknownCount: 0,
                questions: 0,
              },
            ],
          });
          expect(dupBatch.applied).toBe(false);

          const mergedRollup = yield* LogStore.querySpendRollups({
            fromMs: TS - 3_600_000,
            toMs: TS + 3_600_000,
            groupBy: "provider",
          });
          expect(mergedRollup.totals.reqCount).toBe(12);
          expect(mergedRollup.totals.costUsd).toBeCloseTo(1.92);

          // Historical request import populates Traffic without altering spend_rollups_hourly.
          const reqImport = yield* LogStore.importHistoricalRequestsBatch([
            {
              id: "legacy_1",
              timestampMs: TS - 10_000,
              kind: "messages",
              provider: "anthropic",
              model: "claude-opus-4-6",
              account: "claude-1",
              accountType: "oauth",
              identity: "zeus",
              status: 200,
              latencyMs: 500,
              inputTokens: 1_000,
              outputTokens: 200,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
              costUsd: 0.1,
            },
          ]);
          expect(reqImport.insertedCount).toBe(1);
          expect(yield* LogStore.countRequests).toBe(1);
          const afterReqImport = yield* LogStore.querySpendRollups({
            fromMs: TS - 3_600_000,
            toMs: TS + 3_600_000,
            groupBy: "provider",
          });
          expect(afterReqImport.totals.reqCount).toBe(12);
        }),
      ),
  );

  it.effect(
    "manages environment links, DPoP replay guards, and mobile devices in ConnectStore",
    () =>
      withSqlite(
        Effect.gen(function* () {
          yield* ConnectStore.migrate;

          yield* ConnectStore.upsertEnvironmentLink({
            userId: "user-james",
            environmentId: "env-zeus",
            label: "zeus",
            publicKey: "ed25519-pub-zeus",
            endpointHttp: "https://zeus.tunnels.ainslies.us",
            endpointWs: "wss://zeus.tunnels.ainslies.us/ws",
            providerKind: "cloudflare_tunnel",
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
            holdWebhooksEnabled: true,
            nowMs: TS,
          });
          yield* ConnectStore.upsertManagedAllocation({
            userId: "user-james",
            environmentId: "env-zeus",
            hostname: "zeus.tunnels.ainslies.us",
            tunnelId: "tun-1",
            tunnelName: "iris-zeus",
            readyAt: TS,
            originJson: '{"localHttpHost":"127.0.0.1","localHttpPort":3773}',
            generation: 1,
          });

          const envs = yield* ConnectStore.listEnvironments("user-james", new Set(["env-zeus"]));
          expect(envs).toHaveLength(1);
          expect(envs[0]?.status).toBe("online");
          expect(envs[0]?.tunnelReady).toBe(true);

          const firstDpop = yield* ConnectStore.recordDpopProof({
            thumbprint: "jkt-1",
            jti: "nonce-1",
            iat: TS,
            expiresAt: TS + 60_000,
          });
          const replayDpop = yield* ConnectStore.recordDpopProof({
            thumbprint: "jkt-1",
            jti: "nonce-1",
            iat: TS,
            expiresAt: TS + 60_000,
          });
          expect(firstDpop).toBe(true);
          expect(replayDpop).toBe(false);
          expect(yield* ConnectStore.pruneExpiredDpopProofs(TS + 120_000)).toBe(1);

          yield* ConnectStore.upsertMobileDevice({
            userId: "user-james",
            deviceId: "iphone-1",
            label: "James iPhone",
            platform: "ios",
            pushToken: "apns-tok",
            apsEnvironment: "production",
            preferencesJson: '{"notificationsEnabled":true}',
            updatedAt: TS,
          });
          const devices = yield* ConnectStore.listMobileDevices("user-james");
          expect(devices).toHaveLength(1);
          expect(devices[0]?.label).toBe("James iPhone");
        }),
      ),
  );
});
