import type { ScopedThreadRef } from "@lathe/contracts";
import {
  classifyOptionPreview,
  type OptionPreviewTreeNode,
} from "@lathe/client-runtime/state/option-preview";
import { useTheme } from "~/hooks/useTheme";
import ChatMarkdown from "../ChatMarkdown";
import { PierreEntryIcon } from "./PierreEntryIcon";

const INDENT_PX = 18;
const RAIL_OFFSET_PX = 7;

export function OptionPreview(props: {
  preview: string;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
}) {
  const view = classifyOptionPreview(props.preview);
  if (view.kind === "tree") return <OptionPreviewTree nodes={view.nodes} />;
  if (view.kind === "text") {
    return (
      <pre
        dir="ltr"
        className="ps-9 pe-2 pb-1.5 font-mono text-xs leading-snug whitespace-pre-wrap text-foreground/70 sm:ps-8"
      >
        {view.text}
      </pre>
    );
  }
  return (
    <ChatMarkdown
      text={view.text}
      cwd={props.cwd}
      threadRef={props.threadRef}
      lineBreaks
      className="ps-9 pe-2 pb-1.5 text-xs text-foreground/70 sm:ps-8"
    />
  );
}

function OptionPreviewTree({ nodes }: { nodes: ReadonlyArray<OptionPreviewTreeNode> }) {
  const { resolvedTheme } = useTheme();
  return (
    <div className="ps-9 pe-2 pb-2 sm:ps-8">
      <div
        dir="ltr"
        data-option-preview-tree
        className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-7 rounded-lg bg-foreground/4 px-3.5 py-2 text-xs"
      >
        {nodes.map((node, index) => (
          <OptionPreviewTreeRow
            // oxlint-disable-next-line react/no-array-index-key -- rows are a static parse of one string
            key={index}
            node={node}
            theme={resolvedTheme}
          />
        ))}
      </div>
    </div>
  );
}

function OptionPreviewTreeRow({
  node,
  theme,
}: {
  node: OptionPreviewTreeNode;
  theme: "light" | "dark";
}) {
  const railLeft = (level: number) => (level - 1) * INDENT_PX + RAIL_OFFSET_PX;
  return (
    <>
      <div
        className="relative flex h-6.5 items-center gap-1.5 text-foreground"
        style={{ paddingInlineStart: node.depth * INDENT_PX }}
      >
        {node.rails.map((continues, level) =>
          continues ? (
            <span
              // oxlint-disable-next-line react/no-array-index-key -- one rail per depth level
              key={level}
              aria-hidden
              className="absolute inset-y-0 w-px bg-foreground/16"
              style={{ left: railLeft(level + 1) }}
            />
          ) : null,
        )}
        {node.depth > 0 ? (
          <span
            aria-hidden
            className="absolute -top-1 h-4.25 w-2.75 rounded-bl-md border-b border-l border-foreground/16"
            style={{ left: railLeft(node.depth) }}
          />
        ) : null}
        <PierreEntryIcon
          pathValue={node.name}
          kind={node.directory ? "directory" : "file"}
          theme={theme}
          className="size-3.75"
        />
        <span className={node.directory ? "font-medium" : undefined}>{node.name}</span>
        {node.directory && node.depth > 0 && node.childCount > 0 && !node.note ? (
          <span className="rounded-full bg-foreground/7 px-1.5 text-3xs leading-4 text-muted-foreground tabular-nums">
            {node.childCount}
          </span>
        ) : null}
      </div>
      <div className="flex h-6.5 min-w-0 items-center text-2xs text-muted-foreground">
        <span className="truncate">{node.note}</span>
      </div>
    </>
  );
}
