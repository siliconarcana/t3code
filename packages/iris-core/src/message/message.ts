const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const BYTE_TAB = 0x09;
const BYTE_LF = 0x0a;
const BYTE_CR = 0x0d;
const BYTE_SPACE = 0x20;
const BYTE_QUOTE = 0x22;
const BYTE_COMMA = 0x2c;
const BYTE_MINUS = 0x2d;
const BYTE_DOT = 0x2e;
const BYTE_SLASH = 0x2f;
const BYTE_0 = 0x30;
const BYTE_9 = 0x39;
const BYTE_COLON = 0x3a;
const BYTE_UPPER_E = 0x45;
const BYTE_LBRACKET = 0x5b;
const BYTE_BACKSLASH = 0x5c;
const BYTE_RBRACKET = 0x5d;
const BYTE_LOWER_E = 0x65;
const BYTE_LBRACE = 0x7b;
const BYTE_RBRACE = 0x7d;
const BYTE_PLUS = 0x2b;

const MODEL_1M_SUFFIX = "[1m]";

const LEGACY_SESSION_RE =
  /session_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

const JSON_ACCOUNT_UUID_PREFIX = textEncoder.encode('account_uuid\\":\\"');
const LEGACY_ACCOUNT_UUID_PREFIX = textEncoder.encode("account_");

type JsonValueType = "string" | "object" | "array" | "number" | "boolean" | "null";

interface TopLevelField {
  readonly key: string;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly valueType: JsonValueType;
}

interface ScannedObject {
  readonly openBrace: number;
  readonly fields: ReadonlyArray<TopLevelField>;
}

const isWhitespace = (byte: number): boolean =>
  byte === BYTE_SPACE || byte === BYTE_TAB || byte === BYTE_LF || byte === BYTE_CR;

const isHexDigit = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) ||
  (byte >= 0x41 && byte <= 0x46) ||
  (byte >= 0x61 && byte <= 0x66);

const skipWhitespace = (bytes: Uint8Array, pos: number, end: number): number => {
  let i = pos;
  while (i < end && isWhitespace(bytes[i]!)) {
    i += 1;
  }
  return i;
};

const skipString = (bytes: Uint8Array, pos: number, end: number): number => {
  if (pos >= end || bytes[pos] !== BYTE_QUOTE) {
    return -1;
  }
  let i = pos + 1;
  while (i < end) {
    const b = bytes[i]!;
    if (b === BYTE_QUOTE) {
      return i + 1;
    }
    if (b < 0x20) {
      return -1;
    }
    if (b === BYTE_BACKSLASH) {
      i += 1;
      if (i >= end) {
        return -1;
      }
      const esc = bytes[i]!;
      if (
        esc === BYTE_QUOTE ||
        esc === BYTE_BACKSLASH ||
        esc === BYTE_SLASH ||
        esc === 0x62 || // b
        esc === 0x66 || // f
        esc === 0x6e || // n
        esc === 0x72 || // r
        esc === 0x74 // t
      ) {
        i += 1;
        continue;
      }
      if (esc === 0x75) {
        // \uXXXX
        if (i + 4 >= end) {
          return -1;
        }
        if (
          !isHexDigit(bytes[i + 1]!) ||
          !isHexDigit(bytes[i + 2]!) ||
          !isHexDigit(bytes[i + 3]!) ||
          !isHexDigit(bytes[i + 4]!)
        ) {
          return -1;
        }
        i += 5;
        continue;
      }
      return -1;
    }
    i += 1;
  }
  return -1;
};

