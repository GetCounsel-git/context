import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ResponseContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { captureAssistantMessageOpening } from "~/lib/assistantTextSelection";
import { responseContextRecord } from "~/lib/composerContextRecords";
import { readResponseSubagents } from "../../state/entities";
import type { ChatMessage } from "../../types";

/** Puts the message's opening above the composer as the message being answered. */
export function replyToMessage(
  ownerDocument: Document,
  threadRef: ScopedThreadRef,
  onReplyToResponse: (response: ResponseContextRecord) => boolean,
  message: ChatMessage,
  itemId: TurnItemId,
) {
  // The meta row can sit below trailing tool rows, so the message may be virtualized away.
  const source = [
    ...ownerDocument.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
  ].find(
    (element) =>
      element.dataset.assistantCitationSource === message.id &&
      element.dataset.assistantCitationThread === threadRef.threadId &&
      element.dataset.assistantCitationEnvironment === threadRef.environmentId,
  );
  const opening = captureAssistantMessageOpening(source ?? null, message.text);
  if (!opening) return;
  onReplyToResponse(
    responseContextRecord({
      citation: { version: 1, ...threadRef, messageId: message.id, ...opening },
      itemId,
      subagents: readResponseSubagents(threadRef, itemId),
    }),
  );
}
