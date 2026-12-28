import type { ScheduleContextRecord } from "@t3tools/contracts/composerContext";
import { useGT } from "gt-react";
import { CalendarClockIcon } from "lucide-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Inline chip for a schedule attached from the Schedules screen: its title, with its timing on hover. */
export function ScheduleContextChip(props: {
  record: Pick<ScheduleContextRecord, "title" | "timing" | "timeZone">;
}) {
  const gt = useGT();
  const { title, timing, timeZone } = props.record;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip kind="neutral" tabIndex={0} aria-label={gt`Schedule, ${{ title }}`}>
          <CalendarClockIcon className="size-3.5 shrink-0" aria-hidden />
          <ContextChipLabel>{title}</ContextChipLabel>
        </ContextChip>
      }
      label={timeZone ? `${timing} · ${timeZone}` : timing}
    />
  );
}
