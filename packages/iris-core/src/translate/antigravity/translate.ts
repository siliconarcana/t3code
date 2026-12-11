import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const textDecoder = new TextDecoder();

export class AntigravityUnsupportedError extends Schema.TaggedError<AntigravityUnsupportedError>()(
  "AntigravityUnsupportedError",
  {
    construct: Schema.String,
  },
) {
  override get message(): string {
    return `unsupported content block ${JSON.stringify(this.construct)} for an Antigravity-routed model`;
  }
}

export class AntigravityTranslateError extends Schema.TaggedError<AntigravityTranslateError>()(
  "AntigravityTranslateError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type AntigravityRequestError = AntigravityUnsupportedError | AntigravityTranslateError;

export interface AntigravityUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
}

export type HexGenerator = (byteLength: number) => string;

export interface AntigravityTranslateOptions {
  readonly generateHex?: HexGenerator;
}

export interface AntigravityRequestTranslation {
  readonly body: string;
  readonly stream: boolean;
}

export interface AntigravityResponseTranslation {
  readonly body: string;
  readonly usage: AntigravityUsage;
}

type JsonRecord = Record<string, unknown>;

export const defaultGenerateHex: HexGenerator = (byteLength) => {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Hex.encode(bytes);
};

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
): Result.Result<JsonRecord, AntigravityTranslateError> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return Result.fail(new AntigravityTranslateError({ detail: `${context}: ${detail}` }));
  }
  if (!isRecord(parsed)) {
    return Result.fail(
      new AntigravityTranslateError({ detail: `${context}: expected JSON object` }),
    );
  }
  return Result.succeed(parsed);
};

const DROPPED_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "$schema",
  "$id",
  "$defs",
  "definitions",
  "additionalProperties",
  "default",
  "title",
  "examples",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "patternProperties",
]);

const cleanSchemaNode = (value: unknown): unknown => {
  if (!isRecord(value)) {
    return value;
  }
  const out: JsonRecord = {};
  for (const [key, val] of Object.entries(value)) {
    if (DROPPED_SCHEMA_KEYS.has(key)) {
      continue;
    }
    switch (key) {
      case "const":
        out.enum = [val];
        break;
      case "type":
        if (Array.isArray(val)) {
          let primary = "";
          let nullable = false;
          for (const item of val) {
            const s = asString(item);
            if (s === "null") {
              nullable = true;
            } else if (primary === "" && s !== "") {
              primary = s;
            }
          }
          if (primary !== "") {
            out.type = primary;
          }
          if (nullable) {
            out.nullable = true;
          }
        } else {
          out[key] = val;
        }
        break;
      case "properties":
        if (isRecord(val)) {
          const cleaned: JsonRecord = {};
          for (const [propKey, propVal] of Object.entries(val)) {
            cleaned[propKey] = cleanSchemaNode(propVal);
          }
          out[key] = cleaned;
        }
        break;
      case "items":
        out[key] = cleanSchemaNode(val);
        break;
      case "anyOf":
      case "oneOf":
      case "allOf":
        if (Array.isArray(val)) {
          out[key] = val.map(cleanSchemaNode);
        }
        break;
      default:
        out[key] = val;
        break;
    }
  }
  return out;
};

const sanitizeSchema = (raw: unknown): unknown => {
  if (raw === undefined || raw === null) {
    return { properties: {}, type: "object" };
  }
  return cleanSchemaNode(raw);
};

const parseSystem = (
  raw: unknown,
): Result.Result<ReadonlyArray<JsonRecord>, AntigravityRequestError> => {
  if (raw === undefined || raw === null) {
    return Result.succeed([]);
  }
  if (typeof raw === "string") {
    return Result.succeed(raw === "" ? [] : [{ text: raw }]);
  }
  if (!Array.isArray(raw)) {
    return Result.fail(
      new AntigravityTranslateError({ detail: "parse system: expected string or array of blocks" }),
    );
  }
  const parts: Array<JsonRecord> = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      if (item === null) {
        return Result.fail(new AntigravityUnsupportedError({ construct: "system." }));
      }
      return Result.fail(
        new AntigravityTranslateError({ detail: "parse system: expected block object" }),
      );
    }
    const blockType = asString(item.type);
    if (blockType === "text") {
      const text = asString(item.text);
      if (text !== "") {
        parts.push({ text });
      }
    } else {
      return Result.fail(new AntigravityUnsupportedError({ construct: `system.${blockType}` }));
    }
  }
  return Result.succeed(parts);
};

