import { describe, expect, it } from "vite-plus/test";

import {
  isWorkerCalendarRow,
  workerCalendarEntryId,
  workerCalendarUpdates,
} from "./mainChatCalendarUpdates.logic";
import { mergeDraftEntries } from "./mainChatDrafts.logic";

describe("worker calendar changes in the main chat", () => {
  it("takes each held change once, oldest first, skipping ones without a thread", () => {
    expect(
      workerCalendarUpdates([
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
    const updates = workerCalendarUpdates([
      { id: "x", originThreadId: "t1", createdAt: "2026-12-22T10:30:00Z" },
    ]);
    const merged = mergeDraftEntries(entries, updates, (update) => ({
      id: workerCalendarEntryId(update.key),
      createdAt: "",
    }));
    expect(merged.map((entry) => entry.id)).toEqual(["m1", "worker-calendar:x", "m2"]);
    expect(isWorkerCalendarRow({ kind: "calendar-update", id: "worker-calendar:x" })).toBe(true);
    expect(isWorkerCalendarRow({ kind: "calendar-update", id: "calendar-update:item" })).toBe(
      false,
    );
  });
});
