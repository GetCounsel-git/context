import { useGT } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** Starts the app over on this computer. */
export function ContextLocalDataSetting() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [clearing, setClearing] = useState(false);
  const clearLocalData = window.desktopBridge?.clearLocalData;
  if (clearLocalData === undefined) return null;

  const clear = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Clear local data? This deletes the chats, settings, sign-ins and memory Context keeps on this Mac, stops any running work, and restarts the app. It can't be undone. Your cloud chat, your projects and files Context made for you are kept.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setClearing(true);
    await clearLocalData().catch(() => {
      setClearing(false);
      toastManager.add({ type: "error", title: gt`Couldn't clear local data. Try again.` });
    });
  };

  return (
    <SettingsSection id="local-data" title={gt`Data on this Mac`}>
      <SettingsRow
        {...setting("clear-local-data")}
        description={gt`Deletes the chats, settings, sign-ins and memory kept on this Mac, then restarts Context.`}
        control={
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={clearing}
            onClick={() => void clear()}
          >
            {clearing ? gt`Restarting…` : gt`Clear`}
          </Button>
        }
      />
    </SettingsSection>
  );
}
