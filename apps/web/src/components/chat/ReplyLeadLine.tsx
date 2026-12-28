import { useGT } from "gt-react";
import { use } from "react";
import { cn } from "~/lib/utils";
import { MessageThreads } from "./messageThreads";
import { TimelineRowCtx } from "./timelineRowContext";

/** The short arc from a reply's top left corner towards the message it answers. */
export function ReplyArc({ className }: { className: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 26 14"
      preserveAspectRatio="none"
      className={cn("shrink-0 text-foreground/20 rtl:-scale-x-100", className)}
    >
      <path
        d="M1.5 12.5V8.5C1.5 4.5 5 1.5 10 1.5H24.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/**
 * Above a main-chat reply with other messages between it and the one it answers: quotes that
 * message in one line, which jumps to it. A message right above draws the arc in its own row.
 * `own`: above the user's own message, on its side, quoting the agent.
 */
export function ReplyLeadLine({ itemId, own = false }: { itemId: string; own?: boolean }) {
  const ctx = use(TimelineRowCtx);
  const threads = use(MessageThreads);
  const gt = useGT();
  const origin = threads?.origin(itemId);
  if (!threads || !origin) return null;
  const quote =
    origin.excerpt ||
    gt({ context: "stands in for the text of the message being replied to" })`An earlier message`;
  return (
    <button
      type="button"
      data-reply-origin={origin.messageId}
      onClick={() => {
        // A message paged out of the chat is still one click away in its thread.
        if (!ctx.onRevealMessage?.(origin.messageId)) threads.open(origin.rootId, origin.messageId);
      }}
      aria-label={
        own
          ? gt`Show the message you replied to: ${quote}`
          : gt`Reply to your message: ${quote}. Show that message`
      }
      className={cn(
        "flex max-w-[74%] min-w-0 cursor-pointer items-start gap-1.5 text-start text-2xs text-muted-foreground hover:text-foreground focus-visible:outline-ring",
        own ? "me-3 flex-row-reverse" : "ms-3",
      )}
    >
      <ReplyArc className={cn("mt-1.5 h-2.5 w-4.5", own && "-scale-x-100 rtl:scale-x-100")} />
      <span className="min-w-0 truncate">{quote}</span>
    </button>
  );
}
