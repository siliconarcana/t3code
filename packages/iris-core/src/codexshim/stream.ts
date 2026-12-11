import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { quote } from "./json.ts";
import type { CodexShimNames } from "./request.ts";
import {
  CodexShimUnrestorableError,
  mentionsRenamedTool,
  restoreDocument,
  TERMINAL_ERROR_CODE,
} from "./restore.ts";

export const DEFAULT_MAX_EVENT_BYTES = 32 * 1024 * 1024;

const textEncoder = new TextEncoder();

export interface RestoreStreamOptions {
  readonly maxEventBytes?: number | undefined;
}

export interface StreamRestorerStep {
  readonly output: string;
  readonly error?: CodexShimUnrestorableError | undefined;
}

function trimRightCrLf(line: string): string {
  let end = line.length;
  while (end > 0) {
    const ch = line.charCodeAt(end - 1);
    if (ch !== 0x0a && ch !== 0x0d) {
      break;
    }
    end--;
  }
  return line.slice(0, end);
}

function isBlankLine(line: string): boolean {
  return trimRightCrLf(line).length === 0;
}

function lineTerminator(line: string): string {
  return line.slice(trimRightCrLf(line).length);
}

function dataPrefix(line: string): string {
  return line.startsWith("data: ") ? "data: " : "data:";
}

function dataValue(line: string): string | undefined {
  if (!line.startsWith("data:")) {
    return undefined;
  }
  let rest = line.slice(5);
  if (rest.startsWith(" ")) {
    rest = rest.slice(1);
  }
  const term = lineTerminator(rest);
  return term.length > 0 ? rest.slice(0, -term.length) : rest;
}

export function renderFailureEvent(cause: CodexShimUnrestorableError): string {
  const payload = `{"type":"response.failed","response":{"status":"failed","error":{"code":${quote(TERMINAL_ERROR_CODE)},"message":${quote(`modelproxy: ${cause.message}`)}}}}`;
  return `event: response.failed\ndata: ${payload}\n\n`;
}

export class StreamRestorer {
  private readonly names: CodexShimNames;
  private readonly quoted: ReadonlyArray<string>;
  private readonly maxEventBytes: number;
  private eventLines: Array<string> = [];
  private heldBytes = 0;
  private pendingLine = "";
  private failed = false;

  constructor(names: CodexShimNames, options?: RestoreStreamOptions) {
    this.names = names;
    this.quoted = names.quoted();
    this.maxEventBytes = options?.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
  }

  push(chunk: string): StreamRestorerStep {
    if (this.failed || chunk.length === 0) {
      return { output: "" };
    }
    const out: Array<string> = [];
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) {
        const frag = chunk.slice(start);
        this.pendingLine += frag;
        const pendingBytes = textEncoder.encode(this.pendingLine).byteLength;
        if (this.heldBytes + pendingBytes > this.maxEventBytes) {
          return this.failWithSizeLimit(out);
        }
        break;
      }
      const line = this.pendingLine + chunk.slice(start, nl + 1);
      this.pendingLine = "";
      start = nl + 1;

