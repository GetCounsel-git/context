import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  collectQuietRunGroups,
  isUserScheduleQuietRun,
  quietRunName,
  userScheduleQuietRunGroup,
} from "./quietRuns.logic";

let position = 0;
function row(item: Record<string, unknown>): OrchestrationV2ProjectedTurnItem {
  position += 1;
  return {
    position,
    visibility: "local",
    sourceThreadId: "context-coordinator",
    sourceItemId: item.id,
    item: { status: "completed", ...item },
  } as unknown as OrchestrationV2ProjectedTurnItem;
}

const wake = (id: string, runId: string, at: string, extra: Record<string, unknown> = {}) =>
  row({
    id,
    runId,
    type: "user_message",
    createdBy: "agent",
    createdAt: at,
    text: "wake",
    ...extra,
  });
const userSays = (id: string, runId: string, at: string) =>
  row({ id, runId, type: "user_message", createdBy: "user", createdAt: at, text: "hi" });
const note = (id: string, runId: string, text: string) =>
  row({ id, runId, type: "assistant_message", text, streaming: false });
const send = (id: string, runId: string) =>
  row({
    id,
    runId,
    type: "dynamic_tool",
    toolName: "mcp__context_messaging__send_message",
    input: { text: "hello" },
    output: { delivered: true, channel: "desktop", ref: "desktop:1" },
  });

const createdAt = (r: OrchestrationV2ProjectedTurnItem) =>
  String((r.item as unknown as { createdAt?: string }).createdAt ?? "2026-12-21T20:00:00.000Z");
const done = (...runIds: string[]) =>
  runIds.map((runId) => ({ runId, status: "completed" as const })) as never;

describe("collectQuietRunGroups", () => {
  it("groups back-to-back quiet runs at the latest one", () => {
    const items = [
      wake("w1", "r1", "2026-12-21T20:52:00.000Z", { scheduledTaskId: "s1" }),
      note("n1", "r1", "Checked in, nothing to report."),
      wake("w2", "r2", "2026-12-21T21:10:00.000Z", { senderThreadId: "t1" }),
      note("n2", "r2", "Noted the **thread** result."),
    ];
    const groups = collectQuietRunGroups({ items, attempts: done("r1", "r2"), createdAt });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ anchorItemId: "w2", at: "2026-12-21T21:10:00.000Z" });
    expect(
      groups[0]!.runs.map((run) => [run.source, run.scheduledTaskId, run.senderThreadId]),
    ).toEqual([
      ["schedule", "s1", null],
      ["thread", null, "t1"],
    ]);
  });

  it("starts a new group after something the user saw", () => {
    const items = [
      wake("w1", "r1", "2026-12-21T20:00:00.000Z"),
      note("n1", "r1", "quiet"),
      userSays("u1", "r2", "2026-12-21T20:05:00.000Z"),
      send("s2", "r2"),
      wake("w3", "r3", "2026-12-21T20:10:00.000Z"),
      note("n3", "r3", "quiet again"),
    ];
    const groups = collectQuietRunGroups({ items, attempts: done("r1", "r2", "r3"), createdAt });
    expect(groups.map((group) => group.anchorItemId)).toEqual(["w1", "w3"]);
  });

  it("leaves out runs that spoke, the user started, or are still going", () => {
    const items = [
      wake("w1", "r1", "2026-12-21T20:00:00.000Z"),
      send("s1", "r1"),
      userSays("u2", "r2", "2026-12-21T20:01:00.000Z"),
      note("n2", "r2", "thinking"),
      wake("w3", "r3", "2026-12-21T20:02:00.000Z"),
      note("n3", "r3", "working"),
    ];
    const groups = collectQuietRunGroups({
      items,
      attempts: [...done("r1", "r2"), { runId: "r3", status: "running" }] as never,
      createdAt,
    });
    expect(groups).toEqual([]);
  });

  it("without attempt data, counts a run as finished once it closed with a note", () => {
    const items = [
      wake("w1", "r1", "2026-12-21T20:00:00.000Z"),
      wake("w2", "r2", "2026-12-21T20:01:00.000Z"),
      note("n2", "r2", "done"),
    ];
    const groups = collectQuietRunGroups({ items, createdAt });
    expect(groups.flatMap((group) => group.runs.map((run) => run.runId))).toEqual(["r2"]);
  });

  it("names a run by its schedule, its schedule's thread, or the sending thread", () => {
    const tasks = [
      {
        id: "scheduled-task:context-proactivity-blind-spots",
        title: "Scout - Blind spots",
        threadId: "t-scout",
      },
      { id: "s-mine", title: "Weekly invoices", threadId: null },
    ];
    expect(quietRunName({ scheduledTaskId: null, senderThreadId: "t-scout" }, tasks, null)).toEqual(
      {
        kind: "built-in",
        routine: "check-in",
      },
    );
    expect(quietRunName({ scheduledTaskId: "s-mine", senderThreadId: null }, tasks, null)).toEqual({
      kind: "title",
      title: "Weekly invoices",
    });
    expect(
      quietRunName({ scheduledTaskId: null, senderThreadId: "t-x" }, tasks, "Research"),
    ).toEqual({
      kind: "title",
      title: "Research",
    });
    expect(
      quietRunName({ scheduledTaskId: null, senderThreadId: "t-other" }, [], "Scout - Blind spots"),
    ).toEqual({ kind: "built-in", routine: "check-in" });
    expect(quietRunName({ scheduledTaskId: null, senderThreadId: null }, tasks, null)).toBeNull();
  });
});

