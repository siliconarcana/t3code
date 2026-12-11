import type {
  BackupRestoreResult,
  BackupSnapshotManifest,
  LegacyImportPreview,
  LegacyImportResult,
} from "@lathe/iris-contract/backup";
import type { ConnectedEnvironmentView } from "@lathe/iris-contract/connect";
import { GatewayDelta, type LogEntrySummary } from "@lathe/iris-contract/events";
import type { ReloginMethod, ReloginSessionView } from "@lathe/iris-contract/relogin";
import type {
  AddAccountPayload,
  UpdateAccountPayload,
  UpdateAccountResult,
} from "@lathe/iris-contract/rpc";
import type { IrisSettings, IrisSettingsPatch } from "@lathe/iris-contract/settings";
import type { SpendRollupQuery, SpendRollupResponse } from "@lathe/iris-contract/spend";
import {
  type AccountStatus,
  type EgressMode,
  type EgressPolicy,
  GatewaySnapshot,
  type ProviderId,
  type Route,
  type RouteKind,
} from "@lathe/iris-contract/status";
import * as Option from "effect/Option";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import { getAccessToken, refreshAccessToken } from "../auth/oidc.ts";
import {
  applyGatewayDelta,
  gatewayConnectionStatusAtom,
  gatewaySnapshotAtom,
  mergeRecentLogs,
  recentLogsAtom,
} from "../state/gatewayAtoms.ts";

const WsEnvelopeSchema = Schema.fromJsonString(
  Schema.Union([
    Schema.TaggedStruct("Snapshot", { snapshot: GatewaySnapshot }),
    Schema.TaggedStruct("Delta", { delta: GatewayDelta }),
  ]),
);

const decodeWsEnvelope = Schema.decodeUnknownOption(WsEnvelopeSchema);

export interface IrisRpcClientOptions {
  readonly baseUrl?: string;
  readonly getToken?: () => string | undefined;
  readonly onUnauthorized?: () => Promise<string | undefined>;
  readonly fetcher?: typeof fetch;
}