const skipNumber = (bytes: Uint8Array, pos: number, end: number): number => {
  let i = pos;
  if (i < end && bytes[i] === BYTE_MINUS) {
    i += 1;
  }
  if (i >= end) {
    return -1;
  }
  if (bytes[i] === BYTE_0) {
    i += 1;
  } else if (bytes[i]! >= 0x31 && bytes[i]! <= BYTE_9) {
    i += 1;
    while (i < end && bytes[i]! >= BYTE_0 && bytes[i]! <= BYTE_9) {
      i += 1;
    }
  } else {
    return -1;
  }
  if (i < end && bytes[i] === BYTE_DOT) {
    i += 1;
    if (i >= end || bytes[i]! < BYTE_0 || bytes[i]! > BYTE_9) {
      return -1;
    }
    while (i < end && bytes[i]! >= BYTE_0 && bytes[i]! <= BYTE_9) {
      i += 1;
    }
  }
  if (i < end && (bytes[i] === BYTE_LOWER_E || bytes[i] === BYTE_UPPER_E)) {
    i += 1;
    if (i < end && (bytes[i] === BYTE_PLUS || bytes[i] === BYTE_MINUS)) {
      i += 1;
    }
    if (i >= end || bytes[i]! < BYTE_0 || bytes[i]! > BYTE_9) {
      return -1;
    }
    while (i < end && bytes[i]! >= BYTE_0 && bytes[i]! <= BYTE_9) {
      i += 1;
    }
  }
  return i;
};

const matchAsciiLiteral = (
  bytes: Uint8Array,
  pos: number,
  end: number,
  literal: string,
): number => {
  if (pos + literal.length > end) {
    return -1;
  }
  for (let i = 0; i < literal.length; i += 1) {
    if (bytes[pos + i] !== literal.charCodeAt(i)) {
      return -1;
    }
  }
  return pos + literal.length;
};

const classifyValue = (byte: number): JsonValueType | undefined => {
  if (byte === BYTE_QUOTE) return "string";
  if (byte === BYTE_LBRACE) return "object";
  if (byte === BYTE_LBRACKET) return "array";
  if (byte === BYTE_MINUS || (byte >= BYTE_0 && byte <= BYTE_9)) return "number";
  if (byte === 0x74 || byte === 0x66) return "boolean";
  if (byte === 0x6e) return "null";
  return undefined;
};

// Iterative JSON value skipper so deeply nested payloads cannot overflow the stack.
const skipValue = (bytes: Uint8Array, pos: number, end: number): number => {
  type Container = "object" | "array";
  const stack: Array<Container> = [];
  let i = skipWhitespace(bytes, pos, end);

  for (;;) {
    if (i >= end) {
      return -1;
    }
    const b = bytes[i]!;
    if (b === BYTE_LBRACE) {
      i = skipWhitespace(bytes, i + 1, end);
      if (i >= end) return -1;
      if (bytes[i] === BYTE_RBRACE) {
        i += 1;
      } else {
        stack.push("object");
        i = skipString(bytes, i, end);
        if (i < 0) return -1;
        i = skipWhitespace(bytes, i, end);
        if (i >= end || bytes[i] !== BYTE_COLON) return -1;
        i = skipWhitespace(bytes, i + 1, end);
        continue;
      }
    } else if (b === BYTE_LBRACKET) {
      i = skipWhitespace(bytes, i + 1, end);
      if (i >= end) return -1;
      if (bytes[i] === BYTE_RBRACKET) {
        i += 1;
      } else {
        stack.push("array");
        continue;
      }
    } else if (b === BYTE_QUOTE) {
      i = skipString(bytes, i, end);
      if (i < 0) return -1;
    } else if (b === BYTE_MINUS || (b >= BYTE_0 && b <= BYTE_9)) {
      i = skipNumber(bytes, i, end);
      if (i < 0) return -1;
    } else if (b === 0x74) {
      i = matchAsciiLiteral(bytes, i, end, "true");
      if (i < 0) return -1;
    } else if (b === 0x66) {
      i = matchAsciiLiteral(bytes, i, end, "false");
      if (i < 0) return -1;
    } else if (b === 0x6e) {
      i = matchAsciiLiteral(bytes, i, end, "null");
      if (i < 0) return -1;
    } else {
      return -1;
    }

    while (stack.length > 0) {
      i = skipWhitespace(bytes, i, end);
      if (i >= end) return -1;
      const top = stack[stack.length - 1]!;
      const next = bytes[i]!;
      if (top === "object") {
        if (next === BYTE_RBRACE) {
          stack.pop();
          i += 1;
          continue;
        }
        if (next === BYTE_COMMA) {
          i = skipWhitespace(bytes, i + 1, end);
          i = skipString(bytes, i, end);
          if (i < 0) return -1;
          i = skipWhitespace(bytes, i, end);
          if (i >= end || bytes[i] !== BYTE_COLON) return -1;
          i = skipWhitespace(bytes, i + 1, end);
          break;
        }
        return -1;
      }
      if (next === BYTE_RBRACKET) {
        stack.pop();
        i += 1;
        continue;
      }
      if (next === BYTE_COMMA) {
        i = skipWhitespace(bytes, i + 1, end);
        break;
      }
      return -1;
    }

    if (stack.length === 0) {
      return i;
    }
  }
};

