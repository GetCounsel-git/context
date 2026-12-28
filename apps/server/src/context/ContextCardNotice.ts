/**
 * Desktop only: when the user acts on an email draft or calendar card (sends, deletes, applies,
 * discards, or an apply fails), the orchestrator gets a short silent note. Those clicks are not
 * thread turns, so without this it would only know what the worker last said.
 */
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CalendarUpdateView } from "@t3tools/contracts/calendarUpdate";
import type { ChatMessageView } from "@t3tools/contracts/chatMessage";
import type { EmailDraftView } from "@t3tools/contracts/emailDraft";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  IS_LOCAL_CONTEXT_MODE,
  inboundAttribute,
  isContextCoordinatorThread,
} from "./ContextMode.ts";

const when = (fields: CalendarUpdateView["fields"]) =>
  fields.allDay
    ? fields.start === fields.end
      ? `${fields.start}, all day`
      : `${fields.start} to ${fields.end}, all day`
    : `${fields.start.replace("T", " ")} to ${fields.end.replace("T", " ")} (${fields.timeZone})`;

/** The note for a calendar card the user just acted on, or null when nothing worth noting changed. */
export function calendarCardNoticeText(
  action: "apply" | "discard",
  view: CalendarUpdateView,
): string | null {
  const title = view.fields.title.trim() === "" ? "(no title)" : view.fields.title.trim();
  const change =
    view.kind === "create"
      ? "new event"
      : view.kind === "update"
        ? "change to event"
        : "cancellation of event";
  const details = `"${title}", ${when(view.fields)}, ${view.account}`;
  if (action === "discard") {
    return view.status === "discarded"
      ? `The user discarded the proposed ${change} ${details}. Nothing changed on the calendar.`
      : null;
  }
  if (view.status === "applied") {
    return view.kind === "cancel"
      ? `The user confirmed the cancellation: ${details} is now cancelled on the calendar.`
      : `The user confirmed the ${change}: the calendar now has ${details}.`;
  }
  if (view.status === "failed") {
    return `The user tried to apply the proposed ${change} ${details}, but it failed: ${view.error ?? "unknown error"}. The calendar is unchanged.`;
  }
  return null;
}

/** The note for a Slack or Teams message card the user just acted on, or null when nothing changed. */
export function chatMessageCardNoticeText(
  action: "send" | "discard",
  view: ChatMessageView,
): string | null {
  const platform = view.platform === "slack" ? "Slack" : "Teams";
  const where =
    view.kind === "thread_reply"
      ? `a thread in ${view.destination.name}`
      : view.kind === "channel"
        ? view.destination.name
        : `a message to ${view.destination.name}`;
  const excerpt = view.fields.text.trim().replace(/\s+/gu, " ");
  const details = `${platform} ${where}: "${excerpt.length > 160 ? `${excerpt.slice(0, 157)}…` : excerpt}"`;
  if (action === "discard") {
    return view.status === "discarded"
      ? `The user discarded the proposed ${details}. Nothing was posted.`
      : null;
  }
  if (view.status === "sent") return `The user sent the proposed ${details}.`;
  if (view.status === "failed") {
    return `The user tried to send the proposed ${details}, but it failed: ${view.error ?? "unknown error"}. Nothing was posted.`;
  }
  return null;
}

/** The note for an email draft card the user just acted on, or null when nothing worth noting changed. */
export function emailCardNoticeText(
  action: "send" | "delete",
  view: EmailDraftView,
): string | null {
  const subject = view.snapshot?.subject.trim() || "(no subject)";
  const to = view.snapshot?.to.join(", ") || "no recipients";
  const details = `"${subject}" to ${to}, from ${view.account}`;
  if (action === "send" && view.status === "sent")
    return `The user sent the email draft ${details}.`;
  if (action === "delete" && view.status === "discarded") {
    return `The user deleted the email draft ${details}. It was not sent.`;
  }
  return null;
}

/** The silent wake the orchestrator gets; `thread` names the worker that made the card, when one did. */
export function cardNoticeMessage(input: {
  readonly ref: string | null;
  readonly threadTitle: string | null;
  readonly text: string;
}): string {
  return `<inbound_message channel="card"${inboundAttribute("ref", input.ref)}${inboundAttribute("thread", input.threadTitle)} mode="silent">\nThe user acted on a card. They saw the result on the card, so don't message them about it; keep it in mind as the latest state.\n\n${input.text.replaceAll("</inbound_message", "&lt;/inbound_message")}\n</inbound_message>`;
}

/** The thread that made an email draft, from the tracked drafts table; null when unknown. */
export const emailDraftOriginThread = (
  sql: SqlClient.SqlClient,
  view: Pick<EmailDraftView, "provider" | "draftId">,
) =>
  sql<{ readonly origin_thread_id: string | null }>`
    SELECT origin_thread_id FROM context_email_drafts
    WHERE provider = ${view.provider} AND draft_id = ${view.draftId}
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows[0]?.origin_thread_id ?? null),
    Effect.orElseSucceed(() => null),
  );

export const makeContextCardNotifier = Effect.gen(function* () {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  /** Sends a silent note to the orchestrator that owns `originThreadId`; never fails. */
  const notify = Effect.fn("ContextCardNotice.notify")(
    function* (originThreadId: string | null, text: string | null) {
      if (!IS_LOCAL_CONTEXT_MODE || originThreadId === null || text === null) return;
      const shell = yield* projectionStore.getThreadShell(originThreadId as ThreadId);
      if (shell === null) return;
      const isCoordinator = isContextCoordinatorThread(shell.id);
      const parent = shell.lineage.parentThreadId;
      const coordinatorId = isCoordinator
        ? shell.id
        : parent !== null && isContextCoordinatorThread(parent)
          ? parent
          : null;
      if (coordinatorId === null) return;
      const key = `context-card-notice:${yield* random.uuidV4()}`;
      yield* threads.sendToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(key),
        threadId: coordinatorId,
        messageId: MessageId.make(key),
        senderThreadId: shell.id,
        text: cardNoticeMessage({
          ref: null,
          threadTitle: isCoordinator ? null : shell.title.replaceAll('"', "'"),
          text,
        }),
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Card notice to the orchestrator failed", { cause }),
    ),
  );

  return { notify };
});
