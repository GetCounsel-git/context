/**
 * Cloud mode: the main chat's input sends to the person's Context VM instead of running here. It
 * only sends; the answer comes back in the chat app they last used.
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
import { useContextCloudInbox } from "./contextCloudMessages";

/** Sends what is in the input, or null when this chat runs on this computer. */
export function useContextCloudSend(
  mainChat: ScopedThreadRef | null,
  {
    promptRef,
    draftTarget,
    refOf,
    onDelivered,
    onSent,
  }: {
    promptRef: RefObject<string>;
    draftTarget: ComposerThreadTarget;
    /** The server took it, whatever the input holds by now. */
    onDelivered: (sent: { id: string; text: string; ref?: string; replyToRef?: string }) => void;
    refOf: (messageId: string) => string | undefined;
    onSent: () => void;
  },
) {
  const gt = useGT();
  const [{ where }] = useLocalStorage(
    `context:setup:${mainChat?.environmentId ?? ""}`,
    NEW_SETUP_PROGRESS,
    ContextSetupProgress,
  );
  const setPrompt = useComposerDraftStore((store) => store.setPrompt);
  const setReplyTo = useComposerDraftStore((store) => store.setReplyTo);
  const sending = useRef(false);
  // The same id for a retry of the same words, so they are queued once.
  const attempt = useRef<{
    readonly id: string;
    readonly text: string;
    readonly replyToRef?: string;
  } | null>(null);
  const cloud = window.desktopBridge?.contextCloud;
  const inCloud = mainChat !== null && where === "cloud" && cloud !== undefined;
  useContextCloudInbox(inCloud);
  if (!inCloud) return null;

  return async (event?: { preventDefault: () => void }) => {
    event?.preventDefault();
    const text = promptRef.current;
    if (sending.current || text.trim() === "") return;
    const draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    // A reply goes as the ref of what it answers; anything else attached can't go at all.
    if (draft && composerDraftHasUserContent({ ...draft, prompt: "", replyTo: null })) {
      toastManager.add({ type: "error", title: gt`Only text can be sent to your Computer.` });
      return;
    }
    const replyTo = draft?.replyTo ?? null;
    const replyToRef = replyTo ? refOf(replyTo.citation.messageId) : undefined;
    if (attempt.current?.text !== text || attempt.current.replyToRef !== replyToRef) {
      attempt.current = { id: randomUUID(), text, ...(replyToRef ? { replyToRef } : {}) };
    }
    sending.current = true;
    const result = await cloud({ type: "send", ...attempt.current }).catch(() => null);
    sending.current = false;
    if (result?.type !== "sent") {
      toastManager.add({
        type: "error",
        title:
          (result?.type === "failed" ? result.message : null) ?? gt`Couldn't send that. Try again.`,
      });
      return;
    }
    onDelivered({ ...attempt.current, ...(result.ref ? { ref: result.ref } : {}) });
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
