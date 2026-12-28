/**
 * Desktop only: read, edit, apply or discard a held calendar change from its card. `apply`, which
 * only the card's confirm calls, is the one path that writes to a calendar, through a one-shot
 * headless Claude allowed exactly one connector tool; thread sessions can only propose.
 */
import type {
  CalendarEventFields,
  CalendarUpdateActionInput,
  CalendarUpdateActionResult,
  CalendarUpdateListInput,
  CalendarUpdateListResult,
  CalendarUpdateView,
} from "@t3tools/contracts/calendarUpdate";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { stripServerAuthEnv } from "@t3tools/shared/serverAuthEnv";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  calendarProposalProblems,
  initializeCalendarUpdateTable,
  listCalendarUpdates,
  readCalendarUpdate,
  transitionCalendarUpdate,
  updateCalendarUpdateFields,
} from "./ContextCalendarUpdates.ts";
import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

const RUN_TIMEOUT = "180 seconds";
const LIST_THREAD_LIMIT = 200;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

type Provider = CalendarUpdateView["provider"];
type Kind = CalendarUpdateView["kind"];

/**
 * The connector tool each change may call. The Outlook names are the Microsoft 365 connector's.
 * The Google Calendar names follow the claude.ai connector's naming and are unverified: if they
 * are wrong, applying fails cleanly with "could not reach the calendar" and nothing changes.
 */
export const CALENDAR_WRITE_TOOLS: Record<Provider, Record<Kind, string>> = {
  outlook: {
    create: "mcp__claude_ai_Microsoft_365__outlook_create_event",
    update: "mcp__claude_ai_Microsoft_365__outlook_update_event",
    cancel: "mcp__claude_ai_Microsoft_365__outlook_delete_event",
  },
  google: {
    create: "mcp__claude_ai_Google_Calendar__create_event",
    update: "mcp__claude_ai_Google_Calendar__update_event",
    cancel: "mcp__claude_ai_Google_Calendar__delete_event",
  },
};

export interface CalendarToolOutcome {
  readonly calls: number;
  /** A call aimed at an event other than the proposal's. */
  readonly wrongTarget: boolean;
  readonly isError: boolean;
  readonly text: string;
}

const resultText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      Predicate.isObject(part) && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n");
};

const mentionsValue = (value: unknown, wanted: string): boolean => {
  if (value === wanted) return true;
  if (Array.isArray(value)) return value.some((item) => mentionsValue(item, wanted));
  if (Predicate.isObject(value)) {
    return Object.values(value as Record<string, unknown>).some((item) =>
      mentionsValue(item, wanted),
    );
  }
  return false;
};

/**
 * Reads a `claude -p --output-format stream-json` transcript for one tool's calls and results.
 * With an `eventId`, every call must name that event somewhere in its arguments.
 */
export function readCalendarToolOutcome(
  stdout: string,
  toolName: string,
  eventId: string | null,
): CalendarToolOutcome {
  let calls = 0;
  let wrongTarget = false;
  let isError = false;
  let text = "";
  for (const line of stdout.split("\n")) {
    const parsed = Option.getOrNull(decodeJsonLine(line));
    if (!Predicate.isObject(parsed)) continue;
    const message = (parsed as { message?: unknown }).message;
    const content = Predicate.isObject(message) ? (message as { content?: unknown }).content : null;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!Predicate.isObject(part)) continue;
      const block = part as Record<string, unknown>;
      if (block.type === "tool_use" && block.name === toolName) {
        calls += 1;
        if (eventId !== null && !mentionsValue(block.input, eventId)) wrongTarget = true;
      } else if (block.type === "tool_result") {
        isError = isError || block.is_error === true;
        text += `${resultText(block.content)}\n`;
      }
    }
  }
  return { calls, wrongTarget, isError, text: text.trim() };
}

