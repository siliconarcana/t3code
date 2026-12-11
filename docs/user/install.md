# Install Lathe

Lathe runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install Lathe on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch Lathe first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `lathe` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/jamesainslie/t3code/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/jamesainslie/t3code/main/scripts/install.ps1 | iex
```

Lathe keeps its data in `~/.lathe`, so it runs beside an upstream install. A machine that ran the fork before it became Lathe keeps using its `~/.t3f`; move it to `~/.lathe` yourself while nothing is running if you want the new name. If `~/.local/bin` is not on your `PATH` yet, the installer prints a command to add it (zsh, bash on Linux, and fish). It never replaces a `lathe` that the installer or the desktop app did not create.

Set `LATHE_CHANNEL=nightly` for nightly builds or `LATHE_VERSION=<ver>` to pin a version. To try once without installing, run `npx @jamesainslie/lathe@latest` (requires Node.js; always runs the latest stable release).

| Task                          | Command                                                                    |
| ----------------------------- | -------------------------------------------------------------------------- |
| Start server and open web app | `lathe` (or `lathe ./my-project`)                                          |
| Start server without browser  | `lathe serve`                                                              |
| Set up remote access          | `lathe up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `lathe service install` ([Background service](./background-service.md))    |
| Update                        | `lathe update`                                                             |
| Reclaim database space        | `lathe doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `lathe uninstall`                                                          |

If `lathe` reports a server is already running, connect with `lathe pair` or pass a separate `--base-dir`. Run `lathe --help` for all commands.

### Intel Macs and Windows

The fork ships executables for Apple Silicon Macs and Linux (x64 and arm64). On an Intel Mac, use the desktop app, or build a server from source with Node.js 24 and `vp` ([Install vp](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/jamesainslie/t3code
cd lathe && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download from [GitHub Releases](https://github.com/jamesainslie/t3code/releases). The fork installs as **Lathe** with its own data directory, so it runs alongside the upstream desktop app. Builds are published for macOS (Apple Silicon and Intel) and Linux (AppImage and `.deb`, x64 and arm64).

- **Linux AppImage**: `chmod +x ./Lathe-*.AppImage && ./Lathe-*.AppImage`. Run `uname -m` to pick the file: `x86_64` takes `x86_64.AppImage` or `amd64.deb`, and `aarch64` takes `arm64.AppImage` or `arm64.deb`.
- **Debian / Ubuntu**: `sudo apt install ./Lathe-*.deb`. The package is named `lathe`, so it installs beside upstream's package rather than replacing it. The `.deb` self-updates with a password prompt; if your desktop has none, download the new `.deb` and install it the same way.

### The `lathe` command

The desktop app bundles `lathe` and sets it up on first launch (manage anytime under **Settings → About → lathe command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `lathe app` (or `lathe app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). Lathe manages its own server runtime inside WSL automatically.

## Mobile app

Install from the [App Store](https://apps.apple.com/us/app/lathe-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.lathetools.lathe) (QR codes are also in **Settings → About → Mobile app**). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- Store builds work with both Stable and Nightly servers. Optional Android beta APKs are under [Android beta releases](https://github.com/pingdotgg/t3code/releases?q=android-beta-).
- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Lathe's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
LATHE_CODEX_PROBE_TIMEOUT_MS=60000 LATHE_CLAUDE_PROBE_TIMEOUT_MS=60000 lathe serve
```

| Provider     | Environment variable                  |
| ------------ | ------------------------------------- |
| Codex        | `LATHE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `LATHE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `LATHE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `LATHE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `LATHE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `LATHE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `LATHE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `LATHE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `LATHE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `LATHE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how Lathe works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating Lathe](./updating.md): keep apps, servers, and providers up to date.
