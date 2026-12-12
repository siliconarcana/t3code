import type { EnvironmentId, ModelSelection, ServerSettingsPatch } from "@lathe/contracts";
import {
  DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT,
  isHostPressureDiagnosisModelUsable,
  normalizeHostPressureDiagnosisPrompt,
} from "@lathe/shared/hostPressureDiagnosis";
import {
  createModelSelection,
  modelSelectionsEqual,
  pickModelSelection,
} from "@lathe/shared/model";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { buildModelOptions } from "../../../lib/modelOptions";
import {
  applyProviderOptionSelection,
  resolveProviderOptionDescriptors,
} from "../../../lib/providerOptions";
import { useEnvironmentServerConfig } from "../../../state/entities";
import { SettingsSection } from "./SettingsSection";

function sameNullableSelection(left: ModelSelection | null, right: ModelSelection | null): boolean {
  if (left === null || right === null) return left === right;
  return modelSelectionsEqual(left, right);
}

export function HostPressureDiagnosisSettings(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly modelSelections: ReadonlyArray<ModelSelection | null>;
  readonly prompt: string | null;
  readonly promptPermissionDenied?: boolean;
  readonly disabled: Readonly<Record<"model" | "prompt", boolean>>;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const singleEnvironmentId = props.environmentIds.length === 1 ? props.environmentIds[0]! : null;
  const serverConfig = useEnvironmentServerConfig(singleEnvironmentId);
  const [pickerExpanded, setPickerExpanded] = useState(false);

  const firstModel = props.modelSelections[0] ?? null;
  const mixedModel =
    props.modelSelections.length > 1 &&
    props.modelSelections.some((candidate) => !sameNullableSelection(candidate, firstModel));
  const configuredModel = mixedModel ? null : firstModel;
  const multiEnvironment = props.environmentIds.length > 1;
  const hasAnyCustomModel = props.modelSelections.some((candidate) => candidate !== null);

  const modelOptions = useMemo(
    () =>
      singleEnvironmentId === null
        ? []
        : buildModelOptions(serverConfig, configuredModel, undefined, null),
    [singleEnvironmentId, serverConfig, configuredModel],
  );
  const selectedOption = configuredModel
    ? modelOptions.find(
        (option) =>
          option.selection.instanceId === configuredModel.instanceId &&
          option.selection.model === configuredModel.model,
      )
    : undefined;
  const selectedModelUsable =
    configuredModel !== null &&
    serverConfig !== null &&
    isHostPressureDiagnosisModelUsable(
      serverConfig.settings,
      serverConfig.providers,
      configuredModel,
    );
  const optionDescriptors = useMemo(
    () =>
      configuredModel && !multiEnvironment && selectedModelUsable
        ? resolveProviderOptionDescriptors({
            capabilities: selectedOption?.capabilities,
            selections: configuredModel.options,
          })
        : [],
    [configuredModel, multiEnvironment, selectedModelUsable, selectedOption?.capabilities],
  );

  // Save on exit too: Android Back hides the keyboard without ending editing.
  const promptDraft = useRef<{ text: string; over: string | null } | null>(null);
  const takePrompt = (): ServerSettingsPatch => {
    const draft = promptDraft.current;
    promptDraft.current = null;
    if (draft === null || draft.over !== props.prompt) return {};
    const normalized = normalizeHostPressureDiagnosisPrompt(draft.text);
    return props.prompt === null || normalized !== props.prompt
      ? { hostPressureDiagnosisPrompt: normalized }
      : {};
  };
  const send = (patch: ServerSettingsPatch) => {
    if (Object.keys(patch).length > 0) props.onChange(patch);
  };
  const saveDraft = useEffectEvent(() => send(takePrompt()));
  // oxlint-disable-next-line lathe/no-unreasoned-state-sync -- saves unsent diagnosis prompt draft to server settings when the section unmounts
  useEffect(() => () => saveDraft(), []);

  const modelSummary = mixedModel
    ? gt`Mixed`
    : configuredModel === null
      ? gt({ context: "follows default model" })`Default`
      : [
          selectedOption?.providerBadge?.displayName ?? configuredModel.instanceId,
          selectedOption?.label ?? configuredModel.model,
          ...(configuredModel.options ?? []).map((entry) => String(entry.value)),
        ].join(" · ");

  const hasCustomPrompt = props.prompt === null || props.prompt !== "";
  const modelPickerDisabled = props.disabled.model || multiEnvironment;

  return (
    <SettingsSection title={gt`Resource warnings`}>
      <View className="px-4 py-3">
        <Pressable
          accessibilityRole="button"
          disabled={modelPickerDisabled}
          onPress={() => setPickerExpanded((current) => !current)}
          className={`flex-row items-center justify-between gap-3 active:opacity-70 ${modelPickerDisabled ? "opacity-60" : ""}`}
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <Text textRole="body" className="text-foreground">
              <T>Warning investigation model</T>
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {multiEnvironment
                ? gt`Select one environment to choose a model.`
                : gt`Provider, model, and effort for investigating resource warnings.`}
            </Text>
          </View>
          <Text textRole="footnote" numberOfLines={1} className="shrink-0 text-primary-text">
            {modelSummary}
          </Text>
        </Pressable>
        {multiEnvironment && hasAnyCustomModel && !props.disabled.model ? (
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => props.onChange({ hostPressureDiagnosisModelSelection: null })}
            className="mt-2 self-start active:opacity-70"
          >
            <Text textRole="footnote" className="font-lathe-medium text-primary-text">
              <T>Reset to default on all selected</T>
            </Text>
          </Pressable>
        ) : null}
      </View>

      {pickerExpanded && !modelPickerDisabled ? (
        <View className="border-t border-border-subtle">
          <ListChoiceRow
            label={gt({ context: "follows default model" })`Default`}
            description={gt`Follow this environment's default model.`}
            selected={!mixedModel && configuredModel === null}
            onPress={() => {
              props.onChange({ hostPressureDiagnosisModelSelection: null });
              setPickerExpanded(false);
            }}
          />
          {modelOptions.map((option) => {
            const isSelected =
              !mixedModel &&
              configuredModel?.instanceId === option.selection.instanceId &&
              configuredModel.model === option.selection.model;
            const unusable =
              option.isUnavailable === true ||
              serverConfig === null ||
              !isHostPressureDiagnosisModelUsable(
                serverConfig.settings,
                serverConfig.providers,
                option.selection,
              );
            const description = unusable
              ? gt`Unavailable on this environment`
              : option.providerBadge?.displayName;
            return (
              <ListChoiceRow
                key={`${option.selection.instanceId}:${option.selection.model}`}
                label={option.label}
                description={description}
                selected={isSelected}
                disabled={unusable}
                separated
                onPress={() => {
                  if (unusable) return;
                  props.onChange({
                    hostPressureDiagnosisModelSelection: pickModelSelection(
                      configuredModel,
                      option.selection.instanceId,
                      option.selection.model,
                    ),
                  });
                }}
              />
            );
          })}
        </View>
      ) : null}

      {configuredModel !== null &&
      !mixedModel &&
      !multiEnvironment &&
      optionDescriptors.length > 0 ? (
        <View className="gap-2 border-t border-border-subtle px-4 py-3">
          {optionDescriptors.map((descriptor) =>
            descriptor.type === "select" ? (
              <View key={descriptor.id} className="gap-1.5">
                <Text textRole="footnote" className="text-foreground-muted">
                  {descriptor.label}
                </Text>
                <View className="flex-row flex-wrap gap-1.5">
                  {descriptor.options.map((choice) => {
                    const active = descriptor.currentValue === choice.id;
                    return (
                      <Pressable
                        key={choice.id}
                        accessibilityRole="button"
                        disabled={props.disabled.model}
                        onPress={() => {
                          const nextOptions = applyProviderOptionSelection(optionDescriptors, {
                            id: descriptor.id,
                            value: choice.id,
                          });
                          if (nextOptions !== null) {
                            props.onChange({
                              hostPressureDiagnosisModelSelection: createModelSelection(
                                configuredModel.instanceId,
                                configuredModel.model,
                                nextOptions,
                              ),
                            });
                          }
                        }}
                        className={`rounded-full border px-2.5 py-1 active:opacity-70 ${
                          active
                            ? "border-primary bg-primary/15"
                            : "border-border-subtle bg-transparent"
                        }`}
                      >
                        <Text
                          textRole="caption"
                          className={
                            active ? "font-lathe-medium text-primary-text" : "text-foreground"
                          }
                        >
                          {choice.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : (
              <View
                key={descriptor.id}
                className="flex-row items-center justify-between gap-3 py-1"
              >
                <Text textRole="footnote" className="min-w-0 flex-1 text-foreground">
                  {descriptor.label}
                </Text>
                <ThemedSwitch
                  value={descriptor.currentValue === true}
                  disabled={props.disabled.model}
                  onValueChange={(nextValue) => {
                    const nextOptions = applyProviderOptionSelection(optionDescriptors, {
                      id: descriptor.id,
                      value: nextValue,
                    });
                    if (nextOptions !== null) {
                      props.onChange({
                        hostPressureDiagnosisModelSelection: createModelSelection(
                          configuredModel.instanceId,
                          configuredModel.model,
                          nextOptions,
                        ),
                      });
                    }
                  }}
                />
              </View>
            ),
          )}
        </View>
      ) : null}

      <View className="gap-2 border-t border-border-subtle px-4 py-3">
        <View className="flex-row items-center justify-between gap-2">
          <Text textRole="body" className="text-foreground">
            <T>Warning investigation prompt</T>
          </Text>
          {hasCustomPrompt && !props.disabled.prompt ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => {
                promptDraft.current = null;
                props.onChange({ hostPressureDiagnosisPrompt: "" });
              }}
              className="active:opacity-70"
            >
              <Text textRole="footnote" className="font-lathe-medium text-primary-text">
                <T>Reset</T>
              </Text>
            </Pressable>
          ) : null}
        </View>
        <Text textRole="footnote" className="text-foreground-muted">
          {props.promptPermissionDenied
            ? gt`Requires permission to operate threads on all selected environments.`
            : gt`Live warning details are appended automatically when starting an investigation.`}
        </Text>
        <AppTextInput
          key={props.prompt ?? "__mixed__"}
          accessibilityLabel={gt`Warning investigation prompt`}
          onChangeText={(text) => {
            promptDraft.current = { text, over: props.prompt };
          }}
          defaultValue={
            props.prompt === null ? "" : props.prompt || DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT
          }
          placeholder={
            props.prompt === null
              ? gt`Mixed. Enter a prompt for all selected environments.`
              : DEFAULT_HOST_PRESSURE_DIAGNOSIS_PROMPT
          }
          editable={!props.disabled.prompt}
          multiline
          autoCapitalize="sentences"
          className="min-h-28 rounded-xl px-3 py-2 text-base text-foreground"
          onEndEditing={() => send(takePrompt())}
        />
      </View>
    </SettingsSection>
  );
}
