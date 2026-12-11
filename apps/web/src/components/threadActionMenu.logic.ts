import type {
  ContextMenuItem,
  RoadmapItemType,
  ThreadGroup,
  ThreadHighlightPalette,
} from "@lathe/contracts";
import type { SnoozePreset } from "@lathe/client-runtime/state/thread-settled";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
// Fork: roadmap.
import { ROADMAP_TYPE_LABELS, ROADMAP_TYPES } from "./roadmap/roadmap.logic";
// Fork: done-highlight mute.
import { doneHighlightMuteMenuItems } from "./forkDoneHighlightMute";

/**
 * Ids for the per-thread action menu. Snooze presets are dispatched as
 * `snooze:<presetId>` so the union stays closed while the preset list
 * remains data-driven. `snooze:custom` and `snooze:reminder` both open the
 * custom snooze dialog, the latter with its reminder field focused.
 */
export type ThreadActionMenuId =
  | "find"
  | "popout"
  | "new-thread-on-branch"
  | "continue-in-new-thread"
  | "turn-into-project"
  | "project-settings"
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | "highlight"
  | "highlight:default"
  | `highlight:${number}`
  | "depends-on"
  | "new-thread-to-unblock"
  | "release"
  | GroupMenuId
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "organize"
  | "hand-off"
  | "share-guest"
  | "move-workspace"
  | "continue-elsewhere"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "copy-thread-chip"
  | "archive"
  | "delete"
  // Fork: roadmap. `roadmap-create:<type>` creates that type; `:new-thread` flips the toggle.
  | "roadmap-create"
  | `roadmap-create:${RoadmapItemType | "new-thread"}`
  | "roadmap-attach"
  | "roadmap-detach"
  // Fork: done-highlight mute.
  | "done-highlight-mute"
  | "done-highlight-unmute";

/** `group` opens the dialog. `group:<id>` joins that group. `groups` is the submenu itself. */
export type GroupMenuId = "groups" | "group" | `group:${string}` | "ungroup";

