# Fork upstream sync

Lathe renames upstream's names (T3 Code, the `@t3tools` scope, the `t3-code` MCP server, `T3CODE_*`
variables, the `t3-citation://` link schemes) to Lathe values in the source. Done by hand, every
upstream line that names one of them would conflict on every sync. Instead the rename is a
deterministic codemod, and the fork merges upstream through a mirror branch that already holds
upstream renamed. Both sides of a merge then agree on every renamed line, and only real changes
conflict.

## The rename

[`scripts/lib/forkRenameRules.ts`](../../scripts/lib/forkRenameRules.ts) classifies every `t3`
(any case) in the tracked files. The first matching rule wins. Renamed classes (identifier,
display, agent-facing, persisted) are rewritten; the others (kept, wire-peer, upstream-reference,
false-positive) stay byte-identical. An occurrence no rule covers stops the codemod, so a new
upstream name is decided by a person once, instead of guessed.

- `node scripts/fork-rename-codemod.ts` is a dry run; `--write` applies it.
- `node scripts/fork-rename-report.ts --output <file>` lists every class and rule with examples.
- On `main` the dry run reports zero renames. Never edit renamed output by hand. Change a rule,
  with a test in `forkRenameRules.test.ts`, and regenerate.

## Compatibility with old names

Users and stored data still hold the old names: environment variables in service units and
profiles, `t3-*` links in stored messages, `t3_*` tool names in transcripts. Code that reads an old
name lives only in files named `forkLegacy*`, which the rules keep whole, along with its tests.
A literal old name anywhere else would be renamed by the next codemod run and silently stop
working.

## The mirror branch

`upstream-lathe` holds one commit per sync: upstream at one commit, run through the codemod and
`vp fmt`, with a regenerated lockfile and an `Upstream: <sha>` trailer. Each commit's parent is
the previous mirror commit. `main` merges it like any branch. The first commit was merged into
`main` with `-s ours`, because `main` already held the same rename.

To sync, from a worktree of `main`:

1. `git fetch upstream` and choose the upstream commit, usually `upstream/main`.
2. Add a detached worktree at that commit and copy `scripts/lib/forkRename*.ts`,
   `scripts/lib/forkI18n*.ts`, `scripts/fork-rename-codemod.ts` and
   `scripts/fork-i18n-catalogs.ts` from `main` into it.
3. Run `node scripts/fork-rename-codemod.ts`. If it reports unclassified occurrences, add rules on
   `main` first, then copy them again.
4. Run it with `--write`, then `node scripts/fork-i18n-catalogs.ts rekey`. GT catalogs key each message by
   a hash of its English text, so every renamed message gets a new key; the script regenerates each
   app's `en.json` and moves locale entries to the new keys, and refuses when a rule renamed the
   source and its catalog text differently. Delete the copied fork scripts, then run `vp fmt` on the
   changed files and `vp i --lockfile-only`.
5. Commit the whole tree on top of `upstream-lathe` with the `Upstream: <sha>` trailer, using
   `git commit-tree` so the parent is the previous mirror commit.
6. Merge `upstream-lathe` into a sync branch of `main`, resolve conflicts, and confirm the codemod
   dry run still reports zero. Lathe's own copy is English only: take `upstream-lathe`'s side of a
   catalog conflict, then run `node scripts/fork-i18n-catalogs.ts fill`, which drops stale messages
   and adds the fork's in English. Fork-only client files are exempt from `no-untranslated-copy`
   through `scripts/lib/forkEnglishOnlyFiles.ts`; fork strings in upstream files are wrapped.

Never merge `upstream/main` into `main` directly. Its unrenamed lines conflict with every renamed
line in the fork.

## Deliberate exceptions

- The mobile app is Lathe's own app, so it takes Lathe names like the rest of the fork. Its
  identity is the one App Store Connect ("Lathe Code") and Expo already ship, so a rule maps
  upstream's `com.t3tools.t3code` to `us.ainslies.lathe` (and `com.t3tools.<name>` to
  `us.ainslies.<name>`) instead of the brand units. Its link schemes become `lathe-mobile`,
  `lathe-mobile-dev` and `lathe-mobile-preview`, apart from the desktop's `lathe`, because iOS
  apps also install on Apple silicon Macs. Values no rule can derive (Expo owner, EAS project,
  Apple team, App Store Connect app, hosted app host) live in `FORK_IDENTITY.mobile`. What it
  exchanges with servers, the relay and upstream's services keeps its wire name. The prebuilt
  libghostty `.a` and `.so` files in `apps/mobile/modules/lathe-terminal` match the global
  gitignore, which the codemod refuses to move into: when a sync adds or moves files there, move
  them with `git mv`, which keeps tracked files tracked, then run the codemod.
- `apps/mobile-nitro`, upstream's Nitro UI port of the mobile app, takes Lathe names, and so does
  what it shares with `apps/mobile`. The codemod never reads or writes through a tracked symlink;
  it retargets the symlink to the renamed path instead.
- Lathe Connect is the fork's deployment of `infra/relay`, and Lathe clients and servers speak
  only to it, never to upstream's relay. So the relay, its protocol (JWT types and issuers,
  headers, routes, client ids, push payload keys, host request hash domains) and its deployed
  names (env vars, Alchemy ids, database, datasets, tunnel prefix, Clerk template and audience)
  all take Lathe names, writers and readers together. The relay's own name joined to the
  product's becomes `lathe-connect` in each casing. A Lathe build therefore cannot use
  upstream's relay. The relay keeps only what it shares with others: its SQL migrations, which
  are applied by hash and grow with every sync, and T3 Chat's link. Its account email ends with a
  plain Lathe footer, with no legal links until Lathe publishes its own pages. This replaced the
  byte-identical rule of [#71](https://github.com/jamesainslie/t3code/issues/71).
- Lathe's clients use Lathe Connect's hosts: `relay.lathe.codes`, the Clerk instance at
  `clerk.lathe.codes` and the hosted web app at `app.lathe.codes`. Lathe hosts one web channel,
  so upstream's `nightly.app` and `latest.app` hosts also become `app.lathe.codes`. The Clerk
  publishable key encodes its host in base64 and the CLI's OAuth client id has no `t3`, so both
  live in `.env.example` (which release builds read) and the mobile-nitro config, set by hand.
  Upstream's analytics host, its Vercel deployment config and its trademark policy keep
  upstream's hosts.
- Names compiled into vendored binaries, the macOS keychain item, and repository names that a
  hosting provider owns are kept.
