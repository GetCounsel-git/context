/**
 * The chat with the Context VM. The VM keeps the history; the newest part is also kept here, to
 * show at once and while the VM can't be reached.
 */
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { type ContextCloudApproval, ContextCloudMessage } from "@t3tools/contracts/contextCloud";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import type { ChatMessage } from "../../types";
import { clearCloudDrafts, splitCloudDraftLinks } from "./contextCloudDrafts";
import type { MessagesTimelineHistoryControls } from "./MessagesTimeline";

export const CLOUD_MESSAGES_KEY = "context:cloud-chat";
/** Newest ones kept on this Mac; the rest load again on scroll. */
const KEPT = 200;
/** Oldest first. */
const CloudMessages = Schema.Array(ContextCloudMessage);
type CloudMessages = typeof CloudMessages.Type;
/** Marks an attachment as one to fetch from Counsel, not from the server on this Mac. */
export const CLOUD_FILE_PREFIX = "cloud-";
const NONE: CloudMessages = [];
const ACCOUNT_KEY = "context:cloud-chat-account";

/** What was scrolled back to, older than the kept ones, for as long as the window is open. */
const useOlder = create<{
  readonly older: CloudMessages;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
}>(() => ({ older: NONE, hasMore: false, loading: false, failed: false }));

const readKept = () => getLocalStorageItem(CLOUD_MESSAGES_KEY, CloudMessages) ?? NONE;

/** Forgets the chat, here and on disk. */
export function clearCloudMessages() {
  removeLocalStorageItem(CLOUD_MESSAGES_KEY);
  useOlder.setState(useOlder.getInitialState(), true);
  clearCloudDrafts();
}

/** The kept messages are one account's. Any other that signs in starts empty. */
export function claimCloudMessages(email: string) {
  if (getLocalStorageItem(ACCOUNT_KEY, Schema.String) === email) return;
  clearCloudMessages();
  setLocalStorageItem(ACCOUNT_KEY, email, Schema.String);
}

/** An id is the time the message was given it, with `#2` and on within one millisecond. */
const byId = (a: ContextCloudMessage, b: ContextCloudMessage) => {
  const [aTime = "", aOrder = "1"] = a.id.split("#");
  const [bTime = "", bOrder = "1"] = b.id.split("#");
  return aTime.localeCompare(bTime) || Number(aOrder) - Number(bOrder);
};

/** The later list wins for a message in both: it is the VM's latest word on its reactions. */
const merge = (...lists: ReadonlyArray<CloudMessages>): CloudMessages =>
  [...new Map(lists.flat().map((message) => [message.id, message])).values()].toSorted(byId);

function keep(messages: CloudMessages) {
  const kept = messages.slice(-KEPT);
  if (messages.length > KEPT) {
    useOlder.setState(({ older, hasMore }) => ({
      older: merge(older, messages.slice(0, -KEPT)),
      hasMore: older.length === 0 || hasMore,
    }));
  }
  writeLocalStorageValue<CloudMessages, typeof CloudMessages.Encoded>(
    CLOUD_MESSAGES_KEY,
    kept,
    NONE,
    CloudMessages,
  );
}

/** Whether the VM knows this message, so that a reply can name it. */
export const isCloudMessage = (id: string) =>
  [...useOlder.getState().older, ...readKept()].some((message) => message.id === id);

/** Adds one just sent from here. */
export const addCloudMessage = (message: ContextCloudMessage) => keep(merge(readKept(), [message]));

/** Shows how an approval stands on the message that asked for it. */
export function setCloudApproval(messageId: string, approval: ContextCloudApproval) {
  const update = (messages: CloudMessages) =>
    messages.map((message) => (message.id === messageId ? { ...message, approval } : message));
  useOlder.setState(({ older }) => ({ older: update(older) }));
  keep(update(readKept()));
}

/** Takes the newest page. After a long time away it may not reach back to what is kept. */
function takeNewest(page: CloudMessages, hasMore: boolean) {
  const kept = readKept();
  const known = new Set(kept.map((message) => message.id));
  if (hasMore && !page.some((message) => known.has(message.id))) {
    // What is kept would leave a gap in the middle, so it loads again on scroll.
    useOlder.setState({ older: NONE, hasMore: true });
    keep(
      merge(
        page,
        kept.filter((message) => page[0] !== undefined && byId(message, page[0]) > 0),
      ),
    );
    return;
  }
  const oldest = page.at(-1);
  const reachesPast = oldest !== undefined && kept[0] !== undefined && byId(kept[0], oldest) < 0;
  useOlder.setState((now) => ({
    // Unknown until asked, when more is held than this page covers.
    hasMore: now.older.length > 0 ? now.hasMore : hasMore || reachesPast,
  }));
  keep(merge(kept, page));
}

