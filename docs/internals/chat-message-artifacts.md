# Slack and Teams message artifacts

Desktop Context holds an agent's Slack and Microsoft Teams messages as cards the user reviews,
edits and sends, the same way it holds email drafts and calendar changes. Nothing is posted until
the user sends the card.

## Flow

1. A worker calls `chat_message_propose` (platform, kind, destination, text,
   mentions). The connectors' own send tools are disallowed for thread sessions, so this is the
   only way to post.
2. The proposal is stored in `context_chat_messages` (SQLite, desktop/db mode only) as `pending`.
   The tool answers `{ id, status, note }`, and the note tells the agent to say it's ready to send.
3. The card appears in the worker's thread (from the tool call, whose id `WireProjection` keeps) and in
   the main chat (from `context.chatMessageList` for the main chat's linked threads), deduped by id.
4. The user edits the text in place (saved when focus leaves), then presses Send. A 10s hold with
   Undo and "Send now" runs in the card, as with email and calendar.
5. `context.chatMessage { action: "send" }` claims the row (`pending|failed → sending`), then runs a
   one-shot headless `claude -p` allowed exactly one connector tool. Success needs exactly one call,
   aimed at the stored destination id, with no error result. Otherwise the row is `failed` with a
   reason, and the card can retry.
6. Sending, discarding or a failed send sends the orchestrator a silent card notice.

## Storage (`context_chat_messages`)

`id`, `origin_thread_id`, `platform` (slack/teams), `workspace`, `kind`
(channel/dm/group_dm/thread_reply), `destination` (JSON: id, name, teamId, threadId,
threadExcerpt, isPrivate, isExternal, people), `text`, `broadcast`, `mentions` (JSON), `status`
(pending/sending/sent/discarded/failed), `error`, `permalink`, `sent_at`, `created_at`, `updated_at`.

The table is created lazily like `context_calendar_updates`. Outside desktop mode the tools aren't
registered and the RPCs answer "desktop only": a hosted server has no local store to hold the message
in, and no user present to confirm it.

## From the iOS outbox (`OutboxMessageView.swift`)

- The destination is named as the user knows it: `#acme-deal` (never "channel #acme-deal"), or the
  person.
- A detail line says what kind of message it is: New message, Private channel, Direct message,
  Group message, Reply in a thread, Reply in thread and channel.
- An orange globe marks a shared external channel or a person outside the firm, the same marker as
  outside calendar guests.
- Slack thread replies offer "Also post to the channel". Teams replies can't, so it isn't shown.
- Slack mentions are stored as `<@ID>` and shown and edited as `@Name`.

Deliberate differences: no attachments, and no "newer version" merging (the agent withdraws and
re-proposes instead). The text is a plain textarea, not iOS's mention-chip editor.

## Connectors

- Teams (Microsoft 365 connector, verified schemas): `teams_send_channel_message` (teamId,
  channelId), `teams_send_chat_message` (chatId, for DMs and group chats) and
  `teams_reply_channel_message` (teamId, channelId, messageId). Arguments are passed exactly.
- Slack: `mcp__claude_ai_Slack__slack_send_message` is assumed from the claude.ai Slack connector's
  naming. It wasn't verifiable because the connector wasn't signed in here, so the one-shot is
  given the message to map onto the tool's arguments. If the name is wrong, a send fails with
  "Claude could not reach Slack" and nothing is posted.
- Codex sessions: Slack and Teams posting is not yet blocked per app for Codex (the Claude
  disallow list covers Claude sessions only).
