export interface OptionPreviewTreeNode {
  readonly name: string;
  readonly note: string | null;
  readonly directory: boolean;
  readonly depth: number;
  readonly childCount: number;
  /** One entry per level from 1 to depth: whether that level's connector continues below this row. */
  readonly rails: ReadonlyArray<boolean>;
}

export type OptionPreview =
  | { readonly kind: "tree"; readonly nodes: ReadonlyArray<OptionPreviewTreeNode> }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "markdown"; readonly text: string };

const MARKDOWN_FENCE = /^ {0,3}(?:`{3,}|~{3,})/mu;
const BRANCH = /^([ │|]*?)(?:[├└]─{1,3}|[|`+\\]-{2,3})(?: (.*))?$/u;
const RAIL_ONLY = /^[ │|]*$/u;
const NOTE_SEPARATOR = /^(.+?)(?: {2,}|\t+| +(?:#|\/\/|←|<-) +)(.+)$/u;
const DIRECTORY_THEN_NOTE = /^(\S+\/) +(.+)$/u;
const NOTE_MARKER = /^(?:#|\/\/|←|<-) */u;

// Providers draw previews as monospace text. A drawn directory tree becomes structured nodes so
// clients can render a real tree; other unfenced text keeps its spacing.
export function classifyOptionPreview(preview: string): OptionPreview {
  if (MARKDOWN_FENCE.test(preview)) return { kind: "markdown", text: preview };
  const text = preview.replace(/\s+$/u, "");
  const nodes = parseTree(text);
  return nodes ? { kind: "tree", nodes } : { kind: "text", text };
}

function parseTree(text: string): OptionPreviewTreeNode[] | null {
  const lines: { column: number | null; content: string }[] = [];
  for (const line of text.split("\n")) {
    if (RAIL_ONLY.test(line)) continue;
    const branch = BRANCH.exec(line);
    if (branch) lines.push({ column: branch[1]!.length, content: branch[2] ?? "" });
    else if (/^\S/u.test(line)) lines.push({ column: null, content: line });
    else return null;
  }

  const columns = [...new Set(lines.flatMap((line) => line.column ?? []))].sort((a, b) => a - b);
  if (lines.filter((line) => line.column !== null).length < 2) return null;
  const hasRoots = lines.some((line) => line.column === null);
  const depths = lines.map((line) =>
    line.column === null ? 0 : columns.indexOf(line.column) + (hasRoots ? 1 : 0),
  );
  if (depths.some((depth, index) => depth > (index === 0 ? 0 : depths[index - 1]! + 1))) {
    return null;
  }

  const continues = depths.map((depth, index) => {
    for (const later of depths.slice(index + 1)) {
      if (later < depth) return false;
      if (later === depth) return true;
    }
    return false;
  });
  const ancestors: number[] = [];
  return lines.map((line, index) => {
    const depth = depths[index]!;
    ancestors.length = depth;
    ancestors.push(index);
    const childCount = depths
      .slice(index + 1, nextAtOrAbove(depths, index))
      .filter((later) => later === depth + 1).length;
    const { name, note } = splitNote(line.content.trim());
    return {
      name: name.replace(/\/$/u, ""),
      note,
      directory: name.endsWith("/") || childCount > 0,
      depth,
      childCount,
      rails: ancestors.slice(1).map((ancestor) => continues[ancestor]!),
    };
  });
}

function nextAtOrAbove(depths: ReadonlyArray<number>, index: number): number {
  const next = depths.findIndex((depth, later) => later > index && depth <= depths[index]!);
  return next === -1 ? depths.length : next;
}

function splitNote(content: string): { name: string; note: string | null } {
  const match = NOTE_SEPARATOR.exec(content) ?? DIRECTORY_THEN_NOTE.exec(content);
  if (!match) return { name: content, note: null };
  const note = match[2]!.replace(NOTE_MARKER, "").trim();
  return { name: match[1]!.trim(), note: note.length > 0 ? note : null };
}
