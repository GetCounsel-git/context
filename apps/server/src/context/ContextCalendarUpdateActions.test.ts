import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { CalendarEventFields, CalendarUpdateView } from "@t3tools/contracts/calendarUpdate";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

// Actions only run in desktop mode, which is read once when the module loads.
vi.hoisted(() => {
  process.env.T3CODE_CONTEXT_MODE = "local";
});

import {
  CALENDAR_WRITE_TOOLS,
  changedCalendarFields,
  createdEventId,
  makeContextCalendarUpdateActions,
  nextDay,
  outlookArguments,
  readCalendarToolOutcome,
} from "./ContextCalendarUpdateActions.ts";
import { insertCalendarUpdate, readCalendarUpdate } from "./ContextCalendarUpdates.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const event: CalendarEventFields = {
  title: "Planning",
  start: "2026-12-22T14:00",
  end: "2026-12-22T15:30",
  timeZone: "Europe/London",
  allDay: false,
  location: "Room 2",
  description: "Agenda",
  attendees: ["bob@example.com"],
  addVideoMeeting: false,
};

/** One stream-json transcript line: the assistant calling a tool, or its result. */
const toolUse = (name: string, input: unknown) =>
  JSON.stringify({ message: { content: [{ type: "tool_use", name, input }] } });
const toolResult = (text: string, isError = false) =>
  JSON.stringify({
    message: { content: [{ type: "tool_result", is_error: isError, content: [{ text }] }] },
  });

/** A spawner that records each run and answers with a fixed transcript. */
const fakeSpawner = (transcript: string) => {
  const runs: string[][] = [];
  const spawner = {
    spawn: (command: { readonly args: ReadonlyArray<string> }) =>
      Effect.sync(() => {
        runs.push([...command.args]);
        return {
          stdout: Stream.make(new TextEncoder().encode(transcript)),
          exitCode: Effect.succeed(0),
        };
      }),
  } as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"];
  return { spawner, runs };
};

const makeActions = (sql: SqlClient.SqlClient, transcript: string) => {
  const { spawner, runs } = fakeSpawner(transcript);
  const actions = makeContextCalendarUpdateActions({
    sql,
    spawner,
    fileSystem: { makeDirectory: () => Effect.void } as unknown as FileSystem.FileSystem,
    path: { join: (...parts: string[]) => parts.join("/") } as unknown as Path.Path,
    cacheDir: "/tmp/context-test",
  });
  return { actions, runs };
};

const newProposal = (sql: SqlClient.SqlClient, provider: "google" | "outlook" = "outlook") =>
  insertCalendarUpdate(sql, {
    provider,
    account: "me@example.com",
    calendarId: null,
    kind: "create",
    eventId: null,
    fields: event,
    original: null,
    originThreadId: "thread-a",
  });

