import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems } from "./session-logic";

const timestamp = DateTime.makeUnsafe("2026-09-04T12:00:00.000Z");
const base = {
  threadId: ThreadId.make("side-chat"),
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  status: "completed" as const,
  title: null,
  startedAt: timestamp,
  completedAt: timestamp,
  updatedAt: timestamp,
};
const row = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
  position: 0,
  visibility: "local",
  sourceThreadId: item.threadId,
  sourceItemId: item.id,
  item,
});
const user = (id: string, text: string, createdBy: "user" | "agent", ordinal: number) =>
  row({
    ...base,
    id: TurnItemId.make(id),
    ordinal,
    type: "user_message",
    messageId: MessageId.make(id),
    inputIntent: "steer",
    text,
    createdBy,
    creationSource: createdBy === "agent" ? "mcp" : "web",
    attachments: [],
  });
const assistant = (id: string, text: string, ordinal: number) =>
  row({
    ...base,
    id: TurnItemId.make(id),
    ordinal,
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming: false,
  });

describe("a side chat in the desktop app", () => {
  const entries = (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>, sideChat: boolean) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      desktop: true,
      sideChat,
      visibleTurnItems: items,
      optimisticMessages: [],
    });
  const texts = (list: ReturnType<typeof entries>) =>
    list.flatMap((entry) => (entry.kind === "message" ? [entry.message.text] : []));

  it("shows the user's messages and the agent's reply, not the brief the Coordinator sent", () => {
    const list = entries(
      [
        user("brief", "You are a thread the Context orchestrator opened", "agent", 1),
        assistant("answer", "19 × 21 = 399.", 2),
        user("followup", "now multiply that by 3", "user", 3),
        assistant("answer-2", "1197.", 4),
      ],
      true,
    );
    expect(texts(list)).toEqual(["19 × 21 = 399.", "now multiply that by 3", "1197."]);
  });

  it("does not let the Coordinator's chat show assistant text", () => {
    const list = entries(
      [user("hello", "hi", "user", 1), assistant("reply", "plain assistant text", 2)],
      false,
    );
    expect(texts(list)).toEqual(["hi"]);
  });
});
