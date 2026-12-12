import * as Schema from "effect/Schema";

export const EnvironmentPresenceStatus = Schema.Literals(["online", "offline", "degraded"]);
export type EnvironmentPresenceStatus = typeof EnvironmentPresenceStatus.Type;

export const ConnectedEnvironmentView = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  status: EnvironmentPresenceStatus,
  endpointHttp: Schema.String,
  endpointWs: Schema.String,
  providerKind: Schema.Literals(["manual", "cloudflare_tunnel", "lathe_relay"]),
  tunnelReady: Schema.Boolean,
  lastSeenAt: Schema.Int,
});
export type ConnectedEnvironmentView = typeof ConnectedEnvironmentView.Type;
