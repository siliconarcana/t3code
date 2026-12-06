import { secondTick, toServerClock } from "@lathe/client-runtime/clock";
import type { ReadoutCommandActivity } from "@lathe/client-runtime/readout/activity";
import type {
  EnvironmentId,
  Readout,
  ReadoutBars,
  ReadoutSpark,
  ReadoutStat,
} from "@lathe/contracts";
import { nextReadoutPace, type ReadoutPace } from "@lathe/shared/readout";
import {
  formatReadoutNumber,
  formatReadoutValue,
  readoutBarScales,
  readoutClock,
  readoutPillNumbers,
  readoutProgressFraction,
  readoutSegments,
  readoutSparkPaths,
  settledReadoutSummary,
} from "@lathe/shared/readoutCopy";
import { formatDuration } from "@lathe/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  SquareIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { memo, useId, useState } from "react";

import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { tickTextContent } from "~/lib/tickTextContent";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";

import { READOUT_TONE_TEXT_CLASS } from "./ReadoutCard.logic";

const SPARK_WIDTH = 400;
const NO_COMMANDS: ReadonlyArray<Readout> = [];
/** A ticking duration in whole seconds, so it never flickers through decimals. */
const wholeSeconds = (ms: number) => Math.max(1, Math.floor(ms / 1000)) * 1000;
const SPARK_HEIGHT = 44;

function serverNow(environmentId: EnvironmentId | null, clientMs: number): number {
  return environmentId === null ? clientMs : toServerClock(environmentId, clientMs);
}

/**
 * Ref callback that marks the heartbeat quiet once the readout has been silent a while. It
 * rewrites an attribute on the shared second tick, so silence never re-renders the card.
 */
function tickQuiet(isQuiet: (nowMs: number) => boolean) {
  return (node: HTMLElement | null) => {
    if (!node) return;
    const write = () => node.toggleAttribute("data-quiet", isQuiet(Date.now()));
    write();
    return secondTick.subscribe(write);
  };
}

function ProgressTrack({ fraction, thin = false }: { fraction: number; thin?: boolean }) {
  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-full bg-foreground/8",
        thin ? "mt-1 h-1" : "mt-2.5 h-1.5",
      )}
    >
      <div
        data-readout-fill=""
        className="absolute inset-0 origin-left rounded-full bg-primary transition-transform duration-250 ease-linear motion-reduce:transition-none"
        style={{ transform: `scaleX(${fraction})` }}
      />
    </div>
  );
}

function Stats({ stats }: { stats: ReadonlyArray<ReadoutStat> }) {
  return (
    <div className="mt-2.5 flex flex-wrap gap-1.5">
      {stats.map((stat) => (
        <span
          key={stat.label}
          className="inline-flex min-w-0 items-baseline gap-1.5 rounded-full border border-border/70 px-2.5 py-0.5 text-xs leading-4"
        >
          <span
            className={cn(
              "font-mono font-semibold text-foreground tabular-nums",
              stat.tone && READOUT_TONE_TEXT_CLASS[stat.tone],
            )}
          >
            {formatReadoutValue(stat.value)}
          </span>
          <span className="truncate text-muted-foreground">{stat.label}</span>
        </span>
      ))}
    </div>
  );
}

function Steps({ count, done, running }: { count: number; done: number; running: boolean }) {
  return (
    <div
      aria-hidden
      className="mt-2.5 grid gap-1"
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      {Array.from({ length: count }, (_, index) => {
        const step = index < done ? "done" : index === done && running ? "current" : "todo";
        return (
          <i
            key={index}
            data-readout-step={step}
            className={cn(
              "h-1.5 rounded-full",
              step === "done"
                ? "bg-primary"
                : step === "current"
                  ? "readout-step-current"
                  : "bg-foreground/8",
            )}
          />
        );
      })}
    </div>
  );
}

