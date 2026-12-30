/**
 * A held Slack or Teams message after the Counsel iOS outbox (OutboxMessageView.swift): the
 * destination as the user knows it, an orange globe for anyone outside the firm, and the calendar
 * card's 10s send hold with Undo. The text is edited in place and saves when focus leaves.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ChatMessageActionInput,
  ChatMessageActionResult,
  ChatMessageFields,
  ChatMessagePerson,
} from "@t3tools/contracts/chatMessage";
import {
  chatDisplayText,
  chatMentionRanges,
  chatOffersBroadcast,
  chatOutsideReaders,
  chatPlatformName,
  chatStoredText,
  chatTargetDetail,
  chatTargetName,
} from "@t3tools/shared/chatMessage";
import { CheckIcon, ChevronDownIcon, GlobeIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useGT } from "gt-react";
import { use, useEffect, useRef, useState, type FocusEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { DraftAttachments } from "./DraftAttachments";
import { type CardSource, useRefreshOnFocus } from "./contextCloudDrafts";
import { AGENT_CARD } from "./TimelineRowParts";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "../../state/server";
import { MicrosoftTeamsIcon, SlackIcon } from "../Icons";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
import { isWorkerChatMessageRow } from "./mainChatChatMessages.logic";

type Row = Extract<TimelineRow, { kind: "chat-message" }>;
type Message = Extract<ChatMessageActionResult, { ok: true }>["message"];

// The same hold as an email send and the calendar card.
const SEND_HOLD_MS = 10_000;
const SEND_NOW_ARM_MS = 500;
const HOLD_TICK_MS = 100;

export function ChatMessageTimelineRow({ row }: { row: Row }) {
  const ctx = use(TimelineRowCtx);
  return (
    <div className={isWorkerChatMessageRow(row) ? "w-full min-w-0" : "min-w-0 px-1"}>
      <ChatMessageCard environmentId={ctx.activeThreadEnvironmentId} messageId={row.messageId} />
    </div>
  );
}

/** A person as a bubble; someone outside the firm gets the orange globe and edge, as on iOS. */
function PersonChip({ person }: { person: ChatMessagePerson }) {
  const gt = useGT();
  return (
    <span
      className={cn(
        "flex max-w-full min-w-0 items-center gap-1 rounded-full bg-foreground/10 py-0.5 ps-2 pe-2 text-xs font-medium",
        person.external ? "border border-warning/45" : "border border-foreground/[0.07]",
      )}
    >
      <span className="min-w-0 truncate">{person.name}</span>
      {person.external ? (
        <GlobeIcon
          className="size-3 shrink-0 text-warning"
          strokeWidth={2.5}
          aria-label={gt`External`}
        />
      ) : null}
    </span>
  );
}

// The text and the field over it must break lines alike.
const MESSAGE_TEXT = "col-start-1 row-start-1 min-w-0 text-sm whitespace-pre-wrap wrap-anywhere";

/**
 * The message, edited in place, with each mention highlighted where it stands, as on iOS. A field
 * can't style part of its text, so the words are drawn under it and its own are clear.
 */
function MessageField({
  text,
  mentions,
  readOnly,
  onChange,
}: {
  text: string;
  mentions: ReadonlyArray<ChatMessagePerson>;
  readOnly: boolean;
  onChange: (text: string) => void;
}) {
  const gt = useGT();
  const ranges = chatMentionRanges(text, mentions);
  const drawn: ReactNode[] = [];
  let from = 0;
  for (const { start, end } of ranges) {
    drawn.push(
      text.slice(from, start),
      <span key={start} data-mention className="rounded-sm bg-foreground/15 box-decoration-clone">
        {text.slice(start, end)}
      </span>,
    );
    from = end;
  }
  drawn.push(text.slice(from));
  return (
    <div className="grid px-3.5 pb-2.5">
      <div aria-hidden className={cn(MESSAGE_TEXT, "pointer-events-none text-foreground")}>
        {drawn}
        {/* Holds the height of an empty message or a last empty line. */}
        {"\u200b"}
      </div>
      <textarea
        aria-label={gt`Message`}
        placeholder={gt`Write your message`}
        className={cn(
          MESSAGE_TEXT,
          "h-full resize-none overflow-hidden bg-transparent text-transparent caret-foreground outline-none selection:bg-foreground/20 placeholder:text-muted-foreground/50 read-only:cursor-default",
        )}
        rows={1}
        value={text}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // A mention goes whole: it is selected first, and the key then deletes the selection.
          const field = event.currentTarget;
          if (readOnly || field.selectionStart !== field.selectionEnd) return;
          const at = field.selectionStart;
          const touched = ranges.find(({ start, end }) =>
            event.key === "Backspace"
              ? at > start && at <= end
              : event.key === "Delete" && at >= start && at < end,
          );
          if (touched) field.setSelectionRange(touched.start, touched.end);
        }}
      />
    </div>
  );
}

