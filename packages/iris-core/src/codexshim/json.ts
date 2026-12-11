export interface JsonSpan {
  readonly start: number;
  readonly end: number;
}

export interface JsonMember {
  readonly key: string;
  readonly val: JsonSpan;
}

function isWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function skipWs(raw: string, pos: number): number {
  let i = pos;
  while (i < raw.length && isWhitespace(raw.charCodeAt(i))) {
    i++;
  }
  return i;
}

function scanString(raw: string, pos: number): number {
  if (pos >= raw.length || raw.charCodeAt(pos) !== 0x22) {
    return -1;
  }
  let i = pos + 1;
  while (i < raw.length) {
    const ch = raw.charCodeAt(i);
    if (ch === 0x22) {
      return i + 1;
    }
    if (ch < 0x20) {
      return -1;
    }
    if (ch === 0x5c) {
      i++;
      if (i >= raw.length) {
        return -1;
      }
      const esc = raw.charCodeAt(i);
      if (
        esc === 0x22 ||
        esc === 0x5c ||
        esc === 0x2f ||
        esc === 0x62 ||
        esc === 0x66 ||
        esc === 0x6e ||
        esc === 0x72 ||
        esc === 0x74
      ) {
        i++;
        continue;
      }
      if (esc === 0x75) {
        if (i + 4 >= raw.length) {
          return -1;
        }
        for (let k = 1; k <= 4; k++) {
          if (!isHexDigit(raw.charCodeAt(i + k))) {
            return -1;
          }
        }
        i += 5;
        continue;
      }
      return -1;
    }
    i++;
  }
  return -1;
}

function scanNumber(raw: string, pos: number): number {
  let i = pos;
  if (i < raw.length && raw.charCodeAt(i) === 0x2d) {
    i++;
  }
  if (i >= raw.length) {
    return -1;
  }
  if (raw.charCodeAt(i) === 0x30) {
    i++;
  } else if (raw.charCodeAt(i) >= 0x31 && raw.charCodeAt(i) <= 0x39) {
    i++;
    while (i < raw.length && isDigit(raw.charCodeAt(i))) {
      i++;
    }
  } else {
    return -1;
  }
  if (i < raw.length && raw.charCodeAt(i) === 0x2e) {
    i++;
    if (i >= raw.length || !isDigit(raw.charCodeAt(i))) {
      return -1;
    }
    while (i < raw.length && isDigit(raw.charCodeAt(i))) {
      i++;
    }
  }
  if (i < raw.length && (raw.charCodeAt(i) === 0x65 || raw.charCodeAt(i) === 0x45)) {
    i++;
    if (i < raw.length && (raw.charCodeAt(i) === 0x2b || raw.charCodeAt(i) === 0x2d)) {
      i++;
    }
    if (i >= raw.length || !isDigit(raw.charCodeAt(i))) {
      return -1;
    }
    while (i < raw.length && isDigit(raw.charCodeAt(i))) {
      i++;
    }
  }
  return i;
}

function scanObject(raw: string, pos: number): number {
  let i = skipWs(raw, pos + 1);
  if (i < raw.length && raw.charCodeAt(i) === 0x7d) {
    return i + 1;
  }
  while (i < raw.length) {
    const keyEnd = scanString(raw, i);
    if (keyEnd < 0) {
      return -1;
    }
    i = skipWs(raw, keyEnd);
    if (i >= raw.length || raw.charCodeAt(i) !== 0x3a) {
      return -1;
    }
    i = skipWs(raw, i + 1);
    const valEnd = scanValue(raw, i);
    if (valEnd < 0) {
      return -1;
    }
    i = skipWs(raw, valEnd);
    if (i >= raw.length) {
      return -1;
    }
    const sep = raw.charCodeAt(i);
    if (sep === 0x7d) {
      return i + 1;
    }
    if (sep !== 0x2c) {
      return -1;
    }
    i = skipWs(raw, i + 1);
  }
  return -1;
}

