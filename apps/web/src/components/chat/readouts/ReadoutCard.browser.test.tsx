import type { Readout } from "@lathe/contracts";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../../test/render";
import { ReadoutCard } from "./ReadoutCard";

const tests: Readout = {
  id: "tests",
  title: "Tests",
  state: "running",
  detail: "vp test run apps/web",
  progress: { value: 1005, max: 2010, unit: "tests" },
  stats: [
    { label: "passed", value: 1270, tone: "success" },
    { label: "failed", value: 14, tone: "error" },
  ],
  bars: { values: [1, 4, 9, 3], from: "0 ms", to: "2 s" },
  startedAt: "2026-12-04T12:00:00.000Z",
  updatedAt: "2026-12-04T12:01:12.000Z",
};

describe("ReadoutCard", () => {
  it("renders a live readout's numbers, bar and toned stats", async () => {
    await using screen = await render(
      <ReadoutCard variant="live" readout={tests} environmentId={null} />,
    );
    const card = screen.getByRole("region", { name: "Tests" });
    await expect.element(card).toMatchTextContent("1,005 / 2,010 tests");
    await expect.element(card).toMatchTextContent("vp test run apps/web");
    const fill = screen.container.querySelector<HTMLElement>("[data-readout-fill]");
    expect(fill?.style.transform).toBe("scaleX(0.5)");
    await expect
      .element(screen.getByText("14", { exact: true }))
      .toHaveClass("text-destructive-foreground");
    await expect
      .element(screen.getByText("1,270", { exact: true }))
      .toHaveClass("text-success-foreground");
    await expect.element(screen.getByText("2 s")).toBeVisible();
  });

  it("gives the detail its own line and ticks the elapsed time apart from the status", async () => {
    await using screen = await render(
      <ReadoutCard variant="live" readout={tests} environmentId={null} />,
    );
    const detail = screen.container.querySelector<HTMLElement>("[data-readout-detail]");
    expect(detail?.textContent).toBe("vp test run apps/web");
    expect(detail?.closest("[data-readout-header]")).toBeNull();
    // Last updated long before the test runs, so the status says how stale it is.
    await expect
      .element(screen.container.querySelector<HTMLElement>("[data-readout-status]")!)
      .toMatchTextContent(/^updated .+ ago$/);
    expect(
      screen.container.querySelector("[data-readout-elapsed]")?.textContent?.length,
    ).toBeGreaterThan(0);
  });

  it("draws a short count of phases as steps, the current one marked", async () => {
    await using screen = await render(
      <ReadoutCard
        variant="live"
        readout={{ ...tests, progress: { value: 3, max: 5, unit: "phases" }, bars: undefined }}
        environmentId={null}
      />,
    );
    const steps = [...screen.container.querySelectorAll<HTMLElement>("[data-readout-step]")];
    expect(steps.map((step) => step.dataset.readoutStep)).toEqual([
      "done",
      "done",
      "done",
      "current",
      "todo",
    ]);
    expect(screen.container.querySelector("[data-readout-fill]")).toBeNull();
  });

  it("shows the command running now and the command readouts inside the agent's card", async () => {
    await using screen = await render(
      <ReadoutCard
        variant="live"
        readout={{ ...tests, id: "swarm", title: "Perf swarm", bars: undefined }}
        environmentId={null}
        activity={{
          command: "bun run check",
          state: "running",
          startedAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
          endedAtMs: null,
        }}
        commands={[
          {
            id: "cmd-1",
            title: "vp test run",
            state: "running",
            kind: "command",
            progress: { value: 812, max: 1757, unit: "tests" },
            startedAt: "2026-12-04T12:00:00.000Z",
            updatedAt: "2026-12-04T12:00:00.000Z",
          },
        ]}
      />,
    );
    const card = screen.getByRole("region", { name: "Perf swarm" });
    await expect
      .element(screen.container.querySelector<HTMLElement>("[data-readout-activity]")!)
      .toMatchTextContent(/bun run check/);
    await expect
      .element(card.getByRole("region", { name: "vp test run" }))
      .toMatchTextContent(/812 \/ 1,757 tests/);
  });

  it("freezes a failed readout with its badge and summary", async () => {
    await using screen = await render(
      <ReadoutCard
        variant="settled"
        readout={{ ...tests, state: "failed", updatedAt: "2026-12-04T12:01:52.000Z" }}
      />,
    );
    await expect.element(screen.getByRole("img", { name: "Failed" })).toBeVisible();
    await expect
      .element(screen.getByRole("region", { name: "Tests" }))
      .toMatchTextContent("1,005 / 2,010 tests · 1m 52s · 8.97 tests/s · vp test run apps/web");
    expect(screen.container.querySelector("[data-readout-fill]")).toBeNull();
  });
});
