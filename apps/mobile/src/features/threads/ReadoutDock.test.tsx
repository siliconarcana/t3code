import type { EnvironmentId, Readout, ThreadId } from "@lathe/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  readouts: [] as ReadonlyArray<Readout>,
  focused: true,
  subscribed: [] as boolean[],
  turnItems: [] as ReadonlyArray<unknown>,
}));

type Children = { children?: ReactNode };

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: Children) => <div>{children}</div>,
  ScrollView: ({ children }: Children) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: Children & { onPress?: () => void; accessibilityLabel?: string }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("react-native-reanimated", () => {
  const animation = { duration: () => ({ reduceMotion: () => ({}) }) };
  return {
    default: { View: ({ children }: Children) => <div>{children}</div> },
    FadeIn: animation,
    FadeOut: animation,
    ReduceMotion: { System: "system" },
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: number) => ({ value, set: () => {} }),
    withTiming: () => 0,
  };
});
vi.mock("react-native-svg", () => ({
  default: () => null,
  Circle: () => null,
  Defs: () => null,
  LinearGradient: () => null,
  Path: () => null,
  Stop: () => null,
}));
vi.mock("uniwind", () => ({ withUniwind: () => () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Pane", () => ({ usePaneRole: () => null }));
vi.mock("../../lib/appState", () => ({ useAppActive: () => true }));
vi.mock("./use-visible-second-clock", () => ({
  useVisibleSecondClock: () => Date.parse("2026-12-04T12:00:05.000Z"),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => harness.focused }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ projection: { turnItems: harness.turnItems } }),
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { quietThreadAtom: () => null },
}));
vi.mock("../../state/readouts", () => ({
  useThreadReadouts: (_environmentId: unknown, _threadId: unknown, enabled: boolean) => {
    harness.subscribed.push(enabled);
    return enabled ? harness.readouts : [];
  },
}));

import { ReadoutDock } from "./ReadoutDock";

const TESTS: Readout = {
  id: "tests",
  title: "Tests",
  state: "running",
  startedAt: "2026-12-04T12:00:00.000Z",
  updatedAt: "2026-12-04T12:00:04.000Z",
  progress: { value: 3, max: 10, unit: "tests" },
  stats: [{ label: "failed", value: 1, tone: "error" }],
};

function setup(
  readouts: ReadonlyArray<Readout>,
  focused = true,
  turnItems: ReadonlyArray<unknown> = [],
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.readouts = readouts;
  harness.turnItems = turnItems;
  harness.focused = focused;
  harness.subscribed = [];
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <ReadoutDock environmentId={"env-1" as EnvironmentId} threadId={"thread-1" as ThreadId} />,
    ),
  );
  return {
    container,
    press(label: string) {
      const button = [...container.querySelectorAll("button")].find(
        (candidate) =>
          candidate.getAttribute("aria-label") === label || candidate.textContent?.includes(label),
      );
      if (!button) throw new Error(`No button for ${label}`);
      act(() => button.click());
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("folds running readouts into pills and opens their cards on a tap", () => {
  using screen = setup([TESTS]);
  expect(screen.container.textContent).toContain("Tests");
  expect(screen.container.textContent).toContain("3 / 10");
  // Stats belong to the cards, which stay closed until the viewer opens them.
  expect(screen.container.textContent).not.toContain("failed");

  screen.press("Tests");
  expect(screen.container.textContent).toContain("failed");

  screen.press("Hide readouts");
  expect(screen.container.textContent).not.toContain("failed");
});

it("renders nothing and drops the stream while the screen is hidden", () => {
  using hidden = setup([TESTS], false);
  expect(hidden.container.textContent).toBe("");
  expect(harness.subscribed.every((enabled) => !enabled)).toBe(true);
});

it("puts command readouts and the running command inside the agent's card", () => {
  const swarm: Readout = {
    id: "swarm",
    title: "Perf swarm",
    state: "running",
    detail: "Merging workstreams",
    startedAt: "2026-12-04T12:00:00.000Z",
    updatedAt: "2026-12-04T12:00:04.000Z",
    progress: { value: 3, max: 5, unit: "phases" },
  };
  const check: Readout = { ...TESTS, id: "cmd-1", title: "vp test run", kind: "command" };
  using screen = setup([swarm, check], true, [
    {
      type: "command_execution",
      input: "bun run check",
      status: "running",
      startedAt: null,
      completedAt: null,
    },
  ]);
  // Collapsed, only the agent's readout gets a pill.
  expect(screen.container.textContent).not.toContain("vp test run");

  screen.press("Perf swarm");
  const text = screen.container.textContent ?? "";
  expect(text).toContain("Merging workstreams");
  expect(text).toContain("vp test run");
  expect(text.indexOf("Perf swarm")).toBeLessThan(text.indexOf("vp test run"));
  // The running command already shows as its own readout, so no separate command row.
  expect(text).not.toContain("bun run check");
});

it("shows the command running now when it has no readout of its own", () => {
  const swarm: Readout = { ...TESTS, id: "swarm", title: "Perf swarm" };
  using screen = setup([swarm], true, [
    {
      type: "command_execution",
      input: "bun run check",
      status: "running",
      startedAt: null,
      completedAt: null,
    },
  ]);
  screen.press("Perf swarm");
  expect(screen.container.textContent).toContain("bun run check");
});
