import { shellRuntime, threadRunStatusIsActive, threadRuntimeIsActive } from "./state/models.ts";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedMessageThreadRoot } from "@t3tools/contracts/contextMessageThreads";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { SideThreadOpenTarget } from "@t3tools/contracts/settings";
import {
  desktopMessageFromToolItem,
  desktopReaction,
  forwardedUserMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { formatSubagentDisplayTitle } from "./state/subagentDisplay.ts";
import { isLiveSubagentTurnItem, promptTitle } from "./state/subagentRuntime.ts";

/**
 * A thread that opens beside the one you are in. `linked` lives on a linked environment this client
 * has no connection to; the others are threads of a connected environment.
 */
export type SideThreadKind = "side-chat" | "subagent" | "provider-subagent" | "linked";

/**
 * Which side thread `thread` is, or null for a thread that opens like any other. A row that does
 * not carry how the thread was created cannot tell a provider's own subagent from the app's.
 */
export function sideThreadKindOf(
  thread:
    | (Pick<OrchestrationV2AppThread, "lineage"> &
        Partial<Pick<OrchestrationV2AppThread, "creationSource">>)
    | null
    | undefined,
): Exclude<SideThreadKind, "linked"> | null {
  if (!thread) return null;
  if (thread.lineage.sideChat === true && thread.lineage.parentThreadId !== null) {
    return "side-chat";
  }
  if (thread.lineage.relationshipToParent !== "subagent") return null;
  return thread.creationSource === "provider" ? "provider-subagent" : "subagent";
}

export type SideThreadComposer =
  /** The normal composer. */
  | "composer"
  /** A bar that says the thread takes no messages. */
  | "read-only"
  /** The same bar, offering to connect to the environment the thread is on. */
  | "read-only-connect";

/** What stands at the bottom of a side thread, in the panel and on the main screen alike. */
export function sideThreadComposer(kind: SideThreadKind): SideThreadComposer {
  switch (kind) {
    case "linked":
      return "read-only-connect";
    case "provider-subagent":
      return "read-only";
    case "side-chat":
    case "subagent":
      return "composer";
  }
}

/**
 * How the user asked to open a side thread: a plain click or Enter, the same with the modifier
 * (or a middle click), or one of the two places named outright, as a context menu does.
 */
export type SideThreadOpenIntent = "primary" | "alternate" | SideThreadOpenTarget;

/**
 * Where a side thread opens. The preference names the plain click's place and the modifier takes
 * the other; without a panel to open in, everything goes to the main view.
 */
export function resolveSideThreadOpenTarget(input: {
  readonly preference: SideThreadOpenTarget;
  readonly intent: SideThreadOpenIntent;
  readonly panelAvailable: boolean;
}): SideThreadOpenTarget {
  if (!input.panelAvailable) return "main";
  switch (input.intent) {
    case "primary":
      return input.preference;
    case "alternate":
      return input.preference === "panel" ? "main" : "panel";
    default:
      return input.intent;
  }
}

/** The intent of a click, an auxiliary click or a key press on a side thread's row. */
export function sideThreadOpenIntentOf(
  event: {
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    /** Absent on key events. */
    readonly button?: number;
  },
  mac: boolean,
): Extract<SideThreadOpenIntent, "primary" | "alternate"> {
  if (event.button === 1) return "alternate";
  return (mac ? event.metaKey : event.ctrlKey) ? "alternate" : "primary";
}

/** Where a side thread opens on mobile: the inspector pane where the layout has one. */
export function resolveMobileSideThreadPresentation(input: {
  readonly inspectorAvailable: boolean;
}): "inspector" | "full-screen" {
  return input.inspectorAvailable ? "inspector" : "full-screen";
}

/** One conversation in the main chat: a message, the agent's replies, and what the user said back. */
export interface MessageThread {
  readonly rootId: string;
  /** The newest message or request in this thread. */
  latestId: string;
  readonly replies: Set<string>;
  /** When each reply only the thread shows arrived; the main chat shows the first one. */
  readonly laterReplyTimes: number[];
  /** The user's later messages in this thread. */
  readonly followUps: Set<string>;
  readonly workers: Set<string>;
  /** `readInMain`: the main chat shows this reply, so it is never unread news. */
  latestReply?: { id: string; text: string; at: number; readInMain?: boolean };
  requestAt?: number;
  /** What a run of this thread waits on: an approval, or an answer to a question. */
  waitingKind?: "approval" | "input";
  /** The user's last word here has no answer yet. */
  awaitingReply: boolean;
  /** The agent is on that answer now; workers count apart, in `workers`. */
  working: boolean;
  /** Trouble on a worker belonging to this thread (live retry, usage limit, or unrecovered failure). */
  workerTrouble?: AgentTrouble;
  workerFailedAt?: number;
  latestRun?: Pick<OrchestrationV2Run, "ordinal" | "status" | "completedAt">;
  /** True when the message that started this thread is paged out of the loaded history window. */
  readonly unloadedRoot?: boolean;
  readonly unloadedOrdinal?: number;
  readonly unloadedExcerpt?: string;
  /** Server-known first reply id for an unloaded root, so later replies never claim main chat. */
  readonly firstReplyId?: string | null;
}

export interface ResolvedMessageThreadRoots {
  readonly memberRoots: Readonly<Record<string, string>>;
  readonly roots: Readonly<Record<string, ResolvedMessageThreadRoot>>;
}

const newThread = (rootId: string): MessageThread => ({
  rootId,
  latestId: rootId,
  replies: new Set(),
  laterReplyTimes: [],
  followUps: new Set(),
  workers: new Set(),
  awaitingReply: false,
  working: false,
});

const DESKTOP_REF_PREFIX = "desktop:";
/** The ref the agent sees on a message typed in the app, and names to reply to it. */
const desktopMessageRef = (messageId: string) => `${DESKTOP_REF_PREFIX}${messageId}`;

type MessageContext =
  | { readonly records: ReadonlyArray<{ readonly kind: string }> }
  | null
  | undefined;

const replyCitation = (context: MessageContext) => {
  const reply = context?.records.find((record) => record.kind === "response");
  return reply && "citation" in reply
    ? (reply.citation as { readonly messageId: string; readonly text: string })
    : undefined;
};

/** The earlier message a user message replies to, from its attached reply. */
export const repliedMessageId = (context: MessageContext) => replyCitation(context)?.messageId;

/** The opening of that message, which the reply keeps even when the message itself isn't loaded. */
export const repliedMessageText = (context: MessageContext) => replyCitation(context)?.text ?? "";

/**
 * Referenced message ids and refs in the loaded window whose target isn't in `rows`, so the server
 * can resolve them to their original thread root even when that root is paged out. Threads marked
 * unread go first: the server resolves only so many keys, and the mark must stay findable.
 */
export function unresolvedMessageThreadKeys(
  rows: readonly OrchestrationV2ProjectedTurnItem[],
  inboundRefs: ReadonlyMap<string, { readonly ref?: string; readonly replyTo?: string }>,
  workerShells: readonly OrchestrationV2ThreadShell[] = [],
  markedUnread: readonly string[] = [],
): string[] {
  const known = new Set<string>();
  for (const { item } of rows) {
    if (item.type === "user_message" && item.createdBy === "user") {
      known.add(item.messageId);
      known.add(desktopMessageRef(item.messageId));
      const ref = inboundRefs.get(item.messageId)?.ref;
      if (ref) known.add(ref);
      continue;
    }
    if (item.type === "dynamic_tool" && item.status === "completed") {
      const sent = desktopMessageFromToolItem(item);
      if (!sent) continue;
      known.add(item.id);
      if (sent.ref) known.add(sent.ref);
    }
  }
  const missing = new Set<string>();
  const check = (key: string | undefined) => {
    if (key && !known.has(key)) missing.add(key);
  };
  for (const { item } of rows) {
    if (item.type === "user_message" && item.createdBy === "user") {
      check(repliedMessageId(item.context));
      check(inboundRefs.get(item.messageId)?.replyTo);
      continue;
    }
    if (item.type === "subagent") {
      check(item.sourceMessageRef);
      continue;
    }
    if (item.type === "dynamic_tool") {
      if (item.status !== "failed") {
        const forwarded = forwardedUserMessageFromToolItem(item);
        if (forwarded) check(forwarded.messageRefs[0]);
      }
      if (item.status === "completed") {
        check(desktopMessageFromToolItem(item)?.replyToRef);
      }
    }
  }
  for (const shell of workerShells) check(shell.sourceMessageRef);
  return [
    ...new Set([...markedUnread.filter((rootId) => !known.has(rootId)), ...[...missing].sort()]),
  ];
}

/**
 * Groups the main chat into threads, as a messaging app does: a reply joins the thread of the
 * message it names, and otherwise that of the message whose run sent it.
 */
export function indexMessageThreads(
  rows: readonly OrchestrationV2ProjectedTurnItem[],
  inboundRefs: ReadonlyMap<string, { readonly ref?: string; readonly replyTo?: string }>,
  runs: readonly OrchestrationV2Run[],
  workerShells: readonly OrchestrationV2ThreadShell[] = [],
  resolvedRoots?: ResolvedMessageThreadRoots,
) {
  const roots = new Map<string, MessageThread>();
  const getOrCreateUnloadedRoot = (
    key: string,
    fallback?: { readonly rootId: string; readonly firstReplyId: string | null },
  ): MessageThread | undefined => {
    const resolvedId = resolvedRoots?.memberRoots[key];
    const info = resolvedId ? resolvedRoots?.roots[resolvedId] : undefined;
    const rootId = resolvedId ?? fallback?.rootId;
    if (rootId === undefined) return undefined;
    const existing = roots.get(rootId);
    if (existing) return existing;
    const created: MessageThread = {
      ...newThread(rootId),
      unloadedRoot: true,
      ...(info
        ? {
            unloadedOrdinal: info.rootOrdinal,
            unloadedExcerpt: info.excerpt,
            firstReplyId: info.firstReplyId,
          }
        : fallback
          ? { firstReplyId: fallback.firstReplyId }
          : {}),
    };
    roots.set(rootId, created);
    return created;
  };
  const byRun = new Map<RunId, MessageThread>();
  /** Every thread a run is answering: messages sent mid-turn share the turn. */
  const threadsOfRun = new Map<RunId, Set<MessageThread>>();
  const joinRun = (runId: RunId, root: MessageThread) => {
    byRun.set(runId, root);
    threadsOfRun.set(runId, (threadsOfRun.get(runId) ?? new Set()).add(root));
  };
  const runById = new Map(runs.map((run) => [run.id, run]));
  const shellById = new Map(workerShells.map((shell) => [shell.id, shell]));
  const forwardedRefByWorker = new Map<string, string>();
  const followUpForwards: Array<{
    readonly threadId?: string;
    readonly taskId?: string;
    readonly messageRef: string;
  }> = [];
  for (const { item } of rows) {
    if (item.type !== "dynamic_tool" || item.status === "failed") continue;
    const forwarded = forwardedUserMessageFromToolItem(item);
    if (!forwarded) continue;
    const firstRef = forwarded.messageRefs[0]!;
    if (forwarded.isFollowUp) {
      followUpForwards.push({
        ...(forwarded.threadId === undefined ? {} : { threadId: forwarded.threadId }),
        ...(forwarded.taskId === undefined ? {} : { taskId: forwarded.taskId }),
        messageRef: firstRef,
      });
    } else {
      if (forwarded.threadId && !forwardedRefByWorker.has(forwarded.threadId)) {
        forwardedRefByWorker.set(forwarded.threadId, firstRef);
      }
      if (forwarded.taskId && !forwardedRefByWorker.has(forwarded.taskId)) {
        forwardedRefByWorker.set(forwarded.taskId, firstRef);
      }
    }
  }
  /** Runs initiated by a user message or a known worker wake, eligible for legacy run fallback. */
  const userInitiatedRuns = new Set<RunId>();
  const byRef = new Map<string, MessageThread>();
  const messageIdByRef = new Map<string, string>();
  /** The message a ref names. A ref to one typed in the app holds its id, so it needn't be loaded. */
  const messageIdOf = (ref: string | undefined) =>
    ref === undefined
      ? undefined
      : (messageIdByRef.get(ref) ??
        (ref.startsWith(DESKTOP_REF_PREFIX) ? ref.slice(DESKTOP_REF_PREFIX.length) : undefined));
  /** The agent's reactions, by the user message each one names. */
  const reactions = new Map<string, Set<string>>();
  const byWorker = new Map<string, MessageThread>();
  const workerOwners = new Map<string, MessageThread>();
  const taskToChildThread = new Map<string, ThreadId>();
  const liveWorkerIds = new Set<string>();
  /** Every reply and follow-up, by the message that started its thread. */
  const threadOf = new Map<string, string>();
  /** The message each reply and follow-up answers: the one it names, or else the one its run began with. */
  const answers = new Map<string, string>();
  const messageOfRun = new Map<RunId, string>();
  /** The first reply to each message: the main chat shows it, and later ones only its thread. */
  const mainReplies = new Set<string>();
  for (const { item } of rows) {
    if (item.type === "user_message" && item.createdBy === "user") {
      const inbound = inboundRefs.get(item.messageId);
      const answered = repliedMessageId(item.context);
      const existing =
        (answered
          ? (roots.get(threadOf.get(answered) ?? answered) ??
            getOrCreateUnloadedRoot(answered, { rootId: answered, firstReplyId: answered }))
          : undefined) ??
        (inbound?.replyTo
          ? (byRef.get(inbound.replyTo) ??
            getOrCreateUnloadedRoot(inbound.replyTo, {
              rootId: inbound.replyTo,
              firstReplyId: inbound.replyTo,
            }))
          : undefined);
      const root = existing ?? newThread(item.messageId);
      if (existing) {
        existing.followUps.add(item.messageId);
        threadOf.set(item.messageId, existing.rootId);
        answers.set(item.messageId, answered ?? messageIdOf(inbound?.replyTo) ?? existing.rootId);
      } else roots.set(item.messageId, root);
      root.awaitingReply = true;
      root.latestId = item.messageId;
      if (item.runId) {
        joinRun(item.runId, root);
        messageOfRun.set(item.runId, item.messageId);
        const run = runById.get(item.runId);
        if (!run || run.userMessageId === item.messageId) userInitiatedRuns.add(item.runId);
      }
      byRef.set(desktopMessageRef(item.messageId), root);
      messageIdByRef.set(desktopMessageRef(item.messageId), item.messageId);
      if (inbound?.ref) {
        byRef.set(inbound.ref, root);
        messageIdByRef.set(inbound.ref, item.messageId);
      }
      continue;
    }
    if (item.type === "user_message" && item.senderThreadId && item.runId) {
      const owner = byWorker.get(item.senderThreadId);
      if (owner) {
        joinRun(item.runId, owner);
        userInitiatedRuns.add(item.runId);
      }
    }
    const current = item.runId ? byRun.get(item.runId) : undefined;
    if (current && (item.type === "approval_request" || item.type === "user_input_request"))
      current.latestId = item.id;
    if (
      current &&
      (item.type === "approval_request" || item.type === "user_input_request") &&
      (item.status === "waiting" || item.status === "pending" || item.status === "running")
    ) {
      current.waitingKind = item.type === "approval_request" ? "approval" : "input";
      current.requestAt = DateTime.toEpochMillis(item.updatedAt);
    }
    if (item.type === "subagent") {
      const key = item.childThreadId ?? item.remoteChild?.threadId ?? item.subagentId;
      if (item.childThreadId) taskToChildThread.set(item.subagentId, item.childThreadId);
      const explicitRef =
        item.sourceMessageRef ??
        (item.childThreadId ? forwardedRefByWorker.get(item.childThreadId) : undefined) ??
        forwardedRefByWorker.get(item.subagentId) ??
        (item.childThreadId ? shellById.get(item.childThreadId)?.sourceMessageRef : undefined);
      const existingOwner = item.childThreadId ? byWorker.get(item.childThreadId) : undefined;
      const fallbackOwner =
        explicitRef === undefined && item.runId && userInitiatedRuns.has(item.runId)
          ? current
          : undefined;
      const owner =
        existingOwner ??
        (explicitRef
          ? (byRef.get(explicitRef) ?? getOrCreateUnloadedRoot(explicitRef))
          : undefined) ??
        fallbackOwner;
      if (isLiveSubagentTurnItem(item)) {
        if (item.childThreadId) liveWorkerIds.add(item.childThreadId);
      } else if (item.childThreadId) {
        liveWorkerIds.delete(item.childThreadId);
      }
      if (owner) {
        if (item.childThreadId && !byWorker.has(item.childThreadId)) {
          byWorker.set(item.childThreadId, owner);
        }
        workerOwners.set(key, owner);
        if (isLiveSubagentTurnItem(item)) owner.workers.add(key);
        else owner.workers.delete(key);
      }
    }
    if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
    const reaction = desktopReaction(item);
    const reactedId = reaction && messageIdByRef.get(reaction.targetRef);
    if (reactedId)
      reactions.set(reactedId, (reactions.get(reactedId) ?? new Set()).add(reaction.emoji));
    const sent = desktopMessageFromToolItem(item);
    if (!sent) continue;
    let root =
      (sent.replyToRef
        ? (byRef.get(sent.replyToRef) ?? getOrCreateUnloadedRoot(sent.replyToRef))
        : undefined) ?? current;
    // The agent wrote first, so its own message starts the thread.
    if (!root) roots.set(item.id, (root = newThread(item.id)));
    if (sent.ref) {
      byRef.set(sent.ref, root);
      messageIdByRef.set(sent.ref, item.id);
    }
    if (root.rootId !== item.id)
      answers.set(
        item.id,
        (sent.replyToRef
          ? messageIdOf(sent.replyToRef)
          : item.runId && messageOfRun.get(item.runId)) ?? root.rootId,
      );
    const first =
      root.firstReplyId !== undefined ? root.firstReplyId === item.id : root.replies.size === 0;
    root.replies.add(item.id);
    if (!first) root.laterReplyTimes.push(DateTime.toEpochMillis(item.updatedAt));
    root.latestId = item.id;
    root.awaitingReply = false;
    root.latestReply = {
      id: item.id,
      text: sent.text,
      at: DateTime.toEpochMillis(item.updatedAt),
      readInMain: first,
    };
    threadOf.set(item.id, root.rootId);
    if (first) mainReplies.add(item.id);
  }
  for (const shell of workerShells) {
    if (byWorker.has(shell.id) || !shell.sourceMessageRef) continue;
    const owner =
      byRef.get(shell.sourceMessageRef) ?? getOrCreateUnloadedRoot(shell.sourceMessageRef);
    if (!owner) continue;
    byWorker.set(shell.id, owner);
    workerOwners.set(shell.id, owner);
  }
  const resolveShellOwner = (shell: OrchestrationV2ThreadShell): MessageThread | undefined => {
    const direct = byWorker.get(shell.id);
    if (direct) return direct;
    const visited = new Set<string>([shell.id]);
    let parentId = shell.lineage.parentThreadId;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const owner = byWorker.get(parentId);
      if (owner) {
        byWorker.set(shell.id, owner);
        workerOwners.set(shell.id, owner);
        return owner;
      }
      parentId = shellById.get(parentId)?.lineage.parentThreadId ?? null;
    }
    return undefined;
  };
  for (const shell of workerShells) {
    const owner = resolveShellOwner(shell);
    if (threadRuntimeIsActive(shellRuntime(shell))) {
      liveWorkerIds.add(shell.id);
      if (owner) owner.workers.add(shell.id);
    }
  }
  // Follow-ups from another thread keep the worker anchored to its original thread, but still
  // show working on the new message while the follow-up runs.
  for (const forward of followUpForwards) {
    const childId =
      forward.threadId ?? (forward.taskId ? taskToChildThread.get(forward.taskId) : undefined);
    if (!childId || !liveWorkerIds.has(childId)) continue;
    const followUpRoot =
      byRef.get(forward.messageRef) ?? getOrCreateUnloadedRoot(forward.messageRef);
    if (!followUpRoot || !followUpRoot.awaitingReply) continue;
    followUpRoot.workers.add(childId);
  }
  for (const run of runs) {
    const started = roots.get(run.userMessageId);
    for (const root of threadsOfRun.get(run.id) ?? (started ? [started] : [])) {
      // A turn often outlives its answer by a moment, which is no longer work on this thread.
      if (root.awaitingReply && threadRunStatusIsActive(run.status)) root.working = true;
      if (!root.latestRun || run.ordinal > root.latestRun.ordinal) root.latestRun = run;
    }
  }
  // After a failed run the next one picks up whatever was left unanswered.
  const newest = newestStartedRun(runs);
  if (newest && threadRunStatusIsActive(newest.status)) {
    for (const root of roots.values()) {
      if (root.awaitingReply && root.latestRun?.status === "failed") root.working = true;
    }
  }
  for (const rootId of Object.keys(resolvedRoots?.roots ?? {})) getOrCreateUnloadedRoot(rootId);
  const latestWorkerStartByRoot = new Map<string, number>();
  for (const shell of workerShells) {
    const owner = byWorker.get(shell.id);
    if (!owner) continue;
    const startedAt = DateTime.toEpochMillis(shell.latestRunStartedAt ?? shell.createdAt);
    if (startedAt > (latestWorkerStartByRoot.get(owner.rootId) ?? 0)) {
      latestWorkerStartByRoot.set(owner.rootId, startedAt);
    }
  }
  for (const shell of workerShells) {
    const owner = byWorker.get(shell.id);
    if (!owner) continue;
    const active = threadRuntimeIsActive(shellRuntime(shell));
    if (active && shell.retryingFailure) {
      owner.workerTrouble = { state: "retrying", failure: shell.retryingFailure };
      continue;
    }
    if (shell.status !== "failed") continue;
    const failedAt = DateTime.toEpochMillis(shell.latestRunCompletedAt ?? shell.updatedAt);
    if ((owner.latestReply?.at ?? 0) > failedAt || owner.working) continue;
    if ((latestWorkerStartByRoot.get(owner.rootId) ?? 0) > failedAt) continue;
    if (owner.workerTrouble?.state === "retrying") continue;
    owner.workerFailedAt = Math.max(owner.workerFailedAt ?? 0, failedAt);
    const isUsageLimit = shell.lastErrorClass === "usage_limit";
    const autoResuming = isUsageLimit && shell.limitRecovery?.autoResume === true;
    owner.workerTrouble = {
      state: autoResuming ? "retrying" : "failed",
      failure: shell.lastErrorClass
        ? {
            class: shell.lastErrorClass,
            ...(shell.usageLimitResetAt ? { resetAt: shell.usageLimitResetAt } : {}),
          }
        : null,
    };
  }
  return { roots, threadOf, answers, mainReplies, reactions, byRun, byWorker, workerOwners };
}

