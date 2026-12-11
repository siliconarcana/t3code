# Iris v2 Architecture & Migration Spec

> [!IMPORTANT]
> **Goal:** Rewrite `modelproxy` (Iris) from Go on AWS into TypeScript + **Effect 4** + **Alchemy** inside the **Lathe monorepo** (`t3code-fork`), running on **Cloudflare Workers + SQLite Durable Objects** with a tiny stateless **Fly.io auto-suspend egress shim**, unifying both the **LLM multi-account gateway** and the **Lathe environment-connect / mobile-push relay** onto a single zero-committed-spend control plane instrumented with **`libo11y`**.

---

## 1. Empirical Foundation (Spikes 0 & 0b)

Before committing to this topology, we empirically tested all 11 upstream provider endpoints from both Cloudflare Workers/DO and Fly.io (`iad`):

| Upstream Surface                                                                        | Cloudflare Worker (`ATL`) & DO (`DEN`)     | Fly.io (`iad`)                    | Conclusion                                                                                |
| --------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------- | ----------------------------------------------------------------------------------------- |
| Anthropic Messages, `/api/oauth/usage`, `platform.claude.com/v1/oauth/token`            | **PASS** (`401`/`400` JSON, 45–88 ms)      | **PASS** (48–156 ms)              | Works from either; routing consumer OAuth via Fly avoids CF Workers `AS13335` reputation. |
| `chatgpt.com/backend-api/{codex/responses,codex/models,wham/usage}`                     | **BLOCKED** (`403` HTML in 8 ms at CF WAF) | **PASS** (`401` JSON, 180–218 ms) | **Requires non-CF egress** (`AS13335` hard-blocked by OpenAI WAF on `chatgpt.com`).       |
| `auth.openai.com/oauth/token`, `api.openai.com/v1/responses`                            | **PASS** (`401` JSON)                      | **PASS**                          | Works from either.                                                                        |
| `openrouter.ai/api/v1/*`                                                                | **PASS** (`200` JSON, 20–102 ms)           | **PASS** (84 ms)                  | Metered developer API; direct from CF or via Fly.                                         |
| Google Antigravity CCPA (`daily-cloudcode-pa.googleapis.com`) & `oauth2.googleapis.com` | **PASS** (`401` JSON, 100–129 ms)          | **PASS** (47–61 ms)               | Works from either; configurable via Fly for consumer OAuth parity.                        |

**Resulting cost posture (~$0/mo incremental committed spend):**

- **Cloudflare Workers + SQLite DOs + R2 + Queues + Static Assets:** Fits inside existing Cloudflare Workers Paid plan ($5/mo account-wide base).
- **Fly.io Stateless Egress Shim (`iad`, `shared-cpu-1x`, 256–512 MB, `auto_stop = "suspend"`, `min_machines_running = 0`, zero volume):** Fits inside Fly's $5/mo Free-plan usage credit (~$0.50–$2/mo effective usage).
- **Retired external paid dependencies:** AWS EC2 + EBS + Envoy ingress, PlanetScale (from `infra/relay`), Clerk (from `infra/relay`), Axiom (from `infra/relay`).

---

## 2. System Topology & Data Flows

### 2.1 High-Level Architecture

```mermaid
flowchart TD
    subgraph Clients["Clients (Workstations, Mobile, Browsers)"]
        CLI["Claude Code / Codex / Antigravity / Jev"]
        Lathe["Lathe Desktop, Web, Mobile & Peer Servers"]
        Browser["Iris Control Plane Web UX & /mini"]
    end

    subgraph CF["Cloudflare Edge (Alchemy + Effect 4 + @libo11y/workers)"]
        Worker["Iris Edge Worker (iris.ainslies.us)\n• Direct Keycloak OIDC & Machine JWT (JWKS)\n• DPoP + Ed25519 Connect Auth\n• LLM Streaming Data Plane & Translators\n• Effect RPC / Hibernating WS Router\n• Temporary v1 /api/* Cutover Shim\n• Static UX Assets + @libo11y RUM Proxy"]

        GatewayDO["GatewayDO (SQLite DO, enam)\n• Accounts & AES-GCM Credentials\n• Quota, Health, Reset Credits, Routes\n• Selection, Caps, Circuits, Admission\n• Per-Account OAuth Refresh Semaphores\n• Push Relogin State Machine\n• Smart Alarms & Status WS Hub"]

        LogDO["LogDO (SQLite DO, enam)\n• requests & quota_obs\n• Transactional spend_rollups_hourly\n• Live Log Tail WS Hub\n• Retention Pruning Alarm"]

        ConnectDO["ConnectDO (SQLite DO, enam)\n• Environment Links & Credentials\n• Managed CF Tunnel Allocations\n• DPoP Bootstrap Minting\n• Peer Discovery & Presence WS Hub\n• Mobile Devices & Live Activities\n• Agent Activity & Delivery Attempts"]

        HookDO["HookInboxDO (per-link SQLite DO)\n• Ordered Offline Webhook Buffer\n• Alarm-Driven Retry Delivery"]

        Queues["CF Queues\n• APNs Delivery & DLQ\n• FCM Delivery & DLQ"]
        R2["R2 Private Bucket\n• Encrypted GatewayDO Snapshots\n• Mobile Source Maps"]
    end

    subgraph Fly["Fly.io (iad, auto_stop=suspend, 0 volume)"]
        Shim["iris-egress (~40-line stateless relay)\n• HMAC-SHA256 Request Auth\n• Streaming HTTP Pass-Through"]
    end

    subgraph Upstreams["Upstream Providers & O11y"]
        Providers["Anthropic · ChatGPT/Codex · Antigravity\nOpenAI API · OpenRouter"]
        O11y["OTLP/HTTP Endpoint (Ainslies o11y -> future off-AWS o11y)"]
        Push["APNs & FCM"]
    end

    CLI --> Worker
    Lathe --> Worker
    Browser --> Worker

    Worker -->|"DO RPC (acquire / complete)"| GatewayDO
    Worker -->|"DO RPC (append / query)"| LogDO
    Worker -->|"DO RPC / WS"| ConnectDO
    Worker --> HookDO
    ConnectDO --> Queues
    Queues --> Push
    GatewayDO --> R2
    Worker -->|"EgressTransport (fly-relay)"| Shim
    GatewayDO -->|"OAuth refresh / probes"| Shim
    Shim --> Providers
    Worker -.->|"EgressTransport (direct, optional)"| Providers
    Worker -.->|"waitUntil OTLP/HTTP"| O11y
```

