import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  arrayElements,
  decodeJsonString,
  joinArray,
  newObjectEdit,
  type ObjectEdit,
  quote,
} from "./json.ts";

export const MAX_NAME_LENGTH = 64;
const HASH_LENGTH = 10;
const DEFAULT_NAMESPACE = "functions";

const textEncoder = new TextEncoder();

export interface CodexTool {
  readonly namespace: string;
  readonly name: string;
}

export function flatToolName(tool: CodexTool): string {
  return tool.namespace === "" ? tool.name : `${tool.namespace}__${tool.name}`;
}

export function normalizeNamespace(ns: string): string {
  return ns === DEFAULT_NAMESPACE ? "" : ns;
}

export class CodexShimNames {
  private readonly byShim: ReadonlyMap<string, CodexTool>;

  constructor(byShim: ReadonlyMap<string, CodexTool>) {
    this.byShim = byShim;
  }

  original(shim: string): CodexTool | undefined {
    return this.byShim.get(shim);
  }

  get size(): number {
    return this.byShim.size;
  }

  entries(): IterableIterator<[string, CodexTool]> {
    return this.byShim.entries();
  }

  quoted(): ReadonlyArray<string> {
    const out: Array<string> = [];
    for (const shim of this.byShim.keys()) {
      out.push(quote(shim));
    }
    return out;
  }
}

export interface CodexShimRequest {
  readonly body: string;
  readonly names: CodexShimNames | undefined;
  readonly dropped: ReadonlyArray<string>;
  readonly flattened: number;
  readonly shortened: number;
  readonly changed: boolean;
}

export class CodexShimUnsupportedError extends Schema.TaggedError<CodexShimUnsupportedError>()(
  "CodexShimUnsupportedError",
  {
    construct: Schema.String,
  },
) {
  override get message(): string {
    return `unsupported Codex tool shape for a routed model: ${this.construct}`;
  }
}

interface ParsedItem {
  readonly raw: string;
  readonly obj: ObjectEdit | undefined;
}

interface CallNames {
  readonly orig: string;
  readonly shim: string;
}

function itemType(it: ParsedItem): string {
  return it.obj?.str("type") ?? "";
}

function parseItems(top: ObjectEdit, key: string): ReadonlyArray<ParsedItem> | undefined {
  const raw = top.value(key);
  if (raw === undefined) {
    return undefined;
  }
  const spans = arrayElements(raw);
  if (!spans) {
    return undefined;
  }
  const items: Array<ParsedItem> = [];
  for (const span of spans) {
    const slice = raw.slice(span.start, span.end);
    items.push({ raw: slice, obj: newObjectEdit(slice) });
  }
  return items;
}

function isHostedSearch(typ: string): boolean {
  return typ.startsWith("web_search");
}

function isNamedTool(typ: string): boolean {
  return typ === "function" || typ === "custom";
}

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

// Cuts s to at most maxBytes UTF-8 bytes without splitting a multi-byte code point.
function truncateUtf8(s: string, maxBytes: number): string {
  if (utf8ByteLength(s) <= maxBytes) {
    return s;
  }
  let used = 0;
  let cutIndex = 0;
  for (const ch of s) {
    const chBytes = textEncoder.encode(ch).byteLength;
    if (used + chBytes > maxBytes) {
      break;
    }
    used += chBytes;
    cutIndex += ch.length;
  }
  return s.slice(0, cutIndex);
}

function toolKey(tool: CodexTool): string {
  return quote(tool.namespace) + ":" + quote(tool.name);
}

class NameAllocator {
  readonly taken = new Set<string>();
  private readonly byTool = new Map<string, string>();
  readonly names = new Map<string, CodexTool>();
  private readonly digest: Digest.Digest["Service"];

  constructor(digest: Digest.Digest["Service"]) {
    this.digest = digest;
  }

  private shortName(name: string, attempt: number): Effect.Effect<string> {
    const digest = this.digest;
    return Effect.gen(function* () {
      const key = attempt > 0 ? `${name}\0${attempt}` : name;
      const hex = yield* digest.digestHex(Digest.sha256, textEncoder.encode(key));
      const suffix = `_${hex.slice(0, HASH_LENGTH)}`;
      return truncateUtf8(name, MAX_NAME_LENGTH - suffix.length) + suffix;
    });
  }

  assign(tool: CodexTool): Effect.Effect<string> {
    const self = this;
    return Effect.gen(function* () {
      const key = toolKey(tool);
      const existing = self.byTool.get(key);
      if (existing !== undefined) {
        return existing;
      }
      const base = flatToolName(tool);
      if (tool.namespace === "" && utf8ByteLength(base) <= MAX_NAME_LENGTH) {
        self.taken.add(base);
        self.byTool.set(key, base);
        return base;
      }
      let name = base;
      if (utf8ByteLength(name) > MAX_NAME_LENGTH) {
        name = yield* self.shortName(base, 0);
      }
      let attempt = 1;
      while (self.taken.has(name)) {
        name = yield* self.shortName(base, attempt);
        attempt++;
      }
      self.taken.add(name);
      self.byTool.set(key, name);
      self.names.set(name, tool);
      return name;
    });
  }
}