function newestStartedRun(runs: readonly OrchestrationV2Run[]) {
  let newest: OrchestrationV2Run | undefined;
  for (const run of runs) {
    if (run.status !== "queued" && (!newest || run.ordinal > newest.ordinal)) newest = run;
  }
  return newest;
}

/** Why the agent isn't answering: still retrying, or it gave up on the latest run. */
export interface AgentTrouble {
  readonly state: "retrying" | "failed";
  readonly failure: Pick<OrchestrationV2ProviderFailure, "class" | "resetAt"> | null;
}

/**
 * The trouble the newest run is in, or null once it recovers or another run starts. A run that
 * failed after everyone had their answer is not worth raising.
 */
export function agentTrouble(
  rows: readonly OrchestrationV2ProjectedTurnItem[],
  runs: readonly OrchestrationV2Run[],
  roots: ReadonlyMap<string, MessageThread>,
): AgentTrouble | null {
  const latest = newestStartedRun(runs);
  if (!latest) return null;
  const row = rows.findLast(
    ({ item }) => item.type === "error" && item.runId === latest.id && item.parentItemId === null,
  );
  const error = row?.item.type === "error" ? row.item : null;
  if (latest.status === "failed") {
    const unanswered = [...roots.values()].some(
      (root) => root.awaitingReply && root.latestRun?.status === "failed",
    );
    return unanswered ? { state: "failed", failure: error?.failure ?? null } : null;
  }
  // The first retry is usually a blip that clears within a second.
  return threadRunStatusIsActive(latest.status) &&
    error?.status === "running" &&
    (error.retry?.attempt ?? 0) > 1
    ? { state: "retrying", failure: error.failure }
    : null;
}