const extractToolResultContent = (
  raw: unknown,
): { readonly text: string; readonly extraImages: ReadonlyArray<JsonRecord> } => {
  if (raw === undefined || raw === null) {
    return { extraImages: [], text: "" };
  }
  if (typeof raw === "string") {
    return { extraImages: [], text: raw };
  }
  if (!Array.isArray(raw)) {
    return { extraImages: [], text: JSON.stringify(raw) };
  }
  for (const item of raw) {
    if (!isRecord(item) && item !== null) {
      return { extraImages: [], text: JSON.stringify(raw) };
    }
  }
  const texts: Array<string> = [];
  const images: Array<JsonRecord> = [];
  for (const item of raw) {
    const block = isRecord(item) ? item : {};
    const blockType = asString(block.type);
    if (blockType === "text") {
      texts.push(asString(block.text));
    } else if (blockType === "image" && isRecord(block.source)) {
      const src = block.source;
      const data = asString(src.data);
      if (asString(src.type) === "base64" && data !== "") {
        const mimeType = asString(src.media_type) || "image/png";
        images.push({
          inlineData: { data, mimeType },
        });
      }
    }
  }
  return { extraImages: images, text: texts.join("\n") };
};

const translateBlocks = (
  raw: unknown,
  toolNames: Map<string, string>,
): Result.Result<ReadonlyArray<JsonRecord>, AntigravityRequestError> => {
  if (raw === undefined || raw === null) {
    return Result.succeed([]);
  }
  if (typeof raw === "string") {
    return Result.succeed(raw === "" ? [] : [{ text: raw }]);
  }
  if (!Array.isArray(raw)) {
    return Result.fail(
      new AntigravityTranslateError({ detail: "parse message content: expected string or array" }),
    );
  }
  const parts: Array<JsonRecord> = [];
  for (const item of raw) {
    if (!isRecord(item) && item !== null) {
      return Result.fail(
        new AntigravityTranslateError({ detail: "parse message content: expected block object" }),
      );
    }
    const block = isRecord(item) ? item : {};
    const blockType = asString(block.type);
    switch (blockType) {
      case "text": {
        const text = asString(block.text);
        if (text !== "") {
          parts.push({ text });
        }
        break;
      }
      case "thinking":
      case "redacted_thinking":
        // Reasoning is one-way: Anthropic signatures have no Gemini equivalent on replay.
        break;
      case "image": {
        if (block.source === undefined) {
          return Result.fail(
            new AntigravityTranslateError({ detail: "parse image source: missing source" }),
          );
        }
        if (block.source === null) {
          return Result.fail(new AntigravityUnsupportedError({ construct: "image." }));
        }
        if (!isRecord(block.source)) {
          return Result.fail(
            new AntigravityTranslateError({ detail: "parse image source: expected object" }),
          );
        }
        const srcType = asString(block.source.type);
        const data = asString(block.source.data);
        if (srcType !== "base64" || data === "") {
          return Result.fail(new AntigravityUnsupportedError({ construct: `image.${srcType}` }));
        }
        const mimeType = asString(block.source.media_type) || "image/png";
        parts.push({
          inlineData: { data, mimeType },
        });
        break;
      }
      case "tool_use": {
        let args: JsonRecord = {};
        if (block.input !== undefined && block.input !== null) {
          if (!isRecord(block.input)) {
            return Result.fail(
              new AntigravityTranslateError({ detail: "parse tool_use input: expected object" }),
            );
          }
          args = block.input;
        }
        const id = asString(block.id);
        const name = asString(block.name);
        if (id !== "" && name !== "") {
          toolNames.set(id, name);
        }
        const functionCall: JsonRecord = { name };
        if (id !== "") {
          functionCall.id = id;
        }
        if (Object.keys(args).length > 0) {
          functionCall.args = args;
        }
        parts.push({ functionCall });
        break;
      }
      case "tool_result": {
        const toolUseId = asString(block.tool_use_id);
        const name = toolNames.get(toolUseId) ?? toolUseId;
        const { extraImages, text } = extractToolResultContent(block.content);
        const response: JsonRecord = block.is_error === true ? { error: text } : { output: text };
        const functionResponse: JsonRecord = {
          name,
          response,
        };
        if (toolUseId !== "") {
          functionResponse.id = toolUseId;
        }
        parts.push({ functionResponse });
        for (const image of extraImages) {
          parts.push(image);
        }
        break;
      }
      default:
        return Result.fail(new AntigravityUnsupportedError({ construct: blockType }));
    }
  }
  return Result.succeed(parts);
};

