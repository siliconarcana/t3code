import type { EnvironmentId, Readout, ThreadId } from "@lathe/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../../test/render";
import { ReadoutDock } from "./ReadoutDock";

const readouts = vi.hoisted((): Array<Readout> => []);
vi.mock("~/state/readouts", () => ({ useThreadReadouts: () => readouts }));

const LONG_COMMAND = `bash -c '${"for i in $(seq 1 45); do echo batch; sleep 2; done; ".repeat(6)}'`;

describe("ReadoutDock", () => {
  it("stays inside the composer's width when a command is too long for one line", async () => {
    readouts.splice(
      0,
      readouts.length,
      {
        id: "smoke",
        title: "Readout smoke test",
        state: "running",
        progress: { value: 2, max: 4, unit: "steps" },
        startedAt: "2026-12-06T12:00:00.000Z",
        updatedAt: "2026-12-06T12:00:00.000Z",
      },
      {
        id: "bash",
        title: LONG_COMMAND.slice(0, 80),
        detail: LONG_COMMAND,
        state: "running",
        kind: "command",
        progress: { value: 12, max: 45 },
        startedAt: "2026-12-06T12:00:01.000Z",
        updatedAt: "2026-12-06T12:00:01.000Z",
      },
    );
    await using screen = await render(
      <div style={{ width: 360 }}>
        <ReadoutDock
          threadRef={{
            environmentId: "env-1" as EnvironmentId,
            threadId: "thread-1" as ThreadId,
          }}
          activity={{
            command: LONG_COMMAND,
            state: "running",
            startedAtMs: Date.parse("2026-12-06T12:00:01.000Z"),
            endedAtMs: null,
          }}
        />
      </div>,
    );
    const dock = screen.getByRole("region", { name: "Readouts" });
    await expect.element(dock).toBeVisible();
    for (const element of [
      dock.element(),
      ...screen.container.querySelectorAll("[data-readout-card]"),
    ]) {
      expect(element.getBoundingClientRect().width).toBeLessThanOrEqual(360);
    }
    const card = screen.container.querySelector("[data-readout-card='live']")!;
    const edge = card.getBoundingClientRect().right;
    for (const element of card.querySelectorAll("*")) {
      expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(edge);
    }
  });

  it("minimizes one readout to its header and remembers it", async () => {
    localStorage.clear();
    const startedAt = "2026-12-06T12:00:00.000Z";
    readouts.splice(
      0,
      readouts.length,
      {
        id: "wave-0",
        title: "Wave 0",
        detail: "Seeding channels",
        state: "running",
        progress: { value: 3, max: 5, unit: "steps" },
        stats: [{ label: "People", value: 4000 }],
        startedAt,
        updatedAt: startedAt,
      },
      {
        id: "wave-1",
        title: "Wave 1",
        detail: "Live work on main",
        state: "running",
        startedAt,
        updatedAt: startedAt,
      },
    );
    const threadRef = { environmentId: "env-1" as EnvironmentId, threadId: "thread-1" as ThreadId };
    const dock = <ReadoutDock threadRef={threadRef} activity={null} />;
    {
      await using screen = await render(dock);
      const wave0 = screen.getByRole("region", { name: "Wave 0" });
      const toggle = wave0.getByRole("button", { name: "Wave 0" });
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      await toggle.click();

      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      await expect.element(wave0.getByText("Seeding channels")).not.toBeInTheDocument();
      await expect.element(wave0.getByText("People")).not.toBeInTheDocument();
      await expect.element(wave0).toMatchTextContent("3 / 5");
      await expect
        .element(screen.getByRole("region", { name: "Wave 1" }).getByText("Live work on main"))
        .toBeVisible();
    }
    {
      await using screen = await render(dock);
      const wave0 = screen.getByRole("region", { name: "Wave 0" });
      const toggle = wave0.getByRole("button", { name: "Wave 0" });
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click();
      await expect.element(wave0.getByText("Seeding channels")).toBeVisible();
    }
  });
});
