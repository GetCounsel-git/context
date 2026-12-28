import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduleContextRecord } from "@t3tools/contracts/composerContext";
import { useGT } from "gt-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { CalendarClockIcon, PlugIcon, SettingsIcon } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { LiquidLoading } from "../LiquidMark";
import { isAppModalPage } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const Providers = lazy(async () => ({
  default: (await import("../onboarding/WelcomePage")).AgentsSection,
}));
const Schedules = lazy(async () => ({
  default: (await import("../settings/ScheduledTasksSettings")).ChatSchedules,
}));

/**
 * The Providers and Schedules buttons, plus a cog that opens Settings. Render them inside the chat column's window drag strip:
 * Electron hit-tests app regions without regard to z-index, so a floating sibling over the strip
 * loses every click, while a button inside it gets its own no-drag hole.
 */
export function ChatSettingsShortcuts({
  environmentId,
  label,
  onAddScheduleToChat,
  className,
}: {
  environmentId: EnvironmentId;
  label: string;
  onAddScheduleToChat: (record: ScheduleContextRecord) => void;
  className?: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const titles = { providers: gt`Providers`, schedules: gt`Schedules` };
  const [section, setSection] = useState<keyof typeof titles | null>(null);
  // A provider's link opens Settings, itself a dialog over the chat: show one at a time.
  const appModalOpen = useLocation({ select: (location) => isAppModalPage(location.pathname) });
  const popupRef = useRef<HTMLDivElement>(null);
  const pendingSchedule = useRef<ScheduleContextRecord | null>(null);
  const items = [
    { key: "providers", Icon: PlugIcon },
    { key: "schedules", Icon: CalendarClockIcon },
  ] as const;
  return (
    <div className={cn("pointer-events-auto absolute z-40 flex gap-1", className)}>
      {items.map(({ key, Icon }) => (
        <SharedTooltipTrigger
          key={key}
          label={titles[key]}
          render={
            <Button
              aria-label={titles[key]}
              aria-haspopup="dialog"
              size="icon-sm"
              variant="ghost-muted"
              onClick={() => setSection(key)}
            />
          }
        >
          <Icon className="size-4" />
        </SharedTooltipTrigger>
      ))}
      <SharedTooltipTrigger
        label={gt`Settings`}
        render={
          <Button
            aria-label={gt`Settings`}
            size="icon-sm"
            variant="ghost-muted"
            onClick={() => void navigate({ to: "/settings/chat" })}
          />
        }
      >
        <SettingsIcon className="size-4" />
      </SharedTooltipTrigger>
      <Dialog
        open={section !== null && !appModalOpen}
        onOpenChange={(open, eventDetails) => {
          if (open) return;
          // A held Esc that cancelled a nested dialog must not close this one too.
          if (eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
            return eventDetails.cancel();
          }
          setSection(null);
        }}
        onOpenChangeComplete={(open) => {
          // Wait for the dialog to release focus before the composer takes it.
          if (open || !pendingSchedule.current) return;
          const schedule = pendingSchedule.current;
          pendingSchedule.current = null;
          onAddScheduleToChat(schedule);
        }}
      >
        <DialogPopup ref={popupRef} initialFocus={popupRef} className="max-h-[85dvh] max-w-3xl">
          {section && (
            <>
              <DialogHeader>
                <DialogTitle>{titles[section]}</DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <Suspense fallback={<LiquidLoading />}>
                  {section === "providers" ? (
                    <Providers
                      compact
                      environmentId={environmentId}
                      label={label}
                      isPrimary={false}
                    />
                  ) : (
                    <Schedules
                      environmentId={environmentId}
                      onAddToChat={(record) => {
                        pendingSchedule.current = record;
                        setSection(null);
                      }}
                    />
                  )}
                </Suspense>
              </DialogPanel>
            </>
          )}
        </DialogPopup>
      </Dialog>
    </div>
  );
}
