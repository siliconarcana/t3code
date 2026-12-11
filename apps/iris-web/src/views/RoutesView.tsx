import { useAtomValue } from "@effect/atom-react";
import type { EgressMode, ProviderId, Route, RouteKind } from "@lathe/iris-contract/status";
import { useState } from "react";

import type { IrisRpcClient } from "../client/irisClient.ts";
import { ProviderIcon } from "../components/ProviderIcon.tsx";
import {
  formatUsd,
  isProviderBilled,
  joinRoutesWithFallbacks,
  PROVIDER_ORDER,
  providerLabel,
} from "../lib/format.ts";
import { gatewaySnapshotAtom } from "../state/gatewayAtoms.ts";

interface RoutesViewProps {
  readonly rpc: IrisRpcClient;
  readonly onNotify: (message: string) => void;
}

interface RouteDraft {
  readonly kind: RouteKind;
  readonly fromModel: string;
  readonly toModel: string;
  readonly provider: ProviderId;
  readonly inputPerMillionUsd: string;
  readonly outputPerMillionUsd: string;
  readonly isEditing: boolean;
}

function formatRoutePrice(route: Route): string {
  if (route.pricing) {
    return `${formatUsd(route.pricing.inputPerMillionUsd)} / ${formatUsd(route.pricing.outputPerMillionUsd)}`;
  }
  return isProviderBilled(route.provider) ? "catalog" : "subscription";
}

function emptyDraft(kind: RouteKind, fromModel: string = ""): RouteDraft {
  return {
    kind,
    fromModel,
    toModel: "",
    provider: kind === "fallback" ? "openrouter" : kind === "codex" ? "openai_codex" : "anthropic",
    inputPerMillionUsd: "",
    outputPerMillionUsd: "",
    isEditing: false,
  };
}

function draftFromRoute(route: Route): RouteDraft {
  return {
    kind: route.kind,
    fromModel: route.fromModel,
    toModel: route.toModel,
    provider: route.provider,
    inputPerMillionUsd:
      route.pricing?.inputPerMillionUsd !== undefined
        ? String(route.pricing.inputPerMillionUsd)
        : "",
    outputPerMillionUsd:
      route.pricing?.outputPerMillionUsd !== undefined
        ? String(route.pricing.outputPerMillionUsd)
        : "",
    isEditing: true,
  };
}

