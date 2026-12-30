/**
 * The chat's email draft, laid out like the Counsel iOS app's editor (EmailDraftView.swift):
 * large subject with Undo and a glass Send, a folded "To" line that opens to bubbles, and the
 * message on one soft card. Edits save when the cursor leaves; Send saves first, then asks.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EmailDraftActionResult } from "@t3tools/contracts/emailDraft";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  PlusIcon,
  Trash2Icon,
  Undo2Icon,
  UserPlusIcon,
  XIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { use, useEffect, useRef, useState, type FocusEvent } from "react";

import {
  EMAIL_SIGNATURE_LINK_LABEL,
  splitEmailSignature,
  resolveEmailSignature,
} from "@t3tools/shared/emailDraftTool";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { DraftAttachments } from "./DraftAttachments";
import { AGENT_CARD } from "./TimelineRowParts";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "../../state/server";
import { GmailIcon } from "../Icons";
import { AlertConfirm } from "../AlertConfirm";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
import { type CardSource, useRefreshOnFocus } from "./contextCloudDrafts";
import { isWorkerDraftRow } from "./mainChatDrafts.logic";

type Row = Extract<TimelineRow, { kind: "email-draft" }>;
type Draft = Extract<EmailDraftActionResult, { ok: true }>["draft"];
type Fields = NonNullable<Draft["snapshot"]>;
type Line = "to" | "cc" | "bcc";

// The iOS app's default send hold, and how soon after it starts Send now takes a click.
const SEND_HOLD_MS = 10_000;
const SEND_NOW_ARM_MS = 500;
const HOLD_TICK_MS = 100;

/** The countdown ring beside "Sending in", filling as the hold runs out, as on iOS. */
function HoldRing({ progress }: { progress: number }) {
  const r = 6;
  const length = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 -rotate-90 text-foreground" aria-hidden>
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.2}
        strokeWidth={2}
      />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.85}
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray={length}
        strokeDashoffset={length * (1 - Math.min(Math.max(progress, 0), 1))}
      />
    </svg>
  );
}

// The logo over the first recipient's avatar: one column, the avatar's width, so the logo, the
// avatar and the message text start on the same line.
const LEAD_COLUMN = "flex w-5.5 shrink-0 justify-center";

const EMPTY_FIELDS: Fields = { to: [], cc: [], bcc: [], subject: "", body: "" };

// The message box and the styled copy under it share these, so the text lines up exactly.
const BODY_TEXT = "px-3.5 pt-1 pb-2.5 text-sm leading-5.5 whitespace-pre-wrap break-words";

// Smaller than the message, as in the iOS editor (13pt against 17) and the sent email (12px).
// An inline span can't make a line shorter than its block's, so the lines keep the message's
// height and still match the text box over them.
const SIGNATURE_TEXT = "text-xs text-muted-foreground";

/**
 * The message with its signature as ordinary editable text, as in the iOS editor. A text box
 * can't style part of its text, so a copy drawn behind a see-through box shows the signature
 * muted, with "Context Systems" in the link blue, while the message still ends with one.
 */