function carryDescription(member: ObjectEdit, namespace: string, description: string): void {
  let text = `${namespace} tools: ${description}`;
  const own = member.str("description");
  if (own !== undefined) {
    if (own !== "") {
      text += `\n\n${own}`;
    }
    member.set("description", quote(text));
    return;
  }
  member.insert("name", "description", quote(text));
}

class Rewriter {
  readonly alloc: NameAllocator;
  readonly dropped: Array<string> = [];
  flattened = 0;
  shortened = 0;
  emptied = false;
  private readonly calls = new Map<string, CallNames>();

  constructor(digest: Digest.Digest["Service"]) {
    this.alloc = new NameAllocator(digest);
  }

  reserve(
    tools: ReadonlyArray<ParsedItem> | undefined,
    input: ReadonlyArray<ParsedItem> | undefined,
  ): void {
    const claim = (obj: ObjectEdit | undefined) => {
      if (!obj) {
        return;
      }
      const name = obj.str("name");
      if (name !== undefined && utf8ByteLength(name) <= MAX_NAME_LENGTH) {
        this.alloc.taken.add(name);
      }
    };

    for (const it of tools ?? []) {
      const typ = itemType(it);
      if (isNamedTool(typ)) {
        claim(it.obj);
      } else if (typ === "namespace" && it.obj) {
        if ((it.obj.str("name") ?? "") !== DEFAULT_NAMESPACE) {
          continue;
        }
        const membersRaw = it.obj.value("tools");
        if (membersRaw === undefined) {
          continue;
        }
        const spans = arrayElements(membersRaw);
        for (const span of spans ?? []) {
          claim(newObjectEdit(membersRaw.slice(span.start, span.end)));
        }
      }
    }

    for (const it of input ?? []) {
      const typ = itemType(it);
      if ((typ === "function_call" || typ === "custom_tool_call") && it.obj) {
        const ns = it.obj.str("namespace") ?? "";
        if (normalizeNamespace(ns) === "") {
          claim(it.obj);
        }
      }
    }
  }

  rewriteTools(
    tools: ReadonlyArray<ParsedItem>,
  ): Effect.Effect<string | undefined, CodexShimUnsupportedError> {
    const self = this;
    return Effect.gen(function* () {
      const out: Array<string> = [];
      let changed = false;
      for (const it of tools) {
        const typ = itemType(it);
        if (typ === "namespace" && it.obj) {
          const members = yield* self.flattenNamespace(it.obj);
          out.push(...members);
          changed = true;
        } else if (isHostedSearch(typ)) {
          self.dropped.push(typ);
          changed = true;
        } else if (isNamedTool(typ) && it.obj) {
          const name = it.obj.str("name") ?? "";
          if (utf8ByteLength(name) <= MAX_NAME_LENGTH) {
            out.push(it.raw);
            continue;
          }
          const shim = yield* self.alloc.assign({ namespace: "", name });
          it.obj.set("name", quote(shim));
          self.shortened++;
          out.push(it.obj.render());
          changed = true;
        } else {
          out.push(it.raw);
        }
      }
      if (!changed) {
        return undefined;
      }
      self.emptied = out.length === 0;
      return joinArray(out);
    });
  }

  private flattenNamespace(
    ns: ObjectEdit,
  ): Effect.Effect<ReadonlyArray<string>, CodexShimUnsupportedError> {
    const self = this;
    return Effect.gen(function* () {
      const name = ns.str("name") ?? "";
      if (name === "") {
        return yield* new CodexShimUnsupportedError({
          construct: "a namespace tool without a name",
        });
      }
      const rawTools = ns.value("tools");
      const spans = rawTools !== undefined ? arrayElements(rawTools) : undefined;
      if (!spans || rawTools === undefined) {
        return yield* new CodexShimUnsupportedError({
          construct: `namespace ${quote(name)} whose tools are not a list`,
        });
      }
      let description = (ns.str("description") ?? "").trim();
      if (description === `Tools in the ${name} namespace.`) {
        description = "";
      }
      const out: Array<string> = [];
      for (let i = 0; i < spans.length; i++) {
        const span = spans[i];
        if (!span) {
          continue;
        }
        const member = newObjectEdit(rawTools.slice(span.start, span.end));
        if (!member) {
          return yield* new CodexShimUnsupportedError({
            construct: `namespace ${quote(name)} with a member that is not an object`,
          });
        }
        const typ = member.str("type") ?? "";
        if (!isNamedTool(typ)) {
          return yield* new CodexShimUnsupportedError({
            construct: `namespace ${quote(name)} member of type ${quote(typ)}`,
          });
        }
        const memberName = member.str("name") ?? "";
        if (memberName === "") {
          return yield* new CodexShimUnsupportedError({
            construct: `namespace ${quote(name)} member without a name`,
          });
        }
        const tool: CodexTool = { namespace: normalizeNamespace(name), name: memberName };
        const shim = yield* self.alloc.assign(tool);
        if (shim !== memberName) {
          member.set("name", quote(shim));
        }
        if (utf8ByteLength(flatToolName(tool)) > MAX_NAME_LENGTH) {
          self.shortened++;
        }
        if (i === 0 && description !== "") {
          carryDescription(member, name, description);
        }
        self.flattened++;
        out.push(member.render());
      }
      return out;
    });
  }

