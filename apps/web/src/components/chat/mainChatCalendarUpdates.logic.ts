/**
 * The held calendar changes the main chat shows. Like email drafts (mainChatDrafts.logic.ts),
 * each change a worker proposed is its own item in the main chat at the time it was proposed. The server holds every proposal,
 * so its list is the one source; a thread's own tool calls only place cards inside that thread.
 */
export interface WorkerCalendarUpdate {
  /** The proposal's id, which is also its dedupe key. */
  readonly key: string;
  readonly threadId: string;
  /** When it was proposed, in epoch ms; undefined when unknown. */
  readonly at: number | undefined;
}

/** The id of a worker's calendar change shown as its own item in the main chat. */
export const workerCalendarEntryId = (id: string) => `worker-calendar:${id}`;

/** Whether a timeline row is a worker's calendar change placed in the main chat. */
export const isWorkerCalendarRow = (row: { readonly kind: string; readonly id: string }) =>
  row.kind === "calendar-update" && row.id.startsWith("worker-calendar:");

/** The server's proposals for the main chat's workers, as items to place, oldest first. */
export function workerCalendarUpdates(
  updates: ReadonlyArray<{
    readonly id: string;
    readonly originThreadId: string | null;
    readonly createdAt: string;
  }>,
): WorkerCalendarUpdate[] {
  const seen = new Set<string>();
  const items: WorkerCalendarUpdate[] = [];
  for (const update of updates) {
    if (update.originThreadId === null || seen.has(update.id)) continue;
    seen.add(update.id);
    const at = Date.parse(update.createdAt);
    items.push({
      key: update.id,
      threadId: update.originThreadId,
      at: Number.isNaN(at) ? undefined : at,
    });
  }
  return items.toSorted((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
}
