import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { CalendarEventFields } from "@t3tools/contracts/calendarUpdate";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

// The table only exists in desktop mode, which is read once when the module loads.
vi.hoisted(() => {
  process.env.T3CODE_CONTEXT_MODE = "local";
});

import {
  calendarProposalProblems,
  completeCalendarFields,
  insertCalendarUpdate,
  listCalendarUpdates,
  readCalendarUpdate,
  transitionCalendarUpdate,
  updateCalendarUpdateFields,
  type CalendarUpdateProposal,
} from "./ContextCalendarUpdates.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const event: CalendarEventFields = {
  title: "Planning",
  start: "2026-12-22T14:00",
  end: "2026-12-22T15:30",
  timeZone: "Europe/London",
  allDay: false,
  location: "Room 2",
  description: "",
  attendees: ["bob@example.com"],
  addVideoMeeting: false,
};

const proposal = (overrides: Partial<CalendarUpdateProposal> = {}): CalendarUpdateProposal => ({
  provider: "google",
  account: "me@example.com",
  calendarId: null,
  kind: "create",
  eventId: null,
  fields: event,
  original: null,
  originThreadId: "thread-a",
  ...overrides,
});

layer("ContextCalendarUpdates store", (it) => {
  it.effect("holds a new proposal as pending and lists it by its thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertCalendarUpdate(sql, proposal());
      assert.strictEqual(view.status, "pending");
      assert.deepStrictEqual(view.fields, event);
      assert.match(view.id, /^[0-9a-f]{32}$/u);
      const listed = yield* listCalendarUpdates(sql, ["thread-a"]);
      assert.isTrue(listed.some((row) => row.id === view.id));
      assert.deepStrictEqual(yield* listCalendarUpdates(sql, ["thread-other"]), []);
    }),
  );

  it.effect("replaces an older pending proposal for the same event", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const base = { kind: "update" as const, eventId: "evt-1", original: event };
      const first = yield* insertCalendarUpdate(sql, proposal(base));
      const second = yield* insertCalendarUpdate(
        sql,
        proposal({ ...base, fields: { ...event, title: "Planning (moved)" } }),
      );
      assert.strictEqual((yield* readCalendarUpdate(sql, first.id))?.status, "discarded");
      assert.strictEqual((yield* readCalendarUpdate(sql, second.id))?.status, "pending");
    }),
  );

  it.effect("lets only one caller claim a proposal for applying", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertCalendarUpdate(sql, proposal());
      const claims = yield* Effect.all(
        [
          transitionCalendarUpdate(sql, view.id, ["pending", "failed"], "applying"),
          transitionCalendarUpdate(sql, view.id, ["pending", "failed"], "applying"),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(claims.toSorted(), [false, true]);
      const done = yield* transitionCalendarUpdate(sql, view.id, ["applying"], "applied", {
        eventId: "new-event",
      });
      assert.isTrue(done);
      const applied = yield* readCalendarUpdate(sql, view.id);
      assert.strictEqual(applied?.status, "applied");
      assert.strictEqual(applied?.eventId, "new-event");
    }),
  );

  it.effect("edits a pending proposal but not an applied or discarded one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertCalendarUpdate(sql, proposal());
      assert.isTrue(yield* updateCalendarUpdateFields(sql, view.id, { ...event, title: "New" }));
      assert.strictEqual((yield* readCalendarUpdate(sql, view.id))?.fields.title, "New");
      yield* transitionCalendarUpdate(sql, view.id, ["pending"], "discarded");
      assert.isFalse(yield* updateCalendarUpdateFields(sql, view.id, event));
      assert.strictEqual((yield* readCalendarUpdate(sql, view.id))?.fields.title, "New");
    }),
  );
});

it("reports what makes a proposal unusable", () => {
  assert.deepStrictEqual(calendarProposalProblems(proposal()), []);
  assert.include(
    calendarProposalProblems(proposal({ kind: "update" })).join(" "),
    "needs the eventId",
  );
  assert.include(
    calendarProposalProblems(proposal({ fields: { ...event, end: "2026-12-22T13:00" } })).join(" "),
    "end must come after start",
  );
  assert.include(
    calendarProposalProblems(proposal({ fields: { ...event, timeZone: "Mars/Base" } })).join(" "),
    "IANA",
  );
  assert.include(
    calendarProposalProblems(proposal({ fields: { ...event, attendees: ["not-an-email"] } })).join(
      " ",
    ),
    "not-an-email",
  );
  // A one-day all-day event ends on the same day.
  assert.deepStrictEqual(
    calendarProposalProblems(
      proposal({ fields: { ...event, allDay: true, start: "2026-12-24", end: "2026-12-24" } }),
    ),
    [],
  );
  // A cancel needs only the event.
  assert.deepStrictEqual(
    calendarProposalProblems(
      proposal({ kind: "cancel", eventId: "evt-1", fields: { ...event, title: "" } }),
    ),
    [],
  );
});

it("fills an update's missing fields from the event as it is", () => {
  const filled = completeCalendarFields(
    { start: "2026-12-23T10:00", end: "2026-12-23T11:00" },
    event,
  );
  assert.strictEqual(filled.title, "Planning");
  assert.strictEqual(filled.start, "2026-12-23T10:00");
  assert.deepStrictEqual(filled.attendees, ["bob@example.com"]);
  assert.isFalse(filled.addVideoMeeting);
});
