import { useAtomValue } from "@effect/atom-react";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { createContext, useCallback, useContext, useEffect, useState } from "react";

import { signOutBrowser } from "./auth/oidc.ts";
import { irisRpcClient, type IrisRpcClient } from "./client/irisClient.ts";
import { CommandPalette } from "./components/CommandPalette.tsx";
import {
  attentionAccountsAtom,
  gatewayConnectionStatusAtom,
  gatewaySnapshotAtom,
} from "./state/gatewayAtoms.ts";
import { CockpitView } from "./views/CockpitView.tsx";
import { MachinesView } from "./views/MachinesView.tsx";
import { MiniView } from "./views/MiniView.tsx";
import { RoutesView } from "./views/RoutesView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";
import { SpendView } from "./views/SpendView.tsx";
import { TrafficView } from "./views/TrafficView.tsx";

const NAV_ITEMS = [
  { to: "/", label: "Cockpit" },
  { to: "/routes", label: "Routes" },
  { to: "/traffic", label: "Traffic" },
  { to: "/spend", label: "Spend" },
  { to: "/machines", label: "Machines" },
  { to: "/settings", label: "Settings" },
] as const;

interface IrisAppContextValue {
  readonly rpc: IrisRpcClient;
  readonly notify: (message: string) => void;
  readonly openCommandPalette: () => void;
}

const IrisAppContext = createContext<IrisAppContextValue>({
  rpc: irisRpcClient,
  notify: () => undefined,
  openCommandPalette: () => undefined,
});

function useIrisApp() {
  return useContext(IrisAppContext);
}

function IrisShell() {
  const connectionStatus = useAtomValue(gatewayConnectionStatusAtom);
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const attentionAccounts = useAtomValue(attentionAccountsAtom);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();

  const [cmdOpen, setCmdOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const notify = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3_200);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCmdOpen((cur) => !cur);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const openCommandPalette = useCallback(() => setCmdOpen(true), []);

  const isMini = pathname === "/mini";

  return (
    <IrisAppContext.Provider value={{ rpc: irisRpcClient, notify, openCommandPalette }}>
      {isMini ? (
        <Outlet />
      ) : (
        <div className="flex min-h-screen flex-col bg-[var(--background)] text-[var(--foreground)]">
          <div className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col gap-[18px] px-4 py-4 sm:px-6">
            <header className="flex flex-wrap items-center gap-3 sm:gap-4">
              <Link
                to="/"
                className="text-[15px] font-semibold tracking-tight text-[var(--foreground)] no-underline"
              >
                Iris
              </Link>
              <nav
                aria-label="Primary navigation"
                className="flex flex-1 flex-wrap items-center gap-0.5"
              >
                {NAV_ITEMS.map((item) => (
                  <Link
                    key={item.to}
                    to={item.to}
                    {...(item.to === "/" ? { activeOptions: { exact: true } } : {})}
                    activeProps={{
                      className: "bg-[var(--secondary)] text-[var(--foreground)] font-medium",
                    }}
                    inactiveProps={{
                      className:
                        "text-[var(--fg-soft)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]",
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13.5px] no-underline transition-colors"
                  >
                    {item.label}
                    {item.to === "/" && attentionAccounts.length > 0 ? (
                      <span className="iris-num rounded-full bg-[var(--warning-surface)] px-1.5 text-[11px] font-semibold text-[var(--warning)]">
                        {attentionAccounts.length}
                      </span>
                    ) : null}
                  </Link>
                ))}
              </nav>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={openCommandPalette}
                  className="rounded-md border border-[var(--line)] bg-[var(--card)] px-2.5 py-1 text-[12.5px] text-[var(--fg-soft)] hover:text-[var(--foreground)]"
                >
                  Search or run… <span className="iris-mono ml-1">⌘K</span>
                </button>
                <span
                  aria-label={`Gateway WebSocket: ${connectionStatus}`}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] px-2 py-0.5 text-[11.5px] text-[var(--fg-soft)]"
                >
                  <span
                    className={`inline-block h-[7px] w-[7px] rounded-full ${
                      connectionStatus === "connected"
                        ? "bg-[var(--success)]"
                        : connectionStatus === "connecting" || connectionStatus === "reconnecting"
                          ? "bg-[var(--warning)]"
                          : "bg-[var(--destructive)]"
                    }`}
                  />
                  <span className="hidden sm:inline">{connectionStatus}</span>
                </span>
                <button
                  type="button"
                  onClick={() => void signOutBrowser()}
                  className="rounded-md border border-[var(--line)] bg-[var(--card)] px-2 py-1 text-[11.5px] text-[var(--fg-soft)] hover:text-[var(--foreground)]"
                >
                  Sign out
                </button>
              </div>
            </header>

            <main className="flex-1">
              <Outlet />
            </main>
          </div>
        </div>
      )}

      <CommandPalette
        open={cmdOpen}
        snapshot={snapshot}
        rpc={irisRpcClient}
        onClose={() => setCmdOpen(false)}
        onNavigate={(to) => void navigate({ to })}
        onNotify={notify}
      />

      {toast ? (
        <div
          role="status"
          aria-live="polite"
          className="fixed right-4 bottom-4 z-50 rounded-lg border border-[var(--line)] bg-[var(--popover)] px-3.5 py-2 text-[12.5px] text-[var(--popover-foreground)] shadow-lg"
        >
          {toast}
        </div>
      ) : null}
    </IrisAppContext.Provider>
  );
}

function CockpitRouteView() {
  const { rpc, notify } = useIrisApp();
  return <CockpitView rpc={rpc} onNotify={notify} />;
}

function RoutesRouteView() {
  const { rpc, notify } = useIrisApp();
  return <RoutesView rpc={rpc} onNotify={notify} />;
}

function TrafficRouteView() {
  const { rpc, notify } = useIrisApp();
  return <TrafficView rpc={rpc} onNotify={notify} />;
}

function SpendRouteView() {
  const { rpc, notify } = useIrisApp();
  return <SpendView rpc={rpc} onNotify={notify} />;
}

function MachinesRouteView() {
  const { rpc, notify } = useIrisApp();
  return <MachinesView rpc={rpc} onNotify={notify} />;
}

function SettingsRouteView() {
  const { rpc, notify } = useIrisApp();
  return <SettingsView rpc={rpc} onNotify={notify} />;
}

function MiniRouteView() {
  const { openCommandPalette } = useIrisApp();
  return <MiniView onOpenCommandPalette={openCommandPalette} />;
}

const rootRoute = createRootRoute({
  component: IrisShell,
});

const cockpitRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: CockpitRouteView,
});

const routesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/routes",
  component: RoutesRouteView,
});

const trafficRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/traffic",
  component: TrafficRouteView,
});

const spendRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/spend",
  component: SpendRouteView,
});

const machinesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/machines",
  component: MachinesRouteView,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: SettingsRouteView,
});

const miniRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/mini",
  component: MiniRouteView,
});

const routeTree = rootRoute.addChildren([
  cockpitRoute,
  routesRoute,
  trafficRoute,
  spendRoute,
  machinesRoute,
  settingsRoute,
  miniRoute,
]);

export const router = createRouter({ routeTree });