function CommandActivityRow({ activity }: { activity: ReadoutCommandActivity }) {
  const gt = useGT();
  const running = activity.state === "running";
  const label =
    activity.state === "running"
      ? gt({ context: "state of the command an agent runs" })`Running`
      : activity.state === "failed"
        ? gt({ context: "state of the command an agent runs" })`Failed`
        : gt({ context: "state of the command an agent runs" })`Finished`;
  const Icon = running ? TerminalIcon : activity.state === "failed" ? XIcon : CheckIcon;
  return (
    <div
      data-readout-activity={activity.state}
      className="mt-2.5 flex min-w-0 items-center gap-2 rounded-md bg-foreground/4 px-2 py-1.5 font-mono text-xs leading-4 text-muted-foreground"
    >
      <Icon
        role="img"
        aria-label={label}
        className={cn(
          "size-3.5 flex-none",
          running
            ? "text-primary"
            : activity.state === "failed"
              ? "text-destructive-foreground"
              : "text-success-foreground",
        )}
      />
      <span className={cn("min-w-0 flex-1 truncate", running && "text-foreground")}>
        {activity.command}
      </span>
      {activity.startedAtMs === null ? null : (
        <span
          className="flex-none tabular-nums"
          ref={tickTextContent(
            (nowMs) =>
              formatDuration(
                wholeSeconds((activity.endedAtMs ?? nowMs) - (activity.startedAtMs ?? nowMs)),
                m,
              ),
            running,
          )}
        />
      )}
    </div>
  );
}

function CommandReadoutRow({
  readout,
  environmentId,
}: {
  readout: Readout;
  environmentId: EnvironmentId | null;
}) {
  const pace = useReadoutPace(readout);
  const fraction = readoutProgressFraction(readout.progress);
  const failed = readout.stats?.find((stat) => stat.tone === "error" && stat.value !== 0);
  return (
    <section
      aria-label={readout.title}
      data-readout-card="command"
      className="mt-2.5 border-s-2 border-border ps-3"
    >
      <div className="flex min-w-0 items-center gap-2 text-xs leading-5">
        <span className="max-w-1/2 min-w-0 truncate font-mono text-foreground">
          {readout.title}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{readout.detail}</span>
        {failed === undefined ? null : (
          <span className="flex-none text-destructive-foreground tabular-nums">
            {formatReadoutValue(failed.value)} {failed.label}
          </span>
        )}
        <span className="flex-none font-mono whitespace-nowrap tabular-nums">
          <ProgressCount readout={readout} />
          <span
            className="text-muted-foreground"
            ref={tickTextContent((nowMs) => {
              const clock = readoutClock(readout, pace, serverNow(environmentId, nowMs), m);
              return `${readout.progress === undefined ? "" : " · "}${clock.status ?? clock.elapsed}`;
            }, true)}
          />
        </span>
      </div>
      {fraction === null ? null : <ProgressTrack fraction={fraction} thin />}
    </section>
  );
}

function ProgressCount({ readout }: { readout: Readout }) {
  const { progress } = readout;
  if (progress === undefined) return null;
  return (
    <>
      <span data-readout-value="" className="text-foreground">
        {formatReadoutNumber(progress.value)}
      </span>
      {progress.max === undefined ? null : (
        <span className="text-muted-foreground">
          {" / "}
          {formatReadoutNumber(progress.max)}
        </span>
      )}
      {progress.unit ? <span className="text-muted-foreground"> {progress.unit}</span> : null}
    </>
  );
}

/** Pace follows each new readout object; adjusting state in render keeps the compiler on. */
function useReadoutPace(readout: Readout): ReadoutPace | undefined {
  const [paceState, setPaceState] = useState<{
    readout: Readout;
    pace: ReadoutPace | undefined;
  }>(() => ({ readout, pace: nextReadoutPace(undefined, readout) }));
  if (paceState.readout !== readout) {
    const pace = nextReadoutPace(paceState.pace, readout);
    setPaceState({ readout, pace });
    return pace;
  }
  return paceState.pace;
}

function Bars({ bars, compact = false }: { bars: ReadoutBars; compact?: boolean }) {
  const scales = readoutBarScales(bars.values, compact ? 12 : 24);
  return (
    <div className={compact ? "w-30" : "min-w-0"}>
      <div aria-hidden className={cn("flex items-end", compact ? "h-5.5 gap-px" : "h-8.5 gap-0.5")}>
        {scales.map((scale, index) => (
          <i
            // oxlint-disable-next-line react/no-array-index-key -- a bar is its bucket position
            key={index}
            className={cn(
              "h-full flex-1 origin-bottom bg-primary/75 transition-transform duration-250 ease-out motion-reduce:transition-none",
              compact ? "rounded-xs" : "rounded-t-xs",
            )}
            style={{ transform: `scaleY(${scale})` }}
          />
        ))}
      </div>
      {!compact && (bars.from !== undefined || bars.to !== undefined) ? (
        <div className="mt-1 flex justify-between font-mono text-3xs leading-3 text-muted-foreground">
          <span>{bars.from}</span>
          <span>{bars.to}</span>
        </div>
      ) : null}
    </div>
  );
}

