import { describe, expect, it } from "vite-plus/test";

import {
  chatDisplayText,
  chatMessageFromToolCall,
  chatOffersBroadcast,
  chatOutsideReaders,
  chatStoredText,
  chatTargetDetail,
  chatTargetName,
} from "./chatMessage.ts";

const target = (overrides: Record<string, unknown> = {}) => ({
  platform: "slack" as const,
  kind: "channel" as const,
  destination: { name: "acme-deal", isPrivate: false },
  fields: { broadcast: false },
  ...overrides,
});

describe("held Slack and Teams messages", () => {
  it("finds the proposal's id in a finished propose call only", () => {
    const output = { content: '{"id":"m1","status":"pending","note":"Held."}' };
    expect(chatMessageFromToolCall({ toolName: "mcp__t3__chat_message_propose", output })).toEqual({
      id: "m1",
    });
    expect(
      chatMessageFromToolCall({
        toolName: "chat_message_propose",
        output: { id: "m2", kind: "chat-message" },
      }),
    ).toEqual({ id: "m2" });
    expect(chatMessageFromToolCall({ toolName: "chat_message_list", output })).toBeNull();
  });

  it("names the destination as iOS does", () => {
    expect(chatTargetName(target())).toBe("#acme-deal");
    expect(
      chatTargetName(target({ destination: { name: "channel #acme", isPrivate: false } })),
    ).toBe("#acme");
    expect(
      chatTargetName(target({ kind: "dm", destination: { name: "Bob", isPrivate: false } })),
    ).toBe("Bob");
    expect(chatTargetName(target({ platform: "teams" }))).toBe("acme-deal");
    expect(chatTargetName(target({ destination: { name: " ", isPrivate: false } }))).toBe("Slack");
  });

  it("says what kind of message it is", () => {
    expect(chatTargetDetail(target())).toBe("New message");
    expect(chatTargetDetail(target({ destination: { name: "x", isPrivate: true } }))).toBe(
      "Private channel",
    );
    expect(chatTargetDetail(target({ kind: "dm" }))).toBe("Direct message");
    expect(chatTargetDetail(target({ kind: "group_dm" }))).toBe("Group message");
    expect(chatTargetDetail(target({ kind: "thread_reply" }))).toBe("Reply in a thread");
    expect(chatTargetDetail(target({ kind: "thread_reply", fields: { broadcast: true } }))).toBe(
      "Reply in thread and channel",
    );
    expect(
      chatTargetDetail(
        target({ platform: "teams", kind: "thread_reply", fields: { broadcast: true } }),
      ),
    ).toBe("Reply in a thread");
    expect(chatOffersBroadcast({ platform: "slack", kind: "thread_reply" })).toBe(true);
    expect(chatOffersBroadcast({ platform: "teams", kind: "thread_reply" })).toBe(false);
  });

  it("lists who outside the firm will read it", () => {
    expect(
      chatOutsideReaders({
        destination: {
          isExternal: true,
          name: "#shared",
          people: [
            { name: "Ann", external: true },
            { name: "Bo", external: false },
          ],
        },
        mentions: [{ name: "Ann", external: true }],
      }),
    ).toEqual(["#shared", "Ann"]);
  });

  it("shows Slack mentions as names and stores them back as ids", () => {
    const mentions = [
      { id: "U1", name: "Ann" },
      { id: "U2", name: "Ann Lee" },
    ];
    const stored = "Hi <@U2> and <@U1>, see <@U9>.";
    const shown = chatDisplayText(stored, mentions);
    expect(shown).toBe("Hi @Ann Lee and @Ann, see <@U9>.");
    expect(chatStoredText("slack", shown, mentions)).toBe(stored);
    expect(chatStoredText("slack", "email ann@Ann.com", mentions)).toBe("email ann@Ann.com");
    expect(chatStoredText("teams", "Hi @Ann", mentions)).toBe("Hi @Ann");
  });
});
