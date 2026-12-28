import {
  DEFAULT_EMAIL_SIGNATURE,
  EMAIL_SIGNATURE_LINK_LABEL,
  EMAIL_SIGNATURE_LINK_URL,
} from "@t3tools/shared/emailDraftTool";
import { useGT } from "gt-react";
import { useState } from "react";

import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const MAX_CHARACTERS = 500;

function DefaultSignature() {
  const at = DEFAULT_EMAIL_SIGNATURE.indexOf(EMAIL_SIGNATURE_LINK_LABEL);
  if (at < 0) return <>{DEFAULT_EMAIL_SIGNATURE}</>;
  return (
    <>
      {DEFAULT_EMAIL_SIGNATURE.slice(0, at)}
      <a
        href={EMAIL_SIGNATURE_LINK_URL}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-2 hover:text-foreground focus-visible:outline-ring"
      >
        {EMAIL_SIGNATURE_LINK_LABEL}
      </a>
      {DEFAULT_EMAIL_SIGNATURE.slice(at + EMAIL_SIGNATURE_LINK_LABEL.length)}
    </>
  );
}

/**
 * The email signature Context ends drafts with, as the Counsel iOS app's setting: a switch for
 * having one at all, and the text, where empty means the default line. Stored on this computer
 * for now; it is meant to follow the Counsel account's mobile signature later.
 */
export function EmailSignatureSettings() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [text, setText] = useState<string | null>(null);
  const saved = settings.emailSignature;
  const shown = text ?? saved;

  const save = () => {
    if (text === null) return;
    const next = text.trim();
    setText(null);
    if (next !== saved) updateSettings({ emailSignature: next });
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["emailSignatureEnabled", "emailSignature"]}
      title={gt`Email signature`}
      description={gt`Added at the end of email drafts Context writes for you.`}
      resetAction={
        !settings.emailSignatureEnabled || saved !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset email signature to default`}
            onClick={() => {
              setText(null);
              updateSettings({ emailSignatureEnabled: true, emailSignature: "" });
            }}
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.emailSignatureEnabled}
          onCheckedChange={(checked) => updateSettings({ emailSignatureEnabled: Boolean(checked) })}
          aria-label={gt`Add a signature to email drafts`}
        />
      }
    >
      {settings.emailSignatureEnabled ? (
        <div className="mt-3 flex max-w-2xl flex-col gap-1.5 pb-3.5">
          <Textarea
            aria-label={gt`Signature`}
            rows={3}
            maxLength={MAX_CHARACTERS}
            placeholder={DEFAULT_EMAIL_SIGNATURE}
            value={shown}
            onChange={(event) => setText(event.target.value)}
            onBlur={save}
          />
          <p className="text-xs text-muted-foreground">
            {shown.trim() === "" ? (
              <>
                {gt`Leave empty to use the default:`} <DefaultSignature />
              </>
            ) : (
              gt`${shown.length}/${MAX_CHARACTERS} characters. Clear it to go back to the default.`
            )}
          </p>
        </div>
      ) : null}
    </SettingsRow>
  );
}
