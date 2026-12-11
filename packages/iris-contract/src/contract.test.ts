import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  BackupRestoreResult,
  defaultIrisSettings,
  GatewayDelta,
  GatewaySnapshot,
  IrisRpcGroup,
  IrisSettings,
  LegacyImportPreview,
  ReloginSessionView,
  SpendRollupQuery,
  SpendRollupResponse,
} from "./index.ts";

const decodeSnapshot = Schema.decodeUnknownEffect(GatewaySnapshot);
const decodeDelta = Schema.decodeUnknownEffect(GatewayDelta);
const decodeRelogin = Schema.decodeUnknownEffect(ReloginSessionView);
const decodeSpendQuery = Schema.decodeUnknownEffect(SpendRollupQuery);
const decodeSpendResponse = Schema.decodeUnknownEffect(SpendRollupResponse);
const decodeSettings = Schema.decodeUnknownEffect(IrisSettings);
const decodeRestoreResult = Schema.decodeUnknownEffect(BackupRestoreResult);
const decodeImportPreview = Schema.decodeUnknownEffect(LegacyImportPreview);

const SAMPLE_TS = 1_765_465_200_000;

describe("@lathe/iris-contract", () => {
  it.effect("round-trips a canonical GatewaySnapshot", () =>
    Effect.gen(function* () {
      const snapshot = yield* decodeSnapshot({
        version: 2,
        capturedAt: SAMPLE_TS,
        inflightTotal: 2,
        accounts: [
          {
            id: "acc-claude-1",
            name: "claude-1",
            provider: "anthropic",
            type: "oauth",
            priority: 1,
            state: "live",
            disabled: false,
            pinned: false,
            inflight: 2,
            windows: [
              { key: "5h", utilization: 0.42, hasData: true, resetsAt: SAMPLE_TS + 3_600_000 },
              { key: "7d", utilization: 0.31, hasData: true, resetsAt: SAMPLE_TS + 86_400_000 },
            ],
            resetCredits: { weekly: 1, usableNow: 1, fable: 0, checkedAt: SAMPLE_TS },
            health: { state: "ok" },
            observedAt: SAMPLE_TS,
          },
        ],
        routes: [
          {
            kind: "model",
            fromModel: "claude-opus-4-6",
            toModel: "claude-opus-4-6",
            provider: "anthropic",
            updatedAt: SAMPLE_TS,
          },
        ],
        egressPolicy: {
          providers: {
            anthropic: "fly-relay",
            openai_codex: "fly-relay",
            openai_api: "direct",
            openrouter: "direct",
            antigravity: "fly-relay",
          },
          flyShimRegion: "iad",
          flyShimLastWakeMs: 145,
          updatedAt: SAMPLE_TS,
        },
        fleetRunway: {
          workloadRatePerHour: 0.12,
          fableRatePerHour: 0.04,
          spendRateUsdPerHour: 1.5,
          apiSpendRateUsdPerHour: 0.25,
          fleet: { exhaustsAt: SAMPLE_TS + 7_200_000, hoursRemaining: 2, exhausted: false },
          fable: { hoursRemaining: 8, exhausted: false },
          api: { exhausted: false },
          computedAt: SAMPLE_TS,
        },
        activeLogins: [],
        connectedEnvironments: [
          {
            environmentId: "env-zeus",
            label: "zeus",
            status: "online",
            endpointHttp: "https://zeus.tunnels.ainslies.us",
            endpointWs: "wss://zeus.tunnels.ainslies.us/ws",
            providerKind: "cloudflare_tunnel",
            tunnelReady: true,
            lastSeenAt: SAMPLE_TS,
          },
        ],
      });

      expect(snapshot.accounts).toHaveLength(1);
      expect(snapshot.egressPolicy.providers.openai_codex).toBe("fly-relay");
      expect(snapshot.connectedEnvironments[0]?.label).toBe("zeus");
    }),
  );

  it.effect("decodes GatewayDelta variants, ReloginSessionView, and SpendRollup schemas", () =>
    Effect.gen(function* () {
      const login = yield* decodeRelogin({
        sessionId: "sess-1",
        accountName: "codex-1",
        provider: "openai_codex",
        method: "device",
        status: "awaiting_user",
        verificationUri: "https://auth.openai.com/codex/device",
        userCode: "ABCD-EFGH",
        createdAt: SAMPLE_TS,
        expiresAt: SAMPLE_TS + 600_000,
        updatedAt: SAMPLE_TS,
      });
      const delta = yield* decodeDelta({ _tag: "LoginSessionUpdated", session: login });
      expect(delta._tag).toBe("LoginSessionUpdated");

      const query = yield* decodeSpendQuery({
        fromMs: SAMPLE_TS - 86_400_000,
        toMs: SAMPLE_TS,
        groupBy: "provider",
        bucket: "hour",
      });
      const response = yield* decodeSpendResponse({
        fromMs: query.fromMs,
        toMs: query.toMs,
        groupBy: query.groupBy,
        bucket: "hour",
        rows: [
          {
            bucketMs: SAMPLE_TS - 3_600_000,
            groupKey: "anthropic",
            reqCount: 42,
            errCount: 1,
            inputTokens: 120_000,
            outputTokens: 18_000,
            cacheReadTokens: 80_000,
            cacheCreationTokens: 12_000,
            costUsd: 2.34,
            costUnknownCount: 0,
            questions: 0,
          },
        ],
        totals: {
          reqCount: 42,
          errCount: 1,
          inputTokens: 120_000,
          outputTokens: 18_000,
          cacheReadTokens: 80_000,
          cacheCreationTokens: 12_000,
          costUsd: 2.34,
          costUnknownCount: 0,
          questions: 0,
        },
      });
      expect(response.totals.reqCount).toBe(42);
    }),
  );

  it("registers expected RPC procedure tags on IrisRpcGroup", () => {
    const tags = [...IrisRpcGroup.requests.keys()];
    expect(tags).toContain("gateway.getSnapshot");
    expect(tags).toContain("gateway.subscribeDeltas");
    expect(tags).toContain("gateway.getSettings");
    expect(tags).toContain("gateway.updateSettings");
    expect(tags).toContain("gateway.pollReloginDevice");
    expect(tags).toContain("logs.listRecentRequests");
    expect(tags).toContain("logs.querySpendRollups");
    expect(tags).toContain("connect.listEnvironments");
    expect(tags).toContain("ops.createBackupSnapshot");
    expect(tags).toContain("ops.restoreBackupSnapshot");
    expect(tags).toContain("ops.previewLegacyImport");
    expect(tags).toContain("ops.importLegacyState");
  });

  it.effect(
    "decodes IrisSettings, SettingsUpdated delta, BackupRestoreResult, and LegacyImportPreview",
    () =>
      Effect.gen(function* () {
        const settings = yield* decodeSettings(defaultIrisSettings(SAMPLE_TS));
        expect(settings.display.miniLayout).toBe("fit");
        expect(settings.display.quotaBarAmberPercent).toBe(70);
        expect(settings.display.quotaBarRedPercent).toBe(90);

        const settingsDelta = yield* decodeDelta({ _tag: "SettingsUpdated", settings });
        expect(settingsDelta._tag).toBe("SettingsUpdated");

        const restore = yield* decodeRestoreResult({
          restoredKey: "backups/gateway-1.json",
          preRestoreSnapshot: {
            key: "backups/gateway-pre.json",
            schemaVersion: 1,
            keyVersion: 1,
            createdAt: SAMPLE_TS,
            sizeBytes: 1024,
            accountCount: 9,
            routeCount: 11,
            reason: "pre_restore",
          },
          schemaVersion: 1,
          keyVersion: 1,
          createdAt: SAMPLE_TS,
          accountCount: 9,
          credentialCount: 9,
          routeCount: 11,
          checksumHex: "ab".repeat(32),
        });
        expect(restore.preRestoreSnapshot.reason).toBe("pre_restore");

        const preview = yield* decodeImportPreview({
          accounts: [
            {
              name: "claude-1",
              provider: "anthropic",
              type: "oauth",
              action: "add",
              hasCredential: true,
            },
          ],
          routes: [
            {
              kind: "model",
              fromModel: "glm-5.3",
              toModel: "z-ai/glm-5.3",
              provider: "openrouter",
              action: "update",
              previousToModel: "z-ai/glm-5.0",
            },
          ],
          settings: [{ key: "openrouter.capUsd", action: "update", summary: "$50 / day" }],
          quotaStatesCount: 1,
          spendEntriesCount: 2,
          warnings: [],
        });
        expect(preview.accounts[0]?.action).toBe("add");
        expect(preview.routes[0]?.previousToModel).toBe("z-ai/glm-5.0");
      }),
  );
});
