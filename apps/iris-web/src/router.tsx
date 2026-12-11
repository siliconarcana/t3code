import { Separator } from "@base-ui/react/separator";
import { useAtomValue } from "@effect/atom-react";
import { createRootRoute, createRoute, createRouter, Link, Outlet } from "@tanstack/react-router";

import {
  accountsCountAtom,
  gatewayConnectionStatusAtom,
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
  component: () => (
    <SectionStub
      title="Cockpit"
      summary="Fleet strip, provider swimlanes (Claude, Codex, Antigravity, OpenRouter), reset credits, and inline relogin."
    />
  ),
});

const routesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/routes",
  component: () => (
    <SectionStub
      title="Routes & Egress Studio"
      summary="Model, fallback, and Codex routes with live pricing alongside the per-provider Fly Shim vs Direct egress matrix."
    />
  ),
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
  component: () => (
    <SectionStub
      title="Machines & Connect"
      summary="Linked Lathe environments, managed Cloudflare Tunnel status, DPoP approvals, held webhooks, and push diagnostics."
    />
  ),
});

const miniRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/mini",
  component: () => (
    <SectionStub
      title="Iris Mini Companion"
      summary="Compact always-on-top status view backed by the shared Effect Atom WebSocket store."
    />
  ),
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
