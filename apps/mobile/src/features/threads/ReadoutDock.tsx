import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@lathe/client-runtime/environment";
import {
  readoutCommandActivity,
  shownReadoutActivity,
} from "@lathe/client-runtime/readout/activity";
import type { EnvironmentId, Readout, ThreadId } from "@lathe/contracts";
import { arrangeReadouts } from "@lathe/shared/readout";
import {
  readoutPillNumbers,
  readoutProgressFraction,
  readoutSparkPaths,
} from "@lathe/shared/readoutCopy";
import { useIsFocused } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { memo, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { Circle, Path } from "react-native-svg";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { usePaneRole } from "../../components/ui/Pane";
import { useAppActive } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { useThreadReadouts } from "../../state/readouts";
import { environmentThreadDetails } from "../../state/threads";
import { LiveReadoutCard, ReadoutClockText, ThemedSvg, useReadoutPace } from "./ReadoutCard";

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** Tall enough for two cards; more scroll inside, so a busy run never hides the composer. */
const EXPANDED_MAX_HEIGHT = 280;
const DOCK_ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const DOCK_EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

function PillGlyph(props: { readonly readout: Readout }) {
  const fraction = readoutProgressFraction(props.readout.progress);
  if (fraction !== null) {
    return (
      <ThemedSvg width={16} height={16} viewBox="0 0 16 16" colorClassName="accent-primary">
        <Circle
          cx={8}
          cy={8}
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.2}
          strokeWidth={2.5}
        />
        <Circle
          cx={8}
          cy={8}
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={2.5}
          strokeDasharray={`${RING_CIRCUMFERENCE}`}
          strokeDashoffset={RING_CIRCUMFERENCE * (1 - fraction)}
          strokeLinecap="round"
          transform="rotate(-90 8 8)"
        />
      </ThemedSvg>
    );
  }
  const spark = props.readout.spark ? readoutSparkPaths(props.readout.spark.values, 28, 14) : null;
  if (spark !== null) {
    return (
      <ThemedSvg width={28} height={14} viewBox="0 0 28 14" colorClassName="accent-primary">
        <Path d={spark.line} fill="none" stroke="currentColor" strokeWidth={1.5} />
      </ThemedSvg>
    );
  }
  return <View className="mx-1 size-2 rounded-full bg-primary" />;
}

const ReadoutPill = memo(function ReadoutPill(props: {
  readonly readout: Readout;
  readonly environmentId: EnvironmentId;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const pace = useReadoutPace(props.readout);
  const numbers = readoutPillNumbers(props.readout);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: false }}
      accessibilityHint={gt`Shows the readout cards`}
      onPress={props.onPress}
      className="max-w-64 flex-row items-center gap-1.5 rounded-full border border-border bg-card py-1 pl-1.5 pr-2.5 active:opacity-70"
    >
      <PillGlyph readout={props.readout} />
      <Text numberOfLines={1} className="shrink font-lathe-medium text-xs text-foreground">
        {props.readout.title}
      </Text>
      {numbers === null ? null : (
        <Text
          numberOfLines={1}
          className="shrink-0 font-mono text-2xs tabular-nums text-foreground"
        >
          {numbers}
        </Text>
      )}
      <ReadoutClockText readout={props.readout} pace={pace} environmentId={props.environmentId} />
    </Pressable>
  );
});

/**
 * Fork: readouts. The thread's running readouts, above the composer while any run. Collapsed it
 * is one row of pills; a tap opens the cards. Its height changes only when readouts come or go or
 * the viewer toggles it, never on a frame, because the composer overlay's height sets the feed's
 * bottom inset. Only this component reads the live readouts, so frames never re-render the feed.
 */
export function ReadoutDock(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const focused = useIsFocused();
  const inSidebar = usePaneRole() === "sidebar";
  const appActive = useAppActive();
  const readouts = arrangeReadouts(
    useThreadReadouts(props.environmentId, props.threadId, (focused || inSidebar) && appActive),
  );
  // The quiet thread keeps its value while text streams, so tokens never re-render the dock.
  const thread = useAtomValue(
    environmentThreadDetails.quietThreadAtom(scopeThreadRef(props.environmentId, props.threadId)),
  );
  const activity = thread === null ? null : readoutCommandActivity(thread.projection.turnItems);
  const [expanded, setExpanded] = useState(false);
  if (readouts.length === 0) return null;

  return (
    <Animated.View
      entering={DOCK_ENTERING}
      exiting={DOCK_EXITING}
      accessibilityLabel={gt`Readouts`}
      className={cn("px-4 pb-2", Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen")}
    >
      {expanded ? (
        <View className="gap-1.5 rounded-[20px] border-continuous border border-border bg-card-alt p-1.5">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: true }}
            accessibilityLabel={gt`Hide readouts`}
            hitSlop={8}
            onPress={() => setExpanded(false)}
            className="flex-row items-center justify-between px-2 pt-0.5 active:opacity-60"
          >
            <Text className="font-lathe-medium text-2xs uppercase tracking-wide text-foreground-muted">
              {gt({ context: "heading of the live readouts dock" })`Readouts`}
            </Text>
            <SymbolView
              name="chevron.down"
              size={12}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
          <ScrollView
            style={{ maxHeight: EXPANDED_MAX_HEIGHT }}
            contentContainerClassName="gap-1.5"
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
          >
            {readouts.map(({ readout, children, primary }) => (
              <LiveReadoutCard
                key={readout.id}
                readout={readout}
                environmentId={props.environmentId}
                activity={primary ? shownReadoutActivity(activity, children.length) : null}
                commands={children}
              />
            ))}
          </ScrollView>
        </View>
      ) : (
        <View className="flex-row items-center gap-1.5">
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            className="flex-1"
            contentContainerClassName="gap-1.5"
          >
            {readouts.map(({ readout }) => (
              <ReadoutPill
                key={readout.id}
                readout={readout}
                environmentId={props.environmentId}
                onPress={() => setExpanded(true)}
              />
            ))}
          </ScrollView>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: false }}
            accessibilityLabel={gt`Show readouts`}
            hitSlop={8}
            onPress={() => setExpanded(true)}
            className="p-1 active:opacity-60"
          >
            <SymbolView
              name="chevron.up"
              size={12}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        </View>
      )}
    </Animated.View>
  );
}
