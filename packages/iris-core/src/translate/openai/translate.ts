import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const textDecoder = new TextDecoder();

export class OpenAIUnsupportedError extends Schema.TaggedError<OpenAIUnsupportedError>()(
  "OpenAIUnsupportedError",
  {
    construct: Schema.String,
  },
) {
  override get message(): string {
    return `unsupported content block ${JSON.stringify(this.construct)} for an OpenAI-routed model`;
  }
}

export class OpenAITranslateError extends Schema.TaggedError<OpenAITranslateError>()(
  "OpenAITranslateError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type OpenAIRequestError = OpenAIUnsupportedError | OpenAITranslateError;

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string => (typeof value === "string" ? value : "");

const asNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const decodeBody = (body: string | Uint8Array): string =>
  typeof body === "string" ? body : textDecoder.decode(body);

const parseJsonObject = (
  raw: string,
  context: string,
): Result.Result<JsonRecord, OpenAITranslateError> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return Result.fail(new OpenAITranslateError({ detail: `${context}: ${detail}` }));
  }
  if (!isRecord(parsed)) {
    return Result.fail(new OpenAITranslateError({ detail: `${context}: expected JSON object` }));
  }
  return Result.succeed(parsed);
};

const systemText = (raw: unknown): Result.Result<string, OpenAIRequestError> => {
  if (raw === undefined || raw === null) {
    return Result.succeed("");
  }
  if (typeof raw === "string") {
    return Result.succeed(raw);
  }
  if (!Array.isArray(raw)) {
    return Result.fail(
      new OpenAITranslateError({ detail: "parse system: expected string or array of blocks" }),
    );
  }
  const parts: Array<string> = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      if (item === null) {
        continue;
      }
      return Result.fail(
        new OpenAITranslateError({ detail: "parse system: expected block object" }),
      );
    }
    const blockType = asString(item.type);
    if (blockType !== "" && blockType !== "text") {
      return Result.fail(new OpenAIUnsupportedError({ construct: `system.${blockType}` }));
    }
    const text = asString(item.text);
    if (text !== "") {
      parts.push(text);
    }
  }
  return Result.succeed(parts.join("\n\n"));
};

const effortFor = (req: JsonRecord): string | undefined => {
  const thinking = req.thinking;
  if (!isRecord(thinking)) {
    return undefined;
  }
  const kind = asString(thinking.type);
  switch (kind) {
    case "disabled":
      return undefined;
    case "adaptive":
      return "medium";
    case "enabled": {
      const maxTokens = asNumber(req.max_tokens);
      const budgetTokens = asNumber(thinking.budget_tokens);
      if (maxTokens <= 0 || budgetTokens <= 0) {
        return "medium";
      }
      const ratio = budgetTokens / maxTokens;
      if (ratio >= 0.9) {
        return "high";
      }
      if (ratio >= 0.5) {
        return "medium";
      }
      return "low";
    }
    default:
      return "medium";
  }
};

const translateToolChoice = (raw: unknown): unknown => {
  if (!isRecord(raw)) {
    return undefined;
  }
  switch (asString(raw.type)) {
    case "auto":
      return "auto";
    case "any":
      return "required";
    case "none":
      return "none";
    case "tool":
      return { name: asString(raw.name), type: "function" };
    default:
      return undefined;
  }
};

const normalizeSchemaValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(normalizeSchemaValue);
  }
  if (!isRecord(value)) {
    return value;
  }
  const out: JsonRecord = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = normalizeSchemaValue(child);
  }
  if (out.type === "object" && !("properties" in out)) {
    out.properties = {};
  }
  return out;
};

const normalizeSchema = (raw: unknown): unknown => {
  if (raw === undefined) {
    return { properties: {}, type: "object" };
  }
  return normalizeSchemaValue(raw);
};

const contentBlocks = (
  raw: unknown,
): Result.Result<ReadonlyArray<JsonRecord>, OpenAITranslateError> => {
  if (raw === undefined || raw === null) {
    return Result.succeed([]);
  }
  if (typeof raw === "string") {
    return Result.succeed([{ text: raw, type: "text" }]);
  }
  if (!Array.isArray(raw)) {
    return Result.fail(
      new OpenAITranslateError({ detail: "parse message content: expected string or array" }),
    );
  }
  const blocks: Array<JsonRecord> = [];
  for (const item of raw) {
    if (isRecord(item)) {
      blocks.push(item);
    } else if (item === null) {
      blocks.push({});
    } else {
      return Result.fail(
        new OpenAITranslateError({ detail: "parse message content: expected block object" }),
      );
    }
  }
  return Result.succeed(blocks);
};

