import { RegistryContext } from "@effect/atom-react";
import { describe, expect, it } from "@effect/vitest";
import { defaultIrisSettings } from "@lathe/iris-contract/settings";
import type { GatewaySnapshot } from "@lathe/iris-contract/status";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { renderToStaticMarkup } from "react-dom/server";

import { createIrisRpcClient } from "../client/irisClient.ts";
import { ReloginWizard } from "../components/ReloginWizard.tsx";
import {
  gatewayConnectionStatusAtom,
  gatewaySnapshotAtom,
  recentLogsAtom,
} from "../state/gatewayAtoms.ts";
import { CockpitView } from "./CockpitView.tsx";
import { MachinesView } from "./MachinesView.tsx";
import { MiniView } from "./MiniView.tsx";
import { RoutesView } from "./RoutesView.tsx";
import { SettingsView } from "./SettingsView.tsx";
import { SpendView } from "./SpendView.tsx";
import { TrafficView } from "./TrafficView.tsx";

const NOW = 1_765_465_200_000;

function makeFullSnapshot(overrides: Partial<GatewaySnapshot> = {}): GatewaySnapshot {
  return {
    version: 2,
    capturedAt: NOW,
    inflightTotal: 6,
    accounts: [
      {
        id: "acc-c1",
        name: "claude-max-1",
        provider: "anthropic",
        type: "oauth",
        priority: 1,
        state: "live",
        disabled: false,
        pinned: true,
        inflight: 3,
        windows: [
          { key: "5h", utilization: 0.64, hasData: true, resetsAt: NOW + 102 * 60_000 },
          { key: "7d", utilization: 0.48, hasData: true, resetsAt: NOW + 86 * 3_600_000 },
        ],
        perModel: {
          fable: {
            key: "fable",
            utilization: 0.31,
            hasData: true,
            resetsAt: NOW + 122 * 3_600_000,
          },
        },
        resetCredits: { weekly: 2, usableNow: 1, fable: 1 },
        health: { state: "ok" },
      },
      {
        id: "acc-c3",
        name: "claude-max-3",
        provider: "anthropic",
        type: "oauth",
        priority: 3,
        state: "cooling",
        disabled: false,
        pinned: false,
        inflight: 0,
        cooldownUntil: NOW + 11 * 60_000,
        windows: [{ key: "5h", utilization: 0.98, hasData: true, resetsAt: NOW + 11 * 60_000 }],
        health: { state: "ok" },
      },
      {
        id: "acc-c4",
        name: "claude-pro-4",
        provider: "anthropic",
        type: "oauth",
        priority: 4,
        state: "paused",
        disabled: true,
        pinned: false,
        inflight: 0,
        windows: [{ key: "7d", utilization: 0.12, hasData: true }],
        health: { state: "ok" },
      },
      {
        id: "acc-x2",
        name: "codex-pro-2",
        provider: "openai_codex",
        type: "oauth",
        priority: 2,
        state: "reauthentication_required",
        disabled: false,
        pinned: false,
        inflight: 0,
        windows: [],
        health: { state: "reauthentication_required", message: "Token revoked, requests skip it." },
      },
      {
        id: "acc-a2",
        name: "ag-pro-2",
        provider: "antigravity",
        type: "oauth",
        priority: 2,
        state: "entitlement_suspended",
        disabled: false,
        pinned: false,
        inflight: 0,
        windows: [],
        health: { state: "entitlement_suspended", message: "Google entitlement lapsed." },
      },
      {
        id: "acc-or",
        name: "or-metered-1",
        provider: "openrouter",
        type: "api_key",
        priority: 1,
        state: "ready",
        disabled: false,
        pinned: false,
        inflight: 0,
        windows: [],
        spend: { windowKey: "Today", spendUsd: 18.42, capUsd: 50 },
        health: { state: "ok" },
      },
    ],
    routes: [
      {
        kind: "model",
        fromModel: "claude-opus-5-5",
        toModel: "claude-opus-5-5",
        provider: "anthropic",
        updatedAt: NOW,
      },
      {
        kind: "fallback",
        fromModel: "claude-opus-5-5",
        toModel: "anthropic/claude-opus-5-5",
        provider: "openrouter",
        pricing: { inputPerMillionUsd: 5, outputPerMillionUsd: 25 },
        updatedAt: NOW,
      },
      {
        kind: "codex",
        fromModel: "claude-sonnet-5-5",
        toModel: "claude-sonnet-5-5",
        provider: "anthropic",
        updatedAt: NOW,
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
      flyShimLastWakeMs: 148,
      updatedAt: NOW,
    },
    fleetRunway: {
      workloadRatePerHour: 4.8,
      fableRatePerHour: 2.1,
      spendRateUsdPerHour: 4.8,
      apiSpendRateUsdPerHour: 4.8,
      fleet: { hoursRemaining: 18.4, exhausted: false },
      fable: { hoursRemaining: 31.2, exhausted: false },
      api: { hoursRemaining: 6.6, exhausted: false },
      computedAt: NOW,
    },
    activeLogins: [],
    connectedEnvironments: [
      {
        environmentId: "env-zeus",
        label: "zeus",
        status: "online",
        endpointHttp: "https://zeus.lathe.ainslies.us",
        endpointWs: "wss://zeus.lathe.ainslies.us/ws",
        providerKind: "cloudflare_tunnel",
        tunnelReady: true,
        lastSeenAt: NOW - 4_000,
      },
      {
        environmentId: "env-mbp",
        label: "mbp",
        status: "degraded",
        endpointHttp: "https://mbp.lathe.ainslies.us",
        endpointWs: "wss://mbp.lathe.ainslies.us/ws",
        providerKind: "cloudflare_tunnel",
        tunnelReady: false,
        lastSeenAt: NOW - 180_000,
      },
    ],
    settings: defaultIrisSettings(NOW),
    ...overrides,
  };
}

const noopRpc = createIrisRpcClient({
  fetcher: async () => new Response(JSON.stringify({}), { status: 200 }),
});

async function renderWithRouter(
  registry: AtomRegistry.AtomRegistry,
  renderChild: () => React.ReactNode,
): Promise<string> {
  const rootRoute = createRootRoute({
    component: () => <>{renderChild()}</>,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToStaticMarkup(
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
  );
}

describe("@lathe/iris-web views", () => {
  it("renders Cockpit with all 6 honest account states, attention banner, and reset credit CTA", async () => {
    const registry = AtomRegistry.make();
    registry.set(gatewayConnectionStatusAtom, "connected");
    registry.set(gatewaySnapshotAtom, makeFullSnapshot());

    const html = await renderWithRouter(registry, () => (
      <CockpitView rpc={noopRpc} onNotify={() => undefined} />
    ));

    expect(html).toContain("claude-max-1");
    expect(html).toContain("Pinned");
    expect(html).toContain("Redeem 7d");
    expect(html).toContain("Cooling");
    expect(html).toContain("Paused");
    expect(html).toContain("codex-pro-2");
    expect(html).toContain("Sign in again");
    expect(html).toContain("ag-pro-2");
    expect(html).toContain("Suspended");
    expect(html).toContain("$18.42");
    expect(html).toContain("zeus");
  });

  it("links each signed-out account to its own provider's sign-in page", async () => {
    const base = makeFullSnapshot();
    const claudeAuthorizeUrl =
      "https://claude.com/cai/oauth/authorize?code=true&state=s1&code_challenge=c1";
    const registry = AtomRegistry.make();
    registry.set(
      gatewaySnapshotAtom,
      makeFullSnapshot({
        accounts: [
          ...base.accounts,
          {
            id: "acc-c5",
            name: "claude-pro-5",
            provider: "anthropic",
            type: "oauth",
            priority: 5,
            state: "reauthentication_required",
            disabled: false,
            pinned: false,
            inflight: 0,
            windows: [],
            health: { state: "reauthentication_required" },
          },
        ],
        activeLogins: [
          {
            sessionId: "0123456789abcdef",
            accountName: "claude-pro-5",
            provider: "anthropic",
            method: "paste",
            status: "awaiting_user",
            authorizeUrl: claudeAuthorizeUrl,
            createdAt: NOW,
            expiresAt: NOW + 600_000,
            updatedAt: NOW,
          },
          {
            sessionId: "fedcba9876543210",
            accountName: "codex-pro-2",
            provider: "openai_codex",
            method: "device",
            status: "awaiting_user",
            verificationUri: "https://auth.openai.com/codex/device",
            userCode: "ABCD-EFGH",
            createdAt: NOW,
            expiresAt: NOW + 900_000,
            updatedAt: NOW,
          },
        ],
      }),
    );

    const html = await renderWithRouter(registry, () => (
      <CockpitView rpc={noopRpc} onNotify={() => undefined} />
    ));

    const claudeLink = html.match(/<a [^>]*href="(https:\/\/claude\.com[^"]*)"[^>]*>([^<]*)</u);
    expect(claudeLink?.[1]).toBe(claudeAuthorizeUrl.replaceAll("&", "&amp;"));
    expect(claudeLink?.[2]).toContain("claude.com");
    expect(claudeLink?.[0]).toContain('target="_blank"');
    expect(html).toContain('href="https://auth.openai.com/codex/device"');
    expect(html.match(/auth\.openai\.com/gu)).toHaveLength(2);
    expect(html).not.toContain("Use device code instead");
    expect(html).not.toContain("Paste a callback URL instead");
  });

  it("offers only the account provider's sign-in method before a session starts", () => {
    const html = renderToStaticMarkup(
      <ReloginWizard
        accountName="claude-pro-5"
        provider="anthropic"
        activeSession={undefined}
        rpc={noopRpc}
        nowMs={NOW}
        onClose={() => undefined}
        onNotify={() => undefined}
      />,
    );

    expect(html).toContain("Start Claude sign-in");
    expect(html).not.toContain("Device code");
    expect(html).not.toContain("OpenAI");
  });

  it("renders Routes with inline fallbacks, Codex Tool shim badge, and egress controls", () => {
    const registry = AtomRegistry.make();
    registry.set(gatewaySnapshotAtom, makeFullSnapshot());

    const html = renderToStaticMarkup(
      <RegistryContext.Provider value={registry}>
        <RoutesView rpc={noopRpc} onNotify={() => undefined} />
      </RegistryContext.Provider>,
    );

    expect(html).toContain("claude-opus-5-5");
    expect(html).toContain("anthropic/claude-opus-5-5");
    expect(html).toContain("Tool shim");
    expect(html).toContain("Relay in iad");
    expect(html).not.toContain("Fly shim");
    expect(html).toContain("Direct");
  });

  it("renders Traffic, Spend, Machines, and Settings cleanly from live atoms", () => {
    const registry = AtomRegistry.make();
    registry.set(gatewaySnapshotAtom, makeFullSnapshot());
    registry.set(recentLogsAtom, [
      {
        id: "req-1",
        timestampMs: NOW - 2_000,
        kind: "messages",
        provider: "anthropic",
        model: "claude-opus-5-5",
        account: "claude-max-1",
        environmentId: "env-zeus",
        status: 200,
        latencyMs: 8_400,
        ttftMs: 1_800,
        inputTokens: 8_214,
        outputTokens: 3_402,
        cacheReadTokens: 52_790,
        cacheCreationTokens: 0,
        costUsd: 0.39,
        traceId: "4bf92f3577b34da6",
      },
    ]);

    const trafficHtml = renderToStaticMarkup(
      <RegistryContext.Provider value={registry}>
        <TrafficView rpc={noopRpc} onNotify={() => undefined} />
      </RegistryContext.Provider>,
    );
    expect(trafficHtml).toContain("claude-opus-5-5");
    expect(trafficHtml).toContain("zeus");
    expect(trafficHtml).toContain("$0.39");

    const spendHtml = renderToStaticMarkup(
      <RegistryContext.Provider value={registry}>
        <SpendView rpc={noopRpc} onNotify={() => undefined} />
      </RegistryContext.Provider>,
    );
    expect(spendHtml).toContain("List-price equivalent");
    expect(spendHtml).toContain("Runway at the current pace");

    const machinesHtml = renderToStaticMarkup(
      <RegistryContext.Provider value={registry}>
        <MachinesView rpc={noopRpc} onNotify={() => undefined} />
      </RegistryContext.Provider>,
    );
    expect(machinesHtml).toContain("zeus.lathe.ainslies.us");
    expect(machinesHtml).toContain("not ready");

    const settingsHtml = renderToStaticMarkup(
      <RegistryContext.Provider value={registry}>
        <SettingsView rpc={noopRpc} onNotify={() => undefined} />
      </RegistryContext.Provider>,
    );
    expect(settingsHtml).toContain("Mini window layout");
    expect(settingsHtml).toContain("Snapshot now");
    expect(settingsHtml).toContain("Legacy Go gateway (Iris v1) config");
  });

  it("renders /mini honoring server-stored docked and narrow layout preferences", async () => {
    const dockedRegistry = AtomRegistry.make();
    dockedRegistry.set(
      gatewaySnapshotAtom,
      makeFullSnapshot({
        settings: {
          ...defaultIrisSettings(NOW),
          display: { ...defaultIrisSettings(NOW).display, miniLayout: "docked" },
        },
      }),
    );

    const dockedHtml = await renderWithRouter(dockedRegistry, () => (
      <MiniView onOpenCommandPalette={() => undefined} />
    ));
    expect(dockedHtml).toContain('data-mini-mode="docked"');
    expect(dockedHtml).toContain("in flight");
    expect(dockedHtml).toContain("1 paused · 1 reset banked");

    const narrowRegistry = AtomRegistry.make();
    narrowRegistry.set(
      gatewaySnapshotAtom,
      makeFullSnapshot({
        settings: {
          ...defaultIrisSettings(NOW),
          display: { ...defaultIrisSettings(NOW).display, miniLayout: "narrow" },
        },
      }),
    );

    const narrowHtml = await renderWithRouter(narrowRegistry, () => (
      <MiniView onOpenCommandPalette={() => undefined} />
    ));
    expect(narrowHtml).toContain('data-mini-mode="narrow"');
    expect(narrowHtml).toContain("64%");
  });
});