export type DraftActionMenuId =
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(
  options: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      children: [
        ...(options.hasPath
          ? [
              {
                id: "copy-path" as const,
                label: resolve(msg({ context: "copy the file path" })`Path`),
                icon: "folder",
              },
            ]
          : []),
        ...(options.hasBranch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "git-branch",
              },
            ]
          : []),
      ],
    },
    ...(options.hasProject
      ? [
          {
            id: "project-settings" as const,
            label: resolve(msg("Project settings")),
            icon: "settings",
          },
        ]
      : []),
    {
      id: "discard",
      label: resolve(msg("Discard draft")),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export interface ThreadActionMenuState {
  readonly canOperate: boolean;
  /** Settle, snooze and their undo stay available until the host denies the operate scope. */
  readonly canTriage?: boolean;
  readonly canFind?: boolean;
  /** Labs pop-out windows are on and this surface can open one. */
  readonly canPopout?: boolean;
  readonly isPoppedOut?: boolean;
  /** False where no inline title editor is rendered, such as sidebar search results. */
  readonly canRename?: boolean;
  readonly grouped?: boolean;
  /** The groups this thread can join. */
  readonly groups?: ReadonlyArray<ThreadGroup>;
  readonly branch: string | null;
  /**
   * The project lets agents read thread history, so a new thread can pick up
   * this one by reference. False for unsent drafts, which have nothing to read.
   */
  readonly canContinueInNewThread: boolean;
  readonly isPinned: boolean;
  /** Current highlight color, or null for the plain card. */
  readonly highlightColor: string | null;
  /** Palette offered under Highlight; each index dispatches as `highlight:<index>`. */
  readonly highlightPalette: ThreadHighlightPalette;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  /** Pending snooze reminder; labels the reminder entry on a snoozed thread. */
  readonly snoozeReminder: string | null;
  readonly canSnoozeNow: boolean;
  /** Waiting on another thread, so the only parking action left is the way out. */
  readonly isBlocked: boolean;
  readonly canAddDependencyNow: boolean;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  /** The server marks unread against the latest run's completion, so in-flight runs cannot be. */
  readonly hasCompletedRun: boolean;
  /** Fork: done-highlight mute. Finished runs leave no Done highlight. */
  readonly doneHighlightMuted?: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    /** Server accepts a reminder on thread.snooze. */
    readonly snoozeReminder: boolean;
    readonly pinning: boolean;
    readonly highlight: boolean;
    readonly titleRegeneration: boolean;
    readonly dependencies: boolean;
    /** Fork: roadmap. The roadmap home serves a roadmap. */
    readonly roadmap?: boolean;
    /** Fork: done-highlight mute. */
    readonly doneHighlightMute?: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** Fork: roadmap. The thread's place on the roadmap, read from the roadmap home. */
  readonly roadmap?: ThreadActionMenuRoadmapState;
  /** Guest links need their own grant, so the caller checks it instead of `canOperate`. */
  readonly canShareWithGuest?: boolean;
  /** The thread's machine offers links, this client may move threads, and no move is under way. */
  readonly canContinueElsewhere?: boolean;
  readonly canMoveWorkspace?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
}

// Fork: roadmap.
export interface ThreadActionMenuRoadmapState {
  /** The work item the thread is attached to, or null when it is on none. */
  readonly attachedTitle: string | null;
  /** The create submenu's "Start a new thread for it" toggle. */
  readonly createInNewThread: boolean;
  /**
   * The roadmap lives on the home, so its permission decides these entries,
   * not the thread environment's operate scope.
   */
  readonly canChange: boolean;
}

const ROADMAP_MENU_TITLE_MAX = 40;

function shortRoadmapTitle(title: string): string {
  return title.length > ROADMAP_MENU_TITLE_MAX
    ? `${title.slice(0, ROADMAP_MENU_TITLE_MAX - 1)}…`
    : title;
}

// Fork: roadmap.
function roadmapMenuItems(
  state: {
    readonly roadmap?: ThreadActionMenuRoadmapState | undefined;
    readonly supports: { readonly roadmap?: boolean | undefined };
  },
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const roadmap = state.roadmap;
  if (state.supports.roadmap !== true || roadmap === undefined) return [];
  const disabled = !roadmap.canChange;
  const title = roadmap.attachedTitle;
  return [
    {
      id: "roadmap-create",
      label: resolve(msg("Create work item from thread")),
      icon: "plus",
      separatorBefore: true,
      disabled,
      children: [
        ...ROADMAP_TYPES.map((type) => ({
          id: `roadmap-create:${type}` as const,
          label: ROADMAP_TYPE_LABELS[type],
          disabled,
        })),
        {
          id: "roadmap-create:new-thread" as const,
          label: resolve(msg("Start a new thread for it")),
          checked: roadmap.createInNewThread,
          separatorBefore: true,
          disabled,
        },
      ],
    },
    title === null
      ? {
          id: "roadmap-attach",
          label: resolve(msg("Attach to work item…")),
          icon: "link",
          disabled,
        }
      : {
          id: "roadmap-detach",
          label: resolve(msg`Detach from ${{ title: shortRoadmapTitle(title) }}`),
          icon: "unlink",
          disabled,
        },
  ];
}

/**
 * The sidebar row menu leaves out header-only actions such as Find and Auto-settle. Group choices
 * open the group dialog, which lists the groups itself.
 */
export type SidebarThreadMenuState = Omit<
  ThreadActionMenuState,
  "canFind" | "autoSettleEnabled" | "groups" | "supports"
> & {
  readonly supports: Omit<ThreadActionMenuState["supports"], "autoSettleOptOut">;
  /** Delete asks first only while the confirm setting is on, so only then does it read Delete…. */
  readonly confirmsDelete: boolean;
};

/**
 * Local navigation, read markers, and copying remain available to read-only clients. Organize and
 * Hand off are only submenus; their children decide.
 */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  // Fork: roadmap. Roadmap entries carry the home's permission instead.
  if (action.startsWith("roadmap-")) return false;
  return ![
    "find",
    "organize",
    "hand-off",
    "popout",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
    "copy-thread-chip",
  ].includes(action);
}

