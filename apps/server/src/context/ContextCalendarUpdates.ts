/**
 * Desktop-only held calendar changes: an agent proposes, the whole proposal is kept here (a pending
 * change has nowhere to live in the calendar itself), and nothing reaches the calendar until the
 * user confirms the card. Gated on `IS_LOCAL_CONTEXT_MODE`; ContextCalendarUpdateActions applies.
 */
import {
  CalendarEventFields,
  type CalendarUpdateStatus,
  type CalendarUpdateView,
} from "@t3tools/contracts/calendarUpdate";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

export const initializeCalendarUpdateTable = Effect.fn("ContextCalendarUpdates.initializeTable")(
  function* (sql: SqlClient.SqlClient) {
    if (!IS_LOCAL_CONTEXT_MODE) return;
    yield* sql`
      CREATE TABLE IF NOT EXISTS context_calendar_updates (
        id TEXT PRIMARY KEY,
        origin_thread_id TEXT,
        provider TEXT NOT NULL CHECK (provider IN ('google', 'outlook')),
        account TEXT NOT NULL,
        calendar_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('create', 'update', 'cancel')),
        event_id TEXT,
        fields TEXT NOT NULL,
        original TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'applying', 'applied', 'discarded', 'failed')),
        error TEXT,
        applied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_context_calendar_updates_origin
      ON context_calendar_updates(origin_thread_id, created_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_context_calendar_updates_status_created
      ON context_calendar_updates(status, created_at)
    `;
  },
);

export const CalendarFieldsJson = Schema.fromJsonString(CalendarEventFields);
const decodeFields = Schema.decodeUnknownOption(CalendarFieldsJson);
const encodeFields = Schema.encodeEffect(CalendarFieldsJson);

