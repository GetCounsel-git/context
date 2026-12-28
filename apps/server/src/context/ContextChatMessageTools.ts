/**
 * The agent's Slack and Teams tools (desktop only): propose, list and withdraw. Every message is
 * held as a card the user edits and sends; nothing is posted until they do. The store is
 * ContextChatMessages.ts; posting is ContextChatMessageActions.ts.
 */
import {
  ChatMessageKind,
  ChatMessagePlatform,
  type ChatMessagePerson,
  type ChatMessageView,
} from "@t3tools/contracts/chatMessage";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  chatMessageProblems,
  initializeChatMessageTable,
  insertChatMessage,
  listChatMessages,
  readChatMessage,
  transitionChatMessage,
  type ChatMessageProposal,
} from "./ContextChatMessages.ts";
import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

const LIST_LIMIT = 50;

const ProposalView = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  note: Schema.String,
});

const PersonInput = Schema.Struct({
  id: Schema.String.annotate({ description: "Slack user id (U…) or Teams (AAD) user id." }),
  name: Schema.String.annotate({ description: "Display name." }),
  external: Schema.optional(Schema.Boolean).annotate({
    description: "True when this person is outside the user's firm.",
  }),
});

const ProposeParameters = Schema.Struct({
  platform: ChatMessagePlatform.annotate({ description: "'slack' or 'teams'." }),
  workspace: Schema.optional(Schema.String).annotate({
    description: "Slack workspace or Teams organisation name, for the card.",
  }),
  kind: ChatMessageKind.annotate({
    description:
      "'channel' post, 'dm' to one person, 'group_dm' (Slack group DM or Teams group chat), or 'thread_reply'.",
  }),
  destination: Schema.Struct({
    id: Schema.String.annotate({ description: "Channel, DM or chat id." }),
    name: Schema.String.annotate({
      description: "What the user knows it by: a channel name like acme-deal, or the person.",
    }),
    teamId: Schema.optional(Schema.String).annotate({
      description: "Teams channel posts and replies: the owning team's id.",
    }),
    threadId: Schema.optional(Schema.String).annotate({
      description: "Thread replies: the parent message's ts (Slack) or id (Teams).",
    }),
    threadExcerpt: Schema.optional(Schema.String).annotate({
      description: "Thread replies: a short excerpt of the message being replied to.",
    }),
    isPrivate: Schema.optional(Schema.Boolean),
    isExternal: Schema.optional(Schema.Boolean).annotate({
      description: "True for a channel shared with another organisation.",
    }),
    people: Schema.optional(Schema.Array(PersonInput)).annotate({
      description: "DM or group members besides the user.",
    }),
  }),
  text: Schema.String.check(Schema.isNonEmpty()).annotate({ description: "The message." }),
  alsoPostToChannel: Schema.optional(Schema.Boolean).annotate({
    description: "Slack thread replies only: also post the reply to the channel.",
  }),
  mentions: Schema.optional(Schema.Array(PersonInput)),
});

