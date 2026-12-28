import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ChatMessageView } from "@t3tools/contracts/chatMessage";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

// The table and actions only exist in desktop mode, which is read once when the module loads.
vi.hoisted(() => {
  process.env.T3CODE_CONTEXT_MODE = "local";
});

import {
  CHAT_SEND_TOOLS,
  chatSendTool,
  makeContextChatMessageActions,
  postedPermalink,
  teamsArguments,
} from "./ContextChatMessageActions.ts";
import {
  chatMessageProblems,
  insertChatMessage,
  listChatMessages,
  readChatMessage,
  transitionChatMessage,
  updateChatMessageFields,
  type ChatMessageProposal,
} from "./ContextChatMessages.ts";
import { chatProposalFromInput } from "./ContextChatMessageTools.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const proposal = (overrides: Partial<ChatMessageProposal> = {}): ChatMessageProposal => ({
  platform: "slack",
  workspace: "Acme",
  kind: "channel",
  destination: {
    id: "C123",
    name: "acme-deal",
    teamId: null,
    threadId: null,
    threadExcerpt: null,
    isPrivate: false,
    isExternal: false,
    people: [],
  },
  fields: { text: "Hi <@U1>, draft is ready.", broadcast: false },
  mentions: [{ id: "U1", name: "Bob", external: false }],
  originThreadId: "thread-a",
  ...overrides,
});

const toolUse = (name: string, input: unknown) =>
  JSON.stringify({ message: { content: [{ type: "tool_use", name, input }] } });
const toolResult = (text: string, isError = false) =>
  JSON.stringify({
    message: { content: [{ type: "tool_result", is_error: isError, content: [{ text }] }] },
  });

const makeActions = (sql: SqlClient.SqlClient, transcript: string) => {
  const runs: string[][] = [];
  const spawner = {
    spawn: (command: { readonly args: ReadonlyArray<string> }) =>
      Effect.sync(() => {
        runs.push([...command.args]);
        return {
          stdout: Stream.make(new TextEncoder().encode(transcript)),
          exitCode: Effect.succeed(0),
        };
      }),
  } as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"];
  const actions = makeContextChatMessageActions({
    sql,
    spawner,
    fileSystem: { makeDirectory: () => Effect.void } as unknown as FileSystem.FileSystem,
    path: { join: (...parts: string[]) => parts.join("/") } as unknown as Path.Path,
    cacheDir: "/tmp/context-test",
  });
  return { actions, runs };
};

layer("ContextChatMessages store and actions", (it) => {
  it.effect("holds a new message as pending and lists it by its thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertChatMessage(sql, proposal());
      assert.strictEqual(view.status, "pending");
      assert.strictEqual(view.fields.text, "Hi <@U1>, draft is ready.");
      assert.deepStrictEqual(view.mentions, [{ id: "U1", name: "Bob", external: false }]);
      assert.match(view.id, /^[0-9a-f]{32}$/u);
      const listed = yield* listChatMessages(sql, ["thread-a"]);
      assert.isTrue(listed.some((row) => row.id === view.id));
      assert.deepStrictEqual(yield* listChatMessages(sql, ["thread-other"]), []);
    }),
  );

  it.effect("keeps broadcast only for a Slack thread reply", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const channel = yield* insertChatMessage(
        sql,
        proposal({ fields: { text: "x", broadcast: true } }),
      );
      assert.isFalse(channel.fields.broadcast);
      const reply = yield* insertChatMessage(
        sql,
        proposal({
          kind: "thread_reply",
          destination: { ...proposal().destination, threadId: "1700000000.0001" },
          fields: { text: "x", broadcast: true },
        }),
      );
      assert.isTrue(reply.fields.broadcast);
    }),
  );

  it.effect("edits only while pending or failed, and claims a send once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertChatMessage(sql, proposal());
      assert.isTrue(
        yield* updateChatMessageFields(sql, view, { text: "Edited", broadcast: false }),
      );
      assert.strictEqual((yield* readChatMessage(sql, view.id))?.fields.text, "Edited");
      assert.isTrue(yield* transitionChatMessage(sql, view.id, ["pending", "failed"], "sending"));
      assert.isFalse(yield* transitionChatMessage(sql, view.id, ["pending", "failed"], "sending"));
      assert.isFalse(yield* updateChatMessageFields(sql, view, { text: "Late", broadcast: false }));
    }),
  );

  it.effect("never posts on update or discard, only on send", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertChatMessage(sql, proposal());
      const { actions, runs } = makeActions(
        sql,
        [toolUse(CHAT_SEND_TOOLS.slack, { channel_id: "C123" }), toolResult("ok")].join("\n"),
      );
      const updated = yield* actions.run({
        action: "update",
        id: view.id,
        fields: { text: "New words", broadcast: false },
      });
      assert.isTrue(updated.ok);
      const discarded = yield* actions.run({ action: "discard", id: view.id });
      assert.isTrue(discarded.ok && discarded.message.status === "discarded");
      assert.strictEqual(runs.length, 0);
      const refused = yield* actions.run({ action: "send", id: view.id });
      assert.isFalse(refused.ok);
      assert.strictEqual(runs.length, 0);
    }),
  );

  it.effect("sends through exactly one connector tool and records the permalink", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertChatMessage(sql, proposal());
      const { actions, runs } = makeActions(
        sql,
        [
          toolUse(CHAT_SEND_TOOLS.slack, { channel_id: "C123", message: "Hi" }),
          toolResult('{"ok":true,"permalink":"https://acme.slack.com/archives/C123/p1"}'),
        ].join("\n"),
      );
      const sent = yield* actions.run({ action: "send", id: view.id });
      assert.isTrue(sent.ok);
      if (sent.ok) {
        assert.strictEqual(sent.message.status, "sent");
        assert.strictEqual(sent.message.permalink, "https://acme.slack.com/archives/C123/p1");
      }
      assert.strictEqual(runs.length, 1);
      const args = runs[0] ?? [];
      assert.strictEqual(args[args.indexOf("--allowedTools") + 1], CHAT_SEND_TOOLS.slack);
      const again = yield* actions.run({ action: "send", id: view.id });
      assert.isFalse(again.ok);
      assert.strictEqual(runs.length, 1);
    }),
  );

  it.effect("fails, and stays sendable, when the connector posts somewhere else", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertChatMessage(sql, proposal());
      const { actions } = makeActions(
        sql,
        [toolUse(CHAT_SEND_TOOLS.slack, { channel_id: "C999" }), toolResult("ok")].join("\n"),
      );
      const sent = yield* actions.run({ action: "send", id: view.id });
      assert.isFalse(sent.ok);
      const after = yield* readChatMessage(sql, view.id);
      assert.strictEqual(after?.status, "failed");
    }),
  );

  it.effect("reports an unreachable connector when nothing was called", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const view = yield* insertChatMessage(
        sql,
        proposal({
          platform: "teams",
          kind: "dm",
          destination: { ...proposal().destination, id: "19:abc@unq.gbl.spaces", name: "Bob" },
        }),
      );
      const { actions } = makeActions(sql, "");
      const sent = yield* actions.run({ action: "send", id: view.id });
      assert.isFalse(sent.ok);
      if (!sent.ok) assert.match(sent.error, /Teams/u);
    }),
  );
});