const toolResultText = (raw: unknown): Result.Result<string, OpenAIRequestError> => {
  if (raw === undefined || raw === null) {
    return Result.succeed("");
  }
  if (typeof raw === "string") {
    return Result.succeed(raw);
  }
  if (!Array.isArray(raw)) {
    return Result.succeed(JSON.stringify(raw));
  }
  const parts: Array<string> = [];
  for (const item of raw) {
    if (!isRecord(item) && item !== null) {
      return Result.succeed(JSON.stringify(raw));
    }
  }
  for (const item of raw) {
    const block = isRecord(item) ? item : {};
    const blockType = asString(block.type);
    switch (blockType) {
      case "text":
      case "":
        parts.push(asString(block.text));
        break;
      case "image":
        parts.push("[image omitted: not representable in a tool result]");
        break;
      default:
        return Result.fail(new OpenAIUnsupportedError({ construct: `tool_result.${blockType}` }));
    }
  }
  return Result.succeed(parts.join("\n"));
};

const imagePart = (raw: unknown): Result.Result<JsonRecord, OpenAIRequestError> => {
  if (raw === undefined) {
    return Result.fail(new OpenAITranslateError({ detail: "parse image source: missing source" }));
  }
  if (raw === null) {
    return Result.fail(new OpenAIUnsupportedError({ construct: "image.source." }));
  }
  if (!isRecord(raw)) {
    return Result.fail(new OpenAITranslateError({ detail: "parse image source: expected object" }));
  }
  const srcType = asString(raw.type);
  switch (srcType) {
    case "base64":
      return Result.succeed({
        image_url: `data:${asString(raw.media_type)};base64,${asString(raw.data)}`,
        type: "input_image",
      });
    case "url":
      return Result.succeed({
        image_url: asString(raw.url),
        type: "input_image",
      });
    default:
      return Result.fail(new OpenAIUnsupportedError({ construct: `image.source.${srcType}` }));
  }
};

const translateMessage = (
  message: JsonRecord,
): Result.Result<ReadonlyArray<JsonRecord>, OpenAIRequestError> => {
  const blocksResult = contentBlocks(message.content);
  if (Result.isFailure(blocksResult)) {
    return Result.fail(blocksResult.failure);
  }
  const role = asString(message.role);
  const textType = role === "assistant" ? "output_text" : "input_text";
  const items: Array<JsonRecord> = [];
  let parts: Array<JsonRecord> = [];

  const flushText = () => {
    if (parts.length === 0) {
      return;
    }
    items.push({ content: parts, role });
    parts = [];
  };

  for (const block of blocksResult.success) {
    const blockType = asString(block.type);
    switch (blockType) {
      case "text": {
        const text = asString(block.text);
        if (text !== "") {
          parts.push({ text, type: textType });
        }
        break;
      }
      case "thinking":
      case "redacted_thinking":
        // Dropped by design: Anthropic signatures cannot round-trip through Responses reasoning items.
        break;
      case "tool_use": {
        const args = block.input === undefined ? "{}" : JSON.stringify(block.input);
        flushText();
        items.push({
          arguments: args,
          call_id: asString(block.id),
          name: asString(block.name),
          type: "function_call",
        });
        break;
      }
      case "tool_result": {
        const textResult = toolResultText(block.content);
        if (Result.isFailure(textResult)) {
          return Result.fail(textResult.failure);
        }
        let text = textResult.success;
        if (block.is_error === true) {
          text = `[tool error] ${text}`;
        }
        flushText();
        items.push({
          call_id: asString(block.tool_use_id),
          output: text,
          type: "function_call_output",
        });
        break;
      }
      case "image": {
        const partResult = imagePart(block.source);
        if (Result.isFailure(partResult)) {
          return Result.fail(partResult.failure);
        }
        parts.push(partResult.success);
        break;
      }
      default:
        return Result.fail(new OpenAIUnsupportedError({ construct: blockType }));
    }
  }

  flushText();
  return Result.succeed(items);
};