      const lineBytes = textEncoder.encode(line).byteLength;
      if (this.heldBytes + lineBytes > this.maxEventBytes) {
        return this.failWithSizeLimit(out);
      }
      this.eventLines.push(line);
      this.heldBytes += lineBytes;
      if (isBlankLine(line)) {
        const flushed = this.flushEvent();
        if (flushed.output.length > 0) {
          out.push(flushed.output);
        }
        if (flushed.error) {
          this.failed = true;
          return { output: out.join(""), error: flushed.error };
        }
      }
    }
    return { output: out.join("") };
  }

  finish(): StreamRestorerStep {
    if (this.failed) {
      return { output: "" };
    }
    if (this.pendingLine.length > 0) {
      const line = this.pendingLine;
      this.pendingLine = "";
      const lineBytes = textEncoder.encode(line).byteLength;
      if (this.heldBytes + lineBytes > this.maxEventBytes) {
        return this.failWithSizeLimit([]);
      }
      this.eventLines.push(line);
      this.heldBytes += lineBytes;
    }
    const flushed = this.flushEvent();
    if (flushed.error) {
      this.failed = true;
    }
    return flushed;
  }

  private failWithSizeLimit(out: Array<string>): StreamRestorerStep {
    this.eventLines = [];
    this.heldBytes = 0;
    this.pendingLine = "";
    this.failed = true;
    const error = new CodexShimUnrestorableError({
      detail: `an event over ${this.maxEventBytes} bytes cannot be held to restore it`,
    });
    out.push(renderFailureEvent(error));
    return { output: out.join(""), error };
  }

  private flushEvent(): StreamRestorerStep {
    const lines = this.eventLines;
    this.eventLines = [];
    this.heldBytes = 0;
    if (lines.length === 0) {
      return { output: "" };
    }
    const restored = this.restoreEvent(lines);
    if (!restored.ok) {
      return { output: renderFailureEvent(restored.error), error: restored.error };
    }
    return { output: restored.output };
  }

  private restoreEvent(
    lines: ReadonlyArray<string>,
  ):
    | { readonly ok: true; readonly output: string }
    | { readonly ok: false; readonly error: CodexShimUnrestorableError } {
    const payload: Array<string> = [];
    let first = -1;
    let last = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined) {
        continue;
      }
      const val = dataValue(line);
      if (val !== undefined) {
        payload.push(val);
        if (first < 0) {
          first = i;
        }
        last = i;
      }
    }
    const joined = payload.join("\n");
    if (first < 0 || !mentionsRenamedTool(joined, this.quoted)) {
      return { ok: true, output: lines.join("") };
    }
    const doc = restoreDocument(joined, this.names);
    if (!doc.ok) {
      return { ok: false, error: doc.error };
    }
    if (!doc.changed) {
      return { ok: true, output: lines.join("") };
    }
    const firstLine = lines[first] ?? "";
    const lastLine = lines[last] ?? "";
    const prefix = dataPrefix(firstLine);
    const term = lineTerminator(firstLine);
    const sep = term.length > 0 ? term : "\n";
    const out: Array<string> = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined) {
        continue;
      }
      if (dataValue(line) === undefined) {
        out.push(line);
        continue;
      }
      if (i !== first) {
        continue;
      }
      const pieces = doc.output.split("\n");
      for (let k = 0; k < pieces.length; k++) {
        out.push(prefix, pieces[k] ?? "");
        if (k < pieces.length - 1) {
          out.push(sep);
        }
      }
      out.push(lineTerminator(lastLine));
    }
    return { ok: true, output: out.join("") };
  }
}

export function createStreamRestorer(
  names: CodexShimNames,
  options?: RestoreStreamOptions,
): StreamRestorer {
  return new StreamRestorer(names, options);
}

type StreamInputEvent =
  | { readonly _tag: "chunk"; readonly chunk: string }
  | { readonly _tag: "end" };

export function restoreStream<E, R>(
  stream: Stream.Stream<string, E, R>,
  names: CodexShimNames | undefined,
  options?: RestoreStreamOptions,
): Stream.Stream<string, E | CodexShimUnrestorableError, R> {
  if (!names || names.size === 0) {
    return stream;
  }
  return Stream.suspend(() => {
    const restorer = createStreamRestorer(names, options);
    const chunkEvents: Stream.Stream<StreamInputEvent, E, R> = stream.pipe(
      Stream.map((chunk): StreamInputEvent => ({ _tag: "chunk", chunk })),
    );
    const endEvent: Stream.Stream<StreamInputEvent> = Stream.make({ _tag: "end" as const });
    const events: Stream.Stream<StreamInputEvent, E, R> = Stream.concat(chunkEvents, endEvent);
    return events.pipe(
      Stream.flatMap((event): Stream.Stream<string, CodexShimUnrestorableError> => {
        const step = event._tag === "chunk" ? restorer.push(event.chunk) : restorer.finish();
        if (step.error) {
          return step.output.length > 0
            ? Stream.concat(Stream.make(step.output), Stream.fail(step.error))
            : Stream.fail(step.error);
        }
        return step.output.length > 0 ? Stream.make(step.output) : Stream.empty;
      }),
    );
  });
}

export const restoreSse = Effect.fn("iris.codexshim.restoreSse")(function* (
  sse: string,
  names: CodexShimNames | undefined,
  options?: RestoreStreamOptions,
) {
  if (!names || names.size === 0) {
    return sse;
  }
  const restorer = createStreamRestorer(names, options);
  const step1 = restorer.push(sse);
  if (step1.error) {
    return yield* step1.error;
  }
  const step2 = restorer.finish();
  if (step2.error) {
    return yield* step2.error;
  }
  return step1.output + step2.output;
});
