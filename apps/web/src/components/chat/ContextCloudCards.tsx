/** The chat's own cards for an email, a message and a calendar change, on what the cloud holds. */
import type { CalendarUpdateActionInput } from "@t3tools/contracts/calendarUpdate";
import type { ChatMessageActionInput } from "@t3tools/contracts/chatMessage";
import type { ContextCloudApproval } from "@t3tools/contracts/contextCloud";
import type { EmailDraftFields } from "@t3tools/contracts/emailDraft";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";

import { CalendarChangeCard } from "./CalendarUpdateCard";
import { HeldChatMessageCard } from "./ChatMessageCard";
import { ContextCloudApprovalCard, useDecide } from "./ContextCloudApprovalCard";
import { type CloudDraftLink, useCloudDraft } from "./contextCloudDrafts";
import { type EmailCardAction, HeldEmailCard } from "./EmailDraftCard";

export function CloudDraftCard({ from, id }: CloudDraftLink) {
  return from === "email" ? <CloudEmailCard id={id} /> : <CloudChatCard id={id} />;
}

function CloudEmailCard({ id }: { id: string }) {
  const gt = useGT();
  const { draft, discarded, missing, error, refresh, act, files } = useCloudDraft(
    "email",
    id,
    "email",
  );
  const gone = { ok: false, error: gt`This draft is gone.` } as const;
  const run = async (input: EmailCardAction) => {
    if (draft === null) return gone;
    const { fields } = draft;
    const changes = input.action === "update" ? changedFields(fields, input.fields) : {};
    // Edited back to how it was.
    if (input.action === "update" && Object.keys(changes).length === 0) {
      return { ok: true, draft: { status: draft.status, snapshot: fields } } as const;
    }
    const result = await (input.action === "update"
      ? act("save", { changes })
      : act(input.action === "send" ? "send" : "discard"));
    if ("error" in result) return { ok: false, error: result.error } as const;
    if (input.action === "delete") {
      return { ok: true, draft: { status: "discarded", snapshot: fields } } as const;
    }
    if (result.draft === null) return gone;
    const { status, fields: snapshot, error: problem } = result.draft;
    // Its reason, when there is one, already shows on the card.
    if (input.action === "send" && status === "pending" && problem === null) {
      return { ok: false, error: gt`It wasn't sent. Check it and try again.` } as const;
    }
    return { ok: true, draft: { status, snapshot } } as const;
  };
  return (
    <HeldEmailCard
      provider={null}
      bodySignature={draft?.bodySignature ?? null}
      signature={draft?.signature ?? null}
      problem={discarded ? null : (draft?.error ?? null)}
      source={{
        data:
          draft !== null
            ? {
                ok: true,
                draft: {
                  status: discarded ? "discarded" : draft.status,
                  snapshot: draft.fields,
                },
              }
            : missing
              ? gone
              : null,
        error,
        refresh,
        run,
        live: true,
        files,
      }}
    />
  );
}

/** Only what changed is saved, so that an unedited body keeps its links and layout. */
function changedFields(before: EmailDraftFields, after: EmailDraftFields) {
  const { subject, body, to, cc, bcc } = after;
  return {
    ...(subject === before.subject ? {} : { subject }),
    ...(body === before.body ? {} : { body }),
    ...(Equal.equals(to, before.to) ? {} : { to }),
    ...(Equal.equals(cc, before.cc) ? {} : { cc }),
    ...(Equal.equals(bcc, before.bcc) ? {} : { bcc }),
  };
}

function CloudChatCard({ id }: { id: string }) {
  const gt = useGT();
  const { draft, discarded, missing, error, refresh, act, files } = useCloudDraft(
    "outbox",
    id,
    "chat",
  );
  const gone = { ok: false, error: gt`This message is gone.` } as const;
  const run = async (input: ChatMessageActionInput) => {
    if (draft === null) return gone;
    const { message } = draft;
    if (input.action === "get") return { ok: true, message } as const;
    const changes =
      input.action === "update"
        ? {
            ...(input.fields.text === message.fields.text ? {} : { text: input.fields.text }),
            ...(input.fields.broadcast === message.fields.broadcast
              ? {}
              : { broadcast: input.fields.broadcast }),
          }
        : {};
    if (input.action === "update" && Object.keys(changes).length === 0) {
      return { ok: true, message } as const;
    }
    const result = await (input.action === "update" ? act("save", { changes }) : act(input.action));
    if ("error" in result) return { ok: false, error: result.error } as const;
    if (input.action === "discard") {
      return { ok: true, message: { ...message, status: "discarded" } } as const;
    }
    if (result.draft === null) return gone;
    if (input.action === "send" && result.draft.message.status === "pending") {
      return { ok: false, error: gt`It wasn't sent. Check it and try again.` } as const;
    }
    return { ok: true, message: result.draft.message } as const;
  };
  const platform = draft?.message.platform ?? "slack";
  return (
    <HeldChatMessageCard
      messageId={id}
      search={async (sign, query) => {
        const cloud = window.desktopBridge?.contextCloud;
        const type = sign === "#" ? "channels" : "people";
        const result = await cloud?.({ type, platform, query }).catch(() => null);
        if (result?.type === "channels") return result.channels;
        return result?.type === "people" ? result.people : null;
      }}
      source={{
        data:
          draft !== null
            ? {
                ok: true,
                message: discarded ? { ...draft.message, status: "discarded" } : draft.message,
              }
            : missing
              ? gone
              : null,
        error,
        refresh,
        run,
        live: true,
        files,
      }}
    />
  );
}

/** A calendar change as the calendar card; anything else, or once it is over, as its summary. */
export function CloudApprovalCard({ approval }: { approval: ContextCloudApproval }) {
  const { draftId, status } = approval;
  const open = status === "pending" || status === "approved" || status === "applied";
  return draftId !== undefined && open ? (
    <CloudCalendarCard approval={approval} draftId={draftId} />
  ) : (
    <ContextCloudApprovalCard approval={approval} />
  );
}

const CALENDAR_STATUS = { pending: "pending", approved: "applying", applied: "applied" } as const;

function CloudCalendarCard({
  approval,
  draftId,
}: {
  approval: ContextCloudApproval;
  draftId: string;
}) {
  const { draft, missing, error, refresh } = useCloudDraft("outbox", draftId, "calendar");
  const decide = useDecide(approval);
  const held = draft?.update;
  const unclear =
    held !== undefined &&
    (held.fields.start === "" || (held.kind === "update" && held.original === null));
  // The summary says all of it when the event itself can't be drawn.
  if (missing || error !== null || unclear) return <ContextCloudApprovalCard approval={approval} />;
  const update =
    held === undefined
      ? null
      : {
          ...held,
          status:
            approval.status in CALENDAR_STATUS
              ? CALENDAR_STATUS[approval.status as keyof typeof CALENDAR_STATUS]
              : ("discarded" as const),
        };
  return (
    <CalendarChangeCard
      updateId={draftId}
      fixed
      source={{
        data: update === null ? null : { ok: true, update },
        error: null,
        refresh,
        run: async (input: CalendarUpdateActionInput) => {
          const failure = await decide(input.action === "discard" ? "decline" : "approve");
          if (failure !== null) return { ok: false, error: failure };
          return update === null ? { ok: false, error: "" } : { ok: true, update };
        },
        live: true,
      }}
    />
  );
}
