import { describe, expect, it } from "@effect/vitest";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { gatewaySnapshotAtom, inflightTotalAtom } from "../state/gatewayAtoms.ts";
import { applyWsFrameToRegistry, createIrisRpcClient } from "./irisClient.ts";

const TS = 1_765_465_200_000;

describe("@lathe/iris-web irisClient", () => {
  it("hydrates registry from Snapshot WS frame and applies Delta frames", () => {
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
  });

  it("posts authenticated RPC calls to /v2/rpc/<procedure>", async () => {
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
        calls.push({
          url: String(input),
          auth: headers.get("authorization"),
          body: String(init?.body ?? ""),
        });
        return new Response(JSON.stringify({ pinnedAccount: "claude-2" }), { status: 200 });
      },
    });

    const result = await client.pinAccount("claude-2");
    expect(result.pinnedAccount).toBe("claude-2");
    expect(calls).toEqual([
      {
        url: "https://iris.ainslies.us/v2/rpc/gateway.pinAccount",
        auth: "Bearer kc-jwt-token",
        body: '{"accountName":"claude-2"}',
      },
    ]);
  });
});