/** A message this Mac holds. */
export function ChatMessageCard({
  environmentId,
  messageId,
}: {
  environmentId: EnvironmentId;
  messageId: string;
}) {
  const gt = useGT();
  const run = useAtomCommand(serverEnvironment.contextChatMessage, {
    label: "chat message",
    reportFailure: false,
    reportDefect: false,
  });
  const lookup = useEnvironmentQuery(
    serverEnvironment.contextChatMessageGet({
      environmentId,
      input: { action: "get", id: messageId },
    }),
  );
  return (
    <HeldChatMessageCard
      messageId={messageId}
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

export function HeldChatMessageCard({
  messageId,
  source: lookup,
}: {
  messageId: string;
  source: CardSource<ChatMessageActionInput, ChatMessageActionResult>;
}) {
  const gt = useGT();
  const [acted, setActed] = useState<Message | null>(null);
  const [busy, setBusy] = useState<"saving" | "sending" | "discarding" | "files" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Edits hold the text as shown (`@Name`); they go back to Slack's `<@ID>` when saved.
  const [edits, setEdits] = useState<ChatMessageFields | null>(null);
  const saving = useRef<Promise<boolean> | null>(null);

  const call = lookup.run;
  const settle = (result: ChatMessageActionResult) => {
    if (result.ok) {
      if (lookup.live) return true;
      setActed(result.message);
      // The same message may show in the thread and the main chat; both read this lookup.
      lookup.refresh();
    } else setError(result.error);
    return result.ok;
  };

  const notHeld = lookup.data?.ok === false;
  const looked = lookup.data?.ok === true ? lookup.data.message : null;
  // The newer of what this card did and what the lookup says, so another copy's action shows.
  const message =
    acted !== null && (looked === null || acted.updatedAt >= looked.updatedAt) ? acted : looked;
  const loading = message === null && !notHeld && lookup.error === null;
  const status = message?.status ?? "pending";
  const open = status === "pending" || status === "failed";
  const readOnly = !open || busy !== null || message?.locked === true;
  const mentions = message?.mentions ?? [];
  const stored = message?.fields ?? null;
  const shown: ChatMessageFields | null =
    edits ?? (stored === null ? null : { ...stored, text: chatDisplayText(stored.text, mentions) });
  const toStored = (fields: ChatMessageFields): ChatMessageFields =>
    message === null
      ? fields
      : { ...fields, text: chatStoredText(message.platform, fields.text, mentions) };
  const edit = (patch: Partial<ChatMessageFields>) => {
    if (shown !== null) setEdits({ ...shown, ...patch });
  };

  const save = (): Promise<boolean> => {
    if (edits === null) return Promise.resolve(true);
    if (saving.current) return saving.current;
    const pending = edits;
    setBusy("saving");
    setError(null);
    saving.current = call({ action: "update", id: messageId, fields: toStored(pending) }).then(
      (result) => {
        saving.current = null;
        setBusy(null);
        const ok = settle(result);
        // Typing that went on while it saved stays as an edit.
        if (ok) setEdits((now) => (now === pending ? null : now));
        return ok;
      },
    );
    return saving.current;
  };
  // What is typed is saved first, so the file goes on the draft as it is on screen.
  const changeFiles = async (step: () => Promise<string | null>) => {
    if (!(await save())) return;
    setBusy("files");
    setError(null);
    saving.current = step().then((problem) => {
      saving.current = null;
      setBusy(null);
      if (problem !== null) setError(problem);
      return problem === null;
    });
    await saving.current;
  };
  const saveOnLeave = (event: FocusEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (edits !== null && !readOnly) void save();
  };

  // Sending works like sending an email: a countdown with Undo and "Send now", then it posts.
  // The hold lives in this card, so closing the app during it posts nothing.
  const [hold, setHold] = useState<{ readonly startedAt: number; readonly sendAt: number } | null>(
    null,
  );
  const [now, setNow] = useState(() => Date.now());
  const holdSent = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks the send countdown, which posts the message when it runs out
  useEffect(() => {
    if (hold === null) return;
    const tick = setInterval(() => setNow(Date.now()), HOLD_TICK_MS);
    return () => clearInterval(tick);
  }, [hold]);
  const holdLeftMs = hold === null ? 0 : Math.max(0, hold.sendAt - now);
  const sendNowArmed = hold !== null && now - hold.startedAt >= SEND_NOW_ARM_MS;
  const startHold = () => {
    const at = Date.now();
    holdSent.current = false;
    setNow(at);
    setHold({ startedAt: at, sendAt: at + SEND_HOLD_MS });
  };
  const send = async () => {
    holdSent.current = true;
    setHold(null);
    if (!(await save())) return;
    setBusy("sending");
    setError(null);
    settle(await call({ action: "send", id: messageId }));
    setBusy(null);
  };
  useRefreshOnFocus(
    lookup.live === true && hold === null && edits === null && busy === null,
    lookup.refresh,
  );
  const holdOver = hold !== null && holdLeftMs === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the countdown running out is what sends the message, as on iOS
  useEffect(() => {
    if (holdOver && !holdSent.current) void send();
  });

  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const discardDialogBody = useRef<HTMLDivElement>(null);
  const discard = async () => {
    setConfirmingDiscard(false);
    setBusy("discarding");
    setError(null);
    settle(await call({ action: "discard", id: messageId }));
    setBusy(null);
    setEdits(null);
  };

  const target =
    message === null || shown === null
      ? null
      : {
          platform: message.platform,
          kind: message.kind,
          destination: message.destination,
          fields: shown,
        };
  const platformName = message === null ? "" : chatPlatformName(message.platform);
  const outside = message === null ? [] : chatOutsideReaders(message);
  const people = message?.destination.people ?? [];
  // A group's members always; a DM's other person only when they're outside the firm.
  const showPeople =
    message !== null &&
    ((message.kind === "group_dm" && people.length > 0) ||
      (message.kind === "dm" && people.some((person) => person.external)));
  // Saving what was typed leaves the choice open; anything else in progress closes it.
  const fixed =
    !open || message?.locked === true || hold !== null || (busy !== null && busy !== "saving");
  const holdLabel = gt`Sending in ${Math.ceil(holdLeftMs / 1000)}s`;
  const files = message?.files ?? [];
  const empty = (shown?.text.trim() ?? "") === "" && files.length === 0;

  return (
    <section
      className={AGENT_CARD}
      aria-label={gt`${platformName} message`}
      aria-busy={loading || busy !== null}
      onBlur={saveOnLeave}
    >
      <header className="flex items-center gap-2 px-3.5 pt-2.5">
        {message?.platform === "slack" ? (
          <SlackIcon className="size-4 shrink-0" aria-hidden />
        ) : message?.platform === "teams" ? (
          <MicrosoftTeamsIcon className="size-4 shrink-0" aria-hidden />
        ) : null}
        <span className="min-w-0 truncate text-sm font-medium text-foreground">
          {target === null ? "" : chatTargetName(target)}
        </span>
        {outside.length > 0 ? (
          <SharedTooltipTrigger
            label={gt`People outside your firm will see this.`}
            render={<span className="flex shrink-0" />}
          >
            <GlobeIcon
              className="size-3.5 text-warning"
              strokeWidth={2.5}
              role="img"
              aria-label={gt`People outside your firm will see this.`}
            />
          </SharedTooltipTrigger>
        ) : null}
        <div className="ms-auto flex shrink-0 items-center gap-2 text-xs text-foreground/40">
          {busy === "saving" ? (
            <span>{gt`Saving…`}</span>
          ) : edits !== null ? (
            <span>{gt`Edited`}</span>
          ) : null}
          {edits !== null && !readOnly ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Undo`}
              onClick={() => setEdits(null)}
            >
              <Undo2Icon />
            </Button>
          ) : null}
          {open && !loading && hold === null && busy === null ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Discard this message`}
              onClick={() => setConfirmingDiscard(true)}
            >
              <Trash2Icon />
            </Button>
          ) : null}
          {open && hold !== null ? (
            <span
              className="flex h-6 items-center gap-0.5 rounded-full border border-border/60 bg-foreground/[0.06] ps-2 pe-px [--ring:var(--muted-foreground)]"
              role="group"
              aria-label={holdLabel}
            >
              <span className="pe-1 text-xs text-muted-foreground tabular-nums">{holdLabel}</span>
              <Button size="xs-pill" variant="ghost-muted" onClick={() => setHold(null)}>
                {gt`Undo`}
              </Button>
              <Button
                size="xs-pill"
                variant="inverse"
                onClick={() => {
                  if (sendNowArmed) void send();
                }}
              >
                {gt`Send now`}
              </Button>
            </span>
          ) : busy === "sending" || status === "sending" ? (
            <span className="flex h-6 items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground">
              <Spinner size="xs" tone="muted" aria-hidden />
              {gt`Sending`}
            </span>
          ) : busy === "discarding" ? (
            <span className="flex h-6 items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground">
              <Spinner size="xs" tone="muted" aria-hidden />
              {gt`Discarding`}
            </span>
          ) : open && !loading && !notHeld ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={busy !== null || empty}
              onClick={startHold}
            >
              {gt`Send`}
            </Button>
          ) : status === "sent" ? (
            <span className="flex h-6 items-center gap-1 px-2 text-xs font-medium text-muted-foreground">
              <CheckIcon className="size-3.5" aria-hidden />
              {gt`Sent`}
            </span>
          ) : status === "discarded" ? (
            <span className="flex h-6 items-center px-2 text-xs font-medium text-muted-foreground">
              {gt`Discarded`}
            </span>
          ) : null}
        </div>
      </header>

      {/* The kind only when it says something: a plain post to a channel is the default. */}
      <div className="flex items-center px-3.5 pb-1 text-xs text-foreground/40 empty:hidden">
        {target !== null && message !== null && chatOffersBroadcast(message) && !fixed ? (
          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  className="flex cursor-pointer items-center gap-0.5 rounded-sm outline-none hover:text-foreground focus-visible:text-foreground data-popup-open:text-foreground"
                />
              }
            >
              {chatTargetDetail(target)}
              <ChevronDownIcon className="size-3" aria-hidden />
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuRadioGroup
                value={target.fields.broadcast}
                onValueChange={(broadcast: boolean) => edit({ broadcast })}
              >
                <MenuRadioItem value={false} closeOnClick>
                  <span className="flex items-center gap-3">
                    <span className="flex-1">{gt`Reply in thread only`}</span>
                    <MenuRadioItemIndicator />
                  </span>
                </MenuRadioItem>
                {/* Slack won't post a reply with files to the channel too. */}
                <MenuRadioItem
                  value={true}
                  closeOnClick
                  disabled={files.length > 0 && !target.fields.broadcast}
                >
                  <span className="flex items-center gap-3">
                    <span className="flex flex-1 flex-col">
                      {gt`Also post to the channel`}
                      {files.length > 0 ? (
                        <span className="text-xs text-muted-foreground">
                          {gt`Remove the files first`}
                        </span>
                      ) : null}
                    </span>
                    <MenuRadioItemIndicator />
                  </span>
                </MenuRadioItem>
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : target === null ||
          (target.kind === "channel" && !target.destination.isPrivate) ? null : (
          chatTargetDetail(target)
        )}
        {message?.workspace ? (
          <span className="not-first:before:px-1 not-first:before:content-['·']">
            {message.workspace}
          </span>
        ) : null}
      </div>

      {loading || shown === null || message === null ? (
        loading ? (
          <div className="flex flex-col gap-2 px-3.5 py-3" aria-label={gt`Loading`}>
            <div className="h-4 w-1/3 animate-pulse rounded bg-foreground/10" />
            <div className="h-12 animate-pulse rounded-lg bg-foreground/5" />
          </div>
        ) : null
      ) : (
        <div className="flex flex-col gap-1.5">
          {message.kind === "thread_reply" && message.destination.threadExcerpt ? (
            <p className="mx-3.5 line-clamp-2 border-s-2 border-foreground/15 ps-2 text-xs text-foreground/50">
              {message.destination.threadExcerpt}
            </p>
          ) : null}
          {showPeople ? (
            <div className="flex flex-wrap items-center gap-1.5 px-3.5">
              {people.map((person) => (
                <PersonChip key={person.id || person.name} person={person} />
              ))}
            </div>
          ) : null}
          <MessageField
            text={shown.text}
            mentions={mentions}
            readOnly={readOnly}
            onChange={(text) => edit({ text })}
          />
          <DraftAttachments
            files={files}
            editing={
              lookup.files === undefined || !open || hold !== null
                ? undefined
                : {
                    busy: busy !== null,
                    attaching: busy === "files",
                    confirmRemoval: gt`Take it off the message?`,
                    onAttach: (picked) =>
                      void changeFiles(async () => (await lookup.files?.attach(picked)) ?? null),
                    onRemove: (id) =>
                      void changeFiles(async () => (await lookup.files?.remove(id)) ?? null),
                  }
            }
          />
        </div>
      )}

      <footer className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 pb-2.5 text-2xs text-foreground/40 empty:hidden">
        {status === "sent" && message?.permalink ? (
          <a
            href={message.permalink}
            target="_blank"
            rel="noreferrer"
            className="underline decoration-foreground/30 hover:text-foreground"
          >
            {gt`Open in ${platformName}`}
          </a>
        ) : null}
        {error !== null ? <span className="text-destructive-foreground">{error}</span> : null}
        {error === null && status === "failed" && message?.error ? (
          <span className="text-destructive-foreground">
            {gt`Couldn't send.`} {message.error}
          </span>
        ) : null}
        {lookup.error !== null && message === null ? (
          <>
            <span className="text-muted-foreground">{gt`Couldn't load this message.`}</span>
            <Button size="xs" variant="ghost-muted" onClick={() => lookup.refresh()}>
              {gt`Retry`}
            </Button>
          </>
        ) : null}
        {notHeld ? (
          <span className="text-muted-foreground">
            {gt`Context isn't holding this message, so it can't be sent from here.`}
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
            <AlertDialogTitle>{gt`Discard this message?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`It's thrown away and nothing is sent to ${platformName}.`}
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
