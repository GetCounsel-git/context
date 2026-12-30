/**
 * Single-owner in-process Context runtime service wrapping `@t3tools/context-runtime`:
 * cross-platform `MemoryStore`, `LocalDesktopMessaging`, and local workspace/schedule bootstrap.
 */
import {
  bootstrapLocalContextWorkspace,
  buildLocalBuiltInSchedules,
  LocalDesktopMessaging,
  MEMORY_CONSOLIDATION_TASK_ID,
  MemoryStore,
  memoryDirForWorkspacesRoot,
  newMemoryConsolidationSeed,
} from "@t3tools/context-runtime";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { emailSignatureHtml, resolveEmailSignature } from "@t3tools/shared/emailDraftTool";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { DEFAULT_COORDINATOR_MODEL } from "./ContextCoordinator.ts";
import { resolveContextMemoryOwner } from "./ContextHostConfig.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  CONTEXT_MODE,
  IS_LOCAL_CONTEXT_MODE,
  contextWorkspacesRoot,
  ensureContextScheduleFolder,
  isContextGitHubAuthenticated,
} from "./ContextMode.ts";

const KV_SEED_KEY = "local_memory_consolidation_seed";
const KV_SEEDED_TASKS_KEY = "local_seeded_builtin_task_ids";

class ContextBootstrapError extends Schema.TaggedError<ContextBootstrapError>()(
  "ContextBootstrapError",
  { cause: Schema.Defect() },
) {}

const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeStringArrayJson = Schema.decodeUnknownOption(StringArrayJson);
const encodeStringArrayJson = Schema.encodeUnknownOption(StringArrayJson);

export interface ContextRuntimeServiceShape {
  readonly memoryStore: MemoryStore;
  readonly desktopMessaging: LocalDesktopMessaging;
  readonly isMemoryOwnedByT3: Effect.Effect<boolean>;
  readonly bootstrapLocalWorkspace: Effect.Effect<void>;
}

export class ContextRuntimeService extends Context.Service<
  ContextRuntimeService,
  ContextRuntimeServiceShape
>()("t3/context/ContextRuntimeService") {}

/**
 * Seeds built-in local Context schedules (Memory consolidation, Morning Brief, Watchdog Blind spots)
 * once per installation, respecting user pauses/edits/deletions via `context_kv`.
 */
