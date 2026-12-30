/** Drafts and calendar changes from the cloud, in the shapes the chat's cards take. */
import type { CalendarEventFields } from "@t3tools/contracts/calendarUpdate";
import type { ContextCloudDraft } from "@t3tools/contracts/contextCloud";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const Send = Schema.Struct({ status: Schema.String });

const readEmail = Schema.decodeUnknownSync(
  Schema.Struct({
    subject: Schema.NullOr(Schema.String),
    to: Schema.Array(Schema.String),
    cc: Schema.Array(Schema.String),
    bcc: Schema.Array(Schema.String),
    editable_body: Schema.String,
    signature: Schema.NullOr(Schema.String),
    mobile_signature_paragraphs: Schema.optional(Schema.NullOr(Schema.Number)),
    attachments: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        type: Schema.NullOr(Schema.String),
        file_version_id: Schema.String,
      }),
    ),
    updated_at: Schema.String,
    send: Send,
  }),
);

const Event = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  start_at: Schema.NullOr(Schema.String),
  end_at: Schema.NullOr(Schema.String),
  location: Schema.NullOr(Schema.String),
  attendees: Schema.Array(Schema.String),
});

const Calendar = Schema.Struct({
  ...Event.fields,
  kind: Schema.Literals(["create", "edit", "delete"]),
  provider: Schema.Literals(["gcal", "outlook_calendar"]),
  timezone: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
  outside_firm: Schema.Array(Schema.String),
  recurrence: Schema.NullOr(Schema.String),
  meeting: Schema.NullOr(Schema.String),
  scope: Schema.NullOr(Schema.String),
  before: Schema.NullOr(Event),
});

const readOutbox = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    destination: Schema.String,
    kind: Schema.Literals(["channel", "dm", "group_dm", "calendar_event"]),
    target_label: Schema.NullOr(Schema.String),
    is_external: Schema.optional(Schema.NullOr(Schema.Boolean)),
    text: Schema.String,
    mentions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    channels: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    in_thread: Schema.Boolean,
    broadcast: Schema.Boolean,
    editable: Schema.Boolean,
    calendar: Schema.NullOr(Calendar),
    created_at: Schema.NullOr(Schema.String),
    updated_at: Schema.NullOr(Schema.String),
    attachments: Schema.Array(
      Schema.Struct({ name: Schema.String, file_version_id: Schema.String }),
    ),
    send: Send,
  }),
);

const SENDING = new Set(["scheduled", "sending"]);

const sendError = (status: string) =>
  status === "failed"
    ? "Try again."
    : status === "unconfirmed"
      ? "Check whether it arrived before sending it again."
      : null;

/**
 * The signature a body closes with, given how many paragraphs it takes. One in the person's own
 * words is sent looking like the rest of the message, so only the default line is set apart.
 */
function closingSignature(body: string, paragraphs: number) {
  if (paragraphs < 1) return null;
  const signature = body
    .trimEnd()
    .split(/\n(?:[ \t]*\n)+/)
    .slice(-paragraphs)
    .join("\n\n");
  return signature.startsWith("Sent via ") ? signature : null;
}

export function toEmailDraft(payload: unknown): ContextCloudDraft {
  const draft = readEmail(payload);
  const { status } = draft.send;
  return {
    kind: "email",
    version: draft.updated_at,
    fields: {
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      subject: draft.subject ?? "",
      body: draft.editable_body,
      attachments: draft.attachments.map(({ name, type, file_version_id }) => ({
        id: file_version_id,
        filename: name,
        mimeType: type ?? "application/octet-stream",
        size: 0,
        cached: true,
      })),
    },
    bodySignature: closingSignature(draft.editable_body, draft.mobile_signature_paragraphs ?? 0),
    signature: draft.signature,
    status: SENDING.has(status) ? "sending" : status === "sent" ? "sent" : "pending",
    error: sendError(status),
  };
}

const DAY_MS = 24 * 60 * 60_000;

