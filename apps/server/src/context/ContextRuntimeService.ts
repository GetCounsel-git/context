/**
 * Single-owner in-process Context runtime service wrapping `@t3tools/context-runtime`:
 * cross-platform `MemoryStore`, `LocalDesktopMessaging`, Coordinator background memory sync,
 * and ownership-driven workspace/schedule bootstrap for both local desktop and hosted VMs.
 */
// oxlint-disable effecttsgo/node-builtin-import -- synchronous sha256 digest for schedule prompt revision tracking.
import * as NodeCrypto from "node:crypto";
import {
  AMBIENT_CHECK_COMMAND_PREFIX,
  BLIND_SPOTS_TASK_ID,
  LocalDesktopMessaging,
  MEMORY_CONSOLIDATION_TASK_ID,
  MemoryStore,
  PROACTIVITY_TASK_ID,
  bootstrapContextWorkspace,
  buildBuiltInSchedules,
  ensureWorkspaceMemoryReady,
  memoryDirForWorkspacesRoot,
  newMemoryConsolidationSeed,
  type BootstrapWorkspaceResult,
  type BuiltInScheduledTaskDefinition,
} from "@t3tools/context-runtime";
import { CommandId, MessageId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { emailSignatureHtml, resolveEmailSignature } from "@t3tools/shared/emailDraftTool";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { DEFAULT_COORDINATOR_MODEL } from "./ContextCoordinator.ts";
import {
  resolveContextBuiltInSchedulesOwner,
  resolveContextKernelOwnership,
  resolveContextMemoryOwner,
  type ContextKernelOwnership,
} from "./ContextHostConfig.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  CONTEXT_MODE,
  IS_LOCAL_CONTEXT_MODE,
  contextWorkspacesRoot,
  ensureContextScheduleFolder,
  isContextGitHubAuthenticated,
  isContextWatchdogManagedTask,
  setContextMemoryOwnedByT3,
} from "./ContextMode.ts";

const KV_SEED_KEY = "local_memory_consolidation_seed";
const KV_SEEDED_TASKS_KEY = "local_seeded_builtin_task_ids";
const KV_PROMPT_HASHES_KEY = "builtin_schedule_prompt_hashes";
const KV_MEMORY_SYNC_VERSION_KEY = "memory_sync_delivered_version";
const KV_CONSOLIDATION_SUSPENDED_KEY = "consolidation_suspended_for_external_memory";
const CUSTOM_PROMPT_SENTINEL = "custom";

export class ContextBootstrapError extends Schema.TaggedError<ContextBootstrapError>()(
  "ContextBootstrapError",
  { cause: Schema.Defect() },
) {}

const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeStringArrayJson = Schema.decodeUnknownOption(StringArrayJson);
const encodeStringArrayJson = Schema.encodeUnknownOption(StringArrayJson);

const StringRecordJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeStringRecordJson = Schema.decodeUnknownOption(StringRecordJson);
const encodeStringRecordJson = Schema.encodeUnknownOption(StringRecordJson);

export interface CoordinatorMemorySyncResult {
  readonly dispatched: boolean;
  readonly version: number;
  readonly mode: "snapshot" | "delta" | "none";
}

export interface ContextRuntimeServiceShape {
  readonly memoryStore: MemoryStore;
  readonly desktopMessaging: LocalDesktopMessaging;
  readonly isMemoryOwnedByT3: Effect.Effect<boolean>;
  readonly isWorkspaceOwnedByT3: Effect.Effect<boolean>;
  readonly isBuiltInSchedulesOwnedByT3: Effect.Effect<boolean>;
  readonly getKernelOwnership: Effect.Effect<ContextKernelOwnership>;
  readonly ensureMemoryInitialized: (settings?: ServerSettingsValue) => Effect.Effect<void>;
  readonly bootstrapWorkspace: (
    settings?: ServerSettingsValue,
  ) => Effect.Effect<BootstrapWorkspaceResult | null, ContextBootstrapError>;
  readonly withSyncLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly syncCoordinatorMemory: (
    threads: Pick<
      ThreadManagement.ThreadManagementService["Service"],
      "getThreadShell" | "sendToThread"
    >,
    settings?: ServerSettingsValue,
  ) => Effect.Effect<CoordinatorMemorySyncResult>;
}

