import * as Schema from "effect/Schema";

/**
 * Context desktop's held Slack and Microsoft Teams messages: an agent proposes a channel post, DM
 * or thread reply, Context holds it locally, and nothing is posted until the user sends it from
 * the card. Modelled on the Counsel iOS outbox (OutboxMessageView.swift).
 */
export const ChatMessagePlatform = Schema.Literals(["slack", "teams"]);
export type ChatMessagePlatform = typeof ChatMessagePlatform.Type;

/** Where it goes: a channel, a DM, a group DM (or Teams group chat), or a reply in a thread. */
export const ChatMessageKind = Schema.Literals(["channel", "dm", "group_dm", "thread_reply"]);
export type ChatMessageKind = typeof ChatMessageKind.Type;

export const ChatMessageStatus = Schema.Literals([
  "pending",
  "sending",
  "sent",
  "discarded",
  "failed",
]);
export type ChatMessageStatus = typeof ChatMessageStatus.Type;

/** A person the message names: a DM's other side, a group's members, or an @mention. */
export const ChatMessagePerson = Schema.Struct({
  /** Slack user id or Teams (AAD) user id. */
  id: Schema.String,
  name: Schema.String,
  /** Outside the user's firm, when known: the card marks them like an outside calendar guest. */
  external: Schema.Boolean,
});
export type ChatMessagePerson = typeof ChatMessagePerson.Type;

export const ChatMessageDestination = Schema.Struct({
  /** Slack channel or DM id; Teams channel id or chat id. */
  id: Schema.String,
  /** What the user knows it by: "#acme-deal", "Bob Jones", "Deal team". */
  name: Schema.String,
  /** Teams only: the team that owns a channel. */
  teamId: Schema.NullOr(Schema.String),
  /** For a thread reply: the parent message's id (Slack `ts`, Teams message id). */
  threadId: Schema.NullOr(Schema.String),
  /** For a thread reply: a short excerpt of the message being replied to. */
  threadExcerpt: Schema.NullOr(Schema.String),
  /** A private channel. */
  isPrivate: Schema.Boolean,
  /** Shared with another organization: people outside the firm can read it. */
  isExternal: Schema.Boolean,
  /** DM and group members, besides the user. */
  people: Schema.Array(ChatMessagePerson),
});
export type ChatMessageDestination = typeof ChatMessageDestination.Type;

/** What the user can change on the card. */
export const ChatMessageFields = Schema.Struct({
  /** The message, in Slack mrkdwn or plain text for Teams. */
  text: Schema.String,
  /** Slack thread replies only: also post to the channel. */
  broadcast: Schema.Boolean,
});
export type ChatMessageFields = typeof ChatMessageFields.Type;

export const ChatMessageView = Schema.Struct({
  id: Schema.String,
  platform: ChatMessagePlatform,
  /** Slack workspace or Teams tenant name, as the agent gave it. */
  workspace: Schema.String,
  kind: ChatMessageKind,
  destination: ChatMessageDestination,
  fields: ChatMessageFields,
  mentions: Schema.Array(ChatMessagePerson),
  status: ChatMessageStatus,
  error: Schema.NullOr(Schema.String),
  /** A link to the posted message, once sent and when the connector returned one. */
  permalink: Schema.NullOr(Schema.String),
  originThreadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** The channels its text links to, by name. */
  channels: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  ),
  /** The files that go with it. */
  files: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  ),
  /** Its text can't be changed here. */
  locked: Schema.optionalKey(Schema.Boolean),
});
export type ChatMessageView = typeof ChatMessageView.Type;

const target = { id: Schema.String };

export const ChatMessageActionInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("get"), ...target }),
  /** Edits the held message only; nothing is posted. */
  Schema.Struct({ action: Schema.Literal("update"), ...target, fields: ChatMessageFields }),
  /** The user's confirmation: the one step that posts. */
  Schema.Struct({ action: Schema.Literal("send"), ...target }),
  Schema.Struct({ action: Schema.Literal("discard"), ...target }),
]);
export type ChatMessageActionInput = typeof ChatMessageActionInput.Type;

export const ChatMessageActionResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), message: ChatMessageView }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);
export type ChatMessageActionResult = typeof ChatMessageActionResult.Type;

/** The messages some threads proposed: the main chat shows each side chat's by this. */
export const ChatMessageListInput = Schema.Struct({
  originThreadIds: Schema.Array(Schema.String),
});
export type ChatMessageListInput = typeof ChatMessageListInput.Type;

export const ChatMessageListResult = Schema.Struct({
  messages: Schema.Array(ChatMessageView),
});
export type ChatMessageListResult = typeof ChatMessageListResult.Type;
