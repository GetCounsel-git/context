/**
 * Artifacts a message links to (email drafts today), rendered as their own blocks after the
 * message text instead of in the middle of a sentence.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useEffect } from "react";
import * as DateTime from "effect/DateTime";

import {
  useQuietThreadShells,
  useQuietThreadsVisibleTurnItems,
  useQuietThreadVisibleTurnItems,
} from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  draftKey,
  mergeWorkerDrafts,
  threadDraftsFromItems,
  type WorkerDraft,
  type ThreadDraft,
} from "./mainChatDrafts.logic";
import { emailDraftFromLink } from "@t3tools/shared/emailDraftTool";
import { extractMessageArtifacts } from "@t3tools/shared/messageArtifacts";

import { EmailDraftCard, EmailDraftChip } from "./EmailDraftCard";

export interface MessageArtifact {
  readonly kind: "email-draft";
  readonly provider: "gmail" | "outlook";
  readonly draftId: string;
  readonly href: string;
}

const CHAT_ARTIFACTS = {
  match: (href: string): MessageArtifact | null => {
    const draft = emailDraftFromLink(href);
    return draft === null ? null : { kind: "email-draft", ...draft, href };
  },
  key: (artifact: MessageArtifact) => `${artifact.kind}:${artifact.provider}:${artifact.draftId}`,
};

const NO_ARTIFACTS = { text: "", artifacts: [] as ReadonlyArray<MessageArtifact> };
let last: { source: string; result: ReturnType<typeof extractChatArtifacts> } | null = null;

/** The message's prose without its artifact links, and the artifacts in order. */
export function extractChatArtifacts(text: string): {
  readonly text: string;
  readonly artifacts: ReadonlyArray<MessageArtifact>;
} {
  if (!text.includes("http")) return { ...NO_ARTIFACTS, text };
  if (last?.source === text) return last.result;
  const result = extractMessageArtifacts(text, CHAT_ARTIFACTS);
  last = { source: text, result };
  return result;
}

export function MessageArtifactList({
  artifacts,
  environmentId,
  compact = false,
}: {
  artifacts: ReadonlyArray<MessageArtifact>;
  environmentId: EnvironmentId;
  /** The main chat's one-line form: a row per artifact that expands to the full card. */
  compact?: boolean;
}) {
  if (artifacts.length === 0) return null;
  return (
    <div className="flex w-full min-w-0 flex-col gap-2 ps-1">
      {artifacts.map((artifact) =>
        compact ? (
          <EmailDraftChip
            key={`${artifact.provider}:${artifact.draftId}`}
            environmentId={environmentId}
            provider={artifact.provider}
            draftId={artifact.draftId}
            href={artifact.href}
          />
        ) : (
          <EmailDraftCard
            key={`${artifact.provider}:${artifact.draftId}`}
            environmentId={environmentId}
            provider={artifact.provider}
            draftId={artifact.draftId}
            href={artifact.href}
            initialFields={null}
          />
        ),
      )}
    </div>
  );
}

const finishedAt = (value: unknown): number | undefined =>
  DateTime.isDateTime(value) ? DateTime.toEpochMillis(value) : undefined;

type VisibleItems = ReturnType<typeof useQuietThreadVisibleTurnItems>;

/** The drafts a thread's own finished tool calls made or registered. */
function draftsFromVisibleItems(items: VisibleItems): ThreadDraft[] {
  return threadDraftsFromItems(
    items.flatMap(({ visibility, item }) =>
      visibility === "local" && item.type === "dynamic_tool"
        ? [
            {
              type: item.type,
              status: item.status,
              toolName: item.toolName,
              input: item.input,
              output: item.output,
              at: finishedAt(item.completedAt ?? item.startedAt),
            },
          ]
        : [],
    ),
  );
}

/**
 * Every draft the given workers made, each with the thread it came from: the drafts the
 * server tracks for them (made through a mail connector or registered), joined with any their
 * loaded tool calls show. Refetched when one of those threads changes.
 */
export function useWorkerDrafts(
  environmentId: EnvironmentId | null,
  threadIds: ReadonlyArray<ThreadId>,
  /** The few whose own tool calls are read too; reading them subscribes to each thread. */
  watchedIds: ReadonlyArray<ThreadId>,
): ReadonlyArray<WorkerDraft> {
  const ids = [...new Set(threadIds)].toSorted();
  const refs = environmentId ? watchedIds.map((id) => scopeThreadRef(environmentId, id)) : [];
  const fromItems = useQuietThreadsVisibleTurnItems(refs).flatMap(({ ref, items }) =>
    draftsFromVisibleItems(items).map((draft) => ({ ...draft, threadId: ref.threadId })),
  );
  const tracked = useEnvironmentQuery(
    environmentId && ids.length > 0
      ? serverEnvironment.contextEmailDraftList({
          environmentId,
          input: { originThreadIds: ids },
        })
      : null,
  );
  const latestActivity =
    useQuietThreadShells()
      .filter((shell) => ids.includes(shell.id))
      .map((shell) => shell.updatedAt)
      .toSorted()
      .at(-1) ?? "";
  const { refresh } = tracked;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server's draft list when a worker changes, so a draft it just made shows without a reload
  useEffect(() => {
    if (latestActivity !== "") refresh();
  }, [latestActivity, refresh]);
  return mergeWorkerDrafts(
    fromItems,
    (tracked.data?.drafts ?? []).map((draft) => ({
      key: draftKey(draft),
      provider: draft.provider,
      draftId: draft.draftId,
      fields: draft.snapshot,
      at: Date.parse(draft.createdAt) || undefined,
      threadId: draft.originThreadId,
    })),
  );
}
