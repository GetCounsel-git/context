/**
 * Cloud mode: the main chat's input sends to the person's Context VM instead of running here.
 */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { useRef, type RefObject } from "react";

import {
  composerDraftHasUserContent,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { randomUUID } from "../../lib/utils";
import { toastManager } from "../ui/toast";
import { ContextSetupProgress, NEW_SETUP_PROGRESS } from "./ContextSetup";
import {
  addCloudMessage,
  isCloudMessage,
  setCloudApproval,
  useContextCloudInbox,
} from "./contextCloudMessages";

/** Whether the main chat is the one in the cloud. Nothing of the chat on this Mac shows then. */
export function useInCloud(mainChat: ScopedThreadRef | null) {
  const [{ where }] = useLocalStorage(
    `context:setup:${mainChat?.environmentId ?? ""}`,
    NEW_SETUP_PROGRESS,
    ContextSetupProgress,
  );
  return mainChat !== null && where === "cloud" && window.desktopBridge?.contextCloud !== undefined;
}

/** Sends what is in the input, or null when this chat runs on this computer. */
export function useContextCloudSend(
  mainChat: ScopedThreadRef | null,
  {
    promptRef,
    draftTarget,
    onDelivered,
    onSent,
  }: {
    promptRef: RefObject<string>;
    draftTarget: ComposerThreadTarget;
    /** The server took it, whatever the input holds by now. */
    onDelivered: () => void;
    onSent: () => void;
  },
) {
  const gt = useGT();
  const inCloud = useInCloud(mainChat);
  const setPrompt = useComposerDraftStore((store) => store.setPrompt);
  const setReplyTo = useComposerDraftStore((store) => store.setReplyTo);
  const sending = useRef(false);
  // The same id for a retry of the same words, so they are queued once.
  const attempt = useRef<{
    readonly id: string;
    readonly text: string;
    readonly replyToId?: string;
  } | null>(null);
  const cloud = window.desktopBridge?.contextCloud;
  useContextCloudInbox(inCloud);
  if (!inCloud || cloud === undefined) return null;

  return async (event?: { preventDefault: () => void }) => {
    event?.preventDefault();
    const text = promptRef.current;
    if (sending.current || text.trim() === "") return;
    const draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    // Anything but a reply attached can't go at all.
    if (draft && composerDraftHasUserContent({ ...draft, prompt: "", replyTo: null })) {
      toastManager.add({ type: "error", title: gt`Only text can be sent to your Computer.` });
      return;
    }
    const replyTo = draft?.replyTo ?? null;
    const cited = replyTo?.citation.messageId;
    const replyToId = cited && isCloudMessage(cited) ? cited : undefined;
    if (attempt.current?.text !== text || attempt.current.replyToId !== replyToId) {
      attempt.current = { id: randomUUID(), text, ...(replyToId ? { replyToId } : {}) };
    }
    sending.current = true;
    const result = await cloud({ type: "send", ...attempt.current }).catch(() => null);
    sending.current = false;
    if (result?.type !== "sent" && result?.type !== "approval") {
      toastManager.add({
        type: "error",
        title:
          (result?.type === "failed" ? result.message : null) ?? gt`Couldn't send that. Try again.`,
      });
      return;
    }
    if (result.type === "approval") setCloudApproval(result.messageId, result.approval);
    else {
      addCloudMessage(result.message);
      onDelivered();
    }
    if (replyTo) setReplyTo(draftTarget, null);
    attempt.current = null;
    // Something typed while it was on its way stays.
    if (promptRef.current === text) {
      setPrompt(draftTarget, "");
      promptRef.current = "";
      onSent();
    }
  };
}
