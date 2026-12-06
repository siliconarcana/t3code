/**
 * Fork: readouts. Reads progress out of a command's streamed output, so a command an agent runs
 * plainly still gets a readout. A signal must be explicit (a terminal progress escape or a known
 * test runner) or move forward twice, so ordinary output with a stray "85%" or "12/04" stays quiet.
 */
import { createReadoutReporter, type ReadoutReporterFields } from "./readoutReporters.ts";

// ConEmu's progress escape, also used by Windows Terminal, systemd and cargo: ESC ] 9 ; 4 ; st ; pr.
const OSC_PROGRESS = /\x1b\]9;4;(\d)(?:;(\d{1,3}))?(?:\x07|\x1b\\)/g;
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const LINE_BREAK = /\r\n|\r|\n/;
const PERCENT = /(\d{1,3}(?:\.\d+)?)%/;
const FRACTION = /(?:^|[\s[(])(\d+)\/(\d+)(?=$|[\s\]):])/;
/** An unfinished line keeps only its tail, so a flood with no newline stays bounded. */
const MAX_PARTIAL_CHARS = 4096;
const DETAIL_MAX = 160;

const clip = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= DETAIL_MAX ? flat : `${flat.slice(0, DETAIL_MAX - 1)}…`;
};

interface Count {
  readonly value: number;
  readonly max: number;
  /** Seen moving forward against the same total, which is what makes it progress. */
  readonly moved: boolean;
}

const follow = (previous: Count | undefined, value: number, max: number): Count => ({
  value,
  max,
  moved:
    previous !== undefined && previous.max === max && (previous.moved || value > previous.value),
});

export interface CommandProgress {
  /** Reads more output; true when the fields changed. */
  readonly chunk: (text: string) => boolean;
  /** The readout fields, or undefined while the output shows no progress. */
  readonly fields: () => ReadoutReporterFields | undefined;
  /** The fields, or just the latest line while the output shows no progress. */
  readonly current: () => ReadoutReporterFields;
}

export function createCommandProgress(): CommandProgress {
  const reporter = createReadoutReporter();
  let partial = "";
  let terminal: { readonly percent: number | undefined } | undefined;
  let percent: Count | undefined;
  let fraction: Count | undefined;
  let detail: string | undefined;
  let shown = JSON.stringify(undefined);

  const line = (raw: string) => {
    const text = raw.replace(ESCAPES, "");
    if (reporter.recognized()) {
      reporter.line(text);
      return;
    }
    reporter.line(text);
    if (reporter.recognized()) return;
    const clipped = clip(text);
    if (clipped === "") return;
    detail = clipped;
    const share = PERCENT.exec(clipped);
    if (share !== null && Number(share[1]) <= 100) percent = follow(percent, Number(share[1]), 100);
    const step = FRACTION.exec(clipped);
    if (step !== null) {
      const [value, max] = [Number(step[1]), Number(step[2])];
      if (max > 1 && value <= max) fraction = follow(fraction, value, max);
    }
  };

  const withDetail = (fields: ReadoutReporterFields): ReadoutReporterFields =>
    detail === undefined ? fields : { ...fields, detail };

  const fields = (): ReadoutReporterFields | undefined => {
    if (terminal !== undefined) {
      return withDetail(
        terminal.percent === undefined
          ? {}
          : { progress: { value: terminal.percent, max: 100, unit: "%" } },
      );
    }
    if (reporter.recognized()) return reporter.fields();
    if (fraction?.moved)
      return withDetail({ progress: { value: fraction.value, max: fraction.max } });
    if (percent?.moved) {
      return withDetail({ progress: { value: percent.value, max: 100, unit: "%" } });
    }
    return undefined;
  };

  return {
    chunk: (text) => {
      const pending = (partial + text).replace(OSC_PROGRESS, (_match, state: string, value) => {
        // 0 clears, 3 has no amount, and 1, 2 (error) and 4 (paused) carry a percentage.
        terminal =
          state === "0"
            ? undefined
            : {
                percent:
                  state === "3" || value === undefined ? undefined : Math.min(100, Number(value)),
              };
        return "";
      });
      const lines = pending.split(LINE_BREAK);
      partial = lines.pop()!.slice(-MAX_PARTIAL_CHARS);
      for (const complete of lines) line(complete);
      const next = JSON.stringify(fields());
      if (next === shown) return false;
      shown = next;
      return true;
    },
    fields,
    current: () => fields() ?? reporter.fields(),
  };
}
