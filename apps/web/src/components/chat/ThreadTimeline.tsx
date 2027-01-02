import {
  type CaptainCounts,
  captainStatus,
  selectCaptainConversation,
} from "@t3tools/client-runtime/state/captain";
import * as DateTime from "effect/DateTime";
import { createPortal } from "react-dom";
import type { LegendListRef } from "@legendapp/list/react";
import { T, useMessages } from "gt-react";
import { WorkerActivity } from "./WorkerActivity";
import { ActivityStrip } from "./ActivityStrip";
import { AgentTroubleStatus } from "./AgentTroubleStatus";
import { LiquidMark } from "../LiquidMark";
import { threadEnvironment } from "../../state/threads";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  indexMessageThreads,
  messageThreadFailedAt,
  messageThreadIsWorking,
  messageThreadUpdate,
  agentTrouble,
  messageThreadWorkers,
  repliedMessageId,
  repliedMessageText,
  unresolvedMessageThreadKeys,
  type ResolvedMessageThreadRoots,
} from "@t3tools/client-runtime/side-thread";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useStableCallback } from "../../hooks/useStableCallback";
import { openMessageThread, setInlineMessageThreadOpener } from "../../lib/messageThreadPane";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { MessageReactions, MessageThreads } from "./messageThreads";
import { InlineButton } from "../ui/button";
import { replyExcerpt, withoutReplyReference } from "./replyContext.logic";
import { mergeDraftEntries, workerDraftEntryId } from "./mainChatDrafts.logic";
import { useWorkerDrafts } from "./MessageArtifacts";
import { workerCalendarEntryId } from "./mainChatCalendarUpdates.logic";
import { useWorkerCalendarUpdates } from "./useWorkerCalendarUpdates";
import { workerChatMessageEntryId } from "./mainChatChatMessages.logic";
import { useWorkerChatMessages } from "./useWorkerChatMessages";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { useMainInputClaimStore } from "../../composerFocusStore";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2Run,
  ThreadCaptain,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ComponentProps,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { observeResize } from "~/lib/observeResize";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import type { TimelineEntriesInput, TimelineEntry } from "../../session-logic";