const translateToolChoice = (
  raw: unknown,
): Result.Result<JsonRecord | undefined, AntigravityRequestError> => {
  if (raw === undefined || raw === null) {
    return Result.succeed(undefined);
  }
  if (!isRecord(raw)) {
    return Result.fail(
      new AntigravityTranslateError({ detail: "parse tool_choice: expected object" }),
    );
  }
  const choiceType = asString(raw.type);
  switch (choiceType) {
    case "":
    case "auto":
      return Result.succeed({ functionCallingConfig: { mode: "AUTO" } });
    case "any":
      return Result.succeed({ functionCallingConfig: { mode: "ANY" } });
    case "none":
      return Result.succeed({ functionCallingConfig: { mode: "NONE" } });
    case "tool": {
      const cfg: JsonRecord = { mode: "ANY" };
      const name = asString(raw.name);
      if (name !== "") {
        cfg.allowedFunctionNames = [name];
      }
      return Result.succeed({ functionCallingConfig: cfg });
    }
    default:
      return Result.fail(
        new AntigravityUnsupportedError({ construct: `tool_choice.${choiceType}` }),
      );
  }
};

export interface UnwrappedCcpaChunk {
  readonly responseId: string;
  readonly candidates: ReadonlyArray<JsonRecord>;
  readonly usageMetadata: JsonRecord | undefined;
}

export const unwrapCcpaChunk = (chunk: JsonRecord): UnwrappedCcpaChunk => {
  const source = isRecord(chunk.response) ? chunk.response : chunk;
  const responseId = isRecord(chunk.response) ? asString(chunk.response.responseId) : "";
  const candidates: Array<JsonRecord> = [];
  if (Array.isArray(source.candidates)) {
    for (const candidate of source.candidates) {
      if (isRecord(candidate)) {
        candidates.push(candidate);
      }
    }
  }
  const usageMetadata = isRecord(source.usageMetadata) ? source.usageMetadata : undefined;
  return { candidates, responseId, usageMetadata };
};

export const usageFromMetadata = (meta: JsonRecord | undefined): AntigravityUsage => {
  if (meta === undefined) {
    return { cacheReadInputTokens: 0, inputTokens: 0, outputTokens: 0 };
  }
  const prompt = asNumber(meta.promptTokenCount);
  const cached = asNumber(meta.cachedContentTokenCount);
  const freshIn = Math.max(prompt - cached, 0);
  const outputTokens = asNumber(meta.candidatesTokenCount) + asNumber(meta.thoughtsTokenCount);
  return {
    cacheReadInputTokens: cached,
    inputTokens: freshIn,
    outputTokens,
  };
};

export const mapStopReason = (finishReason: string, sawToolUse: boolean): string => {
  if (sawToolUse) {
    return "tool_use";
  }
  if (finishReason === "MAX_TOKENS") {
    return "max_tokens";
  }
  return "end_turn";
};

export const normalizeResponseId = (respId: string, generateHex: HexGenerator): string => {
  if (respId === "") {
    return `msg_${generateHex(12)}`;
  }
  if (!respId.startsWith("msg_")) {
    return `msg_${respId}`;
  }
  return respId;
};

const sortJsonKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeys);
  }
  if (!isRecord(value)) {
    return value;
  }
  const out: JsonRecord = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = sortJsonKeys(value[key]);
  }
  return out;
};