/** The day after a `YYYY-MM-DD` date, as Outlook wants an all-day event's end. */
export function nextDay(date: string): string {
  const [year = 1970, month = 1, day = 1] = date.split("-").map(Number);
  const daysIn = [
    31,
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  let [y, m, d] = [year, month, day + 1];
  if (d > (daysIn[m - 1] ?? 31)) {
    d = 1;
    m += 1;
  }
  if (m > 12) {
    m = 1;
    y += 1;
  }
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const outlookTime = (value: string, allDay: boolean, timeZone: string, isEnd: boolean) => ({
  dateTime: allDay ? `${isEnd ? nextDay(value) : value}T00:00:00` : `${value}:00`,
  timeZone,
});

/** The Outlook connector's exact arguments for a change; fields unchanged by an update are left out. */
export function outlookArguments(view: CalendarUpdateView): Record<string, unknown> {
  const { fields } = view;
  if (view.kind === "cancel") return { eventId: view.eventId };
  const event: Record<string, unknown> = {
    subject: fields.title,
    start: outlookTime(fields.start, fields.allDay, fields.timeZone, false),
    end: outlookTime(fields.end, fields.allDay, fields.timeZone, true),
    isAllDay: fields.allDay,
    location: fields.location,
    body: fields.description,
    bodyType: "text",
    ...(fields.attendees.length > 0
      ? { attendees: fields.attendees.map((email) => ({ email })) }
      : {}),
    ...(fields.addVideoMeeting ? { isOnlineMeeting: true } : {}),
  };
  if (view.kind === "create") {
    return {
      ...event,
      ...(view.calendarId === null ? {} : { calendarId: view.calendarId }),
    };
  }
  // An update sends only what changed, so it can't clear what it didn't mean to touch.
  const before = view.original;
  const changed = changedCalendarFields(before, fields);
  const patch: Record<string, unknown> = { eventId: view.eventId };
  if (changed.has("title")) patch.subject = event.subject;
  if (changed.has("time")) {
    patch.start = event.start;
    patch.end = event.end;
    patch.isAllDay = fields.allDay;
  }
  if (changed.has("location")) patch.location = fields.location;
  if (changed.has("description")) {
    patch.body = fields.description;
    patch.bodyType = "text";
  }
  if (changed.has("attendees") && fields.attendees.length > 0) {
    patch.attendees = event.attendees;
  }
  if (fields.addVideoMeeting) patch.isOnlineMeeting = true;
  return patch;
}

export type CalendarFieldGroup = "title" | "time" | "location" | "description" | "attendees";

/** Which parts of an event differ; with no original every part counts as changed. */
export function changedCalendarFields(
  before: CalendarEventFields | null,
  after: CalendarEventFields,
): Set<CalendarFieldGroup> {
  const all = new Set<CalendarFieldGroup>([
    "title",
    "time",
    "location",
    "description",
    "attendees",
  ]);
  if (before === null) return all;
  const changed = new Set<CalendarFieldGroup>();
  if (before.title !== after.title) changed.add("title");
  if (
    before.start !== after.start ||
    before.end !== after.end ||
    before.allDay !== after.allDay ||
    before.timeZone !== after.timeZone
  ) {
    changed.add("time");
  }
  if (before.location !== after.location) changed.add("location");
  if (before.description !== after.description) changed.add("description");
  const guests = (list: ReadonlyArray<string>) =>
    list
      .map((email) => email.trim().toLowerCase())
      .toSorted()
      .join(",");
  if (guests(before.attendees) !== guests(after.attendees)) changed.add("attendees");
  return changed;
}

/** The new event's id from a create result, when the connector returned one. */
export function createdEventId(text: string): string | null {
  return /"id"\s*:\s*"([^"]+)"/u.exec(text)?.[1] ?? null;
}

const NOT_ON_DESKTOP = "Calendar changes can only be applied from Context on desktop.";
const NO_CONNECTOR =
  "Claude could not reach the calendar. Check that the Google Calendar or Microsoft 365 connector is signed in to Claude.";

