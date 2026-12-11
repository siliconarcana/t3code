import { describe, expect, it } from "vite-plus/test";

import {
  LATHE_MCP_TOOL_NAMES,
  resolveLatheMcpSummaryAction,
  resolveLatheMcpToolPresentation,
} from "./latheMcpToolPresentation.ts";

describe("resolveLatheMcpToolPresentation", () => {
  it("recognizes every Lathe tool across provider prefixes and completion suffixes", () => {
    for (const tool of LATHE_MCP_TOOL_NAMES) {
      const presentation = resolveLatheMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__lathe__",
        "mcp__lathe__",
        "mcp__t3code__",
        "Lathe.",
        "t3code.",
        "lathe-direct.",
        "mcp__lathe_direct__",
        "lathe/",
        "t3code:",
        "mcp_lathe_",
        "Lathe ",
        "lathe · ",
      ]) {
        expect(resolveLatheMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveLatheMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveLatheMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveLatheMcpSummaryAction("mcp__lathe__lathe_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveLatheMcpSummaryAction("lathe_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveLatheMcpSummaryAction("lathe_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveLatheMcpSummaryAction("lathe_thread_configure", {})).toBe("thread-configuration");
    expect(resolveLatheMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveLatheMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
