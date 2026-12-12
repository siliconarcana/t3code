# CLI reference (`lathe`)

The `lathe` command runs and manages Lathe servers, background services, remote access, threads, workflows, and diagnostics. Run `lathe --help` or `lathe <command> --help` for full flags.

See [Install Lathe](./install.md#command-line) for installation (`curl -fsSL https://raw.githubusercontent.com/jamesainslie/t3code/main/scripts/install.sh | sh`, `irm https://raw.githubusercontent.com/jamesainslie/t3code/main/scripts/install.ps1 | iex`, or `npx @jamesainslie/lathe@latest`).

## Running and connecting

| Command                        | Description                                                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `lathe [path]` / `lathe start` | Start a foreground server and open the web app (optionally in a project directory).                                                 |
| `lathe serve`                  | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                        |
| `lathe app [path]`             | Open a directory as a project/thread in the running desktop app.                                                                    |
| `lathe up`                     | Interactive setup for remote access (Lathe Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `lathe connect`                | Manage Lathe Connect (`lathe connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                  |
| `lathe status`                 | Show how other devices can reach this host (`--json`).                                                                              |
| `lathe pair`                   | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                       |

## Background service and updates

| Command                  | Description                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lathe service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `lathe update [version]` | Update `lathe` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                 |
| `lathe install`          | Install this version as the `lathe` command. To install the background service, run `lathe service install`.                                        |
| `lathe uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.lathe/userdata` and `service.env`).                                     |

## Threads, projects, and workflows

| Command          | Description                                                                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lathe thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-lathe-thread). |
| `lathe project`  | Manage projects on the host (e.g. `lathe project add <path> --track <folder>`).                                                                                                                                  |
| `lathe workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                           |

## Environments, auth, themes, and policy

| Command             | Description                                                                                                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lathe environment` | Name this environment on every device (`lathe environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `lathe auth`        | Manage pairing codes, sessions, and Lathe Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `lathe theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                      |
| `lathe policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                                |

## Diagnostics and maintenance

| Command               | Description                                                                                                |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| `lathe doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `lathe browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `lathe trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `lathe triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Lathe triage playbook.                 |
| `lathe feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