export const canonicalJsonStringify = (value: unknown): string =>
  JSON.stringify(sortJsonKeys(value));

export const translateRequestSync = (
  body: string | Uint8Array,
  targetModel: string,
  projectId: string,
  options?: AntigravityTranslateOptions,
): Result.Result<AntigravityRequestTranslation, AntigravityRequestError> => {
  const parsedResult = parseJsonObject(decodeBody(body), "parse messages request");
  if (Result.isFailure(parsedResult)) {
    return Result.fail(parsedResult.failure);
  }
  const inputReq = parsedResult.success;
  const model = targetModel !== "" ? targetModel : asString(inputReq.model);
  const generateHex = options?.generateHex ?? defaultGenerateHex;

  const contents: Array<{ readonly role: string; readonly parts: Array<JsonRecord> }> = [];
  const req: JsonRecord = { contents };

  const sysResult = parseSystem(inputReq.system);
  if (Result.isFailure(sysResult)) {
    return Result.fail(sysResult.failure);
  }
  if (sysResult.success.length > 0) {
    req.systemInstruction = {
      parts: sysResult.success,
      role: "user",
    };
  }

  if (Array.isArray(inputReq.tools) && inputReq.tools.length > 0) {
    const decls: Array<JsonRecord> = [];
    for (const rawTool of inputReq.tools) {
      const tool = isRecord(rawTool) ? rawTool : {};
      const decl: JsonRecord = {
        name: asString(tool.name),
      };
      const description = asString(tool.description);
      if (description !== "") {
        decl.description = description;
      }
      decl.parameters = sanitizeSchema(tool.input_schema);
      decls.push(decl);
    }
    req.tools = [{ functionDeclarations: decls }];
  }

  const toolChoiceResult = translateToolChoice(inputReq.tool_choice);
  if (Result.isFailure(toolChoiceResult)) {
    return Result.fail(toolChoiceResult.failure);
  }
  if (toolChoiceResult.success !== undefined) {
    req.toolConfig = toolChoiceResult.success;
  }

  const gen: JsonRecord = {};
  let hasGen = false;
  const maxTokens = asNumber(inputReq.max_tokens);
  if (maxTokens > 0) {
    gen.maxOutputTokens = maxTokens;
    hasGen = true;
  }
  if (typeof inputReq.temperature === "number" && Number.isFinite(inputReq.temperature)) {
    gen.temperature = inputReq.temperature;
    hasGen = true;
  }
  if (typeof inputReq.top_p === "number" && Number.isFinite(inputReq.top_p)) {
    gen.topP = inputReq.top_p;
    hasGen = true;
  }
  if (typeof inputReq.top_k === "number" && Number.isFinite(inputReq.top_k)) {
    gen.topK = inputReq.top_k;
    hasGen = true;
  }
  if (Array.isArray(inputReq.stop_sequences) && inputReq.stop_sequences.length > 0) {
    gen.stopSequences = inputReq.stop_sequences;
    hasGen = true;
  }
  if (isRecord(inputReq.thinking)) {
    const thinkingType = asString(inputReq.thinking.type);
    if (thinkingType === "enabled") {
      const thinkingConfig: JsonRecord = { includeThoughts: true };
      const budget = asNumber(inputReq.thinking.budget_tokens);
      if (budget > 0) {
        thinkingConfig.thinkingBudget = budget;
      }
      gen.thinkingConfig = thinkingConfig;
      hasGen = true;
    } else if (thinkingType === "adaptive") {
      gen.thinkingConfig = { includeThoughts: true };
      hasGen = true;
    }
  }
  if (hasGen) {
    req.generationConfig = gen;
  }

  const toolNames = new Map<string, string>();
  if (Array.isArray(inputReq.messages)) {
    for (const rawMsg of inputReq.messages) {
      const msg = isRecord(rawMsg) ? rawMsg : {};
      const role = asString(msg.role) === "assistant" ? "model" : "user";
      const partsResult = translateBlocks(msg.content, toolNames);
      if (Result.isFailure(partsResult)) {
        return Result.fail(partsResult.failure);
      }
      if (partsResult.success.length === 0) {
        continue;
      }
      const prev = contents[contents.length - 1];
      if (prev !== undefined && prev.role === role) {
        for (const part of partsResult.success) {
          prev.parts.push(part);
        }
      } else {
        contents.push({ parts: [...partsResult.success], role });
      }
    }
  }

  const env: JsonRecord = {};
  if (projectId !== "") {
    env.project = projectId;
  }
  env.model = model;
  env.requestId = `agent-${generateHex(8)}`;
  env.userAgent = "antigravity";
  env.requestType = "agent";
  env.request = req;

  return Result.succeed({
    body: JSON.stringify(env),
    stream: inputReq.stream === true,
  });
};

