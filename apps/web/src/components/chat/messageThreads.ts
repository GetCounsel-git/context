import { createContext } from "react";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AgentTrouble, MessageThread } from "@t3tools/client-runtime/side-thread";

/** Context's main chat: the one conversation the user has with the agent. */
export const CONTEXT_COORDINATOR_THREAD_ID = ThreadId.make("context-coordinator");

/** The main chat's threads. Null in every other timeline, including an open thread's own. */
export const MessageThreads = createContext<{
  parent: ScopedThreadRef;
  /** The main chat shows every message of a thread, so none opens in the side panel. */
  inline: boolean;
  roots: ReadonlyMap<string, MessageThread>;
  trouble: AgentTrouble | null;
  /** Something arrived in this thread that the user hasn't seen: a reply or a request. */
  hasUpdate: (rootId: string) => boolean;
  /** The user marked it unread to come back to. */
  isMarkedUnread: (rootId: string) => boolean;
  /** It has an update, or the user marked it unread. */
  isUnread: (rootId: string) => boolean;
  /** How many replies only the thread shows are unread. */
  unreadReplies: (rootId: string) => number;
  /** Its worker failed, and the user has opened it since. */
  failureSeen: (rootId: string) => boolean;
  /** Null when this client may not change it. */
  setUnread: ((rootId: string, unread: boolean) => void) | null;
  /** The thread the side panel shows. */
  openRootId: string | null;
  /** Opens a thread in the side panel; inline, goes to `messageId` or else its newest message. */
  open: (rootId: string, messageId?: string) => void;
  /** Its newest reply or request came on screen in the main chat. */
  markSeen: (rootId: string) => void;
  /** The message whose first reply this is, or null. */
  mainReplyRoot: (itemId: string) => string | null;
  /** The thread whose status this message carries: inline, only the thread's newest message does. */
  statusRoot: (itemId: string) => string | null;
  /** Messages and first replies that sit right next to each other. */
  joined: ReadonlySet<string>;
  /**
   * One plain line of the message this one answers, unless an arc joins it to the one right above.
   * Empty inline when that message has no text here.
   */
  origin: (
    itemId: string,
  ) => { readonly rootId: string; readonly messageId: string; readonly excerpt: string } | null;
  /** Drafts shown as their own items, so a reply that links one skips it. */
  shownDraftKeys: ReadonlySet<string>;
} | null>(null);

/** The agent's reactions by message, for the main chat and an open thread alike. */
export const MessageReactions = createContext<ReadonlyMap<string, ReadonlySet<string>> | null>(
  null,
);