function SparkLine({ spark, compact = false }: { spark: ReadoutSpark; compact?: boolean }) {
  const gradientId = useId();
  const paths = readoutSparkPaths(spark.values, SPARK_WIDTH, SPARK_HEIGHT);
  if (paths === null) return null;
  return (
    <svg
      aria-hidden
      className={cn("block", compact ? "h-5.5 w-30" : "h-11 min-w-0 flex-1")}
      viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      preserveAspectRatio="none"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="var(--primary)" stopOpacity="0.28" />
          <stop offset="1" stopColor="var(--primary)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={paths.area} fill={`url(#${gradientId})`} />
      <path
        d={paths.line}
        fill="none"
        stroke="var(--primary)"
        strokeWidth="1.75"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function LiveReadoutCard({
  readout,
  environmentId,
  activity,
  commands,
  minimized,
  onToggleMinimized,
}: {
  readout: Readout;
  environmentId: EnvironmentId | null;
  activity: ReadoutCommandActivity | null;
  commands: ReadonlyArray<Readout>;
  minimized: boolean;
  onToggleMinimized: ((readoutId: string) => void) | null;
}) {
  const pace = useReadoutPace(readout);
  const { progress, stats, bars, spark } = readout;
  const fraction = readoutProgressFraction(progress);
  const steps = readoutSegments(progress);
  const hasStats = stats !== undefined && stats.length > 0;
  const lastSpark = spark?.values.at(-1);
  const numbers = minimized ? readoutPillNumbers(readout) : null;
  const clockAt = (nowMs: number) =>
    readoutClock(readout, pace, serverNow(environmentId, nowMs), m);

  const header = (
    <>
      <span
        ref={tickQuiet((nowMs) => clockAt(nowMs).quiet)}
        className="relative size-2 flex-none rounded-full bg-primary data-quiet:bg-muted-foreground data-quiet:opacity-50"
      >
        <span
          key={readout.updatedAt}
          aria-hidden
          className="readout-ping absolute inset-0 rounded-full border border-primary"
        />
      </span>
      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
        {readout.title}
      </span>
      <span className="flex-none font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        {numbers === null ? null : <span className="text-foreground">{numbers} · </span>}
        <span
          data-readout-elapsed=""
          ref={tickTextContent((nowMs) => clockAt(nowMs).elapsed, true)}
        />
        {progress === undefined ? (
          <span
            data-readout-status=""
            ref={tickTextContent((nowMs) => {
              const { status } = clockAt(nowMs);
              return status === null ? "" : ` · ${status}`;
            }, true)}
          />
        ) : null}
      </span>
      {onToggleMinimized === null ? null : minimized ? (
        <ChevronDownIcon aria-hidden className="size-3.5 flex-none text-muted-foreground" />
      ) : (
        <ChevronUpIcon aria-hidden className="size-3.5 flex-none text-muted-foreground" />
      )}
    </>
  );

  return (
    <section
      ref={observeVisibleAnimation}
      aria-label={readout.title}
      data-readout-card="live"
      data-readout-minimized={minimized ? "" : undefined}
      className={cn(
        "rounded-lg border border-border/70 bg-card px-3.5",
        minimized ? "py-2" : "py-3",
      )}
    >
      {onToggleMinimized === null ? (
        <div data-readout-header="" className="flex min-w-0 items-center gap-2.5 leading-5">
          {header}
        </div>
      ) : (
        <button
          type="button"
          data-readout-header=""
          aria-expanded={!minimized}
          aria-label={readout.title}
          onClick={() => onToggleMinimized(readout.id)}
          className="flex w-full min-w-0 items-center gap-2.5 text-start leading-5"
        >
          {header}
        </button>
      )}
      {minimized ? (
        fraction === null ? null : (
          <ProgressTrack fraction={fraction} thin />
        )
      ) : (
        <>
          {readout.detail ? (
            <div
              data-readout-detail=""
              className="mt-0.5 truncate ps-4.5 text-xs leading-4 text-muted-foreground"
            >
              {readout.detail}
            </div>
          ) : null}
          {steps !== null ? (
            <Steps count={steps.count} done={steps.done} running={readout.state === "running"} />
          ) : fraction !== null ? (
            <ProgressTrack fraction={fraction} />
          ) : null}
          {progress === undefined ? null : (
            <div className="mt-1.5 flex items-center justify-between gap-3 font-mono text-xs leading-4 whitespace-nowrap text-muted-foreground tabular-nums">
              <span className="min-w-0 truncate">
                <ProgressCount readout={readout} />
              </span>
              <span
                data-readout-status=""
                ref={tickTextContent((nowMs) => clockAt(nowMs).status ?? "", true)}
              />
            </div>
          )}
          {activity === null ? null : <CommandActivityRow activity={activity} />}
          {commands.map((command) => (
            <CommandReadoutRow key={command.id} readout={command} environmentId={environmentId} />
          ))}
          {bars === undefined ? null : (
            <div className="mt-3">
              <Bars bars={bars} />
            </div>
          )}
          {hasStats ? <Stats stats={stats} /> : null}
          {spark === undefined || lastSpark === undefined ? null : (
            <div className="mt-2 flex items-center gap-4">
              <div className="shrink-0 font-mono text-xl leading-7 font-semibold tracking-tight text-foreground tabular-nums">
                {formatReadoutNumber(lastSpark)}
                {spark.unit ? (
                  <span className="text-sm font-normal text-muted-foreground"> {spark.unit}</span>
                ) : null}
              </div>
              <SparkLine spark={spark} />
            </div>
          )}
        </>
      )}
    </section>
  );
}

function SettledStateBadge({ state }: { state: Readout["state"] }) {
  const gt = useGT();
  const label =
    state === "failed"
      ? gt({ context: "readout state" })`Failed`
      : state === "stopped"
        ? gt({ context: "readout state" })`Stopped`
        : gt({ context: "readout state" })`Done`;
  const Icon = state === "failed" ? XIcon : state === "stopped" ? SquareIcon : CheckIcon;
  return (
    <span
      role="img"
      aria-label={label}
      className={cn(
        "grid size-5.5 place-items-center rounded-full",
        state === "failed"
          ? "bg-destructive/15 text-destructive-foreground"
          : state === "stopped"
            ? "bg-muted text-muted-foreground"
            : "bg-success/15 text-success-foreground",
      )}
    >
      <Icon className={state === "stopped" ? "size-2.5" : "size-3.5"} strokeWidth={2.5} />
    </span>
  );
}

function SettledReadoutCard({ readout }: { readout: Readout }) {
  const messages = useMessages();
  const { stats, bars, spark } = readout;
  return (
    <section
      aria-label={readout.title}
      data-readout-card="settled"
      data-readout-state={readout.state}
      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-lg border border-border px-3.5 py-3"
    >
      <SettledStateBadge state={readout.state} />
      <div className="min-w-0">
        <div className="truncate text-sm leading-5 font-semibold text-foreground">
          {readout.title}
          {stats?.map((stat, index) => (
            <span
              key={stat.label}
              className={cn("font-normal", stat.tone && READOUT_TONE_TEXT_CLASS[stat.tone])}
            >
              {index === 0 ? " · " : ", "}
              <span className="tabular-nums">{formatReadoutValue(stat.value)}</span> {stat.label}
            </span>
          ))}
        </div>
        <div className="truncate font-mono text-xs leading-4 text-muted-foreground tabular-nums">
          {settledReadoutSummary(readout, messages)}
        </div>
      </div>
      {bars !== undefined && bars.values.length > 0 ? (
        <Bars bars={bars} compact />
      ) : spark !== undefined ? (
        <SparkLine spark={spark} compact />
      ) : null}
    </section>
  );
}

/**
 * One readout. `live` is the running instrument in the dock: it eases between frames and ticks
 * its clock through the DOM. `settled` is the frozen record the timeline keeps once it ends.
 */
export const ReadoutCard = memo(function ReadoutCard(
  props:
    | {
        readout: Readout;
        variant: "live";
        environmentId: EnvironmentId | null;
        /** The command running now, shown on the agent's primary readout. */
        activity?: ReadoutCommandActivity | null;
        /** Command readouts shown inside this one. */
        commands?: ReadonlyArray<Readout>;
        /** Folds the card to its header and a thin progress line. */
        minimized?: boolean;
        /** Makes the header a toggle that minimizes and restores the card. */
        onToggleMinimized?: (readoutId: string) => void;
      }
    | { readout: Readout; variant: "settled" },
) {
  return props.variant === "live" ? (
    <LiveReadoutCard
      readout={props.readout}
      environmentId={props.environmentId}
      activity={props.activity ?? null}
      commands={props.commands ?? NO_COMMANDS}
      minimized={props.minimized ?? false}
      onToggleMinimized={props.onToggleMinimized ?? null}
    />
  ) : (
    <SettledReadoutCard readout={props.readout} />
  );
});