  rewriteInput(input: ReadonlyArray<ParsedItem>): Effect.Effect<string | undefined> {
    const self = this;
    return Effect.gen(function* () {
      const out: Array<string> = [];
      let changed = false;
      for (const it of input) {
        const typ = itemType(it);
        if ((typ === "function_call" || typ === "custom_tool_call") && it.obj) {
          yield* self.rewriteCall(it.obj);
        } else if (
          (typ === "function_call_output" || typ === "custom_tool_call_output") &&
          it.obj
        ) {
          yield* self.rewriteOutput(it.obj);
        }
        if (it.obj?.changed()) {
          out.push(it.obj.render());
          changed = true;
          continue;
        }
        out.push(it.raw);
      }
      if (!changed) {
        return undefined;
      }
      return joinArray(out);
    });
  }

  private rewriteCall(call: ObjectEdit): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      const name = call.str("name");
      if (name === undefined) {
        return;
      }
      const ns = call.str("namespace") ?? "";
      const shim = yield* self.alloc.assign({ namespace: normalizeNamespace(ns), name });
      if (shim !== name) {
        call.set("name", quote(shim));
      }
      call.drop("namespace");
      const id = call.str("call_id");
      if (id !== undefined) {
        self.calls.set(id, { orig: name, shim });
      }
    });
  }

  private rewriteOutput(output: ObjectEdit): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      const name = output.str("name");
      const ns = output.str("namespace");
      output.drop("namespace");
      if (name === undefined) {
        return;
      }
      const id = output.str("call_id") ?? "";
      const call = self.calls.get(id);
      let shim: string;
      if (ns !== undefined) {
        shim = yield* self.alloc.assign({ namespace: normalizeNamespace(ns), name });
      } else if (call !== undefined && call.orig === name) {
        shim = call.shim;
      } else {
        shim = yield* self.alloc.assign({ namespace: "", name });
      }
      if (shim !== name) {
        output.set("name", quote(shim));
      }
    });
  }

  rewriteToolChoice(raw: string): Effect.Effect<string | undefined> {
    const self = this;
    return Effect.gen(function* () {
      const mode = decodeJsonString(raw);
      if (mode !== undefined) {
        if (mode === "required" && self.emptied) {
          return '"auto"';
        }
        return undefined;
      }
      const choice = newObjectEdit(raw);
      if (!choice) {
        return undefined;
      }
      const typ = choice.str("type") ?? "";
      if (isHostedSearch(typ)) {
        return '"auto"';
      }
      if (!isNamedTool(typ)) {
        return undefined;
      }
      yield* self.rewriteCall(choice);
      if (!choice.changed()) {
        return undefined;
      }
      return choice.render();
    });
  }
}

export const rewriteRequest = Effect.fn("iris.codexshim.rewriteRequest")(function* (body: string) {
  const unchanged: CodexShimRequest = {
    body,
    names: undefined,
    dropped: [],
    flattened: 0,
    shortened: 0,
    changed: false,
  };
  const top = newObjectEdit(body);
  if (!top) {
    return unchanged;
  }
  const digest = yield* Digest.Digest;
  const rw = new Rewriter(digest);
  const tools = parseItems(top, "tools");
  const input = parseItems(top, "input");
  rw.reserve(tools, input);

  if (tools !== undefined) {
    const out = yield* rw.rewriteTools(tools);
    if (out !== undefined) {
      top.set("tools", out);
    }
  }
  if (input !== undefined) {
    const out = yield* rw.rewriteInput(input);
    if (out !== undefined) {
      top.set("input", out);
    }
  }
  const choice = top.value("tool_choice");
  if (choice !== undefined) {
    const out = yield* rw.rewriteToolChoice(choice);
    if (out !== undefined) {
      top.set("tool_choice", out);
    }
  }
  if (!top.changed()) {
    return unchanged;
  }
  return {
    body: top.render(),
    names: rw.alloc.names.size > 0 ? new CodexShimNames(rw.alloc.names) : undefined,
    dropped: rw.dropped,
    flattened: rw.flattened,
    shortened: rw.shortened,
    changed: true,
  } satisfies CodexShimRequest;
});
