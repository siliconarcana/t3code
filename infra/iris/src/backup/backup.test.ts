import { describe, expect, it } from "@effect/vitest";
import { CredentialCryptoLayer, decryptCredential } from "@lathe/iris-core/crypto";
import * as NodeSqliteClient from "@lathe/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as GatewayStore from "../do/GatewayStore.ts";
import { importLegacyGatewayState, previewLegacyGatewayImport } from "./legacyImport.ts";
import {
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  BackupSnapshotError,
  exportGatewaySnapshot,
  restoreGatewaySnapshot,
  verifyAndDecodeBackupSnapshot,
} from "./snapshot.ts";

const FIXED_TIME_MS = 1_765_465_200_000;
const TEST_KEY = Redacted.make(new Uint8Array(32).fill(0x5a));
const isBackupSnapshotError = Schema.is(BackupSnapshotError);

const makeSqliteLayer = () =>
  Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" }), CredentialCryptoLayer);

describe("@lathe/iris backup snapshot and legacy Go importer", () => {
  it.effect(
    "imports legacy Go config.json + state.json, encrypts credentials, and exports/restores a verified snapshot",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_TIME_MS);

        const legacyConfig = JSON.stringify({
          upstream: "https://api.anthropic.com",
          switchThreshold: 0.9,
          fableThreshold: 0.98,
          openrouter: {
            baseUrl: "https://openrouter.ai/api",
            capUsd: 25,
            window: "day",
            pricing: {
              "openai/gpt-5.4": { inUsd: 2.5, outUsd: 10, cachedInUsd: 0.25 },
            },
          },
          modelRoutes: [
            { from: "claude-sonnet-4-6", to: "gemini-2.5-pro", provider: "antigravity" },
          ],
          codexRoutes: [{ from: "gpt-5.4", to: "openai/gpt-5.4" }],
          accounts: [
            {
              name: "claude-main",
              type: "oauth",
              provider: "anthropic",
              priority: 1,
              accessToken: "sk-ant-oat01-super-secret",
              refreshToken: "sk-ant-ort01-super-secret",
              expiresAt: FIXED_TIME_MS + 3_600_000,
              accountUuid: "11111111-1111-1111-1111-111111111111",
            },
            {
              name: "codex-sub",
              type: "oauth",
              provider: "openai",
              priority: 2,
              accessToken: "codex-oauth-secret",
              refreshToken: "codex-refresh-secret",
              accountId: "chatgpt-acct-9",
            },
            {
              name: "or-metered",
              type: "apikey",
              provider: "openrouter",
              priority: 3,
              apiKey: "sk-or-v1-secret-key",
            },
          ],
        });

        const legacyState = JSON.stringify({
          accounts: {
            "claude-main": {
              quota: {
                util5h: 0.42,
                has5h: true,
                reset5h: "2026-12-11T20:00:00Z",
                util7d: 0.15,
                has7d: true,
                reset7d: "2026-12-18T00:00:00Z",
                perModel: { fable: 0.3 },
                perModelReset: { fable: "2026-12-18T00:00:00Z" },
                observedAt: "2026-12-11T16:00:00Z",
              },
              health: {
                state: "ok",
                detectedAt: "2026-12-11T16:00:00Z",
              },
              resetCredits: {
                weekly: 2,
                usableNow: 1,
                fable: 1,
                nextWeekly: { id: "rc-1", expiresAt: "2026-12-20T00:00:00Z" },
                checkedAt: "2026-12-11T16:00:00Z",
              },
            },
            "or-metered": {
              spend: {
                "2026-12-11": 4.75,
              },
            },
          },
        });

        // Step 1: Import legacy config + state into DB #1 and export snapshot.
        const exported = yield* Effect.gen(function* () {
          const report = yield* importLegacyGatewayState({
            configJson: legacyConfig,
            stateJson: legacyState,
            encryptionKey: TEST_KEY,
            keyVersion: 2,
          });

          expect(report.accountsImported).toBe(3);
          expect(report.credentialsEncrypted).toBe(3);
          expect(report.quotaStatesImported).toBe(1);
          expect(report.routesImported).toBe(2);
          expect(report.spendEntriesImported).toBe(1);
          expect(report.settingsWritten).toBeGreaterThanOrEqual(3);

          const accounts = yield* GatewayStore.listAccounts;
          expect(accounts.map((a) => `${a.name}:${a.provider}:${a.type}`)).toEqual([
            "claude-main:anthropic:oauth",
            "codex-sub:openai_codex:oauth",
            "or-metered:openrouter:api_key",
          ]);

          const cred = yield* GatewayStore.getCredential("legacy:claude-main");
          expect(cred).not.toBeNull();
          expect(cred?.keyVersion).toBe(2);
          expect(cred?.accountExtId).toBe("11111111-1111-1111-1111-111111111111");

          const decrypted = yield* decryptCredential({
            accountId: "legacy:claude-main",
            envelope: {
              keyVersion: cred!.keyVersion,
              iv: Base64.encode(cred!.iv),
              ciphertext: Base64.encode(cred!.cipherBlob),
            },
            keys: { 2: TEST_KEY },
          });
          expect(Redacted.value(decrypted)).toContain("sk-ant-oat01-super-secret");

          return yield* exportGatewaySnapshot();
        }).pipe(Effect.provide(makeSqliteLayer()));

        // Snapshot envelope metadata and zero plaintext leakage check.
        expect(exported.envelope.format).toBe(BACKUP_FORMAT);
        expect(exported.manifest.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
        expect(exported.manifest.keyVersion).toBe(2);
        expect(exported.manifest.accountCount).toBe(3);
        expect(exported.manifest.routeCount).toBe(2);
        expect(exported.manifest.sizeBytes).toBe(exported.bytes.byteLength);
        expect(exported.json).not.toContain("sk-ant-oat01-super-secret");
        expect(exported.json).not.toContain("codex-oauth-secret");
        expect(exported.json).not.toContain("sk-or-v1-secret-key");

        // Step 2: Restore into a brand-new empty in-memory SQLite DB #2 and verify full parity.
        yield* Effect.gen(function* () {
          const restored = yield* restoreGatewaySnapshot(exported.bytes);
          expect(restored.accountCount).toBe(3);
          expect(restored.credentialCount).toBe(3);
          expect(restored.routeCount).toBe(2);
          expect(restored.keyVersion).toBe(2);

          const accounts = yield* GatewayStore.listAccounts;
          expect(accounts).toHaveLength(3);

          const quotas = yield* GatewayStore.listQuotaStates;
          expect(quotas.get("legacy:claude-main")?.util5h).toBe(0.42);
          expect(quotas.get("legacy:claude-main")?.perModel?.["fable"]?.utilization).toBe(0.3);

          const routes = yield* GatewayStore.listRoutes;
          expect(routes).toHaveLength(2);
          const codexRoute = routes.find((r) => r.kind === "codex");
          expect(codexRoute?.pricing?.inputPerMillionUsd).toBe(2.5);

          const spend = yield* GatewayStore.getProviderWindowSpend("openrouter", "2026-12-11");
          expect(spend).toBeCloseTo(4.75);

          const sql = yield* SqlClient.SqlClient;
          const settingRows = yield* sql<{ readonly key: string }>`
          SELECT key FROM settings ORDER BY key ASC
        `;
          expect(settingRows.map((row) => row.key)).toContain("thresholds");

          // Verify restored encrypted credential still decrypts with the exact same key.
          const cred = yield* GatewayStore.getCredential("legacy:or-metered");
          expect(cred).not.toBeNull();
          const decrypted = yield* decryptCredential({
            accountId: "legacy:or-metered",
            envelope: {
              keyVersion: cred!.keyVersion,
              iv: Base64.encode(cred!.iv),
              ciphertext: Base64.encode(cred!.cipherBlob),
            },
            keys: { 2: TEST_KEY },
          });
          expect(Redacted.value(decrypted)).toContain("sk-or-v1-secret-key");
        }).pipe(Effect.provide(makeSqliteLayer()));
      }),
  );

  it.effect("rejects snapshots whose payload has been tampered with (SHA-256 mismatch)", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_TIME_MS);
      const exported = yield* Effect.gen(function* () {
        yield* GatewayStore.migrate;
        return yield* exportGatewaySnapshot();
      }).pipe(Effect.provide(makeSqliteLayer()));

      const tampered = exported.json.replace('\\"keyVersion\\":1', '\\"keyVersion\\":9');
      expect(tampered).not.toBe(exported.json);
      const err = yield* verifyAndDecodeBackupSnapshot(tampered).pipe(
        Effect.provide(CredentialCryptoLayer),
        Effect.flip,
      );
      expect(isBackupSnapshotError(err)).toBe(true);
      if (isBackupSnapshotError(err)) {
        expect(err.reason).toBe("checksum_mismatch");
      }
    }),
  );

  it.effect(
    "previews legacy import changes without mutating GatewayStore and persists IrisSettings/manifests",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_TIME_MS);
        yield* GatewayStore.migrate;

        const config1 = JSON.stringify({
          switchThreshold: 0.95,
          openrouter: { capUsd: 50, window: "day" },
          accounts: [
            { name: "claude-1", type: "oauth", provider: "anthropic", accessToken: "tok-1" },
            { name: "or-main", type: "apikey", provider: "openrouter", apiKey: "or-1" },
          ],
          modelRoutes: [{ from: "glm-5.3", to: "z-ai/glm-5.3", provider: "openrouter" }],
        });

        const firstPreview = yield* previewLegacyGatewayImport({ configJson: config1 });
        expect(firstPreview.accounts.map((a) => [a.name, a.action])).toEqual([
          ["claude-1", "add"],
          ["or-main", "add"],
        ]);
        expect(firstPreview.routes[0]?.action).toBe("add");
        expect(yield* GatewayStore.listAccounts).toHaveLength(0);

        yield* importLegacyGatewayState({
          configJson: config1,
          encryptionKey: TEST_KEY,
          keyVersion: 1,
        });

        const config2 = JSON.stringify({
          accounts: [
            { name: "claude-1", type: "oauth", provider: "anthropic" },
            { name: "claude-2", type: "oauth", provider: "anthropic", accessToken: "tok-2" },
          ],
          modelRoutes: [{ from: "glm-5.3", to: "z-ai/glm-5.4", provider: "openrouter" }],
        });
        const secondPreview = yield* previewLegacyGatewayImport({ configJson: config2 });
        expect(secondPreview.accounts.map((a) => [a.name, a.action])).toEqual([
          ["claude-1", "unchanged"],
          ["claude-2", "add"],
        ]);
        expect(secondPreview.routes[0]).toMatchObject({
          fromModel: "glm-5.3",
          toModel: "z-ai/glm-5.4",
          action: "update",
          previousToModel: "z-ai/glm-5.3",
        });

        const defaultSettings = yield* GatewayStore.getIrisSettings(FIXED_TIME_MS);
        expect(defaultSettings.display.miniLayout).toBe("fit");
        yield* GatewayStore.putIrisSettings({
          ...defaultSettings,
          display: { ...defaultSettings.display, miniLayout: "narrow" },
          updatedAt: FIXED_TIME_MS + 1000,
        });
        const savedSettings = yield* GatewayStore.getIrisSettings(FIXED_TIME_MS + 2000);
        expect(savedSettings.display.miniLayout).toBe("narrow");

        const exported = yield* exportGatewaySnapshot({ reason: "manual" });
        expect(exported.manifest.reason).toBe("manual");
        yield* GatewayStore.recordBackupManifest(exported.manifest, 30);
        const manifests = yield* GatewayStore.listBackupManifests;
        expect(manifests).toHaveLength(1);
        expect(manifests[0]?.key).toBe(exported.manifest.key);
      }).pipe(Effect.provide(makeSqliteLayer())),
  );
});
