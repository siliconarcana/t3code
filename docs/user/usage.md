# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs. Work Lathe does in the background, such as thread titles, commit and pull request text, review guides, and the roadmap steward, appears under **Breakdown** as its own rows, named for what it was for.

- **Usage access**: Lathe reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<lathe-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `LATHE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<lathe-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage providers → Add source**, pick **CLIProxyAPI hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.

## Connect a modelproxy gateway

A modelproxy gateway rotates requests across a pool of subscription accounts. To watch that pool, open **Settings → Providers → Usage providers → Add source**, pick **modelproxy gateway**, and enter the gateway URL with the OIDC issuer, client ID, and client secret of the gateway's Lathe client. Choose **Sign in** on the source's row: Lathe shows a short device code and a link. Open the link in any browser, on any device, confirm the code, and sign in with your password and second factor (a passkey or an authenticator code). The row updates when you finish, and the server keeps and refreshes the session.

- **Header pill**: Shows the account the gateway is serving, its session and weekly windows against the gateway's rotation threshold, and how long the pool is forecast to last. One environment with the gateway is enough; the pill appears on threads from every environment. Hover it for every pooled account, what each is doing (serving, ready, cooling, spent, needing a login), and the metered fallback the gateway spills to when the pool is spent.
- **Offline handling**: A single missed read, such as a laptop waking before its network does, keeps the last reading. The pill shows the gateway offline only after two missed refresh intervals, and reads again as soon as you return to Lathe.
- **Account list**: The same accounts appear under **Usage → Limits**, grouped by provider with usable accounts above spent or paused ones. Click an account to see every window and when it resets. Choose rings or meters for the one-line summary under **Settings → General → Gateway account summary**. While the list is showing it updates live from the gateway's stream; a green dot beside the gateway's name means the stream is connected, and a grey dot means the list may lag. Otherwise Lathe reads the gateway every few minutes, and a gateway too old to stream is read every five seconds while the list shows.

### Pick models the gateway routes

A gateway can serve a model name from another upstream, for example `kimi-k3` from OpenRouter. To offer those names in the model picker, open the Claude instance that sends its requests through the gateway under **Settings → Providers** and turn on **Show gateway routed models**. Each routed name then appears in that instance's picker with the upstream beside it, such as **Claude (iris) · OpenRouter**, and route changes on the gateway reach the picker within one refresh.

The switch is off by default because Lathe cannot tell which gateway, if any, a Claude instance talks to. Routes come from a modelproxy source on the same environment as the Claude instance, so that environment needs its own signed-in source. If the gateway cannot be read for a while, the picker keeps the routes it last saw.
