import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";

import { useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ContextModelPicker, useSaveContextModels } from "../chat/contextModels";
import { CONTEXT_COORDINATOR_THREAD_ID } from "../chat/messageThreads";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useScopedSettings } from "./useScopedSettings";

/** The models chosen in setup. Until one is, the rows show what is running. */
export function ContextModelsSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { target } = useSettingsScope();
  const environmentId = target?.environmentId ?? null;
  const { coordinatorModelSelection, workerModelSelection } = useScopedSettings();
  const running = useQuietThreadShellSelector(
    environmentId && scopeThreadRef(environmentId, CONTEXT_COORDINATOR_THREAD_ID),
    (shell) => shell?.modelSelection ?? null,
  );
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const save = useSaveContextModels();
  const coordinator = coordinatorModelSelection ?? running;
  if (environmentId === null || coordinator === null) return null;
  const providers = providersByEnvironment.get(environmentId) ?? EMPTY_SERVER_PROVIDERS;

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["coordinatorModelSelection"]}
        {...setting("main-assistant-model")}
        description={gt`Talks with you, plans, and hands off work. A change applies from your next message.`}
        control={
          <ContextModelPicker
            environmentId={environmentId}
            providers={providers}
            label={gt`Main assistant model`}
            selection={coordinator}
            onChange={(selection) =>
              void save(environmentId, { coordinatorModelSelection: selection })
            }
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["workerModelSelection"]}
        {...setting("worker-model")}
        description={gt`Do the work that gets handed off. A change applies to new work, unless you ask for a specific model.`}
        resetAction={
          workerModelSelection === null ? null : (
            <SettingResetButton
              ariaLabel={gt`Use the main assistant's model for workers`}
              onClick={() => void save(environmentId, { workerModelSelection: null })}
            />
          )
        }
        control={
          <ContextModelPicker
            environmentId={environmentId}
            providers={providers}
            label={gt`Worker model`}
            selection={workerModelSelection ?? coordinator}
            inheritedLabel={workerModelSelection === null ? gt`Same as main assistant` : undefined}
            onChange={(selection) => void save(environmentId, { workerModelSelection: selection })}
          />
        }
      />
    </>
  );
}