export class IrisApiError extends Schema.TaggedError<IrisApiError>()("IrisApiError", {
  status: Schema.Int,
  code: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.code} (${this.status}): ${this.detail}`;
  }
}

type ReloginEnvelope =
  | ReloginSessionView
  | { readonly ok: true; readonly session: ReloginSessionView };

function unwrapReloginSession(raw: ReloginEnvelope): ReloginSessionView {
  if ("session" in raw) return raw.session;
  return raw;
}

export interface ListRecentRequestsParams {
  readonly limit?: number;
  readonly provider?: ProviderId;
  readonly account?: string;
  readonly statusMin?: number;
}

export function createIrisRpcClient(options: IrisRpcClientOptions = {}) {
  const base = (options.baseUrl ?? "").replace(/\/+$/u, "");
  const runFetch = options.fetcher ?? fetch;

  async function call<TResponse>(procedure: string, payload?: unknown): Promise<TResponse> {
    const send = async (tokenOverride?: string) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      const token = tokenOverride ?? options.getToken?.();
      if (token) {
        headers.authorization = `Bearer ${token}`;
      }
      return runFetch(`${base}/v2/rpc/${encodeURIComponent(procedure)}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload ?? {}),
      });
    };

    let res = await send();
    if (res.status === 401 && options.onUnauthorized) {
      const refreshed = await options.onUnauthorized();
      if (refreshed) {
        res = await send(refreshed);
      }
    }

    if (!res.ok) {
      let code = "http_error";
      let detail = `RPC ${procedure} failed with HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { readonly code?: string; readonly detail?: string };
        if (typeof body.code === "string") code = body.code;
        if (typeof body.detail === "string") detail = body.detail;
      } catch {
        // Non-JSON error body keeps default detail.
      }
      throw new IrisApiError({ status: res.status, code, detail });
    }

    return (await res.json()) as TResponse;
  }

  return {
    getSnapshot: () => call<GatewaySnapshot>("gateway.getSnapshot"),
    pinAccount: (accountName: string | null) =>
      call<{ readonly pinnedAccount: string | null }>("gateway.pinAccount", { accountName }),
    setAccountDisabled: (accountName: string, disabled: boolean) =>
      call<{ readonly accountName: string; readonly disabled: boolean }>(
        "gateway.setAccountDisabled",
        { accountName, disabled },
      ),
    addAccount: (payload: AddAccountPayload) => call<AccountStatus>("gateway.addAccount", payload),
    updateAccount: (payload: UpdateAccountPayload) =>
      call<UpdateAccountResult>("gateway.updateAccount", payload),
    removeAccount: (accountName: string) =>
      call<{ readonly accountName: string; readonly removed: boolean }>("gateway.removeAccount", {
        accountName,
      }),
    upsertRoute: (route: Route) => call<Route>("gateway.upsertRoute", { route }),
    deleteRoute: (kind: RouteKind, fromModel: string) =>
      call<{ readonly deleted: boolean }>("gateway.deleteRoute", { kind, fromModel }),
    setEgressPolicy: (provider: ProviderId, mode: EgressMode) =>
      call<EgressPolicy>("gateway.setEgressPolicy", { provider, mode }),
    redeemResetCredit: (params: {
      readonly requestId: string;
      readonly accountName: string;
      readonly creditKind: "weekly" | "fable";
    }) =>
      call<{ readonly accepted: boolean; readonly requestId: string }>(
        "gateway.redeemResetCredit",
        params,
      ),
    startRelogin: async (accountName: string, method?: ReloginMethod) =>
      unwrapReloginSession(
        await call<ReloginEnvelope>("gateway.startRelogin", {
          accountName,
          ...(method !== undefined ? { method } : {}),
        }),
      ),
    submitReloginCode: async (sessionId: string, codeOrUrl: string) =>
      unwrapReloginSession(
        await call<ReloginEnvelope>("gateway.submitReloginCode", { sessionId, codeOrUrl }),
      ),
    pollReloginDevice: async (sessionId: string) =>
      unwrapReloginSession(await call<ReloginEnvelope>("gateway.pollReloginDevice", { sessionId })),
    cancelRelogin: (sessionId: string) =>
      call<{ readonly ok?: boolean; readonly cancelled?: boolean }>("gateway.cancelRelogin", {
        sessionId,
      }),
    getSettings: () => call<IrisSettings>("gateway.getSettings"),
    updateSettings: (patch: IrisSettingsPatch) =>
      call<IrisSettings>("gateway.updateSettings", patch),
    listRecentRequests: (params: ListRecentRequestsParams = {}) =>
      call<ReadonlyArray<LogEntrySummary>>("logs.listRecentRequests", params),
    querySpendRollups: (query: SpendRollupQuery) =>
      call<SpendRollupResponse>("logs.querySpendRollups", query),
    listEnvironments: () =>
      call<ReadonlyArray<ConnectedEnvironmentView>>("connect.listEnvironments"),
    createBackupSnapshot: () => call<BackupSnapshotManifest>("ops.createBackupSnapshot"),
    listBackupSnapshots: () =>
      call<ReadonlyArray<BackupSnapshotManifest>>("ops.listBackupSnapshots"),
    restoreBackupSnapshot: (key?: string) =>
      call<BackupRestoreResult>("ops.restoreBackupSnapshot", key !== undefined ? { key } : {}),
    previewLegacyImport: (params: { readonly configJson: string; readonly stateJson?: string }) =>
      call<LegacyImportPreview>("ops.previewLegacyImport", params),
    importLegacyState: (params: { readonly configJson: string; readonly stateJson?: string }) =>
      call<LegacyImportResult>("ops.importLegacyState", params),
  };
}

export type IrisRpcClient = ReturnType<typeof createIrisRpcClient>;

export const irisRpcClient: IrisRpcClient = createIrisRpcClient({
  getToken: getAccessToken,
  onUnauthorized: async () => (await refreshAccessToken())?.accessToken,
});

export function applyWsFrameToRegistry(registry: AtomRegistry.AtomRegistry, raw: string): boolean {
  const parsed = decodeWsEnvelope(raw);
  if (Option.isNone(parsed)) return false;

  const envelope = parsed.value;
  if (envelope._tag === "Snapshot") {
    registry.set(gatewaySnapshotAtom, envelope.snapshot);
    return true;
  }

  if (envelope.delta._tag === "LogEntryAppended") {
    const existing = registry.get(recentLogsAtom);
    registry.set(recentLogsAtom, mergeRecentLogs(existing, [envelope.delta.entry]));
  }

  const current = registry.get(gatewaySnapshotAtom);
  if (current === null) return false;
  registry.set(gatewaySnapshotAtom, applyGatewayDelta(current, envelope.delta));
  return true;
}

export function connectGatewayWebSocket(params: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly wsUrl: string | (() => string | undefined);
}): () => void {
  let closed = false;
  let attempt = 0;
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    const resolvedUrl = typeof params.wsUrl === "function" ? params.wsUrl() : params.wsUrl;
    if (!resolvedUrl) {
      params.registry.set(gatewayConnectionStatusAtom, "reconnecting");
      timer = setTimeout(connect, 1_500);
      return;
    }
    params.registry.set(gatewayConnectionStatusAtom, attempt === 0 ? "connecting" : "reconnecting");

    const ws = new WebSocket(resolvedUrl);
    socket = ws;

    ws.onopen = () => {
      attempt = 0;
      params.registry.set(gatewayConnectionStatusAtom, "connected");
    };

    ws.onmessage = (event) => {
      if (typeof event.data === "string") {
        applyWsFrameToRegistry(params.registry, event.data);
      }
    };

    ws.onclose = () => {
      if (closed) {
        params.registry.set(gatewayConnectionStatusAtom, "disconnected");
        return;
      }
      attempt += 1;
      params.registry.set(gatewayConnectionStatusAtom, "reconnecting");
      const delayMs = Math.min(15_000, 500 * 2 ** Math.min(attempt, 5));
      timer = setTimeout(connect, delayMs);
    };
  };

  connect();

  return () => {
    closed = true;
    if (timer !== null) clearTimeout(timer);
    socket?.close();
    params.registry.set(gatewayConnectionStatusAtom, "disconnected");
  };
}
