/**
 * Desktop only: starts the `get-to-know-user` learning run when the user consents in onboarding
 * (or retries after a failed attempt). Progress and completion are derived directly from the
 * thread's live orchestration projection on the client, without polling.
 */
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  ContextConnectorService,
  ContextGetToKnowInput,
  ContextGetToKnowResult,
} from "@t3tools/contracts/contextConnectors";
import { SCOUT_FOLDER_SLUG } from "@t3tools/context-runtime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { ContextConnectors } from "./ContextConnectors.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  contextWorkspacesRoot,
  IS_LOCAL_CONTEXT_MODE,
} from "./ContextMode.ts";

const STARTED_KEY = "get_to_know_started_at";
/** Its first message is this, and each retry's adds a number. */
const MESSAGE_ID = "context-get-to-know";

const OPENING =
  "Thanks. I'm reading through how you work now. I'll come back with what I'd build for you first.";
const OPENING_AGAIN = "I'm trying again now. I'll come back with what I'd build for you first.";

/** What the main chat is told. Its own instructions already cover delegating and reporting back. */
export const getToKnowMessage = (
  notesFolder: string,
  service: ContextConnectorService,
  opening = OPENING,
) => `<inbound_message channel="system">
The user asked you to start learning how they work from their connected apps. Do these in order, then end your turn:
1. Send exactly this with \`send_message\`: "${opening}"
2. Delegate one worker with \`delegate_task\`. Pass the \`ref\` that message returned as \`sourceMessageRef\`, so the work shows under it. Title: "Learning how you work". Use a ${service === "chatgpt" ? "Codex" : "Claude"} model, since their apps are connected through ${service === "chatgpt" ? "ChatGPT" : "Claude"}, with high reasoning${service === "chatgpt" ? " (option `reasoningEffort`)" : ""}. Brief: "Follow the \`get-to-know-user\` skill. Notes folder: ${notesFolder}".

If \`delegate_task\` rejects the call, fix what it names and call it again. If no worker will start, or the worker later fails or is stopped, don't start another and don't message them about it: the app tells them and offers to try again. End your turn.

When it comes back, send these messages, in your own words.

First, the full story, with that same \`ref\` as \`replyToRef\` so it stays in that thread. In this order:
1. What you understand about their work, in two or three sentences: what they do, who they do it with and what they're after. It's your read of it, for them to correct.
2. The first system: what it does, when it runs and what they get. Attach what its first run made.
3. The other ideas, numbered, one line each.
4. Only if the worker found something that can't wait: who is waiting, and what you could do about it.

Then the offer, without \`replyToRef\`, so it lands in the main chat. Keep it under 60 words: the systems worth having, at most three, numbered, each a short line on what gets done for them, the one you already ran first, then ask which they want set up. No summary of them, no findings, no attachments. If none is worth it, ask what they spend most of their week on instead.

In all of them, talk about work you'd take on for good, and lead with what gets done, not with what you'd notify them about. Don't quote private messages back at them. Keep every date and number exactly as the worker gave it. Write lists as Markdown, each item on its own line starting with \`-\` or \`1.\`, never \`•\`. If the worker found too little to be useful, say so plainly.

Don't schedule anything before they say yes. When they pick one, set it up.

When they confirm or correct your read, that is them telling you, so save it to memory.
</inbound_message>`;

export const makeContextGetToKnow = Effect.fn("makeContextGetToKnow")(function* (
  connectors: ContextConnectors["Service"],
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const path = yield* Path.Path;

  /** Starts learning on explicit consent, and again only on retry when no learning run is active. */
  const start = Effect.fn("ContextGetToKnow.start")(
    function* ({ retry }: ContextGetToKnowInput) {
      if (!IS_LOCAL_CONTEXT_MODE) return { startedAt: null };
      const [started] = yield* sql<{ readonly value: string }>`
        SELECT value FROM context_kv WHERE key = ${STARTED_KEY}
      `;
      if (started !== undefined && !retry) {
        return { startedAt: started.value };
      }
      const attempts = yield* sql<{ readonly id: string }>`
        SELECT message_id AS id FROM orchestration_v2_projection_messages
        WHERE thread_id = ${CONTEXT_COORDINATOR_THREAD_ID}
          AND (message_id = ${MESSAGE_ID} OR message_id GLOB ${`${MESSAGE_ID}:*`})
        ORDER BY created_at
      `;
      const attempt = attempts.length;
      const latest = attempts.at(-1);
      if (latest !== undefined && retry) {
        // Don't start another retry if the latest attempt's kickoff run or worker is still running.
        const active = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_runs run
          LEFT JOIN orchestration_v2_projection_subagents sub
            ON sub.origin = 'app_owned' AND sub.run_id = run.run_id
          WHERE run.thread_id = ${CONTEXT_COORDINATOR_THREAD_ID}
            AND json_extract(run.payload_json, '$.userMessageId') = ${latest.id}
            AND (
              run.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
              OR (
                sub.subagent_id IS NOT NULL
                AND (
                  sub.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
                  OR sub.completion_delivery_state IN ('pending', 'claimed')
                )
              )
            )
          LIMIT 1
        `;
        if (active.length > 0) {
          return { startedAt: started?.value ?? null };
        }
      }
      const shell = yield* threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
      if (shell === null) return { startedAt: null };
      const service = yield* connectors.service({ instanceId: shell.modelSelection.instanceId });
      if (service === null) return { startedAt: null };
      const startedAt = started?.value ?? DateTime.formatIso(yield* DateTime.now);
      // Desktop replies live as completed `send_message` dynamic_tool items, not assistant messages.
      const spokenBefore =
        started === undefined
          ? []
          : yield* sql`
              SELECT 1 FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${CONTEXT_COORDINATOR_THREAD_ID}
                AND type = 'dynamic_tool'
                AND status = 'completed'
                AND json_extract(payload_json, '$.toolName') LIKE '%send_message'
                AND updated_at > ${startedAt}
              LIMIT 1
            `;
      const id = attempt === 0 ? MESSAGE_ID : `${MESSAGE_ID}:${attempt + 1}`;
      // Fixed ids, so two windows asking at once still send it once.
      yield* threads.sendToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(id),
        threadId: shell.id,
        messageId: MessageId.make(id),
        text: getToKnowMessage(
          path.join(contextWorkspacesRoot(), "schedules", SCOUT_FOLDER_SLUG),
          service,
          spokenBefore.length > 0 ? OPENING_AGAIN : OPENING,
        ),
        attachments: [],
        mode: "queue",
        createdBy: "system",
        creationSource: "server",
      });
      yield* sql`
        INSERT INTO context_kv (key, value, updated_at)
        VALUES (${STARTED_KEY}, ${startedAt}, ${startedAt})
        ON CONFLICT(key) DO NOTHING
      `;
      return { startedAt };
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not start getting to know the user", { cause }).pipe(
        Effect.as<ContextGetToKnowResult>({ startedAt: null, failed: true }),
      ),
    ),
  );

  return { start };
});