import {
  useDescendantSubagentShells,
  useQuietThreadShells,
  useThreadCatchingUp,
  useThreadNodes,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { shellRuntime, threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resolveThreadSwitchTimeline,
  timelineHasEphemeralPreviewUrls,
} from "../ChatView.logic";
import { CaptainStatusLine } from "./CaptainStatusLine";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { openFileLinkFromChat } from "../files/FilePreviewDialog";
import { MessagesTimeline } from "./MessagesTimeline";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import { useContextSetupNote } from "./ContextSetup";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { CaptainTimelineContext } from "./TimelineRowParts";
import { usePanelSlot } from "./panelSlots";
import { useReplyTarget } from "./useReplyTarget";

const EMPTY_RESOLVED_ROOTS: ResolvedMessageThreadRoots = { memberRoots: {}, roots: {} };

/**
 * The timeline with the streamed text. ChatView reads the thread through its quiet
 * atoms, which hold through text deltas; this reads the live turn items, so a
 * reasoning delta re-renders the timeline without re-rendering ChatView. Streamed
 * assistant text reaches only its own row, through useAssistantMessageText.
 */
export function ThreadTimeline({
  threadDetailRef,
  mainChat,
  inlineThreads,
  entriesInput,
  draftEntries,
  activeThreadKey,
  syncing,
  detailLoading,
  workerTasks,
  onOpenWorkers,
  captain,
  captainWorking,
  captainCounts,
  onShowCaptainActivity,
  ...timelineProps
}: Omit<ComponentProps<typeof MessagesTimeline>, "timelineEntries" | "runs"> & {
  runs: readonly OrchestrationV2Run[];
  workerTasks: readonly OrchestrationV2PendingBackgroundTask[];
  onOpenWorkers: () => void;
  /** Null until the thread's detail may load; see resolveThreadDetailRef. */
  threadDetailRef: ScopedThreadRef | null;
  /** Context's main chat, which groups its messages into threads. */
  mainChat: boolean;
  /** The main chat shows every message of its threads, and none opens in the side panel. */
  inlineThreads: boolean;
  /** Without the nodes: every tool call replaces them, so the timeline reads them itself. */
  entriesInput: Omit<TimelineEntriesInput, "visibleTurnItems" | "nodes">;
  /** A local draft's optimistic rows; null for a server thread. */
  draftEntries: ReadonlyArray<TimelineEntry> | null;
  activeThreadKey: string | null;
  syncing: boolean;
  detailLoading: boolean;
  /** Set while the thread is a captain whose work stays hidden. */
  captain: ThreadCaptain | null;
  captainWorking: boolean;
  captainCounts: CaptainCounts;
  onShowCaptainActivity: () => void;
}) {
  const m = useMessages();
  const allTurnItems = useTimelineVisibleTurnItems(threadDetailRef);
  const visibleTurnItems = selectCaptainConversation(allTurnItems, captain);
  const status =
    captain === null || detailLoading
      ? null
      : captainStatus(
          {
            rows: allTurnItems,
            shown: visibleTurnItems,
            sending: entriesInput.optimisticMessages.length > 0 && captainWorking,
            working: captainWorking,
            counts: captainCounts,
          },
          m,
        );
  const workerShells = useDescendantSubagentShells(threadDetailRef);
  const nodes = useThreadNodes(threadDetailRef);
  // A thread reopened from memory reads "live" until its sync answers, so `syncing` misses it.
  // Only a working thread follows its end smoothly, so only that one listens.
  const awaitingSync = useThreadCatchingUp(timelineProps.isWorking ? threadDetailRef : null);
  const remembered = peekRememberedThreadTimeline<ReadonlyArray<TimelineEntry>>(activeThreadKey);
  const serverEntries = useIncrementalTimelineEntries(
    activeThreadKey,
    {
      ...entriesInput,
      nodes,
      visibleTurnItems,
    },
    remembered,
  );
  const entries = draftEntries ?? serverEntries;
  const displayedEntries = resolveThreadSwitchTimeline({
    loading: entries.length === 0 && syncing,
    activeThreadKey,
    nextEntries: entries,
    rememberedForActive: remembered,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores the committed ready timeline in the module-level cache used during thread switches
  useLayoutEffect(() => {
    if (detailLoading || entries.length === 0 || timelineHasEphemeralPreviewUrls(entries)) {
      return;
    }
    rememberReadyThreadTimeline({ threadKey: activeThreadKey, entries });
  }, [activeThreadKey, detailLoading, entries]);
  const parent = mainChat ? threadDetailRef : null;
  const parentKey = parent ? scopedThreadKey(parent) : null;
  const inboundRefs = new Map<string, { ref?: string; replyTo?: string }>();
  if (parent) {
    for (const { item } of visibleTurnItems) {
      if (
        item.type !== "user_message" ||
        item.creationSource !== "server" ||
        !item.messageId.startsWith("context-message:") ||
        !item.text.startsWith("<inbound_message ")
      )
        continue;
      const header = new DOMParser().parseFromString(
        item.text.split("\n", 1)[0] + "</inbound_message>",
        "application/xml",
      ).documentElement;
      const ref = header.getAttribute("ref");
      const replyTo = header.getAttribute("reply_to");
      inboundRefs.set(item.messageId, { ...(ref ? { ref } : {}), ...(replyTo ? { replyTo } : {}) });
    }
  }
  const { data: serverMarks, refresh: refreshMarks } = useEnvironmentQuery(
    parent
      ? serverEnvironment.contextMessageThreadMarksList({
          environmentId: parent.environmentId,
          input: { threadId: parent.threadId },
        })
      : null,
  );
  const unresolvedKeys = parent
    ? unresolvedMessageThreadKeys(
        visibleTurnItems,
        inboundRefs,
        workerShells,
        serverMarks?.markedUnread,
      )
    : [];
  const resolvedRootsQuery = useEnvironmentQuery(
    parent && unresolvedKeys.length > 0
      ? serverEnvironment.contextMessageThreadRootsResolve({
          environmentId: parent.environmentId,
          input: { threadId: parent.threadId, lookupIds: unresolvedKeys },
        })
      : null,
  );
  const [resolvedCache, setResolvedCache] = useState<{
    readonly parentKey: string | null;
    readonly value: ResolvedMessageThreadRoots;
  }>({ parentKey, value: EMPTY_RESOLVED_ROOTS });
  const incomingResolved = resolvedRootsQuery.data;
  if (resolvedCache.parentKey !== parentKey) {
    setResolvedCache({ parentKey, value: incomingResolved ?? EMPTY_RESOLVED_ROOTS });
  } else if (incomingResolved != null) {
    const memberRoots = { ...resolvedCache.value.memberRoots, ...incomingResolved.memberRoots };
    const rootsMap = { ...resolvedCache.value.roots, ...incomingResolved.roots };
    const changed =
      Object.keys(memberRoots).length !== Object.keys(resolvedCache.value.memberRoots).length ||
      Object.keys(rootsMap).length !== Object.keys(resolvedCache.value.roots).length ||
      Object.entries(incomingResolved.memberRoots).some(
        ([k, v]) => resolvedCache.value.memberRoots[k] !== v,
      ) ||
      Object.entries(incomingResolved.roots).some(
        ([k, v]) =>
          resolvedCache.value.roots[k]?.firstReplyId !== v.firstReplyId ||
          resolvedCache.value.roots[k]?.excerpt !== v.excerpt,
      );
    if (changed) setResolvedCache({ parentKey, value: { memberRoots, roots: rootsMap } });
  }
  const resolvedRoots =
    resolvedCache.parentKey === parentKey ? resolvedCache.value : EMPTY_RESOLVED_ROOTS;
  const { roots, threadOf, answers, mainReplies, reactions, byRun, byWorker, workerOwners } =
    indexMessageThreads(
      parent ? visibleTurnItems : [],
      inboundRefs,
      parent ? timelineProps.runs : [],
      parent ? workerShells : [],
      parent ? resolvedRoots : undefined,
    );
  const unansweredWorkerTrouble =
    [...roots.values()].find((root) => root.replies.size === 0 && root.workerTrouble !== undefined)
      ?.workerTrouble ?? null;
  const trouble = parent
    ? (agentTrouble(visibleTurnItems, timelineProps.runs, roots) ??
      // A worker's trouble waits its turn: the agent's own work is what shows.
      (timelineProps.isWorking ? null : unansweredWorkerTrouble))
    : null;
  /** The thread an entry belongs to; a reply still being sent names it only by what it answers. */
  const rootOf = (entry: TimelineEntry) => {
    if (entry.kind !== "message") return undefined;
    const known = threadOf.get(entry.id);
    if (known !== undefined || entry.message.role !== "user") return known;
    const answered = repliedMessageId(entry.message.context);
    if (answered === undefined) return undefined;
    return threadOf.get(answered) ?? (roots.has(answered) ? answered : undefined);
  };
  const openRootId = useRightPanelStore((store) => {
    const surface =
      parent && !inlineThreads ? selectActiveRightPanelSurface(store.byThreadKey, parent) : null;
    return surface?.kind === "replies" ? surface.rootId : null;
  });
  const hasThreadPane = useRightPanelStore(
    (store) =>
      parentKey !== null &&
      store.byThreadKey[parentKey]?.surfaces.some((surface) => surface.kind === "replies") === true,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pane left open before the setting changed, or restored since, has nothing to show
  useLayoutEffect(() => {
    if (parent && inlineThreads && hasThreadPane)
      useRightPanelStore.getState().closeSurface(parent, "replies");
  }, [parent, inlineThreads, hasThreadPane]);
  const saveThreadRead = useAtomCommand(serverEnvironment.contextThreadReadSet, {
    reportFailure: false,
  });
  // Marks made here, until the server's list has them.
  const [localReads, setLocalReads] = useState<Readonly<Record<string, number>>>({});
  const [localUnread, setLocalUnread] = useState<Readonly<Record<string, boolean>>>({});
  const marksLoaded = serverMarks !== null;
  const readThroughOf = (rootId: string): number | undefined => {
    const local = localReads[rootId];
    const saved = serverMarks?.readThrough[rootId];
    return local === undefined || saved === undefined ? (local ?? saved) : Math.max(local, saved);
  };
  const isMarkedUnread = (rootId: string) =>
    localUnread[rootId] ?? serverMarks?.markedUnread.includes(rootId) ?? false;
  /** What the user hasn't seen in a thread, or null if nothing, or until the marks load. */
  const unreadUpdate = (rootId: string) => {
    const root = roots.get(rootId);
    if (!root || !marksLoaded) return null;
    const update = messageThreadUpdate(root, readThroughOf(rootId));
    return update.unread ? update : null;
  };
  /** When the newest thing opening a thread shows happened: a reply, a request or a failure. */
  const latestIn = (rootId: string) => {
    const root = roots.get(rootId);
    return root ? Math.max(messageThreadUpdate(root).at, messageThreadFailedAt(root)) : 0;
  };
  const markRead = useStableCallback((rootId: string, readThrough: number = latestIn(rootId)) => {
    if (!parent) return;
    setLocalReads((previous) => ({
      ...previous,
      [rootId]: Math.max(previous[rootId] ?? 0, readThrough),
    }));
    setLocalUnread((previous) => ({ ...previous, [rootId]: false }));
    void saveThreadRead({
      environmentId: parent.environmentId,
      input: { threadId: parent.threadId, rootId, readThrough },
    }).then(refreshMarks);
  });
  const markUnread = (rootId: string) => {
    if (!parent) return;
    // An open thread reads itself, so it closes first.
    if (openRootId === rootId) useRightPanelStore.getState().closeSurface(parent, "replies");
    setLocalUnread((previous) => ({ ...previous, [rootId]: true }));
    void saveThreadRead({
      environmentId: parent.environmentId,
      input: { threadId: parent.threadId, rootId, readThrough: null },
    }).then((result) => {
      if (result._tag === "Failure")
        setLocalUnread((previous) => ({ ...previous, [rootId]: false }));
      refreshMarks();
    });
  };

  // What a worker drafts or proposes is a card of its own, at the time it was made. Every thread
  // under the main chat counts, loaded or not: older cards came from side chats, which are gone,
  // and a worker's own item can be paged out of the history.
  const children = useQuietThreadShells();
  const workerIds = parent ? ([...byWorker.keys()] as ThreadId[]) : [];
  const makerIds = parent
    ? [
        ...new Set([
          ...workerIds,
          ...[
            ...workerShells.map((shell) => ({ id: shell.id, updatedAt: String(shell.updatedAt) })),
            ...children
              .filter(
                (shell) =>
                  shell.environmentId === parent.environmentId &&
                  shell.lineage.parentThreadId === parent.threadId,
              )
              .map((shell) => ({ id: shell.id, updatedAt: shell.updatedAt })),
          ]
            .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .map((shell) => shell.id),
        ]),
        // The server answers for this many threads at a time, so the most recent ones go first.
      ].slice(0, 200)
    : [];
  const workerDrafts = useWorkerDrafts(parent?.environmentId ?? null, makerIds, workerIds);
  const workerCalendar = useWorkerCalendarUpdates(parent?.environmentId ?? null, makerIds);
  const workerChats = useWorkerChatMessages(parent?.environmentId ?? null, makerIds);
  const ownerOf = (made: { readonly threadId: string }) =>
    byWorker.get(made.threadId)?.rootId ?? null;
  const cards: Array<{
    key: string;
    at: number | undefined;
    threadId: string;
    entry: TimelineEntry;
  }> = [
    ...workerCalendar.map((update) => ({
      ...update,
      entry: {
        id: workerCalendarEntryId(update.key),
        kind: "calendar-update" as const,
        createdAt: new Date(update.at ?? 0).toISOString(),
        runId: null,
        updateId: update.key,
      },
    })),
    ...workerChats.map((message) => ({
      ...message,
      entry: {
        id: workerChatMessageEntryId(message.key),
        kind: "chat-message" as const,
        createdAt: new Date(message.at ?? 0).toISOString(),
        runId: null,
        messageId: message.key,
      },
    })),
    ...workerDrafts.map((draft) => ({
      ...draft,
      entry: {
        id: workerDraftEntryId(draft.key),
        kind: "email-draft" as const,
        createdAt: new Date(draft.at ?? 0).toISOString(),
        runId: null,
        provider: draft.provider,
        draftId: draft.draftId,
        fields: draft.fields,
      },
    })),
  ];
  const withCards = (entries: ReadonlyArray<TimelineEntry>, made: typeof cards) =>
    mergeDraftEntries<TimelineEntry, (typeof cards)[number]>(entries, made, (card) => card.entry, {
      anchorOf: ownerOf,
    });
  const timelineEntries = parent
    ? withCards(
        inlineThreads
          ? displayedEntries
          : displayedEntries.filter(
              (entry) => rootOf(entry) === undefined || mainReplies.has(entry.id),
            ),
        cards,
      )
    : displayedEntries;
  /** What each message shown here answers; a first reply always answers the one that began its thread. */
  const answeredBy = (entry: TimelineEntry) => {
    if (entry.kind !== "message") return undefined;
    if (!inlineThreads) return threadOf.get(entry.id);
    return (
      answers.get(entry.id) ??
      (rootOf(entry) === undefined ? undefined : repliedMessageId(entry.message.context))
    );
  };
  const entryById = new Map<string, TimelineEntry>(
    parent ? timelineEntries.map((entry) => [entry.id, entry] as const) : [],
  );
  const joined = new Set<string>();
  /** The message under each arc: it needs no line naming the one above. */
  const joinedReplies = new Set<string>();
  /** Inline, each thread's newest message carries its status. */
  const newestIn = new Map<string, string>();
  if (parent) {
    let above: TimelineEntry | undefined;
    for (const entry of timelineEntries) {
      if (
        entry.kind !== "message" &&
        entry.kind !== "email-draft" &&
        entry.kind !== "calendar-update" &&
        entry.kind !== "chat-message"
      )
        continue;
      // The user's own row draws the arc, down to the agent's reply.
      if (
        above?.kind === "message" &&
        above.message.role === "user" &&
        entry.kind === "message" &&
        entry.message.role === "assistant" &&
        answeredBy(entry) === above.id
      ) {
        joined.add(above.id).add(entry.id);
        joinedReplies.add(entry.id);
      }
      above = entry;
      const rootId = rootOf(entry) ?? (roots.has(entry.id) ? entry.id : undefined);
      if (rootId !== undefined) newestIn.set(rootId, entry.id);
    }
  }
  const mainReplyRoot = (itemId: string) =>
    mainReplies.has(itemId) ? (threadOf.get(itemId) ?? null) : null;
  const threadListKey = (rootId: string) => `${timelineProps.routeThreadKey}#${rootId}`;
  const threads = parent
    ? {
        parent,
        inline: inlineThreads,
        roots,
        trouble,
        hasUpdate: (rootId: string) => unreadUpdate(rootId) !== null,
        isMarkedUnread,
        isUnread: (rootId: string) => isMarkedUnread(rootId) || unreadUpdate(rootId) !== null,
        unreadReplies: (rootId: string) => unreadUpdate(rootId)?.unreadReplies ?? 0,
        failureSeen(rootId: string) {
          const root = roots.get(rootId);
          return (
            root !== undefined &&
            !isMarkedUnread(rootId) &&
            (readThroughOf(rootId) ?? 0) >= messageThreadFailedAt(root)
          );
        },
        setUnread: timelineProps.canOperateThread
          ? (rootId: string, unread: boolean) => (unread ? markUnread(rootId) : markRead(rootId))
          : null,
        openRootId,
        open(rootId: string, messageId?: string) {
          if (inlineThreads) {
            // Coming on screen is what reads it, so a jump that never lands leaves it unread.
            timelineProps.turnNavigationRef?.current?.reveal(
              messageId ?? newestIn.get(rootId) ?? rootId,
            );
            return;
          }
          openMessageThread(parent, rootId);
        },
        markSeen(rootId: string) {
          const root = roots.get(rootId);
          // Paged out, it goes by a stand-in id until the server names the message that began it.
          if (!root || (root.unloadedRoot && root.unloadedOrdinal === undefined)) return;
          // One the user marked unread waits for them, and a failure stays until they dismiss it.
          if (!isMarkedUnread(rootId)) markRead(rootId, messageThreadUpdate(root).at);
        },
        mainReplyRoot,
        statusRoot(itemId: string) {
          if (!inlineThreads) return roots.has(itemId) ? itemId : mainReplyRoot(itemId);
          const rootId = threadOf.get(itemId) ?? itemId;
          return newestIn.get(rootId) === itemId ? rootId : null;
        },
        joined,
        origin(itemId: string) {
          const entry = entryById.get(itemId);
          if (!entry || joinedReplies.has(itemId)) return null;
          const messageId = answeredBy(entry);
          if (messageId === undefined || messageId === itemId) return null;
          const rootId = rootOf(entry) ?? messageId;
          const answered = entryById.get(messageId);
          const excerpt = replyExcerpt(
            answered?.kind === "message"
              ? withoutReplyReference(
                  answered.message,
                  resolveUserMessagePresentation(answered.message).text,
                )
              : ((messageId === rootId ? roots.get(rootId)?.unloadedExcerpt : undefined) ??
                  (entry.kind === "message" ? repliedMessageText(entry.message.context) : "")),
          );
          return excerpt || inlineThreads ? { rootId, messageId, excerpt } : null;
        },
        shownDraftKeys: new Set(workerDrafts.map((draft) => draft.key)),
      }
    : null;

  const find = use(ThreadFindTimelineContext);
  const found = find?.activeFindMatch ?? null;
  // A match only a thread shows is reached there; the main chat shows every other one.
  const foundRootId =
    parent && !inlineThreads && found && !mainReplies.has(found.entryId)
      ? (threadOf.get(found.entryId) ?? null)
      : null;
  // One timeline searches at a time, since both paint the window's same two highlights.
  const quietFind = find && { ...find, findQuery: "", activeFindMatch: null };
  const foundKey =
    find && found && foundRootId !== null
      ? `${find.findNavigationId}:${found.entryId}:${foundRootId}`
      : null;
  const openFoundThread = useEffectEvent(() => {
    if (!threads || foundRootId === null || foundRootId === openRootId) return;
    // The message input stays where it is: moving it would take the focus from the search box.
    const { claimedFor, claim } = useMainInputClaimStore.getState();
    const inputInMain = openRootId === null || claimedFor === openRootId;
    threads.open(foundRootId);
    if (inputInMain) claim(foundRootId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the thread holding the match once per search step, so one the user closes stays closed
  useEffect(() => {
    if (foundKey !== null) openFoundThread();
  }, [foundKey]);

  const replyInThread: NonNullable<typeof timelineProps.onReplyToResponse> = ({ citation }) => {
    const rootId = threadOf.get(citation.messageId);
    if (!threads || rootId === undefined) return false;
    threads.open(rootId);
    return true;
  };
  const revealInlineThread = useStableCallback((rootId: string) => {
    timelineProps.turnNavigationRef?.current?.reveal(newestIn.get(rootId) ?? rootId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the main chat's inline reveal handler once loaded so worker clicks jump instead of opening a side panel
  useEffect(() => {
    if (parentKey === null || !inlineThreads || detailLoading) return;
    setInlineMessageThreadOpener(parentKey, revealInlineThread);
    return () => setInlineMessageThreadOpener(parentKey, null);
  }, [parentKey, inlineThreads, detailLoading, revealInlineThread]);
  const history = timelineProps.historyControls;
  // Asked again when a load ends without it: a reconnect drops the pages it was fetching.
  const unloadedOpenRootId =
    !detailLoading &&
    history !== undefined &&
    (history.hasMoreHistory || (history.gaps?.length ?? 0) > 0) &&
    !history.loading &&
    !displayedEntries.some((entry) => entry.id === openRootId)
      ? openRootId
      : null;
  const askedRootRef = useRef<string | null>(null);
  const loadOpenRoot = useEffectEvent((openId: string | null, rootId: string | null) => {
    if (openId === null) askedRootRef.current = null;
    // A failed load waits for the user to open the thread again.
    if (rootId === null || (history?.error && askedRootRef.current === rootId)) return;
    askedRootRef.current = rootId;
    history?.onLoadEarlier(
      rootId.startsWith("turn-item:") ? rootId : `turn-item:message:${rootId}`,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches an open thread's message once it is known to be outside the loaded history, however the thread was opened
  useEffect(() => loadOpenRoot(openRootId, unloadedOpenRootId), [openRootId, unloadedOpenRootId]);
  const threadEntries = openRootId
    ? withCards(
        displayedEntries.filter((entry) => entry.id === openRootId || rootOf(entry) === openRootId),
        cards.filter((card) => ownerOf(card) === openRootId),
      )
    : [];
  const openRoot = openRootId ? roots.get(openRootId) : undefined;
  const openHasTrouble = Boolean((openRoot?.awaitingReply && trouble) || openRoot?.workerTrouble);
  // Don't repeat the same trouble strip the main chat already shows above its input.
  const openTrouble = trouble ? null : (openRoot?.workerTrouble ?? null);
  const openWorking = Boolean(openRoot && messageThreadIsWorking(openRoot) && !openHasTrouble);
  useReplyTarget(parent, openRootId, threadEntries);
  const messagesSlot = usePanelSlot("thread-messages", parentKey);
  const activitySlot = usePanelSlot("thread-activity", parentKey);
  const threadListRef = useRef<LegendListRef | null>(null);
  const dockSlot = usePanelSlot("thread-dock", parentKey);
  const [dockHeight, setDockHeight] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the thread's input before paint and as it grows
  useLayoutEffect(() => {
    if (!dockSlot) return;
    const measure = () => setDockHeight(dockSlot.offsetHeight);
    measure();
    return observeResize(dockSlot, measure);
  }, [dockSlot]);
  const followedDockHeightRef = useRef(dockHeight);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list does not follow its bottom room, so a taller input would cover the last message
  useLayoutEffect(() => {
    const grew = dockHeight > followedDockHeightRef.current;
    followedDockHeightRef.current = dockHeight;
    const list = threadListRef.current;
    if (grew && list && resolveTimelineIsAtEnd(list.getState())) {
      void list.scrollToEnd({ animated: false });
    }
  }, [dockHeight]);
  const readThrough = openRootId ? (readThroughOf(openRootId) ?? 0) : 0;
  const latestAt = openRootId ? latestIn(openRootId) : 0;
  // A thread left open across a restart is visited once it and its read mark have loaded.
  const visitedId = marksLoaded && openRoot ? openRootId : null;
  const [visit, setVisit] = useState({ id: visitedId, through: readThrough, opened: latestAt });
  if (visit.id !== visitedId) setVisit({ id: visitedId, through: readThrough, opened: latestAt });
  // The divider marks replies that were waiting when the thread opened. The first one reads in the
  // main chat, and one that arrives while the thread is on screen is seen as it lands.
  const firstUnread = threadEntries.find(
    (entry) =>
      visit.id !== null &&
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      !mainReplies.has(entry.id) &&
      Date.parse(entry.message.updatedAt) > visit.through &&
      Date.parse(entry.message.updatedAt) <= visit.opened,
  );
  const openMarkedUnread = openRootId !== null && isMarkedUnread(openRootId);
  const threadShown = messagesSlot !== null && !detailLoading && marksLoaded;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist a visit only once the thread is actually on screen.
  useLayoutEffect(() => {
    // Nothing is seen until a thread that had left the history has loaded.
    if (!openRootId || !threadShown || latestAt === 0) return;
    if (latestAt > readThrough || openMarkedUnread) markRead(openRootId);
  }, [openRootId, threadShown, latestAt, readThrough, openMarkedUnread, markRead]);

  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const stopWorker =
    threadDetailRef && timelineProps.canOperateThread
      ? (threadId: ThreadId) =>
          void interruptTurn({
            environmentId: threadDetailRef.environmentId,
            input: { threadId },
          })
      : undefined;
  const hostElement = timelineProps.activityHost ?? null;
  const allWorkers = hostElement
    ? messageThreadWorkers(
        visibleTurnItems,
        workerTasks,
        byRun,
        new Map(
          workerShells
            .filter((shell) => threadRuntimeIsActive(shellRuntime(shell)))
            .map((shell) => {
              const startedAt = shell.activityRunStartedAt ?? shell.latestRunStartedAt;
              return [shell.id, startedAt ? DateTime.toEpochMillis(startedAt) : null];
            }),
        ),
        parent ? workerOwners : undefined,
      )
    : null;
  // Every running worker counts above the input, including one on a message that already has an
  // answer (whose line under that answer says "Working" too): it's where the user looks to tell
  // whether anything is running at all.
  const roster = allWorkers;
  const setupNote = useContextSetupNote(parent, {
    loading: detailLoading || (syncing && timelineProps.runs.length === 0),
    runs: timelineProps.runs,
    visibleTurnItems,
    workerShells,
    workerTasks,
  });
  const timelines = (
    <FileLinkOpenerContext value={openFileLinkFromChat}>
      <CaptainTimelineContext value={captain !== null}>
        <MessageThreads value={threads}>
          {hostElement &&
          roster &&
          (threads || roster.active.length || (!timelineProps.isWorking && roster.recent.length))
            ? createPortal(
                <WorkerActivity
                  key={activeThreadKey}
                  roster={roster}
                  working={timelineProps.isWorking}
                  onOpenThread={timelineProps.onOpenThread}
                  onOpenWorkers={onOpenWorkers}
                  onStopWorker={stopWorker}
                />,
                hostElement,
              )
            : null}
          <ThreadFindTimelineContext value={foundRootId === null ? find : quietFind}>
            <MessagesTimeline
              {...timelineProps}
              activityHost={roster?.active.length ? null : hostElement}
              syncing={syncing}
              awaitingSync={awaitingSync}
              timelineEntries={timelineEntries}
              showWorkingRow={!parent}
              emptyNote={setupNote}
              footer={
                status !== null || (setupNote && timelineEntries.length > 0) ? (
                  <>
                    {status !== null ? (
                      <CaptainStatusLine status={status} onShowActivity={onShowCaptainActivity} />
                    ) : null}
                    {timelineProps.footer}
                    {setupNote && timelineEntries.length > 0 ? (
                      <div className="messages-timeline-row-frame">
                        <div className="chat-content-lane py-2 ps-3.5">{setupNote}</div>
                      </div>
                    ) : null}
                  </>
                ) : (
                  timelineProps.footer
                )
              }
              onReplyToResponse={
                threads && !inlineThreads ? replyInThread : timelineProps.onReplyToResponse
              }
            />
          </ThreadFindTimelineContext>
        </MessageThreads>
      </CaptainTimelineContext>
      {messagesSlot && openRootId
        ? createPortal(
            <ThreadFindTimelineContext value={foundRootId === openRootId ? find : quietFind}>
              <MessagesTimeline
                {...timelineProps}
                key={openRootId}
                listRef={threadListRef}
                displayThreadKey={threadListKey(openRootId)}
                timelineEntries={threadEntries}
                firstUnreadId={firstUnread?.id}
                isWorking={openRoot?.working === true}
                showWorkingRow={false}
                activityHost={null}
                syncing={syncing}
                announceTurnStatus={false}
                footer={null}
                footerStatus={null}
                citationRequest={null}
                historyControls={undefined}
                anchorMessageId={null}
                onAnchorReady={ignore}
                onAnchorSizeChanged={ignore}
                contentInsetEndAdjustment={dockHeight}
                emptyPlaceholderInset={0}
                hideEmptyPlaceholder
                liveFollowEnabled
                onIsAtEndChange={ignore}
                onViewportAttach={undefined}
                onFooterGrow={undefined}
                turnNavigationRef={undefined}
                onReplyToResponse={undefined}
                topFadeEnabled={false}
                minimapEnabled={false}
              />
            </ThreadFindTimelineContext>,
            messagesSlot,
          )
        : null}
      {activitySlot && openRoot && (openWorking || openTrouble || openRoot.replies.size > 0)
        ? createPortal(
            <ActivityStrip>
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                {openTrouble ? (
                  <AgentTroubleStatus trouble={openTrouble} />
                ) : openWorking ? (
                  <>
                    <LiquidMark className="size-5 text-foreground" />
                    <span role="status">
                      <T>Working</T>
                    </span>
                  </>
                ) : null}
              </div>
              {openRoot.replies.size > 0 && timelineProps.canOperateThread ? (
                <>
                  <InlineButton tone="ghost" onClick={() => markUnread(openRoot.rootId)}>
                    <T>Mark as unread</T>
                  </InlineButton>
                  {/* As wide as the status, so the control stays centered over the input. */}
                  <div className="flex-1" />
                </>
              ) : null}
            </ActivityStrip>,
            activitySlot,
          )
        : null}
    </FileLinkOpenerContext>
  );
  return <MessageReactions value={parent ? reactions : null}>{timelines}</MessageReactions>;
}

const ignore = () => undefined;