export class ContextRuntimeService extends Context.Service<
  ContextRuntimeService,
  ContextRuntimeServiceShape
>()("t3/context/ContextRuntimeService") {}

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeLegacyTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\u2013\u2014]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Matches a built-in schedule definition to an existing task by exact `taskId` first, then (for
 * Scout tasks only) by legacy `scheduled-task:context-*` title/wall-time so cutting over from
 * external scheduling never duplicates tasks or adopts non-canonical consolidation IDs.
 */
function findMatchingExistingBuiltInTask(
  def: BuiltInScheduledTaskDefinition,
  existingList: ReadonlyArray<ScheduledTask>,
  claimedIds: ReadonlySet<string>,
): ScheduledTask | undefined {
  const byId = existingList.find((task) => task.id === def.taskId && !claimedIds.has(task.id));
  if (byId !== undefined) return byId;

  // Never adopt a non-canonical ID for Memory consolidation: MCP visibility and handler guards
  // require exact `MEMORY_CONSOLIDATION_TASK_ID` and canonical schedule folder provenance.
  if (def.taskId === MEMORY_CONSOLIDATION_TASK_ID) {
    return undefined;
  }

  const isFreshBuiltInCandidate = (task: ScheduledTask): boolean =>
    !claimedIds.has(task.id) &&
    task.threadMode === "fresh_session" &&
    task.id.startsWith("scheduled-task:context-");

  if (def.taskId === PROACTIVITY_TASK_ID) {
    return existingList.find(
      (task) =>
        isFreshBuiltInCandidate(task) &&
        normalizeLegacyTitle(task.title) === "scout - morning brief",
    );
  }
  if (def.taskId === BLIND_SPOTS_TASK_ID) {
    return existingList.find(
      (task) =>
        isFreshBuiltInCandidate(task) &&
        (isContextWatchdogManagedTask(task) ||
          normalizeLegacyTitle(task.title) === "scout - blind spots" ||
          normalizeLegacyTitle(task.title) === "scout - watchdog"),
    );
  }
  if (def.commandId.startsWith(AMBIENT_CHECK_COMMAND_PREFIX)) {
    const targetTime = def.schedule.type === "fixed_time" ? def.schedule.timeOfDay : null;
    if (targetTime === null) return undefined;
    return existingList.find(
      (task) =>
        isFreshBuiltInCandidate(task) &&
        normalizeLegacyTitle(task.title) === "scout - ambient check" &&
        task.schedule.type === "fixed_time" &&
        task.schedule.timeOfDay === targetTime,
    );
  }
  return undefined;
}

/**
 * True only when a pre-existing built-in task still looks unedited by the user (server-authored
 * and matching known shipped Scout or Memory consolidation prompt headers).
 */
function isUneditedShippedBuiltInTask(
  def: BuiltInScheduledTaskDefinition,
  existing: ScheduledTask,
): boolean {
  if (existing.creationSource !== "server" || existing.createdBy === "user") {
    return false;
  }
  const prompt = existing.prompt.trimStart();
  if (!prompt.startsWith("<context_schedule_env ")) {
    return false;
  }
  if (def.taskId === MEMORY_CONSOLIDATION_TASK_ID) {
    return prompt.includes("Memory consolidation");
  }
  return prompt.includes("You are Scout ");
}

/**
 * Seeds and reconciles built-in Context schedules whenever `builtInSchedulesOwner === "t3"`.
 * Accepts an optional validated `ServerSettings` snapshot so multi-phase sync sees one consistent view.
 */