function MessageBodyEditor({
  body,
  signature,
  readOnly,
  dimmed,
  onChange,
}: {
  body: string;
  signature: string | null;
  readOnly: boolean;
  dimmed: boolean;
  onChange: (body: string) => void;
}) {
  const gt = useGT();
  const split = splitEmailSignature(body, signature);
  const signatureAt =
    split.signature === null ? body.length : body.replace(/\s+$/u, "").lastIndexOf(split.signature);
  const message = body.slice(0, signatureAt);
  const signed = split.signature === null ? "" : body.slice(signatureAt);
  const link = signed.indexOf(EMAIL_SIGNATURE_LINK_LABEL);
  return (
    <div className={cn("relative grid", dimmed && "opacity-60")}>
      <div
        aria-hidden
        className={cn(BODY_TEXT, "col-start-1 row-start-1 min-h-20 text-foreground")}
      >
        {message}
        {signed === "" ? null : link < 0 ? (
          <span className={SIGNATURE_TEXT}>{signed}</span>
        ) : (
          <span className={SIGNATURE_TEXT}>
            {signed.slice(0, link)}
            <span className="text-signature-link underline underline-offset-2">
              {EMAIL_SIGNATURE_LINK_LABEL}
            </span>
            {signed.slice(link + EMAIL_SIGNATURE_LINK_LABEL.length)}
          </span>
        )}
        {/* A trailing newline needs a character after it to take up its line. */}
        {"\u200b"}
      </div>
      <textarea
        aria-label={gt`Message`}
        placeholder={gt`Write your message`}
        className={cn(
          BODY_TEXT,
          "col-start-1 row-start-1 h-full resize-none overflow-hidden bg-transparent text-transparent caret-foreground outline-none selection:bg-foreground/20 placeholder:text-foreground/30 read-only:cursor-default",
        )}
        value={body}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

const parseAddresses = (text: string): string[] =>
  text
    .split(/[,;\s]+/u)
    .map((address) => address.trim())
    .filter((address) => address !== "");

/** "Bob Jones <bob@example.com>" → "bob@example.com". */
const bareAddress = (address: string) => /<([^>]+)>/u.exec(address)?.[1] ?? address;

/** The name part when there is one, else the address. */
const displayName = (address: string) => {
  const named = /^\s*"?([^"<]+?)"?\s*</u.exec(address)?.[1];
  return named && named.trim() !== "" ? named.trim() : bareAddress(address);
};

const initials = (address: string) => {
  const local = bareAddress(address).split("@")[0] ?? address;
  const letters = local
    .split(/[^\p{L}]+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
  return letters || "?";
};

/** The address's initials on a soft circle, as the app's placeholder avatar. */
function DraftAvatar({ address, size }: { address: string; size: "sm" | "md" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-foreground/15 font-semibold text-foreground/80",
        size === "md" ? "size-5.5 text-4xs" : "size-4.5 text-4xs",
      )}
    >
      {initials(address)}
    </span>
  );
}

export function EmailDraftTimelineRow({ row }: { row: Row }) {
  const ctx = use(TimelineRowCtx);
  return (
    // In the main chat a worker's draft lines up with the assistant bubbles' column.
    <div className={isWorkerDraftRow(row) ? "w-full min-w-0" : "min-w-0 px-1"}>
      <EmailDraftCard
        environmentId={ctx.activeThreadEnvironmentId}
        provider={row.provider}
        draftId={row.draftId}
        initialFields={row.fields}
      />
    </div>
  );
}

interface DraftTarget {
  environmentId: EnvironmentId;
  provider: "gmail" | "outlook";
  draftId: string;
}

function useDraftLookup({ environmentId, provider, draftId }: DraftTarget) {
  return useEnvironmentQuery(
    serverEnvironment.contextEmailDraftGet({
      environmentId,
      input: { action: "get", provider, account: "", draftId },
    }),
  );
}

