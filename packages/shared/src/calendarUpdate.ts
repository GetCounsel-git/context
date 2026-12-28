/**
 * Pure helpers for Context's held calendar changes: finding a proposal in a thread's tool calls,
 * and the words and times its card shows. Times are wall-clock in the event's own time zone, so
 * nothing here converts zones; it only formats the strings the proposal holds.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseMaybeJson = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/** Finds `{ id, kind }` in a tool result, through MCP content parts and JSON text. */
const findProposal = (value: unknown, depth: number): { id: string; kind: string } | null => {
  if (depth > 5) return null;
  const parsed = parseMaybeJson(value);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = findProposal(item, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (typeof parsed.id === "string" && parsed.id !== "" && typeof parsed.kind === "string") {
    return { id: parsed.id, kind: parsed.kind };
  }
  for (const key of ["structuredContent", "content", "text", "result", "output"]) {
    if (key in parsed) {
      const found = findProposal(parsed[key], depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
};

/** The held calendar change a finished `calendar_update_propose` call made, or null. */
export function calendarUpdateFromToolCall(call: {
  readonly toolName: string | null | undefined;
  readonly output: unknown;
}): { readonly id: string } | null {
  if (!call.toolName || !/calendar_update_propose$/u.test(call.toolName)) return null;
  const found = findProposal(call.output, 0);
  return found === null ? null : { id: found.id };
}

export interface CalendarFieldsLike {
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly timeZone: string;
  readonly allDay: boolean;
  readonly location: string;
  readonly description: string;
  readonly attendees: ReadonlyArray<string>;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

export function parseWallClock(value: string): WallClock | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/u.exec(value);
  if (match === null) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4] ?? 0),
    minute: Number(match[5] ?? 0),
  };
}

const sameDay = (a: WallClock, b: WallClock) =>
  a.year === b.year && a.month === b.month && a.day === b.day;

/** 0 for Sunday, by Sakamoto's method, so no Date is needed for a wall-clock day. */
export function dayOfWeek(year: number, month: number, day: number): number {
  const offsets = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  const y = month < 3 ? year - 1 : year;
  const sum = y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400);
  return (sum + (offsets[month - 1] ?? 0) + day) % 7;
}

/** "Tue, Oct 27", with the year when it isn't `currentYear`. */
export function formatDay(clock: WallClock, currentYear: number): string {
  const weekday = DAYS[dayOfWeek(clock.year, clock.month, clock.day)];
  const year = clock.year === currentYear ? "" : `, ${clock.year}`;
  return `${weekday}, ${MONTHS[clock.month - 1]} ${clock.day}${year}`;
}

const hourText = (clock: WallClock) => {
  const hour = clock.hour % 12 === 0 ? 12 : clock.hour % 12;
  return clock.minute === 0 ? `${hour}` : `${hour}:${String(clock.minute).padStart(2, "0")}`;
};
const meridiem = (clock: WallClock) => (clock.hour < 12 ? "AM" : "PM");

/**
 * The event's time as the card shows it, in iOS's words: the day or days, and the times, apart
 * ("Tue, Oct 27" and "2 – 3:30 PM"). The start drops its AM/PM when both ends share it.
 */
export function formatEventWhenParts(
  fields: CalendarFieldsLike,
  currentYear: number,
): { readonly date: string; readonly time: string | null } {
  const start = parseWallClock(fields.start);
  const end = parseWallClock(fields.end);
  if (start === null || end === null) return { date: "Time not set", time: null };
  if (fields.allDay) {
    const days = sameDay(start, end)
      ? formatDay(start, currentYear)
      : `${formatDay(start, currentYear)} – ${formatDay(end, currentYear)}`;
    return { date: days, time: "All day" };
  }
  if (sameDay(start, end)) {
    const startText =
      meridiem(start) === meridiem(end) ? hourText(start) : `${hourText(start)} ${meridiem(start)}`;
    return {
      date: formatDay(start, currentYear),
      time: `${startText} – ${hourText(end)} ${meridiem(end)}`,
    };
  }
  return {
    date: `${formatDay(start, currentYear)}, ${hourText(start)} ${meridiem(start)} – ${formatDay(end, currentYear)}, ${hourText(end)} ${meridiem(end)}`,
    time: null,
  };
}

export type CalendarChangeGroup = "title" | "time" | "location" | "description" | "attendees";

const guestKey = (list: ReadonlyArray<string>) =>
  list
    .map((email) => email.trim().toLowerCase())
    .sort()
    .join(",");

/** The parts of an event an update changes, in the card's order. */
export function calendarChanges(
  before: CalendarFieldsLike | null,
  after: CalendarFieldsLike,
): CalendarChangeGroup[] {
  if (before === null) return [];
  const changes: CalendarChangeGroup[] = [];
  if (before.title !== after.title) changes.push("title");
  if (
    before.start !== after.start ||
    before.end !== after.end ||
    before.allDay !== after.allDay ||
    before.timeZone !== after.timeZone
  ) {
    changes.push("time");
  }
  if (before.location !== after.location) changes.push("location");
  if (guestKey(before.attendees) !== guestKey(after.attendees)) changes.push("attendees");
  if (before.description !== after.description) changes.push("description");
  return changes;
}