export const translateRequestSync = (
  body: string | Uint8Array,
  model: string,
): Result.Result<string, OpenAIRequestError> => {
  const parsedResult = parseJsonObject(decodeBody(body), "parse messages request");
  if (Result.isFailure(parsedResult)) {
    return Result.fail(parsedResult.failure);
  }
  const inputReq = parsedResult.success;

  const instructionsResult = systemText(inputReq.system);
  if (Result.isFailure(instructionsResult)) {
    return Result.fail(instructionsResult.failure);
  }

  const out: JsonRecord = {
    model,
    input: [] as Array<JsonRecord>,
  };

  if (instructionsResult.success !== "") {
    out.instructions = instructionsResult.success;
  }

  if (Array.isArray(inputReq.tools) && inputReq.tools.length > 0) {
    const tools: Array<JsonRecord> = [];
    for (const rawTool of inputReq.tools) {
      const tool = isRecord(rawTool) ? rawTool : {};
      const mapped: JsonRecord = {
        type: "function",
        name: asString(tool.name),
      };
      const description = asString(tool.description);
      if (description !== "") {
        mapped.description = description;
      }
      mapped.parameters = normalizeSchema(tool.input_schema);
      tools.push(mapped);
    }
    out.tools = tools;
  }

  const toolChoice = translateToolChoice(inputReq.tool_choice);
  if (toolChoice !== undefined) {
    out.tool_choice = toolChoice;
  }

  const maxTokens = asNumber(inputReq.max_tokens);
  if (maxTokens !== 0) {
    out.max_output_tokens = maxTokens;
  }

  if (typeof inputReq.temperature === "number" && Number.isFinite(inputReq.temperature)) {
    out.temperature = inputReq.temperature;
  }

  const effort = effortFor(inputReq);
  if (effort !== undefined) {
    out.reasoning = { effort };
  }

  out.store = false;

  if (inputReq.stream === true) {
    out.stream = true;
  }

  if (Array.isArray(inputReq.stop_sequences) && inputReq.stop_sequences.length > 0) {
    return Result.fail(new OpenAIUnsupportedError({ construct: "stop_sequences" }));
  }
  if (inputReq.top_p !== undefined && inputReq.top_p !== null) {
    return Result.fail(new OpenAIUnsupportedError({ construct: "top_p" }));
  }
  if (inputReq.top_k !== undefined && inputReq.top_k !== null) {
    return Result.fail(new OpenAIUnsupportedError({ construct: "top_k" }));
  }

  const inputItems = out.input as Array<JsonRecord>;
  if (Array.isArray(inputReq.messages)) {
    for (const rawMsg of inputReq.messages) {
      const msg = isRecord(rawMsg) ? rawMsg : {};
      const translated = translateMessage(msg);
      if (Result.isFailure(translated)) {
        return Result.fail(translated.failure);
      }
      for (const item of translated.success) {
        inputItems.push(item);
      }
    }
  }

  return Result.succeed(JSON.stringify(out));
};

export const translateResponseSync = (
  body: string | Uint8Array,
  requestedModel: string,
): Result.Result<string, OpenAITranslateError> => {
  const parsedResult = parseJsonObject(decodeBody(body), "parse responses reply");
  if (Result.isFailure(parsedResult)) {
    return Result.fail(parsedResult.failure);
  }
  const inputResp = parsedResult.success;

  const content: Array<JsonRecord> = [];
  let sawToolCall = false;
  let refused = false;

  if (Array.isArray(inputResp.output)) {
    for (const rawItem of inputResp.output) {
      if (!isRecord(rawItem)) {
        continue;
      }
      const itemType = asString(rawItem.type);
      switch (itemType) {
        case "message":
          if (Array.isArray(rawItem.content)) {
            for (const rawPart of rawItem.content) {
              if (!isRecord(rawPart)) {
                continue;
              }
              const partType = asString(rawPart.type);
              const text = asString(rawPart.text);
              const refusal = asString(rawPart.refusal);
              if (partType === "output_text" && text !== "") {
                content.push({ text, type: "text" });
              } else if (partType === "refusal" && refusal !== "") {
                refused = true;
                content.push({ text: refusal, type: "text" });
              }
            }
          }
          break;
        case "function_call": {
          sawToolCall = true;
          let input: unknown = {};
          const rawArgs = asString(rawItem.arguments);
          if (rawArgs !== "") {
            try {
              input = JSON.parse(rawArgs);
            } catch {
              input = { _raw_arguments: rawArgs };
            }
          }
          content.push({
            id: asString(rawItem.call_id),
            input,
            name: asString(rawItem.name),
            type: "tool_use",
          });
          break;
        }
        case "reasoning":
          break;
      }
    }
  }

  let stop = "end_turn";
  if (sawToolCall) {
    stop = "tool_use";
  } else if (refused) {
    stop = "refusal";
  } else if (asString(inputResp.status) === "incomplete") {
    stop = "max_tokens";
  }

  const usageObj = isRecord(inputResp.usage) ? inputResp.usage : {};
  const detailsObj = isRecord(usageObj.input_tokens_details) ? usageObj.input_tokens_details : {};
  const cached = asNumber(detailsObj.cached_tokens);
  const fresh = Math.max(asNumber(usageObj.input_tokens) - cached, 0);
  const outputTokens = asNumber(usageObj.output_tokens);

  const rawId = asString(inputResp.id);
  const id = rawId !== "" ? rawId : "msg_openai";

  const out = {
    content,
    id,
    model: requestedModel,
    role: "assistant",
    stop_reason: stop,
    stop_sequence: null,
    type: "message",
    usage: {
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: cached,
      input_tokens: fresh,
      output_tokens: outputTokens,
    },
  };

  return Result.succeed(JSON.stringify(out));
};

export const translateRequest = Effect.fn("iris.translate.openai.translateRequest")(function* (
  body: string | Uint8Array,
  model: string,
) {
  return yield* Effect.fromResult(translateRequestSync(body, model));
});

export const translateResponse = Effect.fn("iris.translate.openai.translateResponse")(function* (
  body: string | Uint8Array,
  requestedModel: string,
) {
  return yield* Effect.fromResult(translateResponseSync(body, requestedModel));
});
