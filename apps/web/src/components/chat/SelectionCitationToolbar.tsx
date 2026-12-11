import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type Citation,
  type MessageId,
} from "@lathe/contracts";
import { isDocumentCitation } from "@lathe/shared/assistantCitations";
import { useGT } from "gt-react";
import { MessageSquarePlusIcon, MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import { use, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
  type AssistantTextSelector,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { readLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { BackgroundThreadContext } from "./backgroundThread";

export type CapturedSelection = {
  source: HTMLElement;
  selector: AssistantTextSelector;
  range: Range;
};

/**
 * Floating actions for text selected inside `viewport`: Cite, Comment when
 * the surface takes comments, Ask in side chat and Read from here. Each surface
 * says which elements it quotes (`sourceSelector`) and how a selection becomes
 * a citation (`toCitation`, which must be stable across renders).
 */
export function SelectionCitationToolbar({
  viewport,
  sourceSelector,
  toCitation,
  onCite,
  onComment,
  onAskInSideChat,
  readFromHere,
  contextMenu = false,
}: {
  viewport: HTMLElement | null;
  sourceSelector?: string;
  toCitation: (captured: CapturedSelection) => Citation | null;
  onCite?:
    | ((citation: Citation, sourceAnchor: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  onComment?:
    | ((citation: Citation, sourceAnchor: AssistantCitationSourceAnchor) => void)
    | undefined;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: ((citation: Citation) => boolean) | undefined;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?:
    | {
        readonly canRead: (messageId: MessageId) => boolean;
        readonly read: (messageId: MessageId, node: Node, offset: number) => void;
      }
    | undefined;
  /** Offer the same actions, plus Copy, when the selection is right-clicked. */
  contextMenu?: boolean;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  // The menu reads the latest callbacks without re-subscribing on each render.
  const hasCiteAction = useEffectEvent(() => onCite !== undefined);
  const hasCommentAction = useEffectEvent(() => onComment !== undefined);
  const runMenuChoice = useEffectEvent(
    (
      choice: "cite" | "comment" | "copy" | null,
      citation: Citation,
      sourceAnchor: AssistantCitationSourceAnchor,
    ) => {
      if (choice === "cite") onCite?.(citation, sourceAnchor);
      else if (choice === "comment") onComment?.(citation, sourceAnchor);
      // Copying through the document keeps the surface's markdown-aware copy handler.
      else if (choice === "copy") view.document.execCommand("copy");
    },
  );

  // oxlint-disable-next-line lathe/no-unreasoned-state-sync -- listens for contextmenu on the viewport to offer the selection actions in the native menu
  useEffect(() => {
    if (!viewport || !contextMenu) return;
    const onContextMenu = (event: MouseEvent) => {
      const captured = captureAssistantTextSelection(viewport, view.getSelection(), sourceSelector);
      const citation = captured ? toCitation(captured) : null;
      if (!captured || !citation || !captured.range.intersectsNode(event.target as Node)) return;
      event.preventDefault();
      const sourceAnchor = { source: captured.source, range: captured.range, viewport };
      const tooLong = citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
      void readLocalApi()
        ?.contextMenu.show(
          [
            ...(hasCiteAction()
              ? [{ id: "cite" as const, label: "Cite in chat", disabled: tooLong }]
              : []),
            ...(hasCommentAction()
              ? [{ id: "comment" as const, label: "Add comment", disabled: tooLong }]
              : []),
            { id: "copy" as const, label: "Copy" },
          ],
          { x: event.clientX, y: event.clientY },
        )
        .then((choice) => runMenuChoice(choice, citation, sourceAnchor));
    };
    viewport.addEventListener("contextmenu", onContextMenu);
    return () => viewport.removeEventListener("contextmenu", onContextMenu);
  }, [contextMenu, sourceSelector, toCitation, view, viewport]);
  const [selection, setSelection] = useState<{
    citation: Citation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);

  // oxlint-disable-next-line lathe/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint; its size follows the actions shown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line lathe/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = () => {
      const captured = captureAssistantTextSelection(viewport, view.getSelection(), sourceSelector);
      const citation = captured ? toCitation(captured) : null;
      if (!captured || !citation) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = captured.range.commonAncestorContainer;
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
        for (
          let element = node.parentElement;
          element && element !== viewport;
          element = element.parentElement
        ) {
          const style = getComputedStyle(element);
          const clipX = style.overflowX !== "visible";
          const clipY = style.overflowY !== "visible";
          if (!clipX && !clipY) continue;
          const bounds = element.getBoundingClientRect();
          const left = bounds.left + element.clientLeft;
          const top = bounds.top + element.clientTop;
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      setSelection({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation,
        placement: {
          bounds: viewportRect,
          selection: rect,
          // The source's own edge, so every selection in it shows the actions in one column.
          anchorLeft: captured.source.getBoundingClientRect().left,
        },
      });
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action.focus({ preventScroll: true });
    };
    // Tab belongs to the foreground chat; a background timeline only follows its selection.
    if (!backgroundThread) view.document.addEventListener("keydown", focusActions, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", focusActions, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, sourceSelector, toCitation, view, viewport]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = () => {
    if (tooLong || !onCite?.(selection.citation, selection.sourceAnchor)) return false;
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const comment = () => {
    if (tooLong || !onComment) return;
    onComment(selection.citation, selection.sourceAnchor);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const askInSideChat = () => {
    if (tooLong || !onAskInSideChat?.(selection.citation)) return;
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const messageId = isDocumentCitation(selection.citation) ? null : selection.citation.messageId;
  const readable = messageId !== null && readFromHere?.canRead(messageId) === true;
  const read = () => {
    if (messageId === null) return;
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  if (!onCite && !onComment && !onAskInSideChat && !readable) return null;
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {onCite ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
          onClick={cite}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong
            ? gt`Shorten selection`
            : gt({ context: "verb, button that quotes the selected text" })`Cite`}
        </Button>
      ) : null}
      {onComment && !tooLong ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label="Comment on selection"
          onClick={comment}
        >
          <MessageSquarePlusIcon aria-hidden="true" />
          Comment
        </Button>
      ) : null}
      {onAskInSideChat ? (
        <Button type="button" size="sm" variant="ghost" disabled={tooLong} onClick={askInSideChat}>
          <MessagesSquareIcon aria-hidden="true" />
          {gt`Ask in side chat`}
        </Button>
      ) : null}
      {readable ? (
        <Button type="button" size="sm" variant="ghost" onClick={read}>
          <Volume2Icon aria-hidden="true" />
          {gt`Read from here`}
        </Button>
      ) : null}
    </div>,
    portalContainer ?? document.body,
  );
}
