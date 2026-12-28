import { part, plural, useGT } from "gt-react";
import { messageThreadChip, type MessageThreadChip } from "@t3tools/client-runtime/side-thread";
import { ChevronRightIcon } from "lucide-react";
import { use } from "react";
import { InlineButton } from "../ui/button";
import { LiquidMark } from "../LiquidMark";
import type { MessageMenuAction } from "./messageContextMenu.logic";
import { MessageThreads } from "./messageThreads";

/** The thread whose status the main-chat message `itemId` carries, or null outside the main chat. */
export function useMessageThreadStatus(itemId: string) {
  const threads = use(MessageThreads);
  const rootId = threads?.statusRoot(itemId) ?? null;
  const root = rootId === null ? undefined : threads?.roots.get(rootId);
  if (!root || !threads) return null;
  const chip = messageThreadChip(root);
  // The strip above the input already reports it, and the thread holds nothing to open yet.
  const reported = chip === "failed" && root.replies.size === 0 && threads.trouble !== null;
  const unread = threads.isUnread(root.rootId);
  return {
    inline: threads.inline,
    /** A reply carries the status, so the user's own message doesn't. */
    replied: !threads.inline && root.replies.size > 0,
    working: root.workers.size > 0 || (root.working && threads.trouble === null),
    chip: reported || (chip === "failed" && threads.failureSeen(root.rootId)) ? null : chip,
    unread,
    toggleUnread: threads.setUnread && (() => threads.setUnread?.(root.rootId, !unread)),
    markRead: threads.setUnread && (() => threads.setUnread?.(root.rootId, false)),
    unreadReplies: threads.inline ? 0 : threads.unreadReplies(root.rootId),
    /** The user marked it unread to come back to. In the side panel mode, a count of what's new
        takes over once something is. */
    markedUnread:
      threads.isMarkedUnread(root.rootId) && (threads.inline || !threads.hasUpdate(root.rootId)),
    /** Messages only the thread holds: the main chat already shows the first reply. */
    more: threads.inline ? 0 : Math.max(0, root.replies.size - 1) + root.followUps.size,
    open: () => threads.open(root.rootId),
  };
}

/**
 * Under the agent's reply: what else the thread holds, what it waits on, or that it's unread. Opens
 * the thread; inline there is none to open, so it only clears what the user can clear.
 */
export function MessageThreadLink({ itemId }: { itemId: string }) {
  const gt = useGT();
  const thread = useMessageThreadStatus(itemId);
  if (!thread) return null;
  const { inline, more, unreadReplies, markedUnread, chip, working } = thread;
  if (!more && !chip && !working && !markedUnread) return null;
  const count = gt`${plural({ count: more }, { one: part`${{ count: more }} more message`, other: part`${{ count: more }} more messages` })}`;
  const unreadLabel = unreadReplies
    ? gt`${{ count: unreadReplies }} unread`
    : markedUnread
      ? gt({ context: "status of a conversation thread the user marked as unread" })`Unread`
      : null;
  const unreadOnly = markedUnread && !more && !chip && !working;
  const status = (
    <>
      {chip ? (
        <ThreadStatusChip chip={chip} />
      ) : working ? (
        <LiquidMark className="-my-0.5 -ms-1 size-5 text-foreground" />
      ) : null}
      {unreadOnly
        ? null
        : working && !chip
          ? more
            ? gt`Working · ${{ count }}`
            : gt`Working`
          : more
            ? count
            : inline
              ? null
              : gt`Open thread`}
      {unreadLabel ? (
        <>
          {unreadOnly ? null : (
            <span aria-hidden className="mx-0.5">
              ·
            </span>
          )}
          <span className="text-info-foreground">{unreadLabel}</span>
        </>
      ) : null}
    </>
  );
  const clear = inline && (markedUnread || chip === "failed") ? thread.markRead : null;
  return (
    <div className="ms-3.5 text-xs">
      {!inline ? (
        <InlineButton tone="ghost" onClick={thread.open}>
          {status}
          <ChevronRightIcon aria-hidden className="size-3 rtl:rotate-180" />
        </InlineButton>
      ) : clear ? (
        <InlineButton tone="ghost" title={gt`Mark as read`} onClick={clear}>
          {status}
        </InlineButton>
      ) : (
        <span className="flex w-fit items-center gap-0.5 font-medium text-muted-foreground">
          {status}
        </span>
      )}
    </div>
  );
}

/** Marks a thread unread, or read again, from a message's right-click menu. */
export const unreadMenuAction = (
  gt: Gt,
  unread: boolean,
  toggleUnread: () => void,
): MessageMenuAction => ({
  id: "unread",
  label: unread ? gt`Mark as read` : gt`Mark as unread`,
  icon: unread ? "check" : "mail-open",
  separatorBefore: true,
  run: toggleUnread,
});

type Gt = ReturnType<typeof useGT>;

/** A thread's status chip on its own; the new reply label beside the marks shows it too. */
export function ThreadStatusChip({ chip }: { chip: MessageThreadChip }) {
  const gt = useGT();
  return (
    <span
      data-message-thread-chip={chip}
      className={`flex w-fit items-center gap-1 rounded-full px-1.5 font-medium ${CHIP[chip].className}`}
    >
      <span aria-hidden className={`size-1.5 rounded-full ${CHIP[chip].dot}`} />
      {CHIP[chip].label(gt)}
    </span>
  );
}

const CHIP: Record<
  MessageThreadChip,
  { label: (gt: Gt) => string; className: string; dot: string }
> = {
  approval: {
    label: (gt) => gt({ context: "message thread status: needs approval" })`Approve`,
    className: "bg-warning/15 text-warning-foreground",
    dot: "bg-warning",
  },
  input: {
    label: (gt) => gt({ context: "message thread status: the agent asked a question" })`Answer`,
    className: "bg-indigo-500/15 text-indigo-600 dark:text-indigo-300",
    dot: "bg-indigo-500 dark:bg-indigo-300",
  },
  failed: {
    label: (gt) => gt({ context: "message thread status: the run failed" })`Failed`,
    className: "bg-error/10 text-error-foreground",
    dot: "bg-error",
  },
};