/**
 * The server marks unread against the latest run's completion, and a stopped run never reads as
 * unread, so only a run that finished on its own can be marked unread.
 */
export function canMarkLatestRunUnread(
  run: { readonly status: string; readonly completedAt?: string | null } | null | undefined,
): boolean {
  return run?.completedAt != null && run.status !== "interrupted" && run.status !== "cancelled";
}

export function isThreadTriageAction(action: string): boolean {
  return (
    action === "settle" ||
    action === "unsettle" ||
    action === "snooze" ||
    action === "unsnooze" ||
    action.startsWith("snooze:")
  );
}

/** Lists the groups to join. With none to join, the entry opens the dialog for a new group. */
export function buildGroupMenuItems(
  state: {
    readonly grouped: boolean;
    readonly groups: ReadonlyArray<ThreadGroup>;
    readonly disabled?: boolean;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<GroupMenuId>> {
  const { grouped, groups } = state;
  const lock = state.disabled ? { disabled: true } : {};
  return [
    groups.length === 0
      ? {
          id: "group",
          label: grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          icon: "list-tree",
          ...lock,
        }
      : {
          id: "groups",
          label: grouped ? resolve(msg("Move to group")) : resolve(msg("Add to group")),
          icon: "list-tree",
          ...lock,
          children: [
            ...groups.map((group) => ({
              id: `group:${group.id}` as const,
              label: group.name,
              ...lock,
            })),
            { id: "group", label: resolve(msg("New group…")), separatorBefore: true, ...lock },
          ],
        },
    ...(grouped
      ? [
          {
            id: "ungroup" as const,
            label: resolve(msg("Remove from group")),
            icon: "ungroup",
            ...lock,
          },
        ]
      : []),
  ];
}

function snoozeChildren(
  presets: ReadonlyArray<SnoozePreset>,
  resolve: MessageResolver,
  withReminder: boolean,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    ...presets.map((preset) => ({
      id: `snooze:${preset.id}` as const,
      label: preset.label,
      detail: preset.whenLabel,
    })),
    {
      id: "snooze:custom" as const,
      label: resolve(msg("Custom…")),
      separatorBefore: presets.length > 0,
    },
    ...(withReminder
      ? [{ id: "snooze:reminder" as const, label: resolve(msg("Snooze with reminder…")) }]
      : []),
  ];
}

type ForkMenuState = Pick<
  ThreadActionMenuState,
  | "snoozeReminder"
  | "canAddDependencyNow"
  | "highlightColor"
  | "highlightPalette"
  | "doneHighlightMuted"
> & {
  readonly supports: Pick<
    ThreadActionMenuState["supports"],
    "snoozeReminder" | "dependencies" | "highlight" | "doneHighlightMute"
  >;
};

/** The snooze submenu is gone while snoozed, so the note stays editable and removable here. */
function snoozedReminderItems(
  state: ForkMenuState,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!state.supports.snoozeReminder) return [];
  return [
    {
      id: "snooze:reminder",
      label: state.snoozeReminder ? resolve(msg("Edit reminder…")) : resolve(msg("Add reminder…")),
      icon: "pencil",
    },
  ];
}

/**
 * Disabled rather than hidden for the same reason as snooze: the thread is asking the user
 * something, and hiding the item would read as the feature being unavailable here.
 */
function dependencyMenuItems(
  state: ForkMenuState,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!state.supports.dependencies) return [];
  return [
    {
      id: "depends-on",
      label: resolve(msg("Depends on…")),
      icon: "link",
      disabled: !state.canAddDependencyNow,
    },
    {
      id: "new-thread-to-unblock",
      label: resolve(msg("Start a thread to unblock this")),
      icon: "message-square-plus",
      disabled: !state.canAddDependencyNow,
    },
  ];
}

