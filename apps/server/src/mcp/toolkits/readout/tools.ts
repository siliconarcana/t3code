import {
  OrchestratorMcpFailure,
  READOUT_MAX_RUNNING_PER_THREAD,
  ReadoutState,
  ReadoutUpdate,
} from "@lathe/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ReadoutHub from "../../../fork/readout/ReadoutHub.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const READOUT_TOOL_NAME = "readout";

// Fork: readouts. Affects only the caller's thread, so read-only sandboxes and plan mode may use it.
const ReadoutTool = Tool.make(READOUT_TOOL_NAME, {
  description: `Show live progress for long or multi-step work (test runs, builds, migrations, batches) in a card pinned above the user's composer. Call again with the same id and only the fields that changed. Send progress as value and max; the rate and time left are computed for you. Set state to done or failed when the work ends, and the card settles into the thread. A readout still running when your turn ends stops, unless the turn ends waiting on work that will wake you, such as a pull request watch with checks running. Then it stays live, and you keep updating the same id when woken. At most ${READOUT_MAX_RUNNING_PER_THREAD} run at once. Skip it for a single quick step.`,
  parameters: ReadoutUpdate,
  success: Schema.Struct({ id: Schema.String, state: ReadoutState }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ReadoutHub.ReadoutHub,
  ],
})
  .annotate(Tool.Title, "Show live progress")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ReadoutToolkit = Toolkit.make(ReadoutTool);