const ProposeTool = Tool.make("chat_message_propose", {
  description: [
    "Propose a Slack or Microsoft Teams message: a channel post, a DM or group message, or a reply in a thread. Use this instead of any Slack or Teams connector's send, post or reply tool: those are switched off on desktop.",
    "The message is held as a card the user reads, edits and sends; nothing is posted until they do, so say it is ready for them to send, never that it was sent.",
    "First look the destination up with the connector so destination.id is real: a Slack channel or DM id (C…, D…, G…), or for Teams a channel id plus its teamId, or a chat id for a DM or group chat. For a thread reply also pass destination.threadId (Slack ts or Teams message id) and a short threadExcerpt of the message being answered.",
    "For Slack, write text in Slack mrkdwn and mention people as <@USERID>; list them in `mentions` with their names. For Teams, write plain text; people in `mentions` are @mentioned at the end.",
  ].join(" "),
  parameters: ProposeParameters,
  success: ProposalView,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Propose a Slack or Teams message")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ListTool = Tool.make("chat_message_list", {
  description: `List the Slack and Teams messages this thread proposed, oldest first (up to ${LIST_LIMIT}), with their status: pending (waiting for the user), sent, discarded or failed.`,
  success: Schema.Struct({ messages: Schema.Array(ProposalView) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List proposed Slack and Teams messages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WithdrawTool = Tool.make("chat_message_withdraw", {
  description:
    "Withdraw a Slack or Teams message you proposed that the user has not sent yet, for example when it is no longer needed. Nothing is posted.",
  parameters: Schema.Struct({ id: Schema.String.check(Schema.isNonEmpty()) }),
  success: Schema.Struct({ withdrawn: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Withdraw a proposed Slack or Teams message")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ContextChatMessageToolkit = Toolkit.make(ProposeTool, ListTool, WithdrawTool);

const failWith = (
  code: "capability_denied" | "invalid_request" | "orchestration_error",
  message: string,
) => Effect.fail(new OrchestratorMcpFailure({ code, message }));

const sqlFailure = () =>
  failWith("orchestration_error", "Could not read or write proposed Slack or Teams messages.");

/** Every handler re-checks the mode and the caller, so a mis-registered tool still cannot run. */
const requireDesktopThread = Effect.gen(function* () {
  if (!IS_LOCAL_CONTEXT_MODE) {
    return yield* failWith(
      "capability_denied",
      "Proposed Slack and Teams messages are desktop-only.",
    );
  }
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* failWith(
      "capability_denied",
      "Only a Context thread can propose Slack or Teams messages.",
    );
  }
  yield* initializeChatMessageTable(yield* SqlClient.SqlClient).pipe(Effect.catch(sqlFailure));
  return scope.thread.threadId;
});

const PENDING_NOTE =
  "Held as a card for the user to review and send. Nothing has been posted; say it is ready for them to send.";

const toProposalView = (view: ChatMessageView): typeof ProposalView.Type => ({
  id: view.id,
  status: view.status,
  note:
    view.status === "pending"
      ? PENDING_NOTE
      : view.status === "sent"
        ? "Sent by the user."
        : (view.error ?? view.status),
});

const toPerson = (person: typeof PersonInput.Type): ChatMessagePerson => ({
  id: person.id.trim(),
  name: person.name.trim(),
  external: person.external === true,
});

/** The tool input as a stored proposal; exported for tests. */
export function chatProposalFromInput(
  input: typeof ProposeParameters.Type,
  originThreadId: string | null,
): ChatMessageProposal {
  const { destination } = input;
  return {
    platform: input.platform,
    workspace: input.workspace?.trim() ?? "",
    kind: input.kind,
    destination: {
      id: destination.id.trim(),
      name: destination.name.trim(),
      teamId: destination.teamId?.trim() || null,
      threadId: destination.threadId?.trim() || null,
      threadExcerpt: destination.threadExcerpt?.trim() || null,
      isPrivate: destination.isPrivate === true,
      isExternal: destination.isExternal === true,
      people: (destination.people ?? []).map(toPerson),
    },
    fields: { text: input.text, broadcast: input.alsoPostToChannel === true },
    mentions: (input.mentions ?? []).map(toPerson),
    originThreadId,
  };
}

export const layer = McpToolAccess.toLayer(ContextChatMessageToolkit, {
  chat_message_propose: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const originThreadId = yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const proposal = chatProposalFromInput(input, originThreadId);
      const problems = chatMessageProblems(proposal);
      if (problems.length > 0) return yield* failWith("invalid_request", problems.join(" "));
      // Always held: unlike calendar changes, no message is posted without the user's send.
      const view = yield* insertChatMessage(sql, proposal).pipe(Effect.catch(sqlFailure));
      return toProposalView(view);
    }),
  ),
  chat_message_list: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const originThreadId = yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const views = yield* listChatMessages(sql, [originThreadId]).pipe(Effect.catch(sqlFailure));
      return { messages: views.slice(-LIST_LIMIT).map(toProposalView) };
    }),
  ),
  chat_message_withdraw: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const originThreadId = yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const view = yield* readChatMessage(sql, input.id).pipe(Effect.catch(sqlFailure));
      if (view === null || view.originThreadId !== originThreadId) return { withdrawn: false };
      const withdrawn = yield* transitionChatMessage(sql, input.id, ["pending"], "discarded", {
        error: "Withdrawn by the agent.",
      }).pipe(Effect.catch(sqlFailure));
      return { withdrawn };
    }),
  ),
});