/** `YYYY-MM-DDTHH:mm` where they are, or the day itself for an all-day event. */
function wallClock(value: string | null, timeZone: string) {
  if (value === null) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  // A time with no zone was already written in theirs.
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return value.slice(0, 16);
  const at = Date.parse(value);
  if (Number.isNaN(at)) return "";
  // Swedish writes "2026-01-31 09:30".
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
    .format(at)
    .replace(" ", "T");
}

function eventFields(
  event: typeof Event.Type,
  extra: { readonly timeZone: string; readonly notes: string; readonly meeting: boolean },
): CalendarEventFields {
  const start = wallClock(event.start_at, extra.timeZone);
  const end = wallClock(event.end_at, extra.timeZone);
  const allDay = start.length === 10;
  // An all-day event's end is the morning after; the card names the last day.
  const lastDay =
    allDay && end.length === 10 && end > start
      ? wallClock(DateTime.formatIso(DateTime.makeUnsafe(Date.parse(end) - DAY_MS)), "UTC").slice(
          0,
          10,
        )
      : start;
  return {
    title: event.title ?? "",
    start,
    end: allDay ? lastDay : end,
    timeZone: extra.timeZone,
    allDay,
    location: event.location ?? "",
    description: extra.notes,
    attendees: event.attendees,
    addVideoMeeting: extra.meeting,
  };
}

const validZone = (zone: string | null) => {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone ?? "UTC" }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
};

const KINDS = { create: "create", edit: "update", delete: "cancel" } as const;
/** Which events of a series it touches: the one thing a picture of one event can't show. */
const SCOPES: Record<string, string> = {
  this: "This event only",
  following: "This and every later event",
  all: "The entire series, past events included",
};

export function toOutboxDraft(payload: unknown): ContextCloudDraft {
  const message = readOutbox(payload);
  const { id, calendar } = message;
  const createdAt = message.created_at ?? "";
  const updatedAt = message.updated_at ?? "";
  if (calendar !== null) {
    const timeZone = validZone(calendar.timezone);
    const notes = calendar.notes ?? "";
    return {
      kind: "calendar",
      version: updatedAt,
      update: {
        id,
        provider: calendar.provider === "gcal" ? "google" : "outlook",
        account: "",
        calendarId: null,
        kind: KINDS[calendar.kind],
        eventId: null,
        fields: eventFields(calendar, { timeZone, notes, meeting: calendar.meeting !== null }),
        original:
          calendar.before === null
            ? null
            : eventFields(calendar.before, {
                timeZone,
                notes: "",
                meeting: calendar.meeting === "has",
              }),
        status: "pending",
        error: null,
        originThreadId: null,
        createdAt,
        updatedAt,
        outside: calendar.outside_firm,
        repeats: [calendar.recurrence, SCOPES[calendar.scope ?? ""]].filter(
          (part): part is string => typeof part === "string" && part !== "",
        ),
      },
    };
  }
  if (message.kind === "calendar_event")
    throw new Error("A calendar change came without its event");
  if (message.destination !== "slack" && message.destination !== "teams") {
    throw new Error("Unexpected destination");
  }
  const { status } = message.send;
  return {
    kind: "chat",
    version: updatedAt,
    message: {
      id,
      platform: message.destination,
      workspace: "",
      kind: message.in_thread && message.kind === "channel" ? "thread_reply" : message.kind,
      destination: {
        id: "",
        name: message.target_label ?? "",
        teamId: null,
        threadId: null,
        threadExcerpt: null,
        isPrivate: false,
        isExternal: message.is_external === true,
        people: [],
      },
      fields: { text: message.text, broadcast: message.broadcast },
      mentions: Object.entries(message.mentions ?? {}).map(([personId, name]) => ({
        id: personId,
        name,
        external: false,
      })),
      channels: Object.entries(message.channels ?? {}).map(([channelId, name]) => ({
        id: channelId,
        name,
      })),
      status: SENDING.has(status)
        ? "sending"
        : status === "sent"
          ? "sent"
          : status === "failed" || status === "unconfirmed"
            ? "failed"
            : "pending",
      error: sendError(status),
      permalink: null,
      originThreadId: null,
      createdAt,
      updatedAt,
      files: message.attachments.map(({ name, file_version_id }) => ({
        id: file_version_id,
        name,
      })),
      locked: !message.editable,
    },
  };
}
