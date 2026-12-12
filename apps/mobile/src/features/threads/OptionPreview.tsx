import {
  classifyOptionPreview,
  type OptionPreviewTreeNode,
} from "@lathe/client-runtime/state/option-preview";
import type { ReactNode } from "react";
import { View } from "react-native";

import { PierreEntryIcon } from "../../components/PierreEntryIcon";
import { AppText as Text } from "../../components/ui/AppText";

const INDENT = 18;
const RAIL_OFFSET = 7;
const ROW_HEIGHT = 26;

const railLeft = (level: number) => (level - 1) * INDENT + RAIL_OFFSET;

export function OptionPreview(props: {
  readonly preview: string;
  readonly renderMarkdown: (markdown: string) => ReactNode;
}) {
  const view = classifyOptionPreview(props.preview);
  if (view.kind === "tree") return <OptionPreviewTree nodes={view.nodes} />;
  if (view.kind === "markdown") return props.renderMarkdown(view.text);
  return (
    <Text
      className="font-mono text-xs leading-snug text-foreground-muted"
      style={{ direction: "ltr" }}
    >
      {view.text}
    </Text>
  );
}

function OptionPreviewTree(props: { readonly nodes: ReadonlyArray<OptionPreviewTreeNode> }) {
  return (
    <View
      className="flex-row gap-5 rounded-xl bg-foreground/5 px-3.5 py-2"
      style={{ direction: "ltr" }}
    >
      <View style={{ maxWidth: "70%" }}>
        {props.nodes.map((node, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- rows are a static parse of one string
          <OptionPreviewTreeName key={index} node={node} />
        ))}
      </View>
      <View className="min-w-0 flex-1">
        {props.nodes.map((node, index) => (
          <View
            // oxlint-disable-next-line react/no-array-index-key -- rows are a static parse of one string
            key={index}
            className="justify-center"
            style={{ height: ROW_HEIGHT }}
          >
            <Text numberOfLines={1} className="font-sans text-xs text-foreground-muted">
              {node.note ?? ""}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function OptionPreviewTreeName(props: { readonly node: OptionPreviewTreeNode }) {
  const { node } = props;
  return (
    <View
      className="flex-row items-center gap-1.5"
      style={{ height: ROW_HEIGHT, paddingLeft: node.depth * INDENT }}
    >
      {node.rails.map((continues, level) =>
        continues ? (
          <View
            // oxlint-disable-next-line react/no-array-index-key -- one rail per depth level
            key={level}
            className="absolute bg-foreground/15"
            style={{ top: 0, bottom: 0, width: 1, left: railLeft(level + 1) }}
          />
        ) : null,
      )}
      {node.depth > 0 ? (
        <View
          className="absolute border-foreground/15"
          style={{
            top: -4,
            height: ROW_HEIGHT / 2 + 4,
            width: 11,
            left: railLeft(node.depth),
            borderLeftWidth: 1,
            borderBottomWidth: 1,
            borderBottomLeftRadius: 6,
          }}
        />
      ) : null}
      <PierreEntryIcon path={node.name} kind={node.directory ? "directory" : "file"} size={15} />
      <Text
        numberOfLines={1}
        className={
          node.directory
            ? "font-lathe-medium text-sm text-foreground"
            : "font-sans text-sm text-foreground"
        }
      >
        {node.name}
      </Text>
      {node.directory && node.depth > 0 && node.childCount > 0 && !node.note ? (
        <View className="rounded-full bg-foreground/10 px-1.5">
          <Text className="font-sans text-[10px] leading-4 text-foreground-muted">
            {node.childCount}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
