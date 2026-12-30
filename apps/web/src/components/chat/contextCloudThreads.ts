import type { indexMessageThreads, MessageThread } from "@t3tools/client-runtime/side-thread";

import type { TimelineEntry } from "../../session-logic";

/**
 * Cloud messages have no turn items to be threaded from, so this adds them to the index by what
 * each one answers, under the rules `indexMessageThreads` follows.
 */
export function addCloudThreads(
  index: Pick<
    ReturnType<typeof indexMessageThreads>,
    "roots" | "threadOf" | "answers" | "mainReplies" | "reactions"
  >,
  entries: ReadonlyArray<TimelineEntry>,
) {
  const { roots, threadOf, answers, mainReplies, reactions } = index;
  const start = (rootId: string) => {
    const root: MessageThread = {
      rootId,
      latestId: rootId,
      replies: new Set(),
      laterReplyTimes: [],
      followUps: new Set(),
      workers: new Set(),
      awaitingReply: false,
      working: false,
    };
    roots.set(rootId, root);
    return root;
  };
  for (const entry of entries) {
    if (entry.kind !== "message" || !entry.message.cloud) continue;
    const { id, role, text, updatedAt } = entry.message;
    const answered = entry.message.cloud.answers;
    if (entry.message.cloud.reactions) reactions.set(id, new Set(entry.message.cloud.reactions));
    const existing = answered ? roots.get(threadOf.get(answered) ?? answered) : undefined;
    const root = existing ?? start(id);
    root.latestId = id;
    if (existing) answers.set(id, answered!);
    if (role === "user") {
      root.awaitingReply = true;
      if (!existing) continue;
      root.followUps.add(id);
    } else {
      const at = Date.parse(updatedAt);
      const first = root.replies.size === 0;
      root.replies.add(id);
      if (first) mainReplies.add(id);
      else root.laterReplyTimes.push(at);
      root.awaitingReply = false;
      root.latestReply = { id, text, at, readInMain: first };
    }
    threadOf.set(id, root.rootId);
  }
}
