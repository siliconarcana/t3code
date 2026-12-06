// @effect-diagnostics nodeBuiltinImport:off - a CLI fast path in plain Node, loaded without the full CLI.
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDate:off
/**
 * Fork: readouts. `lathe readout set` posts one update and `lathe readout run -- <command>` keeps a
 * readout current while the command runs, from the feed the agent's environment carries. Outside
 * a Lathe agent both run as if readouts did not exist, so scripts that use them stay portable.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

import type { ReadoutState, ReadoutStat, ReadoutUpdate } from "@lathe/contracts";
import {
  READOUT_FEED_TOKEN_ENV,
  READOUT_FEED_URL_ENV,
} from "@lathe/provider-core/server/readoutFeed";

import { createCommandProgress } from "./commandProgress.ts";

const USAGE = `Usage:
  lathe readout set <id> [--title T] [--detail D] [--value N] [--max N] [--unit U]
                         [--stat label=value[:tone]]... [--spark-push N]... [--state S]
  lathe readout set --json '<update>'
  lathe readout run [--id ID] [--title T] -- <command> [args...]

Shows live progress in the Lathe thread whose agent started this process. run passes the
command's output through unchanged, reads test runners' progress from it, and settles the
readout as done or failed with the command's exit code. Outside a Lathe agent, set does nothing
and run only runs the command.`;

export interface ReadoutFeedTarget {
  readonly url: string;
  readonly token: string;
}

export function readoutFeedFromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): ReadoutFeedTarget | undefined {
  const url = env[READOUT_FEED_URL_ENV]?.trim();
  const token = env[READOUT_FEED_TOKEN_ENV]?.trim();
  return url && token ? { url, token } : undefined;
}

/** The feed marks what `run` posts as a command's readout, which the dock nests. */
function commandFeed(target: ReadoutFeedTarget): ReadoutFeedTarget {
  const url = new URL(target.url);
  url.searchParams.set("kind", "command");
  return { ...target, url: url.toString() };
}

type Send = (update: ReadoutUpdate) => Promise<string | undefined>;

/** Posts updates; resolves to an error message, or undefined once the server took them. */
export function readoutSender(target: ReadoutFeedTarget, fetchImpl: typeof fetch = fetch): Send {
  return async (update) => {
    try {
      const response = await fetchImpl(target.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/x-ndjson",
        },
        body: `${JSON.stringify(update)}\n`,
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) return undefined;
      const body = await response.text();
      try {
        const parsed: unknown = JSON.parse(body);
        if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
          return String(parsed.error);
        }
      } catch {
        // Not JSON; the status says enough.
      }
      return `the server answered ${response.status}`;
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
  };
}

const READOUT_SEND_INTERVAL_MS = 250;

/**
 * Sends the latest readout at most every 250 ms, the rate viewers render at. The first goes out
 * at once so the card appears when the command starts. After a failed send it stops trying and
 * reports once: a readout must never get in the way of the command it watches.
 */
export function createReadoutPublisher(send: Send, onError: (message: string) => void) {
  let pending: ReadoutUpdate | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<void> = Promise.resolve();
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let broken = false;

  const flush = () => {
    timer = undefined;
    const update = pending;
    pending = undefined;
    if (update === undefined || broken) return inflight;
    lastSentAt = Date.now();
    inflight = inflight
      .then(() => (broken ? undefined : send(update)))
      .then((error) => {
        if (error === undefined || broken) return;
        broken = true;
        onError(error);
      });
    return inflight;
  };

  return {
    schedule: (update: ReadoutUpdate) => {
      pending = update;
      if (timer !== undefined) return;
      const wait = lastSentAt + READOUT_SEND_INTERVAL_MS - Date.now();
      if (wait <= 0) void flush();
      else timer = setTimeout(flush, wait);
    },
    /** Sends this update now, after any still in flight, and waits for it. */
    finish: (update: ReadoutUpdate) => {
      if (timer !== undefined) clearTimeout(timer);
      pending = update;
      return flush();
    },
  };
}

/** What the parsers return for `--help` or `-h`. */
export const READOUT_HELP = { help: true } as const;
type ReadoutHelp = typeof READOUT_HELP;

const TONES = new Set(["success", "error", "warning", "info"]);

function parseStat(raw: string): ReadoutStat | string {
  const match = /^([^=]+)=([^:]*)(?::(\w+))?$/.exec(raw);
  if (match === null) return `--stat takes label=value or label=value:tone, not "${raw}".`;
  const [, label, rawValue, tone] = match;
  if (tone !== undefined && !TONES.has(tone)) {
    return `A stat's tone is one of ${[...TONES].join(", ")}, not "${tone}".`;
  }
  const numeric = Number(rawValue);
  return {
    label: label!.trim(),
    value: rawValue!.trim() !== "" && Number.isFinite(numeric) ? numeric : rawValue!.trim(),
    ...(tone === undefined ? {} : { tone: tone as NonNullable<ReadoutStat["tone"]> }),
  };
}

