import { RegistryContext } from "@effect/atom-react";
import { RouterProvider } from "@tanstack/react-router";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import React from "react";
import ReactDOM from "react-dom/client";

import { connectGatewayWebSocket } from "./client/irisClient.ts";
import "./index.css";
import { router } from "./router.tsx";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Missing #root element");
}

const registry = AtomRegistry.make();
const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
const stopGatewayWs = connectGatewayWebSocket({
  registry,
  wsUrl: `${wsProtocol}//${window.location.host}/v2/ws`,
});
import.meta.hot?.dispose(stopGatewayWs);

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>
  </React.StrictMode>,
);
