import type { OrchestrationV2TurnItem } from "@lathe/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { readoutCommandActivity, shownReadoutActivity } from "./readoutActivity.ts";

const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 6, 12, 0, seconds));

const command = (
  input: string,
  fields: {
    readonly status?: OrchestrationV2TurnItem["status"];
    readonly startedAt?: number;
    readonly completedAt?: number;
    readonly exitCode?: number;
    readonly monitor?: boolean;
  } = {},
) =>
  ({
    type: "command_execution",
    input,
    status: fields.status ?? "running",
    startedAt: fields.startedAt === undefined ? null : at(fields.startedAt),
    completedAt: fields.completedAt === undefined ? null : at(fields.completedAt),
    ...(fields.exitCode === undefined ? {} : { exitCode: fields.exitCode }),
    ...(fields.monitor === undefined ? {} : { monitor: fields.monitor }),
  }) as unknown as OrchestrationV2TurnItem;

const message = { type: "assistant_message", status: "completed" } as OrchestrationV2TurnItem;

describe("readoutCommandActivity", () => {
  it("has nothing to show before the first command", () => {
    expect(readoutCommandActivity([])).toBeNull();
    expect(readoutCommandActivity([message])).toBeNull();
  });

  it("shows the running command and when it started", () => {
    expect(
      readoutCommandActivity([
        command("git status", { status: "completed", startedAt: 1, completedAt: 2, exitCode: 0 }),
        command("bun run check", { startedAt: 5 }),
        message,
      ]),
    ).toEqual({
      command: "bun run check",
      state: "running",
      startedAtMs: Date.UTC(2026, 11, 6, 12, 0, 5),
      endedAtMs: null,
    });
  });

  it("prefers a command still running over one that finished after it started", () => {
    const activity = readoutCommandActivity([
      command("vp test run", { startedAt: 1 }),
      command("ls", { status: "completed", startedAt: 2, completedAt: 3, exitCode: 0 }),
    ]);
    expect(activity?.command).toBe("vp test run");
  });

  it("says how the last command ended once nothing runs", () => {
    expect(
      readoutCommandActivity([
        command("bun run build", {
          status: "completed",
          startedAt: 1,
          completedAt: 9,
          exitCode: 2,
        }),
      ]),
    ).toMatchObject({ state: "failed", endedAtMs: Date.UTC(2026, 11, 6, 12, 0, 9) });
    expect(
      readoutCommandActivity([command("ls", { status: "completed", exitCode: 0 })])?.state,
    ).toBe("succeeded");
    expect(readoutCommandActivity([command("ls", { status: "interrupted" })])?.state).toBe(
      "failed",
    );
  });

  it("leaves out monitors, which run for the whole turn", () => {
    expect(readoutCommandActivity([command("tail -f log", { monitor: true })])).toBeNull();
  });
});

describe("shownReadoutActivity", () => {
  const running = {
    command: "lathe readout run -- vp test",
    state: "running",
    startedAtMs: 0,
    endedAtMs: null,
  } as const;

  it("leaves a running command to the command readout nested in the card", () => {
    expect(shownReadoutActivity(running, 1)).toBeNull();
    expect(shownReadoutActivity(running, 0)).toBe(running);
  });

  it("keeps the last finished command beside nested readouts", () => {
    const finished = { ...running, state: "succeeded", endedAtMs: 5 } as const;
    expect(shownReadoutActivity(finished, 1)).toBe(finished);
    expect(shownReadoutActivity(null, 0)).toBeNull();
  });
});
