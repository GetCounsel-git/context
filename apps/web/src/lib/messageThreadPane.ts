import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { getMessages, msg } from "gt-react";

import { CONTEXT_COORDINATOR_THREAD_ID } from "../components/chat/messageThreads";
import { openTimelineAtEnd } from "../components/chat/timelineScrollAnchoring";
import { toastManager } from "../components/ui/toast";
import { useMainInputClaimStore } from "../composerFocusStore";
import { isElectron } from "../env";
import { getClientSettings } from "../hooks/useSettings";
import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readIsContextMode, useIsContextMode } from "../state/contextMode";
import {
  readThreadShell,
  useQuietThreadShellSelector,
  waitForThreadShell,
} from "../state/entities";
import { serverEnvironment } from "../state/server";

const inlineOpeners = new Map<string, (rootId: string) => void>();
const pendingInlineOpens = new Map<string, string>();

/** Registers the main chat's inline reveal handler so worker clicks jump there instead of opening a side panel. */
export function setInlineMessageThreadOpener(
  mainChatKey: string,
  opener: ((rootId: string) => void) | null,
) {
  if (!opener) {
    inlineOpeners.delete(mainChatKey);
    return;
  }
  inlineOpeners.set(mainChatKey, opener);
  const pendingRootId = pendingInlineOpens.get(mainChatKey);
  if (pendingRootId !== undefined) {
    pendingInlineOpens.delete(mainChatKey);
    opener(pendingRootId);
  }
}

/** Opens one message's thread beside the main chat, or jumps to it when replies show inline. */
export function openMessageThread(mainChat: ScopedThreadRef, rootId: string) {
  const mainChatKey = scopedThreadKey(mainChat);
  if (getClientSettings().threadRepliesInMainChat) {
    const opener = inlineOpeners.get(mainChatKey);
    if (opener) opener(rootId);
    else pendingInlineOpens.set(mainChatKey, rootId);
    return;
  }
  pendingInlineOpens.delete(mainChatKey);
  openTimelineAtEnd(`${mainChatKey}#${rootId}`);
  useRightPanelStore.getState().openReplies(mainChat, rootId);
  useMainInputClaimStore.getState().claim(null);
}

const isSideChat = (shell: EnvironmentThreadShell | null) => shell?.lineage.sideChat === true;

const isWorker = (ref: ScopedThreadRef, contextMode: boolean, sideChat: boolean) =>
  isElectron && contextMode && !sideChat && ref.threadId !== CONTEXT_COORDINATOR_THREAD_ID;

/** Context's app shows this thread's work in a message thread, never as a conversation of its own. */
export function isMessageThreadWorker(ref: ScopedThreadRef): boolean {
  return isWorker(ref, readIsContextMode(ref.environmentId), isSideChat(readThreadShell(ref)));
}

export function useIsMessageThreadWorker(ref: ScopedThreadRef | null): boolean {
  const contextMode = useIsContextMode(ref?.environmentId);
  const sideChat = useQuietThreadShellSelector(ref, isSideChat);
  return ref !== null && isWorker(ref, contextMode, sideChat);
}

let latestOpen = 0;

/** Opens the thread of the message a worker works for. Resolves to false when none is found. */
export async function openWorkerMessageThread(worker: ScopedThreadRef): Promise<boolean> {
  const mainChat = scopeThreadRef(worker.environmentId, CONTEXT_COORDINATOR_THREAD_ID);
  const key = `worker:${worker.threadId}`;
  const open = ++latestOpen;
  // The server knows the message even once it has left the loaded history.
  const result = await executeAtomQuery(
    appAtomRegistry,
    serverEnvironment.contextMessageThreadRootsResolve({
      environmentId: worker.environmentId,
      input: { threadId: mainChat.threadId, lookupIds: [key] },
    }),
    // A worker started a moment ago may be missing from an earlier answer.
    { refresh: true },
  );
  const rootId = result._tag === "Failure" ? undefined : result.value.memberRoots[key];
  if (rootId === undefined) return false;
  // Of two quick clicks, the later one stays open.
  if (open === latestOpen) openMessageThread(mainChat, rootId);
  return true;
}

/** The same for a click, which says so when nothing opens. */
export async function openClickedWorker(worker: ScopedThreadRef) {
  if (await openWorkerMessageThread(worker)) return;
  const messages = await getMessages();
  toastManager.add({ type: "info", title: messages(msg("Couldn't find this job's thread")) });
}

/** Swaps a tab that shows a worker itself for the thread of the message it works for. */
export async function replaceWorkerTab(worker: ScopedThreadRef) {
  // At startup the tab can show before it is known to be an old side chat, which keeps its tab.
  await waitForThreadShell(worker);
  if (!isMessageThreadWorker(worker)) return;
  await openWorkerMessageThread(worker);
  useRightPanelStore
    .getState()
    .dropSurface(
      scopeThreadRef(worker.environmentId, CONTEXT_COORDINATOR_THREAD_ID),
      `thread:${worker.threadId}`,
    );
}
