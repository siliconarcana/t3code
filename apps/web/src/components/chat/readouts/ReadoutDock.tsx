import type { Readout, ScopedThreadRef } from "@lathe/contracts";
import {
  type ReadoutCommandActivity,
  shownReadoutActivity,
} from "@lathe/client-runtime/readout/activity";
import { arrangeReadouts } from "@lathe/shared/readout";
import {
  readoutPillNumbers,
  readoutProgressFraction,
  readoutSparkPaths,
} from "@lathe/shared/readoutCopy";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { memo } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useThreadReadouts } from "~/state/readouts";

import { ReadoutCard } from "./ReadoutCard";

const READOUT_DOCK_COLLAPSED_KEY = "lathe:readouts:dock-collapsed";
const MINIMIZED_READOUTS_KEY = "lathe:readouts:minimized";
/** Readout ids are only unique within a thread, and old threads never prune their entries. */
const MINIMIZED_READOUTS_LIMIT = 200;
const MinimizedReadouts = Schema.Array(Schema.String);
const NO_MINIMIZED: ReadonlyArray<string> = [];
const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function PillGlyph({ readout }: { readout: Readout }) {
  const fraction = readoutProgressFraction(readout.progress);
  if (fraction !== null) {
    return (
      <svg aria-hidden className="size-4.5 shrink-0" viewBox="0 0 18 18">
        <circle
          cx="9"
          cy="9"
          r={RING_RADIUS}
          fill="none"
          stroke="var(--border)"
          strokeWidth="2.5"
        />
        <circle
          cx="9"
          cy="9"
          r={RING_RADIUS}
          fill="none"
          stroke="var(--primary)"
          strokeWidth="2.5"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={RING_CIRCUMFERENCE * (1 - fraction)}
          strokeLinecap="round"
          transform="rotate(-90 9 9)"
        />
      </svg>
    );
  }
  const spark = readout.spark ? readoutSparkPaths(readout.spark.values, 30, 14) : null;
  if (spark !== null) {
    return (
      <svg aria-hidden className="h-3.5 w-7.5 shrink-0" viewBox="0 0 30 14">
        <path d={spark.line} fill="none" stroke="var(--primary)" strokeWidth="1.5" />
      </svg>
    );
  }
  return <span aria-hidden className="mx-1 size-2 shrink-0 rounded-full bg-primary" />;
}

const ReadoutPill = memo(function ReadoutPill({ readout }: { readout: Readout }) {
  const numbers = readoutPillNumbers(readout);
  return (
    <span className="flex shrink-0 items-center gap-2 rounded-full border border-border/70 bg-card py-1 ps-1.5 pe-3 text-xs leading-4 font-medium whitespace-nowrap text-foreground">
      <PillGlyph readout={readout} />
      {readout.title}
      {numbers === null ? null : (
        <span className="font-mono font-normal text-muted-foreground tabular-nums">{numbers}</span>
      )}
    </span>
  );
});

/**
 * The thread's running readouts, pinned above the composer while any run. Its height changes only
 * when a readout comes or goes or the viewer folds it, never on a tick, because the composer
 * overlay's height sets the timeline's bottom inset.
 */
export function ReadoutDock({
  threadRef,
  activity,
}: {
  threadRef: ScopedThreadRef | null;
  /** The thread's latest command, shown on the agent's primary readout. */
  activity: ReadoutCommandActivity | null;
}) {
  const gt = useGT();
  const readouts = arrangeReadouts(
    useThreadReadouts(threadRef?.environmentId ?? null, threadRef?.threadId ?? null),
  );
  const [collapsed, setCollapsed] = useLocalStorage(
    READOUT_DOCK_COLLAPSED_KEY,
    false,
    Schema.Boolean,
  );
  const [minimizedKeys, setMinimizedKeys] = useLocalStorage(
    MINIMIZED_READOUTS_KEY,
    NO_MINIMIZED,
    MinimizedReadouts,
  );
  const keyOf = (readoutId: string) => `${threadRef?.threadId ?? ""}/${readoutId}`;
  const toggleMinimized = (readoutId: string) => {
    const key = keyOf(readoutId);
    setMinimizedKeys((keys) =>
      keys.includes(key)
        ? keys.filter((entry) => entry !== key)
        : [...keys, key].slice(-MINIMIZED_READOUTS_LIMIT),
    );
  };
  if (readouts.length === 0) return null;

  if (collapsed) {
    return (
      <div role="region" aria-label={gt`Readouts`} className="mb-2">
        <button
          type="button"
          aria-expanded={false}
          aria-label={gt`Show readouts`}
          onClick={() => setCollapsed(false)}
          className="flex w-max max-w-full gap-1.5 overflow-hidden rounded-full border border-border bg-(--chat-composer-glass-surface)/(--glass-opacity) p-1.5 text-start backdrop-blur-(--glass-blur) backdrop-saturate-(--glass-saturation)"
        >
          {readouts.map(({ readout }) => (
            <ReadoutPill key={readout.id} readout={readout} />
          ))}
        </button>
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label={gt`Readouts`}
      className="mb-2 grid grid-cols-[minmax(0,1fr)] gap-1.5 rounded-xl border border-border bg-(--chat-composer-glass-surface)/(--glass-opacity) p-2 shadow-md backdrop-blur-(--glass-blur) backdrop-saturate-(--glass-saturation)"
    >
      <button
        type="button"
        aria-expanded
        onClick={() => setCollapsed(true)}
        className="flex items-center justify-between rounded-md px-1.5 text-2xs leading-4 font-medium tracking-wide text-muted-foreground uppercase hover:text-foreground"
      >
        {gt({ context: "heading of the live readouts dock" })`Readouts`}
        <span className="flex items-center gap-1 normal-case tracking-normal">
          {gt`Hide readouts`}
          <ChevronDownIcon aria-hidden className="size-3.5" />
        </span>
      </button>
      {readouts.map(({ readout, children, primary }) => (
        <ReadoutCard
          key={readout.id}
          variant="live"
          readout={readout}
          environmentId={threadRef?.environmentId ?? null}
          activity={primary ? shownReadoutActivity(activity, children.length) : null}
          commands={children}
          minimized={minimizedKeys.includes(keyOf(readout.id))}
          onToggleMinimized={toggleMinimized}
        />
      ))}
    </div>
  );
}
