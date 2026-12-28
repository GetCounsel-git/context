# Held calendar changes (desktop)

An agent never writes to the user's calendar directly. It proposes a change. As on iOS, a change
that invites or notifies anyone outside the user's firm is held as a card the user edits and
confirms, like an email draft; any other change is applied at once and its card shows it done.

## Flow

1. A thread calls `calendar_update_propose` (`apps/server/src/context/ContextCalendarUpdates.ts`)
   with `create`, `update` or `cancel`, the event's fields and, for an update or cancel, the event's
   id and its current values (`original`). The connectors' calendar write tools are disallowed for
   thread sessions, Claude's by name and Codex's by its per-app tool switches
   (`ContextHostConfig.ts`), and worker instructions say to propose instead.
2. The proposal is stored in `context_calendar_updates` and shown as a `CalendarUpdateCard` in the
   thread (from the tool call) and in the main chat (from the server's list for the chat's linked
   workers), once each.
3. If no guest is outside the firm (`calendarChangeNeedsApproval` in
   `packages/shared/src/calendarUpdate.ts`: another domain, or anyone else when the account is on
   a free mail domain; an update or cancel also counts the event's current guests), the propose
   tool applies it straight away through the same step as a confirm. Otherwise the user edits it in place (saved when focus leaves the card), then confirms. Confirming starts
   a 10s hold with Undo and "Add/Update/Remove now", as an email send does.
4. `ContextCalendarUpdateActions.ts` claims the row (`pending|failed → applying`, so it can't apply
   twice), runs a one-shot `claude -p` allowed exactly one connector tool, checks it was called
   once on the right event, and marks the row `applied` or `failed` (retryable).

## Storage: `context_calendar_updates`

Desktop mode keeps the whole proposal locally, because a pending calendar change has nowhere to
live in the calendar itself (an email draft lives in the mailbox; Context only keeps its id).
Created lazily with `CREATE TABLE IF NOT EXISTS` like the other Context tables, not through
`Migrations.ts`, so upstream merges stay clean.

| column                                   |                                                                             |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| `id`                                     | random hex, primary key                                                     |
| `origin_thread_id`                       | the thread that proposed it; the main chat lists by this                    |
| `provider`, `account`, `calendar_id`     | `google`/`outlook`, the account, a non-default calendar                     |
| `kind`, `event_id`                       | `create`/`update`/`cancel`; the target event (set on create once applied)   |
| `fields`, `original`                     | JSON: title, start, end, time zone, all-day, location, notes, guests, video |
| `status`, `error`                        | `pending`, `applying`, `applied`, `discarded`, `failed`; the last failure   |
| `applied_at`, `created_at`, `updated_at` | ISO times                                                                   |

Hosted mode has no table, no tools and no actions: proposals are a desktop feature, as email
drafts are. A newer proposal for the same event discards the older pending one, as on iOS.

## Taken from iOS (`apps/ios/Counsel/OutboxCalendarView.swift`)

- Kind line: "New event", "Move event" (time only), "Change event", "Cancel event"; cancel in red.
- Old values as "Was …" under what an update changes; removed guests struck through.
- Confirm labels: "Add event"/"Send invite", "Update event"/"Send update", "Remove event"/"Cancel
  event" (the second when there are guests), then "Added"/"Updated"/"Removed".
- The 10s hold with Undo before anything is applied; discard asks "Discard this change?".
- The picture: an hour grid (an hour either side, at least six rows, 8 to 18 when it fits) with
  the event solid when new, outlined when changed, red and struck through when cancelled; day
  tiles (up to five, then "+N") for all-day events; and for a move, "Before" and "After" columns
  with the old place dashed.
- Times are wall-clock in the event's own zone; AM/PM is dropped from the start when shared.

## Deliberate differences

- **Editable.** iOS can only approve or discard; here every field can be edited before confirming.
- **Who counts as outside.** iOS asks the server for the firm's domains; desktop has no firm
  directory, so it uses the account's own email domain (and treats free mail domains as no firm).
- **Google Calendar tool names are unverified.** The Outlook tools are the Microsoft 365
  connector's; the Google ones follow the claude.ai naming and fail safely if wrong.
