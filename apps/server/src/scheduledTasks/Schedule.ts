import {
  scheduledTaskEffectiveIntervalMs,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const MINUTE_MS = 60_000;

export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

// Reject bare numeric offsets (e.g. "+05:30", "UTC+2", "GMT-05:00") that V8/Intl accept
// so only named IANA time zones (e.g. "Europe/London", "UTC") pass validation.
const FIXED_OFFSET_TIME_ZONE = /^(?:[+-]\d|(?:UTC|GMT)[+-]\d)/i;

export function isValidIanaTimeZone(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || FIXED_OFFSET_TIME_ZONE.test(trimmed)) return false;
  return Option.isSome(DateTime.zoneMakeNamed(trimmed));
}

export function currentServerTimeZone(): string | null {
  const envTz = process.env.TZ;
  if (isValidIanaTimeZone(envTz)) return envTz.trim();
  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isValidIanaTimeZone(resolved) ? resolved.trim() : null;
}

/**
 * Converts a legacy `fixed_time` schedule's wall clock (`timeOfDay` + optional `weekdays`) once
 * from `fromTimeZone` (e.g. a legacy VM's process `TZ`) into `toTimeZone` (the user's IANA zone)
 * while leaving `timeZone` undefined so the schedule follows future user travel and DST cleanly.
 */
export function convertFixedTimeScheduleTimeZone(
  schedule: Extract<ScheduledTaskSchedule, { readonly type: "fixed_time" }>,
  fromTimeZone: string,
  toTimeZone: string,
  at: DateTime.DateTime,
): Extract<ScheduledTaskSchedule, { readonly type: "fixed_time" }> | null {
  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  if (!isValidIanaTimeZone(fromTimeZone) || !isValidIanaTimeZone(toTimeZone)) return null;
  const fromZone = Option.getOrUndefined(DateTime.zoneMakeNamed(fromTimeZone.trim()));
  const toZone = Option.getOrUndefined(DateTime.zoneMakeNamed(toTimeZone.trim()));
  if (fromZone === undefined || toZone === undefined) return null;
  // Anchor conversion to the next legacy occurrence so DST transitions between `at` and the
  // next scheduled slot (e.g. a Monday task migrated on Friday before spring-forward) preserve
  // the exact next fire instant rather than shifting by an hour.
  const nextLegacy = nextScheduledRunAt(schedule, at, undefined, fromTimeZone);
  const wallInstant =
    nextLegacy !== null
      ? DateTime.setZone(nextLegacy, fromZone)
      : DateTime.mutate(DateTime.setZone(at, fromZone), (date) => {
          date.setUTCHours(time.hour, time.minute, 0, 0);
        });
  const fromParts = DateTime.toParts(wallInstant);
  const toParts = DateTime.toParts(DateTime.setZone(wallInstant, toZone));
  const fromDay = Date.UTC(fromParts.year, fromParts.month - 1, fromParts.day);
  const toDay = Date.UTC(toParts.year, toParts.month - 1, toParts.day);
  const dayDelta = Math.round((toDay - fromDay) / 86_400_000);
  const timeOfDay = `${String(toParts.hour).padStart(2, "0")}:${String(toParts.minute).padStart(2, "0")}`;
  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0
      ? [...new Set(schedule.weekdays.map((day) => (((day + dayDelta) % 7) + 7) % 7))].toSorted(
          (a, b) => a - b,
        )
      : undefined;
  return {
    type: "fixed_time",
    timeOfDay,
    ...(weekdays === undefined ? {} : { weekdays }),
    ...(schedule.missedRunPolicy === undefined
      ? {}
      : { missedRunPolicy: schedule.missedRunPolicy }),
    ...(schedule.maxCatchUpMs === undefined ? {} : { maxCatchUpMs: schedule.maxCatchUpMs }),
  };
}

function resolveFixedTimeZone(
  schedule: Extract<ScheduledTaskSchedule, { readonly type: "fixed_time" }>,
  defaultTimeZone?: string,
): DateTime.TimeZone | undefined {
  const candidate = schedule.timeZone !== undefined ? schedule.timeZone : defaultTimeZone;
  if (!isValidIanaTimeZone(candidate)) return undefined;
  return Option.getOrUndefined(DateTime.zoneMakeNamed(candidate.trim()));
}