/** One recipient line, open: its label, a bubble per address, and a field to add more. */
function RecipientsRow({
  label,
  addresses,
  readOnly,
  onChange,
  autoFocus,
}: {
  label: string;
  addresses: ReadonlyArray<string>;
  readOnly: boolean;
  onChange: (next: string[]) => void;
  autoFocus?: boolean;
}) {
  const gt = useGT();
  const [entry, setEntry] = useState("");
  const take = () => {
    const added = parseAddresses(entry);
    if (added.length > 0) onChange([...addresses, ...added]);
    setEntry("");
  };
  return (
    <div className="flex items-start gap-2 py-1">
      <span className="w-8 shrink-0 pt-0.5 text-xs text-muted-foreground">{label}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {addresses.map((address, index) => (
          <span
            key={address}
            className="flex max-w-full min-w-0 items-center gap-1 rounded-full bg-foreground/10 py-0.5 ps-0.5 pe-2 text-xs font-medium"
          >
            <DraftAvatar address={address} size="sm" />
            <span className="min-w-0 truncate">{displayName(address)}</span>
            {readOnly ? null : (
              <button
                type="button"
                aria-label={gt`Remove ${address} from ${label}`}
                className="cursor-pointer text-foreground/55 hover:text-foreground focus-visible:outline-ring"
                onClick={() => onChange(addresses.filter((_, at) => at !== index))}
              >
                <XIcon className="size-3" />
              </button>
            )}
          </span>
        ))}
        {readOnly ? null : (
          <input
            aria-label={gt`Add to ${label}`}
            placeholder={addresses.length === 0 ? gt`Add address` : ""}
            autoFocus={autoFocus}
            className="min-w-20 flex-1 bg-transparent py-0.5 text-xs outline-none placeholder:text-muted-foreground/60"
            value={entry}
            onChange={(event) => setEntry(event.target.value)}
            onBlur={take}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === "," || event.key === ";") {
                event.preventDefault();
                take();
              } else if (event.key === "Backspace" && entry === "" && addresses.length > 0) {
                onChange(addresses.slice(0, -1));
              }
            }}
          />
        )}
      </div>
    </div>
  );
}

/** "+ Cc" / "+ Bcc": opens that line. */
function RevealChip({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex cursor-pointer items-center gap-0.5 rounded-full bg-foreground/[0.08] px-2 py-0.5 text-2xs font-medium text-foreground/60 hover:text-foreground focus-visible:outline-ring"
    >
      <PlusIcon className="size-2.5" aria-hidden />
      {label}
    </button>
  );
}

function CountTag({ text }: { text: string }) {
  return (
    <span className="shrink-0 rounded-full bg-foreground/12 px-1.5 py-px text-2xs font-medium text-foreground/60">
      {text}
    </span>
  );
}

/** A draft in a mailbox this Mac reaches. */
export function EmailDraftCard({
  environmentId,
  provider,
  draftId,
  initialFields,
  href,
}: DraftTarget & { initialFields: Fields | null; href?: string | undefined }) {
  const gt = useGT();
  // Saving a draft with attachments makes it again in the mailbox under a new id; follow it.
  const [currentId, setCurrentId] = useState(draftId);
  const target = { provider, account: "", draftId: currentId } as const;
  const settingsSignature = useEnvironmentSettings(environmentId, resolveEmailSignature);
  const run = useAtomCommand(serverEnvironment.contextEmailDraft, {
    label: "email draft",
    reportFailure: false,
    reportDefect: false,
  });
  const lookup = useDraftLookup({ environmentId, provider, draftId: currentId });
  return (
    <HeldEmailCard
      provider={provider}
      initialFields={initialFields}
      href={href}
      bodySignature={settingsSignature}
      source={{
        data: lookup.data,
        error: lookup.error,
        refresh: lookup.refresh,
        run: async (input) => {
          const result = await run({ environmentId, input: { ...target, ...input } });
          if (result._tag !== "Success") {
            return { ok: false, error: gt`Could not reach Context. Try again.` };
          }
          if (result.value.ok) setCurrentId(result.value.draft.draftId);
          return result.value;
        },
      }}
    />
  );
}

export type EmailCardAction =
  | { readonly action: "send" | "delete" }
  | { readonly action: "update"; readonly fields: Fields };
export type EmailCardResult =
  | {
      readonly ok: true;
      readonly draft: {
        readonly status: Draft["status"] | "sending";
        readonly snapshot: Fields | null;
      };
    }
  | { readonly ok: false; readonly error: string };

