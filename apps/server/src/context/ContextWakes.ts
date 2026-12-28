/**
 * Unified, idempotent in-process wake pipe (`POST /api/context/wakes`).
 * Persists `wakeId` receipts in `ContextStore` and dispatches `fresh_thread`, `resume_thread`
 * (queued so wakes never answer an open user question), or `scheduled_task`.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Wake keys need a deterministic digest, not random bytes.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ProviderRole } from "@t3tools/contracts/orchestrationV2";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { DEFAULT_COORDINATOR_MODEL } from "./ContextCoordinator.ts";
import { contextWorkerWorkspace, ensureContextWorkerFolder } from "./ContextMode.ts";
import { ContextStore } from "./ContextStore.ts";
import { ContextUsageFallback } from "./ContextUsageFallback.ts";

const WakeTargetFreshThread = Schema.Struct({
  kind: Schema.Literal("fresh_thread"),
  prompt: TrimmedNonEmptyString,
  title: Schema.optional(TrimmedNonEmptyString),
  projectId: Schema.optional(ProjectId),
  modelSelection: Schema.optional(ModelSelection),
});

const WakeTargetResumeThread = Schema.Struct({
  kind: Schema.Literal("resume_thread"),
  threadId: ThreadId,
  prompt: TrimmedNonEmptyString,
  modelSelection: Schema.optional(ModelSelection),
  freshContext: Schema.optional(Schema.Boolean),
  /** Best-effort delivery role: Codex injects `developer` via `thread/inject_items`; other adapters keep user role with host-wake attribution. */
  role: Schema.optional(OrchestrationV2ProviderRole),
});

const WakeTargetScheduledTask = Schema.Struct({
  kind: Schema.Literal("scheduled_task"),
  scheduledTaskId: ScheduledTaskId,
  promptPrefix: Schema.optional(Schema.String),
  onlyIfEnabled: Schema.optional(Schema.Boolean),
  onlyIfNeverDispatched: Schema.optional(Schema.Boolean),
});

export const ContextWakeTarget = Schema.Union([
  WakeTargetFreshThread,
  WakeTargetResumeThread,
  WakeTargetScheduledTask,
]);
export type ContextWakeTarget = typeof ContextWakeTarget.Type;