function scanArray(raw: string, pos: number): number {
  let i = skipWs(raw, pos + 1);
  if (i < raw.length && raw.charCodeAt(i) === 0x5d) {
    return i + 1;
  }
  while (i < raw.length) {
    const valEnd = scanValue(raw, i);
    if (valEnd < 0) {
      return -1;
    }
    i = skipWs(raw, valEnd);
    if (i >= raw.length) {
      return -1;
    }
    const sep = raw.charCodeAt(i);
    if (sep === 0x5d) {
      return i + 1;
    }
    if (sep !== 0x2c) {
      return -1;
    }
    i = skipWs(raw, i + 1);
  }
  return -1;
}

function scanValue(raw: string, pos: number): number {
  if (pos >= raw.length) {
    return -1;
  }
  const ch = raw.charCodeAt(pos);
  if (ch === 0x22) {
    return scanString(raw, pos);
  }
  if (ch === 0x7b) {
    return scanObject(raw, pos);
  }
  if (ch === 0x5b) {
    return scanArray(raw, pos);
  }
  if (ch === 0x74) {
    return raw.startsWith("true", pos) ? pos + 4 : -1;
  }
  if (ch === 0x66) {
    return raw.startsWith("false", pos) ? pos + 5 : -1;
  }
  if (ch === 0x6e) {
    return raw.startsWith("null", pos) ? pos + 4 : -1;
  }
  if (ch === 0x2d || isDigit(ch)) {
    return scanNumber(raw, pos);
  }
  return -1;
}

export function decodeJsonString(raw: string): string | undefined {
  const start = skipWs(raw, 0);
  const end = scanString(raw, start);
  if (end < 0 || skipWs(raw, end) !== raw.length) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end));
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function objectMembers(raw: string): ReadonlyArray<JsonMember> | undefined {
  let i = skipWs(raw, 0);
  if (i >= raw.length || raw.charCodeAt(i) !== 0x7b) {
    return undefined;
  }
  i = skipWs(raw, i + 1);
  const members: Array<JsonMember> = [];
  if (i < raw.length && raw.charCodeAt(i) === 0x7d) {
    return skipWs(raw, i + 1) === raw.length ? members : undefined;
  }
  while (i < raw.length) {
    const keyStart = i;
    const keyEnd = scanString(raw, keyStart);
    if (keyEnd < 0) {
      return undefined;
    }
    const key = decodeJsonString(raw.slice(keyStart, keyEnd));
    if (key === undefined) {
      return undefined;
    }
    i = skipWs(raw, keyEnd);
    if (i >= raw.length || raw.charCodeAt(i) !== 0x3a) {
      return undefined;
    }
    const valStart = skipWs(raw, i + 1);
    const valEnd = scanValue(raw, valStart);
    if (valEnd < 0) {
      return undefined;
    }
    members.push({ key, val: { start: valStart, end: valEnd } });
    i = skipWs(raw, valEnd);
    if (i >= raw.length) {
      return undefined;
    }
    const sep = raw.charCodeAt(i);
    if (sep === 0x7d) {
      return skipWs(raw, i + 1) === raw.length ? members : undefined;
    }
    if (sep !== 0x2c) {
      return undefined;
    }
    i = skipWs(raw, i + 1);
  }
  return undefined;
}

export function arrayElements(raw: string): ReadonlyArray<JsonSpan> | undefined {
  let i = skipWs(raw, 0);
  if (i >= raw.length || raw.charCodeAt(i) !== 0x5b) {
    return undefined;
  }
  i = skipWs(raw, i + 1);
  const elems: Array<JsonSpan> = [];
  if (i < raw.length && raw.charCodeAt(i) === 0x5d) {
    return skipWs(raw, i + 1) === raw.length ? elems : undefined;
  }
  while (i < raw.length) {
    const valStart = i;
    const valEnd = scanValue(raw, valStart);
    if (valEnd < 0) {
      return undefined;
    }
    elems.push({ start: valStart, end: valEnd });
    i = skipWs(raw, valEnd);
    if (i >= raw.length) {
      return undefined;
    }
    const sep = raw.charCodeAt(i);
    if (sep === 0x5d) {
      return skipWs(raw, i + 1) === raw.length ? elems : undefined;
    }
    if (sep !== 0x2c) {
      return undefined;
    }
    i = skipWs(raw, i + 1);
  }
  return undefined;
}