const finiteNumber = (flag: string, raw: string | undefined): number | undefined | string => {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return raw.trim() !== "" && Number.isFinite(value)
    ? value
    : `${flag} takes a number, not "${raw}".`;
};

/** The update `lathe readout set` sends, or a message saying what is wrong with the arguments. */
export function parseReadoutSetArgs(
  args: ReadonlyArray<string>,
): ReadoutUpdate | ReadoutHelp | string {
  let parsed;
  try {
    parsed = NodeUtil.parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "string" },
        title: { type: "string" },
        detail: { type: "string" },
        state: { type: "string" },
        value: { type: "string" },
        max: { type: "string" },
        unit: { type: "string" },
        stat: { type: "string", multiple: true },
        "spark-push": { type: "string", multiple: true },
      },
    });
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
  const { values, positionals } = parsed;
  if (values.help) return READOUT_HELP;
  if (values.json !== undefined) {
    try {
      return JSON.parse(values.json) as ReadoutUpdate;
    } catch {
      return "--json takes a readout update as JSON.";
    }
  }
  const [id, ...extra] = positionals;
  if (id === undefined) return "Name the readout: lathe readout set <id> ...";
  if (extra.length > 0) return `Unexpected argument "${extra[0]}".`;

  const value = finiteNumber("--value", values.value);
  const max = finiteNumber("--max", values.max);
  if (typeof value === "string") return value;
  if (typeof max === "string") return max;
  if (value === undefined && (max !== undefined || values.unit !== undefined)) {
    return "--max and --unit describe progress; pass --value with them.";
  }
  const stats = (values.stat ?? []).map(parseStat);
  const badStat = stats.find((stat) => typeof stat === "string");
  if (badStat !== undefined) return badStat;
  const sparkPush = (values["spark-push"] ?? []).map((raw) => finiteNumber("--spark-push", raw));
  const badSpark = sparkPush.find((entry) => typeof entry === "string");
  if (badSpark !== undefined) return badSpark;

  return {
    id,
    ...(values.title === undefined ? {} : { title: values.title }),
    ...(values.detail === undefined ? {} : { detail: values.detail }),
    ...(values.state === undefined ? {} : { state: values.state as ReadoutState }),
    ...(value === undefined
      ? {}
      : {
          progress: {
            value,
            ...(max === undefined ? {} : { max }),
            ...(values.unit === undefined ? {} : { unit: values.unit }),
          },
        }),
    ...(stats.length === 0 ? {} : { stats: stats as Array<ReadoutStat> }),
    ...(sparkPush.length === 0 ? {} : { sparkPush: sparkPush as Array<number> }),
  };
}

export interface ReadoutRunArgs {
  readonly id: string;
  readonly title: string;
  readonly command: ReadonlyArray<string>;
}

const slug = (text: string) =>
  text
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|-+$/g, "")
    .slice(0, 64);

/** What `lathe readout run` runs, and the readout it shows; a string says what is wrong. */
export function parseReadoutRunArgs(
  args: ReadonlyArray<string>,
): ReadoutRunArgs | ReadoutHelp | string {
  let id: string | undefined;
  let title: string | undefined;
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "--help" || arg === "-h") return READOUT_HELP;
    const [flag, inline] = arg.split(/=(.*)/s, 2);
    if (flag !== "--id" && flag !== "--title") break;
    const value = inline ?? args[index + 1];
    if (value === undefined) return `${flag} takes a value.`;
    if (flag === "--id") id = value;
    else title = value;
    index += inline === undefined ? 2 : 1;
  }
  const command = args.slice(index);
  if (command.length === 0) return "Name the command to run: lathe readout run -- <command>";
  const executable = command[0]!.split(/[\\/]/).pop()!;
  // `vp test`, `go test`: a subcommand word names the readout better than the executable alone.
  const subcommand = command.slice(1).find((word) => !word.startsWith("-"));
  const words = [
    executable,
    ...(subcommand && /^[A-Za-z][\w.-]*$/.test(subcommand) ? [subcommand] : []),
  ];
  return {
    id: id ?? (slug(words.join("-")) || "command"),
    title: (title ?? command.join(" ")).slice(0, 80),
    command,
  };
}

function splitLines(onLine: (line: string) => void) {
  let partial = "";
  return {
    push: (chunk: string) => {
      const pieces = (partial + chunk).split(/\r\n|\n|\r/);
      partial = pieces.pop() ?? "";
      for (const piece of pieces) onLine(piece);
    },
    end: () => {
      if (partial !== "") onLine(partial);
      partial = "";
    },
  };
}

interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly fetch?: typeof fetch;
}

async function runCommand(args: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const parsed = parseReadoutRunArgs(args);
  if (typeof parsed === "string") {
    io.stderr.write(`lathe readout: ${parsed}\n`);
    return 2;
  }
  if ("help" in parsed) return printUsage(io);
  const target = readoutFeedFromEnvironment(io.env);
  const publisher =
    target === undefined
      ? undefined
      : createReadoutPublisher(readoutSender(commandFeed(target), io.fetch), (message) =>
          io.stderr.write(`lathe readout: ${message} The command keeps running.\n`),
        );
  // The same reading as a plain command's streamed output: test runners, step counts, percentages.
  const progress = createCommandProgress();
  let shown = JSON.stringify(progress.current());
  const snapshot = (state: ReadoutState, fallbackDetail?: string): ReadoutUpdate => {
    const fields = progress.current();
    return {
      id: parsed.id,
      title: parsed.title,
      state,
      detail: fields.detail ?? fallbackDetail ?? null,
      progress: fields.progress ?? null,
      stats: fields.stats ?? null,
      bars: fields.bars ?? null,
    };
  };
  publisher?.schedule(snapshot("running"));
  const onLine = (line: string) => {
    progress.chunk(`${line}\n`);
    const next = JSON.stringify(progress.current());
    if (next === shown) return;
    shown = next;
    publisher?.schedule(snapshot("running"));
  };

  const [executable, ...commandArgs] = parsed.command;
  const child = NodeChildProcess.spawn(executable!, commandArgs, {
    stdio: ["inherit", "pipe", "pipe"],
    env: io.env,
    // Windows runs .cmd shims, such as npm's, only through a shell.
    // oxlint-disable-next-line lathe/no-global-process-runtime -- A fast path with no Effect runtime.
    shell: process.platform === "win32",
  });
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  const forwarders = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(
    (signal) => [signal, forward(signal)] as const,
  );
  for (const [signal, handler] of forwarders) process.on(signal, handler);
  for (const [stream, out] of [
    [child.stdout, io.stdout],
    [child.stderr, io.stderr],
  ] as const) {
    const lines = splitLines(onLine);
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      out.write(chunk);
      lines.push(chunk);
    });
    stream.on("end", lines.end);
  }

  const outcome = await new Promise<
    { code: number; signal: null } | { code: null; signal: NodeJS.Signals } | { error: Error }
  >((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("close", (code, signal) =>
      resolve(signal === null ? { code: code ?? 1, signal: null } : { code: null, signal }),
    );
  });
  for (const [signal, handler] of forwarders) process.off(signal, handler);

  if ("error" in outcome) {
    io.stderr.write(`lathe readout: could not run ${executable}: ${outcome.error.message}\n`);
    await publisher?.finish(snapshot("failed", `Could not run ${executable}`));
    return 127;
  }
  const finalUpdate =
    outcome.signal !== null
      ? snapshot("stopped", `Stopped by ${outcome.signal}`)
      : outcome.code === 0
        ? snapshot("done")
        : snapshot("failed", `Exited with code ${outcome.code}`);
  // A server that never answers must not hold the command's exit.
  await Promise.race([
    publisher?.finish(finalUpdate),
    new Promise((resolve) => setTimeout(resolve, 3_000).unref()),
  ]);
  return outcome.signal !== null
    ? 128 + (NodeOS.constants.signals[outcome.signal] ?? 1)
    : outcome.code;
}

async function setReadout(args: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const update = parseReadoutSetArgs(args);
  if (typeof update === "string") {
    io.stderr.write(`lathe readout: ${update}\n`);
    return 2;
  }
  if ("help" in update) return printUsage(io);
  const target = readoutFeedFromEnvironment(io.env);
  if (target === undefined) {
    io.stderr.write(
      `lathe readout: ${READOUT_FEED_URL_ENV} is not set, so there is no Lathe thread to show this in.\n`,
    );
    return 0;
  }
  const error = await readoutSender(target, io.fetch)(update);
  if (error === undefined) return 0;
  io.stderr.write(`lathe readout: ${error}\n`);
  return 1;
}

/** Runs `lathe readout ...`; resolves to the exit code. */
export async function runReadoutCli(
  args: ReadonlyArray<string>,
  io: CliIo = { env: process.env, stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === "set") return setReadout(rest, io);
  if (subcommand === "run") return runCommand(rest, io);
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    return printUsage(io);
  }
  io.stderr.write(`${USAGE}\n`);
  return 2;
}

function printUsage(io: CliIo): number {
  io.stdout.write(`${USAGE}\n`);
  return 0;
}