/**
 * A highlight is a visual marker only: it survives settle, snooze, and pin changes. The checked
 * entry mirrors what the card shows now.
 */
function highlightMenuItems(
  state: ForkMenuState,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!state.supports.highlight) return [];
  const current = state.highlightColor?.trim().toLowerCase() ?? null;
  return [
    {
      id: "highlight",
      label: resolve(msg({ context: "submenu of thread highlight colors" })`Highlight`),
      icon: "palette",
      children: [
        {
          id: "highlight:default",
          label:
            current === null
              ? resolve(msg({ context: "highlight color, selected" })`Default ✓`)
              : resolve(msg({ context: "highlight color" })`Default`),
        },
        ...state.highlightPalette.map((entry, index) => ({
          id: `highlight:${index}` as const,
          label: entry.color.trim().toLowerCase() === current ? `${entry.label} ✓` : entry.label,
          ...(index === 0 ? { separatorBefore: true } : {}),
        })),
      ],
    },
  ];
}

// Fork: done-highlight mute. The sidebar row menu reads as text, so it carries no icons.
function sidebarDoneHighlightMuteItems(
  state: ForkMenuState,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (state.supports.doneHighlightMute !== true) return [];
  return [
    state.doneHighlightMuted === true
      ? { id: "done-highlight-unmute", label: resolve(msg("Unmute completions")) }
      : { id: "done-highlight-mute", label: resolve(msg("Mute completions")) },
  ];
}

const withoutIcons = (
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> =>
  items.map(({ icon: _icon, children, ...item }) =>
    children ? { ...item, children: withoutIcons(children) } : item,
  );

/** Thread identifiers first, then workspace details. */
function copyChildren(
  branch: string | null,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
    {
      id: "copy-thread",
      label: resolve(msg({ context: "copy a link to the thread" })`Thread link`),
      icon: "message-square",
    },
    { id: "copy-thread-chip", label: resolve(msg("Thread chip")), icon: "link" },
    ...(branch
      ? [
          {
            id: "copy-branch" as const,
            label: resolve(msg({ context: "copy the git branch name" })`Branch`),
            icon: "git-branch",
            separatorBefore: true,
          },
        ]
      : []),
    {
      id: "copy-path",
      label: resolve(msg({ context: "copy the file path" })`Path`),
      icon: "folder",
      separatorBefore: !branch,
    },
  ];
}

/** Joins groups of items with a separator before each group after the first non-empty one. */
export function joinMenuGroups<T extends string>(
  groups: ReadonlyArray<ReadonlyArray<ContextMenuItem<T>>>,
): ReadonlyArray<ContextMenuItem<T>> {
  return groups
    .filter((group) => group.length > 0)
    .flatMap((group, index) =>
      group.map((item, itemIndex) =>
        index > 0 && itemIndex === 0 ? { ...item, separatorBefore: true } : item,
      ),
    );
}

/** A submenu, or its only entry shown directly so a single choice needs no extra step. */
function submenuOrSingle(
  item: ContextMenuItem<ThreadActionMenuId>,
  children: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (children.length <= 1) return children;
  return [{ ...item, children }];
}

/** Without the operate scope, disable what needs it. A submenu is disabled when all its entries are. */
function lockForReadOnly(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  canTriage: boolean,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return items.map((item) => {
    const locked =
      threadActionRequiresOperate(item.id) && !(canTriage && isThreadTriageAction(item.id));
    if (locked) {
      return {
        ...item,
        disabled: true,
        ...(item.children
          ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
          : {}),
      };
    }
    if (!item.children) return item;
    const children = lockForReadOnly(item.children, canTriage);
    return children.every((child) => child.disabled)
      ? { ...item, disabled: true, children }
      : { ...item, children };
  });
}

/**
 * The sidebar row menu: text only, in four groups (status, edit and organize, transfer and copy,
 * remove). Header-only actions such as New thread on branch and Auto-settle stay in the thread
 * header and command palette, and project settings and filters stay in the project controls.
 */
