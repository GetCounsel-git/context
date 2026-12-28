import { describe, expect, it } from "vite-plus/test";

import {
  isWorkerChatMessageRow,
  workerChatMessageEntryId,
  workerChatMessages,
} from "./mainChatChatMessages.logic";
import { mergeDraftEntries } from "./mainChatDrafts.logic";

describe("worker Slack and Teams messages in the main chat", () => {
  it("takes each held change once, oldest first, skipping ones without a thread", () => {
    expect(
      workerChatMessages([
        { id: "b", originThreadId: "t1", createdAt: "2026-12-22T10:05:00Z" },
        { id: "a", originThreadId: "t1", createdAt: "2026-12-22T10:00:00Z" },
        { id: "a", originThreadId: "t1", createdAt: "2026-12-22T10:00:00Z" },
        { id: "c", originThreadId: null, createdAt: "2026-12-22T10:01:00Z" },
      ]).map((update) => update.key),
    ).toEqual(["a", "b"]);
  });

  it("places a change by its time", () => {
    const entries = [
      { id: "m1", createdAt: "2026-12-22T10:00:00Z" },
      { id: "m2", createdAt: "2026-12-22T11:00:00Z" },
    ];
    const updates = workerChatMessages([
      { id: "x", originThreadId: "t1", createdAt: "2026-12-22T10:30:00Z" },
    ]);
    const merged = mergeDraftEntries(entries, updates, (update) => ({
      id: workerChatMessageEntryId(update.key),
      createdAt: "",
    }));
    expect(merged.map((entry) => entry.id)).toEqual(["m1", "worker-chat-message:x", "m2"]);
    expect(isWorkerChatMessageRow({ kind: "chat-message", id: "worker-chat-message:x" })).toBe(
      true,
    );
    expect(isWorkerChatMessageRow({ kind: "chat-message", id: "chat-message:item" })).toBe(false);
  });
});
