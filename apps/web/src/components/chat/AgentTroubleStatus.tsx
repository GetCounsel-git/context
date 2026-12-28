import type { AgentTrouble } from "@t3tools/client-runtime/side-thread";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { useClientSettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";

/** In place of "Working" while the agent can't get through, or after it gave up. */
export function AgentTroubleStatus({ trouble }: { trouble: AgentTrouble }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { state, failure } = trouble;
  const resetAt = failure?.resetAt
    ? formatUpcomingTimestamp(failure.resetAt, timestampFormat, undefined, undefined, m)
    : null;
  const label =
    failure?.class === "usage_limit"
      ? resetAt
        ? gt`Usage limit reached. You can continue after ${{ time: resetAt }}.`
        : state === "retrying"
          ? gt`Usage limit reached. Trying again…`
          : gt`Usage limit reached. Try again later.`
      : state === "failed"
        ? gt`Your message didn't get an answer. Send another to try again.`
        : failure?.class === "transport_error"
          ? gt`Can't connect. Trying again…`
          : gt`No answer yet. Trying again…`;
  return (
    <span role="status" className="flex items-center gap-1.5 font-medium">
      <CircleAlertIcon
        aria-hidden
        className={state === "failed" ? "size-4 text-destructive" : "size-4 text-warning"}
      />
      {label}
    </span>
  );
}