export const makeContextCalendarUpdateActions = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly cacheDir: string;
}) => {
  const { sql, spawner, fileSystem, path } = deps;

  /** One headless Claude with every built-in tool off and one connector tool allowed. */
  const runOneShot = Effect.fn("ContextCalendarUpdateActions.runOneShot")(function* (
    toolName: string,
    prompt: string,
  ) {
    const workingDirectory = path.join(deps.cacheDir, "claude-calendar-update");
    yield* fileSystem.makeDirectory(workingDirectory, { recursive: true });
    const env = stripServerAuthEnv(yield* HostProcess.Environment);
    const spawnCommand = yield* resolveSpawnCommand(
      "claude",
      [
        "-p",
        prompt,
        "--tools",
        "",
        "--allowedTools",
        toolName,
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--permission-mode",
        "dontAsk",
      ],
      { env },
    );
    const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      cwd: workingDirectory,
      env,
      extendEnv: false,
      shell: spawnCommand.shell,
      // Closed at once: a headless Claude waits on an open stdin.
      stdin: { stream: Stream.empty },
      forceKillAfter: "1 second",
    });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(command);
        const [stdout] = yield* Effect.all(
          [
            child.stdout.pipe(
              Stream.decodeText(),
              Stream.runFold(
                () => "",
                (acc, chunk) => acc + chunk,
              ),
            ),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return stdout;
      }),
    ).pipe(Effect.timeout(RUN_TIMEOUT));
  });

  const prompt = Effect.fn("ContextCalendarUpdateActions.prompt")(function* (
    view: CalendarUpdateView,
    toolName: string,
  ) {
    if (view.provider === "outlook") {
      const json = yield* encodeJson(outlookArguments(view));
      return `Call the ${toolName} tool exactly once with exactly these arguments, then stop:\n${json}`;
    }
    // The Google connector's argument names aren't pinned here, so it gets the change to map.
    const change = yield* encodeJson({
      kind: view.kind,
      account: view.account,
      calendarId: view.calendarId,
      eventId: view.eventId,
      event: view.kind === "cancel" ? null : view.fields,
      changedParts:
        view.kind === "update" ? [...changedCalendarFields(view.original, view.fields)] : null,
    });
    const guidance =
      view.kind === "cancel"
        ? "delete that event and notify its guests"
        : view.kind === "update"
          ? "change only the listed parts of that event, keep its guests notified, and leave every other part as it is"
          : "create this event, inviting its attendees; times are wall-clock in timeZone, and an all-day end is the last day inclusive";
    return `Call the ${toolName} tool exactly once to ${guidance}, then stop. Use exactly these values:\n${change}`;
  });

  const apply = Effect.fn("ContextCalendarUpdateActions.apply")(function* (
    view: CalendarUpdateView,
  ) {
    const problems = calendarProposalProblems(view);
    if (problems.length > 0) return { ok: false as const, error: problems.join(" ") };
    // Claim it first, so a second click or a retry while one runs can't apply it twice.
    const claimed = yield* transitionCalendarUpdate(
      sql,
      view.id,
      ["pending", "failed"],
      "applying",
    );
    if (!claimed) return { ok: false as const, error: "This change is already being applied." };
    const toolName = CALENDAR_WRITE_TOOLS[view.provider][view.kind];
    const stdout = yield* runOneShot(toolName, yield* prompt(view, toolName)).pipe(
      Effect.catchCause(() => Effect.succeed("")),
    );
    const outcome = readCalendarToolOutcome(
      stdout,
      toolName,
      view.kind === "create" ? null : view.eventId,
    );
    const applied = outcome.calls === 1 && !outcome.wrongTarget && !outcome.isError;
    if (!applied) {
      const error =
        outcome.calls === 0
          ? NO_CONNECTOR
          : outcome.wrongTarget
            ? "The calendar connector was called on a different event; nothing was changed."
            : outcome.calls > 1
              ? "The calendar connector was called more than once. Check your calendar before trying again."
              : outcome.text === ""
                ? NO_CONNECTOR
                : outcome.text.slice(0, 400);
      yield* transitionCalendarUpdate(sql, view.id, ["applying"], "failed", { error });
      return { ok: false as const, error };
    }
    const newId = view.kind === "create" ? createdEventId(outcome.text) : null;
    yield* transitionCalendarUpdate(
      sql,
      view.id,
      ["applying"],
      "applied",
      newId === null ? {} : { eventId: newId },
    );
    return { ok: true as const };
  });

  const run = Effect.fn("ContextCalendarUpdateActions.run")(function* (
    input: CalendarUpdateActionInput,
  ) {
    if (!IS_LOCAL_CONTEXT_MODE) return { ok: false, error: NOT_ON_DESKTOP } as const;
    yield* initializeCalendarUpdateTable(sql);
    const view = yield* readCalendarUpdate(sql, input.id);
    if (view === null)
      return { ok: false, error: "This calendar change is not held here." } as const;
    if (input.action === "get") return { ok: true, update: view } as const;
    if (input.action === "discard") {
      const discarded = yield* transitionCalendarUpdate(
        sql,
        view.id,
        ["pending", "failed"],
        "discarded",
      );
      if (!discarded)
        return { ok: false, error: "This change can no longer be discarded." } as const;
    } else if (input.action === "update") {
      const problems = calendarProposalProblems({ ...view, fields: input.fields });
      if (problems.length > 0) return { ok: false, error: problems.join(" ") } as const;
      const saved = yield* updateCalendarUpdateFields(sql, view.id, input.fields);
      if (!saved) return { ok: false, error: "This change can no longer be edited." } as const;
    } else {
      if (view.status !== "pending" && view.status !== "failed") {
        return {
          ok: false,
          error:
            view.status === "applied"
              ? "This change was already applied."
              : view.status === "applying"
                ? "This change is already being applied."
                : "This change was discarded.",
        } as const;
      }
      const outcome = yield* apply(view);
      if (!outcome.ok) return outcome;
    }
    const next = yield* readCalendarUpdate(sql, view.id);
    return next === null
      ? ({ ok: false, error: "This calendar change is not held here." } as const)
      : ({ ok: true, update: next } as const);
  });

  /** Every change held for these threads, oldest first; empty off the desktop. */
  const list = Effect.fn("ContextCalendarUpdateActions.list")(function* (
    input: CalendarUpdateListInput,
  ) {
    const ids = [...new Set(input.originThreadIds)].slice(0, LIST_THREAD_LIMIT);
    if (!IS_LOCAL_CONTEXT_MODE || ids.length === 0) return { updates: [] };
    yield* initializeCalendarUpdateTable(sql);
    return { updates: yield* listCalendarUpdates(sql, ids) };
  });

  return {
    list: (input: CalendarUpdateListInput): Effect.Effect<CalendarUpdateListResult> =>
      list(input).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Listing calendar changes failed", { cause }).pipe(
            Effect.as({ updates: [] }),
          ),
        ),
      ),
    run: (input: CalendarUpdateActionInput): Effect.Effect<CalendarUpdateActionResult> =>
      run(input).pipe(
        Effect.map((result) => result as CalendarUpdateActionResult),
        Effect.catchCause((cause) =>
          Effect.logWarning("Calendar change action failed", { cause }).pipe(
            Effect.as({
              ok: false,
              error:
                "The calendar did not answer in time. Check your calendar before trying again.",
            } as CalendarUpdateActionResult),
          ),
        ),
      ),
  };
};