export const seedLocalBuiltInSchedules = Effect.fn(
  "ContextRuntimeService.seedLocalBuiltInSchedules",
)(function* () {
  if (!IS_LOCAL_CONTEXT_MODE) return;
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  const scheduledTasksOption = yield* Effect.serviceOption(
    ScheduledTaskService.ScheduledTaskService,
  );
  if (Option.isNone(scheduledTasksOption)) return;
  const scheduledTasks = scheduledTasksOption.value;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const memoryOwnedByT3 = yield* serverSettings.getSettings.pipe(
    Effect.map((settings) => resolveContextMemoryOwner(settings) === "t3"),
    Effect.orElseSucceed(() => true),
  );

  const readKv = (key: string) =>
    sql<{ readonly value: string }>`SELECT value FROM context_kv WHERE key = ${key}`.pipe(
      Effect.map((rows) => rows[0]?.value ?? null),
      Effect.orElseSucceed(() => null),
    );

  const writeKv = Effect.fn("ContextRuntimeService.writeKv")(function* (
    key: string,
    value: string,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO context_kv (key, value, updated_at)
      VALUES (${key}, ${value}, ${now})
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `.pipe(Effect.ignore);
  });

  let seed = yield* readKv(KV_SEED_KEY);
  if (!seed) {
    seed = newMemoryConsolidationSeed();
    yield* writeKv(KV_SEED_KEY, seed);
  }

  const previouslySeededRaw = yield* readKv(KV_SEEDED_TASKS_KEY);
  const previouslySeeded = new Set<string>(
    previouslySeededRaw
      ? Option.getOrElse(decodeStringArrayJson(previouslySeededRaw), () => [])
      : [],
  );

  const coordinatorShell = yield* threads
    .getThreadShell(CONTEXT_COORDINATOR_THREAD_ID)
    .pipe(Effect.orElseSucceed(() => null));
  const scheduleModelSelection = coordinatorShell?.modelSelection ?? DEFAULT_COORDINATOR_MODEL;

  const definitions = buildLocalBuiltInSchedules({
    workspacesRoot: contextWorkspacesRoot(),
    memoryDir: memoryDirForWorkspacesRoot(contextWorkspacesRoot()),
    memoryConsolidationSeed: seed,
  }).filter((def) => memoryOwnedByT3 || def.taskId !== MEMORY_CONSOLIDATION_TASK_ID);

  const existingList = yield* scheduledTasks.list().pipe(
    Effect.map((res) => res.tasks),
    Effect.orElseSucceed(() => []),
  );
  const existingIds = new Set<string>(existingList.map((t) => t.id));
  let seededAny = false;

  for (const def of definitions) {
    // Respect user deletion or prior seeding: never recreate a schedule the user deleted.
    if (previouslySeeded.has(def.taskId) || existingIds.has(def.taskId)) {
      continue;
    }
    yield* ensureContextScheduleFolder(def.folderSlug).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to prepare built-in local Context schedule folder", {
          taskId: def.taskId,
          folderSlug: def.folderSlug,
          cause,
        }),
      ),
    );
    const bootstrapped = yield* projects
      .bootstrap({
        commandId: CommandId.make(yield* random.uuidV4()),
        projectId: ProjectId.make(yield* random.uuidV4()),
        title: def.title,
        workspaceRoot: def.folder,
        createWorkspaceRootIfMissing: true,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to bootstrap built-in local Context schedule project", {
            taskId: def.taskId,
            folder: def.folder,
            cause,
          }),
        ),
        Effect.option,
      );
    if (Option.isNone(bootstrapped)) continue;

    const created = yield* scheduledTasks
      .upsert({
        commandId: CommandId.make(def.commandId),
        projectId: bootstrapped.value.project.id,
        title: def.title,
        prompt: def.prompt,
        schedule:
          def.schedule.type === "fixed_time"
            ? {
                type: "fixed_time",
                timeOfDay: def.schedule.timeOfDay,
                ...(def.schedule.weekdays === undefined
                  ? {}
                  : { weekdays: [...def.schedule.weekdays] }),
                ...(def.schedule.missedRunPolicy === undefined
                  ? {}
                  : { missedRunPolicy: def.schedule.missedRunPolicy }),
                ...(def.schedule.maxCatchUpMs === undefined
                  ? {}
                  : { maxCatchUpMs: def.schedule.maxCatchUpMs }),
              }
            : {
                type: "interval",
                everyMs: def.schedule.everyMs,
              },
        threadMode: "fresh_session",
        workspaceStrategy: { type: "root" },
        modelSelection: scheduleModelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        sendMode: "queue",
        enabled: true,
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to seed built-in local Context schedule", {
            taskId: def.taskId,
            cause,
          }),
        ),
        Effect.option,
      );

    if (Option.isSome(created)) {
      previouslySeeded.add(def.taskId);
      seededAny = true;
    }
  }

  if (seededAny) {
    const encoded = encodeStringArrayJson([...previouslySeeded].toSorted());
    if (Option.isSome(encoded)) {
      yield* writeKv(KV_SEEDED_TASKS_KEY, encoded.value);
    }
    yield* Effect.logInfo("Seeded built-in local Context schedules", {
      seededIds: [...previouslySeeded].toSorted(),
    });
  }
});

const CALENDAR_HINT =
  "To add, change or cancel a calendar event, use calendar_update_propose; the calendar connectors' write tools are off. A change that reaches anyone outside the user's firm waits for them to confirm it on a card, so say it is ready to confirm, never that it is done; any other change is applied at once, and the tool's result says which happened.";

const CHAT_MESSAGE_HINT =
  "To post in Slack or Microsoft Teams (a channel, a DM or a thread reply), use chat_message_propose; the connectors' send tools are off. The message waits on a card for the user to send, so say it is ready to send, never that it was posted.";

/** How a worker signs email, from the user's setting, changes the calendar, and posts in Slack or Teams. */
const mailAndCalendarHint = (settings: ServerSettingsValue) => {
  const signature = resolveEmailSignature(settings);
  const signing =
    signature === null
      ? "When you draft an email in the user's mailbox, add no signature."
      : `When you draft an email in the user's mailbox, end its body with a blank line and then this signature, exactly as written:
<signature>
${signature}
</signature>
When the draft tool takes an HTML body (Gmail's htmlBody), also pass the message as HTML paragraphs ending with this signature HTML, exactly as written:
<signature_html>
${emailSignatureHtml(signature)}
</signature_html>`;
  return `${signing}\n\n${CALENDAR_HINT}\n\n${CHAT_MESSAGE_HINT}`;
};

const makeContextRuntimeService = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const workspacesRoot = contextWorkspacesRoot();
  const memoryDir = memoryDirForWorkspacesRoot(workspacesRoot);
  const memoryStore = new MemoryStore(memoryDir);
  const desktopMessaging = new LocalDesktopMessaging({
    workspacesRoot,
  });

  const isMemoryOwnedByT3 = serverSettings.getSettings.pipe(
    Effect.map((settings) => resolveContextMemoryOwner(settings) === "t3"),
    Effect.orElseSucceed(() => IS_LOCAL_CONTEXT_MODE),
  );

  const bootstrapLocalWorkspace = Effect.gen(function* () {
    if (!IS_LOCAL_CONTEXT_MODE) return;
    const initializeMemory = yield* isMemoryOwnedByT3;
    const settings = yield* serverSettings.getSettings.pipe(Effect.option);
    yield* Effect.try({
      try: () =>
        bootstrapLocalContextWorkspace({
          workspacesRoot: contextWorkspacesRoot(),
          includeGitHubSkill: isContextGitHubAuthenticated(),
          initializeMemory,
          mailAndCalendarHint: Option.isSome(settings)
            ? mailAndCalendarHint(settings.value)
            : undefined,
        }),
      catch: (cause) => new ContextBootstrapError({ cause }),
    }).pipe(
      Effect.tap((result) =>
        Effect.logInfo("Bootstrapped local Context workspace", {
          workspacesRoot: result.workspacesRoot,
          skills: result.syncedSkills,
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to bootstrap local Context workspace", { cause }),
      ),
    );
  });

  return ContextRuntimeService.of({
    memoryStore,
    desktopMessaging,
    isMemoryOwnedByT3,
    bootstrapLocalWorkspace,
  });
});

export const layer = CONTEXT_MODE
  ? Layer.effect(ContextRuntimeService, makeContextRuntimeService)
  : Layer.empty;