const decodeJsonStringSlice = (bytes: Uint8Array, start: number, end: number): string => {
  const innerStart = start + 1;
  const innerEnd = end - 1;
  let hasEscape = false;
  for (let i = innerStart; i < innerEnd; i += 1) {
    if (bytes[i] === BYTE_BACKSLASH) {
      hasEscape = true;
      break;
    }
  }
  const raw = textDecoder.decode(bytes.subarray(innerStart, innerEnd));
  if (!hasEscape) {
    return raw;
  }
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      i += 1;
      continue;
    }
    const esc = raw[i + 1];
    switch (esc) {
      case '"':
        out += '"';
        i += 2;
        break;
      case "\\":
        out += "\\";
        i += 2;
        break;
      case "/":
        out += "/";
        i += 2;
        break;
      case "b":
        out += "\b";
        i += 2;
        break;
      case "f":
        out += "\f";
        i += 2;
        break;
      case "n":
        out += "\n";
        i += 2;
        break;
      case "r":
        out += "\r";
        i += 2;
        break;
      case "t":
        out += "\t";
        i += 2;
        break;
      case "u": {
        const code = Number.parseInt(raw.slice(i + 2, i + 6), 16);
        out += String.fromCharCode(code);
        i += 6;
        break;
      }
      default:
        out += esc ?? "";
        i += 2;
        break;
    }
  }
  return out;
};

const encodeJsonStringBytes = (value: string): Uint8Array => {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += "\\\\";
    } else if (code === 0x08) {
      out += "\\b";
    } else if (code === 0x0c) {
      out += "\\f";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += value[i]!;
    }
  }
  out += '"';
  return textEncoder.encode(out);
};

const scanObjectFields = (
  bytes: Uint8Array,
  start: number,
  end: number,
): ScannedObject | undefined => {
  const openBrace = skipWhitespace(bytes, start, end);
  if (openBrace >= end || bytes[openBrace] !== BYTE_LBRACE) {
    return undefined;
  }
  const fields: Array<TopLevelField> = [];
  let i = skipWhitespace(bytes, openBrace + 1, end);
  if (i >= end) {
    return undefined;
  }
  if (bytes[i] === BYTE_RBRACE) {
    const tail = skipWhitespace(bytes, i + 1, end);
    if (tail !== end) {
      return undefined;
    }
    return { openBrace, fields };
  }

  for (;;) {
    const keyStart = i;
    const keyEnd = skipString(bytes, keyStart, end);
    if (keyEnd < 0) {
      return undefined;
    }
    i = skipWhitespace(bytes, keyEnd, end);
    if (i >= end || bytes[i] !== BYTE_COLON) {
      return undefined;
    }
    const valueStart = skipWhitespace(bytes, i + 1, end);
    if (valueStart >= end) {
      return undefined;
    }
    const valueType = classifyValue(bytes[valueStart]!);
    if (valueType === undefined) {
      return undefined;
    }
    const valueEnd = skipValue(bytes, valueStart, end);
    if (valueEnd < 0) {
      return undefined;
    }
    fields.push({
      key: decodeJsonStringSlice(bytes, keyStart, keyEnd),
      valueStart,
      valueEnd,
      valueType,
    });
    i = skipWhitespace(bytes, valueEnd, end);
    if (i >= end) {
      return undefined;
    }
    if (bytes[i] === BYTE_RBRACE) {
      const tail = skipWhitespace(bytes, i + 1, end);
      if (tail !== end) {
        return undefined;
      }
      return { openBrace, fields };
    }
    if (bytes[i] === BYTE_COMMA) {
      i = skipWhitespace(bytes, i + 1, end);
      continue;
    }
    return undefined;
  }
};

