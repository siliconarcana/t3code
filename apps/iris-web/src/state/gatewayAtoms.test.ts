import { describe, expect, it } from "@effect/vitest";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  accountsCountAtom,
  applyGatewayDelta,
  attentionAccountsAtom,
  gatewaySnapshotAtom,
  inflightTotalAtom,
} from "./gatewayAtoms.ts";

const TS = 1_765_465_200_000;

const baseSnapshot: GatewaySnapshot = {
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
      windows: [{ key: "5h", utilization: 0.1, hasData: true }],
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
};

describe("@lathe/iris-web gatewayAtoms", () => {
  it("applies GatewayDelta frames immutably and drives derived atoms", () => {
    const registry = AtomRegistry.make();
    expect(registry.get(accountsCountAtom)).toBe(0);
    expect(registry.get(inflightTotalAtom)).toBe(0);

    registry.set(gatewaySnapshotAtom, baseSnapshot);
    expect(registry.get(accountsCountAtom)).toBe(1);

    const withInflight = applyGatewayDelta(baseSnapshot, {
      _tag: "InflightDelta",
      accountId: "acc-1",
      inflight: 3,
      inflightTotal: 3,
      updatedAt: TS + 1_000,
    });
    const withRoute = applyGatewayDelta(withInflight, {
      _tag: "RouteUpserted",
      route: {
        kind: "codex",
        fromModel: "gpt-5.4",
        toModel: "openai/gpt-5.4",
        provider: "openrouter",
        updatedAt: TS + 2_000,
      },
    });
    const withPresence = applyGatewayDelta(withRoute, {
      _tag: "EnvironmentPresenceChanged",
      environment: {
        environmentId: "env-zeus",
        label: "zeus",
        status: "online",
        endpointHttp: "https://zeus.tunnels.ainslies.us",
        endpointWs: "wss://zeus.tunnels.ainslies.us/ws",
        providerKind: "cloudflare_tunnel",
        tunnelReady: true,
        lastSeenAt: TS + 3_000,
      },
    });

    registry.set(gatewaySnapshotAtom, withPresence);
    expect(registry.get(inflightTotalAtom)).toBe(3);
    expect(registry.get(gatewaySnapshotAtom)?.routes).toHaveLength(1);
    expect(registry.get(gatewaySnapshotAtom)?.connectedEnvironments[0]?.label).toBe("zeus");
  });

  it("adds and removes accounts, and flags a new OAuth account for sign-in", () => {
    const newAccount = {
      id: "iris:new",
      name: "claude-2",
      provider: "anthropic" as const,
      type: "oauth" as const,
      priority: 2,
      state: "pending_login" as const,
      disabled: false,
      pinned: false,
      inflight: 0,
      windows: [],
      health: { state: "ok" as const },
    };
    const added = applyGatewayDelta(baseSnapshot, { _tag: "AccountAdded", account: newAccount });
    expect(added.accounts.map((a) => a.id)).toEqual(["acc-1", "iris:new"]);
    expect(
      applyGatewayDelta(added, { _tag: "AccountAdded", account: newAccount }).accounts,
    ).toHaveLength(2);

    const registry = AtomRegistry.make();
    registry.set(gatewaySnapshotAtom, added);
    expect(registry.get(attentionAccountsAtom).map((a) => a.id)).toEqual(["iris:new"]);

    const removed = applyGatewayDelta(added, {
      _tag: "AccountRemoved",
      accountId: "iris:new",
      removedAt: TS + 1_000,
    });
    expect(removed.accounts.map((a) => a.id)).toEqual(["acc-1"]);
  });

  it("applies a rename and reorder, and clears the display name when the delta has none", () => {
    const renamed = applyGatewayDelta(baseSnapshot, {
      _tag: "AccountUpdated",
      accountId: "acc-1",
      alias: "Work Max",
      priority: 4,
      updatedAt: TS + 2_000,
    });
    expect(renamed.accounts[0]).toMatchObject({ alias: "Work Max", priority: 4 });

    const cleared = applyGatewayDelta(renamed, {
      _tag: "AccountUpdated",
      accountId: "acc-1",
      priority: 4,
      updatedAt: TS + 3_000,
    });
    expect(cleared.accounts[0]).not.toHaveProperty("alias");
  });
});
