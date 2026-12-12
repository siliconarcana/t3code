# Settings and project overrides

Lathe separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

- **All environments**: Bulk-edits every currently connected environment (offline environments keep their values). Controls show **Mixed** where environments disagree.
- **Project scope**: Creates a project override for that setting without changing environment defaults. Settings that cannot be overridden appear read-only.
- **Inheritance order**: `Project override` → `Environment setting` → `lathe.json` in the repo → `Built-in default`. Leave a setting on **Inherit** to defer to the next tier.
- Click the **layers icon** beside a server setting to inspect its inheritance chain, jump to overriding projects, or **Reset all** back to the environment default.
- **Per-project providers**: With a project selected in **Settings → Providers**, toggling a provider enables or disables it for that project only (in either direction). Running turns finish; no new turns start on a disabled provider.

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**).
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, Lathe generates a two-character monogram (or single CJK character) from the project name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).

## Worktree settings

Configure worktrees in **Settings → Worktrees** (environment default or project override):

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; Lathe names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Branch naming**: Choose a static prefix (default `lathe/`), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. Falls back to the temporary branch name if generation fails or collides.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `lathe.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `lathe.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (macOS beta)**: Enable **Settings → Labs → Fast worktree checkout** (Git 2.42+) to clone new worktrees via APFS copy-on-write from a local cache. Falls back to normal checkout for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- **Triggers**: Inactive days, days after settlement (`0` = next cleanup), merged PRs (including GitHub squash/rebase merges into the default branch), or settled/archived threads with no commits beyond the default branch.
- **Safety**: Active sessions and shared worktrees are never removed. **Keep worktrees with local changes** defaults to **Uncommitted changes** (protects tracked edits and untracked files; removes ignored files like `.env`/build output). Choose **Any local files** (also protects ignored files except `node_modules`) or **Edited tracked files** (protects tracked edits only).
- **Delete with deleted threads**: Enable **Delete worktrees with deleted threads** to automatically clean up safe worktrees once their last thread is deleted.
- **Scratch folders**: Inactive and settled rules also apply to [no-project scratch folders](./thread-sidebar.md#start-without-a-project) (skipped if they contain a Git repo or enabled scheduled task). Because scratch files aren't in Git, deleted files cannot be recovered.
- **Manual run**: Click **Delete now** to run rules immediately and inspect what was removed, kept, or orphaned (untracked folders are listed but never auto-deleted).
- **Captures and logs**: Browser captures and rotated logs have separate machine-wide retention periods.

## Agent thread history

Agents can read other threads to pick up earlier work, for example when you [continue a thread in a new one](./thread-sidebar.md#continue-work-in-a-new-thread). On web and desktop, open **Settings → Browser** and find **Agent access**; on mobile, open **Settings → Threads**. Select a project to override the environment's value.

**Agent thread history** sets which threads an agent can read:

- **Off**: No other threads.
- **Referenced threads** (default): Threads you reference in a message, and the thread a continuation started from.
- **This project**: Any thread in the same project. Agents can also search for threads.
- **All projects**: Any thread in the environment, with search across projects.

Referenced threads stay readable at every level except **Off**, even when they belong to another project. Archived threads can be read like active ones. Turning access on from **Off** applies from a thread's next session; other changes, including lowering it, apply immediately.

**Recent turns in full** (0 to 10, default 3) sets how many of a thread's latest turns an agent reads in detail. Earlier turns are reduced to one-line outcomes, and the agent can ask for specific ones in full.

## Sync from another Lathe install

On web or desktop, open **Settings → Projects & threads** with **All projects** selected. Choose the environment running your fork in the breadcrumb, or use **Destination machine** in the sync section (a single connected environment is selected for you). Enter the main install's Lathe home on that machine, usually `~/.lathe`, then choose **Preview import**. The fork must use a separate home, usually `~/.lathe` (or `~/.t3f` from before the rename).

- **Review**: For each project, choose an existing destination, a separate project, or **Skip**. Imports include project settings, conversations, attachments, historical tool activity, and proposed plans. Existing destination settings stay unchanged, and defaults on newly imported projects follow the source until you edit them in the fork. Project folders must already exist on the destination machine. Provider credentials, live sessions, and Git checkpoints are not imported. Remote-host projects are shown as unsupported.
- **Nightly sync**: Choose **Import and enable nightly sync**, or turn off the nightly option for a manual import. Nightly runs default to 03:00 in the destination machine's timezone, and a missed night catches up when the environment runs again. New source projects are discovered automatically; skipped projects stay skipped. Active conversations are deferred until a later sync. **Sync now** retries immediately after a reported failure, and **Pause sync** stops automatic runs.
- **Imported conversations**: They start archived with a **Lathe** indicator. You can reopen, settle, archive, or delete the local copy; these choices survive later syncs and undo without changing the main install, and deleting a copy keeps that conversation out of future imports. Content stays read-only. **Continue in fork** (desktop, web, and mobile) starts an independent conversation with the imported history and attachments as context for a new provider session. Later imports, undo, and changes or deletions in the main install never delete your fork conversations.
- **Undo**: In **Sync history**, **Undo this sync** restores the previous imported versions and pauses nightly sync. Undo the latest active batch first; repeat to undo earlier batches. Later local project edits remain in place.
- **Orchestrator update**: The first sync after updating to a release with the new orchestrator refreshes every imported conversation once, restoring tool activity the update's migration leaves out. Your reopen, settle, archive, and delete choices carry over. Sync can read a main install from before or after that update.
- **Recovery backups**: A full rewind of this environment's database, attachments, and settings; the seven most recent automatic backups are kept. Preparing a restore pauses sync; quit and restart the destination environment to apply it, or choose **Cancel restore** first. Recovery keeps the current state under the Lathe home's `sync-recovery/before-restore-*` directory and does not rewind files in your Git working directories. A backup from before the orchestrator update restores the older database, which is upgraded again when the environment starts. The main install remains unchanged.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## GitHub account

With a project selected, **Settings → Source control & issues** shows a **GitHub account** row when the environment's `gh` has more than one signed-in account. Environment-wide rules live under **GitHub accounts** on the same page. At **All environments** those rules edit every connected machine that supports them; choose one machine to give it rules of its own.

## Scheduled tasks and webhooks

Create and manage scheduled tasks in **Settings → Scheduled tasks** (web, desktop, and mobile).

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (settle it instead).
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [Lathe Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer Lathe Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.