export function nextScheduledRunAt(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
  intervalDueAt?: DateTime.DateTime,
  defaultTimeZone?: string,
): DateTime.DateTime | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "once") {
    const runAt = DateTime.make(schedule.runAt);
    return Option.isSome(runAt) &&
      DateTime.toEpochMillis(runAt.value) > DateTime.toEpochMillis(from)
      ? runAt.value
      : null;
  }
  if (schedule.type === "interval") {
    // Intervals advance elapsed time, including across daylight-saving changes.
    const interval = scheduledTaskEffectiveIntervalMs(schedule.everyMs);
    if (intervalDueAt === undefined) return DateTime.addDuration(from, interval);
    // Count from the slot that was due, so a late poll or a slow dispatch does not push
    // every later occurrence back; slots that already passed are skipped.
    const elapsed = DateTime.toEpochMillis(from) - DateTime.toEpochMillis(intervalDueAt);
    if (elapsed < 0) return intervalDueAt;
    return DateTime.addDuration(from, interval - (elapsed % interval));
  }

  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const zone = resolveFixedTimeZone(schedule, defaultTimeZone);
  const zonedFrom = zone === undefined ? from : DateTime.setZone(from, zone);
  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;
  const fromWeekday = DateTime.toParts(zonedFrom).weekDay;
  for (let offset = -1; offset <= 7; offset += 1) {
    if (weekdays !== null && !weekdays.has((fromWeekday + offset + 7) % 7)) continue;
    // Set day and time together so the zone resolves once, for the final wall time: an
    // intermediate time in a DST gap could shift the weekday, and keeping the offset of
    // `from` would pick the repeated fall-back hour twice.
    const candidate = DateTime.mutate(zonedFrom, (date) => {
      date.setUTCDate(date.getUTCDate() + offset);
      date.setUTCHours(time.hour, time.minute, 0, 0);
    });
    if (DateTime.toEpochMillis(candidate) <= DateTime.toEpochMillis(zonedFrom)) continue;
    return candidate;
  }
  return null;
}

const HALF_DAY_MS = 12 * 60 * MINUTE_MS;
// The widest gap between two zones, from UTC-12 to UTC+14.
const MAX_ZONE_SHIFT_MS = 26 * 60 * MINUTE_MS;

/**
 * Where a fixed-time slot saved in another time zone belongs in the zone of `now`: the
 * scheduled time nearest to it, so the runs before and after stay about half a day away or
 * more. Null when the slot already fits this zone, or when it should stand because the
 * nearest time has passed or is another occurrence.
 */
export function rezonedFixedTimeSlot(
  schedule: ScheduledTaskSchedule,
  slot: DateTime.DateTime,
  now: DateTime.Zoned,
  defaultTimeZone?: string,
): DateTime.DateTime | null {
  if (
    schedule.type !== "fixed_time" ||
    schedule.timeZone !== undefined ||
    defaultTimeZone !== undefined
  ) {
    return null;
  }
  const slotMs = DateTime.toEpochMillis(slot);
  const nearest = nextScheduledRunAt(
    schedule,
    DateTime.setZone(DateTime.makeUnsafe(slotMs - HALF_DAY_MS), now.zone),
  );
  if (nearest === null) return null;
  const nearestMs = DateTime.toEpochMillis(nearest);
  return nearestMs !== slotMs &&
    nearestMs > DateTime.toEpochMillis(now) &&
    nearestMs - slotMs <= MAX_ZONE_SHIFT_MS
    ? nearest
    : null;
}

function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

function normalizeTimeZone(timeZone: string | undefined): string | undefined {
  const trimmed = timeZone?.trim();
  return trimmed ? trimmed : undefined;
}

