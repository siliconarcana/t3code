import { Separator } from "@base-ui/react/separator";
import { useAtomValue } from "@effect/atom-react";
import type { AccountStatus, ProviderId } from "@lathe/iris-contract/status";
import { createRootRoute, createRoute, createRouter, Link, Outlet } from "@tanstack/react-router";

import { createIrisRpcClient } from "./client/irisClient.ts";
import {
  accountsCountAtom,
  gatewayConnectionStatusAtom,
  gatewaySnapshotAtom,
  inflightTotalAtom,
} from "./state/gatewayAtoms.ts";

const NAV_ITEMS = [
  { to: "/", label: "Cockpit" },
  { to: "/routes", label: "Routes" },
  { to: "/traffic", label: "Traffic" },
  { to: "/spend", label: "Spend" },
  { to: "/machines", label: "Machines" },
  { to: "/mini", label: "Mini" },
] as const;

const PROVIDER_ORDER: ReadonlyArray<ProviderId> = [
  "anthropic",
  "openai_codex",
  "antigravity",
  "openrouter",
  "openai_api",
];

const rpc = createIrisRpcClient();

function stateBadgeClass(state: AccountStatus["state"]): string {
  switch (state) {
    case "live":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
    case "ready":
      return "border-sky-500/40 bg-sky-500/15 text-sky-300";
    case "cooling":
      return "border-amber-500/40 bg-amber-500/15 text-amber-300";
    case "paused":
      return "border-zinc-700 bg-zinc-800/70 text-zinc-400";
    case "reauthentication_required":
      return "border-rose-500/40 bg-rose-500/15 text-rose-300";
    case "entitlement_suspended":
      return "border-red-600/40 bg-red-600/15 text-red-300";
    case "pending_login":
      return "border-violet-500/40 bg-violet-500/15 text-violet-300";
  }
}

function IrisShell() {
  const connectionStatus = useAtomValue(gatewayConnectionStatusAtom);
  const inflightTotal = useAtomValue(inflightTotalAtom);
  const accountsCount = useAtomValue(accountsCountAtom);

  return (
    <div className="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
      <header className="flex items-center justify-between border-b border-zinc-800 px-5 py-3">
        <div className="flex items-center gap-4">
          <span className="font-mono text-sm font-semibold tracking-tight text-violet-300">
            IRIS v2
          </span>
          <Separator orientation="vertical" className="h-4 w-px bg-zinc-800" />
          <nav aria-label="Primary navigation" className="flex items-center gap-1">
            {NAV_ITEMS.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                activeProps={{ className: "bg-zinc-800 text-zinc-50" }}
                inactiveProps={{ className: "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200" }}
                className="rounded-md px-3 py-1.5 text-sm font-medium transition-colors"
              >
                {item.label}
              </Link>
            ))}
          </nav>
        </div>
        <div className="flex items-center gap-3 font-mono text-xs text-zinc-400">
          <span>accounts: {accountsCount}</span>
          <span>inflight: {inflightTotal}</span>
          <span className="rounded-full border border-zinc-700 px-2 py-0.5 text-zinc-300">
            {connectionStatus}
          </span>
        </div>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 p-6">
        <Outlet />
      </main>
    </div>
  );
}