export const syncBuiltInSchedules = Effect.fn("ContextRuntimeService.syncBuiltInSchedules")(
  function* (providedSettings?: ServerSettingsValue) {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const settings =
      providedSettings ??
      (yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)));
    if (resolveContextBuiltInSchedulesOwner(settings) !== "t3") {
      return [] as ReadonlyArray<string>;
    }

    const sql = yield* SqlClient.SqlClient;
    const projects = yield* ProjectService.ProjectService;
    const scheduledTasksOption = yield* Effect.serviceOption(
      ScheduledTaskService.ScheduledTaskService,
    );
    if (Option.isNone(scheduledTasksOption)) return [] as ReadonlyArray<string>;
    const scheduledTasks = scheduledTasksOption.value;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const random = yield* SecureRandom.SecureRandom;
    const memoryOwnedByT3 = resolveContextMemoryOwner(settings) === "t3";
    const runtimeMode = IS_LOCAL_CONTEXT_MODE ? ("local" as const) : ("hosted" as const);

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
      `;
    });

    let seed = yield* readKv(KV_SEED_KEY);
    if (!seed) {
      seed = newMemoryConsolidationSeed();
      yield* writeKv(KV_SEED_KEY, seed).pipe(Effect.ignore);
    }

    const previouslySeededRaw = yield* readKv(KV_SEEDED_TASKS_KEY);
    const previouslySeeded = new Set<string>(
      previouslySeededRaw
        ? Option.getOrElse(decodeStringArrayJson(previouslySeededRaw), () => [])
        : [],
    );

    const promptHashesRaw = yield* readKv(KV_PROMPT_HASHES_KEY);
    const promptHashes: Record<string, string> = {
      ...(promptHashesRaw
        ? Option.getOrElse(decodeStringRecordJson(promptHashesRaw), () => ({}))
        : {}),
    };

    const existingList = yield* scheduledTasks.list().pipe(
      Effect.map((res) => res.tasks),
      Effect.orElseSucceed(() => []),
    );

    // If memory ownership flipped to `external`, suspend a previously seeded consolidation task
    // without losing whether the user had it enabled so flipping back to `t3` restores cleanly.
    const existingConsolidation = existingList.find((t) => t.id === MEMORY_CONSOLIDATION_TASK_ID);
    const wasSuspended = (yield* readKv(KV_CONSOLIDATION_SUSPENDED_KEY)) === "1";
    if (!memoryOwnedByT3 && existingConsolidation?.enabled === true) {
      yield* scheduledTasks.setEnabled({ id: existingConsolidation.id, enabled: false }).pipe(
        Effect.andThen(writeKv(KV_CONSOLIDATION_SUSPENDED_KEY, "1")),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to suspend consolidation task for external memory owner", {
            cause,
          }),
        ),
      );
    } else if (memoryOwnedByT3 && wasSuspended && existingConsolidation !== undefined) {
      yield* scheduledTasks.setEnabled({ id: existingConsolidation.id, enabled: true }).pipe(
        Effect.andThen(writeKv(KV_CONSOLIDATION_SUSPENDED_KEY, "0")),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to restore consolidation task for t3 memory owner", {
            cause,
          }),
        ),
      );
    }

    const coordinatorShell = yield* threads
      .getThreadShell(CONTEXT_COORDINATOR_THREAD_ID)
      .pipe(Effect.orElseSucceed(() => null));
    const scheduleModelSelection = coordinatorShell?.modelSelection ?? DEFAULT_COORDINATOR_MODEL;

    const definitions = buildBuiltInSchedules({
      workspacesRoot: contextWorkspacesRoot(),
      memoryDir: memoryDirForWorkspacesRoot(contextWorkspacesRoot()),
      memoryConsolidationSeed: seed,
      runtimeMode,
    }).filter((def) => memoryOwnedByT3 || def.taskId !== MEMORY_CONSOLIDATION_TASK_ID);

    const claimedExistingIds = new Set<string>();
    const syncedScheduleIds: string[] = [];
    let seededChanged = false;
    let hashesChanged = false;

    for (const def of definitions) {
      const canonicalHash = sha256Hex(def.prompt);
      const existing = findMatchingExistingBuiltInTask(def, existingList, claimedExistingIds);

      if (existing !== undefined) {
        claimedExistingIds.add(existing.id);
        syncedScheduleIds.push(existing.id);
        if (!previouslySeeded.has(def.taskId)) {
          previouslySeeded.add(def.taskId);
          seededChanged = true;
        }
        const currentHash = sha256Hex(existing.prompt);
        const lastSyncedHash = promptHashes[existing.id] ?? promptHashes[def.taskId];

        if (currentHash === canonicalHash) {
          if (promptHashes[existing.id] !== canonicalHash) {
            promptHashes[existing.id] = canonicalHash;
            hashesChanged = true;
          }
          continue;
        }

        if (lastSyncedHash === CUSTOM_PROMPT_SENTINEL) {
          continue;
        }

        const eligibleForRefresh =
          lastSyncedHash !== undefined
            ? currentHash === lastSyncedHash
            : isUneditedShippedBuiltInTask(def, existing);

        if (!eligibleForRefresh) {
          // Preserve hand-edited or unknown-provenance prompts permanently.
          promptHashes[existing.id] = CUSTOM_PROMPT_SENTINEL;
          hashesChanged = true;
          continue;
        }

        if (existing.schedule.type !== "webhook") {
          const updated = yield* scheduledTasks
            .upsert({
              id: existing.id,
              expectedUpdatedAt: existing.updatedAt,
              requireExisting: true,
              projectId: existing.projectId,
              title: existing.title,
              prompt: def.prompt,
              schedule: existing.schedule,
              threadId: existing.threadId,
              threadMode: existing.threadMode,
              workspaceStrategy: existing.workspaceStrategy,
              modelSelection: existing.modelSelection,
              runtimeMode: existing.runtimeMode,
              interactionMode: existing.interactionMode,
              sendMode: existing.sendMode,
              enabled: existing.enabled,
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Failed to refresh built-in Context schedule prompt", {
                  taskId: existing.id,
                  cause,
                }),
              ),
              Effect.option,
            );
          if (Option.isSome(updated)) {
            promptHashes[existing.id] = canonicalHash;
            hashesChanged = true;
          }
        }
        continue;
      }

      // Respect user deletion: never recreate a built-in schedule the user removed.
      if (previouslySeeded.has(def.taskId)) {
        continue;
      }

      yield* ensureContextScheduleFolder(def.folderSlug).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to prepare built-in Context schedule folder", {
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
            Effect.logWarning("Failed to bootstrap built-in Context schedule project", {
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
          expectedUpdatedAt: null,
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
            Effect.logWarning("Failed to seed built-in Context schedule", {
              taskId: def.taskId,
              cause,
            }),
          ),
          Effect.option,
        );

      if (Option.isSome(created)) {
        previouslySeeded.add(def.taskId);
        seededChanged = true;
        promptHashes[created.value.task.id] = canonicalHash;
        hashesChanged = true;
        syncedScheduleIds.push(created.value.task.id);
      }
    }

    if (seededChanged) {
      const encoded = encodeStringArrayJson([...previouslySeeded].toSorted());
      if (Option.isSome(encoded)) {
        yield* writeKv(KV_SEEDED_TASKS_KEY, encoded.value).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to persist seeded built-in task IDs", { cause }),
          ),
        );
      }
    }
    if (hashesChanged) {
      const encodedHashes = encodeStringRecordJson(promptHashes);
      if (Option.isSome(encodedHashes)) {
        yield* writeKv(KV_PROMPT_HASHES_KEY, encodedHashes.value).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to persist built-in schedule prompt hashes", { cause }),
          ),
        );
      }
    }
    if (seededChanged || hashesChanged) {
      yield* Effect.logInfo("Synced built-in Context schedules", {
        syncedScheduleIds,
      });
    }
    return syncedScheduleIds as ReadonlyArray<string>;
  },
);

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
  const sql = yield* SqlClient.SqlClient;
  const memorySyncLock = Semaphore.makeUnsafe(1);
  const runtimeSyncLock = Semaphore.makeUnsafe(1);

  const workspacesRoot = contextWorkspacesRoot();
  const memoryDir = memoryDirForWorkspacesRoot(workspacesRoot);
  const memoryStore = new MemoryStore(memoryDir);
  const desktopMessaging = new LocalDesktopMessaging({
    workspacesRoot,
  });

  // Prime reactive memory-ownership cache from current settings and keep it live on changes.
  const initialSettings = yield* serverSettings.getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  setContextMemoryOwnedByT3(resolveContextMemoryOwner(initialSettings) === "t3");
  const changes = yield* serverSettings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach((next) =>
      Effect.sync(() => {
        setContextMemoryOwnedByT3(resolveContextMemoryOwner(next) === "t3");
      }),
    ),
    Effect.forkScoped,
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

  const getKernelOwnership = serverSettings.getSettings.pipe(
    Effect.map((settings) => {
      const ownership = resolveContextKernelOwnership(settings);
      setContextMemoryOwnedByT3(ownership.memoryOwner === "t3");
      return ownership;
    }),
    Effect.orElseSucceed(() => resolveContextKernelOwnership(undefined)),
  );

  const isMemoryOwnedByT3 = getKernelOwnership.pipe(
    Effect.map((ownership) => ownership.memoryOwner === "t3"),
  );

  const isWorkspaceOwnedByT3 = getKernelOwnership.pipe(
    Effect.map((ownership) => ownership.workspaceOwner === "t3"),
  );

  const isBuiltInSchedulesOwnedByT3 = getKernelOwnership.pipe(
    Effect.map((ownership) => ownership.builtInSchedulesOwner === "t3"),
  );

  const ensureMemoryInitialized = Effect.fn("ContextRuntimeService.ensureMemoryInitialized")(
    function* (providedSettings?: ServerSettingsValue) {
      const owned =
        providedSettings !== undefined
          ? resolveContextMemoryOwner(providedSettings) === "t3"
          : yield* isMemoryOwnedByT3;
      setContextMemoryOwnedByT3(owned);
      if (!owned) return;
      yield* Effect.try({
        try: () => {
          ensureWorkspaceMemoryReady(contextWorkspacesRoot());
        },
        catch: (cause) => new ContextBootstrapError({ cause }),
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to initialize Context shared memory directory", { cause }),
        ),
      );
    },
  );

  const bootstrapWorkspace = Effect.fn("ContextRuntimeService.bootstrapWorkspace")(function* (
    providedSettings?: ServerSettingsValue,
  ) {
    const settings =
      providedSettings ??
      (yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)));
    const ownership = resolveContextKernelOwnership(settings);
    setContextMemoryOwnedByT3(ownership.memoryOwner === "t3");
    if (ownership.workspaceOwner !== "t3") {
      if (ownership.memoryOwner === "t3") {
        yield* ensureMemoryInitialized(settings);
      }
      return null;
    }
    const runtimeMode = IS_LOCAL_CONTEXT_MODE ? ("local" as const) : ("hosted" as const);
    return yield* Effect.try({
      try: () =>
        bootstrapContextWorkspace({
          workspacesRoot: contextWorkspacesRoot(),
          runtimeMode,
          includeDesktopSkills: IS_LOCAL_CONTEXT_MODE,
          includeGitHubSkill: isContextGitHubAuthenticated(),
          initializeMemory: ownership.memoryOwner === "t3",
          mailAndCalendarHint:
            IS_LOCAL_CONTEXT_MODE && settings !== undefined
              ? mailAndCalendarHint(settings)
              : undefined,
        }),
      catch: (cause) => new ContextBootstrapError({ cause }),
    }).pipe(
      Effect.tap((result) =>
        Effect.logInfo("Bootstrapped Context workspace", {
          runtimeMode,
          workspacesRoot: result.workspacesRoot,
          skills: result.syncedSkills,
        }),
      ),
    );
  });

  const syncCoordinatorMemory = (
    threads: Pick<
      ThreadManagement.ThreadManagementService["Service"],
      "getThreadShell" | "sendToThread"
    >,
    providedSettings?: ServerSettingsValue,
  ): Effect.Effect<CoordinatorMemorySyncResult> =>
    memorySyncLock.withPermits(1)(
      Effect.gen(function* () {
        const owned =
          providedSettings !== undefined
            ? resolveContextMemoryOwner(providedSettings) === "t3"
            : yield* isMemoryOwnedByT3;
        if (!owned) {
          return { dispatched: false, version: 0, mode: "none" as const };
        }
        const shell = yield* threads
          .getThreadShell(CONTEXT_COORDINATOR_THREAD_ID)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.deletedAt !== null) {
          return { dispatched: false, version: memoryStore.peekVersion(), mode: "none" as const };
        }

        const deliveredRaw = yield* readKv(KV_MEMORY_SYNC_VERSION_KEY);
        const parsedDelivered =
          deliveredRaw !== null && /^\d+$/.test(deliveredRaw.trim())
            ? Number.parseInt(deliveredRaw.trim(), 10)
            : null;
        const sinceVersion =
          parsedDelivered !== null && Number.isSafeInteger(parsedDelivered) && parsedDelivered >= 0
            ? parsedDelivered
            : null;

        const synced = memoryStore.syncForPrompt({
          sinceVersion,
          mode: sinceVersion === null ? "snapshot" : "delta",
          ...(sinceVersion !== null ? { excludeActor: "coordinator" as const } : {}),
        });

        if (synced.block === null) {
          if (sinceVersion === null || synced.version > sinceVersion) {
            yield* writeKv(KV_MEMORY_SYNC_VERSION_KEY, String(synced.version));
          }
          return { dispatched: false, version: synced.version, mode: synced.mode };
        }

        const syncKey = `context-memory-sync:v${synced.version}`;
        const text = `[System: Shared memory sync - quiet background update, no user message needed]\n\n${synced.block}`;
        const sent = yield* threads
          .sendToThread({
            projectId: shell.projectId,
            commandId: CommandId.make(syncKey),
            threadId: shell.id,
            messageId: MessageId.make(syncKey),
            text,
            attachments: [],
            mode: "queue",
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to dispatch Coordinator background memory sync", {
                version: synced.version,
                mode: synced.mode,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );

        if (sent) {
          yield* writeKv(KV_MEMORY_SYNC_VERSION_KEY, String(synced.version));
        }
        return { dispatched: sent, version: synced.version, mode: synced.mode };
      }),
    );

  const withSyncLock: ContextRuntimeServiceShape["withSyncLock"] = Effect.fn(
    "ContextRuntimeService.withSyncLock",
  )(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
    return yield* runtimeSyncLock.withPermits(1)(effect);
  });

  return ContextRuntimeService.of({
    memoryStore,
    desktopMessaging,
    isMemoryOwnedByT3,
    isWorkspaceOwnedByT3,
    isBuiltInSchedulesOwnedByT3,
    getKernelOwnership,
    ensureMemoryInitialized,
    bootstrapWorkspace,
    withSyncLock,
    syncCoordinatorMemory,
  });
});

export const layer = CONTEXT_MODE
  ? Layer.effect(ContextRuntimeService, makeContextRuntimeService)
  : Layer.empty;