/** Guests an update adds and removes, by email, case-insensitively. */
export function attendeeDiff(
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): { readonly added: string[]; readonly removed: string[] } {
  const lower = (list: ReadonlyArray<string>) => new Set(list.map((e) => e.trim().toLowerCase()));
  const was = lower(before);
  const now = lower(after);
  return {
    added: after.filter((email) => !was.has(email.trim().toLowerCase())),
    removed: before.filter((email) => !now.has(email.trim().toLowerCase())),
  };
}

export type CalendarKind = "create" | "update" | "cancel";

/** The card's confirm button, with and without guests to notify, as on iOS. */
export function calendarConfirmLabel(kind: CalendarKind, hasGuests: boolean): string {
  if (kind === "create") return hasGuests ? "Send invite" : "Add event";
  if (kind === "update") return hasGuests ? "Send update" : "Update event";
  return hasGuests ? "Cancel event" : "Remove event";
}

/** What the card says once the change is applied. */
export function calendarAppliedLabel(kind: CalendarKind): string {
  if (kind === "create") return "Added";
  if (kind === "update") return "Updated";
  return "Removed";
}

/** The card's kind line: "New event", "Move event", "Change event", "Cancel event". */
export function calendarKindLabel(
  kind: CalendarKind,
  changes: ReadonlyArray<CalendarChangeGroup>,
): string {
  if (kind === "create") return "New event";
  if (kind === "cancel") return "Cancel event";
  return changes.length === 1 && changes[0] === "time" ? "Move event" : "Change event";
}

// Free mail domains: a guest sharing one with the account is still someone else, not a colleague.
const PUBLIC_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
]);

const domainOf = (email: string) => email.trim().toLowerCase().split("@").at(-1) ?? "";

/**
 * The guests outside the account's firm, as iOS decides whether a change needs approval: anyone
 * on another domain, or anyone but the account itself when the account is on a free mail domain.
 */
export function outsideGuests(account: string, attendees: ReadonlyArray<string>): string[] {
  const own = account.trim().toLowerCase();
  const firm = domainOf(own);
  return attendees.filter((email) => {
    const guest = email.trim().toLowerCase();
    if (guest === own) return false;
    return PUBLIC_MAIL_DOMAINS.has(firm) || domainOf(guest) !== firm;
  });
}

/**
 * Whether a change waits for the user, as on iOS: only when it reaches someone outside the firm.
 * A cancel or update also counts the event's current guests, who are told about it.
 */
export function calendarChangeNeedsApproval(change: {
  readonly account: string;
  readonly fields: { readonly attendees: ReadonlyArray<string> };
  readonly original: { readonly attendees: ReadonlyArray<string> } | null;
}): boolean {
  const guests = [...change.fields.attendees, ...(change.original?.attendees ?? [])];
  return outsideGuests(change.account, guests).length > 0;
}

/** Minutes from midnight of a timed wall-clock value; null for a date or an unreadable value. */
export function minutesOfDay(value: string): number | null {
  const clock = /T(\d{2}):(\d{2})$/u.exec(value);
  return clock === null ? null : Number(clock[1]) * 60 + Number(clock[2]);
}

/**
 * The hours an event grid shows, as iOS draws it: an hour's margin either side of every block,
 * at least six rows, and 8 to 18 when the events fit inside it.
 */
export function gridHours(
  blocks: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): { readonly from: number; readonly to: number } {
  if (blocks.length === 0) return { from: 9, to: 13 };
  const first = Math.min(...blocks.map((block) => block.start));
  const last = Math.max(...blocks.map((block) => block.end));
  // An hour either side of the event, at least four hours in all, so the card stays short.
  let from = Math.max(0, Math.floor(first / 60) - 1);
  let to = Math.min(24, Math.ceil(last / 60) + 1);
  while (to - from < 4) {
    if (to < 24) to += 1;
    else from -= 1;
  }
  return { from, to };
}

/** The days an all-day event covers, as `YYYY-MM-DD`, up to `limit`, and how many more. */
export function allDayTiles(
  start: string,
  end: string,
  limit = 5,
): { readonly days: string[]; readonly more: number } {
  const first = parseWallClock(start);
  const last = parseWallClock(end);
  if (first === null || last === null) return { days: [], more: 0 };
  const days: string[] = [];
  let { year, month, day } = first;
  let count = 0;
  const key = (y: number, m: number, d: number) =>
    `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const lastKey = key(last.year, last.month, last.day);
  // A year of days at most, so a damaged range can't spin.
  while (count < 366) {
    const current = key(year, month, day);
    if (current > lastKey) break;
    if (days.length < limit) days.push(current);
    count += 1;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const length = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 31;
    day += 1;
    if (day > length) {
      day = 1;
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
  }
  return { days, more: count - days.length };
}

/** Whether a timed event starts and ends on one day, so it fits one grid column. */
export function isSameDayTimed(fields: { start: string; end: string; allDay: boolean }): boolean {
  return (
    !fields.allDay &&
    minutesOfDay(fields.start) !== null &&
    minutesOfDay(fields.end) !== null &&
    fields.start.slice(0, 10) === fields.end.slice(0, 10)
  );
}

/** "Tue, Oct 27" for a `YYYY-MM-DD…` value, or "" when it can't be read. */
export function dayLabel(value: string, currentYear: number): string {
  const clock = parseWallClock(value.slice(0, 10));
  return clock === null ? "" : formatDay(clock, currentYear);
}
