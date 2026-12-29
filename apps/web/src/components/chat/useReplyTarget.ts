import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";
import { replyDraftId, useComposerDraftStore } from "../../composerDraftStore";
import { captureAssistantMessageOpening } from "~/lib/assistantTextSelection";
import { responseContextRecord } from "~/lib/composerContextRecords";
import { readResponseSubagents } from "../../state/entities";
import type { TimelineEntry } from "../../session-logic";

/**
 * Addresses the open thread's input: what it sends replies to the thread's latest message from the
 * agent, or to the message that started it. That reply is all that makes a message part of a thread.
 */
export function useReplyTarget(
  parent: ScopedThreadRef | null,
  rootId: string | null,
  entries: ReadonlyArray<TimelineEntry>,
) {
  const target = parent && rootId ? replyDraftId(parent, rootId) : null;
  const latest =
    entries.findLast((entry) => entry.kind === "message" && entry.message.role === "assistant") ??
    entries[0];
  const answered =
    latest?.kind === "message" && (latest.projectedItem || latest.message.cloud) ? latest : null;
  const text = answered?.message.text ?? "";
  // A cloud message has no turn item here, so it stands for itself.
  const itemId =
    answered?.projectedItem?.sourceItemId ??
    (answered ? TurnItemId.make(answered.message.id) : undefined);
  const answeredId = answered?.message.id;
  const addressed = useComposerDraftStore((store) =>
    target ? store.getComposerDraft(target)?.replyTo?.citation.messageId : undefined,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the stored draft of the thread's input addressed; sending clears it
  useEffect(() => {
    if (!parent || !target || !answeredId || !itemId || addressed === answeredId) return;
    const opening = captureAssistantMessageOpening(null, text);
    if (!opening) return;
    useComposerDraftStore.getState().setReplyTo(
      target,
      responseContextRecord({
        citation: { version: 1, ...parent, messageId: answeredId, ...opening },
        itemId,
        subagents: readResponseSubagents(parent, itemId),
      }),
    );
  }, [parent, target, answeredId, itemId, addressed, text]);
}
