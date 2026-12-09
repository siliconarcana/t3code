import { AuthOrchestrationOperateScope, type ProviderInstanceId } from "@lathe/contracts";
import { createModelSelection, pickModelSelection } from "@lathe/shared/model";
import {
  DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT,
  isHostPressureDiagnosisModelUsable,
  normalizeHostPressureDiagnosisPrompt,
} from "@lathe/shared/hostPressureDiagnosis";
import { T, useGT, useMessages } from "gt-react";
import { useRef } from "react";

import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function HostPressureDiagnosisSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { scope, target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const mixedModel = useScopedSettingsMixed(["hostPressureDiagnosisModelSelection"]);
  const mixedPrompt = useScopedSettingsMixed(["hostPressureDiagnosisPrompt"]);
  const promptEdited = useRef(false);

  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const presentation = resolveDefaultModelSettingsPresentation(
    { entries, providers, settings, projectId: null },
    m,
  );
  const configuredSelection = settings.hostPressureDiagnosisModelSelection;
  const activeSelection = configuredSelection ?? presentation.selection;
  const activeEntry = entries.find((entry) => entry.instanceId === activeSelection?.instanceId);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    activeSelection?.instanceId,
    activeSelection?.model,
  );
  const baseModelDisabledReason = useScopedModelDisabledReason(settings, entries);
  const diagnosisModelDisabledReason = (
    instanceId: ProviderInstanceId,
    model: string,
  ): string | null => {
    const baseReason = baseModelDisabledReason(instanceId, model);
    if (baseReason !== null) return baseReason;
    for (const environment of connectedEnvironments) {
      const envSettings = environment.serverConfig?.settings;
      if (!envSettings) continue;
      const envProviders =
        providersByEnvironment.get(environment.environmentId) ?? EMPTY_SERVER_PROVIDERS;
      if (!isHostPressureDiagnosisModelUsable(envSettings, envProviders, { instanceId, model })) {
        return connectedEnvironments.length > 1
          ? gt`Unavailable on ${{ environment: environment.label }}`
          : gt`Unavailable on this environment`;
      }
    }
    return null;
  };
  const operableEnvironmentIds = useEnvironmentsWithScope(
    connectedEnvironments,
    AuthOrchestrationOperateScope,
  );
  const canEditPrompt =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((environment) =>
      operableEnvironmentIds.has(environment.environmentId),
    );

  if (isProjectScope) return null;
  const hasServerTargets = connectedEnvironments.length > 0;
  const scopeKey = targets
    .map((candidate) => `${candidate.environmentId}:${candidate.projectId}`)
    .join(",");

  return (
    <SettingsSection id="resource-warnings" title={gt`Resource warnings`}>
      <SettingsRow
        serverScoped
        settingKeys={["hostPressureDiagnosisModelSelection"]}
        mixed={mixedModel}
        {...setting("host-pressure-diagnosis-model")}
        description={gt`Provider, model, and effort used when starting an investigation thread from a resource warning. Default follows this environment's default model.`}
        resetAction={
          mixedModel || configuredSelection !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset warning investigation model to default`}
              onClick={() => updateSettings({ hostPressureDiagnosisModelSelection: null })}
            />
          ) : null
        }
        control={
          !hasServerTargets ? (
            <span className="text-sm text-muted-foreground">
              <T>Connect an environment to choose a model.</T>
            </span>
          ) : activeSelection ? (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                environmentId={representative?.environmentId ?? null}
                activeInstanceId={activeSelection.instanceId}
                model={activeSelection.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={modelOptions}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt`Warning investigation model`}
                {...(mixedModel
                  ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                  : configuredSelection === null
                    ? { triggerLabel: gt({ context: "follows default model" })`Default` }
                    : {})}
                getModelDisabledReason={diagnosisModelDisabledReason}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = diagnosisModelDisabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: gt`Warning investigation model not saved`,
                      description: reason,
                    });
                    return;
                  }
                  updateSettings({
                    hostPressureDiagnosisModelSelection: pickModelSelection(
                      mixedModel ? null : configuredSelection,
                      instanceId,
                      model,
                    ),
                  });
                }}
              />
              {configuredSelection !== null &&
              activeEntry &&
              !mixedModel &&
              diagnosisModelDisabledReason(activeSelection.instanceId, activeSelection.model) ===
                null ? (
                <TraitsPicker
                  provider={activeEntry.driverKind}
                  models={activeEntry.models}
                  model={activeSelection.model}
                  modelOptions={activeSelection.options ?? []}
                  allowPromptInjectedEffort={false}
                  includePlanAgent={selectsPlanAgent(activeSelection.options)}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    updateSettings({
                      hostPressureDiagnosisModelSelection: createModelSelection(
                        activeSelection.instanceId,
                        activeSelection.model,
                        options,
                      ),
                    })
                  }
                />
              ) : null}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              <T>No providers available</T>
            </span>
          )
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["hostPressureDiagnosisPrompt"]}
        mixed={mixedPrompt}
        {...setting("host-pressure-diagnosis-prompt")}
        description={gt`Prompt sent to the new thread when you investigate a resource warning. Live warning details (machine, pressure type, disk space, and heaviest agents) are appended automatically.`}
        status={
          hasServerTargets && !canEditPrompt
            ? gt`Requires permission to operate threads on all selected environments.`
            : undefined
        }
        resetAction={
          canEditPrompt && (mixedPrompt || settings.hostPressureDiagnosisPrompt !== "") ? (
            <SettingResetButton
              ariaLabel={gt`Reset warning investigation prompt to default`}
              onClick={() => updateSettings({ hostPressureDiagnosisPrompt: "" })}
            />
          ) : null
        }
      >
        <div className="mt-3 max-w-2xl pb-3.5">
          <Textarea
            key={`${scopeKey}:${mixedPrompt}:${settings.hostPressureDiagnosisPrompt}`}
            aria-label={gt`Warning investigation prompt`}
            disabled={!canEditPrompt}
            onChange={() => {
              promptEdited.current = true;
            }}
            rows={5}
            defaultValue={
              mixedPrompt
                ? ""
                : settings.hostPressureDiagnosisPrompt || DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT
            }
            placeholder={
              mixedPrompt
                ? gt`Mixed. Enter a prompt to apply to all selected environments.`
                : DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT
            }
            onBlur={(event) => {
              if (!canEditPrompt) return;
              const normalized = normalizeHostPressureDiagnosisPrompt(event.target.value);
              if (
                promptEdited.current &&
                (mixedPrompt || normalized !== settings.hostPressureDiagnosisPrompt)
              ) {
                updateSettings({ hostPressureDiagnosisPrompt: normalized });
              }
              promptEdited.current = false;
            }}
          />
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