export function RoutesView({ rpc, onNotify }: RoutesViewProps) {
  const snapshot = useAtomValue(gatewaySnapshotAtom);
  const [draft, setDraft] = useState<RouteDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyProvider, setBusyProvider] = useState<ProviderId | null>(null);

  if (!snapshot) {
    return (
      <div className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] p-6 text-[var(--fg-soft)]">
        Connecting to Iris Gateway…
      </div>
    );
  }

  const { modelRoutes, codexRoutes, orphanFallbacks } = joinRoutesWithFallbacks(snapshot.routes);

  const saveDraft = async () => {
    if (!draft) return;
    const fromModel = draft.fromModel.trim();
    const toModel = draft.toModel.trim();
    if (!fromModel || !toModel) {
      onNotify("Both requested model and target model are required");
      return;
    }

    const inputNum = Number(draft.inputPerMillionUsd);
    const outputNum = Number(draft.outputPerMillionUsd);
    const hasPricing =
      draft.inputPerMillionUsd.trim().length > 0 &&
      draft.outputPerMillionUsd.trim().length > 0 &&
      Number.isFinite(inputNum) &&
      Number.isFinite(outputNum);

    const route: Route = {
      kind: draft.kind,
      fromModel,
      toModel,
      provider: draft.provider,
      ...(hasPricing
        ? { pricing: { inputPerMillionUsd: inputNum, outputPerMillionUsd: outputNum } }
        : {}),
      updatedAt: Date.now(),
    };

    setSaving(true);
    try {
      await rpc.upsertRoute(route);
      onNotify(`Saved ${route.kind} route for ${route.fromModel}`);
      setDraft(null);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to save route");
    } finally {
      setSaving(false);
    }
  };

  const removeRoute = async (route: Route) => {
    setSaving(true);
    try {
      await rpc.deleteRoute(route.kind, route.fromModel);
      onNotify(`Deleted ${route.kind} route for ${route.fromModel}`);
      if (draft?.kind === route.kind && draft.fromModel === route.fromModel) {
        setDraft(null);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to delete route");
    } finally {
      setSaving(false);
    }
  };

  const updateEgress = async (provider: ProviderId, mode: EgressMode) => {
    setBusyProvider(provider);
    try {
      await rpc.setEgressPolicy(provider, mode);
      onNotify(
        `${providerLabel(provider)} egress switched to ${mode === "direct" ? "Direct" : "Relay"}`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to update egress policy");
    } finally {
      setBusyProvider(null);
    }
  };

  return (
    <div className="flex flex-col gap-[18px]">
      {/* Inline Route Editor Drawer */}
      {draft ? (
        <section className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--card)] p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="m-0 text-[14px] font-semibold">
              {draft.isEditing ? `Edit ${draft.kind} route` : `Add ${draft.kind} route`}
            </h2>
            <button
              type="button"
              className="iris-btn iris-btn-ghost"
              onClick={() => setDraft(null)}
            >
              Cancel
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="flex flex-col gap-1 text-[12px] text-[var(--fg-soft)]">
              Kind
              <select
                className="iris-input"
                value={draft.kind}
                disabled={draft.isEditing}
                onChange={(event) => setDraft({ ...draft, kind: event.target.value as RouteKind })}
              >
                <option value="model">model</option>
                <option value="fallback">fallback</option>
                <option value="codex">codex</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-[var(--fg-soft)]">
              Requested model
              <input
                type="text"
                className="iris-input iris-mono"
                value={draft.fromModel}
                disabled={draft.isEditing}
                placeholder="claude-opus-5-5"
                onChange={(event) => setDraft({ ...draft, fromModel: event.target.value })}
              />
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-[var(--fg-soft)]">
              Provider
              <select
                className="iris-input"
                value={draft.provider}
                onChange={(event) =>
                  setDraft({ ...draft, provider: event.target.value as ProviderId })
                }
              >
                {PROVIDER_ORDER.map((provider) => (
                  <option key={provider} value={provider}>
                    {providerLabel(provider)} ({provider})
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-[var(--fg-soft)]">
              Sent to model
              <input
                type="text"
                className="iris-input iris-mono"
                value={draft.toModel}
                placeholder="anthropic/claude-opus-5-5"
                onChange={(event) => setDraft({ ...draft, toModel: event.target.value })}
              />
            </label>
          </div>
          <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5 text-[12px] text-[var(--fg-soft)]">
                In $/1M
                <input
                  type="number"
                  step="0.01"
                  className="iris-input iris-num w-20 text-right"
                  value={draft.inputPerMillionUsd}
                  placeholder="auto"
                  onChange={(event) =>
                    setDraft({ ...draft, inputPerMillionUsd: event.target.value })
                  }
                />
              </label>
              <label className="flex items-center gap-1.5 text-[12px] text-[var(--fg-soft)]">
                Out $/1M
                <input
                  type="number"
                  step="0.01"
                  className="iris-input iris-num w-20 text-right"
                  value={draft.outputPerMillionUsd}
                  placeholder="auto"
                  onChange={(event) =>
                    setDraft({ ...draft, outputPerMillionUsd: event.target.value })
                  }
                />
              </label>
            </div>
            <div className="flex items-center gap-2">
              {draft.isEditing ? (
                <button
                  type="button"
                  className="iris-btn iris-btn-danger"
                  disabled={saving}
                  onClick={() =>
                    void removeRoute({
                      kind: draft.kind,
                      fromModel: draft.fromModel,
                      toModel: draft.toModel,
                      provider: draft.provider,
                      updatedAt: Date.now(),
                    })
                  }
                >
                  Delete
                </button>
              ) : null}
              <button
                type="button"
                className="iris-btn iris-btn-primary"
                disabled={saving}
                onClick={() => void saveDraft()}
              >
                {saving ? "Saving…" : "Save route"}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {/* Model Routes (Fallbacks joined inline) */}
      <section>
        <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--line)] pb-1.5">
          <h2 className="m-0 text-[14.5px] font-semibold">Model routes</h2>
          <span className="text-[12.5px] text-[var(--fg-soft)]">
            Where a requested model goes, and what to try if the pool can&apos;t serve it
          </span>
          <div className="ml-auto">
            <button
              type="button"
              className="iris-btn iris-btn-primary"
              onClick={() => setDraft(emptyDraft("model"))}
            >
              Add route
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr className="text-left text-[12px] font-medium text-[var(--fg-faint)]">
                <th className="py-1.5 pr-2 font-medium">Requested</th>
                <th className="px-2 py-1.5 font-medium">Sent to</th>
                <th className="px-2 py-1.5 text-right font-medium">In / out per 1M</th>
                <th className="px-2 py-1.5 font-medium">Fallback</th>
                <th className="py-1.5 pl-2 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {modelRoutes.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="border-b border-[var(--line)] py-3 text-[var(--fg-faint)]"
                  >
                    No model routes configured.
                  </td>
                </tr>
              ) : (
                modelRoutes.map(({ route, fallback }) => (
                  <tr
                    key={`model:${route.fromModel}`}
                    className="border-b border-[var(--line)] hover:bg-[var(--secondary)]"
                  >
                    <td className="iris-mono py-2 pr-2 font-medium">{route.fromModel}</td>
                    <td className="px-2 py-2 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5">
                        <ProviderIcon provider={route.provider} size={15} />
                        {route.toModel === route.fromModel ? (
                          <span>{providerLabel(route.provider)} pool</span>
                        ) : (
                          <span className="iris-mono">{route.toModel}</span>
                        )}
                      </span>
                    </td>
                    <td className="iris-num px-2 py-2 text-right whitespace-nowrap text-[var(--fg-soft)]">
                      {formatRoutePrice(route)}
                    </td>
                    <td className="px-2 py-2">
                      {fallback ? (
                        <div className="flex flex-col">
                          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                            <ProviderIcon provider={fallback.provider} size={14} />
                            <span className="iris-mono">{fallback.toModel}</span>
                            <button
                              type="button"
                              className="ml-1 border-0 bg-transparent p-0 text-[12px] text-[var(--fg-faint)] hover:text-[var(--foreground)]"
                              onClick={() => setDraft(draftFromRoute(fallback))}
                            >
                              edit
                            </button>
                          </span>
                          {fallback.pricing ? (
                            <span className="iris-num pl-5 text-[12px] text-[var(--fg-faint)]">
                              {formatUsd(fallback.pricing.inputPerMillionUsd)} /{" "}
                              {formatUsd(fallback.pricing.outputPerMillionUsd)}
                            </span>
                          ) : null}
                        </div>
                      ) : isProviderBilled(route.provider) ? (
                        <span className="text-[var(--fg-faint)]">already metered</span>
                      ) : (
                        <button
                          type="button"
                          className="border-0 bg-transparent p-0 text-[13px] text-[var(--primary)] hover:underline"
                          onClick={() => setDraft(emptyDraft("fallback", route.fromModel))}
                        >
                          Add fallback
                        </button>
                      )}
                    </td>
                    <td className="py-2 pl-2 text-right whitespace-nowrap">
                      <button
                        type="button"
                        className="iris-btn iris-btn-ghost px-2 py-0.5 text-[12.5px]"
                        onClick={() => setDraft(draftFromRoute(route))}
                      >
                        Edit
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Codex Routes */}
      <section>
        <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--line)] pb-1.5">
          <h2 className="m-0 text-[14.5px] font-semibold">Codex routes</h2>
          <span className="text-[12.5px] text-[var(--fg-soft)]">
            Models offered to Codex clients
          </span>
          <div className="ml-auto">
            <button
              type="button"
              className="iris-btn"
              onClick={() => setDraft(emptyDraft("codex"))}
            >
              Add route
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr className="text-left text-[12px] font-medium text-[var(--fg-faint)]">
                <th className="py-1.5 pr-2 font-medium">Codex asks for</th>
                <th className="px-2 py-1.5 font-medium">Sent to</th>
                <th className="px-2 py-1.5 text-right font-medium" />
                <th className="px-2 py-1.5 font-medium">Fallback</th>
                <th className="py-1.5 pl-2 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {codexRoutes.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="border-b border-[var(--line)] py-3 text-[var(--fg-faint)]"
                  >
                    No Codex routes configured.
                  </td>
                </tr>
              ) : (
                codexRoutes.map(({ route, fallback }) => {
                  const usesToolShim = route.provider !== "openai_codex";
                  return (
                    <tr
                      key={`codex:${route.fromModel}`}
                      className="border-b border-[var(--line)] hover:bg-[var(--secondary)]"
                    >
                      <td className="iris-mono py-2 pr-2 font-medium">{route.fromModel}</td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5">
                          <ProviderIcon provider={route.provider} size={15} />
                          {route.toModel === route.fromModel ? (
                            <span>{providerLabel(route.provider)} pool</span>
                          ) : (
                            <span className="iris-mono">{route.toModel}</span>
                          )}
                        </span>
                      </td>
                      <td className="px-2 py-2 text-right whitespace-nowrap">
                        {usesToolShim ? (
                          <span className="iris-tag iris-tag-primary">Tool shim</span>
                        ) : null}
                      </td>
                      <td className="px-2 py-2">
                        {fallback ? (
                          <div className="flex flex-col">
                            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                              <ProviderIcon provider={fallback.provider} size={14} />
                              <span className="iris-mono">{fallback.toModel}</span>
                            </span>
                            {fallback.pricing ? (
                              <span className="iris-num pl-5 text-[12px] text-[var(--fg-faint)]">
                                {formatUsd(fallback.pricing.inputPerMillionUsd)} /{" "}
                                {formatUsd(fallback.pricing.outputPerMillionUsd)}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="border-0 bg-transparent p-0 text-[13px] text-[var(--primary)] hover:underline"
                            onClick={() => setDraft(emptyDraft("fallback", route.fromModel))}
                          >
                            Add fallback
                          </button>
                        )}
                      </td>
                      <td className="py-2 pl-2 text-right whitespace-nowrap">
                        <button
                          type="button"
                          className="iris-btn iris-btn-ghost px-2 py-0.5 text-[12.5px]"
                          onClick={() => setDraft(draftFromRoute(route))}
                        >
                          Edit
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Standalone fallbacks (if any exist without a primary model route) */}
      {orphanFallbacks.length > 0 ? (
        <section>
          <div className="flex items-center gap-2.5 border-b border-[var(--line)] pb-1.5">
            <h2 className="m-0 text-[14.5px] font-semibold">Unmatched fallback routes</h2>
            <span className="text-[12.5px] text-[var(--fg-soft)]">
              Fallbacks for models served directly from default pools
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <tbody>
                {orphanFallbacks.map((route) => (
                  <tr
                    key={`fallback:${route.fromModel}`}
                    className="border-b border-[var(--line)] hover:bg-[var(--secondary)]"
                  >
                    <td className="iris-mono py-2 pr-2 font-medium">{route.fromModel}</td>
                    <td className="px-2 py-2">
                      <span className="inline-flex items-center gap-1.5">
                        <ProviderIcon provider={route.provider} size={15} />
                        <span className="iris-mono">{route.toModel}</span>
                      </span>
                    </td>
                    <td className="iris-num px-2 py-2 text-right text-[var(--fg-soft)]">
                      {formatRoutePrice(route)}
                    </td>
                    <td className="py-2 pl-2 text-right">
                      <button
                        type="button"
                        className="iris-btn iris-btn-ghost px-2 py-0.5 text-[12.5px]"
                        onClick={() => setDraft(draftFromRoute(route))}
                      >
                        Edit
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* Per-Provider Egress Matrix */}
      <section>
        <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--line)] pb-1.5">
          <h2 className="m-0 text-[14.5px] font-semibold">Egress</h2>
          <span className="text-[12.5px] text-[var(--fg-soft)]">
            Relay in {snapshot.egressPolicy.flyShimRegion ?? "iad"}
            {snapshot.egressPolicy.flyShimLastWakeMs !== undefined
              ? ` · warm · last wake ${snapshot.egressPolicy.flyShimLastWakeMs} ms`
              : " · auto-suspend"}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr className="text-left text-[12px] font-medium text-[var(--fg-faint)]">
                <th className="py-1.5 pr-2 font-medium">Provider</th>
                <th className="px-2 py-1.5 font-medium">Route traffic through</th>
                <th className="py-1.5 pl-2 text-right font-medium">Notes</th>
              </tr>
            </thead>
            <tbody>
              {PROVIDER_ORDER.map((provider) => {
                const mode = snapshot.egressPolicy.providers[provider] ?? "fly-relay";
                const isBusy = busyProvider === provider;
                const note =
                  provider === "openai_codex"
                    ? "Relay required. chatgpt.com blocks Cloudflare's network (AS13335)."
                    : provider === "anthropic" || provider === "antigravity"
                      ? "Relay recommended for consumer sign-ins"
                      : "Metered API works directly from Cloudflare";

                return (
                  <tr key={provider} className="border-b border-[var(--line)]">
                    <td className="py-2 pr-2 whitespace-nowrap">
                      <span className="inline-flex items-center gap-2 font-medium">
                        <ProviderIcon provider={provider} size={15} />
                        {providerLabel(provider)}
                      </span>
                    </td>
                    <td className="px-2 py-2 whitespace-nowrap">
                      <span
                        className="iris-seg"
                        role="group"
                        aria-label={`${provider} egress mode`}
                      >
                        <button
                          type="button"
                          className="iris-seg-btn"
                          data-active={mode === "fly-relay"}
                          disabled={isBusy}
                          onClick={() => void updateEgress(provider, "fly-relay")}
                        >
                          Relay
                        </button>
                        <button
                          type="button"
                          className="iris-seg-btn"
                          data-active={mode === "direct"}
                          disabled={isBusy}
                          onClick={() => void updateEgress(provider, "direct")}
                        >
                          Direct
                        </button>
                      </span>
                    </td>
                    <td className="py-2 pl-2 text-right text-[12.5px] text-[var(--fg-faint)]">
                      {note}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