const findLastField = (
  fields: ReadonlyArray<TopLevelField>,
  key: string,
): TopLevelField | undefined => {
  for (let i = fields.length - 1; i >= 0; i -= 1) {
    if (fields[i]!.key === key) {
      return fields[i]!;
    }
  }
  return undefined;
};

const matchesPrefixAt = (bytes: Uint8Array, pos: number, prefix: Uint8Array): boolean => {
  if (pos + prefix.byteLength > bytes.byteLength) {
    return false;
  }
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (bytes[pos + i] !== prefix[i]) {
      return false;
    }
  }
  return true;
};

const isUuidAt = (bytes: Uint8Array, pos: number): boolean => {
  if (pos + 36 > bytes.byteLength) {
    return false;
  }
  for (let i = 0; i < 36; i += 1) {
    const b = bytes[pos + i]!;
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (b !== BYTE_MINUS) {
        return false;
      }
    } else if (!isHexDigit(b)) {
      return false;
    }
  }
  return true;
};

const bytesEqualRange = (
  bytes: Uint8Array,
  start: number,
  end: number,
  other: Uint8Array,
): boolean => {
  if (end - start !== other.byteLength) {
    return false;
  }
  for (let i = 0; i < other.byteLength; i += 1) {
    if (bytes[start + i] !== other[i]) {
      return false;
    }
  }
  return true;
};

const concatChunks = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * Returns the top-level "model" field of a Messages request body, or "" if
 * absent or unparseable. Scans only top-level structure without full JSON.parse.
 */
export const extractModel = (body: Uint8Array): string => {
  const scanned = scanObjectFields(body, 0, body.byteLength);
  if (scanned === undefined) {
    return "";
  }
  const field = findLastField(scanned.fields, "model");
  if (field === undefined || field.valueType !== "string") {
    return "";
  }
  return decodeJsonStringSlice(body, field.valueStart, field.valueEnd);
};

/**
 * Returns metadata.user_id, or "" if absent or unparseable.
 */
export const extractUserId = (body: Uint8Array): string => {
  const scanned = scanObjectFields(body, 0, body.byteLength);
  if (scanned === undefined) {
    return "";
  }
  const metaField = findLastField(scanned.fields, "metadata");
  if (metaField === undefined || metaField.valueType !== "object") {
    return "";
  }
  const metaScanned = scanObjectFields(body, metaField.valueStart, metaField.valueEnd);
  if (metaScanned === undefined) {
    return "";
  }
  const userField = findLastField(metaScanned.fields, "user_id");
  if (userField === undefined || userField.valueType !== "string") {
    return "";
  }
  return decodeJsonStringSlice(body, userField.valueStart, userField.valueEnd);
};

/**
 * Returns the client session uuid embedded in metadata.user_id, or "" when
 * absent. Handles both JSON-encoded user_id strings and legacy
 * "user_..._session_<uuid>" strings.
 */
export const extractSessionId = (body: Uint8Array): string => {
  const uid = extractUserId(body);
  if (uid === "") {
    return "";
  }
  const uidBytes = textEncoder.encode(uid);
  const uidScanned = scanObjectFields(uidBytes, 0, uidBytes.byteLength);
  if (uidScanned !== undefined) {
    const sessionField = findLastField(uidScanned.fields, "session_id");
    if (sessionField !== undefined && sessionField.valueType === "string") {
      const value = decodeJsonStringSlice(uidBytes, sessionField.valueStart, sessionField.valueEnd);
      if (value !== "") {
        return value;
      }
    }
  }
  const match = LEGACY_SESSION_RE.exec(uid);
  return match?.[1] ?? "";
};

export interface SetModelResult {
  readonly body: Uint8Array;
  readonly ok: boolean;
}

/**
 * Rewrites the top-level "model" field at byte level, leaving nested "model"
 * fields and all other bytes untouched.
 */
