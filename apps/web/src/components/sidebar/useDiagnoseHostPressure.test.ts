import type { AtomCommandResult } from "@lathe/client-runtime/state/runtime";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@lathe/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  type DiagnosisStartTurnInput,
  launchHostPressureDiagnosis,
} from "./useDiagnoseHostPressure";

function makeProvider(instanceId: string, driver: string, model: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: model, name: model, isCustom: false, isDefault: true, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
}

describe("launchHostPressureDiagnosis", () => {
  it("routes Scratch creation and turn launch to the target environment with configured model, prompt, and runtime mode", async () => {
    const zeusId = EnvironmentId.make("zeus");
    const cupsId = EnvironmentId.make("cups");
    const scratchByEnv = new Map<EnvironmentId, ProjectId>([
      [zeusId, ProjectId.make("scratch-zeus")],
      [cupsId, ProjectId.make("scratch-cups")],
    ]);
    const launchedByEnv: Array<{
      readonly env: EnvironmentId;
      readonly input: DiagnosisStartTurnInput;
    }> = [];
    const started: Array<{ readonly env: EnvironmentId; readonly threadId: ThreadId }> = [];
    const inFlight = new Map<EnvironmentId, boolean>();
    const agentThread = ThreadId.make("heavy-thread");

    const run = (env: EnvironmentId) =>
      launchHostPressureDiagnosis({
        environmentId: env,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          defaultRuntimeMode: "auto-accept-edits",
          providerInstances: {
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
            },
          },
          hostPressureDiagnosisModelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "high" }],
          },
          hostPressureDiagnosisPrompt: "Inspect vitest workers and wait for approval.",
        },
        providers: [makeProvider("antigravity", "antigravity", "gemini-4-neon")],
        creationSource: "web",
        input: {
          machineName: env,
          kinds: ["cpu"],
          pressure: {
            ...CALM_HOST_PRESSURE,
            cpu: "severe",
            heaviestAgents: [
              { threadId: agentThread, agent: "codex", memoryBytes: 2 * 1024 ** 3, cpuCores: 6 },
            ],
          },
        },
        isInFlight: () => inFlight.get(env) === true,
        setInFlight: (value) => void inFlight.set(env, value),
        openScratch: async () => AsyncResult.success({ id: scratchByEnv.get(env)! }),
        startTurn: async (input) => {
          launchedByEnv.push({ env, input });
          return AsyncResult.success({});
        },
        allocateThreadId: () => ThreadId.make(`diag-${env}`),
        allocateMessageId: () => MessageId.make(`msg-${env}`),
        nowIso: () => "2026-12-09T12:00:00.000Z",
        onStarted: (threadId) => void started.push({ env, threadId }),
        onFailure: vi.fn(),
      });

    const zeusThread = await run(zeusId);
    const cupsThread = await run(cupsId);

    expect(zeusThread).toBe(ThreadId.make("diag-zeus"));
    expect(cupsThread).toBe(ThreadId.make("diag-cups"));
    expect(started).toEqual([
      { env: zeusId, threadId: ThreadId.make("diag-zeus") },
      { env: cupsId, threadId: ThreadId.make("diag-cups") },
    ]);
    expect(launchedByEnv).toHaveLength(2);
    expect(launchedByEnv[0]!.env).toBe(zeusId);
    expect(launchedByEnv[0]!.input.bootstrap?.createThread).toEqual({
      projectId: ProjectId.make("scratch-zeus"),
      title: "Diagnose overload on zeus",
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      },
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-12-09T12:00:00.000Z",
    });
    expect(launchedByEnv[0]!.input.message.text).toContain(
      "Inspect vitest workers and wait for approval.",
    );
    expect(launchedByEnv[0]!.input.message.text).toContain(
      "codex (2 GB, 6 cores, thread heavy-thread)",
    );
    expect(launchedByEnv[1]!.input.bootstrap?.createThread?.projectId).toBe(
      ProjectId.make("scratch-cups"),
    );
  });

  it("blocks duplicate in-flight launches on the same machine while allowing another machine", async () => {
    const zeusId = EnvironmentId.make("zeus");
    const cupsId = EnvironmentId.make("cups");
    const inFlight = new Map<EnvironmentId, boolean>();
    let resolveZeusScratch!: (
      result: AtomCommandResult<{ readonly id: ProjectId }, unknown>,
    ) => void;
    const openScratchZeus = vi.fn(
      () =>
        new Promise<AtomCommandResult<{ readonly id: ProjectId }, unknown>>((resolve) => {
          resolveZeusScratch = resolve;
        }),
    );
    const startTurn = vi.fn(async () => AsyncResult.success({}));

    const base = (env: EnvironmentId, openScratch: typeof openScratchZeus) => ({
      environmentId: env,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [makeProvider("codex", "codex", "gpt-6.2-sol")],
      creationSource: "web" as const,
      input: {
        machineName: env,
        kinds: ["memory" as const],
        pressure: { ...CALM_HOST_PRESSURE, memory: "severe" as const },
      },
      isInFlight: () => inFlight.get(env) === true,
      setInFlight: (value: boolean) => void inFlight.set(env, value),
      openScratch,
      startTurn,
      allocateThreadId: () => ThreadId.make(`diag-${env}`),
      allocateMessageId: () => MessageId.make(`msg-${env}`),
      nowIso: () => "2026-12-09T12:00:00.000Z",
      onStarted: vi.fn(),
      onFailure: vi.fn(),
    });

    const firstZeus = launchHostPressureDiagnosis(base(zeusId, openScratchZeus));
    const duplicateZeus = await launchHostPressureDiagnosis(base(zeusId, openScratchZeus));
    expect(duplicateZeus).toBeNull();
    expect(openScratchZeus).toHaveBeenCalledTimes(1);

    // Another machine can still launch concurrently.
    const cupsResult = await launchHostPressureDiagnosis(
      base(
        cupsId,
        vi.fn(async () => AsyncResult.success({ id: ProjectId.make("sc-cups") })),
      ),
    );
    expect(cupsResult).toBe(ThreadId.make("diag-cups"));

    resolveZeusScratch(AsyncResult.success({ id: ProjectId.make("sc-zeus") }));
    expect(await firstZeus).toBe(ThreadId.make("diag-zeus"));
    expect(inFlight.get(zeusId)).toBe(false);
    expect(startTurn).toHaveBeenCalledTimes(2);
  });

  it("clears in-flight state and reports failure when Scratch fails", async () => {
    const zeusId = EnvironmentId.make("zeus");
    let inFlight = false;
    const onFailure = vi.fn();

    const result = await launchHostPressureDiagnosis({
      environmentId: zeusId,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [makeProvider("codex", "codex", "gpt-6.2-sol")],
      creationSource: "web",
      input: {
        machineName: "zeus",
        kinds: ["disk"],
        pressure: { ...CALM_HOST_PRESSURE, disk: "severe", diskFreeBytes: 1_000_000 },
      },
      isInFlight: () => inFlight,
      setInFlight: (value) => {
        inFlight = value;
      },
      openScratch: async () => AsyncResult.fail(new Error("disk full")),
      startTurn: vi.fn(),
      allocateThreadId: () => ThreadId.make("diag-1"),
      allocateMessageId: () => MessageId.make("msg-1"),
      nowIso: () => "2026-12-09T12:00:00.000Z",
      onStarted: vi.fn(),
      onFailure,
    });

    expect(result).toBeNull();
    expect(inFlight).toBe(false);
    expect(onFailure).toHaveBeenCalledOnce();
  });
});
