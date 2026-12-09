import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@lathe/client-runtime/environment";
import { thrownErrorMessage } from "@lathe/client-runtime/errors";
import { availableScratchWorkspaceRoot } from "@lathe/client-runtime/operations/projects";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@lathe/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type HostPressure,
  type HostPressureKind,
  type MessageId,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@lathe/contracts";
import {
  buildHostPressureDiagnosisPrompt,
  hostPressureDiagnosisThreadTitle,
  resolveHostPressureDiagnosisModelSelection,
} from "@lathe/shared/hostPressureDiagnosis";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { newMessageId, newThreadId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";

export interface DiagnoseHostPressureInput {
  readonly machineName: string;
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure;
}

const diagnosisInFlightAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.keepAlive),
);

function reportDiagnosisFailure(title: string, description: string) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description,
    }),
  );
}

export type DiagnosisStartTurnInput = Parameters<
  typeof threadEnvironment.startTurn.run
>[1]["input"];

export interface LaunchHostPressureDiagnosisDeps {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly creationSource: "web" | "mobile";
  readonly input: DiagnoseHostPressureInput;
  readonly isInFlight: () => boolean;
  readonly setInFlight: (value: boolean) => void;
  readonly openScratch: () => Promise<AtomCommandResult<{ readonly id: ProjectId }, unknown>>;
  readonly startTurn: (
    input: DiagnosisStartTurnInput,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly allocateThreadId: () => ThreadId;
  readonly allocateMessageId: () => MessageId;
  readonly nowIso: () => string;
  readonly onStarted: (threadId: ThreadId) => void;
  readonly onFailure: (title: string, description: string) => void;
}

/**
 * Coordinates one host-pressure investigation launch per environment, enforcing in-flight
 * deduplication across popover unmounts and layout switches.
 */
export async function launchHostPressureDiagnosis(
  deps: LaunchHostPressureDiagnosisDeps,
): Promise<ThreadId | null> {
  if (deps.isInFlight()) return null;
  const modelSelection = resolveHostPressureDiagnosisModelSelection(deps.settings, deps.providers);
  if (modelSelection === null) {
    deps.onFailure(
      m(msg("Could not start investigation")),
      m(msg`No enabled coding agent is available on ${{ machine: deps.input.machineName }}.`),
    );
    return null;
  }

  deps.setInFlight(true);
  const scratch = await deps.openScratch();
  if (scratch._tag === "Failure") {
    deps.setInFlight(false);
    if (!isAtomCommandInterrupted(scratch)) {
      deps.onFailure(
        m(msg("Could not start investigation")),
        thrownErrorMessage(squashAtomCommandFailure(scratch), m) ?? m(msg("An error occurred.")),
      );
    }
    return null;
  }

  const threadId = deps.allocateThreadId();
  const messageId = deps.allocateMessageId();
  const title = hostPressureDiagnosisThreadTitle(deps.input.machineName, deps.input.kinds);
  const text = buildHostPressureDiagnosisPrompt({
    customPrompt: deps.settings.hostPressureDiagnosisPrompt,
    machineName: deps.input.machineName,
    kinds: deps.input.kinds,
    pressure: deps.input.pressure,
  });
  const runtimeMode = deps.settings.defaultRuntimeMode;

  const launched = await deps.startTurn({
    threadId,
    creationSource: deps.creationSource,
    modelSelection,
    runtimeMode,
    interactionMode: "default",
    bootstrap: {
      createThread: {
        projectId: scratch.value.id,
        title,
        modelSelection,
        runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: deps.nowIso(),
      },
    },
    message: {
      messageId,
      role: "user",
      text,
      attachments: [],
    },
  });
  deps.setInFlight(false);

  if (launched._tag === "Failure") {
    if (!isAtomCommandInterrupted(launched)) {
      deps.onFailure(
        m(msg("Could not start investigation")),
        thrownErrorMessage(squashAtomCommandFailure(launched), m) ?? m(msg("An error occurred.")),
      );
    }
    return null;
  }

  deps.onStarted(threadId);
  return threadId;
}

/**
 * Launches a top-level scratch thread on a strained machine to diagnose a host pressure warning
 * using that machine's configured diagnosis model and prompt.
 */
export function useDiagnoseHostPressure(environmentId: EnvironmentId) {
  const navigate = useNavigate();
  const config = useServerConfigs().get(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const permitted = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const inFlightAtom = diagnosisInFlightAtom(environmentId);
  const starting = useAtomValue(inFlightAtom);

  const scratchRoot = availableScratchWorkspaceRoot("connected", config);
  const canDiagnose = permitted && config !== undefined && scratchRoot !== null;

  const diagnose = async (input: DiagnoseHostPressureInput): Promise<boolean> => {
    if (!canDiagnose) return false;
    const threadId = await launchHostPressureDiagnosis({
      environmentId,
      settings: config.settings,
      providers,
      creationSource: "web",
      input,
      isInFlight: () => appAtomRegistry.get(inFlightAtom),
      setInFlight: (value) => appAtomRegistry.set(inFlightAtom, value),
      openScratch: () => openScratch({ environmentId, input: {} }),
      startTurn: (turnInput) => startTurn({ environmentId, input: turnInput }),
      allocateThreadId: newThreadId,
      allocateMessageId: newMessageId,
      nowIso: () => new Date().toISOString(),
      onStarted: (startedThreadId) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, startedThreadId)),
        }),
      onFailure: reportDiagnosisFailure,
    });
    return threadId !== null;
  };

  return { canDiagnose, starting, diagnose };
}
