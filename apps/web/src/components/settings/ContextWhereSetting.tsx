import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useSetupProgress } from "../chat/ContextSetup";
import { ContextWhereStep, type ContextCloud } from "../chat/ContextWhereStep";
import { claimCloudMessages } from "../chat/contextCloudMessages";
import { Dialog, DialogPanel, DialogPopup } from "../ui/dialog";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The choice setup starts with: whether the main chat runs on this computer or in the cloud. */
export function ContextWhereSetting() {
  const environmentId = usePrimaryEnvironmentId();
  const cloud = window.desktopBridge?.contextCloud;
  if (cloud === undefined || environmentId === null) return null;
  return <WhereSection environmentId={environmentId} cloud={cloud} />;
}

function WhereSection({
  environmentId,
  cloud,
}: {
  environmentId: NonNullable<ReturnType<typeof usePrimaryEnvironmentId>>;
  cloud: ContextCloud;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [{ where = "local" }, setProgress] = useSetupProgress(environmentId);
  const [email, setEmail] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  const readAccount = async () => {
    const status = await cloud({ type: "status" }).catch(() => null);
    const account = status?.type === "signedIn" ? status.email : null;
    setEmail(account);
    return account;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the account the desktop process has stored
  useEffect(() => {
    let left = false;
    void cloud({ type: "status" }).then(
      (status) => {
        if (!left && status.type === "signedIn") setEmail(status.email);
      },
      () => {},
    );
    return () => {
      left = true;
    };
  }, [cloud]);

  const run = (next: "local" | "cloud") => setProgress((now) => ({ ...now, where: next }));
  const toCloud = async () => {
    const account = await readAccount();
    if (account === null) {
      setSigningIn(true);
      return;
    }
    claimCloudMessages(account);
    run("cloud");
  };

  return (
    <SettingsSection id="where-context-runs" title={gt`Context`}>
      <SettingsRow
        {...setting("where-context-runs")}
        description={
          where === "cloud"
            ? gt`Your main chat is in the cloud. The one on this Mac is kept for when you switch back.`
            : gt`Your main chat runs on this Mac with your own AI accounts.`
        }
        status={where === "cloud" && email !== null ? gt`Signed in as ${{ email }}.` : undefined}
        control={
          <ToggleGroup
            aria-label={gt`Where Context runs`}
            value={[where]}
            onValueChange={([next]) => {
              if (next === "local") run("local");
              else if (next === "cloud") void toCloud();
            }}
          >
            <Toggle value="local">{gt`Local`}</Toggle>
            <Toggle value="cloud">{gt`Cloud`}</Toggle>
          </ToggleGroup>
        }
      />
      <Dialog open={signingIn} onOpenChange={setSigningIn}>
        <DialogPopup className="max-w-md" aria-label={gt`Sign in to Context`}>
          <DialogPanel>
            <div className="py-4 text-sm">
              <ContextWhereStep
                cloud={cloud}
                onCloud={() => {
                  setSigningIn(false);
                  run("cloud");
                  void readAccount();
                }}
              />
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}
