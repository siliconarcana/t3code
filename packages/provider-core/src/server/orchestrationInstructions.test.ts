import { assert, describe, it } from "@effect/vitest";

import {
  LATHE_BROWSER_TOOL_INSTRUCTIONS,
  LATHE_DEVICE_TOOL_INSTRUCTIONS,
  LATHE_ORCHESTRATION_INSTRUCTIONS,
  latheAcpPromptWithInstructions,
  latheOrchestrationPrompt,
  latheOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Lathe device instructions", () => {
  it.each([
    ["device", "## Lathe devices"],
    ["browser", "## Lathe browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        latheOrchestrationPrompt({
          prompt: "Check the login screen.",
          hasLatheMcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device" ? LATHE_DEVICE_TOOL_INSTRUCTIONS : LATHE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        latheOrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(latheOrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(latheOrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, LATHE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      latheOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasLatheMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), LATHE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasLatheMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = latheAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = latheAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Lathe browser"), hasBrowserTools);
      assert.equal(
        latheAcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        latheAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Lathe browser",
      );
    }
    assert.include(withDevices, LATHE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      latheAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(latheAcpPromptWithInstructions({ prompt: "Hi.", state }), "## Lathe devices");
    const withProxy = latheAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(latheAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