export interface CalendarUpdateSqlRow {
  readonly id: string;
  readonly origin_thread_id: string | null;
  readonly provider: CalendarUpdateView["provider"];
  readonly account: string;
  readonly calendar_id: string | null;
  readonly kind: CalendarUpdateView["kind"];
  readonly event_id: string | null;
  readonly fields: string;
  readonly original: string | null;
  readonly status: CalendarUpdateStatus;
  readonly error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const EMPTY_FIELDS: CalendarEventFields = {
  title: "",
  start: "",
  end: "",
  timeZone: "UTC",
  allDay: false,
  location: "",
  description: "",
  attendees: [],
  addVideoMeeting: false,
};

/** A row as the card sees it; a damaged JSON column reads as empty, never as a crash. */
export const toCalendarUpdateView = (row: CalendarUpdateSqlRow): CalendarUpdateView => ({
  id: row.id,
  provider: row.provider,
  account: row.account,
  calendarId: row.calendar_id,
  kind: row.kind,
  eventId: row.event_id,
  fields: Option.getOrElse(decodeFields(row.fields), () => EMPTY_FIELDS),
  original: row.original === null ? null : Option.getOrNull(decodeFields(row.original)),
  status: row.status,
  error: row.error,
  originThreadId: row.origin_thread_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const SELECT_COLUMNS = `id, origin_thread_id, provider, account, calendar_id, kind, event_id,
  fields, original, status, error, created_at, updated_at`;

export const readCalendarUpdate = Effect.fn("ContextCalendarUpdates.read")(function* (
  sql: SqlClient.SqlClient,
  id: string,
) {
  const rows = yield* sql<CalendarUpdateSqlRow>`
    SELECT ${sql.literal(SELECT_COLUMNS)} FROM context_calendar_updates WHERE id = ${id}
  `;
  const row = rows[0];
  return row === undefined ? null : toCalendarUpdateView(row);
});

export const listCalendarUpdates = Effect.fn("ContextCalendarUpdates.list")(function* (
  sql: SqlClient.SqlClient,
  originThreadIds: ReadonlyArray<string>,
) {
  if (originThreadIds.length === 0) return [];
  const rows = yield* sql<CalendarUpdateSqlRow>`
    SELECT ${sql.literal(SELECT_COLUMNS)} FROM context_calendar_updates
    WHERE origin_thread_id IN ${sql.in(originThreadIds)}
    ORDER BY created_at ASC
  `;
  return rows.map(toCalendarUpdateView);
});

export interface CalendarUpdateProposal {
  readonly provider: CalendarUpdateView["provider"];
  readonly account: string;
  readonly calendarId: string | null;
  readonly kind: CalendarUpdateView["kind"];
  readonly eventId: string | null;
  readonly fields: CalendarEventFields;
  readonly original: CalendarEventFields | null;
  readonly originThreadId: string | null;
}

/** Problems that make a proposal unusable, in words an agent can fix; empty when it is fine. */
export function calendarProposalProblems(proposal: CalendarUpdateProposal): string[] {
  const problems: string[] = [];
  const { fields } = proposal;
  if (proposal.kind !== "create" && (proposal.eventId ?? "").trim() === "") {
    problems.push("An update or cancel needs the eventId of the existing event.");
  }
  if (proposal.kind === "cancel") return problems;
  if (fields.title.trim() === "") problems.push("Give the event a title.");
  const pattern = fields.allDay ? /^\d{4}-\d{2}-\d{2}$/u : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u;
  const shape = fields.allDay ? "YYYY-MM-DD" : "YYYY-MM-DDTHH:mm";
  if (!pattern.test(fields.start)) problems.push(`start must look like ${shape}.`);
  if (!pattern.test(fields.end)) problems.push(`end must look like ${shape}.`);
  if (pattern.test(fields.start) && pattern.test(fields.end)) {
    const backwards = fields.allDay ? fields.end < fields.start : fields.end <= fields.start;
    if (backwards) problems.push("end must come after start.");
  }
  if (!isValidTimeZone(fields.timeZone)) {
    problems.push("timeZone must be an IANA name such as Europe/London.");
  }
  const badGuest = fields.attendees.find((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email));
  if (badGuest !== undefined) problems.push(`"${badGuest}" is not an email address.`);
  return problems;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.trim() === "") return false;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

/**
 * Stores a new proposal. A newer pending proposal for the same event replaces an older one, as
 * on iOS, so the card the user acts on is always the latest.
 */
export const insertCalendarUpdate = Effect.fn("ContextCalendarUpdates.insert")(function* (
  sql: SqlClient.SqlClient,
  proposal: CalendarUpdateProposal,
) {
  yield* initializeCalendarUpdateTable(sql);
  const now = DateTime.formatIso(yield* DateTime.now);
  const fieldsJson = yield* encodeFields(proposal.fields).pipe(Effect.orDie);
  const originalJson =
    proposal.original === null ? null : yield* encodeFields(proposal.original).pipe(Effect.orDie);
  if (proposal.eventId !== null) {
    yield* sql`
      UPDATE context_calendar_updates
      SET status = 'discarded', error = 'Replaced by a newer proposal.', updated_at = ${now}
      WHERE provider = ${proposal.provider} AND event_id = ${proposal.eventId}
        AND status = 'pending'
    `;
  }
  // SQLite makes the random id, so no crypto service is needed here.
  const inserted = yield* sql<{ readonly id: string }>`
    INSERT INTO context_calendar_updates
      (id, origin_thread_id, provider, account, calendar_id, kind, event_id, fields, original,
       status, created_at, updated_at)
    VALUES
      (lower(hex(randomblob(16))), ${proposal.originThreadId}, ${proposal.provider}, ${proposal.account},
       ${proposal.calendarId}, ${proposal.kind}, ${proposal.eventId}, ${fieldsJson},
       ${originalJson}, 'pending', ${now}, ${now})
    RETURNING id
  `;
  const id = inserted[0]?.id;
  if (id === undefined) return yield* Effect.die("A calendar proposal was not stored.");
  const view = yield* readCalendarUpdate(sql, id);
  if (view === null) return yield* Effect.die("A calendar proposal vanished after insert.");
  return view;
});

/** Edits a pending proposal's fields. Returns false when it is no longer pending. */
export const updateCalendarUpdateFields = Effect.fn("ContextCalendarUpdates.updateFields")(
  function* (sql: SqlClient.SqlClient, id: string, fields: CalendarEventFields) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const json = yield* encodeFields(fields);
    const rows = yield* sql<{ readonly id: string }>`
      UPDATE context_calendar_updates SET fields = ${json}, error = NULL, updated_at = ${now}
      WHERE id = ${id} AND status IN ('pending', 'failed')
      RETURNING id
    `;
    return rows.length > 0;
  },
);

/**
 * Moves a proposal from one status to another only if it is still in an allowed one, so two
 * clicks can't both apply it. Returns whether this call made the change.
 */
export const transitionCalendarUpdate = Effect.fn("ContextCalendarUpdates.transition")(function* (
  sql: SqlClient.SqlClient,
  id: string,
  from: ReadonlyArray<CalendarUpdateStatus>,
  to: CalendarUpdateStatus,
  extra: { readonly error?: string | null; readonly eventId?: string } = {},
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const appliedAt = to === "applied" ? now : null;
  const rows = yield* sql<{ readonly id: string }>`
    UPDATE context_calendar_updates
    SET status = ${to},
        error = ${extra.error ?? null},
        event_id = COALESCE(${extra.eventId ?? null}, event_id),
        applied_at = COALESCE(${appliedAt}, applied_at),
        updated_at = ${now}
    WHERE id = ${id} AND status IN ${sql.in(from)}
    RETURNING id
  `;
  return rows.length > 0;
});

export const ProposalFields = Schema.Struct({
  title: Schema.optional(Schema.String).annotate({ description: "Event title." }),
  start: Schema.optional(Schema.String).annotate({
    description:
      "Start, wall-clock in timeZone: YYYY-MM-DDTHH:mm, or YYYY-MM-DD for an all-day event.",
  }),
  end: Schema.optional(Schema.String).annotate({
    description:
      "End, wall-clock in timeZone: YYYY-MM-DDTHH:mm, or for all-day the last day YYYY-MM-DD (inclusive).",
  }),
  timeZone: Schema.optional(Schema.String).annotate({
    description: "IANA time zone the times are in, e.g. Europe/London. Use the user's own.",
  }),
  allDay: Schema.optional(Schema.Boolean),
  location: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String).annotate({
    description: "Event notes or agenda, plain text.",
  }),
  attendees: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "Guest email addresses. For an update, the full list the event should have.",
  }),
  addVideoMeeting: Schema.optional(Schema.Boolean).annotate({
    description: "Add a Google Meet (Google) or Teams (Outlook) link.",
  }),
});
type ProposalFields = typeof ProposalFields.Type;

/** Fills a partial event: an update starts from the original, a new event from blanks. */
export function completeCalendarFields(
  partial: ProposalFields | undefined,
  base: CalendarEventFields | null,
): CalendarEventFields {
  const from = base ?? EMPTY_FIELDS;
  return {
    title: partial?.title ?? from.title,
    start: partial?.start ?? from.start,
    end: partial?.end ?? from.end,
    timeZone: partial?.timeZone ?? from.timeZone,
    allDay: partial?.allDay ?? from.allDay,
    location: partial?.location ?? from.location,
    description: partial?.description ?? from.description,
    attendees: partial?.attendees ?? from.attendees,
    addVideoMeeting: partial?.addVideoMeeting ?? false,
  };
}
