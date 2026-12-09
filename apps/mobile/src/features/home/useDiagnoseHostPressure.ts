import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@lathe/client-runtime/errors";
import { availableScratchWorkspaceRoot } from "@lathe/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@lathe/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type HostPressure,
  type HostPressureKind,
  MessageId,
  ThreadId,
} from "@lathe/contracts";
import {
  buildHostPressureDiagnosisPrompt,
  hostPressureDiagnosisThreadTitle,
  resolveHostPressureDiagnosisModelSelection,
} from "@lathe/shared/hostPressureDiagnosis";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export interface DiagnoseHostPressureInput {
  readonly machineName: string;
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure;
}

const diagnosisInFlightAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.keepAlive),
);

export function useDiagnoseHostPressure(environmentId: EnvironmentId) {
  const config = useEnvironmentServerConfig(environmentId);
  const permitted = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const inFlightAtom = diagnosisInFlightAtom(environmentId);
  const starting = useAtomValue(inFlightAtom);

  const scratchRoot = availableScratchWorkspaceRoot("connected", config ?? undefined);
  const canDiagnose = permitted && config !== null && scratchRoot !== null;

  const diagnose = async (input: DiagnoseHostPressureInput): Promise<ThreadId | null> => {
    if (!canDiagnose || appAtomRegistry.get(inFlightAtom)) return null;
    const modelSelection = resolveHostPressureDiagnosisModelSelection(
      config.settings,
      config.providers,
    );
    if (modelSelection === null) {
      Dialog.alert(
        m(msg("Could not start investigation")),
        m(msg`No enabled coding agent is available on ${{ machine: input.machineName }}.`),
      );
      return null;
    }

    appAtomRegistry.set(inFlightAtom, true);
    const scratch = await openScratch({ environmentId, input: {} });
    if (scratch._tag === "Failure") {
      appAtomRegistry.set(inFlightAtom, false);
      if (!isAtomCommandInterrupted(scratch)) {
        Dialog.alert(
          m(msg("Could not start investigation")),
          thrownErrorMessage(squashAtomCommandFailure(scratch), m) ?? m(msg("An error occurred.")),
        );
      }
      return null;
    }

    const threadId = ThreadId.make(uuidv4());
    const messageId = MessageId.make(uuidv4());
    const title = hostPressureDiagnosisThreadTitle(input.machineName, input.kinds);
    const text = buildHostPressureDiagnosisPrompt({
      customPrompt: config.settings.hostPressureDiagnosisPrompt,
      machineName: input.machineName,
      kinds: input.kinds,
      pressure: input.pressure,
    });
    const runtimeMode = config.settings.defaultRuntimeMode;

    const launched = await startTurn({
      environmentId,
      input: {
        threadId,
        creationSource: "mobile",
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
            createdAt: new Date().toISOString(),
          },
        },
        message: {
          messageId,
          role: "user",
          text,
          attachments: [],
        },
      },
    });
    appAtomRegistry.set(inFlightAtom, false);

    if (launched._tag === "Failure") {
      if (!isAtomCommandInterrupted(launched)) {
        Dialog.alert(
          m(msg("Could not start investigation")),
          thrownErrorMessage(squashAtomCommandFailure(launched), m) ?? m(msg("An error occurred.")),
        );
      }
      return null;
    }

    return threadId;
  };

  return { canDiagnose, starting, diagnose };
}
