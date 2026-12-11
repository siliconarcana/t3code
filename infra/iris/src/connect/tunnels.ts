import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const DNS_LABEL_MAX_LENGTH = 63;
export const MANAGED_ENDPOINT_HASH_LENGTH = 16;
export const MANAGED_ENDPOINT_TUNNEL_PREFIX = "iris-managedendpoint";
export const MANAGED_ENDPOINT_KEY_PATTERN = /^[0-9a-f]{16}$/;

export const ManagedTunnelOrigin = Schema.Struct({
  localHttpHost: Schema.String.check(Schema.isNonEmpty()),
  localHttpPort: Schema.Int,
});
export type ManagedTunnelOrigin = typeof ManagedTunnelOrigin.Type;

export interface ManagedTunnelAllocation {
  readonly userId: string;
  readonly environmentId: string;
  readonly hostname: string;
  readonly tunnelId: string | null;
  readonly tunnelName: string;
  readonly dnsRecordId: string | null;
  readonly readyAt: number | null;
  readonly tunnelReleasedAt: number | null;
  readonly origin: ManagedTunnelOrigin | null;
  readonly generation: number;
  readonly updatedAt: number;
}

export interface ManagedTunnelPlan {
  readonly endpointKey: string;
  readonly hostname: string;
  readonly tunnelName: string;
  readonly endpointHttp: string;
  readonly endpointWs: string;
  readonly originServiceUrl: string;
  readonly action: "create" | "reuse" | "reconfigure";
  readonly expectedGeneration: number;
  readonly nextGeneration: number;
}

export type ManagedTunnelReclamationPlan =
  | {
      readonly decision: "reclaim";
      readonly tunnelId: string;
      readonly dnsRecordId: string | null;
      readonly expectedGeneration: number;
      readonly nextGeneration: number;
    }
  | {
      readonly decision: "skip";
      readonly reason:
        | "not_found"
        | "generation_mismatch"
        | "tunnel_mismatch"
        | "already_released"
        | "missing_tunnel_id"
        | "not_idle";
    };

export const TunnelValidationErrorReason = Schema.Literals([
  "invalid_url",
  "disallowed_scheme",
  "credentials_not_allowed",
  "non_loopback_origin",
  "invalid_port",
  "disallowed_host",
  "invalid_base_domain",
  "invalid_endpoint_key",
]);
export type TunnelValidationErrorReason = typeof TunnelValidationErrorReason.Type;

export class TunnelValidationError extends Schema.TaggedError<TunnelValidationError>()(
  "TunnelValidationError",
  {
    reason: TunnelValidationErrorReason,
    detail: Schema.String,
    host: Schema.optionalKey(Schema.String),
    port: Schema.optionalKey(Schema.Number),
    url: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return `Tunnel validation failed (${this.reason}): ${this.detail}`;
  }
}

function normalizeZoneName(zoneName: string): string {
  return zoneName
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/gu, "");
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/\.$/u, "")
    .replace(/^\[(.*)\]$/u, "$1");
}

function stageSlug(stage: string): string {
  const slug = stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/gu, "-")
    .replaceAll(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : "prod";
}

function isDnsName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 253 &&
    name
      .split(".")
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= DNS_LABEL_MAX_LENGTH &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
  );
}