export const ContextWakeRequest = Schema.Struct({
  wakeId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  source: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  target: ContextWakeTarget,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type ContextWakeRequest = typeof ContextWakeRequest.Type;

export interface ContextWakeSuccessPayload {
  readonly targetKind: ContextWakeTarget["kind"];
  readonly threadId: string | null;
  readonly runId?: string;
  readonly delivery?: string;
  readonly scheduledTaskId?: string;
  readonly skipped?: "disabled" | "already_ran" | "filtered";
  readonly lastRunStatus?: string;
}

export type ContextWakeOutcome =
  | ({
      readonly ok: true;
      readonly deduplicated: boolean;
      readonly wakeId: string;
    } & ContextWakeSuccessPayload)
  | {
      readonly ok: false;
      readonly status: number;
      readonly errorCode: string;
      readonly message: string;
    };

const inFlightWakes = new Map<string, Deferred.Deferred<ContextWakeOutcome>>();

const extractScheduledFireKey = (request: ContextWakeRequest): string | null => {
  if (request.target.kind !== "scheduled_task") return null;
  const rawFireId = request.metadata?.fireId;
  if (typeof rawFireId !== "string") return null;
  const fireId = rawFireId.trim();
  if (fireId.length === 0) return null;
  return JSON.stringify([request.target.scheduledTaskId, fireId]);
};

const inFlightKeysFor = (wakeId: string, fireKey: string | null): ReadonlyArray<string> => {
  const primary = `wake:${wakeId}`;
  return fireKey === null ? [primary] : [primary, `fire:${fireKey}`];
};

const resolveWorkerProject = Effect.fn("ContextWakes.resolveWorkerProject")(function* (
  requestedProjectId: ProjectId | undefined,
) {
  const projects = yield* ProjectService.ProjectService;
  if (requestedProjectId !== undefined) {
    const found = yield* projects.getById(requestedProjectId);
    if (Option.isNone(found)) return null;
    return found.value;
  }
  yield* ensureContextWorkerFolder();
  const workspaceRoot = contextWorkerWorkspace();
  const random = yield* SecureRandom.SecureRandom;
  const { project } = yield* projects
    .bootstrap({
      commandId: CommandId.make(yield* random.uuidV4()),
      projectId: ProjectId.make(yield* random.uuidV4()),
      title: "Context Worker",
      workspaceRoot,
      createWorkspaceRootIfMissing: true,
    })
    .pipe(
      Effect.catchTags({
        ProjectConflictError: (error) =>
          projects.getByWorkspaceRoot(workspaceRoot).pipe(
            Effect.flatMap(
              Option.match({
                onSome: (found) => Effect.succeed({ project: found, created: false as const }),
                onNone: () => Effect.fail(error),
              }),
            ),
          ),
      }),
    );
  return project;
});

const resolveWakeModelSelection = Effect.fn("ContextWakes.resolveWakeModelSelection")(function* (
  requested: ModelSelection | undefined,
  projectId: ProjectId,
  project: { readonly id: ProjectId; readonly workspaceRoot: string; readonly settings?: unknown },
) {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const fallback = Option.getOrUndefined(yield* Effect.serviceOption(ContextUsageFallback));
  const preferred =
    requested ??
    resolveProjectSettings(settings, projectId, project as never).settings.defaultModelSelection ??
    (fallback === undefined ? null : yield* fallback.getCoordinatorPreferred) ??
    DEFAULT_COORDINATOR_MODEL;
  if (fallback === undefined) return preferred;
  const resolved = yield* fallback.resolveForSchedule(preferred, { projectId });
  return resolved.selection ?? preferred;
});

const parseStoredPayload = (
  raw: string,
  fallbackKind: ContextWakeTarget["kind"],
): ContextWakeSuccessPayload => {
  try {
    const parsed = JSON.parse(raw) as Partial<ContextWakeSuccessPayload>;
    return {
      targetKind: parsed.targetKind ?? fallbackKind,
      threadId: parsed.threadId ?? null,
      ...(parsed.runId === undefined ? {} : { runId: parsed.runId }),
      ...(parsed.delivery === undefined ? {} : { delivery: parsed.delivery }),
      ...(parsed.scheduledTaskId === undefined ? {} : { scheduledTaskId: parsed.scheduledTaskId }),
      ...(parsed.skipped === undefined ? {} : { skipped: parsed.skipped }),
      ...(parsed.lastRunStatus === undefined ? {} : { lastRunStatus: parsed.lastRunStatus }),
    };
  } catch {
    return { targetKind: fallbackKind, threadId: null };
  }
};

const encodeWakePayloadJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const executeWakeTarget = Effect.fn("ContextWakes.executeWakeTarget")(function* (
  request: ContextWakeRequest,
) {
  // Hash `wakeId` and namespace by target kind so arbitrary wake IDs can never collide with
  // internal derived command IDs such as `<commandId>:initial-message`.
  const wakeKey = NodeCrypto.createHash("sha256").update(request.wakeId).digest("hex").slice(0, 32);

  if (request.target.kind === "fresh_thread") {
    const commandId = CommandId.make(`context-wake:fresh:${wakeKey}`);
    const messageId = MessageId.make(`context-wake-message:fresh:${wakeKey}`);
    const target = request.target;
    const project = yield* resolveWorkerProject(target.projectId);
    if (project === null) {
      return {
        ok: false as const,
        status: 404,
        errorCode: "project_not_found",
        message: "Target project not found.",
      };
    }
    const modelSelection = yield* resolveWakeModelSelection(
      target.modelSelection,
      project.id,
      project,
    );
    const launched = yield* ThreadMessageIntake.launchThread({
      commandId,
      projectId: project.id,
      title: target.title ?? "Background Wake",
      titleRenamed: target.title !== undefined,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId,
        text: target.prompt,
        attachments: [],
      },
      createdBy: "system",
      creationSource: "server",
    });
    const run = launched.projection.runs.find((candidate) => candidate.userMessageId === messageId);
    return {
      ok: true as const,
      payload: {
        targetKind: "fresh_thread" as const,
        threadId: launched.threadId,
        ...(run === undefined ? {} : { runId: run.id }),
      },
    };
  }

  if (request.target.kind === "resume_thread") {
    const commandId = CommandId.make(`context-wake:resume:${wakeKey}`);
    const messageId = MessageId.make(`context-wake-message:resume:${wakeKey}`);
    const target = request.target;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const shell = yield* threads.getThreadShell(target.threadId);
    if (shell === null || shell.deletedAt !== null) {
      return {
        ok: false as const,
        status: 404,
        errorCode: "thread_not_found",
        message: "Target thread not found.",
      };
    }
    if (shell.archivedAt !== null) {
      return {
        ok: false as const,
        status: 409,
        errorCode: "thread_archived",
        message: "Target thread is archived.",
      };
    }
    // `mode: "queue"` enforces `dispatchMode: { type: "queue_after_active" }` + `explicitQueue: true`,
    // so a wake can never steer into an active turn or answer a pending user question.
    const sent = yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId,
      threadId: shell.id,
      messageId,
      text: target.prompt,
      attachments: [],
      mode: "queue",
      ...(target.modelSelection === undefined ? {} : { modelSelection: target.modelSelection }),
      ...(target.freshContext ? { freshContext: true } : {}),
      ...(target.role === undefined ? {} : { providerRole: target.role }),
      createdBy: "system",
      creationSource: "server",
    });
    return {
      ok: true as const,
      payload: {
        targetKind: "resume_thread" as const,
        threadId: shell.id,
        runId: sent.run.id,
        delivery: sent.delivery,
      },
    };
  }

  const target = request.target;
  const fireKey = extractScheduledFireKey(request);
  const scheduledWakeKey =
    fireKey === null
      ? wakeKey
      : NodeCrypto.createHash("sha256").update(`fire:${fireKey}`).digest("hex").slice(0, 32);
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const outcome = yield* scheduledTasks
    .runNow({
      id: target.scheduledTaskId,
      fireKey: scheduledWakeKey,
      webhookPayload: request.metadata ?? {},
      ...(target.onlyIfEnabled === undefined ? {} : { onlyIfEnabled: target.onlyIfEnabled }),
      ...(target.onlyIfNeverDispatched === undefined
        ? {}
        : { onlyIfNeverDispatched: target.onlyIfNeverDispatched }),
      ...(target.promptPrefix === undefined ? {} : { promptPrefix: target.promptPrefix }),
    })
    .pipe(
      Effect.map((result) => ({ ok: true as const, result })),
      Effect.catchIf(
        (error) => error.cause === undefined,
        (error) => Effect.succeed({ ok: false as const, message: error.message }),
      ),
    );
  if (!outcome.ok) {
    if (outcome.message === "Schedule task is already running.") {
      return {
        ok: false as const,
        status: 409,
        errorCode: "schedule_already_running",
        message: outcome.message,
      };
    }
    if (outcome.message === "Schedule task not found.") {
      return {
        ok: false as const,
        status: 404,
        errorCode: "schedule_not_found",
        message: outcome.message,
      };
    }
    return {
      ok: false as const,
      status: 422,
      errorCode: "schedule_rejected",
      message: outcome.message,
    };
  }
  if (
    outcome.result.skipped === undefined &&
    outcome.result.replayed !== true &&
    outcome.result.threadId === null
  ) {
    return {
      ok: false as const,
      status: 502,
      errorCode: "schedule_dispatch_failed",
      message: outcome.result.task.lastRunError ?? "Scheduled task dispatch failed.",
    };
  }
  return {
    ok: true as const,
    ...(outcome.result.replayed === true ? { replayed: true } : {}),
    payload: {
      targetKind: "scheduled_task" as const,
      scheduledTaskId: outcome.result.task.id,
      threadId: outcome.result.threadId,
      ...(outcome.result.skipped === undefined ? {} : { skipped: outcome.result.skipped }),
      lastRunStatus: outcome.result.task.lastRunStatus,
    },
  };
});

