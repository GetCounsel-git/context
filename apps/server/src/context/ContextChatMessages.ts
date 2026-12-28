/**
 * Desktop-only held Slack and Teams messages: an agent proposes, the whole message is kept here (a
 * pending post has nowhere to live in Slack or Teams), and nothing is posted until the user sends
 * it from the card. Gated on `IS_LOCAL_CONTEXT_MODE`; ContextChatMessageActions.ts posts.
 */
import {
  ChatMessageDestination,
  ChatMessageFields,
  ChatMessagePerson,
  type ChatMessageStatus,
  type ChatMessageView,
} from "@t3tools/contracts/chatMessage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

/** Slack's and Teams' own limits are larger; this keeps a card readable and a post sane. */
export const CHAT_MESSAGE_MAX_LENGTH = 12_000;

export const initializeChatMessageTable = Effect.fn("ContextChatMessages.initializeTable")(
  function* (sql: SqlClient.SqlClient) {
    if (!IS_LOCAL_CONTEXT_MODE) return;
    yield* sql`
      CREATE TABLE IF NOT EXISTS context_chat_messages (
        id TEXT PRIMARY KEY,
        origin_thread_id TEXT,
        platform TEXT NOT NULL CHECK (platform IN ('slack', 'teams')),
        workspace TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('channel', 'dm', 'group_dm', 'thread_reply')),
        destination TEXT NOT NULL,
        text TEXT NOT NULL,
        broadcast INTEGER NOT NULL DEFAULT 0,
        mentions TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'sending', 'sent', 'discarded', 'failed')),
        error TEXT,
        permalink TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_context_chat_messages_origin
      ON context_chat_messages(origin_thread_id, created_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_context_chat_messages_status_created
      ON context_chat_messages(status, created_at)
    `;
  },
);

const DestinationJson = Schema.fromJsonString(ChatMessageDestination);
const MentionsJson = Schema.fromJsonString(Schema.Array(ChatMessagePerson));
const decodeDestination = Schema.decodeUnknownOption(DestinationJson);
const encodeDestination = Schema.encodeEffect(DestinationJson);
const decodeMentions = Schema.decodeUnknownOption(MentionsJson);
const encodeMentions = Schema.encodeEffect(MentionsJson);

