import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type AntigravityTranslateOptions,
  type AntigravityUsage,
  canonicalJsonStringify,
  defaultGenerateHex,
  mapStopReason,
  normalizeResponseId,
  unwrapCcpaChunk,
  usageFromMetadata,
} from "./translate.ts";

export const ANTIGRAVITY_STREAM_TRUNCATED_MESSAGE =
  "upstream stream ended without a terminal event";

export class AntigravityStreamTruncatedError extends Schema.TaggedError<AntigravityStreamTruncatedError>()(
  "AntigravityStreamTruncatedError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface AntigravityStreamResult {
  readonly usage: AntigravityUsage;
  readonly started: boolean;
}

export interface AntigravityStreamOutput {
  readonly sseOut: string;
  readonly result: AntigravityStreamResult;
  readonly error: AntigravityStreamTruncatedError | undefined;
}

export interface AntigravityStreamTranslator {
  readonly push: (chunk: string | Uint8Array) => void;
  readonly finish: () => {
    readonly result: AntigravityStreamResult;
    readonly error: AntigravityStreamTruncatedError | undefined;
  };
}

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string => (typeof value === "string" ? value : "");

const parseJsonObjectSafe = (raw: string): JsonRecord | undefined => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export const createAntigravityStreamTranslator = (
  model: string,
  onEvent: (frame: string) => void,
  options?: AntigravityTranslateOptions,
): AntigravityStreamTranslator => {
  const decoder = new TextDecoder();
  const generateHex = options?.generateHex ?? defaultGenerateHex;

  let lineBuffer = "";
  let started = false;
  let nextIndex = 0;
  let textOpen = false;
  let textIndex = 0;
  let sawToolUse = false;
  let finishReason = "";
  let sawAnyChunk = false;
  let usage: AntigravityUsage = {
    cacheReadInputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
  };

  const emit = (event: string, payload: unknown): void => {
    onEvent(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const ensureStarted = (respId: string, currentUsage: AntigravityUsage): void => {
    if (started) {
      return;
    }
    const id = normalizeResponseId(respId, generateHex);
    started = true;
    emit("message_start", {
      message: {
        content: [],
        id,
        model,
        role: "assistant",
        stop_reason: null,
        stop_sequence: null,
        type: "message",
        usage: {
          cache_read_input_tokens: currentUsage.cacheReadInputTokens,
          input_tokens: currentUsage.inputTokens,
          output_tokens: 0,
        },
      },
      type: "message_start",
    });
  };

  const closeText = (): void => {
    if (!textOpen) {
      return;
    }
    textOpen = false;
    emit("content_block_stop", {
      index: textIndex,
      type: "content_block_stop",
    });
  };

  const processLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) {
      return;
    }
    const payload = line.slice("data:".length).trim();
    if (payload === "" || payload === "[DONE]") {
      return;
    }
    const chunk = parseJsonObjectSafe(payload);
    if (chunk === undefined) {
      return;
    }
    sawAnyChunk = true;
    const { candidates, responseId, usageMetadata } = unwrapCcpaChunk(chunk);
    if (usageMetadata !== undefined) {
      usage = usageFromMetadata(usageMetadata);
    }
    ensureStarted(responseId, usage);
    const candidate = candidates[0];
    if (candidate === undefined) {
      return;
    }
    const candFinish = asString(candidate.finishReason);
    if (candFinish !== "") {
      finishReason = candFinish;
    }
    const content = isRecord(candidate.content) ? candidate.content : {};
    if (!Array.isArray(content.parts)) {
      return;
    }
    for (const rawPart of content.parts) {
      if (!isRecord(rawPart) || rawPart.thought === true) {
        continue;
      }
      const text = asString(rawPart.text);
      if (text !== "") {
        if (!textOpen) {
          textIndex = nextIndex;
          nextIndex += 1;
          textOpen = true;
          emit("content_block_start", {
            content_block: {
              text: "",
              type: "text",
            },
            index: textIndex,
            type: "content_block_start",
          });
        }
        emit("content_block_delta", {
          delta: {
            text,
            type: "text_delta",
          },
          index: textIndex,
          type: "content_block_delta",
        });
      }
      if (isRecord(rawPart.functionCall)) {
        closeText();
        sawToolUse = true;
        const idx = nextIndex;
        nextIndex += 1;
        const callId = asString(rawPart.functionCall.id) || `toolu_${generateHex(12)}`;
        emit("content_block_start", {
          content_block: {
            id: callId,
            input: {},
            name: asString(rawPart.functionCall.name),
            type: "tool_use",
          },
          index: idx,
          type: "content_block_start",
        });
        const args = isRecord(rawPart.functionCall.args) ? rawPart.functionCall.args : {};
        const argsJson = canonicalJsonStringify(args);
        emit("content_block_delta", {
          delta: {
            partial_json: argsJson,
            type: "input_json_delta",
          },
          index: idx,
          type: "content_block_delta",
        });
        emit("content_block_stop", {
          index: idx,
          type: "content_block_stop",
        });
      }
    }
  };

  const drainLines = (): void => {
    let newlineIdx = lineBuffer.indexOf("\n");
    while (newlineIdx >= 0) {
      const line = lineBuffer.slice(0, newlineIdx);
      lineBuffer = lineBuffer.slice(newlineIdx + 1);
      processLine(line);
      newlineIdx = lineBuffer.indexOf("\n");
    }
  };

  return {
    push(chunk) {
      lineBuffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      drainLines();
    },
    finish() {
      lineBuffer += decoder.decode();
      drainLines();
      if (lineBuffer.length > 0) {
        const remaining = lineBuffer;
        lineBuffer = "";
        processLine(remaining);
      }
      if (!sawAnyChunk || finishReason === "") {
        return {
          error: new AntigravityStreamTruncatedError({
            detail: ANTIGRAVITY_STREAM_TRUNCATED_MESSAGE,
          }),
          result: { started, usage },
        };
      }
      closeText();
      emit("message_delta", {
        delta: {
          stop_reason: mapStopReason(finishReason, sawToolUse),
          stop_sequence: null,
        },
        type: "message_delta",
        usage: {
          cache_read_input_tokens: usage.cacheReadInputTokens,
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
        },
      });
      emit("message_stop", {
        type: "message_stop",
      });
      return {
        error: undefined,
        result: { started, usage },
      };
    },
  };
};

export const translateStreamSync = (
  sseIn: string | Uint8Array,
  model: string,
  options?: AntigravityTranslateOptions,
): AntigravityStreamOutput => {
  const frames: Array<string> = [];
  const translator = createAntigravityStreamTranslator(
    model,
    (frame) => {
      frames.push(frame);
    },
    options,
  );
  translator.push(sseIn);
  const { error, result } = translator.finish();
  return {
    error,
    result,
    sseOut: frames.join(""),
  };
};

export const translateStream = Effect.fn("iris.translate.antigravity.translateStream")(function* (
  sseIn: string | Uint8Array,
  model: string,
  options?: AntigravityTranslateOptions,
) {
  return yield* Effect.sync(() => translateStreamSync(sseIn, model, options));
});
