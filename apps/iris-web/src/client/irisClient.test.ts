import { describe, expect, it } from "@effect/vitest";
import { defaultIrisSettings } from "@lathe/iris-contract/settings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  gatewaySnapshotAtom,
  inflightTotalAtom,
  irisSettingsAtom,
  recentLogsAtom,
} from "../state/gatewayAtoms.ts";
import { applyWsFrameToRegistry, createIrisRpcClient } from "./irisClient.ts";

const TS = 1_765_465_200_000;

describe("@lathe/iris-web irisClient", () => {
  it("hydrates registry from Snapshot WS frame and applies Delta frames including SettingsUpdated and LogEntryAppended", () => {
    const registry = AtomRegistry.make();
    const okSnapshot = applyWsFrameToRegistry(
      registry,
      JSON.stringify({
        _tag: "Snapshot",
        snapshot: {
          version: 2,
          capturedAt: TS,
          inflightTotal: 0,
          accounts: [
            {
              id: "acc-1",
              name: "claude-1",
              provider: "anthropic",
              type: "oauth",
              priority: 1,
              state: "ready",
              disabled: false,
              pinned: false,
              inflight: 0,
              windows: [],
              health: { state: "ok" },
            },
          ],
          routes: [],
          egressPolicy: {
            providers: {
              anthropic: "fly-relay",
              openai_codex: "fly-relay",
              openai_api: "direct",
              openrouter: "direct",
              antigravity: "fly-relay",
            },
            updatedAt: TS,
          },
          activeLogins: [],
          connectedEnvironments: [],
        },
      }),
    );
    expect(okSnapshot).toBe(true);
    expect(registry.get(gatewaySnapshotAtom)?.accounts).toHaveLength(1);

    const okDelta = applyWsFrameToRegistry(
      registry,
      JSON.stringify({
        _tag: "Delta",
        delta: {
          _tag: "InflightDelta",
          accountId: "acc-1",
          inflight: 4,
          inflightTotal: 4,
          updatedAt: TS + 500,
        },
      }),
    );
    expect(okDelta).toBe(true);
    expect(registry.get(inflightTotalAtom)).toBe(4);

    const updatedSettings = {
      ...defaultIrisSettings(TS + 800),
      display: {
        ...defaultIrisSettings(TS + 800).display,
        miniLayout: "narrow" as const,
      },
    };
    expect(
      applyWsFrameToRegistry(
        registry,
        JSON.stringify({
          _tag: "Delta",
          delta: {
            _tag: "SettingsUpdated",
            settings: updatedSettings,
          },
        }),
      ),
    ).toBe(true);
    expect(registry.get(irisSettingsAtom).display.miniLayout).toBe("narrow");

    expect(
      applyWsFrameToRegistry(
        registry,
        JSON.stringify({
          _tag: "Delta",
          delta: {
            _tag: "LogEntryAppended",
            entry: {
              id: "log-1",
              timestampMs: TS + 900,
              kind: "messages",
              provider: "anthropic",
              model: "claude-opus-5-5",
              account: "claude-1",
              status: 200,
              latencyMs: 1200,
              inputTokens: 1000,
              outputTokens: 200,
              cacheReadTokens: 500,
              cacheCreationTokens: 0,
            },
          },
        }),
      ),
    ).toBe(true);
    expect(registry.get(recentLogsAtom)).toHaveLength(1);
    expect(registry.get(recentLogsAtom)[0]?.id).toBe("log-1");
  });

  it("posts authenticated RPC calls and unwraps relogin envelope", async () => {
    const calls: Array<{
      readonly url: string;
      readonly auth: string | null;
      readonly body: string;
    }> = [];
    const client = createIrisRpcClient({
      baseUrl: "https://iris.ainslies.us",
      getToken: () => "kc-jwt-token",
      fetcher: async (input, init) => {
        const headers = new Headers(init?.headers);
        const url = String(input);
        calls.push({
          url,
          auth: headers.get("authorization"),
          body: String(init?.body ?? ""),
        });
        if (url.endsWith("gateway.pinAccount")) {
          return new Response(JSON.stringify({ pinnedAccount: "claude-2" }), { status: 200 });
        }
        if (url.endsWith("gateway.startRelogin")) {
          return new Response(
            JSON.stringify({
              ok: true,
              session: {
                sessionId: "sess-1",
                accountName: "codex-pro-2",
                provider: "openai_codex",
                method: "device",
                status: "awaiting_user",
                verificationUri: "https://auth.openai.com/device",
                userCode: "WD4K-9M2P",
                createdAt: TS,
                expiresAt: TS + 600_000,
                updatedAt: TS,
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(defaultIrisSettings(TS)), { status: 200 });
      },
    });

    const pinResult = await client.pinAccount("claude-2");
    expect(pinResult.pinnedAccount).toBe("claude-2");

    const session = await client.startRelogin("codex-pro-2", "device");
    expect(session.userCode).toBe("WD4K-9M2P");

    const settings = await client.updateSettings({ display: { miniLayout: "docked" } });
    expect(settings.display.miniLayout).toBe("fit");

    expect(calls.map((c) => c.url)).toEqual([
      "https://iris.ainslies.us/v2/rpc/gateway.pinAccount",
      "https://iris.ainslies.us/v2/rpc/gateway.startRelogin",
      "https://iris.ainslies.us/v2/rpc/gateway.updateSettings",
    ]);
    expect(calls[0]?.auth).toBe("Bearer kc-jwt-token");
  });
});
