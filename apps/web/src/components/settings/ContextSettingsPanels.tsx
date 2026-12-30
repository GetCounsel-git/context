import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { Switch } from "../ui/switch";
import { ContextLocalDataSetting } from "./ContextLocalDataSetting";
import { ContextModelsSettings } from "./ContextModelsSettings";
import { ContextWhereSetting } from "./ContextWhereSetting";
import { EmailSignatureSettings } from "./EmailSignatureSettings";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** General in the Context desktop app. A setting added here also goes in `CONTEXT_DESKTOP_SETTINGS`. */
export function ContextGeneralSettings() {
  return (
    <SettingsPageContainer>
      <ContextWhereSetting />
      <ContextLocalDataSetting />
    </SettingsPageContainer>
  );
}

/** Chat in the Context desktop app. */
export function ContextChatSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsPageContainer>
      <SettingsSection id="default-models" title={gt`Default models`}>
        <ContextModelsSettings />
      </SettingsSection>
      <SettingsSection id="email" title={gt`Email`}>
        <EmailSignatureSettings />
      </SettingsSection>
      <SettingsSection id="message-threads" title={gt`Threads`}>
        <SettingsRow
          {...setting("thread-replies-in-main-chat")}
          description={gt`Every message in a thread appears in the main chat, in time order, with a line quoting the message it answers. When off, the main chat shows the first reply and the rest open in the side panel.`}
          resetAction={
            settings.threadRepliesInMainChat !==
            DEFAULT_UNIFIED_SETTINGS.threadRepliesInMainChat ? (
              <SettingResetButton
                ariaLabel={gt`Reset thread replies in the main chat to default`}
                onClick={() =>
                  updateSettings({
                    threadRepliesInMainChat: DEFAULT_UNIFIED_SETTINGS.threadRepliesInMainChat,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.threadRepliesInMainChat}
              onCheckedChange={(checked) =>
                updateSettings({ threadRepliesInMainChat: Boolean(checked) })
              }
              aria-label={gt`Show thread replies in the main chat`}
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
