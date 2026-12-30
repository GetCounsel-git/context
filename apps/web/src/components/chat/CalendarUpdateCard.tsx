/**
 * A held calendar change in the email draft card's language, after the Counsel iOS calendar
 * outbox (OutboxCalendarView.swift): kind line, "Was …" for what an update changes, iOS confirm
 * labels and a 10s hold with Undo. Unlike iOS it is editable; edits save when focus leaves.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CalendarEventFields,
  CalendarUpdateActionInput,
  CalendarUpdateActionResult,
} from "@t3tools/contracts/calendarUpdate";
import {
  attendeeDiff,
  calendarAppliedLabel,
  calendarChanges,
  calendarConfirmLabel,
  calendarKindLabel,
  allDayTiles,
  dayLabel,
  formatEventWhenParts,
  gridHours,
  isSameDayTimed,
  minutesOfDay,
  outsideGuests,
} from "@t3tools/shared/calendarUpdate";
import { CheckIcon, GlobeIcon, Trash2Icon, Undo2Icon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use, useEffect, useRef, useState, type FocusEvent } from "react";

import { cn } from "~/lib/utils";
import type { CardSource } from "./contextCloudDrafts";
import { AGENT_CARD } from "./TimelineRowParts";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "../../state/server";
import { GoogleCalendarIcon } from "../Icons";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
import { isWorkerCalendarRow } from "./mainChatCalendarUpdates.logic";

type Row = Extract<TimelineRow, { kind: "calendar-update" }>;
type Update = Extract<CalendarUpdateActionResult, { ok: true }>["update"];

// The same hold as an email send and the iOS calendar outbox.
const APPLY_HOLD_MS = 10_000;
const APPLY_NOW_ARM_MS = 500;
const HOLD_TICK_MS = 100;

export function CalendarUpdateTimelineRow({ row }: { row: Row }) {
  const ctx = use(TimelineRowCtx);
  return (
    <div className={isWorkerCalendarRow(row) ? "w-full min-w-0" : "min-w-0 px-1"}>
      <CalendarUpdateCard environmentId={ctx.activeThreadEnvironmentId} updateId={row.updateId} />
    </div>
  );
}

// Each label sits on its value's first line: a text's baseline, or a guest chip's text.
const ROW = "flex items-baseline gap-3 px-3.5 py-1.5 text-sm";
const LABEL = "w-12 shrink-0 text-xs text-foreground/40";
const INPUT =
  "min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/50 read-only:cursor-default";
const WAS = "text-xs text-foreground/40 line-through decoration-foreground/30";

/** "Was …": the old value under a row an update changes. */
function Was({ text }: { text: string }) {
  const gt = useGT();
  return text === "" ? (
    <span className="text-xs text-foreground/40">{gt`Was empty`}</span>
  ) : (
    <span className={WAS}>{text}</span>
  );
}

