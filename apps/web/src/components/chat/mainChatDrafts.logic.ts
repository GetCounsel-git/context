/**
 * The email drafts the main chat shows. Each draft a worker made is its own item in the main
 * chat, placed at the time it was made, read from the worker's own tool calls.
 */
import { draftFromToolCall, type DraftToolFields } from "@t3tools/shared/emailDraftTool";

export interface ThreadDraft {
  readonly key: string;
  readonly provider: "gmail" | "outlook";
  readonly draftId: string;
  readonly fields: DraftToolFields | null;
  /** When the tool call finished, in epoch ms; undefined when unknown. */
  readonly at: number | undefined;
}

export interface DraftToolCall {
  readonly type: string;
  readonly status: string;
  readonly toolName?: string | null | undefined;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly at: number | undefined;
}

export const draftKey = (draft: { readonly provider: string; readonly draftId: string }) =>
  `${draft.provider}:${draft.draftId}`;

/** Each draft a thread's finished tool calls made or registered, once, in the order made. */
export function threadDraftsFromItems(items: ReadonlyArray<DraftToolCall>): ThreadDraft[] {
  const drafts: ThreadDraft[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
    const draft = draftFromToolCall({
      toolName: item.toolName ?? null,
      input: item.input,
      output: item.output,
    });
    if (draft === null) continue;
    const key = draftKey(draft);
    if (seen.has(key)) continue;
    seen.add(key);
    drafts.push({ key, ...draft, at: item.at });
  }
  return drafts;
}

/** A reply's drafts, less those the main chat already shows as their own items. */
export function draftsNotShownElsewhere<
  A extends { readonly provider: string; readonly draftId: string },
>(artifacts: ReadonlyArray<A>, shownUnderMessages: ReadonlySet<string>): ReadonlyArray<A> {
  if (shownUnderMessages.size === 0) return artifacts;
  const left = artifacts.filter((artifact) => !shownUnderMessages.has(draftKey(artifact)));
  return left.length === artifacts.length ? artifacts : left;
}

/**
 * Places each draft in the main chat's entries as its own item: before the first entry made
 * after it, or right after `anchorOf(draft)` when its time is unknown.
 */
export function mergeDraftEntries<
  E extends { readonly id: string; readonly createdAt: string },
  D extends { readonly key: string; readonly at: number | undefined },
>(
  entries: ReadonlyArray<E>,
  drafts: ReadonlyArray<D>,
  toEntry: (draft: D) => E,
  options: { readonly anchorOf?: (draft: D) => string | null } = {},
): ReadonlyArray<E> {
  if (drafts.length === 0) return entries;
  const merged = [...entries];
  for (const draft of drafts.toSorted((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity))) {
    const entry = toEntry(draft);
    let at = merged.length;
    if (draft.at !== undefined) {
      const later = merged.findIndex((item) => Date.parse(item.createdAt) > (draft.at ?? 0));
      if (later !== -1) at = later;
    } else {
      const anchor = options.anchorOf?.(draft);
      const index = anchor ? merged.findIndex((item) => item.id === anchor) : -1;
      if (index !== -1) at = index + 1;
    }
    merged.splice(at, 0, entry);
  }
  return merged;
}

export interface WorkerDraft extends ThreadDraft {
  readonly threadId: string;
}

/**
 * The workers' drafts from both sources, once each: the server's tracked drafts and the
 * drafts the loaded tool calls show. A draft in both keeps the earlier time and any fields.
 */
export function mergeWorkerDrafts(
  fromItems: ReadonlyArray<WorkerDraft>,
  tracked: ReadonlyArray<WorkerDraft>,
): ReadonlyArray<WorkerDraft> {
  const byKey = new Map<string, WorkerDraft>();
  for (const draft of [...tracked, ...fromItems]) {
    const seen = byKey.get(draft.key);
    if (seen === undefined) {
      byKey.set(draft.key, draft);
      continue;
    }
    const at =
      seen.at === undefined
        ? draft.at
        : draft.at === undefined
          ? seen.at
          : Math.min(seen.at, draft.at);
    byKey.set(draft.key, { ...seen, at, fields: seen.fields ?? draft.fields });
  }
  return [...byKey.values()];
}

/** The id of a worker's draft shown as its own item in the main chat. */
export const workerDraftEntryId = (key: string) => `worker-draft:${key}`;

/**
 * Whether a timeline row is a worker's draft placed in the main chat. The desktop timeline
 * shows only message rows, and these, so a draft never hides behind a tool call.
 */
export const isWorkerDraftRow = (row: { readonly kind: string; readonly id: string }) =>
  row.kind === "email-draft" && row.id.startsWith("worker-draft:");
