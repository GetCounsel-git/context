/**
 * Desktop only: starts the post-onboarding learning flow (fast "Quick first look" worker in
 * parallel with the 90-day `get-to-know-user` run, including when no apps are connected yet).
 */
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  ContextConnectorService,
  ContextGetToKnowInput,
  ContextGetToKnowResult,
} from "@t3tools/contracts/contextConnectors";
import { SCOUT_FOLDER_SLUG } from "@t3tools/context-runtime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import type * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ContextConnectors } from "./ContextConnectors.ts";
import {
  CONTEXT_WELCOME_REF,
  CONTEXT_WELCOME_TURN_ITEM_ID,
  ensureContextWelcome,
} from "./ContextCoordinator.ts";
import {
  formatFirstLookSnapshot,
  gatherFirstLookSnapshot,
  hasRecentFirstLookProjects,
  resolveFirstLookFastModel,
  type FirstLookFastModelTarget,
  type FirstLookSnapshot,
} from "./ContextFirstLook.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  contextWorkspacesRoot,
  IS_LOCAL_CONTEXT_MODE,
} from "./ContextMode.ts";

const STARTED_KEY = "get_to_know_started_at";
/** Its first message is this, and each retry's adds a number. */
const MESSAGE_ID = "context-get-to-know";

const OPENING_LEGACY =
  "I'm taking a look at what you've been working on now, and I'll be right back with a few ways I can help.";
const OPENING_AGAIN =
  "I'm taking another look at what you've been working on now, and I'll be right back with a few ways I can help.";

const formatFastTargetInstruction = (target: FirstLookFastModelTarget | null): string =>
  target === null
    ? "Use your fastest available model with low reasoning."
    : `Use \`target: { providerInstanceId: "${target.providerInstanceId}", model: "${target.model}", options: { ${target.optionKey}: "${target.optionValue}" } }\`.`;

export interface GetToKnowMessageOptions {
  readonly notesFolder: string;
  readonly service: ContextConnectorService | null;
  readonly opening?: string;
  /** Ref of an already-persisted welcome message to attach the workers and full story to. */
  readonly sourceMessageRef?: string | null;
  readonly fastModel?: FirstLookFastModelTarget | null;
  readonly firstLookSnapshot?: FirstLookSnapshot;
}

/** What the main chat is told. Its own instructions already cover delegating and reporting back. */
export function getToKnowMessage(
  notesFolderOrOptions: string | GetToKnowMessageOptions,
  legacyService?: ContextConnectorService | null,
  legacyOpening = OPENING_AGAIN,
): string {
  const options: GetToKnowMessageOptions =
    typeof notesFolderOrOptions === "string"
      ? {
          notesFolder: notesFolderOrOptions,
          service: legacyService ?? null,
          opening: legacyOpening,
        }
      : notesFolderOrOptions;
  const sourceMessageRef = options.sourceMessageRef ?? null;
  const opening = options.opening ?? OPENING_AGAIN;
  const snapshot = options.firstLookSnapshot ?? { recentProjects: [], extraActivePrRepos: [] };
  const hasProjects = hasRecentFirstLookProjects(snapshot);
  const snapshotBlock = hasProjects ? formatFirstLookSnapshot(snapshot) : "";
  const fastTargetLine = formatFastTargetInstruction(options.fastModel ?? null);

  const firstLookBrief = hasProjects
    ? `Follow the \`first-look\` skill. Recent coding projects from this week were already found below; STOP there and do not read email, calendar, or chat.\\n\\n<recent_projects>\\n${snapshotBlock}\\n</recent_projects>`
    : options.service !== null
      ? `Follow the \`first-look\` skill. No recent coding projects from this week were found locally, so fall back to this week's email and calendar only.`
      : `Follow the \`first-look\` skill. No recent coding projects from this week were found locally and no apps are connected yet. A welcome message is already in the chat, so return a short, warm follow-up asking what they are working on this week without introducing yourself again.`;

  const deepModelInstruction = `${
    options.service === null
      ? "Use"
      : `Use a ${options.service === "chatgpt" ? "Codex" : "Claude"} model, since their apps are connected through ${options.service === "chatgpt" ? "ChatGPT" : "Claude"}, with`
  } high reasoning${options.service === "chatgpt" ? " (option `reasoningEffort`)" : ""}`;

  const kickoffSteps =
    sourceMessageRef !== null
      ? `The user just finished onboarding and has not sent a message yet. A welcome message is already in the chat with ref "${sourceMessageRef}". Do not send another welcome or opening message. Do these in order, then end your turn:
1. Delegate a fast first-look worker with \`delegate_task\`. Pass "${sourceMessageRef}" as \`sourceMessageRef\`, so the work shows under the welcome message. Title: "Quick first look". ${fastTargetLine} Brief: "${firstLookBrief.replaceAll('"', '\\"')}"
2. In parallel, delegate a second worker with \`delegate_task\` using the same \`sourceMessageRef\` ("${sourceMessageRef}"). Title: "Learning how you work". ${deepModelInstruction}. Brief: "Follow the \`get-to-know-user\` skill. Notes folder: ${options.notesFolder}".`
      : `Do these in order, then end your turn:
1. Send exactly this with \`send_message\`: "${opening}"
2. Delegate a fast first-look worker with \`delegate_task\`. Pass the \`ref\` that message returned as \`sourceMessageRef\`, so the work shows under it. Title: "Quick first look". ${fastTargetLine} Brief: "${firstLookBrief.replaceAll('"', '\\"')}"
3. In parallel, delegate a second worker with \`delegate_task\` using the same \`sourceMessageRef\`. Title: "Learning how you work". ${deepModelInstruction}. Brief: "Follow the \`get-to-know-user\` skill. Notes folder: ${options.notesFolder}".`;

  const fullStoryReplyTo = sourceMessageRef !== null ? `"${sourceMessageRef}"` : "that same `ref`";

  return `<inbound_message channel="system">
${kickoffSteps}

If \`delegate_task\` rejects a call, fix what it names and call it again. If no worker will start, or a worker later fails or is stopped, don't start another and don't message them about it: the app tells them and offers to try again. End your turn.

For every message you send from these two workers while the user still hasn't sent a message: sound warm and welcoming, like a first hello. Keep it short and plain, with no internal jargon. Never thank the user or imply they asked for or said something (no "Thanks", "Got it", "Sure", or "As you asked").

When "Quick first look" comes back, send its message straight to the main chat (without \`replyToRef\`) right away so the user doesn't wait for the deeper run. Keep it warm, concise, accurate to the worker's facts, and skip anything the user already brought up.

When "Learning how you work" comes back later, send these messages in your own words (skipping anything the user already told you in the meantime). If the worker found too little to add anything new (for example, when no apps are connected yet) and "Quick first look" already followed up, stay quiet instead of repeating yourself.

First, the full story, with ${fullStoryReplyTo} as \`replyToRef\` so it stays in that thread. In this order:
1. What you understand about their work, in two or three sentences: what they do, who they do it with and what they're after. It's your read of it, for them to correct.
2. The first system: what it does, when it runs and what they get. Include what its first run made (attaching the file if the worker produced a document, spreadsheet, or visual artifact).
3. The other ideas, numbered, one line each.
4. Only if the worker found something that can't wait: who is waiting, and what you could do about it.

Then the offer, without \`replyToRef\`, so it lands in the main chat. Keep it under 60 words: the systems worth having, at most three, numbered, each a short line on what gets done for them, the one you already ran first, then ask which they want set up. No summary of them, no findings, no attachments. If none is worth it, ask warmly what they spend most of their week on instead.

In all of them, talk about work you'd take on for good, and lead with what gets done, not with what you'd notify them about. Don't quote private messages back at them. Keep every date and number exactly as the worker gave it. Write lists as Markdown, each item on its own line starting with \`-\` or \`1.\`, never \`•\`. If the worker found too little to be useful and you haven't already followed up, ask warmly what they're working on without introducing yourself again.

Don't schedule anything before they say yes. When they pick one, set it up.

When they confirm or correct your read, that is them telling you, so save it to memory.
</inbound_message>`;
}

