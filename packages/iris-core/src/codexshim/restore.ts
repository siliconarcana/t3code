import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { arrayElements, joinArray, newObjectEdit, type ObjectEdit, quote } from "./json.ts";
import { type CodexShimNames, type CodexTool, normalizeNamespace } from "./request.ts";

export const TERMINAL_ERROR_CODE = "invalid_prompt";

export class CodexShimUnrestorableError extends Schema.TaggedError<CodexShimUnrestorableError>()(
  "CodexShimUnrestorableError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `tool call cannot be restored to the tool Codex registered: ${this.detail}`;
  }
}

const ARGUMENT_EVENTS: ReadonlySet<string> = new Set([
  "response.function_call_arguments.delta",
  "response.function_call_arguments.done",
  "response.custom_tool_call_input.delta",
  "response.custom_tool_call_input.done",
]);

export function mentionsRenamedTool(body: string, quotedNames: ReadonlyArray<string>): boolean {
  if (!body.includes("function_call") && !body.includes("custom_tool_call")) {
    return false;
  }
  for (const quoted of quotedNames) {
    if (body.includes(quoted)) {
      return true;
    }
  }
  return false;
}

function describeTool(tool: CodexTool): string {
  if (tool.namespace === "") {
    return `the top-level tool ${quote(tool.name)}, which has no namespace`;
  }
  return `${quote(tool.name)} in namespace ${quote(tool.namespace)}`;
}

function restoreCall(
  call: ObjectEdit,
  names: CodexShimNames,
): CodexShimUnrestorableError | undefined {
  const shim = call.str("name");
  if (shim === undefined) {
    return undefined;
  }
  const tool = names.original(shim);
  if (!tool) {
    return undefined;
  }
  const claimed = normalizeNamespace(call.str("namespace") ?? "");
  if (claimed !== "" && claimed !== tool.namespace) {
    return new CodexShimUnrestorableError({
      detail: `the call to ${quote(shim)} carries namespace ${quote(claimed)}, but the proxy renamed ${describeTool(tool)}`,
    });
  }
  call.set("name", quote(tool.name));
  if (tool.namespace === "" || claimed === tool.namespace) {
    return undefined;
  }
  if (!call.set("namespace", quote(tool.namespace))) {
    call.insert("name", "namespace", quote(tool.namespace));
  }
  return undefined;
}

function restoreItem(
  raw: string,
  names: CodexShimNames,
): { readonly output: string | undefined; readonly error?: CodexShimUnrestorableError } {
  const item = newObjectEdit(raw);
  if (!item) {
    return { output: undefined };
  }
  const typ = item.str("type") ?? "";
  if (typ !== "function_call" && typ !== "custom_tool_call") {
    return { output: undefined };
  }
  const err = restoreCall(item, names);
  if (err) {
    return { output: undefined, error: err };
  }
  if (!item.changed()) {
    return { output: undefined };
  }
  return { output: item.render() };
}

function restoreOutput(
  obj: ObjectEdit,
  names: CodexShimNames,
): CodexShimUnrestorableError | undefined {
  const raw = obj.value("output");
  if (raw === undefined) {
    return undefined;
  }
  const spans = arrayElements(raw);
  if (!spans) {
    return undefined;
  }
  const items: Array<string> = [];
  let changed = false;
  for (const span of spans) {
    const slice = raw.slice(span.start, span.end);
    const res = restoreItem(slice, names);
    if (res.error) {
      return res.error;
    }
    if (res.output !== undefined) {
      items.push(res.output);
      changed = true;
    } else {
      items.push(slice);
    }
  }
  if (changed) {
    obj.set("output", joinArray(items));
  }
  return undefined;
}

export type RestoreDocumentOutcome =
  | { readonly ok: true; readonly output: string; readonly changed: boolean }
  | { readonly ok: false; readonly error: CodexShimUnrestorableError };

export function restoreDocument(raw: string, names: CodexShimNames): RestoreDocumentOutcome {
  const doc = newObjectEdit(raw);
  if (!doc) {
    return { ok: true, output: raw, changed: false };
  }
  const item = doc.value("item");
  if (item !== undefined) {
    const res = restoreItem(item, names);
    if (res.error) {
      return { ok: false, error: res.error };
    }
    if (res.output !== undefined) {
      doc.set("item", res.output);
    }
  }
  const resp = doc.value("response");
  if (resp !== undefined) {
    const respObj = newObjectEdit(resp);
    if (respObj) {
      const err = restoreOutput(respObj, names);
      if (err) {
        return { ok: false, error: err };
      }
      if (respObj.changed()) {
        doc.set("response", respObj.render());
      }
    }
  }
  const outErr = restoreOutput(doc, names);
  if (outErr) {
    return { ok: false, error: outErr };
  }
  const typ = doc.str("type") ?? "";
  if (ARGUMENT_EVENTS.has(typ)) {
    const callErr = restoreCall(doc, names);
    if (callErr) {
      return { ok: false, error: callErr };
    }
  }
  return { ok: true, output: doc.render(), changed: doc.changed() };
}

export const restoreJson = Effect.fn("iris.codexshim.restoreJson")(function* (
  body: string,
  names: CodexShimNames | undefined,
) {
  if (!names || names.size === 0 || !mentionsRenamedTool(body, names.quoted())) {
    return body;
  }
  const result = restoreDocument(body, names);
  if (!result.ok) {
    return yield* result.error;
  }
  return result.changed ? result.output : body;
});
