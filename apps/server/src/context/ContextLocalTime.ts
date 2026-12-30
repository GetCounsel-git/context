/**
 * Stamps Context Mode Coordinator turns/steers with current local time (and quiet hours + hosted
 * `deliverAt` when active). Base format matches the hosted Coordinator local-time contract.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isSlashCommandMessage } from "../orchestration-v2/ContextHandoffDelivery.ts";
import { currentServerTimeZone, isValidIanaTimeZone } from "../scheduledTasks/Schedule.ts";
import { IS_HOSTED_CONTEXT_MODE, isContextCoordinatorThread } from "./ContextMode.ts";
import {
  DEFAULT_WATCHDOG_QUIET_HOURS,
  type ContextStore,
  type WatchdogQuietHours,
} from "./ContextStore.ts";

const MINUTE_MS = 60_000;
const COARSE_STEP_MINUTES = 30;
const MAX_DELIVER_AT_HORIZON_MINUTES = 24 * 60;
const LOCAL_TIME_LINE = /(?:^|\n)\[Local time: [^\n]+\](?=\r?\n|$)/u;

const pad2 = (value: number): string => String(value).padStart(2, "0");

function isHourInQuietHours(hour: number, quietHours: WatchdogQuietHours): boolean {
  if (quietHours.startHour === quietHours.endHour) return false;
  if (quietHours.startHour > quietHours.endHour) {
    return hour >= quietHours.startHour || hour < quietHours.endHour;
  }
  return hour >= quietHours.startHour && hour < quietHours.endHour;
}

function isQuietAt(epochMs: number, zone: DateTime.TimeZone, quietHours: WatchdogQuietHours) {
  return isHourInQuietHours(
    DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe(epochMs), zone)).hour,
    quietHours,
  );
}

export function isInQuietHours(
  nowMs: number,
  timeZone: string,
  quietHours: WatchdogQuietHours = DEFAULT_WATCHDOG_QUIET_HOURS,
): boolean {
  const zone = Option.getOrElse(DateTime.zoneMakeNamed(timeZone), () => DateTime.zoneMakeLocal());
  return isQuietAt(nowMs, zone, quietHours);
}

function utcLabel(offsetMinutes: number): string {
  if (offsetMinutes === 0) return "UTC+0";
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const rest = abs % 60;
  return `UTC${sign}${hours}${rest ? `:${pad2(rest)}` : ""}`;
}

function isoOffset(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function isDaylightSaving(
  nowMs: number,
  zone: DateTime.TimeZone,
  currentOffsetMs: number,
): boolean {
  const year = DateTime.toParts(DateTime.makeUnsafe(nowMs)).year;
  const janOffsetMs = DateTime.zonedOffset(
    DateTime.setZone(DateTime.makeUnsafe(Date.UTC(year, 0, 1)), zone),
  );
  const julOffsetMs = DateTime.zonedOffset(
    DateTime.setZone(DateTime.makeUnsafe(Date.UTC(year, 6, 1)), zone),
  );
  return currentOffsetMs > Math.min(janOffsetMs, julOffsetMs);
}

/**
 * Earliest minute boundary strictly after `nowMs` (within 24h) where quiet hours end.
 * Bracketing in 30-minute steps and binary-searching to the minute handles midnight wraps,
 * non-wrapping windows, DST spring-forward gaps (including `:45` jumps like `Pacific/Chatham`),
 * and DST fall-back folds without ever returning a past or late timestamp.
 */