/** Guests as removable bubbles plus a field to add more, like the email card's recipients. */
function Guests({
  guests,
  external,
  added,
  removed,
  readOnly,
  autoFocus = false,
  onChange,
}: {
  guests: ReadonlyArray<string>;
  /** Guests outside the firm, lowercased: each gets an orange globe and edge, as on iOS. */
  external: ReadonlySet<string>;
  added: ReadonlySet<string>;
  removed: ReadonlyArray<string>;
  readOnly: boolean;
  /** Focus the add field on mount, when the guests row was just opened from "Add guests". */
  autoFocus?: boolean;
  onChange: (next: string[]) => void;
}) {
  const gt = useGT();
  const [typed, setTyped] = useState("");
  const commit = () => {
    const parts = typed
      .split(/[\s,;]+/u)
      .map((part) => part.trim())
      .filter((part) => part !== "" && !guests.includes(part));
    if (parts.length > 0) onChange([...guests, ...parts]);
    setTyped("");
  };
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      {guests.map((email) => (
        <span
          key={email}
          className={cn(
            "flex max-w-full min-w-0 items-center gap-1 rounded-full py-0.5 ps-2 pe-2 text-xs font-medium",
            added.has(email.toLowerCase()) ? "bg-foreground/20" : "bg-foreground/10",
            // As on iOS: an orange globe and an orange edge mark a guest outside the firm.
            external.has(email.trim().toLowerCase())
              ? "border border-warning/45"
              : "border border-foreground/[0.07]",
          )}
        >
          <span className="min-w-0 truncate">{email}</span>
          {external.has(email.trim().toLowerCase()) ? (
            <GlobeIcon
              className="size-3 shrink-0 text-warning"
              strokeWidth={2.5}
              aria-label={gt`External`}
            />
          ) : null}
          {readOnly ? null : (
            <button
              type="button"
              aria-label={gt`Remove ${email}`}
              className="cursor-pointer text-foreground/55 hover:text-foreground focus-visible:outline-ring"
              onClick={() => onChange(guests.filter((guest) => guest !== email))}
            >
              <XIcon className="size-3" />
            </button>
          )}
        </span>
      ))}
      {removed.map((email) => (
        <span key={`removed:${email}`} className={cn("px-1", WAS)}>
          <span className="sr-only">{gt`Removed:`} </span>
          {email}
        </span>
      ))}
      {readOnly ? (
        guests.length === 0 && removed.length === 0 ? (
          <span className="text-xs text-foreground/40">{gt`No guests`}</span>
        ) : null
      ) : (
        <input
          aria-label={gt`Add a guest`}
          placeholder={gt`Add guest`}
          autoFocus={autoFocus}
          className="field-sizing-content min-w-8 cursor-pointer rounded-full border border-dashed border-foreground/25 bg-transparent px-2 py-0.5 text-xs outline-none placeholder:text-foreground/50 hover:border-foreground/40 focus:cursor-text focus:border-solid focus:border-foreground/40"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === ",") {
              event.preventDefault();
              commit();
            } else if (event.key === "Backspace" && typed === "" && guests.length > 0) {
              onChange(guests.slice(0, -1));
            }
          }}
        />
      )}
    </div>
  );
}

/** The time row: the formatted time, which opens into date and time fields when editable. */
// One hour of the event grid, in pixels.
const HOUR_PX = 24;

const hourLabel = (hour: number) =>
  hour === 0 || hour === 24
    ? "12 AM"
    : hour === 12
      ? "12 PM"
      : hour < 12
        ? `${hour} AM`
        : `${hour - 12} PM`;

type BlockLook = "create" | "update" | "cancel" | "before";

// As iOS: a new event solid, a changed one outlined, a cancelled one red and struck through,
// and a moved event's old place dashed.
const BLOCK_LOOK: Record<BlockLook, string> = {
  create: "bg-foreground text-background",
  update: "border border-foreground/55 bg-foreground/[0.14] text-foreground",
  cancel:
    "border border-destructive-foreground/70 bg-destructive-foreground/10 text-destructive-foreground line-through",
  before: "border border-dashed border-foreground/40 text-foreground/50",
};

interface GridBlock {
  readonly start: number;
  readonly end: number;
  readonly look: BlockLook;
  readonly title: string;
}

/**
 * An hour grid with the event placed on it. A move on the same day puts the old place (dashed)
 * and the new one on one grid; when the two overlap in time they sit side by side.
 */
