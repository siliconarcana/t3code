import { useAtomValue } from "@effect/atom-react";
import type { ConnectedEnvironmentView } from "@lathe/iris-contract/connect";
import { useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { formatRelativeAge } from "../lib/format.ts";
import { gatewaySnapshotAtom } from "../state/gatewayAtoms.ts";

interface MachinesViewProps {
  readonly rpc: IrisRpcClient;
  readonly onNotify: (message: string) => void;
}

function providerKindLabel(kind: ConnectedEnvironmentView["providerKind"]): string {
  switch (kind) {
    case "cloudflare_tunnel":
      return "Cloudflare tunnel";
    case "lathe_relay":
      return "Lathe relay";
    case "manual":
      return "Manual";
  }
}

function cleanEndpoint(url: string): string {
  return url.replace(/^https?:\/\//u, "").replace(/\/$/u, "");
}

export function MachinesView({ rpc, onNotify }: MachinesViewProps) {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const [refreshedEnvs, setRefreshedEnvs] =
    useState<ReadonlyArray<ConnectedEnvironmentView> | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const environments = refreshedEnvs ?? snapshot?.connectedEnvironments ?? [];
  const nowMs = snapshot?.capturedAt ?? 0;
  const degraded = environments.filter((env) => env.status === "degraded" || !env.tunnelReady);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const list = await rpc.listEnvironments();
      setRefreshedEnvs(list);
      onNotify(`Refreshed ${list.length} connected environments`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to refresh environments");
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex flex-col gap-[18px]">
      <section>
        <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--line)] pb-1.5">
          <h2 className="m-0 text-[14.5px] font-semibold">Connected machines</h2>
          <span className="text-[12.5px] text-[var(--fg-soft)]">
            Lathe environments linked through Iris ConnectDO
          </span>
          <div className="ml-auto">
            <button
              type="button"
              className="iris-btn"
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr className="text-left text-[12px] font-medium text-[var(--fg-faint)]">
                <th className="py-1.5 pr-2 font-medium">Machine</th>
                <th className="px-2 py-1.5 font-medium">Status</th>
                <th className="px-2 py-1.5 font-medium">Connection</th>
                <th className="px-2 py-1.5 font-medium">Endpoint</th>
                <th className="py-1.5 pl-2 text-right font-medium">Seen</th>
              </tr>
            </thead>
            <tbody>
              {environments.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="border-b border-[var(--line)] py-6 text-center text-[var(--fg-faint)]"
                  >
                    No linked Lathe environments reported yet by ConnectDO.
                  </td>
                </tr>
              ) : (
                environments.map((env) => {
                  const statusDot =
                    env.status === "online"
                      ? "bg-[var(--success)]"
                      : env.status === "degraded"
                        ? "bg-[var(--warning)]"
                        : "shadow-[inset_0_0_0_1.5px_var(--fg-faint)]";
                  const statusText =
                    env.status === "online"
                      ? "Online"
                      : env.status === "degraded"
                        ? "Degraded"
                        : "Offline";

                  return (
                    <tr
                      key={env.environmentId}
                      className="border-b border-[var(--line)] hover:bg-[var(--secondary)]"
                    >
                      <td className="py-2 pr-2 font-medium whitespace-nowrap">{env.label}</td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={`inline-block h-[7px] w-[7px] rounded-full ${statusDot}`}
                          />
                          {statusText}
                        </span>
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        {providerKindLabel(env.providerKind)}
                        {env.providerKind === "cloudflare_tunnel" ? (
                          <span className="iris-tag ml-1.5">
                            {env.tunnelReady ? "ready" : "not ready"}
                          </span>
                        ) : null}
                      </td>
                      <td className="iris-mono px-2 py-2 whitespace-nowrap text-[var(--fg-soft)]">
                        {cleanEndpoint(env.endpointHttp)}
                      </td>
                      <td className="iris-num py-2 pl-2 text-right whitespace-nowrap text-[var(--fg-soft)]">
                        {formatRelativeAge(env.lastSeenAt, nowMs)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {degraded.length > 0 ? (
          <div className="mt-2 space-y-1 text-[12.5px] text-[var(--fg-faint)]">
            {degraded.map((env) => (
              <div key={env.environmentId}>
                <b className="font-medium text-[var(--foreground)]">{env.label}:</b>{" "}
                {env.providerKind === "cloudflare_tunnel" && !env.tunnelReady
                  ? "the tunnel connector is linked, but Cloudflare reports no ready edge connection."
                  : "reporting degraded connectivity."}
              </div>
            ))}
          </div>
        ) : null}
      </section>

      <section className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] px-3.5 py-3 text-[12.5px] text-[var(--fg-soft)]">
        <div className="font-medium text-[var(--foreground)]">Direct client ↔ machine security</div>
        <p className="mt-1 mb-0">
          ConnectDO brokers DPoP ES256 and Ed25519 one-time bootstrap credentials and tracks live
          environment presence. Regular Lathe sessions talk directly to each machine&apos;s tunnel
          origin and never pass through Iris.
        </p>
      </section>
    </div>
  );
}