function quietHoursEndIso(
  nowMs: number,
  zone: DateTime.TimeZone,
  quietHours: WatchdogQuietHours,
): string | null {
  if (!isQuietAt(nowMs, zone, quietHours)) return null;
  const startMinute = Math.floor(nowMs / MINUTE_MS) + 1;
  const maxMinute = Math.floor((nowMs + MAX_DELIVER_AT_HORIZON_MINUTES * MINUTE_MS) / MINUTE_MS);
  if (startMinute > maxMinute) return null;

  let prevMinute = startMinute;
  let endMinute: number | null = null;
  if (!isQuietAt(startMinute * MINUTE_MS, zone, quietHours)) {
    endMinute = startMinute;
  } else {
    for (let cursor = startMinute + COARSE_STEP_MINUTES; ; cursor += COARSE_STEP_MINUTES) {
      const probe = Math.min(cursor, maxMinute);
      if (!isQuietAt(probe * MINUTE_MS, zone, quietHours)) {
        endMinute = probe;
        break;
      }
      prevMinute = probe;
      if (probe >= maxMinute) return null;
    }
    let lo = prevMinute;
    let hi = endMinute;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (isQuietAt(mid * MINUTE_MS, zone, quietHours)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    endMinute = hi;
  }

  const target = DateTime.setZone(DateTime.makeUnsafe(endMinute * MINUTE_MS), zone);
  const parts = DateTime.toParts(target);
  const offset = isoOffset(Math.round(DateTime.zonedOffset(target) / MINUTE_MS));
  return `${String(parts.year).padStart(4, "0")}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}${offset}`;
}

function coordinatorLocalTimeLine(
  nowMs: number,
  timeZone: string,
  options: {
    readonly quietHours: WatchdogQuietHours;
    readonly includeQuietHours: boolean;
    readonly includeDeliverAt: boolean;
  },
): string {
  if (!Number.isFinite(nowMs) || !isValidIanaTimeZone(timeZone)) return "";
  const normalizedZone = timeZone.trim();
  const zone = Option.getOrUndefined(DateTime.zoneMakeNamed(normalizedZone));
  if (zone === undefined) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: normalizedZone,
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    }).formatToParts(nowMs);
    const get = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((part) => part.type === type)?.value ?? "";
    const zonedNow = DateTime.setZone(DateTime.makeUnsafe(nowMs), zone);
    const offsetMs = DateTime.zonedOffset(zonedNow);
    const offsetMins = Math.round(offsetMs / MINUTE_MS);
    const dst = isDaylightSaving(nowMs, zone, offsetMs)
      ? "daylight saving in force"
      : "no daylight saving";
    const base =
      `${get("weekday")} ${get("day")} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")} ` +
      `${get("timeZoneName")} (${utcLabel(offsetMins)}, ${dst}), ${normalizedZone}`;
    if (!options.includeQuietHours || !isQuietAt(nowMs, zone, options.quietHours)) {
      return `[Local time: ${base}]`;
    }
    const windowLabel = `${pad2(options.quietHours.startHour)}:00\u2013${pad2(options.quietHours.endHour)}:00`;
    const deliverAt = options.includeDeliverAt
      ? quietHoursEndIso(nowMs, zone, options.quietHours)
      : null;
    const deliverAtLabel = options.quietHours.endHour < 12 ? "morning deliverAt" : "deliverAt";
    const deliverAtSuffix = deliverAt === null ? "" : `; ${deliverAtLabel}: ${deliverAt}`;
    // oxlint-disable-next-line t3code/no-em-dash-copy -- Model-facing prompt context matching context-sidecar CLAUDE.md contract.
    return `[Local time: ${base} — quiet hours ${windowLabel}${deliverAtSuffix}]`;
  } catch {
    return "";
  }
}

/**
 * Prompt-time stamp for Context Mode Coordinator turns and steers. Inspects only the current turn
 * body (past any prepended inline handoff) so historical `[Local time:]` lines never mask a new
 * internal wake, skips slash commands, `developer`-role host items, and already-stamped messages,
 * and leaves stored chat history untouched.
 */
export const withCoordinatorLocalTime = Effect.fn("ContextLocalTime.withCoordinatorLocalTime")(
  function* <
    T extends {
      readonly threadId: ThreadId;
      readonly message: {
        readonly text: string;
        readonly providerRole?: string | undefined;
      };
      readonly inlineContextLength?: number | undefined;
      readonly resume?: boolean | undefined;
    },
  >(input: T, contextStore: ContextStore["Service"] | undefined) {
    if (
      !isContextCoordinatorThread(input.threadId) ||
      input.resume === true ||
      input.message.providerRole === "developer"
    ) {
      return input;
    }
    const currentBody =
      input.inlineContextLength !== undefined && input.inlineContextLength > 0
        ? input.message.text.slice(input.inlineContextLength)
        : input.message.text;
    if (
      currentBody.trim() === "" ||
      isSlashCommandMessage({
        role: "user",
        text: currentBody,
        providerRole: input.message.providerRole,
      }) ||
      LOCAL_TIME_LINE.test(currentBody)
    ) {
      return input;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const [storedTimeZone, quietHours] =
      contextStore === undefined
        ? [null, DEFAULT_WATCHDOG_QUIET_HOURS]
        : yield* Effect.all([
            contextStore.getUserTimeZone(),
            contextStore
              .getWatchdogQuietHours()
              .pipe(Effect.orElseSucceed(() => DEFAULT_WATCHDOG_QUIET_HOURS)),
          ]);
    const timeZone = storedTimeZone ?? currentServerTimeZone();
    if (timeZone === null) return input;
    // On hosted VMs, an unsynced server-TZ fallback is typically UTC and must not fabricate quiet hours.
    const includeQuietHours = storedTimeZone !== null || !IS_HOSTED_CONTEXT_MODE;
    // Only hosted Context VMs expose `deliverAt` on `send_message`; local desktop rejects unknown fields.
    const includeDeliverAt = IS_HOSTED_CONTEXT_MODE && storedTimeZone !== null;
    const line = coordinatorLocalTimeLine(nowMs, timeZone, {
      quietHours,
      includeQuietHours,
      includeDeliverAt,
    });
    if (line === "") return input;
    return {
      ...input,
      message: {
        ...input.message,
        text: `${input.message.text}\n\n${line}`,
      },
    };
  },
);