function HourGrid({
  hours,
  blocks,
}: {
  hours: { readonly from: number; readonly to: number };
  blocks: ReadonlyArray<GridBlock>;
}) {
  const rows = Array.from({ length: hours.to - hours.from }, (_, index) => hours.from + index);
  const overlap =
    blocks.length === 2 && blocks[0]!.start < blocks[1]!.end && blocks[1]!.start < blocks[0]!.end;
  return (
    <div className="relative" style={{ height: rows.length * HOUR_PX }} aria-hidden>
      {rows.map((hour) => (
        <div key={hour} className="flex" style={{ height: HOUR_PX }}>
          <span className="w-12 shrink-0 -translate-y-1.5 pe-2 text-end text-2xs leading-none whitespace-nowrap text-foreground/35 tabular-nums">
            {hour === hours.from ? "" : hourLabel(hour)}
          </span>
          <span className="flex-1 border-t border-border/50" />
        </div>
      ))}
      {blocks.map((block, index) => (
        <div
          key={block.look}
          className={cn(
            "absolute flex items-center overflow-hidden rounded-md px-1.5 text-2xs leading-none font-medium",
            !overlap
              ? "end-1 start-12"
              : index === 0
                ? "start-12 end-[calc(50%-1.25rem)]"
                : "start-[calc(50%+1.75rem)] end-1",
            BLOCK_LOOK[block.look],
          )}
          style={{
            top: ((block.start - hours.from * 60) / 60) * HOUR_PX,
            height: Math.max(((block.end - block.start) / 60) * HOUR_PX, HOUR_PX / 2),
          }}
        >
          <span className="block truncate">{block.title}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * The event as iOS pictures it: an hour grid for a timed event, day tiles for an all-day one,
 * and for a move, its old and new places side by side.
 */
function EventPicture({
  kind,
  fields,
  before,
  currentYear,
}: {
  kind: "create" | "update" | "cancel";
  fields: CalendarEventFields;
  before: CalendarEventFields | null;
  currentYear: number;
}) {
  const gt = useGT();
  const title = fields.title.trim() === "" ? gt`Untitled event` : fields.title;
  const look: BlockLook = kind;
  if (fields.allDay) {
    const tiles = allDayTiles(fields.start, fields.end);
    if (tiles.days.length === 0) return null;
    return (
      <div className="flex flex-wrap gap-1.5 px-3.5 pt-1 pb-2" aria-hidden>
        {tiles.days.map((day) => (
          <span
            key={day}
            className={cn("rounded-md px-2 py-1 text-2xs font-medium", BLOCK_LOOK[look])}
          >
            {dayLabel(day, currentYear)}
          </span>
        ))}
        {tiles.more > 0 ? (
          <span className="px-1 py-1 text-2xs text-foreground/40">+{tiles.more}</span>
        ) : null}
      </div>
    );
  }
  if (!isSameDayTimed(fields)) return null;
  const block = { start: minutesOfDay(fields.start) ?? 0, end: minutesOfDay(fields.end) ?? 0 };
  const moved =
    kind === "update" &&
    before !== null &&
    isSameDayTimed(before) &&
    (before.start !== fields.start || before.end !== fields.end);
  if (!moved) {
    return (
      <div className="px-3.5 pt-2 pb-2">
        <HourGrid hours={gridHours([block])} blocks={[{ ...block, look, title }]} />
      </div>
    );
  }
  const old = { start: minutesOfDay(before.start) ?? 0, end: minutesOfDay(before.end) ?? 0 };
  const oldTitle = before.title.trim() === "" ? title : before.title;
  // Same day: one grid, the old place dashed under the new one.
  if (before.start.slice(0, 10) === fields.start.slice(0, 10)) {
    return (
      <div className="px-3.5 pt-2 pb-2">
        <HourGrid
          hours={gridHours([old, block])}
          blocks={[
            { ...old, look: "before", title: oldTitle },
            { ...block, look: "update", title },
          ]}
        />
      </div>
    );
  }
  // A shared grid when both fit in a working day's span, else each column frames its own.
  const shared = gridHours([old, block]);
  const together = shared.to - shared.from <= 10;
  return (
    <div className="grid grid-cols-2 gap-3 px-3.5 pt-2 pb-2">
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="ps-12 text-2xs text-foreground/40">
          {gt`Before`} {dayLabel(before.start, currentYear)}
        </span>
        <HourGrid
          hours={together ? shared : gridHours([old])}
          blocks={[{ ...old, look: "before", title: oldTitle }]}
        />
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="ps-12 text-2xs text-foreground/40">
          {gt`After`} {dayLabel(fields.start, currentYear)}
        </span>
        <HourGrid
          hours={together ? shared : gridHours([block])}
          blocks={[{ ...block, look: "update", title }]}
        />
      </div>
    </div>
  );
}

/** An event's old time, leaving out the day when it hasn't changed. */
const wasWhen = (before: CalendarEventFields, after: CalendarEventFields, year: number) => {
  const was = formatEventWhenParts(before, year);
  const now = formatEventWhenParts(after, year);
  if (was.time === null) return was.date;
  return was.date === now.date ? was.time : `${was.date}, ${was.time}`;
};

function WhenRow({
  fields,
  before,
  readOnly,
  year,
  onChange,
}: {
  year: number;
  fields: CalendarEventFields;
  before: CalendarEventFields | null;
  readOnly: boolean;
  onChange: (patch: Partial<CalendarEventFields>) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const when = formatEventWhenParts(fields, year);
  const type = fields.allDay ? "date" : "datetime-local";
  const toggleAllDay = (allDay: boolean) =>
    onChange({
      allDay,
      // Keep the days; a timed event gets a 9 to 10 default it can be edited from.
      start: allDay ? fields.start.slice(0, 10) : `${fields.start.slice(0, 10)}T09:00`,
      end: allDay ? fields.end.slice(0, 10) : `${fields.end.slice(0, 10)}T10:00`,
    });
  return (
    <div className={ROW}>
      <span className={LABEL}>{gt`When`}</span>
      {/* One line: the time, then the old time and the zone in grey, wrapping when narrow. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1">
        {open && !readOnly ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <input
              type={type}
              aria-label={gt`Starts`}
              className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-foreground outline-none focus-visible:outline-ring"
              value={fields.start}
              onChange={(event) => onChange({ start: event.target.value })}
            />
            <span className="text-foreground/40">–</span>
            <input
              type={type}
              aria-label={gt`Ends`}
              className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-foreground outline-none focus-visible:outline-ring"
              value={fields.end}
              onChange={(event) => onChange({ end: event.target.value })}
            />
            <label className="flex cursor-pointer items-center gap-1 text-foreground/60">
              <input
                type="checkbox"
                checked={fields.allDay}
                onChange={(event) => toggleAllDay(event.target.checked)}
              />
              {gt`All day`}
            </label>
            <Button size="xs" variant="ghost-muted" onClick={() => setOpen(false)}>
              {gt`Done`}
            </Button>
          </div>
        ) : (
          <button
            type="button"
            disabled={readOnly}
            className="flex cursor-pointer flex-wrap items-baseline gap-x-2.5 text-start text-foreground disabled:cursor-default focus-visible:outline-ring"
            onClick={() => setOpen(true)}
          >
            <span>{when.date}</span>
            {when.time === null ? null : <span>{when.time}</span>}
          </button>
        )}
        {before !== null ? (
          <span className="text-xs text-foreground/40">
            {gt`was`} <span className={WAS}>{wasWhen(before, fields, year)}</span>
          </span>
        ) : null}
        <span className="text-2xs text-foreground/40">{fields.timeZone.replaceAll("_", " ")}</span>
      </div>
    </div>
  );
}

/** A change this Mac holds. */
export function CalendarUpdateCard({
  environmentId,
  updateId,
}: {
  environmentId: EnvironmentId;
  updateId: string;
}) {
  const gt = useGT();
  const run = useAtomCommand(serverEnvironment.contextCalendarUpdate, {
    label: "calendar update",
    reportFailure: false,
    reportDefect: false,
  });
  const lookup = useEnvironmentQuery(
    serverEnvironment.contextCalendarUpdateGet({
      environmentId,
      input: { action: "get", id: updateId },
    }),
  );
  return (
    <CalendarChangeCard
      updateId={updateId}
      source={{
        data: lookup.data,
        error: lookup.error,
        refresh: lookup.refresh,
        run: async (input) => {
          const result = await run({ environmentId, input });
          return result._tag === "Success"
            ? result.value
            : { ok: false, error: gt`Could not reach Context. Try again.` };
        },
      }}
    />
  );
}

export function CalendarChangeCard({
  updateId,
  source: lookup,
  fixed = false,
}: {
  updateId: string;
  source: CardSource<CalendarUpdateActionInput, CalendarUpdateActionResult>;
  /** It can be confirmed or discarded, but not edited. */
  fixed?: boolean;
}) {
  const gt = useGT();
  const [acted, setActed] = useState<Update | null>(null);
  const [busy, setBusy] = useState<"saving" | "applying" | "discarding" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [edits, setEdits] = useState<CalendarEventFields | null>(null);
  // Empty optional fields sit in one "Add …" line until the user opens one.
  const [adding, setAdding] = useState<ReadonlySet<"where" | "guests" | "notes">>(new Set());
  const startAdding = (field: "where" | "guests" | "notes") =>
    setAdding((now) => new Set([...now, field]));
  const saving = useRef<Promise<boolean> | null>(null);

  const call = lookup.run;
  const settle = (result: CalendarUpdateActionResult) => {
    if (result.ok) {
      if (lookup.live) return true;
      setActed(result.update);
      // The same change may show in the thread and the main chat; both read this lookup.
      lookup.refresh();
    } else setError(result.error);
    return result.ok;
  };

  const notHeld = lookup.data?.ok === false;
  const looked = lookup.data?.ok === true ? lookup.data.update : null;
  // The newer of what this card did and what the lookup says, so another copy's action shows.
  const update =
    acted !== null && (looked === null || acted.updatedAt >= looked.updatedAt) ? acted : looked;
  const loading = update === null && !notHeld && lookup.error === null;
  const status = update?.status ?? "pending";
  const kind = update?.kind ?? "create";
  const open = status === "pending" || status === "failed";
  const readOnly = !open || busy !== null || kind === "cancel" || fixed;
  const fields = update?.fields ?? null;
  const shown = edits ?? fields;
  const before = kind === "update" ? (update?.original ?? null) : null;
  const changes = shown === null ? [] : calendarChanges(before, shown);
  const changed = new Set(changes);
  const guests = attendeeDiff(before?.attendees ?? shown?.attendees ?? [], shown?.attendees ?? []);
  const edit = (patch: Partial<CalendarEventFields>) => {
    if (shown !== null) setEdits({ ...shown, ...patch });
  };

  const save = (): Promise<boolean> => {
    if (edits === null) return Promise.resolve(true);
    if (saving.current) return saving.current;
    const pending = edits;
    setBusy("saving");
    setError(null);
    saving.current = call({ action: "update", id: updateId, fields: pending }).then((result) => {
      saving.current = null;
      setBusy(null);
      const ok = settle(result);
      // Typing that went on while it saved stays as an edit.
      if (ok) setEdits((now) => (now === pending ? null : now));
      return ok;
    });
    return saving.current;
  };
  const saveOnLeave = (event: FocusEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (edits !== null && !readOnly) void save();
  };

  // Confirming works like sending an email: a countdown with Undo and "now", then the change
  // goes to the calendar. The hold lives in this card, so closing the app during it applies
  // nothing.
  const [hold, setHold] = useState<{ readonly startedAt: number; readonly applyAt: number } | null>(
    null,
  );
  const [now, setNow] = useState(() => Date.now());
  const holdApplied = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks the confirm countdown, which applies the change when it runs out
  useEffect(() => {
    if (hold === null) return;
    const tick = setInterval(() => setNow(Date.now()), HOLD_TICK_MS);
    return () => clearInterval(tick);
  }, [hold]);
  const holdLeftMs = hold === null ? 0 : Math.max(0, hold.applyAt - now);
  const applyNowArmed = hold !== null && now - hold.startedAt >= APPLY_NOW_ARM_MS;
  const startHold = () => {
    const at = Date.now();
    holdApplied.current = false;
    setNow(at);
    setHold({ startedAt: at, applyAt: at + APPLY_HOLD_MS });
  };

  const apply = async () => {
    holdApplied.current = true;
    setHold(null);
    if (!(await save())) return;
    setBusy("applying");
    setError(null);
    settle(await call({ action: "apply", id: updateId }));
    setBusy(null);
  };
  const holdOver = hold !== null && holdLeftMs === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the countdown running out is what applies the change, as on iOS
  useEffect(() => {
    if (holdOver && !holdApplied.current) void apply();
  });

  // Dates in this year leave the year off; read once, the card isn't open across New Year.
  const [currentYear] = useState(() => new Date().getFullYear());
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const discardDialogBody = useRef<HTMLDivElement>(null);
  const discard = async () => {
    setConfirmingDiscard(false);
    setBusy("discarding");
    setError(null);
    settle(await call({ action: "discard", id: updateId }));
    setBusy(null);
    setEdits(null);
  };

  const hasGuests = (shown?.attendees.length ?? 0) > 0;
  // As on iOS, "Send invite" and the like only when someone outside the firm is told.
  const outside =
    update === null || shown === null
      ? []
      : (update.outside ??
        outsideGuests(update.account, [...shown.attendees, ...(before?.attendees ?? [])]));
  const confirmLabel = calendarConfirmLabel(kind, outside.length > 0);
  const holdVerb =
    kind === "create"
      ? gt`Adding in ${Math.ceil(holdLeftMs / 1000)}s`
      : kind === "update"
        ? gt`Updating in ${Math.ceil(holdLeftMs / 1000)}s`
        : gt`Removing in ${Math.ceil(holdLeftMs / 1000)}s`;
  const nowLabel =
    kind === "create" ? gt`Add now` : kind === "update" ? gt`Update now` : gt`Remove now`;
  const externalGuests = new Set(outside.map((email) => email.trim().toLowerCase()));
  const meetLabel = update?.provider === "outlook" ? gt`Teams` : gt`Google Meet`;

  const addable =
    shown === null || readOnly || loading
      ? []
      : [
          shown.location === "" && !changed.has("location") && !adding.has("where")
            ? { key: "where", label: gt`Add place`, onClick: () => startAdding("where") }
            : null,
          !hasGuests && guests.removed.length === 0 && !adding.has("guests")
            ? { key: "guests", label: gt`Add guests`, onClick: () => startAdding("guests") }
            : null,
          !shown.addVideoMeeting
            ? {
                key: "video",
                label: gt`Add ${meetLabel} link`,
                onClick: () => edit({ addVideoMeeting: true }),
              }
            : null,
          shown.description === "" && !changed.has("description") && !adding.has("notes")
            ? { key: "notes", label: gt`Add notes`, onClick: () => startAdding("notes") }
            : null,
        ].filter((item) => item !== null);

  return (
    <section
      className={cn("group/card", AGENT_CARD)}
      aria-label={gt`Calendar change`}
      aria-busy={loading || busy !== null}
      onBlur={saveOnLeave}
    >
      <header className="flex items-center gap-2 px-3.5 pt-2.5">
        {update?.provider === "google" ? (
          <GoogleCalendarIcon className="size-4 shrink-0" aria-hidden />
        ) : null}
        <input
          aria-label={gt`Event title`}
          placeholder={gt`Untitled event`}
          className={cn(
            "field-sizing-content min-w-12 max-w-full shrink truncate bg-transparent py-0.5 text-sm font-medium text-foreground outline-none placeholder:text-muted-foreground/50 read-only:cursor-default",
            kind === "cancel" && "line-through decoration-foreground/40",
          )}
          value={shown?.title ?? ""}
          readOnly={readOnly || loading}
          onChange={(event) => edit({ title: event.target.value })}
        />
        <div className="ms-auto flex shrink-0 items-center gap-2 text-xs text-foreground/40">
          {busy === "saving" ? (
            <span>{gt`Saving…`}</span>
          ) : edits !== null && !readOnly ? (
            <Button size="xs-pill" variant="ghost-muted" onClick={() => setEdits(null)}>
              <Undo2Icon />
              {gt`Undo edits`}
            </Button>
          ) : edits !== null ? (
            <span>{gt`Edited`}</span>
          ) : null}
          {open && !loading && hold === null && busy === null ? (
            // Shown on hover or keyboard focus, so it stays one click away without crowding.
            <span className="opacity-0 transition-opacity group-focus-within/card:opacity-100 group-hover/card:opacity-100">
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Discard this change`}
                onClick={() => setConfirmingDiscard(true)}
              >
                <Trash2Icon />
              </Button>
            </span>
          ) : null}
          {open && hold !== null ? (
            <span
              className="flex h-6 items-center gap-0.5 rounded-full border border-border/60 bg-foreground/[0.06] ps-2 pe-px [--ring:var(--muted-foreground)]"
              role="group"
              aria-label={holdVerb}
            >
              <span className="pe-1 text-xs text-muted-foreground tabular-nums">{holdVerb}</span>
              <Button size="xs-pill" variant="ghost-muted" onClick={() => setHold(null)}>
                {gt`Undo`}
              </Button>
              <Button
                size="xs-pill"
                variant="inverse"
                onClick={() => {
                  if (applyNowArmed) void apply();
                }}
              >
                {nowLabel}
              </Button>
            </span>
          ) : busy === "applying" || status === "applying" ? (
            <span className="flex h-6 items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground">
              <Spinner size="xs" tone="muted" aria-hidden />
              {kind === "create" ? gt`Adding` : kind === "update" ? gt`Updating` : gt`Removing`}
            </span>
          ) : busy === "discarding" ? (
            <span className="flex h-6 items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground">
              <Spinner size="xs" tone="muted" aria-hidden />
              {gt`Discarding`}
            </span>
          ) : open && !loading && !notHeld ? (
            <Button size="xs" variant="ghost-muted" disabled={busy !== null} onClick={startHold}>
              {confirmLabel}
            </Button>
          ) : status === "applied" ? (
            <span className="flex h-6 items-center gap-1 px-2 text-xs font-medium text-muted-foreground">
              <CheckIcon className="size-3.5" aria-hidden />
              {calendarAppliedLabel(kind)}
            </span>
          ) : status === "discarded" ? (
            <span className="flex h-6 items-center px-2 text-xs font-medium text-muted-foreground">
              {gt`Discarded`}
            </span>
          ) : null}
        </div>
      </header>

      <p
        className={cn(
          "px-3.5 pb-1 text-xs",
          kind === "cancel" ? "text-destructive-foreground" : "text-foreground/40",
        )}
      >
        {[
          kind === "create" ? null : calendarKindLabel(kind, changes),
          update?.account ?? null,
          ...(update?.repeats ?? []),
        ]
          .filter((part) => part !== null && part !== "")
          .join(" · ")}
      </p>

      {shown !== null && !loading ? (
        <EventPicture kind={kind} fields={shown} before={before} currentYear={currentYear} />
      ) : null}

      {loading || shown === null ? (
        loading ? (
          <div className="flex flex-col gap-2 px-3.5 py-3" aria-label={gt`Loading`}>
            <div className="h-4 w-1/3 animate-pulse rounded bg-foreground/10" />
            <div className="h-12 animate-pulse rounded-lg bg-foreground/5" />
          </div>
        ) : null
      ) : (
        <div className="flex flex-col pb-2">
          {changed.has("title") && before !== null ? (
            <div className="px-3.5 pb-1">
              <Was text={before.title} />
            </div>
          ) : null}
          <WhenRow
            year={currentYear}
            fields={shown}
            before={changed.has("time") ? before : null}
            readOnly={readOnly}
            onChange={edit}
          />
          {shown.location !== "" || changed.has("location") || adding.has("where") ? (
            <div className={ROW}>
              <span className={LABEL}>{gt`Where`}</span>
              <div className="flex min-w-0 flex-1 flex-col">
                <input
                  aria-label={gt`Location`}
                  placeholder={gt`Add a place`}
                  autoFocus={adding.has("where") && shown.location === ""}
                  className={INPUT}
                  value={shown.location}
                  readOnly={readOnly}
                  onChange={(event) => edit({ location: event.target.value })}
                />
                {changed.has("location") && before !== null ? <Was text={before.location} /> : null}
              </div>
            </div>
          ) : null}
          {hasGuests || guests.removed.length > 0 || adding.has("guests") ? (
            <div className={ROW}>
              <span className={LABEL}>{gt`Guests`}</span>
              <Guests
                guests={shown.attendees}
                external={externalGuests}
                added={new Set(before === null ? [] : guests.added.map((e) => e.toLowerCase()))}
                removed={before === null ? [] : guests.removed}
                readOnly={readOnly}
                autoFocus={adding.has("guests") && !hasGuests}
                onChange={(attendees) => edit({ attendees })}
              />
            </div>
          ) : null}
          {kind !== "cancel" && shown.addVideoMeeting ? (
            <div className={ROW}>
              <span className={LABEL}>{gt`Video`}</span>
              <span className="flex items-center gap-1 rounded-full bg-foreground/10 py-0.5 ps-2 pe-2 text-xs font-medium">
                {gt`${meetLabel} link`}
                {readOnly ? null : (
                  <button
                    type="button"
                    aria-label={gt`Remove the ${meetLabel} link`}
                    className="cursor-pointer text-foreground/55 hover:text-foreground focus-visible:outline-ring"
                    onClick={() => edit({ addVideoMeeting: false })}
                  >
                    <XIcon className="size-3" />
                  </button>
                )}
              </span>
            </div>
          ) : null}
          {shown.description !== "" || changed.has("description") || adding.has("notes") ? (
            <div className={ROW}>
              <span className={LABEL}>{gt`Notes`}</span>
              <div className="flex min-w-0 flex-1 flex-col">
                <textarea
                  aria-label={gt`Notes`}
                  placeholder={gt`Add notes`}
                  autoFocus={adding.has("notes") && shown.description === ""}
                  className={cn(INPUT, "field-sizing-content max-h-60 min-h-5 resize-none")}
                  value={shown.description}
                  readOnly={readOnly}
                  onChange={(event) => edit({ description: event.target.value })}
                />
                {changed.has("description") && before !== null ? (
                  <span className="text-xs text-foreground/40">{gt`Notes change`}</span>
                ) : null}
              </div>
            </div>
          ) : null}
          {addable.length > 0 ? (
            // The empty optional fields, as one quiet line instead of a row of placeholders each.
            <div className={ROW}>
              <span className={LABEL} aria-hidden />
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 text-xs text-foreground/40">
                {addable.map((item, index) => (
                  <span key={item.key} className="flex items-center gap-x-1">
                    {index > 0 ? <span aria-hidden>·</span> : null}
                    <button
                      type="button"
                      className="cursor-pointer rounded-sm hover:text-foreground focus-visible:outline-ring"
                      onClick={item.onClick}
                    >
                      {item.label}
                    </button>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}

      <footer className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 pb-2.5 text-2xs text-foreground/40 empty:hidden">
        {error !== null ? <span className="text-destructive-foreground">{error}</span> : null}
        {error === null && status === "failed" && update?.error ? (
          <span className="text-destructive-foreground">
            {gt`Couldn't update your calendar.`} {update.error}
          </span>
        ) : null}
        {lookup.error !== null && update === null ? (
          <>
            <span className="text-muted-foreground">{gt`Couldn't load this change.`}</span>
            <Button size="xs" variant="ghost-muted" onClick={() => lookup.refresh()}>
              {gt`Retry`}
            </Button>
          </>
        ) : null}
        {notHeld ? (
          <span className="text-muted-foreground">
            {gt`Context isn't holding this change, so it can't be applied from here.`}
          </span>
        ) : null}
      </footer>
      <AlertDialog open={confirmingDiscard} onOpenChange={setConfirmingDiscard}>
        <AlertDialogPopup
          bottomStickOnMobile={false}
          initialFocus={discardDialogBody}
          className="max-w-72 overflow-hidden text-center [--contrast-ring:var(--muted-foreground)] [--ring:var(--muted-foreground)]"
        >
          <div
            ref={discardDialogBody}
            tabIndex={-1}
            className="flex flex-col gap-1.5 px-5 pt-5 pb-4 outline-none"
          >
            <AlertDialogTitle>{gt`Discard this change?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`It's thrown away and nothing changes on your calendar.`}
            </AlertDialogDescription>
          </div>
          <div className="grid grid-cols-2 gap-2 px-4 pb-4">
            <AlertDialogClose render={<Button variant="alert" />}>{gt`Cancel`}</AlertDialogClose>
            <Button variant="alert-destructive" onClick={() => void discard()}>
              {gt`Discard`}
            </Button>
          </div>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}
