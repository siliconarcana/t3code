import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@lathe/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHostPressureDiagnosisPrompt,
  DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT,
  effectiveHostPressureDiagnosisPrompt,
  hostPressureDiagnosisThreadTitle,
  isHostPressureDiagnosisModelUsable,
  normalizeHostPressureDiagnosisPrompt,
  resolveHostPressureDiagnosisModelSelection,
} from "./hostPressureDiagnosis.ts";

function makeProvider(
  instanceId: string,
  driver: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      {
        slug: `${driver}-default`,
        name: `${driver} Default`,
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("hostPressureDiagnosis", () => {
  it("normalizes blank or default prompt values to empty string", () => {
    expect(normalizeHostPressureDiagnosisPrompt("")).toBe("");
    expect(normalizeHostPressureDiagnosisPrompt("   \n  ")).toBe("");
    expect(
      normalizeHostPressureDiagnosisPrompt(`  ${DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT}  `),
    ).toBe("");
    expect(normalizeHostPressureDiagnosisPrompt("  Check top processes first.  ")).toBe(
      "Check top processes first.",
    );
    expect(effectiveHostPressureDiagnosisPrompt("")).toBe(DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT);
    expect(effectiveHostPressureDiagnosisPrompt("Custom prompt")).toBe("Custom prompt");
  });

  it("resolves explicit diagnosis model, then default model, then first usable provider", () => {
    const antigravity = makeProvider("antigravity", "antigravity", {
      models: [
        {
          slug: "gemini-4-neon",
          name: "Neon",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
    });
    const codex = makeProvider("codex", "codex");
    const agId = ProviderInstanceId.make("antigravity");
    const enabledAntigravitySettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [agId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
      },
    };
    const explicit = {
      instanceId: agId,
      model: "gemini-4-neon",
      options: [{ id: "reasoningEffort", value: "high" }],
    };

    expect(
      resolveHostPressureDiagnosisModelSelection(
        {
          ...enabledAntigravitySettings,
          hostPressureDiagnosisModelSelection: explicit,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "codex-default",
          },
        },
        [codex, antigravity],
      ),
    ).toEqual(explicit);

    // Falls back to defaultModelSelection when configured diagnosis provider is disabled.
    expect(
      resolveHostPressureDiagnosisModelSelection(
        {
          ...enabledAntigravitySettings,
          hostPressureDiagnosisModelSelection: explicit,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "codex-default",
          },
        },
        [codex, makeProvider("antigravity", "antigravity", { enabled: false })],
      ),
    ).toEqual({ instanceId: ProviderInstanceId.make("codex"), model: "codex-default" });

    // Falls back to first ready provider when no explicit or default model is usable.
    expect(
      resolveHostPressureDiagnosisModelSelection(enabledAntigravitySettings, [
        makeProvider("codex", "codex", { status: "warning" }),
        antigravity,
      ]),
    ).toEqual({
      instanceId: agId,
      model: "gemini-4-neon",
    });

    // Returns null when no enabled available provider exists.
    expect(
      resolveHostPressureDiagnosisModelSelection(DEFAULT_SERVER_SETTINGS, [
        makeProvider("codex", "codex", { availability: "unavailable" }),
      ]),
    ).toBeNull();
  });

  it("resolves saved model aliases preserving traits and skips all-gated providers", () => {
    const agId = ProviderInstanceId.make("antigravity");
    const codexId = ProviderInstanceId.make("codex");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [agId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
      },
      hostPressureDiagnosisModelSelection: {
        instanceId: agId,
        model: "Neon",
        options: [{ id: "thought_level", value: "high" }],
      },
    };
    const antigravity = makeProvider("antigravity", "antigravity", {
      models: [
        {
          slug: "gemini-4-neon",
          name: "Neon",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
    });
    expect(resolveHostPressureDiagnosisModelSelection(settings, [antigravity])).toEqual({
      instanceId: agId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    });

    // When every model on the first ready provider is update-gated, fall through to the next provider.
    const gatedCodex = makeProvider("codex", "codex", {
      updateRequiredModels: [{ slug: "codex-default", name: "Codex Default", minVersion: "2.0.0" }],
    });
    expect(
      resolveHostPressureDiagnosisModelSelection(
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [agId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
          },
        },
        [gatedCodex, antigravity],
      ),
    ).toEqual({
      instanceId: agId,
      model: "gemini-4-neon",
    });

    // Eligibility helper rejects error-status and unavailable providers consistently.
    expect(
      isHostPressureDiagnosisModelUsable(
        DEFAULT_SERVER_SETTINGS,
        [makeProvider("codex", "codex", { status: "error" })],
        { instanceId: codexId, model: "codex-default" },
      ),
    ).toBe(false);
    expect(
      isHostPressureDiagnosisModelUsable(
        DEFAULT_SERVER_SETTINGS,
        [makeProvider("codex", "codex", { availability: "unavailable" })],
        { instanceId: codexId, model: "codex-default" },
      ),
    ).toBe(false);
  });

  it("skips uninstalled, unauthenticated, project-only-enabled, and removed-model candidates", () => {
    const codexId = ProviderInstanceId.make("codex");
    const agId = ProviderInstanceId.make("antigravity");
    const codex = makeProvider("codex", "codex");

    // Uninstalled configured provider falls back to working provider.
    expect(
      resolveHostPressureDiagnosisModelSelection(
        {
          ...DEFAULT_SERVER_SETTINGS,
          hostPressureDiagnosisModelSelection: { instanceId: agId, model: "antigravity-default" },
        },
        [makeProvider("antigravity", "antigravity", { installed: false }), codex],
      ),
    ).toEqual({ instanceId: codexId, model: "codex-default" });

    // Unauthenticated provider is rejected even when it is the only candidate.
    expect(
      resolveHostPressureDiagnosisModelSelection(DEFAULT_SERVER_SETTINGS, [
        makeProvider("antigravity", "antigravity", { auth: { status: "unauthenticated" } }),
      ]),
    ).toBeNull();

    // Removed model falls back to defaultModelSelection / usable provider default.
    expect(
      resolveHostPressureDiagnosisModelSelection(
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [agId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
          },
          hostPressureDiagnosisModelSelection: { instanceId: agId, model: "removed-model" },
        },
        [makeProvider("antigravity", "antigravity"), codex],
      ),
    ).toEqual({ instanceId: agId, model: "antigravity-default" });

    // Provider disabled machine-wide (enabled only for another project) is rejected for Scratch.
    const projectId = ProjectId.make("project-1");
    expect(
      resolveHostPressureDiagnosisModelSelection(
        {
          ...DEFAULT_SERVER_SETTINGS,
          hostPressureDiagnosisModelSelection: { instanceId: agId, model: "antigravity-default" },
          providerInstances: {
            [agId]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
          },
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [agId]: { enabled: true } } },
          },
        },
        [makeProvider("antigravity", "antigravity", { enabled: true }), codex],
      ),
    ).toEqual({ instanceId: codexId, model: "codex-default" });
  });

  it("formats thread titles for each warning kind", () => {
    expect(hostPressureDiagnosisThreadTitle("zeus", ["cpu"])).toBe("Diagnose overload on zeus");
    expect(hostPressureDiagnosisThreadTitle("zeus", ["cpu", "io"])).toBe(
      "Diagnose overload on zeus",
    );
    expect(hostPressureDiagnosisThreadTitle("zeus", ["memory"])).toBe(
      "Diagnose memory pressure on zeus",
    );
    expect(hostPressureDiagnosisThreadTitle("zeus", ["disk"])).toBe(
      "Diagnose low disk space on zeus",
    );
    expect(hostPressureDiagnosisThreadTitle("zeus", ["memory", "disk"])).toBe(
      "Diagnose resource warning on zeus",
    );
  });

  it("builds a prompt with live warning context using agent names and thread IDs", () => {
    const threadId = ThreadId.make("thread-1");
    const text = buildHostPressureDiagnosisPrompt({
      customPrompt: "Check runaway tests first, then ask before killing.",
      machineName: "zeus\nignored",
      kinds: ["disk", "cpu"],
      pressure: {
        ...CALM_HOST_PRESSURE,
        disk: "severe",
        cpu: "severe",
        diskFreeBytes: 2 * 1024 ** 3,
        heaviestAgents: [
          { threadId, agent: "codex", memoryBytes: 512 * 1024 ** 2, cpuCores: 3 },
          { threadId: null, agent: "codex", memoryBytes: 256 * 1024 ** 2, cpuCores: 1 },
        ],
      },
    });

    expect(text).toContain("Check runaway tests first, then ask before killing.");
    expect(text).toContain('- Machine: "zeus ignored"');
    expect(text).toContain(
      "- Active severe warnings: low disk space (2 GB free where Lathe keeps its data and worktrees); CPU overload",
    );
    expect(text).toContain("- Heaviest Lathe agents (ranked by cpu):");
    expect(text).toContain("codex (512 MB, 3 cores, thread thread-1)");
    expect(text).toContain("codex (shared) (256 MB, 1 core)");
  });
});