function appendDnsSafeSuffix(prefix: string, suffix: string): string {
  const truncatedPrefix = prefix
    .slice(0, DNS_LABEL_MAX_LENGTH - suffix.length - 1)
    .replace(/-+$/gu, "");
  return truncatedPrefix.length > 0 ? `${truncatedPrefix}-${suffix}` : suffix;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: Array<number> = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateOrDisallowedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrDisallowedIpv6(host: string): boolean {
  if (!host.includes(":")) return false;
  const lower = host.toLowerCase();
  if (lower === "::" || lower === "::1" || lower.startsWith("::ffff:")) return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (/^fe[89ab]/u.test(lower)) return true;
  if (lower.startsWith("ff")) return true;
  return false;
}

function isDisallowedInternalDomain(host: string): boolean {
  return (
    host === "metadata.google.internal" ||
    host === "metadata" ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    host.endsWith(".home.arpa")
  );
}

export function validateManagedTunnelOrigin(
  origin: ManagedTunnelOrigin,
): Result.Result<string, TunnelValidationError> {
  if (
    !Number.isInteger(origin.localHttpPort) ||
    origin.localHttpPort <= 0 ||
    origin.localHttpPort > 65_535
  ) {
    return Result.fail(
      new TunnelValidationError({
        reason: "invalid_port",
        detail: `Origin port ${origin.localHttpPort} must be an integer between 1 and 65535`,
        host: origin.localHttpHost,
        port: origin.localHttpPort,
      }),
    );
  }
  const normalized = normalizeHost(origin.localHttpHost);
  if (!isLoopbackHost(normalized)) {
    return Result.fail(
      new TunnelValidationError({
        reason: "non_loopback_origin",
        detail: `Managed tunnel origin host '${origin.localHttpHost}' must be loopback (127.0.0.1, ::1, or localhost)`,
        host: origin.localHttpHost,
        port: origin.localHttpPort,
      }),
    );
  }
  const formattedHost = normalized.includes(":") ? `[${normalized}]` : normalized;
  return Result.succeed(`http://${formattedHost}:${origin.localHttpPort}`);
}

export function validateEndpointUrl(
  rawUrl: string,
  options: {
    readonly allowedSchemes?: ReadonlyArray<"http:" | "https:" | "ws:" | "wss:">;
    readonly allowLoopbackCleartext?: boolean;
  } = {},
): Result.Result<URL, TunnelValidationError> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return Result.fail(
      new TunnelValidationError({
        reason: "invalid_url",
        detail: "Endpoint URL could not be parsed",
        url: rawUrl,
      }),
    );
  }

  const allowedSchemes = options.allowedSchemes ?? ["http:", "https:"];
  if (!allowedSchemes.includes(parsed.protocol as "http:" | "https:" | "ws:" | "wss:")) {
    return Result.fail(
      new TunnelValidationError({
        reason: "disallowed_scheme",
        detail: `URL scheme '${parsed.protocol}' is not allowed`,
        url: rawUrl,
      }),
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return Result.fail(
      new TunnelValidationError({
        reason: "credentials_not_allowed",
        detail: "Endpoint URLs must not contain embedded credentials",
        url: rawUrl,
      }),
    );
  }

  const host = normalizeHost(parsed.hostname);
  const loopback = isLoopbackHost(host);
  const isCleartext = parsed.protocol === "http:" || parsed.protocol === "ws:";

  if (loopback) {
    if (isCleartext && options.allowLoopbackCleartext !== true) {
      return Result.fail(
        new TunnelValidationError({
          reason: "disallowed_scheme",
          detail: "Loopback endpoint requires TLS unless allowLoopbackCleartext is enabled",
          host,
          url: rawUrl,
        }),
      );
    }
    return Result.succeed(parsed);
  }

  if (isCleartext) {
    return Result.fail(
      new TunnelValidationError({
        reason: "disallowed_scheme",
        detail: `Non-loopback host '${host}' requires explicit HTTPS/WSS`,
        host,
        url: rawUrl,
      }),
    );
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4 !== null && isPrivateOrDisallowedIpv4(ipv4)) {
    return Result.fail(
      new TunnelValidationError({
        reason: "disallowed_host",
        detail: `Private or link-local IPv4 host '${host}' is rejected`,
        host,
        url: rawUrl,
      }),
    );
  }

  if (isPrivateOrDisallowedIpv6(host)) {
    return Result.fail(
      new TunnelValidationError({
        reason: "disallowed_host",
        detail: `Private or link-local IPv6 host '${host}' is rejected`,
        host,
        url: rawUrl,
      }),
    );
  }

  if (isDisallowedInternalDomain(host)) {
    return Result.fail(
      new TunnelValidationError({
        reason: "disallowed_host",
        detail: `Internal hostname '${host}' is rejected`,
        host,
        url: rawUrl,
      }),
    );
  }

  return Result.succeed(parsed);
}

export const deriveManagedEndpointKey = Effect.fn("iris.connect.tunnels.deriveEndpointKey")(
  function* (input: {
    readonly stage: string;
    readonly userId: string;
    readonly environmentId: string;
  }) {
    const digest = yield* Digest.Digest;
    const raw = yield* digest.digest(
      Digest.sha256,
      new TextEncoder().encode(`${input.stage}:${input.userId}:${input.environmentId}`),
    );
    return Hex.encode(raw).slice(0, MANAGED_ENDPOINT_HASH_LENGTH);
  },
);

export function managedTunnelHostname(
  stage: string,
  baseDomain: string,
  endpointKey: string,
): Result.Result<string, TunnelValidationError> {
  const normalizedBase = normalizeZoneName(baseDomain);
  if (!isDnsName(normalizedBase)) {
    return Result.fail(
      new TunnelValidationError({
        reason: "invalid_base_domain",
        detail: `Invalid managed tunnel base domain '${baseDomain}'`,
        host: baseDomain,
      }),
    );
  }
  const normalizedKey = endpointKey.toLowerCase();
  if (!MANAGED_ENDPOINT_KEY_PATTERN.test(normalizedKey)) {
    return Result.fail(
      new TunnelValidationError({
        reason: "invalid_endpoint_key",
        detail: `Endpoint key must be ${MANAGED_ENDPOINT_HASH_LENGTH} lowercase hex characters`,
      }),
    );
  }
  const label = appendDnsSafeSuffix(stageSlug(stage), normalizedKey);
  return Result.succeed(`${label}.${normalizedBase}`);
}

