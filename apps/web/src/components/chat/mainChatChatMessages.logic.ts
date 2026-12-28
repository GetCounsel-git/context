/**
 * The held Slack and Teams messages the main chat shows. Like email drafts (mainChatDrafts.logic.ts),
 * each message a worker proposed is its own item in the main chat at the time it was proposed.
 * The server holds every proposal, so its list is the one source; a thread's own tool calls only place cards inside that thread.
 */
export interface WorkerChatMessage {
  /** The proposal's id, which is also its dedupe key. */
  readonly key: string;
  readonly threadId: string;
  /** When it was proposed, in epoch ms; undefined when unknown. */
  readonly at: number | undefined;
}

/** The id of a worker's Slack or Teams message shown as its own item in the main chat. */
export const workerChatMessageEntryId = (id: string) => `worker-chat-message:${id}`;

/** Whether a timeline row is a worker's Slack or Teams message placed in the main chat. */
export const isWorkerChatMessageRow = (row: { readonly kind: string; readonly id: string }) =>
  row.kind === "chat-message" && row.id.startsWith("worker-chat-message:");

/** The server's proposals for the main chat's workers, as items to place, oldest first. */
export function workerChatMessages(
  messages: ReadonlyArray<{
    readonly id: string;
    readonly originThreadId: string | null;
    readonly createdAt: string;
  }>,
): WorkerChatMessage[] {
  const seen = new Set<string>();
  const items: WorkerChatMessage[] = [];
  for (const message of messages) {
    if (message.originThreadId === null || seen.has(message.id)) continue;
    seen.add(message.id);
    const at = Date.parse(message.createdAt);
    items.push({
      key: message.id,
      threadId: message.originThreadId,
      at: Number.isNaN(at) ? undefined : at,
    });
  }
  return items.toSorted((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
}