export function isSameSchedule(a: ScheduledTaskSchedule, b: ScheduledTaskSchedule): boolean {
  if (a.type === "interval") {
    return (
      b.type === "interval" &&
      scheduledTaskEffectiveIntervalMs(a.everyMs) === scheduledTaskEffectiveIntervalMs(b.everyMs)
    );
  }
  if (a.type === "webhook") return b.type === "webhook";
  if (a.type === "once") return b.type === "once" && Date.parse(a.runAt) === Date.parse(b.runAt);
  if (b.type !== "fixed_time") return false;
  // Compare parsed times so padded-hour edits do not reschedule pending runs.
  const aTime = parseTimeOfDay(a.timeOfDay);
  const bTime = parseTimeOfDay(b.timeOfDay);
  const aPolicy = a.missedRunPolicy ?? "skip";
  const bPolicy = b.missedRunPolicy ?? "skip";
  const aCatchUp =
    aPolicy === "run_once_on_wake" ? effectiveFixedTimeGraceMs(a) : MISSED_FIXED_TIME_GRACE_MS;
  const bCatchUp =
    bPolicy === "run_once_on_wake" ? effectiveFixedTimeGraceMs(b) : MISSED_FIXED_TIME_GRACE_MS;
  return (
    aTime !== null &&
    bTime !== null &&
    aTime.hour === bTime.hour &&
    aTime.minute === bTime.minute &&
    weekdayKey(a.weekdays) === weekdayKey(b.weekdays) &&
    normalizeTimeZone(a.timeZone) === normalizeTimeZone(b.timeZone) &&
    aPolicy === bPolicy &&
    aCatchUp === bCatchUp
  );
}

export const MISSED_FIXED_TIME_GRACE_MS = 10 * MINUTE_MS;
export const DEFAULT_WAKE_CATCH_UP_MS = 12 * 60 * MINUTE_MS;
const WAKE_NEXT_SLOT_BUFFER_MS = 2 * 60 * MINUTE_MS;

export function effectiveFixedTimeGraceMs(schedule: ScheduledTaskSchedule): number {
  if (schedule.type !== "fixed_time") return MISSED_FIXED_TIME_GRACE_MS;
  if (schedule.missedRunPolicy !== "run_once_on_wake") return MISSED_FIXED_TIME_GRACE_MS;
  return Math.max(MISSED_FIXED_TIME_GRACE_MS, schedule.maxCatchUpMs ?? DEFAULT_WAKE_CATCH_UP_MS);
}

/**
 * True when a fixed-time due timestamp is older than the normal 10-minute on-time grace window.
 * Callers then resolve the latest eligible occurrence via `currentFixedTimeSlot`, which honors
 * `missedRunPolicy: "run_once_on_wake"` and collapses multi-day sleep gaps into one catch-up slot.
 */
export function isMissedFixedTimeRun(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): boolean {
  if (schedule.type !== "fixed_time") return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > MISSED_FIXED_TIME_GRACE_MS;
}

/**
 * Where a slot belongs when the clock that saved it at `savedAt` turned out to be ahead of
 * `now`. Null when the slot stands. An interval slot more than one interval away proves
 * that by itself; a fixed time further away can also come from another time zone.
 */
function slotSavedAhead(
  schedule: ScheduledTaskSchedule,
  slot: DateTime.DateTime,
  savedAt: DateTime.DateTime | undefined,
  now: DateTime.DateTime,
  lastRunAt?: DateTime.DateTime,
  defaultTimeZone?: string,
): DateTime.DateTime | null {
  // After a small step back, the next fixed time can be the one that just ran.
  if (
    schedule.type !== "interval" &&
    (savedAt === undefined ||
      DateTime.toEpochMillis(savedAt) - DateTime.toEpochMillis(now) <= MISSED_FIXED_TIME_GRACE_MS)
  ) {
    return null;
  }
  let next = nextScheduledRunAt(schedule, now, undefined, defaultTimeZone);
  // A fixed time that already ran stays used, whichever clock it ran on.
  if (next !== null && schedule.type === "fixed_time" && lastRunAt !== undefined) {
    const sinceSlotMs = DateTime.toEpochMillis(lastRunAt) - DateTime.toEpochMillis(next);
    if (sinceSlotMs >= 0 && sinceSlotMs <= MISSED_FIXED_TIME_GRACE_MS) {
      next = nextScheduledRunAt(schedule, next, undefined, defaultTimeZone);
    }
  }
  return next !== null && DateTime.toEpochMillis(next) < DateTime.toEpochMillis(slot) ? next : null;
}

// Longer than any poll interval, and shorter than a step back that moves a fixed time.
const CLOCK_RETURN_MS = MINUTE_MS;

