# Product usage data and diagnostics

Lathe sends no product usage data unless you turn it on. It does send relay connection traces to keep Lathe Connect reliable and fast. Prompts, responses, file contents, and credentials are never included (unless you explicitly approve an [agent feedback](#agent-feedback) card with conversation text attached).

## Product usage events

To share usage data with T3 Tools, the makers of T3 Code, set `LATHE_TELEMETRY_ENABLED=true` in the server's environment before starting it.
The server then sends usage events to T3 Tools' endpoint at `ingest.t3.codes` under a hashed random install ID (plus a hashed Lathe Connect account ID when signed in, and random client device IDs). Events contain provider, catalog model name (non-catalog models report as custom), reasoning effort, permission mode, turn/request outcome, duration, release channel, and token counts.

## Disable telemetry

- **Server / CLI**: Product events are off unless `LATHE_TELEMETRY_ENABLED=true`. To turn off relay tracing, set `LATHE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` before starting. `DO_NOT_TRACK=1` takes precedence over `LATHE_TELEMETRY_ENABLED=true`, so it also keeps product events off. CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`; `CI=false` and `CI=0` do not count) send no relay traces by default unless `LATHE_TELEMETRY_ENABLED=true`.
- **Desktop app**: Export `LATHE_TELEMETRY_ENABLED` or `DO_NOT_TRACK` in your shell profile (macOS/Linux) or user environment variables (Windows) and restart.
- **Managed policy**: Administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) to keep product events off and turn relay tracing off for servers and desktop apps. This does not control traces sent by the hosted web app or mobile clients.
- **Mobile app**: Toggle **Send crash reports** and **Send connection traces** separately in **Settings → About Lathe → Diagnostics**.

## Relay connection diagnostics

Lathe Connect sends connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames) to Axiom. Disabled by the server telemetry opt-outs above or by `LATHE_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED`.

## Agent feedback

Optional tool for agents to report Lathe bugs or missing capabilities. Configure in **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `lathe feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic**: Also sends minimal automated reports (problem kind + tool/command name only—no text or conversation) when an agent hits a Lathe tool failure; enables `lathe feedback` CLI reporting (up to 10/hour).

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `lathe feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the Lathe Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`LATHE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `LATHE_OTLP_HEADERS` / `LATHE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `LATHE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `LATHE_OTLP_*_URL` plus `LATHE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
