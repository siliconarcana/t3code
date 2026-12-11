import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OPENAI_STREAM_TRUNCATED_MESSAGE = "upstream stream ended without a terminal event";

export class OpenAIStreamError extends Schema.TaggedError<OpenAIStreamError>()(
  "OpenAIStreamError",
  {
    detail: Schema.String,
    truncated: Schema.Boolean,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface OpenAIUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
}

export interface OpenAIStreamResult {
  readonly usage: OpenAIUsage;
  readonly started: boolean;
}

export interface OpenAIStreamOutput {
  readonly sseOut: string;
  readonly result: OpenAIStreamResult;
  readonly error: OpenAIStreamError | undefined;
}

export interface OpenAIStreamTranslator {
  readonly push: (chunk: string | Uint8Array) => void;
  readonly finish: () => {
    readonly result: OpenAIStreamResult;
    readonly error: OpenAIStreamError | undefined;
  };
}

type BlockKind = "text" | "tool_use";

interface OpenBlock {
  readonly index: number;
  readonly kind: BlockKind;
}

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string => (typeof value === "string" ? value : "");

const asNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const parseJsonSafe = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const parseSSEFrame = (frame: string): { readonly event: string; readonly data: string } => {
  let event = "";
  const dataParts: Array<string> = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) {
      event = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataParts.push(line.slice("data:".length).trim());
    }
  }
  return { data: dataParts.join("\n"), event };
};