/**
 * Corrects slots after the clock steps back. Nothing tells whether the clock was ahead before
 * the step or is behind after it, so a corrected slot is remembered and comes back when the
 * clock jumps forward again to where it was. Call `observe` once per poll, before `correct`.
 */
export const makeSlotCorrections = () => {
  type Correction = {
    readonly slotMs: number;
    readonly original: DateTime.DateTime;
    readonly savedAtMs: number;
  };
  let seenMs: number | undefined;
  let latestMs = -Infinity;
  const corrections = new Map<string, Correction>();
  const returning = new Map<string, Correction>();
  return {
    observe: (nowMs: number) => {
      const jumped = seenMs !== undefined && nowMs - seenMs > CLOCK_RETURN_MS;
      seenMs = nowMs;
      latestMs = Math.max(latestMs, nowMs);
      returning.clear();
      for (const [id, correction] of corrections) {
        if (correction.savedAtMs > nowMs) continue;
        corrections.delete(id);
        if (jumped) returning.set(id, correction);
      }
      return { behind: nowMs < latestMs, returned: returning.size > 0 };
    },
    /** The slot to save instead of `slot`, or null when it stands. */
    correct: (
      id: string,
      schedule: ScheduledTaskSchedule,
      slot: DateTime.DateTime,
      now: DateTime.DateTime,
      savedAt: DateTime.DateTime | undefined,
      lastRunAt?: DateTime.DateTime,
      defaultTimeZone?: string,
    ): DateTime.DateTime | null => {
      const slotMs = DateTime.toEpochMillis(slot);
      const back = returning.get(id);
      if (back?.slotMs === slotMs) return back.original;
      const corrected = slotSavedAhead(schedule, slot, savedAt, now, lastRunAt, defaultTimeZone);
      if (corrected === null) return null;
      const correctedMs = DateTime.toEpochMillis(corrected);
      const earlier = corrections.get(id);
      corrections.set(id, {
        ...(earlier?.slotMs === slotMs
          ? earlier
          : {
              original: slot,
              // Without a save time this is an interval, saved at most one interval before its slot.
              savedAtMs:
                savedAt === undefined
                  ? slotMs - (correctedMs - DateTime.toEpochMillis(now))
                  : DateTime.toEpochMillis(savedAt),
            }),
        slotMs: correctedMs,
      });
      return corrected;
    },
  };
};

/**
 * The latest fixed-time slot within the schedule's effective grace/catch-up window ending at
 * `now`, if any. Collapses multi-day sleep gaps into one catch-up for the most recent slot, and
 * skips wake catch-up when the next regular occurrence is already imminent (< 2 hours away).
 */
export function currentFixedTimeSlot(
  schedule: ScheduledTaskSchedule,
  now: DateTime.DateTime,
  defaultTimeZone?: string,
  options?: { readonly ignoreCatchUpPolicy?: boolean },
): DateTime.DateTime | null {
  if (schedule.type !== "fixed_time") return null;
  const nowMs = DateTime.toEpochMillis(now);
  const useCatchUp =
    options?.ignoreCatchUpPolicy !== true && schedule.missedRunPolicy === "run_once_on_wake";
  const graceMs = useCatchUp ? effectiveFixedTimeGraceMs(schedule) : MISSED_FIXED_TIME_GRACE_MS;
  let cursor = DateTime.subtract(now, { milliseconds: graceMs + 1 });
  let latest: DateTime.DateTime | null = null;
  // Walk forward from window start to find the most recent slot <= now (at most ~8 daily slots).
  for (let steps = 0; steps < 16; steps += 1) {
    const candidate = nextScheduledRunAt(schedule, cursor, undefined, defaultTimeZone);
    if (candidate === null || DateTime.toEpochMillis(candidate) > nowMs) break;
    latest = candidate;
    cursor = candidate;
  }
  if (latest === null) return null;
  const overdueMs = nowMs - DateTime.toEpochMillis(latest);
  if (useCatchUp && overdueMs > MISSED_FIXED_TIME_GRACE_MS) {
    const upcoming = nextScheduledRunAt(schedule, now, undefined, defaultTimeZone);
    if (upcoming !== null && DateTime.toEpochMillis(upcoming) - nowMs < WAKE_NEXT_SLOT_BUFFER_MS) {
      return null;
    }
  }
  return latest;
}