### 2.2 Inference Turn Sequence (Split Data Plane / Control Plane)

Long-running 2–10 minute LLM streams and up to 32 MiB request payloads **never enter a Durable Object**. The Worker streams directly; `GatewayDO` only performs fast control-plane coordination (< 2 ms warm RPC):

```mermaid
sequenceDiagram
    participant C as Client (Claude / Codex / Antigravity)
    participant W as Iris Edge Worker (Stateless)
    participant G as GatewayDO (SQLite + Memory)
    participant S as Fly.io Egress Shim (iad)
    participant U as Upstream Provider
    participant L as LogDO (SQLite)

    C->>W: POST /v1/messages (or /codex/v1/responses, /antigravity/...)
    W->>W: Verify JWT, inspect model & route metadata (byte-level, no full JSON parse on passthrough)
    W->>G: RPC acquire(provider, model, sessionKey, estimatedCost, excluded[])
    G->>G: Select account (tier/sticky/pin/cooldown/circuit/admission), reserve cap
    opt Token expiring within 5m
        G->>S: Single-flight OAuth refresh (Effect.Semaphore per account)
        S->>U: POST /oauth/token
        U-->>S: New access + rotated refresh token
        S-->>G: Token payload
        G->>G: Encrypt (AES-GCM) & persist to DO SQLite
    end
    G-->>W: Lease { leaseId, account, accessToken, targetRoute, egressMode }
    W->>W: Apply byte-level UUID/model surgery OR stream translation / Tool Shim
    W->>S: Stream upstream request (HMAC-signed envelope)
    S->>U: Forward stream
    U-->>S: Response status, quota headers, SSE stream
    S-->>W: Stream response back
    alt Retryable / quota 429 before first byte committed
        W->>G: RPC failAndReacquire(leaseId, status, headers, bodySnippet)
        G-->>W: Next Lease (or fallback route)
    else Committed response
        W-->>C: Stream bytes immediately (tapping head/tail 64 KiB for usage)
        W->>G: waitUntil: complete(leaseId, status, headers, usage, latencyMs)
        W->>L: waitUntil: append(requestLogEntry, traceId)
        G-->>G: Update quota/spend/forecast, push tiny WS delta to Lathe & UX
    end
```

### 2.3 Environment Connect Sequence (Direct Client ↔ Machine Data Path)