layer("ContextCalendarUpdateActions", (it) => {
  it.effect("never reaches the calendar when a change is read, edited or discarded", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* newProposal(sql);
      const { actions, runs } = makeActions(sql, "");
      assert.isTrue((yield* actions.run({ action: "get", id: view.id })).ok);
      const edited = yield* actions.run({
        action: "update",
        id: view.id,
        fields: { ...event, title: "Planning v2" },
      });
      assert.isTrue(edited.ok && edited.update.fields.title === "Planning v2");
      assert.isTrue((yield* actions.run({ action: "discard", id: view.id })).ok);
      assert.strictEqual(runs.length, 0);
      // A discarded change can't be applied after all.
      const late = yield* actions.run({ action: "apply", id: view.id });
      assert.isFalse(late.ok);
      assert.strictEqual(runs.length, 0);
    }),
  );

  it.effect("applies a confirmed change with exactly one connector tool, once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* newProposal(sql);
      const tool = CALENDAR_WRITE_TOOLS.outlook.create;
      const { actions, runs } = makeActions(
        sql,
        [toolUse(tool, { subject: "Planning" }), toolResult('{"id":"AAMk-new"}')].join("\n"),
      );
      const applied = yield* actions.run({ action: "apply", id: view.id });
      assert.isTrue(applied.ok);
      assert.strictEqual(runs.length, 1);
      const args = runs[0] ?? [];
      assert.strictEqual(args[args.indexOf("--allowedTools") + 1], tool);
      assert.strictEqual(args[args.indexOf("--tools") + 1], "");
      const after = yield* readCalendarUpdate(sql, view.id);
      assert.strictEqual(after?.status, "applied");
      assert.strictEqual(after?.eventId, "AAMk-new");
      // A second confirm doesn't apply it again.
      assert.isFalse((yield* actions.run({ action: "apply", id: view.id })).ok);
      assert.strictEqual(runs.length, 1);
    }),
  );

  it.effect("marks a change failed, retryable, when the connector isn't reached", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* newProposal(sql, "google");
      const { actions } = makeActions(sql, "");
      const result = yield* actions.run({ action: "apply", id: view.id });
      assert.isFalse(result.ok);
      const after = yield* readCalendarUpdate(sql, view.id);
      assert.strictEqual(after?.status, "failed");
      assert.include(after?.error ?? "", "could not reach the calendar");
    }),
  );
});

it("reads a transcript's calls, results and target", () => {
  const tool = CALENDAR_WRITE_TOOLS.outlook.update;
  const right = readCalendarToolOutcome(
    [toolUse(tool, { eventId: "evt-1", subject: "x" }), toolResult("{}")].join("\n"),
    tool,
    "evt-1",
  );
  assert.deepStrictEqual(right, { calls: 1, wrongTarget: false, isError: false, text: "{}" });
  const wrong = readCalendarToolOutcome(toolUse(tool, { eventId: "evt-2" }), tool, "evt-1");
  assert.isTrue(wrong.wrongTarget);
  const failed = readCalendarToolOutcome(toolResult("Forbidden", true), tool, null);
  assert.isTrue(failed.isError);
  assert.strictEqual(failed.calls, 0);
});

it("builds Outlook's arguments, sending only what an update changes", () => {
  const view: CalendarUpdateView = {
    id: "1",
    provider: "outlook",
    account: "me@example.com",
    calendarId: null,
    kind: "update",
    eventId: "evt-1",
    fields: { ...event, start: "2026-12-22T16:00", end: "2026-12-22T17:00" },
    original: event,
    status: "pending",
    error: null,
    originThreadId: "thread-a",
    createdAt: "",
    updatedAt: "",
  };
  assert.deepStrictEqual(outlookArguments(view), {
    eventId: "evt-1",
    start: { dateTime: "2026-12-22T16:00:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-12-22T17:00:00", timeZone: "Europe/London" },
    isAllDay: false,
  });
  const allDay = outlookArguments({
    ...view,
    kind: "create",
    eventId: null,
    original: null,
    fields: { ...event, allDay: true, start: "2026-12-31", end: "2026-12-31" },
  });
  // Outlook ends an all-day event at midnight after its last day.
  assert.deepStrictEqual(allDay.end, {
    dateTime: "2027-01-01T00:00:00",
    timeZone: "Europe/London",
  });
  assert.deepStrictEqual(outlookArguments({ ...view, kind: "cancel" }), { eventId: "evt-1" });
});

it("finds what changed, the next day and a created event's id", () => {
  assert.deepStrictEqual(
    [...changedCalendarFields(event, { ...event, location: "Room 3" })],
    ["location"],
  );
  assert.deepStrictEqual(
    [...changedCalendarFields(event, { ...event, attendees: ["BOB@example.com"] })],
    [],
  );
  assert.strictEqual(nextDay("2028-02-28"), "2028-02-29");
  assert.strictEqual(nextDay("2027-02-28"), "2027-03-01");
  assert.strictEqual(createdEventId('{"id": "AAMk=="}'), "AAMk==");
  assert.isNull(createdEventId("done"));
});
