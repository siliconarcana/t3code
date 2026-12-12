import type {
  ConnectedEnvironmentView,
  EnvironmentPresenceStatus,
} from "@lathe/iris-contract/connect";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export interface EnvironmentLinkInput {
  readonly userId: string;
  readonly environmentId: string;
  readonly label: string;
  readonly publicKey: string;
  readonly endpointHttp: string;
  readonly endpointWs: string;
  readonly providerKind: "manual" | "cloudflare_tunnel" | "lathe_relay";
  readonly notificationsEnabled: boolean;
  readonly liveActivitiesEnabled: boolean;
  readonly managedTunnelsEnabled: boolean;
  readonly holdWebhooksEnabled: boolean;
  readonly createdByDeviceId?: string;
  readonly nowMs: number;
}

export interface ManagedEndpointAllocationInput {
  readonly userId: string;
  readonly environmentId: string;
  readonly hostname: string;
  readonly tunnelId: string;
  readonly tunnelName: string;
  readonly dnsRecordId?: string;
  readonly readyAt?: number;
  readonly originJson: string;
  readonly generation: number;
}

export interface MobileDeviceInput {
  readonly userId: string;
  readonly deviceId: string;
  readonly label: string;
  readonly platform: "ios" | "android";
  readonly pushToken?: string;
  readonly pushToStartToken?: string;
  readonly apsEnvironment?: "sandbox" | "production";
  readonly preferencesJson: string;
  readonly updatedAt: number;
}

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS environment_links (
      user_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      label TEXT NOT NULL,
      public_key TEXT NOT NULL,
      endpoint_http TEXT NOT NULL,
      endpoint_ws TEXT NOT NULL,
      provider_kind TEXT NOT NULL,
      notifications_enabled INTEGER NOT NULL DEFAULT 0,
      live_activities_enabled INTEGER NOT NULL DEFAULT 0,
      managed_tunnels_enabled INTEGER NOT NULL DEFAULT 0,
      hold_webhooks_enabled INTEGER NOT NULL DEFAULT 0,
      created_by_device_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      revoked_at INTEGER,
      PRIMARY KEY (user_id, environment_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS managed_endpoint_allocations (
      user_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      hostname TEXT NOT NULL UNIQUE,
      tunnel_id TEXT NOT NULL,
      tunnel_name TEXT NOT NULL,
      dns_record_id TEXT,
      ready_at INTEGER,
      tunnel_released_at INTEGER,
      origin_json TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, environment_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS environment_credentials (
      credential_id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      credential_hash TEXT NOT NULL,
      revoked_at INTEGER
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS dpop_proofs (
      thumbprint TEXT NOT NULL,
      jti TEXT NOT NULL,
      iat INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (thumbprint, jti)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS upstream_api_pauses (
      api TEXT PRIMARY KEY,
      paused_until_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS managed_tunnel_limits (
      user_id TEXT PRIMARY KEY,
      max_tunnels INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mobile_devices (
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      label TEXT NOT NULL,
      platform TEXT NOT NULL,
      push_token TEXT,
      push_to_start_token TEXT,
      aps_environment TEXT,
      preferences_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, device_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS live_activities (
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      activity_push_token TEXT,
      last_aggregate_json TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, device_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS agent_activity_rows (
      environment_id TEXT NOT NULL,
      environment_public_key TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS delivery_attempts (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_job_id TEXT,
      status_code INTEGER,
      error TEXT
    )
  `;
});

export const upsertEnvironmentLink = Effect.fn("ConnectStore.upsertEnvironmentLink")(function* (
  input: EnvironmentLinkInput,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO environment_links (
      user_id, environment_id, label, public_key, endpoint_http, endpoint_ws,
      provider_kind, notifications_enabled, live_activities_enabled,
      managed_tunnels_enabled, hold_webhooks_enabled, created_by_device_id,
      created_at, updated_at, revoked_at
    ) VALUES (
      ${input.userId}, ${input.environmentId}, ${input.label}, ${input.publicKey},
      ${input.endpointHttp}, ${input.endpointWs}, ${input.providerKind},
      ${input.notificationsEnabled ? 1 : 0}, ${input.liveActivitiesEnabled ? 1 : 0},
      ${input.managedTunnelsEnabled ? 1 : 0}, ${input.holdWebhooksEnabled ? 1 : 0},
      ${input.createdByDeviceId ?? null}, ${input.nowMs}, ${input.nowMs}, NULL
    )
    ON CONFLICT (user_id, environment_id) DO UPDATE SET
      label = excluded.label,
      public_key = excluded.public_key,
      endpoint_http = excluded.endpoint_http,
      endpoint_ws = excluded.endpoint_ws,
      provider_kind = excluded.provider_kind,
      notifications_enabled = excluded.notifications_enabled,
      live_activities_enabled = excluded.live_activities_enabled,
      managed_tunnels_enabled = excluded.managed_tunnels_enabled,
      hold_webhooks_enabled = excluded.hold_webhooks_enabled,
      updated_at = excluded.updated_at,
      revoked_at = NULL
  `;
});

export const revokeEnvironmentLink = Effect.fn("ConnectStore.revokeEnvironmentLink")(function* (
  userId: string,
  environmentId: string,
  revokedAt: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly environment_id: string }>`
    UPDATE environment_links
    SET revoked_at = ${revokedAt}, updated_at = ${revokedAt}
    WHERE user_id = ${userId} AND environment_id = ${environmentId} AND revoked_at IS NULL
    RETURNING environment_id
  `;
  return rows.length > 0;
});

export const listEnvironments = Effect.fn("ConnectStore.listEnvironments")(function* (
  userId: string,
  onlineEnvironments?: ReadonlySet<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly environment_id: string;
    readonly label: string;
    readonly endpoint_http: string;
    readonly endpoint_ws: string;
    readonly provider_kind: "manual" | "cloudflare_tunnel" | "lathe_relay";
    readonly updated_at: number;
    readonly ready_at: number | null;
  }>`
    SELECT l.environment_id, l.label, l.endpoint_http, l.endpoint_ws, l.provider_kind,
           l.updated_at, a.ready_at
    FROM environment_links l
    LEFT JOIN managed_endpoint_allocations a
      ON a.user_id = l.user_id AND a.environment_id = l.environment_id AND a.tunnel_released_at IS NULL
    WHERE l.user_id = ${userId} AND l.revoked_at IS NULL
    ORDER BY l.label ASC
  `;
  return rows.map((row): ConnectedEnvironmentView => {
    const tunnelReady = row.provider_kind !== "cloudflare_tunnel" || row.ready_at !== null;
    const isOnline = onlineEnvironments?.has(row.environment_id) ?? false;
    const status: EnvironmentPresenceStatus = isOnline
      ? tunnelReady
        ? "online"
        : "degraded"
      : "offline";
    return {
      environmentId: row.environment_id,
      label: row.label,
      status,
      endpointHttp: row.endpoint_http,
      endpointWs: row.endpoint_ws,
      providerKind: row.provider_kind,
      tunnelReady,
      lastSeenAt: row.updated_at,
    };
  });
});

export const upsertManagedAllocation = Effect.fn("ConnectStore.upsertManagedAllocation")(function* (
  input: ManagedEndpointAllocationInput,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO managed_endpoint_allocations (
        user_id, environment_id, hostname, tunnel_id, tunnel_name, dns_record_id,
        ready_at, tunnel_released_at, origin_json, generation
      ) VALUES (
        ${input.userId}, ${input.environmentId}, ${input.hostname}, ${input.tunnelId},
        ${input.tunnelName}, ${input.dnsRecordId ?? null}, ${input.readyAt ?? null},
        NULL, ${input.originJson}, ${input.generation}
      )
      ON CONFLICT (user_id, environment_id) DO UPDATE SET
        hostname = excluded.hostname,
        tunnel_id = excluded.tunnel_id,
        tunnel_name = excluded.tunnel_name,
        dns_record_id = excluded.dns_record_id,
        ready_at = excluded.ready_at,
        tunnel_released_at = NULL,
        origin_json = excluded.origin_json,
        generation = excluded.generation
      WHERE excluded.generation >= managed_endpoint_allocations.generation
    `;
});

/** Records a DPoP proof jti; returns false when replayed. */
export const recordDpopProof = Effect.fn("ConnectStore.recordDpopProof")(function* (params: {
  readonly thumbprint: string;
  readonly jti: string;
  readonly iat: number;
  readonly expiresAt: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const inserted = yield* sql<{ readonly jti: string }>`
    INSERT INTO dpop_proofs (thumbprint, jti, iat, expires_at)
    VALUES (${params.thumbprint}, ${params.jti}, ${params.iat}, ${params.expiresAt})
    ON CONFLICT (thumbprint, jti) DO NOTHING
    RETURNING jti
  `;
  return inserted.length > 0;
});

export const pruneExpiredDpopProofs = Effect.fn("ConnectStore.pruneExpiredDpopProofs")(function* (
  nowMs: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const deleted = yield* sql<{ readonly jti: string }>`
    DELETE FROM dpop_proofs WHERE expires_at <= ${nowMs} RETURNING jti
  `;
  return deleted.length;
});

export const upsertMobileDevice = Effect.fn("ConnectStore.upsertMobileDevice")(function* (
  device: MobileDeviceInput,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO mobile_devices (
      user_id, device_id, label, platform, push_token, push_to_start_token,
      aps_environment, preferences_json, updated_at
    ) VALUES (
      ${device.userId}, ${device.deviceId}, ${device.label}, ${device.platform},
      ${device.pushToken ?? null}, ${device.pushToStartToken ?? null},
      ${device.apsEnvironment ?? null}, ${device.preferencesJson}, ${device.updatedAt}
    )
    ON CONFLICT (user_id, device_id) DO UPDATE SET
      label = excluded.label,
      platform = excluded.platform,
      push_token = excluded.push_token,
      push_to_start_token = excluded.push_to_start_token,
      aps_environment = excluded.aps_environment,
      preferences_json = excluded.preferences_json,
      updated_at = excluded.updated_at
  `;
});

export const listMobileDevices = Effect.fn("ConnectStore.listMobileDevices")(function* (
  userId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly device_id: string;
    readonly label: string;
    readonly platform: "ios" | "android";
    readonly push_token: string | null;
    readonly aps_environment: string | null;
    readonly updated_at: number;
  }>`
    SELECT device_id, label, platform, push_token, aps_environment, updated_at
    FROM mobile_devices
    WHERE user_id = ${userId}
    ORDER BY updated_at DESC
  `;
});