Identical security invariant to [06_t3-connect.md](file:///fast/code/t3code-fork/docs/internals/06_t3-connect.md): `ConnectDO` is a **trusted broker**, never in the data path of regular Lathe client ↔ environment WebSockets:

```mermaid
sequenceDiagram
    participant Client as Lathe Client / Peer Lathe
    participant W as Iris Edge Worker
    participant CDO as ConnectDO (SQLite DO)
    participant Env as Target Lathe Environment (behind CF Tunnel)

    Client->>W: ConnectRequest (Keycloak JWT + DPoP proof)
    W->>CDO: RPC connectEnvironment(userId, envId, dpopThumbprint)
    CDO->>CDO: Verify link, replay-guard DPoP jti, resolve managed tunnel origin
    CDO->>Env: Signed Ed25519 mint-bootstrap request (bound to client DPoP thumbprint)
    Env-->>CDO: Signed one-time bootstrap credential
    CDO-->>W: { endpointUrl, bootstrapCredential }
    W-->>Client: { endpointUrl, bootstrapCredential }
    Client->>Env: Direct HTTPS/WSS redeem bootstrap + DPoP proof -> Environment Session
```

---

## 3. Monorepo Layout inside `t3code-fork`

Iris moves directly into `/fast/code/t3code-fork` using its native workspace toolchain (`pnpm`, `vite-plus`, `effect` 4 catalog, `effect-tsgo`, `alchemy`):

```text
t3code-fork/
├── packages/
│   ├── iris-contract/          # @lathe/iris-contract
│   │   ├── src/
│   │   │   ├── rpc.ts          # Effect 4 Rpc definitions (Gateway, Logs, Connect, Ops)
│   │   │   ├── events.ts       # Typed WS delta frame union (status, logins, logs, env presence)
│   │   │   ├── status.ts       # Canonical AccountStatus, UsageWindow, ResetCredits, Runway, Route
│   │   │   ├── connect.ts      # Environment links, tunnels, peer discovery, mobile push schemas
│   │   │   ├── relogin.ts      # Paste & Device login session state machine schemas
│   │   │   ├── spend.ts        # Spend breakdown & rollup query/response schemas
│   │   │   └── backup.ts       # Encrypted snapshot manifest & restore schemas
│   │   └── package.json        # Imported directly by infra/iris, apps/iris-web, apps/server (Lathe)
│   │
│   └── iris-core/              # @lathe/iris-core (100% pure Effect 4, zero runtime/DOM/CF imports)
│       ├── src/
│       │   ├── selector/       # Tier policy, stickyByClass, operatorPin, cooldown, circuits, admission
│       │   ├── quota/          # Header parsing (Anthropic, Codex, Antigravity), window rollover
│       │   ├── billing/        # Pricing catalog, OpenAI/OpenRouter/Jev spend math & cap reservation
│       │   ├── forecast/       # Consumption rate tracker & fleet runway simulator
│       │   ├── message/        # Byte-level Anthropic UUID & model surgery (cache-preserving!)
│       │   ├── translate/
│       │   │   ├── openai/     # Anthropic Messages <-> OpenAI Responses (request + SSE stream)
│       │   │   └── antigravity/# Anthropic Messages <-> Antigravity CCPA (request + SSE stream)
│       │   ├── codexshim/      # Tool flattening, hosted search drop, 64-char name map + restore
│       │   ├── jev/            # Decision Route contract & validator (ADR 0012)
│       │   ├── relogin/        # Pure paste/device OAuth state machine + identity check
│       │   ├── crypto/         # WebCrypto AES-GCM envelope encryption & credential fingerprinting
│       │   └── egress/         # EgressTransport service tag + HMAC envelope signer/verifier
│       └── test/golden/        # Golden fixtures extracted from Go modelproxy's 25k LOC test suite
│
├── infra/
│   ├── iris/                   # @lathe/iris (Alchemy + Cloudflare Workers + Durable Objects)
│   │   ├── alchemy.run.ts      # Stack: Worker, GatewayDO, LogDO, ConnectDO, HookInboxDO, R2, Queues, Assets
│   │   └── src/
│   │       ├── worker.ts       # Edge router, auth, LLM data plane, RPC/WS router, RUM proxy, v1 shim
│   │       ├── auth/           # Keycloak JWKS verifier, OIDC browser session, DPoP, Ed25519 proofs
│   │       ├── proxy/          # Anthropic, OpenAI, OpenRouter, Codex, Antigravity, Jev streaming handlers
│   │       ├── do/
│   │       │   ├── GatewayDO.ts
│   │       │   ├── LogDO.ts
│   │       │   ├── ConnectDO.ts
│   │       │   └── HookInboxDO.ts
│   │       ├── connect/        # Ported from infra/relay: tunnels, APNs/FCM queues, live activities, hooks
│   │       ├── compat/v1.ts    # Temporary /api/* cutover shim (deleted after Lathe switches to v2)
│   │       └── o11y.ts         # @libo11y/workers + @libo11y/effect setup & metrics
│   │
│   └── iris-egress/            # @lathe/iris-egress (Fly.io auto-suspend stateless streaming shim)
│       ├── fly.toml            # iad, shared-cpu-1x, 256-512MB, auto_stop="suspend", min=0
│       ├── Dockerfile
│       └── src/server.ts       # ~40-line Bun/Node streaming forwarder with HMAC + host allowlist
│
└── apps/
    └── iris-web/               # @lathe/iris-web (Rethought Operator Control Plane UX + /mini PWA)
        └── src/                # React + @effect/atom-react + TanStack Router + @base-ui/react + @libo11y/rum
```

> [!NOTE]
> **What stays outside Cloudflare:**
>
> - **Local CLI (`packages/iris-cli` or subcommands on `lathe iris ...`):** `login`, `route`, `accounts`, `status`, `doctor`, `backup`, `migrate-from-go`, `import`, `import-codex`, and local loopback `forward` fail-open relay.
> - **`seed` (`chromedp` + IMAP):** Stays a standalone local automation script (cannot run in a Worker).

---

## 4. Durable Objects & SQLite Data Model (`@effect/sql-sqlite-do`)

All DOs follow the exact Effect 4 + Alchemy pattern established in [HookInboxObject.ts](file:///fast/code/t3code-fork/infra/relay/src/hooks/HookInboxObject.ts): `SqliteClient.layer({ storage: state.raw.storage })` inside the per-object scope, schema migrations at cold-start hydration, and **zero** `blockConcurrencyWhile` over network calls.

### 4.1 `GatewayDO` (Singleton, `locationHint: "enam"`)

**SQLite Tables:**

- `accounts` `(id TEXT PK, name TEXT UNIQUE, alias TEXT, provider TEXT, type TEXT, priority INT, disabled INT, pending_login INT, created_at INT, updated_at INT)`
- `credentials` `(account_id TEXT PK, cipher_blob BLOB, iv BLOB, key_version INT, fingerprint TEXT, account_ext_id TEXT, expires_at INT, updated_at INT)`
  - Envelope-encrypted with **AES-256-GCM** using a Worker Secret `IRIS_CREDENTIAL_KEK` (versioned so key rotation is trivial). Raw SQLite exports and R2 snapshots never contain plaintext tokens.
- `quota_state` `(account_id TEXT PK, util_5h REAL, has_5h INT, reset_5h INT, util_7d REAL, has_7d INT, reset_7d INT, per_model_json TEXT, credits INT, observed_at INT)`
- `account_health` `(account_id TEXT PK, state TEXT, fingerprint TEXT, message TEXT, detected_at INT)`
- `reset_credits` `(account_id TEXT PK, weekly INT, usable_now INT, fable INT, next_weekly_json TEXT, next_fable_json TEXT, checked_at INT)`
- `routes` `(kind TEXT, from_model TEXT, to_model TEXT, provider TEXT, pricing_json TEXT, updated_at INT, PRIMARY KEY (kind, from_model))`
- `settings` `(key TEXT PK, value_json TEXT, updated_at INT)` — stores rotation thresholds, OpenRouter cap/window, **per-provider egress policy** (`fly-relay` vs `direct`), probe cadence, active-window idle timeout.
- `identity_names` `(identity TEXT PK, display_name TEXT)`
- `retired_accounts` `(id TEXT PK, retired_at INT)` — prevents late refresh/login from resurrecting deleted slots.
- `spend_ledger_window` `(provider TEXT, account_id TEXT, window_key TEXT, spend_usd REAL, updated_at INT, PRIMARY KEY (provider, account_id, window_key))` — authoritative cap accounting surviving deleted accounts.

**In-Memory Coordination State (reconstructed/ephemeral across hibernation):**

- `stickyByClass`, `operatorPin` (in-memory only, auto-clears on move), `reservedByProvider` (with TTL lease expiry so crashed Workers never leak cap!), `cooldownUntil`, `circuits`, `admission` semaphores, `forecast.Tracker`, `resetAttempts` idempotency map (also persisted briefly in SQLite if crossing hibernation!), `reloginSessions`, per-account `Effect.Semaphore(1)` for single-flight OAuth refresh.

**Smart DO Alarms (Cost & Wake-Aware):**

- Single multiplexed alarm scheduler (`nextDueAt = min(probeDue, forecastDue, reloginPollDue, leaseSweepDue, backupDue)`).
- **Adaptive probe cadence:** When traffic occurred within the last 30 minutes, probe idle OAuth accounts on normal cadence (e.g. every 15 min staggered). When the fleet is idle overnight, back off probes (e.g. every 2–4 hours or pause until next request) so alarms don't needlessly wake the Fly egress shim at 3 AM.

**Encrypted R2 Snapshot & AWS Migration:**

- On any credential/account/route mutation (debounced) or manual trigger, `GatewayDO` serializes its encrypted SQLite tables + schema version into a signed envelope and writes `snapshots/latest.bin` + timestamped snapshots to private R2.
- One-command CLI (`iris migrate --config /path/config.json --state /path/state.json`) parses the existing Go files locally, pushes them over authenticated RPC to `GatewayDO.importLegacyState`, encrypts credentials on ingest, and immediately takes an R2 snapshot.

### 4.2 `LogDO` (Singleton, `locationHint: "enam"`)

Separating `LogDO` from `GatewayDO` guarantees heavy spend/log queries never touch hot-path `acquire()` latency and gives logs a dedicated 10 GB SQLite ceiling.

**SQLite Tables:**

- `requests` — same columns as Go [store.go](file:///home/jamesainslie/.t3f/worktrees/modelproxy/lathe-652f46eb-7b1ad57d22e1f16e/internal/reqlog/store.go) **plus `trace_id TEXT` and `environment_id TEXT`** (links every LLM turn to its `libo11y` trace and originating Lathe machine!).
- `quota_obs` `(at INT, account TEXT, win TEXT, util REAL, reset_at INT)`
- **`spend_rollups_hourly`** _(critical for DO SQLite row-read economics!)_:
  ```sql
  CREATE TABLE spend_rollups_hourly (
    hour_ms               INTEGER NOT NULL,
    kind                  TEXT NOT NULL,
    provider              TEXT NOT NULL,
    model                 TEXT NOT NULL,
    account               TEXT NOT NULL,
    account_type          TEXT NOT NULL,
    identity              TEXT NOT NULL,
    req_count             INTEGER NOT NULL DEFAULT 0,
    err_count             INTEGER NOT NULL DEFAULT 0,
    input_tokens          INTEGER NOT NULL DEFAULT 0,
    output_tokens         INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd              REAL NOT NULL DEFAULT 0,
    cost_unknown_count    INTEGER NOT NULL DEFAULT 0,
    questions             INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour_ms, kind, provider, model, account, account_type, identity)
  );
  ```
  - Updated atomically inside the same transaction as `INSERT INTO requests`.
  - Month/quarter `/spend` and `/summary` queries read **hundreds** of rollup rows instead of scanning millions of raw rows (orders of magnitude faster and practically zero DO row-read cost).
- **Retention Alarm:** Hourly/daily prune of `requests` older than `retainDays` (default 30–90 days) while keeping `spend_rollups_hourly` indefinitely (tiny footprint).
- **Live Tail WS Hub:** Hibernatable WebSockets subscribed to filtered `LogAppended` frames.

### 4.3 `ConnectDO` + `HookInboxDO` (Full Consolidation of `infra/relay`)

Ports **100%** of [infra/relay](file:///fast/code/t3code-fork/infra/relay/src/persistence/schema.ts) from PlanetScale + Clerk + Axiom onto `@effect/sql-sqlite-do` + Keycloak/Iris auth + `@libo11y/workers`:

**SQLite Tables in `ConnectDO` (direct 1:1 port of the 10 Postgres tables):**

1. `environment_links` (user_id, environment_id, label, public_key, endpoint_http/ws, provider_kind, notifications/live_activities/managed_tunnels/hold_webhooks flags, created_by_device_id, revoked_at)
2. `managed_endpoint_allocations` (user_id, environment_id, hostname, tunnel_id, tunnel_name, dns_record_id, ready_at, recovery fields, tunnel_released_at, origin_json, `generation`)
3. `environment_credentials` (credential_id, environment_id, public_key, credential_hash, revoked_at)
4. `dpop_proofs` (thumbprint, jti, iat, expires_at — pruned by DO Alarm)
5. `upstream_api_pauses` (api, paused_until_ms — Cloudflare API 429 shared backoff)
6. `managed_tunnel_limits` (user_id, max_tunnels)
7. `mobile_devices` (user_id, device_id, label, platform `ios|android`, push_token, push_to_start_token, aps_environment, preferences_json)
8. `live_activities` (user_id, device_id, activity_push_token, remote_start timestamps, last_aggregate_json)
9. `agent_activity_rows` (environment_id, environment_public_key, thread_id, state_json, updated_at)
10. `delivery_attempts` (id, created_at, user_id, environment_id, thread_id, device_id, kind, source_job_id, apns/fcm status & errors — pruned by retention Alarm)

**Preserved Components:**

- **Auth swap:** Replace Clerk JWT verification in `infra/relay/src/http/Api.ts` with Iris's Keycloak OIDC / machine JWT verifier (keeping **DPoP ES256** client proofs and **Ed25519** relay↔environment mutual auth completely intact!).
- **Managed Cloudflare Tunnels:** Keep `ManagedEndpointProvider`, `generation`-locked reclamation, anti-hijack/anti-SSRF rules, and Cloudflare Tunnel DNS zone automation via `@distilled.cloud/cloudflare`.
- **Offline Webhooks:** Keep per-link **`HookInboxDO`** (already SQLite DO!) unchanged.
- **Mobile Push & Live Activities:** Keep Cloudflare Queues (`APNsDeliveryQueue` + DLQ, `FCMDeliveryQueue` + DLQ) and APNs/FCM clients.
- **Mobile Source Maps:** Store in Iris's private R2 bucket (replaces separate Axiom/R2 plumbing).
- **New Synergy — Automatic Peer Discovery & Live Presence:** Because `ConnectDO` holds all linked Lathe environments for your identity, Lathe instances receive live `EnvironmentPresenceChanged` deltas over `/v2/ws` and can discover/link sibling machines (`zeus`, `hephaestus`, `incus`, laptop) with zero manual pairing-code copy-paste.

---

## 5. Fly.io Stateless Egress Shim (`infra/iris-egress`)

A minimal (~40–60 LOC) Bun/Node HTTP server deployed to Fly.io (`iad`, `shared-cpu-1x`, 256–512 MB, `auto_stop_machines = "suspend"`, `min_machines_running = 0`, no volumes).

### 5.1 Wire Protocol (Worker → Fly Shim)

- **Endpoint:** `POST /relay` (or path-preserved `/*` with explicit target header)
- **Authentication & Replay Protection:**
  - `X-Iris-Egress-Target`: exact upstream HTTPS URL (validated against a strict **hostname allowlist**: `api.anthropic.com`, `platform.claude.com`, `chatgpt.com`, `auth.openai.com`, `api.openai.com`, `openrouter.ai`, `daily-cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, `www.googleapis.com`).
  - `X-Iris-Egress-Ts`: Unix milliseconds (rejected if `|now - ts| > 30s`).
  - `X-Iris-Egress-Sig`: `HMAC-SHA256(EGRESS_SHARED_SECRET, "${method}\n${target}\n${ts}")` verified with constant-time compare.
  - `X-Iris-Egress-Method`: original HTTP method (`GET`, `POST`, etc.).
  - `traceparent`: forwarded to shim for span correlation (stripped before sending to upstream provider!).
- **Streaming & Header Hygiene:**
  - Strips all `X-Iris-Egress-*`, `cf-*`, `fly-*`, and hop-by-hop headers before calling `fetch(target, { method, headers, body: req.body, redirect: "manual" })`.
  - Streams request and response bodies directly with zero buffering (`duplex: "half"`).
  - Returns upstream status, headers (filtering hop-by-hop), and raw body stream untouched.
- **Idle / Long-TTFT Guard:**
  - Fly's edge proxy drops completely silent HTTP connections after ~60s before headers arrive. Streaming Anthropic/Codex calls return headers quickly (and Anthropic sends SSE `ping` events); for rare slow non-streaming calls (e.g. long Jev/non-streamed turns), `EgressTransport` supports an optional chunked keepalive framing mode if needed, tested explicitly during Phase 1.

### 5.2 Effect `EgressTransport` Layer

```ts
export class EgressTransport extends Context.Service<
  EgressTransport,
  {
    readonly fetch: (
      provider: ProviderId,
      request: Request,
    ) => Effect.Effect<Response, EgressTransportError>;
  }
>()("@lathe/iris/EgressTransport") {}
```

- Reads per-provider policy from `GatewayDO` settings (cached briefly in Worker isolate):
  - Default: `anthropic`, `openai_codex`, `antigravity` → `fly-relay`; `openrouter`, `openai_api` → configurable (`fly-relay` or `direct`).
  - Flipping any provider between `fly-relay` and `direct` is a live toggle in the Iris UX—zero deploy needed.

---

## 6. Revamped Wire Protocol & Lathe ↔ Iris Contract (`@lathe/iris-contract`)

### 6.1 What We're Replacing

| Old Go Protocol                                        | Pain Point                                                                                                                          | Iris v2 Replacement                                                                                                    |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /api/status` + `GET /api/status/stream` (SSE)     | Re-marshals full 30 KB JSON snapshot on every change; 1s internal lock poll; Lathe duplicates `accountState()` & window expiry math | **Single Hibernatable WebSocket (`/v2/ws`)**: Effect 4 RPC + initial canonical snapshot + ~100-byte typed delta frames |
| `POST/GET/DELETE /api/accounts/:name/login...`         | Lathe spawns a 3-second polling fiber per account for device logins                                                                 | Push-driven `LoginSessionUpdated` deltas over `/v2/ws` (zero polling!)                                                 |
| `POST /api/accounts/:name/reset-credits/redeem`        | Blocks HTTP up to 90s while spending + re-probing                                                                                   | Fast idempotent RPC (`requestId`), streams `ResetCreditSettled` + `AccountQuotaPatched` over `/v2/ws`                  |
| ConnectRPC + Protobuf (`LogService`, `AccountService`) | Separate codegen toolchain (`buf`, `protoc-gen-es`), separate protocol from REST & SSE                                              | Unified **Effect 4 `Rpc`** definitions in `@lathe/iris-contract` (MsgPack/NDJSON over WS + HTTP fallback)              |
| `infra/relay` HTTP API (`RelayApi`)                    | Separate domain, Clerk auth, no live presence stream                                                                                | Hosted on the same Worker + `ConnectDO`, with live `EnvironmentPresenceChanged` pushed over `/v2/ws`                   |

### 6.2 Unified WebSocket Protocol (`/v2/ws`)

- **Transport:** Cloudflare **WebSocket Hibernation API** (`state.acceptWebSocket(ws, tags)`) inside `GatewayDO` (and proxied subscriptions to `LogDO` / `ConnectDO` or dedicated `/v2/ws/logs` & `/v2/ws/connect` sockets — or a thin Worker WS fan-in; **note:** direct DO Hibernating WebSockets per topic—`/v2/ws/gateway`, `/v2/ws/logs`, `/v2/ws/connect`—OR one Worker-terminated socket? Wait: _Cloudflare Hibernatable WebSockets require the client WS to terminate directly on the Durable Object!_ If `GatewayDO` owns `/v2/ws` for status+logins+presence, `ConnectDO` notifies `GatewayDO` via a tiny RPC on environment presence changes (rare!), and `LogDO` owns `/v2/ws/logs` only while the Traffic tab is actually open—**both sockets hibernate at $0 cost!**).
- **Encoding:** Effect 4 RPC with **MsgPack** (binary frames, compact, fast in V8 and Node) negotiated via WebSocket subprotocol (`iris.rpc.v2.msgpack`, fallback `iris.rpc.v2.json`), plus `@libo11y/effect` `gateSocketRpcProtocol` for single-carrier W3C trace propagation.
- **Canonical State & Delta Frames (`@lathe/iris-contract`):**
  - **Initial Hydration:** `GatewaySnapshot` (accounts with server-derived `state`, normalized `windows[]`, `resetCredits`, `health`, `inflight`, `spend`, `routes[]`, `fleetRunway`, `activeLogins[]`, `connectedEnvironments[]`, `egressPolicy`).
  - **Typed Deltas:**
    - `AccountQuotaPatched`
    - `AccountStateChanged` (pause/resume/pin/cooldown/circuit/health)
    - `InflightDelta` (debounced ~100 ms during bursts)
    - `SpendUpdated`
    - `RouteUpserted` / `RouteDeleted`
    - `LoginSessionUpdated` (paste & device state transitions)
    - `ResetCreditSettled`
    - `EnvironmentPresenceChanged` (online/offline/tunnel/endpoint updates)
    - `ForecastUpdated` (sent on 15s cadence only while subscribers are active)
    - `LogEntryAppended` (on `/v2/ws/logs` when Traffic Inspector is open)

### 6.3 Temporary v1 Cutover Shim (`infra/iris/src/compat/v1.ts`)

Because you use Lathe daily to build this, Iris v2 ships with a clean, isolated v1 compatibility adapter mapping:

- `GET /api/status` & `GET /api/status/stream` → projected from `GatewayDO.getSnapshot()` / delta stream
- `POST /api/accounts/{name}/reset-credits/redeem` → calls v2 idempotent redeem RPC and awaits settlement
- `POST/GET/DELETE /api/accounts/{name}/login...` → calls v2 relogin RPCs

Once Lathe (`t3code-fork`) cuts over from [modelproxyApi.ts](file:///fast/code/t3code-fork/apps/server/src/usage/modelproxyApi.ts) & [modelproxyAccountLogin.ts](file:///fast/code/t3code-fork/apps/server/src/usage/modelproxyAccountLogin.ts) to `@lathe/iris-contract` v2, `compat/v1.ts` is deleted in a single clean commit.

---

## 7. Preserving Modelproxy Fidelity (All 14 ADRs & 128 MB Memory Discipline)

Every behavioral invariant from the Go codebase is preserved in `packages/iris-core` and verified against **golden test fixtures extracted directly from Go's 25k LOC test suite**:

| ADR       | Invariant                                                                                                           | Target Module in `packages/iris-core`                           |
| --------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 0001–0006 | OpenAI Responses translation, fidelity contract, cap-gated config pricing, Anthropic error shapes, credential modes | `translate/openai/`, `billing/`, `selector/`                    |
| 0007      | OpenRouter native metered provider & catalog pricing                                                                | `billing/openrouter.ts`, `infra/iris/src/proxy/openrouter.ts`   |
| 0008      | Codex purchased-credits backstop over spent windows                                                                 | `quota/codex.ts`, `selector/`                                   |
| 0009      | Live routes priced at write time                                                                                    | `GatewayDO` route mutation + OpenRouter catalog lookup          |
| 0010–0011 | Codex Routes to OpenRouter + Tool Shim (flatten/drop/shorten + reply restore)                                       | `codexshim/`                                                    |
| 0012      | Jev Decision Route (`POST /v1/jev/decide`), caller budget limiter, reported cost                                    | `jev/`                                                          |
| 0013      | Codex image & search tools riding the subscription pool                                                             | `infra/iris/src/proxy/codex.ts`                                 |
| 0014      | Antigravity Google AI subscription pool (native CCPA `/antigravity` + translated Messages routes)                   | `translate/antigravity/`, `infra/iris/src/proxy/antigravity.ts` |

**Workers 128 MB RAM Rules (Non-Negotiable):**

1. **Native Anthropic pass-through** uses byte/slice surgery (`packages/iris-core/src/message/`)—**never** `JSON.parse` + `JSON.stringify` a 25 MB request containing base64 images.
2. **Response usage extraction** uses a streaming `TransformStream` with a 64 KiB head/tail ring buffer—never buffers full SSE responses in memory.
3. **Translated paths (OpenAI, Antigravity, Codex Tool Shim)** validate only the request envelope, model, and tool declarations with Effect `Schema`—large `messages[].content` image/text payloads pass through without deep Schema cloning.

---

## 8. Observability with `libo11y`

Iris uses your native `@libo11y/workers`, `@libo11y/effect`, and `@libo11y/rum-react` packages directly:

- **Worker Entrypoint:** `instrument()` from `@libo11y/workers` + `@libo11y/effect` `layer()` providing Effect 4 `Tracer`, `Logger`, and `Metrics` layers with `ctx.waitUntil` OTLP/HTTP flushing.
- **DO & Queue Spans:**
  - `traceDurableObjectStub` / `traceDurableObjectMethods` on `GatewayDO`, `LogDO`, `ConnectDO`, `HookInboxDO`
  - `withAlarmSpan` on probe/forecast/relogin/prune/webhook alarms
  - `withQueueBatchSpan` on APNs/FCM delivery queue consumers
- **Distributed Trace Propagation:**
  - `Lathe → Iris Worker (HTTP/WS RPC via @libo11y/effect) → GatewayDO → Fly Egress Shim → Upstream Timing`
  - Every `LogDO` row stores `trace_id` so the UX links straight into your trace viewer.
- **Core Metrics (dirty-aware snapshot-diffing):**
  - `iris.proxy.ttft_ms`, `iris.proxy.duration_ms` (histograms by `provider`, `model`, `route_kind`, `status_class`)
  - `iris.proxy.tokens` & `iris.proxy.spend_usd` (counters by `provider`, `model`, `account_type`, `identity`)
  - `iris.proxy.attempts`, `iris.proxy.fallbacks`, `iris.circuit.trips`, `iris.oauth.refreshes` (by `outcome`)
  - `iris.egress.fly_wake_ms` (tracks Fly auto-suspend cold-wake latency)
  - `iris.connect.tunnels_active`, `iris.connect.bootstrap_mints`, `iris.connect.push_deliveries`
- **Browser RUM:** `apps/iris-web` ships `@libo11y/rum-react` + `@libo11y/rum-tanstack-router`, ingesting through the Worker's built-in `createRumProxy` (authenticated, zero CORS friction).
- **Portability off EKS-1:** OTLP/HTTP endpoint and auth header are single Alchemy secrets (`O11Y_OTLP_ENDPOINT`, `O11Y_OTLP_TOKEN`)—flipping from EKS-1 to your future off-AWS o11y takes one secret update and zero code changes.

---

## 9. Completely Rethought Operator UX (`apps/iris-web` + Lathe Native UI)

Built on the exact stack already in `@lathe/web` (`React`, `@effect/atom-react`, `@tanstack/react-router`, `@base-ui/react`, `@legendapp/list`, `@dnd-kit/sortable`, Tailwind, `@libo11y/rum-react`), served directly from the Iris Worker via Cloudflare Static Assets.

### 9.1 Design Principles (Fixing What Was Painful Before)

1. **Zero SSH / zero `config.json` editing:** Every operational action—adding/reordering accounts, pasting/approving OAuth logins, editing routes, tuning caps/thresholds, switching egress modes, taking/restoring backups—is first-class in the UI.
2. **Command-first ergonomics (`⌘K`):** Any action is 3 keystrokes away (`pin claude-2`, `relogin codex-1`, `redeem weekly`, `route add`, `pause`, `backup now`, `jump to trace`).
3. **One mental model:** Pool capacity, connected Lathe machines, live traffic, and spend live in one coherent workspace—not 4 disconnected pages polling different APIs.
4. **Honest, unambiguous state:** Visually separate _Live_, _Ready_, _Cooling (transient)_, _Paused (operator)_, _Reauth Required (actionable inline)_, and _Suspended (entitlement)_—never lump terminal failures with temporary cooldowns.

### 9.2 Information Architecture (5 Focused Views + `/mini`)

1. **Cockpit (Default Home):**
   - Top fleet strip: live inflight counter, fleet runway prediction, today's metered spend vs. cap, Fly egress shim status (warm/suspended + last wake ms), and connected Lathe machine pills.
   - **Provider Swimlanes** (Claude, Codex, Antigravity, OpenRouter): compact account cards showing active indicator, 5h / 7d / Fable progress bars with countdown timers, banked reset credits with 1-click **Redeem** (live inline progress), and instant action bar (_Pin_, _Pause/Resume_, _Relogin_ drawer, drag handle for priority).
   - **Needs Attention Banner:** Surfaces any `reauthentication_required` or `entitlement_suspended` account at the top with a 1-click inline paste/device OAuth wizard.
2. **Routes & Egress Studio:**
   - Clean split view for **Model Routes**, **Fallback Routes**, and **Codex Routes** (with Tool Shim badge & OpenRouter catalog autocomplete showing live per-token pricing before saving).
   - **Per-Provider Egress Matrix:** Visual toggle (`Fly Shim` vs `Direct`) + live probe test button per provider.
3. **Traffic & Traces (Live Stream):**
   - Virtualized (`@legendapp/list`) real-time stream over `/v2/ws/logs` with instant facet chips (provider, model, account, caller/machine, status, errors only).
   - Slide-over detail drawer showing full attempt/retry/fallback chain, token breakdown (input/output/cache read/cache write), calculated USD cost, and **Open Trace in O11y** deep-link.
4. **Spend & Runway:**
   - Instant rollup charts (Today / 7d / 30d / Custom) powered by `LogDO.spend_rollups_hourly`—grouped by provider, model, account, or caller/machine identity (with inline identity alias editing).
   - Inline spend-cap sliders and forecast runway breakdown.
5. **Machines & Connect:**
   - Live registry of linked Lathe environments (`zeus`, `hephaestus`, `incus`, laptop, mobile), managed Cloudflare Tunnel status, DPoP device approvals, peer-link graph, held webhook inbox viewer/retry, and mobile push delivery diagnostics.
6. **Settings & Recovery + `/mini` PWA:**
   - Rotation thresholds, probe cadence, encrypted R2 snapshots (1-click snapshot + restore), legacy Go config importer.
   - `/mini` compact always-on-top PWA companion powered by the exact same `@effect/atom-react` WS store.

---

## 10. Phased Implementation & Zero-Downtime Cutover Plan

| Phase       | Deliverable                                                                                                                                                                                                                                                                                             | Exit Gate                                                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0** | **Scaffold & Golden Fixtures:** Add `packages/iris-contract`, `packages/iris-core`, `infra/iris`, `infra/iris-egress`, `apps/iris-web` to `t3code-fork`; export golden test vectors from Go `modelproxy` (`openai`, `antigravity`, `codexshim`, `message`, `selector`, `quota`, `billing`, `forecast`). | `vp run typecheck` & `alchemy dev` green; golden fixtures committed.                                                                                      |
| **Phase 1** | **Fly.io Egress Shim + Authenticated Smoke Test:** Deploy `infra/iris-egress` (`iad`, `auto_stop = "suspend"`), wire `EgressTransport`, run real authenticated streaming smoke tests for Anthropic OAuth, Codex, Antigravity, OpenRouter, and verify 60s+ thinking TTFT.                                | All 4 provider pools stream cleanly end-to-end through Worker → Fly shim → upstream.                                                                      |
| **Phase 2** | **`packages/iris-core` Domain Port:** Port selector, quota, billing, forecast, byte-level message surgery, OpenAI & Antigravity translators, Codex Tool Shim, Jev, relogin state machine, AES-GCM crypto.                                                                                               | 100% of Go golden fixtures pass in `vp test run`.                                                                                                         |
| **Phase 3** | **`GatewayDO` + `LogDO` + Proxy Worker + v1 Cutover Shim + `@libo11y/workers`:** Full LLM proxy data plane, DO SQLite schemas + hourly rollups, R2 encrypted backup, legacy `config.json` migration CLI, temporary `/api/*` v1 shim, OTLP traces/metrics flowing.                                       | Staging Iris runs Claude Code, `codex-iris`, Antigravity, Jev, and current Lathe via v1 shim cleanly; latency & memory profiled on 25 MB payloads.        |
| **Phase 4** | **`ConnectDO` + `HookInboxDO` + Mobile Push Queues:** Port all `infra/relay` capabilities onto DO SQLite + Keycloak/DPoP/Ed25519 + CF Tunnels + APNs/FCM queues + live presence deltas.                                                                                                                 | Lathe desktop/mobile link, tunnel provisioning, DPoP bootstrap, offline webhooks, and push notifications pass end-to-end without PlanetScale/Clerk/Axiom. |
| **Phase 5** | **Rethought UX (`apps/iris-web`) + Lathe v2 Cutover:** Ship the new Control Plane SPA (`/mini` included) with `@libo11y/rum-react`; migrate Lathe (`t3code-fork`) off v1 polling/SSE onto `@lathe/iris-contract` Effect RPC over `/v2/ws`; delete `compat/v1.ts`.                                       | Zero polling in Lathe; full operator management via `apps/iris-web` & Lathe native panels.                                                                |
| **Phase 6** | **Production Cutover & AWS Decommission:** Import live AWS `config.json` + `state.json` into `GatewayDO`, cut DNS `iris.ainslies.us` over to Cloudflare Worker, verify all workstations (`fleet health`, `codex-iris`, Lathe), retire AWS EC2 + Envoy + `infra/relay` PlanetScale/Clerk/Axiom.          | Zero AWS spend for Iris; verified R2 encrypted backup/restore drill.                                                                                      |

---

## 11. Locked-In Architectural Decisions

| Area                              | Decision                                                                                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Monorepo placement**            | Inside Lathe (`t3code-fork`): `packages/iris-contract`, `packages/iris-core`, `infra/iris`, `infra/iris-egress`, `apps/iris-web`.                                                                                                                                         |
| **Persistence**                   | **100% Durable Object SQLite (`@effect/sql-sqlite-do`)** across `GatewayDO`, `LogDO`, `ConnectDO`, and `HookInboxDO`—zero PlanetScale, zero Hyperdrive, zero external DB dependencies, 100% local `alchemy dev`.                                                          |
| **Authentication**                | **Direct Keycloak OIDC everywhere**—browser UX (PKCE OIDC session), Lathe Connect (Keycloak JWT + DPoP ES256 + Ed25519 mutual auth), and machine/CLI clients (Keycloak JWT via cached WebCrypto JWKS). Zero Clerk, zero Cloudflare Access.                                |
| **Domain layout**                 | **Single hostname `iris.ainslies.us`** (path-routed: `/v1/*`, `/codex/v1/*`, `/antigravity/*`, `/v2/*`, `/connect/*`, `/rum/*`, temporary `/api/*`, and `/` UX) plus dedicated wildcard tunnel zone for managed Lathe environment tunnels (e.g. `*.tunnels.ainslies.us`). |
| **Staging & Cutover**             | Parallel Alchemy `staging` stage (**`iris-staging.ainslies.us`**) + temporary `/api/*` v1 cutover shim through Phase 5 so daily Claude/Codex/Lathe sessions remain uninterrupted until Phase 6 DNS cutover.                                                               |
| **Wire protocol**                 | **Effect 4 RPC over Hibernatable WebSockets** (MsgPack/NDJSON + typed snapshot/delta frames + `@libo11y/effect` W3C trace propagation).                                                                                                                                   |
| **Upstream egress**               | Stateless **Fly.io auto-suspend streaming shim** (`iad`, `auto_stop = "suspend"`, `min_machines_running = 0`, HMAC-authenticated, $0 within Fly Free credit) via configurable per-provider `EgressTransport` Layer.                                                       |
| **Environment Connect scope**     | **Full consolidation** of `infra/relay` into `ConnectDO` + `HookInboxDO` + CF Queues (environment links, managed CF tunnels, DPoP bootstrap, peer auto-discovery, offline webhooks, APNs/FCM push notifications, Live Activities, mobile source maps in R2).              |
| **Observability**                 | **`@libo11y/workers` + `@libo11y/effect` + `@libo11y/rum-react`** exporting OTLP/HTTP via `ctx.waitUntil` (1-secret flip when Ainslies o11y moves off EKS-1).                                                                                                             |
| **Credential safety & migration** | WebCrypto AES-256-GCM envelope encryption in `GatewayDO` + automated/on-demand encrypted R2 snapshots + one-command migration CLI from legacy AWS `config.json` & `state.json`.                                                                                           |
| **UX**                            | Clean-slate command-first (`⌘K`) operator cockpit in `apps/iris-web` (+ `/mini` PWA) built on `@lathe/web`'s React + `@effect/atom-react` + TanStack Router + `@base-ui/react` stack.                                                                                     |