export const createOpenAIStreamTranslator = (
  requestedModel: string,
  onEvent: (frame: string) => void,
): OpenAIStreamTranslator => {
  const decoder = new TextDecoder();
  let buffer = "";
  let nextIndex = 0;
  const byItem = new Map<string, OpenBlock>();
  const closed = new Set<string>();
  let started = false;
  let sawTool = false;
  let refused = false;
  let usage: OpenAIUsage = {
    cacheReadInputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  let stop = "end_turn";
  let done = false;
  let streamErr: OpenAIStreamError | undefined;
  let errorEmitted = false;

  const emit = (event: string, payload: unknown): void => {
    onEvent(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const ensureStarted = (): void => {
    if (started) {
      return;
    }
    started = true;
    emit("message_start", {
      message: {
        content: [],
        id: "msg_openai",
        model: requestedModel,
        role: "assistant",
        stop_reason: null,
        type: "message",
        usage: {
          input_tokens: 0,
          output_tokens: 0,
        },
      },
      type: "message_start",
    });
  };

  const textDelta = (
    item: string,
    text: string,
    refusal: boolean,
  ): OpenAIStreamError | undefined => {
    ensureStarted();
    if (refusal) {
      refused = true;
    }
    let block = byItem.get(item);
    if (block === undefined) {
      if (closed.has(item)) {
        return new OpenAIStreamError({
          detail: `text delta for item ${JSON.stringify(item)} after its block closed`,
          truncated: false,
        });
      }
      block = { index: nextIndex, kind: "text" };
      nextIndex += 1;
      byItem.set(item, block);
      emit("content_block_start", {
        content_block: {
          text: "",
          type: "text",
        },
        index: block.index,
        type: "content_block_start",
      });
    }
    emit("content_block_delta", {
      delta: {
        text,
        type: "text_delta",
      },
      index: block.index,
      type: "content_block_delta",
    });
    return undefined;
  };

  const openToolBlock = (item: string, callId: string, name: string): void => {
    ensureStarted();
    if (byItem.has(item)) {
      return;
    }
    const block: OpenBlock = { index: nextIndex, kind: "tool_use" };
    nextIndex += 1;
    byItem.set(item, block);
    emit("content_block_start", {
      content_block: {
        id: callId,
        input: {},
        name,
        type: "tool_use",
      },
      index: block.index,
      type: "content_block_start",
    });
  };

  const jsonDelta = (item: string, fragment: string): OpenAIStreamError | undefined => {
    const block = byItem.get(item);
    if (block === undefined) {
      return new OpenAIStreamError({
        detail: `arguments for unknown tool call ${JSON.stringify(item)}: the call would be lost`,
        truncated: false,
      });
    }
    if (block.kind !== "tool_use") {
      return new OpenAIStreamError({
        detail: `arguments addressed to a non-tool block for item ${JSON.stringify(item)}`,
        truncated: false,
      });
    }
    emit("content_block_delta", {
      delta: {
        partial_json: fragment,
        type: "input_json_delta",
      },
      index: block.index,
      type: "content_block_delta",
    });
    return undefined;
  };

  const closeBlock = (item: string): void => {
    const block = byItem.get(item);
    if (block === undefined) {
      return;
    }
    byItem.delete(item);
    closed.add(item);
    emit("content_block_stop", {
      index: block.index,
      type: "content_block_stop",
    });
  };

  const finishBlocksAndEmitStop = (): void => {
    ensureStarted();
    const remaining = [...byItem.entries()].sort((a, b) => a[1].index - b[1].index);
    for (const [item] of remaining) {
      closeBlock(item);
    }
    emit("message_delta", {
      delta: {
        stop_reason: stop,
        stop_sequence: null,
      },
      type: "message_delta",
      usage: {
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: usage.cacheReadInputTokens,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
      },
    });
    emit("message_stop", {
      type: "message_stop",
    });
  };

  const emitErrorOnce = (err: OpenAIStreamError): void => {
    if (errorEmitted) {
      return;
    }
    errorEmitted = true;
    emit("error", {
      error: {
        message: err.message,
        type: err.truncated ? "overloaded_error" : "api_error",
      },
      type: "error",
    });
  };

  const handleFrame = (frame: string): void => {
    if (done || streamErr !== undefined) {
      return;
    }
    const { event, data } = parseSSEFrame(frame);
    if (event === "" && data === "") {
      return;
    }

    let kind = event;
    const probe = data !== "" ? parseJsonSafe(data) : undefined;
    if (isRecord(probe)) {
      const payloadType = asString(probe.type);
      if (payloadType !== "") {
        kind = payloadType;
      }
    }

    switch (kind) {
      case "response.created":
        ensureStarted();
        return;

      case "response.output_item.added": {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          streamErr = new OpenAIStreamError({
            detail: `parse output item: ${detail}`,
            truncated: false,
          });
          emitErrorOnce(streamErr);
          return;
        }
        if (!isRecord(parsed)) {
          streamErr = new OpenAIStreamError({
            detail: "parse output item: expected JSON object",
            truncated: false,
          });
          emitErrorOnce(streamErr);
          return;
        }
        if (parsed.item !== undefined && parsed.item !== null && !isRecord(parsed.item)) {
          streamErr = new OpenAIStreamError({
            detail: "parse output item: item must be an object",
            truncated: false,
          });
          emitErrorOnce(streamErr);
          return;
        }
        const item = isRecord(parsed.item) ? parsed.item : {};
        switch (asString(item.type)) {
          case "message":
            return;
          case "function_call":
            sawTool = true;
            openToolBlock(asString(item.id), asString(item.call_id), asString(item.name));
            return;
          default:
            return;
        }
      }

      case "response.output_text.delta": {
        if (!isRecord(probe)) {
          return;
        }
        const delta = asString(probe.delta);
        if (delta === "") {
          return;
        }
        const err = textDelta(asString(probe.item_id), delta, false);
        if (err !== undefined) {
          streamErr = err;
          emitErrorOnce(err);
        }
        return;
      }

      case "response.refusal.delta": {
        if (!isRecord(probe)) {
          return;
        }
        const delta = asString(probe.delta);
        if (delta === "") {
          return;
        }
        const err = textDelta(asString(probe.item_id), delta, true);
        if (err !== undefined) {
          streamErr = err;
          emitErrorOnce(err);
        }
        return;
      }

      case "response.function_call_arguments.delta": {
        if (!isRecord(probe)) {
          return;
        }
        const delta = asString(probe.delta);
        if (delta === "") {
          return;
        }
        const err = jsonDelta(asString(probe.item_id), delta);
        if (err !== undefined) {
          streamErr = err;
          emitErrorOnce(err);
        }
        return;
      }

      case "response.output_item.done": {
        if (!isRecord(probe)) {
          return;
        }
        const item = isRecord(probe.item) ? probe.item : {};
        closeBlock(asString(item.id));
        return;
      }

      case "response.completed":
      case "response.incomplete":
      case "response.failed": {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          streamErr = new OpenAIStreamError({
            detail: `parse terminal event: ${detail}`,
            truncated: false,
          });
          emitErrorOnce(streamErr);
          return;
        }
        if (!isRecord(parsed)) {
          streamErr = new OpenAIStreamError({
            detail: "parse terminal event: expected JSON object",
            truncated: false,
          });
          emitErrorOnce(streamErr);
          return;
        }
        if (
          parsed.response !== undefined &&
          parsed.response !== null &&
          !isRecord(parsed.response)
        ) {
          streamErr = new OpenAIStreamError({
            detail: "parse terminal event: response must be an object",
            truncated: false,
          });
          emitErrorOnce(streamErr);
          return;
        }
        const response = isRecord(parsed.response) ? parsed.response : {};
        const usageObj = isRecord(response.usage) ? response.usage : {};
        const detailsObj = isRecord(usageObj.input_tokens_details)
          ? usageObj.input_tokens_details
          : {};
        const cached = asNumber(detailsObj.cached_tokens);
        const fresh = Math.max(asNumber(usageObj.input_tokens) - cached, 0);
        usage = {
          cacheReadInputTokens: cached,
          inputTokens: fresh,
          outputTokens: asNumber(usageObj.output_tokens),
        };
        if (kind === "response.failed") {
          streamErr = new OpenAIStreamError({
            detail: "upstream reported the response failed",
            truncated: false,
          });
          emitErrorOnce(streamErr);
          return;
        }
        if (sawTool) {
          stop = "tool_use";
        } else if (refused) {
          stop = "refusal";
        } else if (asString(response.status) === "incomplete" || kind === "response.incomplete") {
          stop = "max_tokens";
        }
        finishBlocksAndEmitStop();
        done = true;
        return;
      }

      case "error": {
        let msg = "";
        if (isRecord(probe)) {
          msg = asString(probe.message);
          if (msg === "" && isRecord(probe.error)) {
            msg = asString(probe.error.message);
          }
        }
        if (msg === "") {
          msg = "upstream stream error";
        }
        streamErr = new OpenAIStreamError({
          detail: msg,
          truncated: false,
        });
        emitErrorOnce(streamErr);
        return;
      }

      default:
        return;
    }
  };

  const drainFrames = (): void => {
    for (;;) {
      if (done || streamErr !== undefined) {
        break;
      }
      const lf = buffer.indexOf("\n\n");
      const crlf = buffer.indexOf("\r\n\r\n");
      if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
        const frame = buffer.slice(0, crlf);
        buffer = buffer.slice(crlf + 4);
        handleFrame(frame);
      } else if (lf >= 0) {
        const frame = buffer.slice(0, lf);
        buffer = buffer.slice(lf + 2);
        handleFrame(frame);
      } else {
        break;
      }
    }
  };

  return {
    push(chunk) {
      if (done || streamErr !== undefined) {
        return;
      }
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      drainFrames();
    },
    finish() {
      if (!done && streamErr === undefined) {
        buffer += decoder.decode();
        drainFrames();
        if (!done && streamErr === undefined && buffer.length > 0) {
          const remaining = buffer;
          buffer = "";
          handleFrame(remaining);
        }
      }
      if (streamErr === undefined && !done) {
        streamErr = new OpenAIStreamError({
          detail: OPENAI_STREAM_TRUNCATED_MESSAGE,
          truncated: true,
        });
      }
      if (streamErr !== undefined) {
        emitErrorOnce(streamErr);
      }
      return {
        error: streamErr,
        result: {
          started,
          usage,
        },
      };
    },
  };
};

export const translateStreamSync = (
  sseIn: string | Uint8Array,
  requestedModel: string,
): OpenAIStreamOutput => {
  const frames: Array<string> = [];
  const translator = createOpenAIStreamTranslator(requestedModel, (frame) => {
    frames.push(frame);
  });
  translator.push(sseIn);
  const { error, result } = translator.finish();
  return {
    error,
    result,
    sseOut: frames.join(""),
  };
};

export const translateStream = Effect.fn("iris.translate.openai.translateStream")(function* (
  sseIn: string | Uint8Array,
  requestedModel: string,
) {
  return yield* Effect.sync(() => translateStreamSync(sseIn, requestedModel));
});