export function HeldEmailCard({
  provider,
  source: lookup,
  initialFields = null,
  href,
  bodySignature = null,
  signature = null,
  problem = null,
}: {
  /** Null when all that is known is that it is in their mailbox. */
  provider: "gmail" | "outlook" | null;
  source: CardSource<EmailCardAction, EmailCardResult>;
  initialFields?: Fields | null;
  href?: string | undefined;
  /** The signature a body may end with, to set apart. */
  bodySignature?: string | null;
  /** A signature kept apart from the body, shown under it. */
  signature?: string | null;
  /** Why the last send didn't happen. */
  problem?: string | null;
}) {
  const gt = useGT();
  const [acted, setDraft] = useState<Extract<EmailCardResult, { ok: true }>["draft"] | null>(null);
  const [busy, setBusy] = useState<"saving" | "sending" | "deleting" | "files" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [edits, setEdits] = useState<Fields | null>(null);
  const [recipientsOpen, setRecipientsOpen] = useState(false);
  const [opened, setOpened] = useState<{ cc: boolean; bcc: boolean; focus: Line | null }>({
    cc: false,
    bcc: false,
    focus: null,
  });
  const saving = useRef<Promise<boolean> | null>(null);
  const follow = (next: NonNullable<typeof acted>) => {
    if (!lookup.live) setDraft(next);
  };
  const call = lookup.run;

  const notTracked = lookup.data?.ok === false;
  const looked = lookup.data?.ok === true ? lookup.data.draft : null;
  const draft = acted ?? looked;
  const loading = draft === null && initialFields === null && !notTracked && lookup.error === null;
  const fields: Fields = draft?.snapshot ?? initialFields ?? EMPTY_FIELDS;
  const status = draft?.status ?? "pending";
  const attachments = fields.attachments ?? [];
  // Without Context's own copy of every file, a save would drop them, so the card is read-only.
  const attachmentsLocked =
    attachments.length > 0 &&
    (provider === "outlook" || attachments.some((attachment) => !attachment.cached));
  const readOnly = status !== "pending" || notTracked || busy === "sending" || attachmentsLocked;
  const shown = edits ?? fields;
  const showsCc = opened.cc || shown.cc.length > 0;
  const showsBcc = opened.bcc || shown.bcc.length > 0;
  const edit = (patch: Partial<Fields>) => setEdits({ ...shown, ...patch });

  const save = (): Promise<boolean> => {
    if (edits === null) return Promise.resolve(true);
    if (saving.current) return saving.current;
    const pending = edits;
    setBusy("saving");
    setError(null);
    saving.current = call({ action: "update", fields: pending }).then((result) => {
      saving.current = null;
      setBusy(null);
      if (!result.ok) {
        setError(result.error);
        return false;
      }
      follow(result.draft);
      // The same draft may show in the thread and the main chat; both read this lookup.
      if (!lookup.live) lookup.refresh();
      // Typing that went on while it saved stays as an edit.
      setEdits((now) => (now === pending ? null : now));
      return true;
    });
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

  // The cursor leaving the draft altogether saves it, as the app does.
  const saveOnLeave = (event: FocusEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (edits !== null && !readOnly) void save();
  };

  // Send works as on iOS: pressing it starts a countdown with Undo and Send now, and the draft
  // goes when the countdown ends. The hold lives in this card, so closing the app during it
  // leaves the draft unsent.
  const [hold, setHold] = useState<{ readonly startedAt: number; readonly sendAt: number } | null>(
    null,
  );
  const [now, setNow] = useState(() => Date.now());
  const holdSent = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks the send countdown, and sends once the hold runs out
  useEffect(() => {
    if (hold === null) return;
    const tick = setInterval(() => setNow(Date.now()), HOLD_TICK_MS);
    return () => clearInterval(tick);
  }, [hold]);
  const holdLeftMs = hold === null ? 0 : Math.max(0, hold.sendAt - now);
  // Send now ignores a click for a moment after the bar appears, so a double click on Send
  // can never send at once.
  const sendNowArmed = hold !== null && now - hold.startedAt >= SEND_NOW_ARM_MS;
  const startHold = () => {
    const at = Date.now();
    holdSent.current = false;
    setNow(at);
    setHold({ startedAt: at, sendAt: at + SEND_HOLD_MS });
  };

  // Delete asks first in the top bar, then removes the draft from the mailbox.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const removeDraft = async () => {
    setConfirmingDelete(false);
    setBusy("deleting");
    setError(null);
    const result = await call({ action: "delete" });
    setBusy(null);
    if (result.ok) {
      follow(result.draft);
      if (!lookup.live) lookup.refresh();
    } else setError(result.error);
  };

  const send = async () => {
    holdSent.current = true;
    setHold(null);
    if (!(await save())) return;
    setBusy("sending");
    setError(null);
    const result = await call({ action: "send" });
    setBusy(null);
    if (result.ok) {
      follow(result.draft);
      if (!lookup.live) lookup.refresh();
    } else setError(result.error);
  };

  useRefreshOnFocus(
    lookup.live === true && hold === null && edits === null && busy === null,
    lookup.refresh,
  );
  const holdOver = hold !== null && holdLeftMs === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the countdown running out is what sends the draft, as on iOS
  useEffect(() => {
    if (holdOver && !holdSent.current) void send();
  });

  const canSend = status === "pending" && !notTracked && !loading;
  const first = shown.to[0];

  return (
    <section
      className={AGENT_CARD}
      aria-label={gt`Email`}
      aria-busy={loading || busy !== null}
      onBlur={saveOnLeave}
    >
      <header className="flex items-center gap-2 px-3.5 pt-2.5">
        {provider === "gmail" ? (
          <span className={LEAD_COLUMN}>
            <GmailIcon className="size-4" aria-hidden />
          </span>
        ) : null}
        <input
          aria-label={gt`Subject`}
          placeholder={gt`(No subject)`}
          className="field-sizing-content min-w-12 max-w-full shrink truncate bg-transparent py-0.5 text-sm font-medium text-foreground outline-none placeholder:text-muted-foreground/50 read-only:cursor-default"
          value={shown.subject}
          readOnly={readOnly}
          onChange={(event) => edit({ subject: event.target.value })}
        />
        {href ? (
          <SharedTooltipTrigger
            label={provider === "gmail" ? gt`Open in Gmail` : gt`Open in Outlook`}
            render={
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                aria-label={provider === "gmail" ? gt`Open in Gmail` : gt`Open in Outlook`}
                className="flex size-6 shrink-0 items-center justify-center rounded-full text-foreground/40 hover:bg-foreground/10 hover:text-foreground focus-visible:outline-ring"
              />
            }
          >
            <ExternalLinkIcon className="size-3.5" aria-hidden />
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
          {canSend && hold === null && busy === null ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Delete draft`}
              onClick={() => setConfirmingDelete(true)}
            >
              <Trash2Icon />
            </Button>
          ) : null}
          {canSend && hold !== null ? (
            // The bar is the Send button's height, so the top bar doesn't jump when it appears.
            <span
              className="flex h-6 items-center gap-0.5 rounded-full border border-border/60 bg-foreground/[0.06] ps-2 pe-px [--ring:var(--muted-foreground)]"
              role="group"
              aria-label={gt`Sending in ${Math.ceil(holdLeftMs / 1000)} seconds`}
            >
              <HoldRing progress={1 - holdLeftMs / SEND_HOLD_MS} />
              <span className="ps-1.5 pe-1 text-xs text-muted-foreground tabular-nums">
                {gt`Sending in ${Math.ceil(holdLeftMs / 1000)}s`}
              </span>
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
          ) : busy === "deleting" ? (
            <span className="flex h-6 items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground">
              <Spinner size="xs" tone="muted" aria-hidden />
              {gt`Deleting`}
            </span>
          ) : busy === "sending" || status === "sending" ? (
            // As on iOS: a quick spinner and the word, then a tick and Sent.
            <span className="flex h-6 items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground">
              <Spinner size="xs" tone="muted" aria-hidden />
              {gt`Sending`}
            </span>
          ) : canSend ? (
            <Button size="xs" variant="ghost-muted" disabled={busy !== null} onClick={startHold}>
              {gt`Send`}
            </Button>
          ) : status !== "pending" ? (
            <span className="flex h-6 items-center gap-1 px-2 text-xs font-medium text-muted-foreground">
              {status === "sent" ? (
                <>
                  <CheckIcon className="size-3.5" aria-hidden />
                  {gt`Sent`}
                </>
              ) : (
                gt`Deleted`
              )}
            </span>
          ) : null}
        </div>
      </header>

      {loading ? (
        <div className="flex flex-col gap-2 px-3.5 py-3" aria-label={gt`Loading`}>
          <div className="h-4 w-1/3 animate-pulse rounded bg-foreground/10" />
          <div className="min-h-20 animate-pulse rounded-lg bg-foreground/5" />
        </div>
      ) : (
        <>
          <div className={cn("relative px-3.5", status === "discarded" && "opacity-60")}>
            {recipientsOpen ? (
              <div className="flex flex-col pe-8">
                <RecipientsRow
                  label={gt`To`}
                  addresses={shown.to}
                  readOnly={readOnly}
                  autoFocus={opened.focus === "to"}
                  onChange={(to) => edit({ to })}
                />
                {showsCc ? (
                  <RecipientsRow
                    label={gt`Cc`}
                    addresses={shown.cc}
                    readOnly={readOnly}
                    autoFocus={opened.focus === "cc"}
                    onChange={(cc) => edit({ cc })}
                  />
                ) : null}
                {showsBcc ? (
                  <RecipientsRow
                    label={gt`Bcc`}
                    addresses={shown.bcc}
                    readOnly={readOnly}
                    autoFocus={opened.focus === "bcc"}
                    onChange={(bcc) => edit({ bcc })}
                  />
                ) : null}
                {!readOnly && (!showsCc || !showsBcc) ? (
                  <div className="flex gap-1.5 pb-1 ps-10">
                    {showsCc ? null : (
                      <RevealChip
                        label={gt`Cc`}
                        onClick={() => setOpened({ ...opened, cc: true, focus: "cc" })}
                      />
                    )}
                    {showsBcc ? null : (
                      <RevealChip
                        label={gt`Bcc`}
                        onClick={() => setOpened({ ...opened, bcc: true, focus: "bcc" })}
                      />
                    )}
                  </div>
                ) : null}
                <button
                  type="button"
                  aria-label={gt`Hide the recipients`}
                  className="absolute end-2 top-0 flex h-7 w-7 cursor-pointer items-center justify-center text-foreground/40 hover:text-foreground focus-visible:outline-ring"
                  onClick={() => setRecipientsOpen(false)}
                >
                  <ChevronUpIcon className="size-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                aria-expanded={false}
                className="flex w-full min-w-0 cursor-pointer items-center gap-2 py-1.5 text-start text-xs focus-visible:outline-ring"
                onClick={() => {
                  setRecipientsOpen(true);
                  if (shown.to.length === 0 && !readOnly) setOpened({ ...opened, focus: "to" });
                }}
              >
                {first === undefined ? (
                  <span className={LEAD_COLUMN}>
                    <UserPlusIcon className="size-4 text-foreground/40" aria-hidden />
                  </span>
                ) : (
                  // Side by side, not stacked: an overlap ring can't match the card's see-through fill.
                  <span className="flex shrink-0 gap-0.5">
                    {shown.to.slice(0, 3).map((address) => (
                      <DraftAvatar key={address} address={address} size="md" />
                    ))}
                  </span>
                )}
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="text-foreground/40">{gt`To`}</span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    {first === undefined ? (
                      <span className="text-foreground/50">{gt`Add recipients`}</span>
                    ) : (
                      <>
                        <span className="min-w-0 truncate text-foreground/88">
                          {displayName(first)}
                        </span>
                        {shown.to.length > 1 ? (
                          <span className="shrink-0 font-semibold text-foreground/50">
                            +{shown.to.length - 1}
                          </span>
                        ) : null}
                      </>
                    )}
                    {shown.cc.length > 0 ? <CountTag text={gt`Cc ${shown.cc.length}`} /> : null}
                    {shown.bcc.length > 0 ? <CountTag text={gt`Bcc ${shown.bcc.length}`} /> : null}
                  </span>
                </span>
                <ChevronDownIcon
                  className="ms-auto size-3.5 shrink-0 text-foreground/40"
                  aria-hidden
                />
              </button>
            )}
          </div>

          <MessageBodyEditor
            body={shown.body}
            signature={bodySignature}
            readOnly={readOnly}
            dimmed={status === "discarded"}
            onChange={(body) => edit({ body })}
          />
          {signature ? (
            <p className={cn(SIGNATURE_TEXT, "px-3.5 pb-2.5 whitespace-pre-wrap wrap-anywhere")}>
              {signature}
            </p>
          ) : null}
          <DraftAttachments
            files={attachments.map(({ id, filename, size }) => ({ id, name: filename, size }))}
            editing={
              lookup.files === undefined || !(status === "pending" && !notTracked) || hold !== null
                ? undefined
                : {
                    busy: busy !== null,
                    attaching: busy === "files",
                    confirmRemoval: gt`Remove from the draft and your mailbox?`,
                    onAttach: (picked) =>
                      void changeFiles(async () => (await lookup.files?.attach(picked)) ?? null),
                    onRemove: (id) =>
                      void changeFiles(async () => (await lookup.files?.remove(id)) ?? null),
                  }
            }
          />
        </>
      )}

      <footer className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 pb-2.5 text-2xs text-foreground/40 empty:hidden">
        {error !== null ? <span className="text-destructive-foreground">{error}</span> : null}
        {error === null && problem !== null ? (
          <span className="text-destructive-foreground">
            {gt`Couldn't send.`} {problem}
          </span>
        ) : null}
        {lookup.error !== null && draft === null ? (
          <>
            <span className="text-muted-foreground">{gt`Couldn't load this draft.`}</span>
            <Button size="xs" variant="ghost-muted" onClick={() => lookup.refresh()}>
              {gt`Retry`}
            </Button>
          </>
        ) : null}
        {attachmentsLocked && status === "pending" ? (
          <span className="text-muted-foreground">
            {gt`Context has no copy of these attachments, so edit this draft in your mailbox to keep them.`}
          </span>
        ) : null}
        {notTracked ? (
          <>
            <span className="text-muted-foreground">
              {gt`Context isn't tracking this draft, so it can't be sent from here.`}
            </span>
            <Button size="xs" variant="ghost-muted" onClick={() => lookup.refresh()}>
              {gt`Check again`}
            </Button>
          </>
        ) : null}
      </footer>
      <AlertConfirm
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title={gt`Delete this draft?`}
        description={
          provider === "gmail"
            ? gt`It's also removed from Gmail.`
            : provider === "outlook"
              ? gt`It's also removed from Outlook.`
              : gt`It's also removed from your mailbox.`
        }
        confirmLabel={gt`Delete`}
        destructive
        onConfirm={() => void removeDraft()}
      />
    </section>
  );
}

/**
 * The draft in the main chat, under a relayed reply's one-line summary: always the full card,
 * never folded away, so it can be reviewed and sent where it appears.
 */
export function EmailDraftChip(props: DraftTarget & { href?: string | undefined }) {
  return <EmailDraftCard {...props} initialFields={null} />;
}