export const translateResponseSync = (
  raw: string | Uint8Array,
  model: string,
  options?: AntigravityTranslateOptions,
): Result.Result<AntigravityResponseTranslation, AntigravityTranslateError> => {
  const parsedResult = parseJsonObject(decodeBody(raw), "parse antigravity response");
  if (Result.isFailure(parsedResult)) {
    return Result.fail(parsedResult.failure);
  }
  const generateHex = options?.generateHex ?? defaultGenerateHex;
  const { candidates, responseId, usageMetadata } = unwrapCcpaChunk(parsedResult.success);
  const respId = normalizeResponseId(responseId, generateHex);
  const usage = usageFromMetadata(usageMetadata);

  const content: Array<JsonRecord> = [];
  let sawToolUse = false;
  let finishReason = "";

  const firstCandidate = candidates[0];
  if (firstCandidate !== undefined) {
    finishReason = asString(firstCandidate.finishReason);
    const candContent = isRecord(firstCandidate.content) ? firstCandidate.content : {};
    if (Array.isArray(candContent.parts)) {
      for (const rawPart of candContent.parts) {
        if (!isRecord(rawPart) || rawPart.thought === true) {
          continue;
        }
        const text = asString(rawPart.text);
        if (text !== "") {
          content.push({ text, type: "text" });
        }
        if (isRecord(rawPart.functionCall)) {
          sawToolUse = true;
          const callId = asString(rawPart.functionCall.id) || `toolu_${generateHex(12)}`;
          const args = isRecord(rawPart.functionCall.args) ? rawPart.functionCall.args : {};
          content.push({
            id: callId,
            input: args,
            name: asString(rawPart.functionCall.name),
            type: "tool_use",
          });
        }
      }
    }
  }

  const msg = {
    content,
    id: respId,
    model,
    role: "assistant",
    stop_reason: mapStopReason(finishReason, sawToolUse),
    stop_sequence: null,
    type: "message",
    usage: {
      cache_read_input_tokens: usage.cacheReadInputTokens,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
    },
  };

  return Result.succeed({
    body: JSON.stringify(msg),
    usage,
  });
};

const extractBalancedJsonObject = (text: string, startPos: number): string | undefined => {
  let i = startPos;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      break;
    }
    i += 1;
  }
  if (text[i] !== "{") {
    return undefined;
  }
  const start = i;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return undefined;
};

export const extractUsage = (raw: string | Uint8Array): AntigravityUsage => {
  const text = decodeBody(raw);
  const key = '"usageMetadata":';
  let best: AntigravityUsage = {
    cacheReadInputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf(key, pos);
    if (idx < 0) {
      break;
    }
    pos = idx + key.length;
    const objSlice = extractBalancedJsonObject(text, pos);
    if (objSlice === undefined) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(objSlice);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    const usage = usageFromMetadata(parsed);
    if (usage.inputTokens + usage.outputTokens + usage.cacheReadInputTokens > 0) {
      best = usage;
    }
  }
  return best;
};

export const translateRequest = Effect.fn("iris.translate.antigravity.translateRequest")(function* (
  body: string | Uint8Array,
  targetModel: string,
  projectId: string,
  options?: AntigravityTranslateOptions,
) {
  return yield* Effect.fromResult(translateRequestSync(body, targetModel, projectId, options));
});

export const translateResponse = Effect.fn("iris.translate.antigravity.translateResponse")(
  function* (raw: string | Uint8Array, model: string, options?: AntigravityTranslateOptions) {
    return yield* Effect.fromResult(translateResponseSync(raw, model, options));
  },
);