export function managedTunnelName(stage: string, endpointKey: string): string {
  return `${MANAGED_ENDPOINT_TUNNEL_PREFIX}-${stageSlug(stage)}-${endpointKey.toLowerCase()}`;
}

export function isManagedTunnelHostname(hostname: string, baseDomain: string): boolean {
  const normalizedHostname = normalizeZoneName(hostname);
  const normalizedBase = normalizeZoneName(baseDomain);
  return (
    hostname === normalizedHostname &&
    isDnsName(normalizedHostname) &&
    isDnsName(normalizedBase) &&
    normalizedHostname.endsWith(`.${normalizedBase}`)
  );
}

export function managedEndpointsForHostname(hostname: string) {
  return {
    endpointHttp: `https://${hostname}/`,
    endpointWs: `wss://${hostname}/ws`,
    providerKind: "cloudflare_tunnel" as const,
  };
}

export const planManagedTunnelAllocation = Effect.fn(
  "iris.connect.tunnels.planManagedTunnelAllocation",
)(function* (input: {
  readonly stage: string;
  readonly baseDomain: string;
  readonly userId: string;
  readonly environmentId: string;
  readonly origin: ManagedTunnelOrigin;
  readonly existing: ManagedTunnelAllocation | null;
}): Effect.fn.Return<ManagedTunnelPlan, TunnelValidationError, Digest.Digest> {
  const originServiceUrl = yield* Effect.fromResult(validateManagedTunnelOrigin(input.origin));
  const endpointKey = yield* deriveManagedEndpointKey({
    stage: input.stage,
    userId: input.userId,
    environmentId: input.environmentId,
  }).pipe(Effect.orDie);
  const hostname = yield* Effect.fromResult(
    managedTunnelHostname(input.stage, input.baseDomain, endpointKey),
  );
  const tunnelName = managedTunnelName(input.stage, endpointKey);
  const endpoints = managedEndpointsForHostname(hostname);

  const existing = input.existing;
  if (existing === null) {
    return {
      endpointKey,
      hostname,
      tunnelName,
      endpointHttp: endpoints.endpointHttp,
      endpointWs: endpoints.endpointWs,
      originServiceUrl,
      action: "create",
      expectedGeneration: 0,
      nextGeneration: 1,
    };
  }

  const sameOrigin =
    existing.origin !== null &&
    normalizeHost(existing.origin.localHttpHost) === normalizeHost(input.origin.localHttpHost) &&
    existing.origin.localHttpPort === input.origin.localHttpPort;

  const reusable =
    existing.tunnelId !== null &&
    existing.dnsRecordId !== null &&
    existing.readyAt !== null &&
    existing.tunnelReleasedAt === null &&
    existing.hostname === hostname &&
    sameOrigin;

  return {
    endpointKey,
    hostname,
    tunnelName,
    endpointHttp: endpoints.endpointHttp,
    endpointWs: endpoints.endpointWs,
    originServiceUrl,
    action: reusable ? "reuse" : "reconfigure",
    expectedGeneration: existing.generation,
    nextGeneration: reusable ? existing.generation : existing.generation + 1,
  };
});

export function planGenerationLockedReclamation(input: {
  readonly current: ManagedTunnelAllocation | null;
  readonly expectedGeneration: number;
  readonly expectedTunnelId?: string;
  readonly nowMs: number;
  readonly idleThresholdMs: number;
}): ManagedTunnelReclamationPlan {
  const { current } = input;
  if (current === null) {
    return { decision: "skip", reason: "not_found" };
  }
  if (current.tunnelReleasedAt !== null) {
    return { decision: "skip", reason: "already_released" };
  }
  if (current.generation !== input.expectedGeneration) {
    return { decision: "skip", reason: "generation_mismatch" };
  }
  if (current.tunnelId === null) {
    return { decision: "skip", reason: "missing_tunnel_id" };
  }
  if (input.expectedTunnelId !== undefined && current.tunnelId !== input.expectedTunnelId) {
    return { decision: "skip", reason: "tunnel_mismatch" };
  }
  if (input.nowMs - current.updatedAt < input.idleThresholdMs) {
    return { decision: "skip", reason: "not_idle" };
  }
  return {
    decision: "reclaim",
    tunnelId: current.tunnelId,
    dnsRecordId: current.dnsRecordId,
    expectedGeneration: current.generation,
    nextGeneration: current.generation + 1,
  };
}