/**
 * Dispatches a wake request with persistent SQLite idempotency and in-flight deduplication.
 * Duplicate `wakeId`s return `{ ok: true, deduplicated: true, ... }` without re-dispatching.
 */
export const dispatchContextWake = Effect.fn("ContextWakes.dispatchContextWake")(function* (
  request: ContextWakeRequest,
  providedStore?: ContextStore["Service"],
) {
  const store = providedStore ?? Option.getOrUndefined(yield* Effect.serviceOption(ContextStore));
  if (store === undefined) {
    return {
      ok: false as const,
      status: 503,
      errorCode: "store_unavailable",
      message: "Context wake store is not active on this server.",
    };
  }
  const fireKey = extractScheduledFireKey(request);
  const inFlightKeys = inFlightKeysFor(request.wakeId, fireKey);

  const findExistingReceipt = Effect.gen(function* () {
    const byWakeId = yield* store.getWakeReceipt(request.wakeId);
    if (byWakeId !== null) return byWakeId;
    if (fireKey !== null) {
      const byFireKey = yield* store.getWakeReceiptByFireKey(fireKey);
      if (byFireKey !== null) return byFireKey;
    }
    return null;
  });

  const existing = yield* findExistingReceipt;
  if (existing !== null) {
    return {
      ok: true as const,
      deduplicated: true,
      wakeId: request.wakeId,
      ...parseStoredPayload(existing.resultJson, existing.targetKind as ContextWakeTarget["kind"]),
    };
  }

  for (const key of inFlightKeys) {
    const running = inFlightWakes.get(key);
    if (running !== undefined) {
      const settled = yield* Deferred.await(running);
      if (!settled.ok) return settled;
      return { ...settled, wakeId: request.wakeId, deduplicated: true };
    }
  }

  const deferred = yield* Deferred.make<ContextWakeOutcome>();
  for (const key of inFlightKeys) {
    inFlightWakes.set(key, deferred);
  }

  return yield* Effect.gen(function* () {
    // Re-check after acquiring the in-flight slot in case a previous caller just committed.
    const rechecked = yield* findExistingReceipt;
    if (rechecked !== null) {
      const deduped: ContextWakeOutcome = {
        ok: true,
        deduplicated: true,
        wakeId: request.wakeId,
        ...parseStoredPayload(
          rechecked.resultJson,
          rechecked.targetKind as ContextWakeTarget["kind"],
        ),
      };
      yield* Deferred.succeed(deferred, deduped);
      return deduped;
    }

    const result = yield* executeWakeTarget(request);
    if (!result.ok) {
      yield* Deferred.succeed(deferred, result);
      return result;
    }

    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const resultJson = encodeWakePayloadJson(result.payload);
    const source = request.source ?? "external";
    const inserted = yield* store.saveWakeReceipt(
      {
        wakeId: request.wakeId,
        source,
        targetKind: request.target.kind,
        resultJson,
        createdAt,
      },
      fireKey,
    );
    const outcome: ContextWakeOutcome = {
      ok: true,
      deduplicated: !inserted || ("replayed" in result && result.replayed === true),
      wakeId: request.wakeId,
      ...result.payload,
    };
    yield* Deferred.succeed(deferred, outcome);
    return outcome;
  }).pipe(
    Effect.onError(() =>
      Deferred.succeed(deferred, {
        ok: false,
        status: 500,
        errorCode: "failed",
        message: "The wake dispatch failed.",
      }).pipe(Effect.asVoid),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        for (const key of inFlightKeys) {
          if (inFlightWakes.get(key) === deferred) {
            inFlightWakes.delete(key);
          }
        }
      }),
    ),
  );
});
