import type { ContextCloudApproval } from "@t3tools/contracts/contextCloud";
import { useGT } from "gt-react";
import { CheckIcon, MinusIcon, TriangleAlertIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "../ui/button";
import { setCloudApproval } from "./contextCloudMessages";
import { AGENT_CARD } from "./TimelineRowParts";

/** Approves or declines it, answering with what went wrong, or null. */
export function useDecide(approval: ContextCloudApproval) {
  const gt = useGT();
  return async (decision: "approve" | "decline") => {
    const result = await window.desktopBridge
      ?.contextCloud?.({ type: "decide", approvalId: approval.id, decision })
      .catch(() => null);
    if (result?.type === "approval") {
      setCloudApproval(result.messageId, result.approval);
      return null;
    }
    return (
      (result?.type === "failed" ? result.message : null) ?? gt`Couldn't reach Context. Try again.`
    );
  };
}

/** What approving would do, with the decision under it. */
export function ContextCloudApprovalCard({ approval }: { approval: ContextCloudApproval }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);
  const { title, details, status } = approval;
  // A report to Counsel is sent rather than approved, as on the feedback card.
  const isReport = approval.kind === "clerk_feedback";
  const send = useDecide(approval);

  const decide = async (decision: "approve" | "decline") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setError(await send(decision));
    inFlight.current = false;
    setBusy(false);
  };

  const outcome = {
    pending: null,
    approved: { Icon: CheckIcon, label: gt`Approved` },
    applied: { Icon: CheckIcon, label: isReport ? gt`Sent` : gt`Approved and done` },
    failed: { Icon: TriangleAlertIcon, label: gt`Approved, but it didn't work` },
    declined: { Icon: MinusIcon, label: gt`Declined` },
    expired: { Icon: MinusIcon, label: gt`Expired` },
    closed: { Icon: MinusIcon, label: gt`No longer needed` },
  }[status];

  return (
    <section aria-label={title} className={AGENT_CARD}>
      <div className="flex min-w-0 flex-col gap-1 px-3.5 pt-2.5 pb-2 text-sm">
        <h4 className="font-medium wrap-anywhere">{title}</h4>
        {details.length > 0 ? (
          <ul className="flex max-h-80 min-w-0 flex-col gap-0.5 overflow-y-auto text-foreground/70">
            {details.map((detail, index) => (
              // Two details can read the same, and none ever moves.
              // oxlint-disable-next-line react/no-array-index-key
              <li key={index} className="whitespace-pre-wrap wrap-anywhere">
                {detail}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {error !== null ? (
        <p role="alert" className="px-3.5 pb-1 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-1 px-3.5 pb-3.5">
        {outcome !== null ? (
          <p
            role="status"
            className="flex flex-1 items-center gap-1.5 text-xs text-muted-foreground"
          >
            <outcome.Icon aria-hidden className="size-3.5" />
            {outcome.label}
          </p>
        ) : (
          <>
            <Button
              size="xs-pill"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void decide("decline")}
            >
              {isReport ? gt`Don't send` : gt`Decline`}
            </Button>
            <Button
              size="xs-pill"
              variant="inverse"
              disabled={busy}
              onClick={() => void decide("approve")}
            >
              {isReport ? gt`Send` : gt`Approve`}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
