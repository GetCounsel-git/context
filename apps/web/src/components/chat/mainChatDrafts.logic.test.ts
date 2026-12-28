import { describe, expect, it } from "vite-plus/test";

import {
  draftsNotShownElsewhere,
  isWorkerDraftRow,
  mergeDraftEntries,
  workerDraftEntryId,
  mergeWorkerDrafts,
  threadDraftsFromItems,
  type DraftToolCall,
} from "./mainChatDrafts.logic";

const gmailCreate = (id: string, at: number): DraftToolCall => ({
  type: "dynamic_tool",
  status: "completed",
  toolName: "mcp__claude_ai_Gmail__create_draft",
  input: { to: ["bob@example.com"], subject: "Test email", body: "Hi" },
  output: { id },
  at,
});

describe("threadDraftsFromItems", () => {
  it("finds connector drafts and registered drafts, each once", () => {
    const drafts = threadDraftsFromItems([
      { type: "user_message", status: "completed", at: 1 },
      gmailCreate("r1", 2),
      {
        type: "dynamic_tool",
        status: "completed",
        toolName: "mcp__context__email_draft_register",
        input: { provider: "gmail", account: "alice@example.com", draftId: "r1" },
        output: {},
        at: 3,
      },
      {
        type: "dynamic_tool",
        status: "completed",
        toolName: "mcp__context__email_draft_register",
        input: { provider: "outlook", account: "", draftId: "AAMk" },
        output: {},
        at: 4,
      },
    ]);
    expect(drafts.map((draft) => [draft.key, draft.at])).toEqual([
      ["gmail:r1", 2],
      ["outlook:AAMk", 4],
    ]);
    expect(drafts[0]?.fields?.subject).toBe("Test email");
  });

  it("skips calls that failed, are still running, or made no draft", () => {
    expect(
      threadDraftsFromItems([
        { ...gmailCreate("r1", 1), status: "failed" },
        { ...gmailCreate("r2", 2), status: "inProgress" },
        { ...gmailCreate("r3", 3), output: { error: "nope" } },
        { ...gmailCreate("r4", 4), toolName: "mcp__claude_ai_Gmail__list_drafts" },
      ]),
    ).toEqual([]);
  });
});

describe("draftsNotShownElsewhere", () => {
  it("drops a relayed reply's draft already shown under its message", () => {
    const relayed = [
      { provider: "gmail", draftId: "r1" },
      { provider: "gmail", draftId: "r9" },
    ];
    expect(draftsNotShownElsewhere(relayed, new Set(["gmail:r1"]))).toEqual([
      { provider: "gmail", draftId: "r9" },
    ]);
    expect(draftsNotShownElsewhere(relayed, new Set())).toBe(relayed);
  });
});

describe("mergeDraftEntries", () => {
  const at = (minute: number) => Date.UTC(2026, 11, 21, 20, minute);
  const entry = (id: string, minute: number) => ({
    id,
    createdAt: new Date(at(minute)).toISOString(),
  });
  const toEntry = (draft: { key: string; at: number | undefined }) => ({
    id: `draft:${draft.key}`,
    createdAt: new Date(draft.at ?? 0).toISOString(),
  });
  const chat = [entry("ask", 0), entry("reply", 5), entry("next", 10)];

  it("adds each draft as its own item at the time it was made", () => {
    const merged = mergeDraftEntries(
      chat,
      [
        { key: "gmail:late", at: at(12) },
        { key: "gmail:r1", at: at(7) },
      ],
      toEntry,
    );
    expect(merged.map((item) => item.id)).toEqual([
      "ask",
      "reply",
      "draft:gmail:r1",
      "next",
      "draft:gmail:late",
    ]);
  });

  it("anchors drafts with no time", () => {
    const merged = mergeDraftEntries(chat, [{ key: "gmail:untimed", at: undefined }], toEntry, {
      anchorOf: () => "ask",
    });
    expect(merged.map((item) => item.id)).toEqual(["ask", "draft:gmail:untimed", "reply", "next"]);
    expect(mergeDraftEntries(chat, [], toEntry)).toBe(chat);
  });
});

describe("mergeWorkerDrafts", () => {
  it("joins tracked drafts and tool-call drafts, once each", () => {
    const tracked = [
      { key: "gmail:r1", provider: "gmail", draftId: "r1", fields: null, at: 200, threadId: "t" },
      { key: "gmail:r2", provider: "gmail", draftId: "r2", fields: null, at: 300, threadId: "t" },
    ] as const;
    const fields = { to: ["bob@example.com"], cc: [], bcc: [], subject: "Hi", body: "Hello" };
    const merged = mergeWorkerDrafts(
      [{ key: "gmail:r1", provider: "gmail", draftId: "r1", fields, at: 150, threadId: "t" }],
      tracked,
    );
    expect(merged.map((draft) => [draft.key, draft.at, draft.fields?.subject])).toEqual([
      ["gmail:r1", 150, "Hi"],
      ["gmail:r2", 300, undefined],
    ]);
  });
});

describe("isWorkerDraftRow", () => {
  it("lets only a side chat's draft placed in the main chat through the desktop timeline", () => {
    expect(isWorkerDraftRow({ kind: "email-draft", id: workerDraftEntryId("gmail:r1") })).toBe(
      true,
    );
    expect(isWorkerDraftRow({ kind: "email-draft", id: "email-draft:item-1" })).toBe(false);
    expect(isWorkerDraftRow({ kind: "work", id: workerDraftEntryId("gmail:r1") })).toBe(false);
  });
});