const view = (overrides: Partial<ChatMessageView> = {}): ChatMessageView => ({
  id: "m1",
  platform: "teams",
  workspace: "",
  kind: "channel",
  destination: {
    id: "19:chan@thread.tacv2",
    name: "General",
    teamId: "team-1",
    threadId: null,
    threadExcerpt: null,
    isPrivate: false,
    isExternal: false,
    people: [],
  },
  fields: { text: "Hello", broadcast: false },
  mentions: [],
  status: "pending",
  error: null,
  permalink: null,
  originThreadId: "t",
  createdAt: "",
  updatedAt: "",
  ...overrides,
});

it("picks the Teams tool and its exact arguments for each kind", () => {
  assert.strictEqual(chatSendTool(view()), CHAT_SEND_TOOLS.teamsChannel);
  assert.deepStrictEqual(teamsArguments(view()), {
    teamId: "team-1",
    channelId: "19:chan@thread.tacv2",
    body: "Hello",
    bodyType: "text",
  });
  const reply = view({
    kind: "thread_reply",
    destination: { ...view().destination, threadId: "msg-9" },
    mentions: [{ id: "aad-1", name: "Bob", external: false }],
  });
  assert.strictEqual(chatSendTool(reply), CHAT_SEND_TOOLS.teamsReply);
  assert.deepStrictEqual(teamsArguments(reply), {
    teamId: "team-1",
    channelId: "19:chan@thread.tacv2",
    messageId: "msg-9",
    body: "Hello",
    bodyType: "text",
    mentions: [{ id: "aad-1", displayName: "Bob" }],
  });
  const dm = view({
    kind: "dm",
    destination: { ...view().destination, id: "19:x@unq.gbl.spaces" },
  });
  assert.strictEqual(chatSendTool(dm), CHAT_SEND_TOOLS.teamsChat);
  assert.deepStrictEqual(teamsArguments(dm), {
    chatId: "19:x@unq.gbl.spaces",
    body: "Hello",
    bodyType: "text",
  });
});

it("names what a proposal is missing", () => {
  const teamsChannel = view();
  assert.deepStrictEqual(chatMessageProblems(teamsChannel), []);
  assert.isTrue(
    chatMessageProblems({
      ...teamsChannel,
      destination: { ...teamsChannel.destination, teamId: null },
    })
      .join(" ")
      .includes("teamId"),
  );
  assert.isTrue(
    chatMessageProblems({ ...teamsChannel, kind: "thread_reply" })
      .join(" ")
      .includes("threadId"),
  );
  assert.isTrue(
    chatMessageProblems({ ...teamsChannel, fields: { text: "  ", broadcast: false } })
      .join(" ")
      .includes("no text"),
  );
});

it("finds a posted message's web link but not a teams:/// resource", () => {
  assert.strictEqual(
    postedPermalink('{"permalink":"https://x.slack.com/archives/C1/p2"}'),
    "https://x.slack.com/archives/C1/p2",
  );
  assert.strictEqual(postedPermalink('{"uri":"teams:///chats/19:x/messages/1"}'), null);
});

it("turns tool input into a stored proposal", () => {
  const stored = chatProposalFromInput(
    {
      platform: "slack",
      kind: "dm",
      destination: {
        id: " D1 ",
        name: " Bob ",
        people: [{ id: "U1", name: "Bob", external: true }],
      },
      text: "Hi",
      alsoPostToChannel: true,
    },
    "thread-a",
  );
  assert.strictEqual(stored.destination.id, "D1");
  assert.strictEqual(stored.destination.name, "Bob");
  assert.deepStrictEqual(stored.destination.people, [{ id: "U1", name: "Bob", external: true }]);
  assert.strictEqual(stored.workspace, "");
  assert.isTrue(stored.fields.broadcast);
});