function CockpitView() {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const attentionAccounts = (snapshot?.accounts ?? []).filter(
    (account) =>
      account.state === "reauthentication_required" || account.state === "entitlement_suspended",
  );

  return (
    <div className="space-y-6">
      {attentionAccounts.length > 0 ? (
        <section className="rounded-xl border border-rose-500/30 bg-rose-950/25 p-4">
          <h2 className="text-sm font-semibold text-rose-200">
            Needs Attention ({attentionAccounts.length})
          </h2>
          <div className="mt-2 flex flex-wrap gap-2">
            {attentionAccounts.map((account) => (
              <span
                key={account.id}
                className="rounded-md border border-rose-500/30 bg-rose-950/60 px-2.5 py-1 font-mono text-xs text-rose-200"
              >
                {account.name}: {account.state}
              </span>
            ))}
          </div>
        </section>
      ) : null}

      <section className="grid gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <div className="text-xs uppercase tracking-wider text-zinc-500">Inflight</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-zinc-100">
            {snapshot?.inflightTotal ?? 0}
          </div>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <div className="text-xs uppercase tracking-wider text-zinc-500">Fleet Runway</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-zinc-100">
            {snapshot?.fleetRunway?.fleet.hoursRemaining !== undefined
              ? `${snapshot.fleetRunway.fleet.hoursRemaining.toFixed(1)}h`
              : "Idle"}
          </div>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <div className="text-xs uppercase tracking-wider text-zinc-500">Connected Machines</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-zinc-100">
            {snapshot?.connectedEnvironments.length ?? 0}
          </div>
        </div>
      </section>

      {PROVIDER_ORDER.map((provider) => {
        const providerAccounts = (snapshot?.accounts ?? []).filter(
          (account) => account.provider === provider,
        );
        return (
          <section key={provider} className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
            <div className="flex items-center justify-between">
              <h2 className="font-mono text-sm font-semibold uppercase tracking-wide text-zinc-200">
                {provider}
              </h2>
              <span className="font-mono text-xs text-zinc-500">
                egress: {snapshot?.egressPolicy.providers[provider] ?? "fly-relay"}
              </span>
            </div>
            {providerAccounts.length === 0 ? (
              <p className="mt-3 text-sm text-zinc-500">No accounts configured in this lane.</p>
            ) : (
              <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {providerAccounts.map((account) => (
                  <div
                    key={account.id}
                    className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm font-medium text-zinc-100">
                        {account.alias ?? account.name}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 font-mono text-[11px] ${stateBadgeClass(account.state)}`}
                      >
                        {account.state}
                      </span>
                    </div>
                    <div className="mt-3 space-y-1.5">
                      {account.windows.map((win) => (
                        <div key={win.key} className="space-y-1">
                          <div className="flex justify-between font-mono text-[11px] text-zinc-400">
                            <span>{win.key}</span>
                            <span>{Math.round(win.utilization * 100)}%</span>
                          </div>
                          <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className="h-full bg-violet-400"
                              style={{
                                width: `${Math.min(100, Math.round(win.utilization * 100))}%`,
                              }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void rpc.pinAccount(account.pinned ? null : account.name)}
                        className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
                      >
                        {account.pinned ? "Unpin" : "Pin"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void rpc.setAccountDisabled(account.name, !account.disabled)}
                        className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
                      >
                        {account.disabled ? "Resume" : "Pause"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function RoutesView() {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
        <h1 className="text-lg font-semibold text-zinc-50">Per-Provider Egress Matrix</h1>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {PROVIDER_ORDER.map((provider) => {
            const mode = snapshot?.egressPolicy.providers[provider] ?? "fly-relay";
            const nextMode = mode === "fly-relay" ? "direct" : "fly-relay";
            return (
              <div
                key={provider}
                className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950/70 p-3.5"
              >
                <div>
                  <div className="font-mono text-sm text-zinc-100">{provider}</div>
                  <div className="font-mono text-xs text-zinc-500">{mode}</div>
                </div>
                <button
                  type="button"
                  onClick={() => void rpc.setEgressPolicy(provider, nextMode)}
                  className="rounded border border-zinc-700 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  Switch to {nextMode}
                </button>
              </div>
            );
          })}
        </div>
      </section>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
        <h2 className="text-base font-semibold text-zinc-50">
          Routes ({snapshot?.routes.length ?? 0})
        </h2>
        {!snapshot || snapshot.routes.length === 0 ? (
          <p className="mt-2 text-sm text-zinc-400">
            No model, fallback, or Codex routes configured.
          </p>
        ) : (
          <div className="mt-3 divide-y divide-zinc-800 font-mono text-xs">
            {snapshot.routes.map((route) => (
              <div
                key={`${route.kind}:${route.fromModel}`}
                className="flex items-center justify-between py-2"
              >
                <span>
                  [{route.kind}] {route.fromModel} {"->"} {route.toModel} ({route.provider})
                </span>
                <button
                  type="button"
                  onClick={() => void rpc.deleteRoute(route.kind, route.fromModel)}
                  className="text-rose-400 hover:text-rose-300"
                >
                  Delete
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function MachinesView() {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
      <h1 className="text-lg font-semibold text-zinc-50">
        Connected Lathe Machines ({snapshot?.connectedEnvironments.length ?? 0})
      </h1>
      {!snapshot || snapshot.connectedEnvironments.length === 0 ? (
        <p className="mt-2 text-sm text-zinc-400">
          No linked Lathe environments reported yet by ConnectDO.
        </p>
      ) : (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {snapshot.connectedEnvironments.map((env) => (
            <div
              key={env.environmentId}
              className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-4"
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-sm font-medium text-zinc-100">{env.label}</span>
                <span className="font-mono text-xs text-emerald-300">{env.status}</span>
              </div>
              <div className="mt-1 font-mono text-xs text-zinc-500">{env.endpointHttp}</div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function SectionStub(props: { readonly title: string; readonly summary: string }) {
  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-6">
      <h1 className="text-lg font-semibold text-zinc-50">{props.title}</h1>
      <p className="mt-2 text-sm text-zinc-400">{props.summary}</p>
    </section>
  );
}

const rootRoute = createRootRoute({
  component: IrisShell,
});

const cockpitRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: CockpitView,
});

const routesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/routes",
  component: RoutesView,
});

const trafficRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/traffic",
  component: () => (
    <SectionStub
      title="Traffic & Traces"
      summary="Live request stream over /v2/ws/logs with facet filters, retry chains, token breakdown, and trace links."
    />
  ),
});

const spendRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/spend",
  component: () => (
    <SectionStub
      title="Spend & Runway"
      summary="Hourly spend rollups grouped by provider, model, account, or caller identity, plus fleet runway forecast."
    />
  ),
});

const machinesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/machines",
  component: MachinesView,
});

const miniRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/mini",
  component: CockpitView,
});

const routeTree = rootRoute.addChildren([
  cockpitRoute,
  routesRoute,
  trafficRoute,
  spendRoute,
  machinesRoute,
  miniRoute,
]);

export const router = createRouter({ routeTree });
