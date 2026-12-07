import { FORK_IDENTITY } from "@lathe/shared/forkIdentity";

/**
 * The remote launch prints `LATHE_PHASE <id> [version]` lines on stdout before the steps that can
 * take seconds. They hold no `{`, so the JSON answer after them still parses, and they never go to
 * stderr, which becomes the error message when the launch fails.
 */
const PHASE_PREFIX = "LATHE_PHASE ";
const VERSION = /^[0-9A-Za-z.+-]+$/u;

function describePhase(id: string, version: string | undefined): string | null {
  const release =
    version !== undefined && VERSION.test(version)
      ? `${FORK_IDENTITY.productBaseName} ${version}`
      : FORK_IDENTITY.productBaseName;
  switch (id) {
    case "lock":
      return "Waiting for another connection to this host to finish starting its server";
    case "install-wait":
      return `Waiting for another download of ${release} to finish`;
    case "download":
      return `Downloading ${release}`;
    case "unpack":
      return `Unpacking ${release}`;
    case "stop":
      return "Stopping the previous server";
    case "update-wait":
      return "Waiting for the server update to finish";
    case "owner-wait":
      return "Waiting for the server that is already starting on this host";
    case "start":
      return "Starting the server";
    case "ready":
      return "Waiting for the server to be ready";
    default:
      return null;
  }
}

const isPhaseLine = (line: string) => line.startsWith(PHASE_PREFIX);

/** The output line for a phase line, or null for an unknown phase, which is dropped. */
function describePhaseLine(line: string): string | null {
  const [id = "", version] = line.slice(PHASE_PREFIX.length).trim().split(/\s+/u);
  return describePhase(id, version);
}

/** Launch stdout without its phase lines. */
export function stripLaunchPhaseLines(stdout: string): string {
  return stdout
    .split("\n")
    .filter((line) => !isPhaseLine(line))
    .join("\n");
}

/**
 * Rewrites launch stdout chunks for the output panel: each phase line becomes its description and
 * every other line passes through. Chunks can split lines, so an unfinished line waits for the
 * next chunk or `flush`.
 */
export function makeLaunchPhaseTranslator() {
  let pending = "";
  const translate = (line: string) => {
    if (!isPhaseLine(line)) return `${line}\n`;
    const text = describePhaseLine(line);
    return text === null ? "" : `${text}\n`;
  };
  return {
    push(text: string): string {
      const lines = `${pending}${text}`.split("\n");
      pending = lines.pop() ?? "";
      return lines.map(translate).join("");
    },
    flush(): string {
      const rest = pending;
      pending = "";
      if (rest === "") return "";
      return isPhaseLine(rest) ? translate(rest) : rest;
    },
  };
}