export function buildSidebarThreadMenuItems(
  state: SidebarThreadMenuState,
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const status: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? {
                id: "unpin" as const,
                label: resolve(msg({ context: "verb, unpin the thread" })`Unpin`),
              }
            : { id: "pin" as const, label: resolve(msg({ context: "verb, pin the thread" })`Pin`) },
        ]
      : []),
    ...(state.supports.dependencies && state.isBlocked
      ? [
          {
            id: "release" as const,
            label: resolve(msg({ context: "verb, wake a snoozed thread" })`Wake`),
          },
        ]
      : [
          ...(state.supports.snooze
            ? state.isSnoozed
              ? [
                  {
                    id: "unsnooze" as const,
                    label: resolve(msg({ context: "verb, wake a snoozed thread" })`Wake`),
                  },
                  ...withoutIcons(snoozedReminderItems(state, resolve)),
                ]
              : [
                  {
                    id: "snooze" as const,
                    label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                    disabled: !state.canSnoozeNow,
                    children: snoozeChildren(
                      state.snoozePresets,
                      resolve,
                      state.supports.snoozeReminder,
                    ),
                  },
                ]
            : []),
          ...withoutIcons(dependencyMenuItems(state, resolve)),
        ]),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg({ context: "verb, un-settle the thread" })`Un-settle`),
              }
            : {
                id: "settle" as const,
                label: resolve(msg({ context: "verb, settle the thread" })`Settle`),
              },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning && state.doneHighlightMuted !== true
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")) }]
      : []),
    ...sidebarDoneHighlightMuteItems(state, resolve),
  ];
  const organize: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.grouped !== undefined
      ? [
          {
            id: "group" as const,
            label: state.grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          },
          ...(state.grouped
            ? [{ id: "ungroup" as const, label: resolve(msg("Remove from group")) }]
            : []),
        ]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: resolve(msg("Move to project…")),
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            disabled: state.isRunning,
          },
        ]
      : []),
  ];
  const handOff: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest…")) }]
      : []),
  ];
  const items = joinMenuGroups([
    status,
    [
      {
        id: "rename",
        label: resolve(msg("Rename…")),
        disabled: state.canRename === false,
      },
      ...(state.supports.titleRegeneration
        ? [
            {
              id: "regenerate-title" as const,
              label: state.isRegeneratingTitle
                ? resolve(msg("Regenerating…"))
                : resolve(msg("Regenerate title")),
              disabled: state.isRegeneratingTitle,
            },
          ]
        : []),
      ...submenuOrSingle(
        {
          id: "organize",
          label: resolve(msg({ context: "submenu, organize the thread" })`Organize`),
        },
        organize,
      ),
      ...withoutIcons(highlightMenuItems(state, resolve)),
    ],
    // Fork: roadmap.
    withoutIcons(roadmapMenuItems(state, resolve)),
    [
      ...(state.canContinueInNewThread
        ? [{ id: "continue-in-new-thread" as const, label: resolve(msg("Continue in new thread")) }]
        : []),
      ...(state.canPopout
        ? [
            {
              id: "popout" as const,
              label: state.isPoppedOut
                ? resolve(msg("Return to main window"))
                : resolve(msg("Pop out into window")),
            },
          ]
        : []),
      ...submenuOrSingle(
        {
          id: "hand-off",
          label: resolve(msg({ context: "submenu, move or share the thread" })`Hand off`),
        },
        handOff,
      ),
      {
        id: "copy",
        label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
        children: copyChildren(state.branch, resolve).map(({ icon: _icon, ...child }) => child),
      },
    ],
    [
      {
        id: "archive",
        label: resolve(msg({ context: "verb, archive the thread" })`Archive`),
        disabled: state.isRunning,
      },
      {
        id: "delete",
        label: state.confirmsDelete
          ? resolve(msg({ context: "verb, delete the thread" })`Delete…`)
          : resolve(msg({ context: "verb, delete the thread" })`Delete`),
        destructive: true,
      },
    ],
  ]);
  return state.canOperate ? items : lockForReadOnly(items, state.canTriage === true);
}

