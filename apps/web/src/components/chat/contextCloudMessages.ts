/**
 * The chat with the Context VM: what was sent from this Mac, and what the VM sent back. The
 * server here never sees either, so the chat keeps them itself.
 */
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import type { ChatMessage } from "../../types";

export const CLOUD_MESSAGES_KEY = "context:cloud-messages";
/** Old ones drop off, so storage can't fill up. */
const KEPT = 500;
const CloudMessages = Schema.Array(
  Schema.Struct({
    id: MessageId,
    text: Schema.String,
    sentAt: Schema.String,
    fromVm: Schema.optionalKey(Schema.Boolean),
    /** What the VM calls it, and what it replies to. */
    ref: Schema.optionalKey(Schema.String),
    replyToRef: Schema.optionalKey(Schema.String),
    files: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({ fileId: Schema.String, name: Schema.String, sizeBytes: Schema.Number }),
      ),
    ),
    /** What the VM reacted with. */
    reactions: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
/** Marks an attachment as one to fetch from Counsel, not from the server on this Mac. */
export const CLOUD_FILE_PREFIX = "cloud-";
const NONE: typeof CloudMessages.Type = [];
const ACCOUNT_KEY = "context:cloud-messages-account";

/** The kept messages are one account's. Any other that signs in starts empty. */
export function claimCloudMessages(email: string) {
  if (getLocalStorageItem(ACCOUNT_KEY, Schema.String) === email) return;
  removeLocalStorageItem(CLOUD_MESSAGES_KEY);
  setLocalStorageItem(ACCOUNT_KEY, email, Schema.String);
}

export function useContextCloudMessages(shown: boolean) {
  const [stored, setStored] = useLocalStorage(CLOUD_MESSAGES_KEY, NONE, CloudMessages);
  const messages: ChatMessage[] = (shown ? stored : NONE).map(
    ({ id, text, sentAt, fromVm, replyToRef, files, reactions }) => ({
      id,
      ...(files === undefined
        ? {}
        : {
            attachments: files.map((file) => ({
              type: "file" as const,
              id: ChatAttachmentId.make(`${CLOUD_FILE_PREFIX}${file.fileId}`),
              name: file.name,
              mimeType: "application/octet-stream",
              sizeBytes: file.sizeBytes,
            })),
          }),
      cloud: {
        reactions,
        answers:
          replyToRef === undefined
            ? undefined
            : stored.find((other) => other.ref === replyToRef)?.id,
      },
      role: fromVm ? "assistant" : "user",
      text,
      // The chat shows only the last reply of a run, so each of these counts as its own.
      runId: fromVm ? RunId.make(`cloud:${id}`) : null,
      createdAt: sentAt,
      updatedAt: sentAt,
      streaming: false,
    }),
  );
  const add = (sent: { id: string; text: string; ref?: string; replyToRef?: string }) =>
    setStored((now) =>
      [...now, { ...sent, id: MessageId.make(sent.id), sentAt: new Date().toISOString() }].slice(
        -KEPT,
      ),
    );
  /** What the VM calls a message shown here, to reply to it. */
  const refOf = (id: string) => stored.find((message) => message.id === id)?.ref;
  return { messages, add, refOf };
}

/** A send is finished on the VM a moment after the nudge, so it is asked for twice. */
const AFTER_NUDGE_MS = [1_500, 8_000];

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
    const fetchNew = async () => {
      const result = await cloud({ type: "messages" }).catch(() => null);
      if (stopped || result?.type !== "messages") return;
      const now = getLocalStorageItem(CLOUD_MESSAGES_KEY, CloudMessages) ?? NONE;
      // Only what came after this chat began: older ones belong to their other chats.
      const since = now[0]?.sentAt;
      if (since === undefined) return;
      const known = new Set<string>(now.map((message) => message.id));
      const added = result.messages
        .filter((message) => !known.has(message.id) && message.sentAt > since)
        .map((message) => ({ ...message, id: MessageId.make(message.id), fromVm: true }));
      let reacted = false;
      const all: typeof CloudMessages.Type = [...now, ...added];
      const merged = all.map((message) => {
        const emoji = result.reactions.flatMap((reaction) =>
          reaction.targetRef === message.ref ? [reaction.emoji] : [],
        );
        const fresh = emoji.filter((one) => !message.reactions?.includes(one));
        if (fresh.length === 0) return message;
        reacted = true;
        return { ...message, reactions: [...new Set([...(message.reactions ?? []), ...fresh])] };
      });
      if (added.length === 0 && !reacted) return;
      const sorted = merged.toSorted((a, b) => a.sentAt.localeCompare(b.sentAt));
      writeLocalStorageValue<typeof CloudMessages.Type, typeof CloudMessages.Encoded>(
        CLOUD_MESSAGES_KEY,
        sorted.slice(-KEPT),
        NONE,
        CloudMessages,
      );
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
        void fetchNew();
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