export interface ChatMessageSqlRow {
  readonly id: string;
  readonly origin_thread_id: string | null;
  readonly platform: ChatMessageView["platform"];
  readonly workspace: string;
  readonly kind: ChatMessageView["kind"];
  readonly destination: string;
  readonly text: string;
  readonly broadcast: number;
  readonly mentions: string;
  readonly status: ChatMessageStatus;
  readonly error: string | null;
  readonly permalink: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const EMPTY_DESTINATION: ChatMessageDestination = {
  id: "",
  name: "",
  teamId: null,
  threadId: null,
  threadExcerpt: null,
  isPrivate: false,
  isExternal: false,
  people: [],
};

/** A row as the card sees it; a damaged JSON column reads as empty, never as a crash. */
export const toChatMessageView = (row: ChatMessageSqlRow): ChatMessageView => ({
  id: row.id,
  platform: row.platform,
  workspace: row.workspace,
  kind: row.kind,
  destination: Option.getOrElse(decodeDestination(row.destination), () => EMPTY_DESTINATION),
  fields: { text: row.text, broadcast: row.broadcast === 1 },
  mentions: Option.getOrElse(decodeMentions(row.mentions), () => []),
  status: row.status,
  error: row.error,
  permalink: row.permalink,
  originThreadId: row.origin_thread_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const SELECT_COLUMNS = `id, origin_thread_id, platform, workspace, kind, destination, text,
  broadcast, mentions, status, error, permalink, created_at, updated_at`;

export const readChatMessage = Effect.fn("ContextChatMessages.read")(function* (
  sql: SqlClient.SqlClient,
  id: string,
) {
  const rows = yield* sql<ChatMessageSqlRow>`
    SELECT ${sql.literal(SELECT_COLUMNS)} FROM context_chat_messages WHERE id = ${id}
  `;
  const row = rows[0];
  return row === undefined ? null : toChatMessageView(row);
});

export const listChatMessages = Effect.fn("ContextChatMessages.list")(function* (
  sql: SqlClient.SqlClient,
  originThreadIds: ReadonlyArray<string>,
) {
  if (originThreadIds.length === 0) return [];
  const rows = yield* sql<ChatMessageSqlRow>`
    SELECT ${sql.literal(SELECT_COLUMNS)} FROM context_chat_messages
    WHERE origin_thread_id IN ${sql.in(originThreadIds)}
    ORDER BY created_at ASC
  `;
  return rows.map(toChatMessageView);
});

export interface ChatMessageProposal {
  readonly platform: ChatMessageView["platform"];
  readonly workspace: string;
  readonly kind: ChatMessageView["kind"];
  readonly destination: ChatMessageDestination;
  readonly fields: ChatMessageFields;
  readonly mentions: ReadonlyArray<ChatMessagePerson>;
  readonly originThreadId: string | null;
}

/** Problems that make a proposal unusable, in words an agent can fix; empty when it is fine. */
export function chatMessageProblems(
  proposal: Pick<ChatMessageProposal, "platform" | "kind" | "destination" | "fields">,
): string[] {
  const problems: string[] = [];
  const { destination, fields } = proposal;
  if (destination.id.trim() === "") {
    problems.push(
      proposal.platform === "slack"
        ? "Give the Slack channel or DM id (C…, D… or G…) as destination.id."
        : "Give the Teams channel id or chat id as destination.id.",
    );
  }
  if (destination.name.trim() === "") {
    problems.push("Give destination.name: the channel or person as the user knows it.");
  }
  if (proposal.kind === "thread_reply" && (destination.threadId ?? "").trim() === "") {
    problems.push("A thread reply needs destination.threadId: the parent message's id or ts.");
  }
  if (
    proposal.platform === "teams" &&
    (proposal.kind === "channel" || proposal.kind === "thread_reply") &&
    (destination.teamId ?? "").trim() === ""
  ) {
    problems.push("A Teams channel post needs destination.teamId: the team that owns it.");
  }
  if (fields.text.trim() === "") problems.push("The message has no text.");
  if (fields.text.length > CHAT_MESSAGE_MAX_LENGTH) {
    problems.push(`Keep the message under ${CHAT_MESSAGE_MAX_LENGTH} characters.`);
  }
  return problems;
}

/** Only Slack thread replies can also go to the channel; anything else is stored as false. */
export const normalizedBroadcast = (
  proposal: Pick<ChatMessageProposal, "platform" | "kind">,
  broadcast: boolean,
) => proposal.platform === "slack" && proposal.kind === "thread_reply" && broadcast;

/**
 * Stores a new proposal as pending. Unlike calendar changes nothing is replaced: two messages to
 * one channel are both real, and the agent withdraws one it no longer wants.
 */
export const insertChatMessage = Effect.fn("ContextChatMessages.insert")(function* (
  sql: SqlClient.SqlClient,
  proposal: ChatMessageProposal,
) {
  yield* initializeChatMessageTable(sql);
  const now = DateTime.formatIso(yield* DateTime.now);
  const destinationJson = yield* encodeDestination(proposal.destination).pipe(Effect.orDie);
  const mentionsJson = yield* encodeMentions(proposal.mentions).pipe(Effect.orDie);
  const broadcast = normalizedBroadcast(proposal, proposal.fields.broadcast) ? 1 : 0;
  // SQLite makes the random id, so no crypto service is needed here.
  const inserted = yield* sql<{ readonly id: string }>`
    INSERT INTO context_chat_messages
      (id, origin_thread_id, platform, workspace, kind, destination, text, broadcast, mentions,
       status, created_at, updated_at)
    VALUES
      (lower(hex(randomblob(16))), ${proposal.originThreadId}, ${proposal.platform},
       ${proposal.workspace}, ${proposal.kind}, ${destinationJson}, ${proposal.fields.text},
       ${broadcast}, ${mentionsJson}, 'pending', ${now}, ${now})
    RETURNING id
  `;
  const id = inserted[0]?.id;
  if (id === undefined) return yield* Effect.die("A chat message proposal was not stored.");
  const view = yield* readChatMessage(sql, id);
  if (view === null) return yield* Effect.die("A chat message proposal vanished after insert.");
  return view;
});

/** Edits a pending message's text or broadcast. Returns false when it can no longer be edited. */
export const updateChatMessageFields = Effect.fn("ContextChatMessages.updateFields")(function* (
  sql: SqlClient.SqlClient,
  view: Pick<ChatMessageView, "id" | "platform" | "kind">,
  fields: ChatMessageFields,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const broadcast = normalizedBroadcast(view, fields.broadcast) ? 1 : 0;
  const rows = yield* sql<{ readonly id: string }>`
    UPDATE context_chat_messages
    SET text = ${fields.text}, broadcast = ${broadcast}, error = NULL, updated_at = ${now}
    WHERE id = ${view.id} AND status IN ('pending', 'failed')
    RETURNING id
  `;
  return rows.length > 0;
});

/**
 * Moves a message from one status to another only if it is still in an allowed one, so two
 * clicks can't both send it. Returns whether this call made the change.
 */
export const transitionChatMessage = Effect.fn("ContextChatMessages.transition")(function* (
  sql: SqlClient.SqlClient,
  id: string,
  from: ReadonlyArray<ChatMessageStatus>,
  to: ChatMessageStatus,
  extra: { readonly error?: string | null; readonly permalink?: string | null } = {},
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const sentAt = to === "sent" ? now : null;
  const rows = yield* sql<{ readonly id: string }>`
    UPDATE context_chat_messages
    SET status = ${to},
        error = ${extra.error ?? null},
        permalink = COALESCE(${extra.permalink ?? null}, permalink),
        sent_at = COALESCE(${sentAt}, sent_at),
        updated_at = ${now}
    WHERE id = ${id} AND status IN ${sql.in(from)}
    RETURNING id
  `;
  return rows.length > 0;
});
