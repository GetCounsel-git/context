/**
 * The text of a Slack or Teams message, edited in place, with each mention highlighted where it
 * stands and people suggested after an `@`, after the Counsel iOS editor (MentionTextEditor.swift).
 */
import type { ChatMessagePerson } from "@t3tools/contracts/chatMessage";
import type { ContextCloudPerson } from "@t3tools/contracts/contextCloud";
import { chatMentionRanges, chatPendingMention } from "@t3tools/shared/chatMessage";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Popover, PopoverPopup } from "../ui/popover";

/** Best match first; null when it couldn't be asked. */
export type MentionSearch = (query: string) => Promise<ReadonlyArray<ContextCloudPerson> | null>;

const SEARCH_PAUSE_MS = 120;
const SUGGESTIONS = 6;
// A full list. The side is picked for one up front, so the list never flips as results come.
const LIST_HEIGHT = 300;

const NOBODY: ReadonlyArray<ContextCloudPerson> = [];

/**
 * Who the `@…` being typed could mean. Until the next answer comes, the last one stays up with only
 * those who still match, so a quick Enter never picks someone else.
 */
function useSuggestions(
  pending: { readonly start: number; readonly query: string } | null,
  search: MentionSearch | undefined,
) {
  const start = pending?.start ?? null;
  const query = pending?.query ?? null;
  const [found, setFound] = useState<{
    readonly start: number;
    readonly query: string;
    readonly people: ReadonlyArray<ContextCloudPerson>;
  } | null>(null);
  const ask = useEffectEvent((asked: string) => search?.(asked) ?? null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- searches Slack a pause after the last key
  useEffect(() => {
    if (start === null || query === null) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      const people = await ask(query);
      if (current) setFound({ start, query, people: people?.slice(0, SUGGESTIONS) ?? NOBODY });
    }, SEARCH_PAUSE_MS);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [start, query]);
  if (found === null || query === null || found.start !== start) return NOBODY;
  if (found.query === query) return found.people;
  const typed = query.toLowerCase();
  return found.people.filter(({ name, handle }) =>
    `${name} ${handle ?? ""}`.toLowerCase().includes(typed),
  );
}

function PersonRow({ person }: { person: ContextCloudPerson }) {
  const [broken, setBroken] = useState(false);
  const detail = [person.handle === null ? null : `@${person.handle}`, person.title]
    .filter((part) => part !== null && part !== "")
    .join(" · ");
  return (
    <>
      <span className="flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-foreground/10 text-xs font-medium text-muted-foreground">
        {person.imageUrl === null || broken ? (
          person.name.slice(0, 1).toUpperCase()
        ) : (
          <img
            src={person.imageUrl}
            alt=""
            className="size-full object-cover"
            onError={() => setBroken(true)}
          />
        )}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium">{person.name}</span>
        {detail === "" ? null : (
          <span className="truncate text-xs text-muted-foreground">{detail}</span>
        )}
      </span>
    </>
  );
}

// The text and the field over it must break lines alike.
const MESSAGE_TEXT = "col-start-1 row-start-1 min-w-0 text-sm whitespace-pre-wrap wrap-anywhere";