export const setModel = (body: Uint8Array, model: string): SetModelResult => {
  const scanned = scanObjectFields(body, 0, body.byteLength);
  if (scanned === undefined) {
    return { body, ok: model === "" };
  }
  const field = findLastField(scanned.fields, "model");
  const cur =
    field !== undefined && field.valueType === "string"
      ? decodeJsonStringSlice(body, field.valueStart, field.valueEnd)
      : "";
  if (cur === "" || cur === model) {
    return { body, ok: cur === model };
  }
  const replacement = encodeJsonStringBytes(model);
  const out = concatChunks([
    body.subarray(0, field!.valueStart),
    replacement,
    body.subarray(field!.valueEnd),
  ]);
  return { body: out, ok: true };
};

/**
 * Strips the client-side "[1m]" context suffix from the top-level model field.
 * Returns the original Uint8Array unmodified when the suffix is absent.
 */
export const stripModelSuffix = (body: Uint8Array): Uint8Array => {
  const cur = extractModel(body);
  if (!cur.endsWith(MODEL_1M_SUFFIX)) {
    return body;
  }
  return setModel(body, cur.slice(0, -MODEL_1M_SUFFIX.length)).body;
};

export interface InsertFieldResult {
  readonly body: Uint8Array;
  readonly inserted: boolean;
}

/**
 * Inserts a top-level field right after the opening brace when the object does
 * not already carry that key, keeping every other byte identical.
 */
export const insertField = (
  body: Uint8Array,
  key: string,
  rawValue: Uint8Array | string,
): InsertFieldResult => {
  const scanned = scanObjectFields(body, 0, body.byteLength);
  if (scanned === undefined) {
    return { body, inserted: false };
  }
  if (findLastField(scanned.fields, key) !== undefined) {
    return { body, inserted: false };
  }
  const keyBytes = encodeJsonStringBytes(key);
  const valueBytes = typeof rawValue === "string" ? textEncoder.encode(rawValue) : rawValue;
  const separator = scanned.fields.length > 0 ? new Uint8Array([BYTE_COMMA]) : new Uint8Array(0);
  const out = concatChunks([
    body.subarray(0, scanned.openBrace + 1),
    keyBytes,
    new Uint8Array([BYTE_COLON]),
    valueBytes,
    separator,
    body.subarray(scanned.openBrace + 1),
  ]);
  return { body: out, inserted: true };
};

/**
 * Replaces the account UUID embedded in metadata.user_id at byte level. Returns
 * the original Uint8Array reference when unchanged so prompt caches hold.
 */
export const rewriteAccountUuid = (body: Uint8Array, uuid: string): Uint8Array => {
  if (uuid === "") {
    return body;
  }
  const replacement = textEncoder.encode(uuid);
  const chunks: Array<Uint8Array> = [];
  let lastCopy = 0;
  let changed = false;

  for (let i = 0; i < body.byteLength;) {
    if (body[i] !== 0x61) {
      // 'a'
      i += 1;
      continue;
    }
    if (matchesPrefixAt(body, i, JSON_ACCOUNT_UUID_PREFIX)) {
      const uuidStart = i + JSON_ACCOUNT_UUID_PREFIX.byteLength;
      const uuidEnd = uuidStart + 36;
      if (isUuidAt(body, uuidStart)) {
        if (!bytesEqualRange(body, uuidStart, uuidEnd, replacement)) {
          chunks.push(body.subarray(lastCopy, uuidStart), replacement);
          lastCopy = uuidEnd;
          changed = true;
        }
        i = uuidEnd;
        continue;
      }
    }
    if (matchesPrefixAt(body, i, LEGACY_ACCOUNT_UUID_PREFIX)) {
      const uuidStart = i + LEGACY_ACCOUNT_UUID_PREFIX.byteLength;
      const uuidEnd = uuidStart + 36;
      if (isUuidAt(body, uuidStart)) {
        if (!bytesEqualRange(body, uuidStart, uuidEnd, replacement)) {
          chunks.push(body.subarray(lastCopy, uuidStart), replacement);
          lastCopy = uuidEnd;
          changed = true;
        }
        i = uuidEnd;
        continue;
      }
    }
    i += 1;
  }

  if (!changed) {
    return body;
  }
  chunks.push(body.subarray(lastCopy));
  return concatChunks(chunks);
};