/** The one state a thread's link names, or null when there is nothing to look at. */
export type MessageThreadChip = "approval" | "input" | "failed";

export function messageThreadChip(root: MessageThread): MessageThreadChip | null {
  if (root.waitingKind) return root.waitingKind;
  if (messageThreadIsWorking(root)) return null;
  if (root.workerTrouble?.state === "failed") return "failed";
  if (root.latestRun?.status !== "failed") return null;
  // A reply that came after the failure means a later run made up for it.
  const { completedAt } = root.latestRun;
  return completedAt && (root.latestReply?.at ?? 0) > DateTime.toEpochMillis(completedAt)
    ? null
    : "failed";
}

/** When the failure a thread's chip names happened, or 0 when its chip names none. */
export function messageThreadFailedAt(root: MessageThread): number {
  if (messageThreadChip(root) !== "failed") return 0;
  if (root.workerTrouble?.state === "failed") return root.workerFailedAt ?? 0;
  const completedAt = root.latestRun?.completedAt;
  return completedAt ? DateTime.toEpochMillis(completedAt) : 0;
}

export const messageThreadIsWorking = (root: MessageThread) =>
  root.working || root.workers.size > 0;

type WorkerItem = Extract<OrchestrationV2TurnItem, { type: "subagent" }>;
export function messageThreadWorkers(
  rows: readonly OrchestrationV2ProjectedTurnItem[],
  pending: readonly OrchestrationV2PendingBackgroundTask[],
  byRun: ReadonlyMap<RunId, MessageThread>,
  /**
   * Worker threads running now. A worker sent more work after its first answer runs again in
   * its own thread while the item that started it stays completed. The value is when that run began.
   */
  activeChildren: ReadonlyMap<string, number | null> = new Map(),
  workerOwners?: ReadonlyMap<string, MessageThread>,
) {
  const workers = new Map<
    string,
    {
      key: string;
      title: string | undefined;
      rootId: string | undefined;
      child: ThreadId | undefined;
      remote?: WorkerItem["remoteChild"];
      startedAt: number | null;
      finished: number | null;
    }
  >();
  const seen = new Set<string>();
  for (const { item, visibility } of rows) {
    if (item.type !== "subagent" || visibility !== "local") continue;
    const remote = item.remoteChild;
    const key =
      item.childThreadId ??
      (remote ? remote.environmentId + ":" + remote.threadId : item.subagentId);
    seen.add(item.id);
    seen.add(item.subagentId);
    if (item.nativeItemRef?.nativeId) seen.add(item.nativeItemRef.nativeId);
    const childActive = item.childThreadId ? activeChildren.has(item.childThreadId) : false;
    if (!isLiveSubagentTurnItem(item) && !childActive && item.status !== "completed") {
      workers.delete(key);
      continue;
    }
    const name = item.title?.trim() || remote?.title || item.prompt.trim();
    const owner = workerOwners
      ? (workerOwners.get(key) ?? workerOwners.get(item.childThreadId ?? remote?.threadId ?? ""))
      : item.runId
        ? byRun.get(item.runId)
        : undefined;
    workers.set(key, {
      key,
      title: name ? promptTitle(formatSubagentDisplayTitle(name)) : undefined,
      rootId: owner?.rootId,
      child: item.childThreadId ?? undefined,
      remote,
      startedAt:
        (item.childThreadId && activeChildren.get(item.childThreadId)) ||
        (item.startedAt && DateTime.toEpochMillis(item.startedAt)),
      finished:
        item.status === "completed" && !childActive
          ? DateTime.toEpochMillis(item.completedAt ?? item.updatedAt)
          : null,
    });
  }
  for (const task of pending) {
    if (
      task.kind !== "subagent" ||
      // The server keeps a finished worker pending until its result is delivered.
      (task.childThreadId && !activeChildren.has(task.childThreadId)) ||
      seen.has(task.taskId) ||
      seen.has(task.nativeItemId ?? task.itemId ?? "")
    )
      continue;
    const key = task.childThreadId ?? task.taskId;
    const owner = workerOwners
      ? (workerOwners.get(key) ??
        (task.childThreadId ? workerOwners.get(task.childThreadId) : undefined))
      : task.runId
        ? byRun.get(task.runId)
        : undefined;
    workers.set(key, {
      key,
      title: task.description
        ? promptTitle(formatSubagentDisplayTitle(task.description))
        : undefined,
      rootId: owner?.rootId,
      child: task.childThreadId,
      startedAt: task.childThreadId ? (activeChildren.get(task.childThreadId) ?? null) : null,
      finished: null,
    });
  }
  const all = [...workers.values()];
  return {
    active: all.filter((worker) => worker.finished === null),
    recent: all
      .filter((worker) => worker.finished !== null)
      .sort((a, b) => (b.finished ?? 0) - (a.finished ?? 0))
      .slice(0, 3),
  };
}

/** `readThrough`: when the newest reply or request the user has seen arrived, if they ever opened it. */
export function messageThreadUpdate(root: MessageThread, readThrough?: number) {
  const replyAt = root.latestReply?.at ?? 0;
  const at = Math.max(replyAt, root.requestAt ?? 0);
  return {
    at,
    unreadReplies: root.laterReplyTimes.filter((time) => time > (readThrough ?? 0)).length,
    unread: at > (readThrough ?? (root.latestReply?.readInMain ? replyAt : 0)),
  } as const;
}
