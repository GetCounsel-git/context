import * as Schema from "effect/Schema";

/**
 * Context desktop's pending calendar updates: an agent proposes adding, changing or cancelling an
 * event, Context holds the proposal locally, and nothing reaches the calendar until the user
 * confirms it on the card.
 */
export const CalendarUpdateProvider = Schema.Literals(["google", "outlook"]);
export type CalendarUpdateProvider = typeof CalendarUpdateProvider.Type;

export const CalendarUpdateKind = Schema.Literals(["create", "update", "cancel"]);
export type CalendarUpdateKind = typeof CalendarUpdateKind.Type;

export const CalendarUpdateStatus = Schema.Literals([
  "pending",
  "applying",
  "applied",
  "discarded",
  "failed",
]);
export type CalendarUpdateStatus = typeof CalendarUpdateStatus.Type;

/**
 * An event as proposed. Times are wall-clock in `timeZone`: `YYYY-MM-DDTHH:mm` for a timed
 * event, `YYYY-MM-DD` for an all-day one, where `end` is the last day (inclusive).
 */
export const CalendarEventFields = Schema.Struct({
  title: Schema.String,
  start: Schema.String,
  end: Schema.String,
  timeZone: Schema.String,
  allDay: Schema.Boolean,
  location: Schema.String,
  description: Schema.String,
  attendees: Schema.Array(Schema.String),
  /** Add a Google Meet or Teams link when the event is created or changed. */
  addVideoMeeting: Schema.Boolean,
});
export type CalendarEventFields = typeof CalendarEventFields.Type;

export const CalendarUpdateView = Schema.Struct({
  id: Schema.String,
  provider: CalendarUpdateProvider,
  account: Schema.String,
  calendarId: Schema.NullOr(Schema.String),
  kind: CalendarUpdateKind,
  /** The event an update or cancel changes; null for a new event until it is added. */
  eventId: Schema.NullOr(Schema.String),
  fields: CalendarEventFields,
  /** The event as it was, for an update or cancel, so the card can show what changes. */
  original: Schema.NullOr(CalendarEventFields),
  status: CalendarUpdateStatus,
  error: Schema.NullOr(Schema.String),
  originThreadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** Who outside the organization hears of it, when that is known rather than read off the addresses. */
  outside: Schema.optionalKey(Schema.Array(Schema.String)),
  /** How it repeats, and which events of the series change. */
  repeats: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type CalendarUpdateView = typeof CalendarUpdateView.Type;

const target = { id: Schema.String };

export const CalendarUpdateActionInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("get"), ...target }),
  /** Edits the held proposal only; the calendar is untouched. */
  Schema.Struct({ action: Schema.Literal("update"), ...target, fields: CalendarEventFields }),
  /** The user's confirmation: the one step that writes to the calendar. */
  Schema.Struct({ action: Schema.Literal("apply"), ...target }),
  Schema.Struct({ action: Schema.Literal("discard"), ...target }),
]);
export type CalendarUpdateActionInput = typeof CalendarUpdateActionInput.Type;

export const CalendarUpdateActionResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), update: CalendarUpdateView }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);
export type CalendarUpdateActionResult = typeof CalendarUpdateActionResult.Type;

/** The proposals made by some threads: the main chat shows each worker's by this. */
export const CalendarUpdateListInput = Schema.Struct({
  originThreadIds: Schema.Array(Schema.String),
});
export type CalendarUpdateListInput = typeof CalendarUpdateListInput.Type;

export const CalendarUpdateListResult = Schema.Struct({
  updates: Schema.Array(CalendarUpdateView),
});
export type CalendarUpdateListResult = typeof CalendarUpdateListResult.Type;