describe("user schedule quiet runs", () => {
  const tasks = [
    {
      id: "scheduled-task:context-proactivity-blind-spots",
      title: "Scout - Blind spots",
      threadId: "t-scout",
    },
    {
      id: "scheduled-task:context-proactivity-daily",
      title: "Scout - Morning Brief",
      threadId: null,
    },
    { id: "s-mine", title: "Weekly invoices", threadId: "t-invoices" },
  ];
  const run = (
    id: string,
    over: { scheduledTaskId?: string | null; senderThreadId?: string | null },
  ) => ({
    runId: id,
    anchorItemId: `a-${id}`,
    at: `2026-12-22T10:0${id.length}:00.000Z`,
    source: "thread" as const,
    scheduledTaskId: over.scheduledTaskId ?? null,
    senderThreadId: over.senderThreadId ?? null,
  });

  it("keeps only the user's own schedules", () => {
    expect(isUserScheduleQuietRun({ scheduledTaskId: "s-mine", senderThreadId: null }, tasks)).toBe(
      true,
    );
    expect(
      isUserScheduleQuietRun({ scheduledTaskId: null, senderThreadId: "t-invoices" }, tasks),
    ).toBe(true);
    // Built-in routines, by id or by their thread.
    expect(
      isUserScheduleQuietRun({ scheduledTaskId: null, senderThreadId: "t-scout" }, tasks),
    ).toBe(false);
    expect(
      isUserScheduleQuietRun(
        { scheduledTaskId: "scheduled-task:context-proactivity-daily", senderThreadId: null },
        tasks,
      ),
    ).toBe(false);
    // A side chat's hand-back or any other wake matches no schedule.
    expect(
      isUserScheduleQuietRun({ scheduledTaskId: null, senderThreadId: "t-side-chat" }, tasks),
    ).toBe(false);
    expect(isUserScheduleQuietRun({ scheduledTaskId: null, senderThreadId: null }, tasks)).toBe(
      false,
    );
  });

  it("drops a group with no user schedules and trims mixed ones", () => {
    const hidden = {
      id: "g1",
      anchorItemId: "a-1",
      at: "x",
      runs: [run("1", { senderThreadId: "t-scout" })],
    };
    expect(userScheduleQuietRunGroup(hidden, tasks)).toBeNull();
    const mine = run("22", { scheduledTaskId: "s-mine" });
    const mixed = {
      id: "g2",
      anchorItemId: "a-3",
      at: "y",
      runs: [mine, run("333", { senderThreadId: "t-side-chat" })],
    };
    expect(userScheduleQuietRunGroup(mixed, tasks)).toEqual({
      ...mixed,
      at: mine.at,
      runs: [mine],
    });
  });
});
