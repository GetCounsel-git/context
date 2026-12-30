import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ContextCloudSignature } from "@t3tools/contracts/contextCloud";
import {
  DEFAULT_EMAIL_SIGNATURE,
  EMAIL_SIGNATURE_LINK_LABEL,
  EMAIL_SIGNATURE_LINK_URL,
} from "@t3tools/shared/emailDraftTool";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import type { ContextCloud } from "../chat/ContextWhereStep";
import { CONTEXT_COORDINATOR_THREAD_ID } from "../chat/messageThreads";
import { useInCloud } from "../chat/useContextCloudSend";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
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

/** The signature on email drafts: this computer's, or in the cloud the account's. */
export function EmailSignatureSettings() {
  const environmentId = usePrimaryEnvironmentId();
  const inCloud = useInCloud(
    environmentId && scopeThreadRef(environmentId, CONTEXT_COORDINATOR_THREAD_ID),
  );
  const cloud = window.desktopBridge?.contextCloud;
  return inCloud && cloud ? <CloudSignature cloud={cloud} /> : <LocalSignature />;
}

function LocalSignature() {
  const { emailSignatureEnabled: enabled, emailSignature: text } = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SignatureRow
      serverScoped
      settingKeys={["emailSignatureEnabled", "emailSignature"]}
      signature={{ enabled, text }}
      onChange={(next) =>
        updateSettings({ emailSignatureEnabled: next.enabled, emailSignature: next.text })
      }
    />
  );
}

/** Null when it could not be read. */
const readCloudSignature = (cloud: ContextCloud) =>
  cloud({ type: "signature" }).then(
    (result) => (result.type === "signature" ? result.signature : null),
    () => null,
  );

/** Shared with the account's phone, so a change here shows there too. */
function CloudSignature({ cloud }: { cloud: ContextCloud }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [signature, setSignature] = useState<ContextCloudSignature | null>(null);
  const [failed, setFailed] = useState(false);
  const saving = useRef<Promise<unknown>>(Promise.resolve());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the signature the account has stored
  useEffect(() => {
    let left = false;
    void readCloudSignature(cloud).then((stored) => {
      if (left) return;
      setSignature(stored);
      setFailed(stored === null);
    });
    return () => {
      left = true;
    };
  }, [cloud]);

  const change = (next: ContextCloudSignature) => {
    // The default line stays the default, rather than becoming text of the user's own.
    const text = next.text === DEFAULT_EMAIL_SIGNATURE ? "" : next.text;
    const save = { ...next, text };
    setSignature(save);
    // One at a time, so the last change is the one that stays.
    saving.current = saving.current.then(async () => {
      const result = await cloud({ type: "signature", save }).catch(() => null);
      if (result?.type === "signature") return;
      setSignature((now) => (now === save ? signature : now));
      toastManager.add({
        type: "error",
        title:
          (result?.type === "failed" ? result.message : null) ??
          gt`Couldn't save your signature. Try again.`,
      });
    });
  };

  if (signature === null) {
    return (
      <SettingsRow
        {...setting("email-signature")}
        description={
          failed
            ? gt`Couldn't load your signature.`
            : gt`Added at the end of email drafts Context writes for you.`
        }
        control={
          failed ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setFailed(false);
                void readCloudSignature(cloud).then((stored) => {
                  setSignature(stored);
                  setFailed(stored === null);
                });
              }}
            >
              {gt`Try again`}
            </Button>
          ) : (
            <Spinner size="xs" aria-label={gt`Loading`} />
          )
        }
      />
    );
  }
  return <SignatureRow signature={signature} onChange={change} />;
}

/** A switch for having a signature at all, and its text, where empty means the default line. */
function SignatureRow({
  signature,
  onChange,
  ...scope
}: {
  signature: ContextCloudSignature;
  onChange: (signature: ContextCloudSignature) => void;
} & Pick<ComponentProps<typeof SettingsRow>, "serverScoped" | "settingKeys">) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [text, setText] = useState<string | null>(null);
  const { enabled, text: saved } = signature;
  const shown = text ?? saved;

  const save = () => {
    if (text === null) return;
    const next = text.trim();
    setText(null);
    if (next !== saved) onChange({ enabled, text: next });
  };

  return (
    <SettingsRow
      {...scope}
      {...setting("email-signature")}
      description={gt`Added at the end of email drafts Context writes for you.`}
      resetAction={
        !enabled || saved !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset email signature to default`}
            onClick={() => {
              setText(null);
              onChange({ enabled: true, text: "" });
            }}
          />
        ) : null
      }
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => onChange({ enabled: Boolean(checked), text: shown.trim() })}
          aria-label={gt`Add a signature to email drafts`}
        />
      }
    >
      {enabled ? (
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
