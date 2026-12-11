import { RegistryContext } from "@effect/atom-react";
import { RouterProvider } from "@tanstack/react-router";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import {
  getAccessToken,
  initializeBrowserAuth,
  refreshAccessToken,
  startBrowserLogin,
} from "./auth/oidc.ts";
import { connectGatewayWebSocket, irisRpcClient } from "./client/irisClient.ts";
import "./index.css";
import { router } from "./router.tsx";
import { gatewaySnapshotAtom } from "./state/gatewayAtoms.ts";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Missing #root element");
}

const registry = AtomRegistry.make();

type AuthGateState =
  | { readonly phase: "loading" }
  | { readonly phase: "authenticated" }
  | { readonly phase: "error"; readonly message: string };

function IrisRoot() {
  const [authState, setAuthState] = useState<AuthGateState>({ phase: "loading" });

  useEffect(() => {
    let active = true;
    let stopWs: (() => void) | null = null;

    const boot = async () => {
      const result = await initializeBrowserAuth();
      if (!active) return;

      if (result.status === "redirecting") {
        return;
      }
      if (result.status === "error") {
        setAuthState({ phase: "error", message: result.message });
        return;
      }

      setAuthState({ phase: "authenticated" });

      const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      stopWs = connectGatewayWebSocket({
        registry,
        wsUrl: () => {
          const token = getAccessToken();
          if (!token) {
            void refreshAccessToken();
            return undefined;
          }
          return `${wsProtocol}//${window.location.host}/v2/ws?token=${encodeURIComponent(token)}`;
        },
      });

      // Hydrate initial snapshot over HTTP RPC in parallel so first paint is instant.
      void irisRpcClient
        .getSnapshot()
        .then((snapshot) => {
          if (active && registry.get(gatewaySnapshotAtom) === null) {
            registry.set(gatewaySnapshotAtom, snapshot);
          }
        })
        .catch(() => {
          // WebSocket snapshot remains authoritative if RPC fails transiently.
        });
    };

    void boot();

    return () => {
      active = false;
      stopWs?.();
    };
  }, []);

  if (authState.phase === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--background)] px-4 text-[13.5px] text-[var(--fg-soft)]">
        Signing in to Iris…
      </div>
    );
  }

  if (authState.phase === "error") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--background)] px-4 text-[var(--foreground)]">
        <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-[var(--line)] bg-[var(--card)] p-5">
          <div className="text-[15px] font-semibold">Sign-in required</div>
          <p className="text-[13px] text-[var(--fg-soft)]">{authState.message}</p>
          <div>
            <button
              type="button"
              onClick={() => void startBrowserLogin("/")}
              className="rounded-md bg-[var(--primary)] px-3 py-1.5 text-[13px] font-medium text-[var(--primary-foreground)] hover:opacity-90"
            >
              Sign in with Keycloak
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>
  );
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <IrisRoot />
  </React.StrictMode>,
);