/** A field can't style part of its text, so the words are drawn under it and its own are clear. */
export function ChatMessageField({
  text,
  mentions,
  readOnly,
  search,
  onPick,
  onChange,
}: {
  text: string;
  mentions: ReadonlyArray<ChatMessagePerson>;
  readOnly: boolean;
  search: MentionSearch | undefined;
  /** Takes someone from the suggestions, and answers with the name to write for them. */
  onPick: (person: ContextCloudPerson) => string;
  onChange: (text: string) => void;
}) {
  const gt = useGT();
  const listId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [selected, setSelected] = useState<{ start: number; end: number } | null>(null);
  const [side, setSide] = useState<"top" | "bottom">("bottom");
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [highlight, setHighlight] = useState({ start: -1, query: "", index: 0 });
  // Where the `@` is drawn, for the list to open under.
  const [mark, setMark] = useState<HTMLSpanElement | null>(null);

  const ranges = chatMentionRanges(text, mentions);
  // A click selects the name after a mention's `@`: pick someone else, or type to search.
  const swapped = ranges.find(
    ({ start, end }) => selected?.start === start + 1 && selected.end === end,
  );
  const typed =
    search === undefined || selected === null || readOnly
      ? null
      : swapped
        ? { start: swapped.start, query: "" }
        : selected.start === selected.end
          ? chatPendingMention(text, selected.end, ranges)
          : null;
  const pending = typed !== null && typed.start !== dismissedAt ? typed : null;
  const people = useSuggestions(pending, search);
  const open = pending !== null && people.length > 0;
  const activeIndex =
    highlight.start === pending?.start && highlight.query === pending.query
      ? Math.min(highlight.index, people.length - 1)
      : 0;

  const syncCaret = (target: HTMLTextAreaElement) => {
    const rect = target.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom;
    setSide(below < LIST_HEIGHT && rect.top > below ? "top" : "bottom");
    setSelected({ start: target.selectionStart, end: target.selectionEnd });
  };
  const pick = (person: ContextCloudPerson) => {
    if (pending === null || selected === null) return;
    const name = onPick(person);
    field.current?.setSelectionRange(pending.start, selected.end);
    // Only where the message has no space or punctuation of its own.
    const spaced = /^(?:$|[\p{L}\p{N}])/u.test(text.slice(selected.end));
    // Unlike setting the text, this can be undone like any other typing.
    document.execCommand("insertText", false, spaced ? `@${name} ` : `@${name}`);
  };

  const plain = (from: number, to: number): ReactNode =>
    pending !== null && pending.start >= from && pending.start < to ? (
      <span key={`plain-${from}`}>
        {text.slice(from, pending.start)}
        <span ref={setMark}>{text.slice(pending.start, pending.start + 1)}</span>
        {text.slice(pending.start + 1, to)}
      </span>
    ) : (
      text.slice(from, to)
    );
  const drawn: ReactNode[] = [];
  let from = 0;
  for (const { start, end } of ranges) {
    drawn.push(
      plain(from, start),
      <span
        ref={pending?.start === start ? setMark : undefined}
        key={start}
        data-mention
        className="rounded-sm bg-foreground/15 box-decoration-clone"
      >
        {text.slice(start, end)}
      </span>,
    );
    from = end;
  }
  drawn.push(plain(from, text.length));

  return (
    <div className="grid px-3.5 pb-2.5">
      <div aria-hidden className={cn(MESSAGE_TEXT, "pointer-events-none text-foreground")}>
        {drawn}
        {/* Holds the height of an empty message or a last empty line. */}
        {"\u200b"}
      </div>
      <textarea
        ref={field}
        aria-label={gt`Message`}
        placeholder={gt`Write your message`}
        className={cn(
          MESSAGE_TEXT,
          "h-full resize-none overflow-hidden bg-transparent text-transparent caret-foreground outline-none selection:bg-foreground/20 placeholder:text-muted-foreground/50 read-only:cursor-default",
        )}
        rows={1}
        value={text}
        readOnly={readOnly}
        role={search === undefined ? undefined : "combobox"}
        aria-autocomplete={search === undefined ? undefined : "list"}
        aria-expanded={search === undefined ? undefined : open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
        onChange={(event) => {
          onChange(event.target.value);
          syncCaret(event.target);
          setDismissedAt(null);
        }}
        onSelect={(event) => syncCaret(event.currentTarget)}
        onMouseDown={(event) => {
          // A click on selected text clears the selection only after `onClick`, so clear it first.
          if (swapped) event.currentTarget.setSelectionRange(swapped.end, swapped.end);
        }}
        onClick={(event) => {
          if (search === undefined || readOnly) return;
          const { selectionStart: at, selectionEnd: to } = event.currentTarget;
          const clicked = ranges.find(
            ({ start, end }) => at >= start && to <= end && at < end && to > start,
          );
          if (!clicked) return;
          event.currentTarget.setSelectionRange(clicked.start + 1, clicked.end);
          syncCaret(event.currentTarget);
          setDismissedAt(null);
        }}
        onBlur={() => setSelected(null)}
        onKeyDown={(event) => {
          // Some input methods confirm a word with an Enter that reports only keyCode 229.
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          const bare = !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;
          if (open && bare) {
            const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
            const active = people[activeIndex];
            const chosen = event.key === "Enter" || event.key === "Tab";
            if (step !== 0) {
              const index = (activeIndex + step + people.length) % people.length;
              setHighlight({ ...pending, index });
            } else if (event.key === "Escape") setDismissedAt(pending.start);
            else if (chosen && active) pick(active);
            if (step !== 0 || chosen || event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
          }
          // A mention goes whole: it is selected first, and the key then deletes the selection.
          const { selectionStart: at, selectionEnd } = event.currentTarget;
          if (readOnly) return;
          if (swapped && (event.key === "Backspace" || event.key === "Delete")) {
            event.currentTarget.setSelectionRange(swapped.start, swapped.end);
          }
          if (at !== selectionEnd) return;
          const touched = ranges.find(({ start, end }) =>
            event.key === "Backspace"
              ? at > start && at <= end
              : event.key === "Delete" && at >= start && at < end,
          );
          if (touched) event.currentTarget.setSelectionRange(touched.start, touched.end);
        }}
      />
      <Popover
        open={open && mark !== null}
        modal={false}
        onOpenChange={(next, details) => {
          if (next || details.event?.target === field.current) return;
          if (pending !== null) setDismissedAt(pending.start);
        }}
      >
        <PopoverPopup
          anchor={mark}
          side={side}
          align="start"
          padding="compact"
          width="sm"
          initialFocus={false}
          finalFocus={false}
        >
          <div id={listId} role="listbox" aria-label={gt`Mention a user`} className="-mx-1.5">
            {people.map((person, index) => (
              <div
                key={person.id}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                className={cn(
                  "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                  index === activeIndex &&
                    "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                )}
                onMouseMove={() => {
                  if (pending !== null && index !== activeIndex)
                    setHighlight({ ...pending, index });
                }}
                // Keeps focus, and the caret, in the message.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(person)}
              >
                <PersonRow person={person} />
              </div>
            ))}
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