export function stringAt(raw: string, span: JsonSpan): string | undefined {
  return decodeJsonString(raw.slice(span.start, span.end));
}

export function quote(value: string): string {
  return JSON.stringify(value);
}

export function joinArray(elems: ReadonlyArray<string>): string {
  return `[${elems.join(",")}]`;
}

interface Insertion {
  readonly after: number;
  readonly key: string;
  readonly val: string;
}

export class ObjectEdit {
  readonly raw: string;
  readonly members: ReadonlyArray<JsonMember>;
  private readonly sets = new Map<number, string>();
  private readonly drops = new Set<number>();
  private readonly inserts: Array<Insertion> = [];

  constructor(raw: string, members: ReadonlyArray<JsonMember>) {
    this.raw = raw;
    this.members = members;
  }

  index(key: string): number {
    for (let i = 0; i < this.members.length; i++) {
      if (this.members[i]?.key === key) {
        return i;
      }
    }
    return -1;
  }

  value(key: string): string | undefined {
    const i = this.index(key);
    if (i < 0) {
      return undefined;
    }
    const member = this.members[i];
    if (!member) {
      return undefined;
    }
    return this.raw.slice(member.val.start, member.val.end);
  }

  str(key: string): string | undefined {
    const i = this.index(key);
    if (i < 0) {
      return undefined;
    }
    const member = this.members[i];
    if (!member) {
      return undefined;
    }
    return stringAt(this.raw, member.val);
  }

  set(key: string, val: string): boolean {
    const i = this.index(key);
    if (i < 0) {
      return false;
    }
    this.sets.set(i, val);
    return true;
  }

  drop(key: string): void {
    const i = this.index(key);
    if (i >= 0) {
      this.drops.add(i);
    }
  }

  insert(after: string, key: string, val: string): void {
    const idx = after !== "" ? this.index(after) : -1;
    this.inserts.push({ after: idx, key, val });
  }

  changed(): boolean {
    return this.sets.size + this.drops.size + this.inserts.length > 0;
  }

  render(): string {
    if (!this.changed()) {
      return this.raw;
    }
    const open = this.raw.indexOf("{");
    const closing = this.raw.lastIndexOf("}");
    const chunks: Array<string> = [this.raw.slice(0, open + 1)];
    let wrote = false;

    const emit = (key: string, val: string) => {
      if (wrote) {
        chunks.push(",");
      }
      chunks.push(quote(key), ":", val);
      wrote = true;
    };

    for (let i = 0; i < this.members.length; i++) {
      if (this.drops.has(i)) {
        continue;
      }
      const member = this.members[i];
      if (!member) {
        continue;
      }
      if (i === 0) {
        chunks.push(this.raw.slice(open + 1, member.val.start));
      } else if (!this.drops.has(i - 1)) {
        const prev = this.members[i - 1];
        if (prev) {
          chunks.push(this.raw.slice(prev.val.end, member.val.start));
        }
      } else {
        // The gap opens with the separator that followed the dropped member.
        const prev = this.members[i - 1];
        if (prev) {
          const gap = this.raw.slice(prev.val.end, member.val.start);
          if (wrote) {
            chunks.push(",");
          }
          chunks.push(gap.slice(gap.indexOf(",") + 1));
        }
      }
      const replacement = this.sets.get(i);
      chunks.push(
        replacement !== undefined ? replacement : this.raw.slice(member.val.start, member.val.end),
      );
      wrote = true;
      for (const ins of this.inserts) {
        if (ins.after === i) {
          emit(ins.key, ins.val);
        }
      }
    }

    for (const ins of this.inserts) {
      if (ins.after < 0 || this.drops.has(ins.after)) {
        emit(ins.key, ins.val);
      }
    }

    const lastMember = this.members[this.members.length - 1];
    const tail = lastMember ? lastMember.val.end : open + 1;
    chunks.push(this.raw.slice(tail, closing), this.raw.slice(closing));
    return chunks.join("");
  }
}

export function newObjectEdit(raw: string): ObjectEdit | undefined {
  const members = objectMembers(raw);
  if (!members) {
    return undefined;
  }
  return new ObjectEdit(raw, members);
}
