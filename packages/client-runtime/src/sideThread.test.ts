import { NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  messageThreadWorkers,
  resolveSideThreadOpenTarget,
  sideThreadKindOf,
  sideThreadOpenIntentOf,
} from "./sideThread.ts";

const parentThreadId = ThreadId.make("parent");
const lineage = (
  overrides: Partial<{
    parentThreadId: ThreadId | null;
    relationshipToParent: "fork" | "subagent" | null;
    sideChat: boolean;
  }>,
) => ({
  lineage: {
    rootThreadId: parentThreadId,
    parentThreadId,
    relationshipToParent: null,
    forkedFrom: null,
    ...overrides,
  },
});

describe("sideThreadKindOf", () => {
  it.each([
    ["a side chat", lineage({ relationshipToParent: "fork", sideChat: true }), "side-chat"],
    ["an app subagent", { ...lineage({ relationshipToParent: "subagent" }) }, "subagent"],
    [
      "a provider's own subagent",
      { ...lineage({ relationshipToParent: "subagent" }), creationSource: "provider" as const },
      "provider-subagent",
    ],
    ["a fork", lineage({ relationshipToParent: "fork" }), null],
  ])("classifies %s", (_name, thread, kind) => {
    expect(sideThreadKindOf(thread as Parameters<typeof sideThreadKindOf>[0])).toBe(kind);
  });
});

describe("resolveSideThreadOpenTarget", () => {
  it.each([
    // preference, intent, panelAvailable, target
    ["panel", "primary", true, "panel"],
    ["panel", "alternate", true, "main"],
    // The context menu names a place, whatever the preference.
    ["panel", "main", true, "main"],
    // With no panel to open in, every way of asking lands on the main view.
    ["panel", "primary", false, "main"],
  ] as const)(
    "prefers %s, asked %s, panel %s: opens in %s",
    (preference, intent, panelAvailable, target) => {
      expect(resolveSideThreadOpenTarget({ preference, intent, panelAvailable })).toBe(target);
    },
  );
});

describe("sideThreadOpenIntentOf", () => {
  const plain = { metaKey: false, ctrlKey: false, button: 0 };

  it("takes the platform's modifier and the middle button as the other place", () => {
    expect(sideThreadOpenIntentOf(plain, true)).toBe("primary");
    expect(sideThreadOpenIntentOf({ ...plain, metaKey: true }, true)).toBe("alternate");
    expect(sideThreadOpenIntentOf({ ...plain, ctrlKey: true }, false)).toBe("alternate");
    expect(sideThreadOpenIntentOf({ ...plain, button: 1 }, false)).toBe("alternate");
    // A key press has no button.
    expect(sideThreadOpenIntentOf({ metaKey: true, ctrlKey: false }, true)).toBe("alternate");
  });
});

describe("messageThreadWorkers", () => {
  const at = DateTime.makeUnsafe("2026-06-20T00:00:02.000Z");
  const itemBase = (id: string, run: string) => ({
    id: TurnItemId.make(id),
    threadId: parentThreadId,
    runId: RunId.make(run),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    startedAt: at,
    updatedAt: at,
  });
  const worker = (status: "running" | "completed"): OrchestrationV2ProjectedTurnItem => ({
    position: 0,
    visibility: "local",
    sourceThreadId: parentThreadId,
    sourceItemId: TurnItemId.make("item-worker"),
    item: {
      ...itemBase("item-worker", "run-1"),
      status,
      title: "Redesign the sidebar",
      completedAt: status === "completed" ? at : null,
      type: "subagent",
      subagentId: NodeId.make("worker"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("thread-worker"),
      prompt: "Redesign the sidebar",
      result: null,
    },
  });

  it("counts a worker whose first task finished while its thread runs more work", () => {
    const rows = [worker("completed")];
    expect(messageThreadWorkers(rows, [], new Map()).active).toHaveLength(0);
    const running = messageThreadWorkers(rows, [], new Map(), new Map([["thread-worker", null]]));
    expect(running.active.map((entry) => entry.child)).toEqual(["thread-worker"]);
    expect(running.recent).toHaveLength(0);
  });

  it("counts a running worker linked to a message that already has an answer", () => {
    // The Coordinator answered the request, then sent the worker more work in its own thread.
    const answered = {
      rootId: "request",
      latestId: "on-it",
      laterReplyTimes: [],
      replies: new Set(["on-it"]),
      followUps: new Set<string>(),
      reactions: new Set<string>(),
      workers: new Set<string>(),
      delegated: true,
      awaitingReply: false,
      working: false,
    };
    const roster = messageThreadWorkers(
      [worker("completed")],
      [],
      new Map(),
      new Map([["thread-worker", null]]),
      new Map([["thread-worker", answered]]),
    );
    expect(roster.active.map((entry) => [entry.child, entry.rootId])).toEqual([
      ["thread-worker", "request"],
    ]);
  });

  it("still counts a worker on its first task", () => {
    expect(messageThreadWorkers([worker("running")], [], new Map()).active).toHaveLength(1);
  });
});
