/** The models Context's main chat and its workers run on, as chosen in setup and in Settings. */
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { DEV_REPLAY_INSTANCE_ID } from "../../onboarding/welcomePage.logic";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { isProviderUsable } from "./contextConnect.logic";
import { CONTEXT_COORDINATOR_THREAD_ID } from "./messageThreads";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { TraitsPicker } from "./TraitsPicker";

/** Lets go of a model picked in the main chat's input, which would win over the saved one. */
export function releaseMainChatPick(environmentId: EnvironmentId) {
  const mainChat = scopeThreadRef(environmentId, CONTEXT_COORDINATOR_THREAD_ID);
  const store = useComposerDraftStore.getState();
  const draft = store.draftsByThreadKey[scopedThreadKey(mainChat)];
  const pick = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  if (pick !== undefined) store.releaseModelSelection(mainChat, pick);
}

/** Saves the choice, and says whether it did. The server moves the main chat to it. */
export function useSaveContextModels() {
  const save = useAtomCommand(serverEnvironment.updateSettings, "save the default models");
  return async (
    environmentId: EnvironmentId,
    patch: Pick<ServerSettingsPatch, "coordinatorModelSelection" | "workerModelSelection">,
  ) => {
    const result = await save({ environmentId, input: { patch } });
    if (result._tag !== "Success") return false;
    if (patch.coordinatorModelSelection != null) releaseMainChatPick(environmentId);
    return true;
  };
}

/** A model and how hard it thinks, among the providers that are signed in. */
export function ContextModelPicker({
  environmentId,
  providers,
  label,
  selection,
  inheritedLabel,
  onChange,
}: {
  environmentId: EnvironmentId;
  providers: ReadonlyArray<ServerProvider>;
  /** Names the picker for screen readers. */
  label: string;
  selection: ModelSelection;
  /** Shown in place of the model while nothing is chosen and `selection` is only inherited. */
  inheritedLabel?: string | undefined;
  onChange: (selection: ModelSelection) => void;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const listed = providers.filter(
    (provider) =>
      provider.instanceId === selection.instanceId ||
      (provider.instanceId !== DEV_REPLAY_INSTANCE_ID && isProviderUsable(provider)),
  );
  const entries = providerInstanceEntriesFor(listed, settings, null);
  const active = entries.find((entry) => entry.instanceId === selection.instanceId);
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={selection.instanceId}
        model={selection.model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          settings,
          listed,
          selection.instanceId,
          selection.model,
        )}
        popupAlign="end"
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        triggerAriaLabel={label}
        {...(inheritedLabel === undefined ? {} : { triggerLabel: inheritedLabel })}
        onInstanceModelChange={(instanceId, model) =>
          onChange(pickModelSelection(selection, instanceId, model))
        }
      />
      {active && inheritedLabel === undefined ? (
        <TraitsPicker
          provider={active.driverKind}
          models={active.models}
          model={selection.model}
          modelOptions={selection.options ?? []}
          allowPromptInjectedEffort={false}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(options) =>
            onChange(createModelSelection(selection.instanceId, selection.model, options))
          }
        />
      ) : null}
    </div>
  );
}
