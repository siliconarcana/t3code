# Readouts

A readout is a small live instrument an agent keeps current during a turn: a status, a progress bar,
counts, a histogram or a trend line. The contract is [`readout.ts`](../../packages/contracts/src/readout.ts).

## Two planes

Running values and settled readouts travel separately, and that split is the design.

- **Live values never touch the event log.** An agent may update a readout several times a second.
  Each orchestration event costs a transaction, a projection upsert and a shell refetch. It also
  counts against reconnect replay (see [16_performance-regressions.md](16_performance-regressions.md)).
  So [`ReadoutHub`](../../apps/server/src/fork/readout/ReadoutHub.ts) keeps running readouts in
  memory, like `CommandOutputHub` does for command output. It serves them through `readouts.subscribe`:
  a snapshot, then latest-value patches at most every 250 ms. A restart loses running readouts. That
  is acceptable, because their run is lost too.
- **A readout is written once, when it settles.** That happens when the agent sets `done` or
  `failed`, or when its run ends, which writes the readout as `stopped`. The hub then dispatches the
  internal `readout.record` command, and the Orchestrator writes a `readout` turn item. The item id
  comes from thread, run and readout id. A readout that runs again in the same run therefore keeps
  its place in the timeline.
- **A run that ends waiting keeps its readouts live.** Work such as a pull request watch with checks
  running outlives the turn that started it, and the agent reports on it from the run that wakes.
  So when a run ends while the thread holds on background work (the rule that also keeps it from
  settling), the hub leaves its readouts running and hands them to the next run. They settle in
  the first run that ends with nothing holding the thread, or when the thread settles, is archived,
  or the user stops its background work. Command readouts still leave with their run.

Clients hold live readouts in their own atom (`threadReadouts`), outside the thread projection.
Ticks must not re-render the timeline. Only the dock reads that atom.

## Process feed

A process an agent starts can post readouts without the agent calling a tool, which matters most
while a long command blocks the agent: `lathe readout run -- <command>` keeps one current from the
command's output. Where an agent's processes get `LATHE_THREAD_ID`, they also get
`LATHE_READOUT_URL` and `LATHE_READOUT_TOKEN`
([`readoutFeed.ts`](../../packages/provider-core/src/server/readoutFeed.ts) in provider-core).

- **The token is not the thread's MCP credential.** That credential reaches every Lathe tool, so
  adapters keep it out of command environments. The feed token is an HMAC over the thread id with
  its own server secret ([`ReadoutFeed.ts`](../../apps/server/src/fork/readout/ReadoutFeed.ts)).
  It posts readouts to one thread and does nothing else. Being stateless, it survives server
  restarts, and an agent process that outlives a session keeps working. See SECURITY.md.
- **The route refuses any request with an `Origin` header.** Only browsers send one, and the feed
  is for processes.
- **Agents find `lathe` through a shim the server writes at startup**
  ([`agentCli.ts`](../../apps/server/src/fork/readout/agentCli.ts)). The real executable sits in a
  versioned runtime folder that is not on PATH, and in dev it is `node src/bin.ts`. The shim goes
  last on the server's PATH, after `fixPath`, so every agent and terminal inherits it, and a
  `lathe` the user installed themselves still wins.
- **`lathe readout` is a CLI fast path in plain Node**
  ([`readoutCli.ts`](../../apps/server/src/fork/readout/readoutCli.ts)). The full CLI takes
  seconds to load, and scripts run `set` once per update. `run` sends the whole readout at most
  every 250 ms, never fails or delays the command it wraps, and exits with that command's code.
- Test runners are recognised from their output, not from the command line, so `npm test` and
  `make check` work too. The first runner whose output a line matches owns the rest of the run.

## Readouts read from command output

A command an agent runs plainly also gets a readout when its streamed output shows progress
([`CommandReadouts.ts`](../../apps/server/src/fork/readout/CommandReadouts.ts)). The signals are a
terminal progress escape (`OSC 9;4`), test runner output, or a step count or percentage seen moving
forward. A lone "85%" or a date like "12/04" never starts one.

- **These readouts are never written.** The command's own row already records what happened, so a
  settled card would repeat it. The hub drops them, unwritten, when the command or the run ends.
- **The provider event pump publishes to a tap,
  [`CommandActivity`](../../apps/server/src/fork/readout/CommandActivity.ts).** The pump lives inside
  the orchestration runtime, while the hub sits above it, because `ReadoutRuns` needs thread
  management. Both sides take the same layer value, so they share one instance.
- Only providers that stream command output (`command_output.delta`) get these readouts: Codex,
  Claude, Pi and Cursor. Commands that already report themselves through `lathe readout` are skipped.
- The `<readouts>` instruction differs by provider for the same reason. Claude and Codex pass
  `commandOutputReadouts`, so their agents run long foreground commands plainly and keep
  `lathe readout run` for background commands and results that should stay in the thread. Every
  other provider is still told to wrap, because nothing reads its command output.

## Command readouts nest in the agent's card

A readout from `lathe readout run` or from command output carries `kind: "command"`. Lathe sets it:
the feed route takes `?kind=command` from `run`, and `CommandReadouts` passes it to the hub. The
agent's tool schema has no such field. The dock nests command readouts inside the newest readout
the agent started, and that card also shows the thread's latest command from its turn items. Every
provider reports commands as turn items, so the card moves even when an agent updates its readout
only at milestones.

## Rules that span components

- The hub reads orchestration once per run, through the `ReadoutRuns` port, and never once per
  update. A process feed can then post at full rate without loading the database.
- Rate and time left are derived on the client from successive `updatedAt` values
  ([`readout.ts`](../../packages/shared/src/readout.ts) in shared). Agents send counts, never estimates.
- Every series has a bound, so a whole readout stays small enough to resend on every change. Raise a
  limit only together with the frame budget.
- The dock's height changes only when readouts appear or leave, or when the user toggles it. The
  composer's height sets the timeline inset, so a dock that grew on a tick would reflow the
  conversation.
- Motion follows data. The heartbeat pulses once per update and nothing loops. See
  [10_web-ui.md](10_web-ui.md).
