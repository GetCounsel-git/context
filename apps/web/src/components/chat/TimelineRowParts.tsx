import { useMessages } from "gt-react";
import { createContext, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Fills its row up to a readable line, leaving room beside it for the hover actions. */
const BUBBLE_MAX_WIDTH = "max-w-[min(100%-4.5rem,42rem)]";
/** The agent bubble's fill. */
export const AGENT_FILL = "bg-foreground/[0.055] dark:bg-foreground/10";
export const CHAT_BUBBLE = cn(
  "w-fit min-w-0 rounded-3xl px-3.5 py-1.5 [&_.chat-markdown]:text-sm [&_.chat-markdown]:leading-5.5",
  BUBBLE_MAX_WIDTH,
);
export const AGENT_BUBBLE = cn(CHAT_BUBBLE, AGENT_FILL, "[&_.chat-markdown]:text-foreground");
/** A card the agent puts in the chat (a draft, an invite, a message): its bubble's fill, corners and width. */
export const AGENT_CARD = cn(
  "flex w-full min-w-0 flex-col overflow-hidden rounded-3xl",
  BUBBLE_MAX_WIDTH,
  AGENT_FILL,
);

/**
 * A desktop message's hover actions, in the room beside its bubble. They take no height of their
 * own, so actions that wrap in a narrow chat never push the messages apart.
 */
export function BubbleSideActions({ children }: { children: ReactNode }) {
  return (
    <div className="relative min-h-6 min-w-0 flex-1 self-stretch">
      <div className="absolute inset-x-0 top-1/2 -translate-y-1/2">{children}</div>
    </div>
  );
}

export const MESSAGE_HEADING_LEVEL = 3;

/** How headings name the thread owner's messages. Unset, the reader is the owner: "You". */
export const OwnerMessageAuthorContext = createContext<string | undefined>(undefined);

/** True where the timeline shows a captain, whose sent messages are its replies and act like them. */
export const CaptainTimelineContext = createContext(false);

export function MessageAuthorHeading({ children }: { children: string }) {
  return <h3 className="sr-only select-none">{children}</h3>;
}

export function TimelineRowTimestamp({
  createdAt,
  timestampFormat,
  className,
  alwaysVisible = false,
}: {
  createdAt: string;
  timestampFormat: TimestampFormat;
  className?: string;
  alwaysVisible?: boolean;
}) {
  const m = useMessages();
  return (
    <SharedTooltipTrigger
      holdPositionOnExit={!alwaysVisible}
      render={
        <span
          className={cn(
            "pointer-events-none absolute me-1 shrink-0 whitespace-nowrap rounded-md text-muted-foreground text-xs tabular-nums opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100",
            alwaysVisible && "pointer-events-auto static opacity-100",
            className,
          )}
        />
      }
      label={formatChatTimestampTooltip(createdAt, timestampFormat, m)}
    >
      {formatDayAwareTimestamp(createdAt, timestampFormat, undefined, undefined, m)}
    </SharedTooltipTrigger>
  );
}

export function ActivityShimmerOverlay({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className={cn("live-activity-focus-aligned block text-foreground", className)}>
          {children}
        </span>
      </span>
    </span>
  );
}