export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.canFind
      ? [{ id: "find" as const, label: resolve(msg("Find in thread")), icon: "text-search" }]
      : []),
    ...(state.canPopout
      ? [
          state.isPoppedOut
            ? {
                id: "popout" as const,
                label: resolve(msg("Return to main window")),
                icon: "square-arrow-down-left",
              }
            : {
                id: "popout" as const,
                label: resolve(msg("Pop out into window")),
                icon: "square-arrow-out-up-right",
              },
        ]
      : []),
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: resolve(msg`New thread on ${{ branch: state.branch }}`),
            icon: "message-square-plus",
          },
        ]
      : []),
    ...(state.canContinueInNewThread
      ? [
          {
            id: "continue-in-new-thread" as const,
            label: resolve(msg("Continue in new thread")),
            icon: "link",
          },
        ]
      : []),
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? { id: "unpin" as const, label: resolve(msg("Unpin thread")), icon: "pin-off" }
            : { id: "pin" as const, label: resolve(msg("Pin thread")), icon: "pin" },
        ]
      : []),
    ...highlightMenuItems(state, resolve),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg("Un-settle thread")),
                icon: "circle-check",
              }
            : { id: "settle" as const, label: resolve(msg("Settle thread")), icon: "circle-check" },
        ]
      : []),
    // A thread waits either for a time or for other threads, never both, so
    // the parking group shows one set at a time: the way out while it waits,
    // otherwise snooze beside the two ways to park it on another thread.
    ...(state.supports.dependencies && state.isBlocked
      ? [{ id: "release" as const, label: resolve(msg("Wake thread")), icon: "clock" }]
      : [
          ...(state.supports.snooze
            ? state.isSnoozed
              ? [
                  { id: "unsnooze" as const, label: resolve(msg("Wake thread")), icon: "clock" },
                  ...snoozedReminderItems(state, resolve),
                ]
              : [
                  {
                    id: "snooze" as const,
                    label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                    icon: "clock",
                    disabled: !state.canSnoozeNow,
                    children: snoozeChildren(
                      state.snoozePresets,
                      resolve,
                      state.supports.snoozeReminder,
                    ),
                  },
                ]
            : []),
          ...dependencyMenuItems(state, resolve),
        ]),
    ...(state.grouped !== undefined
      ? buildGroupMenuItems({ grouped: state.grouped, groups: state.groups ?? [] }, resolve)
      : []),
    // Fork: roadmap.
    ...roadmapMenuItems(state, resolve),
    {
      id: "rename",
      label: resolve(msg("Rename thread")),
      icon: "pencil",
      disabled: state.canRename === false,
      separatorBefore: true,
    },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle
              ? resolve(msg("Regenerating…"))
              : resolve(msg("Regenerate title")),
            icon: "refresh-cw",
            disabled: state.isRegeneratingTitle,
          },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning && state.doneHighlightMuted !== true
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")), icon: "mail-open" }]
      : []),
    // Fork: done-highlight mute.
    ...doneHighlightMuteMenuItems(state, resolve),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest")), icon: "user-plus" }]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: resolve(msg("Move to project…")),
            icon: "folder",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            icon: "monitor-up",
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            icon: "folder-plus",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: resolve(msg("Auto-settle behavior")),
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: resolve(msg("Follow settings")),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: resolve(msg({ context: "auto-settle never" })`Never`),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      separatorBefore: true,
      children: copyChildren(state.branch, resolve),
    },
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
    {
      id: "archive",
      label: resolve(msg("Archive thread")),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: resolve(msg({ context: "verb, delete the thread" })`Delete`),
      destructive: true,
      icon: "trash",
    },
  ];
  return state.canOperate ? items : lockForReadOnly(items, state.canTriage === true);
}