async function loadOlder() {
  const cloud = window.desktopBridge?.contextCloud;
  const { older, loading } = useOlder.getState();
  const oldest = older[0] ?? readKept()[0];
  if (cloud === undefined || loading || oldest === undefined) return;
  useOlder.setState({ loading: true, failed: false });
  const result = await cloud({ type: "messages", startAfter: oldest.id }).catch(() => null);
  const now = useOlder.getState();
  // Signed out, or the chat started over, while this was on its way.
  if (!now.loading || (now.older[0] ?? readKept()[0])?.id !== oldest.id) {
    useOlder.setState({ loading: false });
    return;
  }
  if (result?.type !== "messages") {
    useOlder.setState({ loading: false, failed: true });
    return;
  }
  useOlder.setState({
    older: merge(now.older, result.messages),
    hasMore: result.hasMore,
    loading: false,
  });
}

export function useContextCloudMessages(shown: boolean) {
  const gt = useGT();
  const [kept] = useLocalStorage(CLOUD_MESSAGES_KEY, NONE, CloudMessages);
  const { older, hasMore, loading, failed } = useOlder();
  const all = shown ? merge(older, kept) : NONE;
  const ids = new Set(all.map((message) => message.id));
  const messages: ChatMessage[] = all.map(
    ({ id, role, text: sent, createdAt, replyToId, files, reactions, approval }) => {
      const { text, drafts } =
        role === "assistant" ? splitCloudDraftLinks(sent) : { text: sent, drafts: [] };
      return {
        id: MessageId.make(id),
        ...(files.length === 0
          ? {}
          : {
              attachments: files.map((file) => ({
                type: "file" as const,
                id: ChatAttachmentId.make(`${CLOUD_FILE_PREFIX}${file.fileId}`),
                name: file.name,
                mimeType: "application/octet-stream",
                sizeBytes: file.sizeBytes ?? 0,
              })),
            }),
        cloud: {
          approval,
          drafts,
          // An empty list would still cut out the place for a badge.
          reactions: reactions.length === 0 ? undefined : reactions.map(({ emoji }) => emoji),
          answers: replyToId !== null && ids.has(replyToId) ? MessageId.make(replyToId) : undefined,
        },
        role,
        text,
        // The chat shows only the last reply of a run, so each of these counts as its own.
        runId: role === "assistant" ? RunId.make(`cloud:${id}`) : null,
        createdAt,
        updatedAt: createdAt,
        streaming: false,
      };
    },
  );
  const history: MessagesTimelineHistoryControls | undefined =
    shown && all.length > 0 && (hasMore || failed)
      ? {
          hasMoreHistory: hasMore,
          loading,
          error: failed ? gt`Couldn't reach Context. Try again.` : null,
          onLoadEarlier: () => void loadOlder(),
        }
      : undefined;
  return { messages, history };
}

/** A send is finished on the VM a moment after the nudge, so it is asked for twice. */
const AFTER_NUDGE_MS = [1_500, 8_000];
/** A VM that is waking up may not answer the first time. */
const RETRY_MS = 10_000;

/** While `active`, listens for nudges and adds what the VM sent to the chat. */
export function useContextCloudInbox(active: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds a websocket to Counsel open while mounted
  useEffect(() => {
    const cloud = window.desktopBridge?.contextCloud;
    if (!active || cloud === undefined) return;
    let stopped = false;
    let socket: WebSocket | null = null;
    let pause = 1_000;
    const timers = new Set<number>();
    const later = (ms: number, run: () => void) => {
      const timer = window.setTimeout(() => {
        timers.delete(timer);
        run();
      }, ms);
      timers.add(timer);
    };
    const fetchNew = async (retries = 0) => {
      const result = await cloud({ type: "messages" }).catch(() => null);
      if (stopped) return;
      if (result?.type === "messages") takeNewest(result.messages, result.hasMore);
      else if (retries > 0) later(RETRY_MS, () => void fetchNew(retries - 1));
    };
    const connect = async () => {
      const result = await cloud({ type: "socket" }).catch(() => null);
      if (stopped) return;
      const retry = () => {
        later(pause, () => void connect());
        pause = Math.min(pause * 2, 30_000);
      };
      if (result?.type !== "socket") return retry();
      socket = new WebSocket(result.url);
      socket.addEventListener("open", () => {
        pause = 1_000;
        void fetchNew(6);
      });
      socket.addEventListener("message", (event) => {
        if (!String(event.data).includes('"context_message_sent"')) return;
        for (const ms of AFTER_NUDGE_MS) later(ms, () => void fetchNew());
      });
      socket.addEventListener("close", () => {
        if (!stopped) retry();
      });
    };
    void connect();
    return () => {
      stopped = true;
      socket?.close();
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [active]);
}
