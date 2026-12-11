import { CALM_HOST_PRESSURE, EnvironmentId, type HostPressure, ThreadId } from "@lathe/contracts";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = { readonly environment: { readonly label: string }; hostPressure: HostPressure };
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  listeners: new Set<() => void>(),
  disconnected: new Set<string>(),
  presentationsAtom: Symbol("presentationsAtom"),
  canDiagnose: false,
  diagnoseCalls: [] as Array<{
    readonly environmentId: string;
    readonly machineName: string;
    readonly kinds: ReadonlyArray<string>;
    readonly pressure: HostPressure;
  }>,
  hostPressureAtom: Symbol("hostPressureAtom"),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
  environmentHostPressureAtom: state.hostPressureAtom,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) => {
      if (atom === state.presentationsAtom) {
        return new Map(
          [...state.configs.keys()].map((id) => [
            id,
            { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
          ]),
        );
      }
      if (atom === state.hostPressureAtom) {
        return new Map([...state.configs].map(([id, config]) => [id, config.hostPressure]));
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest);
    },
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.configs,
    ),
  useThreadShell: () => null,
}));
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));
vi.mock("./useDiagnoseHostPressure", () => ({
  useDiagnoseHostPressure: (environmentId: string) => ({
    canDiagnose: state.canDiagnose,
    starting: false,
    diagnose: async (input: {
      readonly machineName: string;
      readonly kinds: ReadonlyArray<string>;
      readonly pressure: HostPressure;
    }) => {
      state.diagnoseCalls.push({ environmentId, ...input });
      return true;
    },
  }),
}));

function setup(
  machines: Record<string, Partial<HostPressure>>,
  disconnected: string[] = [],
  options: { readonly canDiagnose?: boolean } = {},
) {
  state.disconnected = new Set(disconnected);
  state.canDiagnose = options.canDiagnose ?? false;
  state.diagnoseCalls = [];
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
  for (const listener of state.listeners) listener();
}

describe("SidebarHostPressureWarning", () => {
  it("names the machine when only one of several is strained", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.querySelectorAll("[data-host-pressure]")).toHaveLength(1);
    expect(screen.container.textContent).toBe("cups is low on memory");
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(<SidebarHostPressureWarning />);
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    const untilClear = await vi.waitFor(() => {
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Until it clears",
      );
      expect(button).toBeDefined();
      return button!;
    });
    await act(() => untilClear.click());
    expect(screen.container.textContent).toBe("");

    await act(() => {
      setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    });
    expect(screen.container.textContent).toBe("cups is overloaded");
    expect(document.querySelector('[data-slot="popover-popup"]')).toBeNull();
  });

  it("launches an investigation thread for the strained machine from the warning popover", async () => {
    setup({ zeus: { cpu: "severe" } }, [], { canDiagnose: true });
    await using screen = await render(<SidebarHostPressureWarning />);
    await userEvent.click(screen.getByRole("button", { name: "zeus is overloaded" }));
    const investigate = page.getByRole("button", { name: "Investigate" });
    await expect.element(investigate).toBeVisible();
    await userEvent.click(investigate);

    await vi.waitFor(() => expect(state.diagnoseCalls).toHaveLength(1));
    expect(state.diagnoseCalls[0]).toMatchObject({
      environmentId: "zeus",
      machineName: "zeus",
      kinds: ["cpu"],
    });
  });

  it("offers per-machine investigation buttons when multiple machines are strained", async () => {
    setup({ cups: { memory: "severe" }, zeus: { disk: "severe", diskFreeBytes: 1_000_000 } }, [], {
      canDiagnose: true,
    });
    await using screen = await render(<SidebarHostPressureWarning />);
    await userEvent.click(screen.getByRole("button", { name: "2 machines need attention" }));
    const investigateZeus = page.getByRole("button", { name: "Investigate zeus" });
    await expect.element(investigateZeus).toBeVisible();
    await userEvent.click(investigateZeus);

    await vi.waitFor(() => expect(state.diagnoseCalls).toHaveLength(1));
    expect(state.diagnoseCalls[0]).toMatchObject({
      environmentId: "zeus",
      machineName: "zeus",
      kinds: ["disk"],
    });
  });
});