export const makeContextGetToKnow = Effect.fn("makeContextGetToKnow")(function* (
  connectors: ContextConnectors["Service"],
  agentSessionScanner?: AgentSessionScanner.AgentSessionScanner["Service"],
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const eventSink = Option.getOrUndefined(yield* Effect.serviceOption(EventSink.EventSinkV2));
  const ids = Option.getOrUndefined(yield* Effect.serviceOption(IdAllocator.IdAllocatorV2));
  const firstLookContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();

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
      if (attempt === 0) {
        yield* ensureContextWelcome({ sql, eventSink, ids });
      }
      const [service, settings, firstLookSnapshot] = yield* Effect.all(
        [
          connectors.service({ instanceId: shell.modelSelection.instanceId }),
          serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
          agentSessionScanner
            ? gatherFirstLookSnapshot(agentSessionScanner).pipe(
                Effect.provide(ProcessRunner.layer),
                Effect.provide(firstLookContext),
              )
            : Effect.succeed<FirstLookSnapshot>({ recentProjects: [], extraActivePrRepos: [] }),
        ],
        { concurrency: "unbounded" },
      );
      const instances = settings ? deriveProviderInstanceConfigMap(settings) : {};
      const driver = instances[shell.modelSelection.instanceId]?.driver;
      const fastModel = resolveFirstLookFastModel(driver, shell.modelSelection.instanceId);
      const startedAt = started?.value ?? DateTime.formatIso(yield* DateTime.now);
      const [welcomeRow] =
        attempt === 0
          ? yield* sql<{ readonly present: number }>`
              SELECT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${CONTEXT_COORDINATOR_THREAD_ID}
                  AND turn_item_id = ${CONTEXT_WELCOME_TURN_ITEM_ID}
              ) AS present
            `
          : [];
      const usePersistedWelcome = attempt === 0 && welcomeRow?.present === 1;
      const id = attempt === 0 ? MESSAGE_ID : `${MESSAGE_ID}:${attempt + 1}`;
      // Fixed ids, so two windows asking at once still send it once.
      yield* threads.sendToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(id),
        threadId: shell.id,
        messageId: MessageId.make(id),
        text: getToKnowMessage({
          notesFolder: path.join(contextWorkspacesRoot(), "schedules", SCOUT_FOLDER_SLUG),
          service,
          ...(usePersistedWelcome
            ? { sourceMessageRef: CONTEXT_WELCOME_REF }
            : { opening: attempt > 0 ? OPENING_AGAIN : OPENING_LEGACY }),
          fastModel,
          firstLookSnapshot,
        }),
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
