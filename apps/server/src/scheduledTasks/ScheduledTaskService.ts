import {
  CommandId,
  MessageId,
  ScheduledTaskId,
  ThreadId,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  managedPolicyDeniedMessage,
  managedRuntimeModeDenial,
} from "@t3tools/contracts/managedPolicy";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import {
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskWebhookDeliveryId,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  usageLimitContinuationChain,
  usageLimitRecoveryResetAt,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { MAX_OVERDUE_ARM_MS } from "../orchestration-v2/usageLimitRecovery.ts";
import {
  CONTEXT_MODE,
  CONTEXT_WATCHDOG_MANAGED_TITLES,
  CONTEXT_WATCHDOG_TASK_ID,
  isContextBuiltInScheduleTask,
  isContextWatchdogManagedTask,
} from "../context/ContextMode.ts";
import { ContextStore } from "../context/ContextStore.ts";
import { ContextUsageFallback, selectionAttemptKey } from "../context/ContextUsageFallback.ts";
import {
  convertFixedTimeScheduleTimeZone,
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  makeSlotCorrections,
  nextScheduledRunAt,
  rezonedFixedTimeSlot,
} from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  resolveWebhookReplayClaim,
  webhookReplayKey,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import { routineSpan } from "@t3tools/shared/observability";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const directRunFireKey = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime, trigger: string) =>
  `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;
const directRunCommandIds = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime) =>
  ["scheduled", "manual"].map(
    (trigger) => `scheduled-task:${directRunFireKey(taskId, startedAt, trigger)}`,
  );
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const GATE_TIMEOUT = "60 seconds";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const ScheduleJson = Schema.fromJsonString(ScheduledTask.fields.schedule);
const decodeScheduleJson = Schema.decodeUnknownEffect(ScheduleJson);
const encodeScheduleJson = Schema.encodeSync(ScheduleJson);
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeDeliveryIdsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeCreatedFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ThreadReference),
);
const ModelSelectionJson = Schema.fromJsonString(ScheduledTask.fields.modelSelection);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(ModelSelectionJson);
const encodeModelSelectionJson = Schema.encodeEffect(ModelSelectionJson);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly send_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_from_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly last_run_queued: number;
  readonly pending_outcome_message_id: MessageId | null;
  readonly run_count: number;
  readonly gate_script: string | null;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
}

interface WebhookDeliverySummaryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly headers_json: string;
  readonly body_bytes: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly pending_window: number;
  readonly error: string | null;
}

interface WebhookDeliveryRow extends WebhookDeliverySummaryRow {
  readonly query: string;
  readonly body: string;
  readonly body_truncated: number;
  readonly rendered_prompt: string | null;
}

type UpsertInput = ScheduledTaskUpsertInput & {
  /** When provided, require this exact stored version, or absence for null. */
  readonly expectedUpdatedAt?: string | null | undefined;
};

export const SCHEDULE_CONFLICT = Symbol("ScheduleConflict");

function scheduleConflict(id: ScheduledTaskId) {
  return taskError("Schedule changed since it was read.", { taskId: id, cause: SCHEDULE_CONFLICT });
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly find: (id: ScheduledTaskId) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    /** Like `find`, but waits out a run in progress so `nextRunAt` reflects its completion. */
    readonly findSettled: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: UpsertInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    /** Moves independent tasks still targeting `fromInstanceId` onto `modelSelection`, clearing any bound thread so the next run launches on the new provider. */
    readonly retargetProvider: (input: {
      readonly fromInstanceId: ProviderInstanceId;
      readonly modelSelection: ModelSelection;
    }) => Effect.Effect<
      { readonly updatedTaskIds: ReadonlyArray<ScheduledTaskId> },
      ScheduledTaskError
    >;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /**
     * Deletes only tasks that still target this thread, including their webhook deliveries, and
     * ends the unfinished run of a task that opened it.
     */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed or was skipped; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput & {
        readonly onlyIfEnabled?: boolean;
        readonly onlyIfNeverDispatched?: boolean;
        readonly promptPrefix?: string;
        /** Stable caller-supplied key for crash-safe idempotent replay (e.g. from `/api/context/wakes`). */
        readonly fireKey?: string;
        /**
         * JSON payload for in-process wake dispatch of unsigned webhook tasks (e.g. Clerk-bridged
         * `schedule_fire` via `/api/context/wakes`). When omitted, webhook tasks are still rejected.
         */
        readonly webhookPayload?: Readonly<Record<string, unknown>>;
      },
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & {
        readonly threadId: ThreadId | null;
        readonly skipped?: "disabled" | "already_ran" | "filtered";
        readonly replayed?: boolean;
      },
      ScheduledTaskError
    >;
    /** Recomputes `nextRunAt` for enabled `fixed_time` tasks without an explicit `timeZone`. */
    readonly recomputeDefaultTimeZoneSchedules?: () => Effect.Effect<
      { readonly updatedTaskIds: ReadonlyArray<ScheduledTaskId> },
      ScheduledTaskError
    >;
    /** Persists legacy Watchdog Scout IDs, clears their timers, and restores unrelated timers cleared by earlier title-only matching. */
    readonly reconcileWatchdogManagedTimers?: () => Effect.Effect<void, ScheduledTaskError>;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const PREPARATION_RETRY_MIN_MS = 60 * 1_000;
const PREPARATION_RETRY_MAX_MS = 60 * 60 * 1_000;
const PREPARATION_RETRY_WINDOW_MS = RUN_OUTCOME_WAIT_MS;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const MAX_SCHEDULE_FALLBACK_HOPS = 4;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule"> & {
    readonly id?: ScheduledTaskId;
    readonly title?: string;
    readonly prompt?: string;
    readonly threadMode?: ScheduledTask["threadMode"];
    readonly runtimeMode?: ScheduledTask["runtimeMode"];
  },
  from: DateTime.DateTime,
  defaultTimeZone?: string,
  managedTaskIds?: ReadonlySet<string>,
  intervalDueAt?: string | null,
): string | null {
  if (!task.enabled) return null;
  if (CONTEXT_MODE && isContextWatchdogManagedTask(task, managedTaskIds)) {
    return null;
  }
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    // An interval keeps the cadence of the slot that was due.
    const dueAt =
      task.schedule.type === "interval" && intervalDueAt != null
        ? Option.getOrUndefined(DateTime.make(intervalDueAt))
        : undefined;
    const next = nextScheduledRunAt(task.schedule, from, dueAt, defaultTimeZone);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt"> & {
    readonly id?: ScheduledTaskId;
    readonly title?: string;
    readonly prompt?: string;
    readonly threadMode?: ScheduledTask["threadMode"];
    readonly runtimeMode?: ScheduledTask["runtimeMode"];
  },
  now: DateTime.Zoned,
  defaultTimeZone?: string,
  managedTaskIds?: ReadonlySet<string>,
  intervalDueAt?: string | null,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt))
    return nextRunAt(task, now, defaultTimeZone, managedTaskIds, intervalDueAt);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
    defaultTimeZone,
    managedTaskIds,
    intervalDueAt,
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  if (isOrchestratorDispatchError(failure) && typeof failure.cause === "string") {
    return userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure);
  }
  // A launch's string causes are its own short reasons, such as "Project no longer exists.";
  // its message only names the command id and step.
  if (isThreadLaunchError(failure) && typeof failure.cause === "string") {
    return failure.cause;
  }
  return errorMessage(failure);
}

/** A thread that moved to another environment refuses every later run here too. */
function threadMovedAway(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.squash(cause);
  return isOrchestratorThreadMovedError(failure) && failure.state === "departed";
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      sendMode: row.send_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      ...(row.created_from_json === null
        ? {}
        : { createdFrom: yield* decodeCreatedFromJson(row.created_from_json) }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      ...(row.last_run_queued === 1 ? { lastRunQueued: true } : {}),
      ...(row.pending_outcome_message_id === null || row.last_run_status !== "succeeded"
        ? {}
        : { lastRunInProgress: true }),
      runCount: row.run_count,
      ...(row.gate_script === null ? {} : { gateScript: row.gate_script }),
      ...(webhook === undefined ? {} : { webhook }),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      if (task.nextRunAt === null) continue;
      const dueAt = DateTime.make(task.nextRunAt);
      if (Option.isNone(dueAt)) {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      } else if (DateTime.isLessThanOrEqualTo(dueAt.value, now)) {
        // Expanded years such as +010000 sort before ordinary ISO dates in SQLite.
        tasks.push(task);
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    // Every outcome write names its own run, so a newer run's watch replaces the task's last one.
    // A steering task would otherwise leave one watch per occurrence on a turn that never ends.
    const outcomeWatches = yield* FiberMap.make<ScheduledTaskId>();
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const contextFallback = CONTEXT_MODE
      ? Option.getOrUndefined(yield* Effect.serviceOption(ContextUsageFallback))
      : undefined;
    const contextStore = CONTEXT_MODE
      ? Option.getOrUndefined(yield* Effect.serviceOption(ContextStore))
      : undefined;
    const getDefaultTimeZone = () =>
      contextStore === undefined
        ? Effect.undefined
        : Effect.map(contextStore.getUserTimeZone(), (tz) => tz ?? undefined);
    const getWatchdogManagedIds = () =>
      contextStore === undefined
        ? Effect.succeed<ReadonlySet<string> | undefined>(undefined)
        : contextStore.getWatchdogManagedTaskIds();
    const withDefaultTimeZoneLock = <A, E, R>(
      schedule: ScheduledTask["schedule"],
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      contextStore !== undefined &&
      schedule.type === "fixed_time" &&
      schedule.timeZone === undefined
        ? contextStore.withTimeZoneLock(effect)
        : effect;
    const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    // Scratch, and a plain folder holding no repository, cannot hold a worktree; a plain
    // folder that holds repositories gets a task folder, as a hand-started thread does.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since changed, still carry a worktree strategy.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        if (strategy.type !== "worktree") return strategy;
        if (yield* managedFolders.isScratchProject(projectId)) return { type: "root" } as const;
        if ((strategy.repositories ?? []).length > 0) return strategy;
        if (!(yield* threadLaunch.isNonGitProject(projectId))) return strategy;
        const resolved = yield* threadLaunch
          .resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: strategy })
          .pipe(Effect.orElseSucceed(() => strategy));
        return resolved.type === "root" ? resolved : strategy;
      },
    );
    // A gate runs a host shell before the orchestrator can enforce the thread's mode.
    const gateDenial = CONTEXT_MODE
      ? managedRuntimeModeDenial(managedPolicy.summary, "full-access")
      : undefined;
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    // Include creation time so late deliveries cannot decrement a recreated task's count.
    const webhookQueued = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    // Ref-counted live in-process replay claims so both `/api/context/wakes` and `/api/hooks`
    // distinguish live in-flight deliveries from abandoned pre-accept claims left after a restart.
    const activeWakeReplayDeliveries = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const activeHttpReplayDeliveries = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const activeRelayDeliveries = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const replayClaimLiveness = {
      isLiveWakeClaim: (deliveryId: string) =>
        Ref.get(activeWakeReplayDeliveries).pipe(
          Effect.map((active) => (active.get(deliveryId) ?? 0) > 0),
        ),
      isLiveHttpClaim: (deliveryId: string) =>
        Ref.get(activeHttpReplayDeliveries).pipe(
          Effect.map((active) => (active.get(deliveryId) ?? 0) > 0),
        ),
    };
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    const WAKE_SETTLE_DELAY_NS = 15_000_000_000n;
    const WALL_CLOCK_JUMP_THRESHOLD_MS = 30_000;
    const wakeSettleUntilNs = yield* Ref.make(0n);
    const lastPollFinishedAtMs = yield* Ref.make<number | null>(null);
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const hostPowerMonitor = yield* Effect.serviceOption(HostPowerMonitor.HostPowerMonitor);
    if (Option.isSome(hostPowerMonitor)) {
      const wasSuspended = yield* Ref.make(false);
      yield* hostPowerMonitor.value.streamChanges.pipe(
        Stream.runForEach((snapshot) =>
          Effect.gen(function* () {
            const previouslySuspended = yield* Ref.getAndSet(wasSuspended, snapshot.suspended);
            if (previouslySuspended && !snapshot.suspended) {
              const resumedAtNs = yield* Clock.currentTimeNanos;
              yield* Ref.set(wakeSettleUntilNs, resumedAtNs + WAKE_SETTLE_DELAY_NS);
              yield* dueTasks.invalidate;
            }
          }),
        ),
        Effect.forkIn(serviceScope),
      );
    }

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTaskWithOutcome = Effect.fn("ScheduledTaskService.findTask")(function* (
      id: ScheduledTaskId,
      origin?: WebhookOrigin | null,
    ) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        task: withPolicy(
          yield* decodeRow(row, origin === undefined ? yield* readWebhookOrigin : origin),
        ),
        pendingMessageId: row.pending_outcome_message_id,
      };
    });

    const findTask = (id: ScheduledTaskId, origin?: WebhookOrigin | null) =>
      findTaskWithOutcome(id, origin).pipe(Effect.map((found) => found?.task ?? null));

    // A run's turn can finish before runTask records it, so wait for the completion write.
    const findSettled = Effect.fn("ScheduledTaskService.findSettled")(function* (
      id: ScheduledTaskId,
    ) {
      // Subscribe before reading so a write between the read and the wait still wakes it.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      while (true) {
        const task = yield* findTask(id);
        if (task?.lastRunStatus !== "running") return task;
        yield* PubSub.take(subscription);
      }
    }, Effect.scoped);

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      sendMode: ScheduledTaskUpsertInput["sendMode"],
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
    ) =>
      sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          send_mode,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_from_json,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          gate_script,
          webhook_token,
          webhook_secret
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${task.sendMode},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdFrom === undefined ? null : JSON.stringify(task.createdFrom)},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${task.gateScript ?? null},
          ${webhook.token},
          ${webhook.secret}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = CASE
            WHEN excluded.thread_mode = 'new_thread' THEN NULL
            WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
            WHEN excluded.thread_mode != 'continue'
              AND json_valid(scheduled_tasks.model_selection_json)
              AND json_valid(excluded.model_selection_json)
              AND COALESCE(
                json_extract(scheduled_tasks.model_selection_json, '$.instanceId'),
                json_extract(scheduled_tasks.model_selection_json, '$.provider')
              ) != COALESCE(
                json_extract(excluded.model_selection_json, '$.instanceId'),
                json_extract(excluded.model_selection_json, '$.provider')
              )
            THEN excluded.thread_id
            ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
          END,
          thread_mode = excluded.thread_mode,
          send_mode = COALESCE(${sendMode ?? null}, scheduled_tasks.send_mode),
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          gate_script = excluded.gate_script,
          -- Concurrent saves can share a millisecond. Advance from the row under the writer lock.
          updated_at = CASE
            WHEN excluded.updated_at > scheduled_tasks.updated_at THEN excluded.updated_at
            ELSE strftime('%Y-%m-%dT%H:%M:%fZ', scheduled_tasks.updated_at, '+0.001 seconds')
          END,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile.
          next_run_at = CASE
            WHEN ${keptSchedule === null ? 0 : 1} = 1
              AND scheduled_tasks.schedule_json IN (
                excluded.schedule_json,
                ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
              )
              AND scheduled_tasks.enabled = excluded.enabled
            -- A waiting preparation retry would run the prompt as it was sent before this save.
            THEN CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE scheduled_tasks.next_run_at END
            ELSE excluded.next_run_at
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = (id: ScheduledTaskId, startedAtIso: string, webhookDeliveryId?: string) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_status = 'running',
            last_run_error = NULL,
            last_run_queued = 0,
            pending_outcome_thread_id = NULL,
            pending_outcome_message_id = NULL
        WHERE task_id = ${id}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0 ? Effect.void : taskError("Schedule task not found.", { taskId: id }),
        ),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      /** The thread accepted the message but its turn has not taken it yet. */
      readonly queued: boolean;
      readonly startedAtIso: string;
      readonly disable: boolean;
      readonly pendingOutcome: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
      } | null;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            ${input.disable ? sql`enabled = 0,` : sql``}
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            last_run_queued = ${input.queued ? 1 : 0},
            pending_outcome_thread_id = ${input.pendingOutcome?.threadId ?? null},
            pending_outcome_message_id = ${input.pendingOutcome?.messageId ?? null},
            run_count = run_count + 1
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    const usedOnce = sql`json_extract(schedule_json, '$.type') = 'once'
      AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))`;
    // A used one-time task has a next run only while the run that holds its prompt waits to
    // prepare its workspace again. Whatever ends that wait must clear the slot with it:
    // left behind, it would send the prompt a second time as an ordinary launch.
    const awaitsPreparationRetry = sql`(next_run_at IS NOT NULL
      AND pending_outcome_message_id IS NOT NULL AND last_run_status = 'failed' AND ${usedOnce})`;

    // Recover a first binding before the running marker goes. The queued snapshot predates the
    // mode chosen at dispatch. An edit or pause since then moves updated_at and wins; a task
    // that was already paused when Run now started is still recovered.
    // A timed run or Run now keys its launch by its start instead of a delivery.
    const recoveredThread = (directRunIds: ReadonlyArray<string>) => sql`
      CASE WHEN last_run_status = 'running' AND thread_id IS NULL AND thread_mode != 'new_thread'
        AND updated_at = last_run_at
      THEN (
        SELECT t.thread_id FROM orchestration_command_receipts r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.aggregate_id
        WHERE (r.command_id = 'scheduled-task:' || scheduled_tasks.task_id
            || ':webhook:' || scheduled_tasks.last_run_webhook_delivery_id
          OR (scheduled_tasks.last_run_webhook_delivery_id IS NULL
            AND r.command_id IN ${sql.in(directRunIds)}))
          AND r.status = 'accepted' AND r.command_type = 'thread.create'
          AND t.project_id = scheduled_tasks.project_id AND t.deleted_at IS NULL
      ) ELSE thread_id END
    `;
    const recoveredWebhookThread = recoveredThread([]);

    // Releases whose write failed, retried on each poll. Keyed by run, not task: a later run
    // that fails before it marks the row must not replace the release the row still needs.
    const failedReleases = new Map<string, Effect.Effect<boolean>>();
    // Startup recoveries whose write failed, by task id. A new run that takes the row drops its entry.
    const startupRetries = new Map<string, Effect.Effect<boolean>>();
    const releaseKey = (taskId: ScheduledTaskId, startedAtIso: string) =>
      `${taskId}:${startedAtIso}`;

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        keepCadence: boolean,
        persistedWebhook: boolean,
      ) {
        const now = yield* localNow;
        const runCommandIds = directRunCommandIds(task.id, DateTime.makeUnsafe(startedAtIso));
        // As when a run completes: read the origin first, then read and write the task in
        // one transaction, so a pause, resume or edit cannot land in between.
        const origin = yield* readWebhookOrigin;
        const release = sql.withTransaction(
          Effect.gen(function* () {
            const [defaultTimeZone, managedIds] = yield* Effect.all([
              getDefaultTimeZone(),
              getWatchdogManagedIds(),
            ]);
            const reread = yield* Effect.result(findTask(task.id, origin));
            if (Result.isSuccess(reread) && reread.success === null) return false;
            const source =
              Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
            const keepIntervalSlot = keepCadence || !isSameSchedule(task.schedule, source.schedule);
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = ${message},
                  thread_id = ${recoveredThread(runCommandIds)},
                  next_run_at = ${nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, now, defaultTimeZone, managedIds, keepIntervalSlot ? source.nextRunAt : null)},
                  updated_at = ${iso(now)},
                  run_count = run_count + ${persistedWebhook ? 0 : 1}
              WHERE task_id = ${task.id} AND last_run_status = 'running' AND last_run_at = ${startedAtIso}
            `;
            return true;
          }),
        );
        const released = yield* contextStore === undefined
          ? release
          : contextStore.withTimeZoneLock(release);
        if (released) yield* notifyChanged;
      },
      (effect, task, startedAtIso, _message, _keepCadence, _persistedWebhook) =>
        effect.pipe(
          Effect.catch((cause) => {
            failedReleases.set(releaseKey(task.id, startedAtIso), Effect.isSuccess(effect));
            return Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            });
          }),
        ),
    );

    // Reads only queued runs (and, for fresh-session tasks, any runs awaiting background work)
    // plus their messages, so the cost per due interval stays bounded regardless of run history.
    const unfinishedOccurrence = Effect.fn("ScheduledTaskService.unfinishedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      freshSession: boolean,
    ) {
      const { runs: queuedRuns, providerThreads } = freshSession
        ? yield* threadManagement.getThreadRecords(threadId, ["runs", "providerThreads"], {
            runStatuses: ["queued"],
            providerThreadsWithPendingBackgroundTasksOnly: true,
          })
        : {
            ...(yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued"],
            })),
            providerThreads: [],
          };
      const queued = queuedRuns.filter((run) => run.status === "queued");
      // A fresh session leaves the previous one alive, so an occurrence still waiting on its
      // background work would resume beside the next one.
      const awaitingRunIds = new Set(
        freshSession
          ? providerThreads.flatMap((providerThread) =>
              (providerThread.pendingBackgroundTasks ?? []).flatMap((task) =>
                task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                  ? [task.runId]
                  : [],
              ),
            )
          : [],
      );
      const awaiting =
        awaitingRunIds.size === 0
          ? []
          : (yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runIds: [...awaitingRunIds],
            })).runs.filter((run) => awaitingRunIds.has(run.id));
      if (queued.length === 0 && awaiting.length === 0) return null;
      const candidateMessageIds = new Set([...queued, ...awaiting].map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...candidateMessageIds],
      });
      const taskMessages = new Map(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => [message.id, message] as const),
      );
      const occurrences = queued
        .filter((run) => taskMessages.has(run.userMessageId))
        .toSorted((left, right) => left.ordinal - right.ordinal);
      const [firstQueued] = occurrences;
      const message = firstQueued && taskMessages.get(firstQueued.userMessageId);
      return occurrences.some((run) => run.queueHeld === true)
        ? { state: "held" as const }
        : firstQueued !== undefined && message !== undefined
          ? { state: "queued" as const, runId: firstQueued.id, message }
          : awaiting.some((run) => taskMessages.has(run.userMessageId))
            ? { state: "awaiting" as const }
            : null;
    });

    // The run already started the thread, so a failed write only costs the binding.
    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        yield* sql`
          UPDATE scheduled_tasks SET thread_id = ${threadId}
          WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
            AND project_id = ${task.projectId}
            AND thread_id IS NULL AND thread_mode != 'new_thread'
            AND json_valid(model_selection_json)
            AND COALESCE(
              json_extract(model_selection_json, '$.instanceId'),
              json_extract(model_selection_json, '$.provider')
            ) = ${task.modelSelection.instanceId}
        `;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    // A dispatch is recorded once accepted; the turn can still fail, so follow it (from the
    // pending_outcome columns again after a restart). A one-time task whose turn completed at
    // or after its runAt is spent, so it is removed; its thread stays. A paused task always
    // has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      initialMessageId: MessageId,
    ) {
      // Context Mode's usage-limit fallback re-dispatches the prompt as a new message, which
      // this watch then follows, so the message is not fixed for the watch's lifetime.
      let messageId = initialMessageId;
      let originalPrompt: string | null = null;
      const attempted = new Set<string>();
      let hops = 0;
      let occurrenceDidWork = false;
      const finished = Effect.suspend(() =>
        sql`
          UPDATE scheduled_tasks
          SET next_run_at = CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE next_run_at END,
              pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
          WHERE task_id = ${taskId} AND pending_outcome_message_id = ${messageId}
          RETURNING task_id
        `.pipe(Effect.flatMap((rows) => (rows.length > 0 ? notifyChanged : Effect.void))),
      );
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return yield* finished;
      const thread = { projectId: shell.projectId, threadId };
      const readMessageRunId = Effect.suspend(() =>
        threadManagement
          .getProjectThreadRecords(thread, ["messages"], { messageIds: [messageId] })
          .pipe(
            Effect.map(
              ({ messages }) => messages.find((message) => message.id === messageId)?.runId,
            ),
          ),
      );
      const clearHeldWarning = (fromContinuation = false) =>
        sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'succeeded', last_run_error = NULL
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_status = 'failed'
            ${fromContinuation ? sql`` : sql`AND last_run_error = ${HELD_OCCURRENCE_ERROR}`}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      const readRunsFrom = (startRunId: RunId) =>
        threadManagement
          .getProjectThreadRecords(thread, ["runs"], { latestRunLimit: 25 })
          .pipe(
            Effect.flatMap(({ runs: recent }) =>
              recent.some((candidate) => candidate.id === startRunId)
                ? Effect.succeed(recent)
                : threadManagement
                    .getProjectThreadRecords(thread, ["runs"])
                    .pipe(Effect.map(({ runs }) => runs)),
            ),
          );
      const isUnsentCancelledRetry = (candidate: OrchestrationV2Run) =>
        candidate.status === "cancelled" &&
        candidate.startedAt === null &&
        (candidate.usageLimitContinuationOfRunId !== undefined ||
          candidate.manualContinuationOfRunId !== undefined);
      const followContinuation = (
        start: OrchestrationV2Run,
        runs: ReadonlyArray<OrchestrationV2Run>,
      ) => {
        const ordered = runs.toSorted((left, right) => left.ordinal - right.ordinal);
        let active = start;
        for (const seen = new Set<RunId>([start.id]); ;) {
          const next = ordered.find(
            (candidate) =>
              !seen.has(candidate.id) &&
              !isUnsentCancelledRetry(candidate) &&
              (candidate.restartContinuationOfRunId === active.id ||
                candidate.usageLimitContinuationOfRunId === active.id ||
                (active.status === "failed" && candidate.manualContinuationOfRunId === active.id)),
          );
          if (next === undefined) return active;
          seen.add(next.id);
          active = next;
        }
      };
      // The task reads as queued while its message waits in a queued run, whichever run that is.
      const markQueued = (queued: boolean) =>
        sql`
          UPDATE scheduled_tasks SET last_run_queued = ${queued ? 1 : 0}
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_queued != ${queued ? 1 : 0}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      // Each wait is bounded, so a message can wait in the queue or a turn for any length of
      // time. A newer run of the task replaces this watch, and a deleted task ends it.
      while (true) {
        const [stillThisRun] = yield* sql<{ readonly retrying: number }>`
          SELECT ${awaitsPreparationRetry} AS retrying FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
        `;
        if (stillThisRun === undefined) return;
        const afterSequence = yield* threadManagement.getThreadEventSequence(threadId);
        const messageRunId = yield* readMessageRunId;
        if (messageRunId == null) {
          if (yield* markQueued(false)) yield* notifyChanged;
          return yield* finished;
        }
        const runs = yield* readRunsFrom(messageRunId);
        const baseRun = runs.find((candidate) => candidate.id === messageRunId);
        if (baseRun === undefined) return yield* finished;
        const current = followContinuation(baseRun, runs);
        const runId = current.id;
        const isContinuation = runId !== messageRunId;
        // A declined steer, or one the turn ended without reading, requeues the message as its
        // own run; Send now moves it into the running turn.
        const movedToNewRun = Stream.merge(
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.created",
          }),
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.updated",
          }),
        ).pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "run.created" || event.type === "run.updated") &&
              event.payload.userMessageId === messageId &&
              event.payload.id !== messageRunId,
          ),
          Stream.runHead,
          Effect.as(null),
        );
        const queued = current.status === "queued";
        // A run that already ended is recorded below in one write, so it never reads as
        // succeeded with Queued cleared in between.
        // The thread's own Retry prepared the run again before the scheduler did.
        if (
          stillThisRun.retrying === 1 &&
          current.status !== "failed" &&
          (yield* sql`
            UPDATE scheduled_tasks
            SET next_run_at = NULL, last_run_status = 'succeeded', last_run_error = NULL
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND pending_outcome_message_id = ${messageId} AND ${awaitsPreparationRetry}
            RETURNING task_id
          `).length > 0
        )
          yield* notifyChanged;
        if (!ThreadManagementService.isTerminalRunStatus(current.status)) {
          const changed = yield* markQueued(queued);
          if ((!queued && (yield* clearHeldWarning(isContinuation))) || changed)
            yield* notifyChanged;
        }
        const run = yield* Effect.raceFirst(
          threadManagement
            .waitForThread({
              ...thread,
              runId,
              timeoutMs: RUN_OUTCOME_WAIT_MS,
              untilStarted: queued,
            })
            .pipe(Effect.map(({ run }) => run)),
          movedToNewRun,
        );
        if (run === null || queued || !ThreadManagementService.isTerminalRunStatus(run.status)) {
          continue;
        }
        if ((yield* readMessageRunId) !== messageRunId) continue;
        if (run.id !== messageRunId && isUnsentCancelledRetry(run)) continue;
        // A message steered into another run's turn is settled only once its delivery is. A
        // late fallback moves it to its own run, which this watch then follows.
        let undelivered = false;
        if (baseRun.userMessageId !== messageId) {
          yield* threadManagement.awaitActiveSteerDelivery(threadId, {
            messageId,
            runId: messageRunId,
          });
          const beforeRead = yield* threadManagement.getThreadEventSequence(threadId);
          // The steer's item stays on the run it was sent to, even after a continuation runs.
          const { turnItems: unread } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["turnItems"],
            {
              turnItemRunIds: [...new Set([messageRunId, runId, run.id])],
              turnItemTypes: ["user_message"],
              turnItemStatuses: ["pending"],
            },
          );
          // Checked after the read: a requeue that lands during it has already moved the message.
          if ((yield* readMessageRunId) !== messageRunId) continue;
          if (unread.some((item) => item.type === "user_message" && item.messageId === messageId)) {
            const unreadSettled = threadManagement
              .streamStoredEventsFrom({
                threadId,
                afterSequence: beforeRead,
                eventType: "turn-item.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "turn-item.updated" &&
                    event.payload.type === "user_message" &&
                    event.payload.messageId === messageId &&
                    event.payload.status !== "pending",
                ),
                Stream.runHead,
                Effect.as(null),
              );
            // The delivery and checkpoint have settled. Allow the terminal reaction to commit
            // a follow-up without watching an orphaned pending item forever.
            const settled = yield* Effect.raceFirst(movedToNewRun, unreadSettled).pipe(
              Effect.timeoutOption("30 seconds"),
            );
            if (Option.isSome(settled) || (yield* readMessageRunId) !== messageRunId) continue;
            undelivered = true;
          }
        }
        if (run.status === "completed" && !undelivered) {
          const cleared = yield* clearHeldWarning(isContinuation || run.id !== messageRunId);
          const unqueued = yield* markQueued(false);
          const removed = yield* sql`
            DELETE FROM scheduled_tasks
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND pending_outcome_message_id = ${messageId}
              AND last_run_status = 'succeeded' AND next_run_at IS NULL
              AND json_extract(schedule_json, '$.type') = 'once'
              AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
            RETURNING task_id
          `;
          if (cleared || unqueued || removed.length > 0) yield* notifyChanged;
          return yield* finished;
        }
        // A cancelled queued run never delivered its message, so it fails like any other end.
        // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
        // thread holds tens of thousands of items.
        const { turnItems } = yield* threadManagement.getProjectThreadRecords(
          thread,
          ["turnItems"],
          { turnItemRunId: run.id, turnItemTypes: ["error"], turnItemStatuses: ["failed"] },
        );
        const failure = latestRootProviderFailure(run, turnItems);
        // Only a run started by this occurrence's own message falls back: a prompt steered into
        // another run (`sendMode=auto`) shares that run, and its owner's fallback would replay
        // the owner's prompt, not this one.
        if (
          contextFallback !== undefined &&
          run.status === "failed" &&
          failure?.class === "usage_limit" &&
          baseRun.userMessageId === messageId
        ) {
          if (originalPrompt === null) {
            const { messages } = yield* threadManagement.getProjectThreadRecords(
              thread,
              ["messages"],
              { messageIds: [messageId] },
            );
            originalPrompt = messages.find((message) => message.id === messageId)?.text || null;
          }
          const nextMessageId = MessageId.make(`scheduled-task-message:fallback:${run.id}`);
          const advanceTo = (next: MessageId) =>
            sql<{ readonly task_id: string }>`
              UPDATE scheduled_tasks
              SET pending_outcome_message_id = ${next}
              WHERE task_id = ${taskId} AND pending_outcome_message_id = ${messageId}
              RETURNING task_id
            `.pipe(Effect.map((rows) => rows.length > 0));
          // After a restart between dispatch and pointer update, follow an already-accepted child.
          const { runs: existingFallbacks } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["runs"],
            { scheduledRunMessageId: nextMessageId },
          );
          if (existingFallbacks.length > 0) {
            if (!(yield* advanceTo(nextMessageId))) return;
            messageId = nextMessageId;
            hops += 1;
            continue;
          }

          yield* contextFallback.recordUsageLimit(run.modelSelection, failure, "schedule");
          attempted.add(selectionAttemptKey(run.modelSelection));
          const currentTask = yield* findTask(taskId).pipe(Effect.orElseSucceed(() => null));
          const latestShell = yield* threadManagement.getThreadShell(threadId);
          if (
            hops < MAX_SCHEDULE_FALLBACK_HOPS &&
            currentTask !== null &&
            currentTask.enabled &&
            latestShell !== null &&
            latestShell.deletedAt === null &&
            latestShell.archivedAt === null &&
            latestShell.pendingRuntimeRequest === null
          ) {
            const next = yield* contextFallback.resolveForSchedule(currentTask.modelSelection, {
              projectId: latestShell.projectId,
              attempted,
            });
            if (next.selection !== null) {
              // Check whether this occurrence performed any work before failing: a clean instant
              // 429 on a fresh_session schedule starts a clean fresh session; once any hop did
              // work or entered a continuation chain, keep continuing so earlier side effects are
              // never replayed.
              const { turnItems: runItems } = yield* threadManagement.getProjectThreadRecords(
                thread,
                ["turnItems"],
                { turnItemRunId: run.id },
              );
              occurrenceDidWork =
                occurrenceDidWork ||
                isContinuation ||
                run.id !== messageRunId ||
                run.manualContinuationOfRunId !== undefined ||
                run.restartContinuationOfRunId !== undefined ||
                run.usageLimitContinuationOfRunId !== undefined ||
                runItems.some((item) => item.type !== "user_message" && item.type !== "error");
              const useFreshRetry =
                !occurrenceDidWork &&
                scheduledTaskThreadMode(currentTask) === "fresh_session" &&
                (originalPrompt ?? currentTask.prompt).trim().length > 0;
              const dispatchedFallback = yield* (
                useFreshRetry
                  ? threadManagement
                      .sendToThread({
                        projectId: latestShell.projectId,
                        commandId: CommandId.make(`scheduled-task:fallback:${run.id}`),
                        threadId,
                        messageId: nextMessageId,
                        scheduledTaskId: taskId,
                        text: originalPrompt ?? currentTask.prompt,
                        attachments: [],
                        mode: "queue",
                        modelSelection: next.selection,
                        freshContext: true,
                        createdBy: currentTask.createdBy,
                        creationSource: currentTask.creationSource,
                      })
                      .pipe(Effect.as(true))
                  : threadManagement
                      .dispatch({
                        type: "message.dispatch",
                        commandId: CommandId.make(`scheduled-task:fallback:${run.id}`),
                        messageId: nextMessageId,
                        threadId,
                        scheduledTaskId: taskId,
                        manualContinuationOfRunId: run.id,
                        modelSelection: next.selection,
                        text: "",
                        attachments: [],
                        dispatchMode: { type: "start_immediately" },
                        createdBy: currentTask.createdBy,
                        creationSource: currentTask.creationSource,
                      })
                      .pipe(Effect.as(true))
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("context.usage_fallback.schedule_switch_failed", {
                    taskId,
                    runId: run.id,
                    cause,
                  }).pipe(Effect.as(false)),
                ),
              );
              if (dispatchedFallback) {
                const advanced = yield* advanceTo(nextMessageId);
                yield* Effect.logInfo("context.usage_fallback.schedule_switched", {
                  taskId,
                  failedRunId: run.id,
                  fromInstanceId: run.modelSelection.instanceId,
                  fromModel: run.modelSelection.model,
                  toInstanceId: next.selection.instanceId,
                  toModel: next.selection.model,
                  freshRetry: useFreshRetry,
                  hop: hops + 1,
                  resetAt: next.resetAt,
                });
                if (!advanced) return;
                messageId = nextMessageId;
                hops += 1;
                continue;
              }
            }
          }
        }
        const error =
          failure?.message ??
          (run.status === "completed"
            ? "The turn ended without reading this prompt."
            : UNSUCCESSFUL_RUN_ERRORS[run.status]);
        // The prompt never reached the agent and Git called its failure temporary, so a used
        // one-time task prepares this run again: after as long as it has already waited,
        // between a minute and an hour, for a day.
        const waitedMs = (yield* Clock.currentTimeMillis) - Date.parse(startedAtIso);
        const retriesPreparation =
          failure?.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
          failure.retryable === true;
        const retryAt =
          retriesPreparation && waitedMs < PREPARATION_RETRY_WINDOW_MS
            ? iso(
                DateTime.makeUnsafe(
                  Date.parse(startedAtIso) +
                    waitedMs +
                    Math.min(
                      Math.max(waitedMs, PREPARATION_RETRY_MIN_MS),
                      PREPARATION_RETRY_MAX_MS,
                    ),
                ),
              )
            : null;
        // Clears Queued in the same write, so no read sees the run as succeeded meanwhile.
        const updated = yield* sql<{ readonly retrying: number }>`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed', last_run_error = ${error}, last_run_queued = 0
              ${
                retryAt === null
                  ? sql``
                  : sql`, next_run_at = CASE
                      WHEN enabled = 1 AND next_run_at IS NULL AND ${usedOnce}
                      THEN ${retryAt} ELSE next_run_at END`
              }
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND (last_run_status = 'succeeded'
              OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR})
              ${isContinuation || run.id !== messageRunId ? sql`OR (last_run_status = 'failed' AND last_run_error IS NOT ${error})` : sql``})
          RETURNING ${awaitsPreparationRetry} AS retrying
        `;
        if (updated.length > 0 || (yield* markQueued(false))) yield* notifyChanged;
        // Usage-limit recovery continues the thread in a new run; keep following until it settles.
        if (run.status === "failed" && !undelivered && failure?.class === "usage_limit") {
          const waitFromSequence = yield* threadManagement.getThreadEventSequence(threadId);
          const latestShell = yield* threadManagement.getThreadShell(threadId);
          if (latestShell === null || latestShell.deletedAt !== null) return yield* finished;
          const afterRuns = yield* readRunsFrom(messageRunId);
          const mergedRuns = afterRuns.some((c) => c.id === run.id)
            ? afterRuns
            : [...afterRuns, run];
          if (followContinuation(run, mergedRuns).id !== run.id) continue;
          if (latestExecutedRun(mergedRuns)?.id !== run.id) return yield* finished;
          const chain = usageLimitContinuationChain(run, mergedRuns);
          const chainItems =
            chain.length <= 1
              ? turnItems
              : (yield* threadManagement.getProjectThreadRecords(thread, ["turnItems"], {
                  turnItemRunIds: chain.map((c) => c.id),
                  turnItemTypes: ["error"],
                  turnItemStatuses: ["failed"],
                })).turnItems;
          const resetAt = usageLimitRecoveryResetAt(run, chain, chainItems);
          const armed =
            latestShell.limitRecovery?.runId === run.id &&
            latestShell.limitRecovery.autoResume === true;
          const graceAnchorMs =
            resetAt !== null
              ? Date.parse(resetAt)
              : DateTime.toEpochMillis(run.completedAt ?? run.requestedAt);
          const remainingGraceMs =
            graceAnchorMs + MAX_OVERDUE_ARM_MS - (yield* Clock.currentTimeMillis);
          if (armed || remainingGraceMs >= 0) {
            yield* threadManagement
              .streamStoredEventsFrom({ threadId, afterSequence: waitFromSequence })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "thread.deleted" ||
                    (event.type === "run.created" && event.payload.id !== run.id) ||
                    (event.type === "run.updated" &&
                      event.payload.id !== run.id &&
                      event.payload.status !== "queued"),
                ),
                Stream.runHead,
                Effect.timeoutOption(
                  armed ? RUN_OUTCOME_WAIT_MS : Math.min(RUN_OUTCOME_WAIT_MS, remainingGraceMs + 1),
                ),
              );
            continue;
          }
        }
        // The scheduler or the thread's Retry prepares this run again; follow it from there.
        // A later run means the thread was taken up by hand, which ends the retry.
        if (
          retriesPreparation &&
          (updated[0] ?? stillThisRun).retrying === 1 &&
          latestExecutedRun(runs)?.id === run.id
        ) {
          yield* threadManagement.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "thread.deleted" ||
                event.type === "run.created" ||
                (event.type === "run.updated" &&
                  event.payload.id === run.id &&
                  event.payload.status !== "failed"),
            ),
            Stream.runHead,
            Effect.timeoutOption(RUN_OUTCOME_WAIT_MS),
          );
          continue;
        }
        return yield* finished;
      }
    });

    const watchRunOutcome = (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) =>
      recordRunOutcome(taskId, startedAtIso, threadId, messageId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record scheduled run outcome", { taskId, cause }),
        ),
        FiberMap.run(outcomeWatches, taskId),
        Effect.asVoid,
      );

    // Passed: exit 0. Skipped: any other exit. A string: the command could not finish.
    const checkGate = Effect.fn("ScheduledTaskService.checkGate")(function* (
      task: ScheduledTask,
      script: string,
    ) {
      if (gateDenial !== undefined) return gateDenial;
      if (Option.isNone(processRunner)) return "Gate scripts cannot run on this server.";
      // A bound run works in its thread's folder, whatever strategy the task saved.
      const thread =
        task.threadId === null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (task.threadId !== null && thread === null) {
        return "Could not find the thread for the gate script.";
      }
      const [project] = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${thread?.projectId ?? task.projectId} AND deleted_at IS NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const root = project?.workspace_root;
      const worktreePath =
        thread !== null
          ? thread.worktreePath
          : task.workspaceStrategy.type === "existing_worktree"
            ? task.workspaceStrategy.worktreePath
            : null;
      const cwd = worktreePath ?? root;
      if (cwd === undefined) return "Could not find the project folder for the gate script.";
      const shell = (yield* HostProcess.isWindows) ? "cmd.exe" : "/bin/sh";
      const runIn = (folder: string) =>
        processRunner.value.run({
          command: shell,
          args: [script],
          shell: true,
          cwd: folder,
          timeout: GATE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 4096,
          outputMode: "truncate",
        });
      const result = yield* runIn(cwd).pipe(
        // Storage cleanup removes a thread's worktree but keeps its path; only the run recreates it.
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            thread !== null && root !== undefined && root !== cwd
              ? runIn(root)
              : Effect.fail(error),
        }),
        Effect.result,
      );
      if (Result.isFailure(result)) return `Gate script could not run: ${result.failure.message}`;
      if (result.success.timedOut) return `Gate script timed out after ${GATE_TIMEOUT}.`;
      return result.success.code === 0 ? "passed" : "skipped";
    });

    type RunTaskResult = {
      readonly task: ScheduledTask;
      readonly threadId: ThreadId | null;
      readonly dispatchFailed: boolean;
      readonly skipped?: "disabled" | "already_ran" | "filtered";
      readonly replayed?: boolean;
    };

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
      },
      slot?: DateTime.DateTime,
      guard?: {
        readonly onlyIfEnabled?: boolean;
        readonly onlyIfNeverDispatched?: boolean;
        readonly promptPrefix?: string;
        readonly fireKey?: string;
        readonly webhookPayload?: Readonly<Record<string, unknown>>;
      },
    ) {
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      let persistedWebhook = false;
      let claimedWakeReplayDeliveryId: string | null = null;
      let wakeCommandIdForRelease: CommandId | null = null;
      const releaseUnacceptedWakeReplay = Effect.fn(
        "ScheduledTaskService.releaseUnacceptedWakeReplay",
      )(function* () {
        const deliveryId = claimedWakeReplayDeliveryId;
        if (deliveryId === null) return;
        claimedWakeReplayDeliveryId = null;
        if (wakeCommandIdForRelease !== null) {
          const initialCmd = `${wakeCommandIdForRelease}:initial-message`;
          const accepted = yield* sql`
            SELECT 1 FROM orchestration_command_receipts
            WHERE status = 'accepted'
              AND command_id IN (${wakeCommandIdForRelease}, ${initialCmd})
            LIMIT 1
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.orElseSucceed(() => true),
          );
          if (accepted) return;
        }
        yield* releaseWebhookReplay(deliveryId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.ignore,
        );
      });
      let trackedWakeDeliveryId: string | null = null;
      const untrackWakeReplay = Effect.suspend(() => {
        const deliveryId = trackedWakeDeliveryId;
        if (deliveryId === null) return Effect.void;
        trackedWakeDeliveryId = null;
        return Ref.update(activeWakeReplayDeliveries, (active) => {
          const next = new Map(active);
          const count = (next.get(deliveryId) ?? 1) - 1;
          if (count <= 0) next.delete(deliveryId);
          else next.set(deliveryId, count);
          return next;
        });
      });
      let dispatchedTask = task;
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const found = yield* findTaskWithOutcome(task.id);
        if (found === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        const { task: active, pendingMessageId } = found;
        const fireKey =
          webhook !== undefined
            ? `${active.id}:webhook:${webhook.deliveryId}`
            : guard?.fireKey !== undefined
              ? `${active.id}:wake:${guard.fireKey}`
              : directRunFireKey(active.id, startedAt, trigger);
        const commandId = CommandId.make(`scheduled-task:${fireKey}`);
        const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);

        // For wake-keyed runs, recover an already-accepted orchestration receipt BEFORE evaluating
        // new-dispatch guards (`onlyIfEnabled`, `onlyIfNeverDispatched`) or marking a new run, so
        // a retry after a crash between orchestration accept and wake-receipt commit recovers the
        // accepted thread without double-running or recording a spurious skip.
        if (webhook === undefined && guard?.fireKey !== undefined) {
          const initialMsgCommandId = `${commandId}:initial-message`;
          const acceptedReceipts = yield* sql<{
            readonly command_id: string;
            readonly aggregate_id: string;
          }>`
            SELECT command_id, aggregate_id
            FROM orchestration_command_receipts
            WHERE status = 'accepted'
              AND command_id IN (${commandId}, ${initialMsgCommandId})
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError((cause) =>
              taskError("Could not check prior wake dispatch receipt.", {
                taskId: active.id,
                cause,
              }),
            ),
          );
          const recovered =
            acceptedReceipts.find((row) => row.command_id === initialMsgCommandId) ??
            acceptedReceipts.find((row) => row.command_id === commandId);
          if (recovered !== undefined) {
            return {
              task: active,
              threadId: ThreadId.make(recovered.aggregate_id),
              dispatchFailed: false,
              replayed: true as const,
            };
          }
        }

        if (
          (guard?.onlyIfEnabled || (webhook === undefined && active.schedule.type === "webhook")) &&
          !active.enabled
        ) {
          return {
            task: active,
            threadId: null,
            dispatchFailed: false,
            skipped: "disabled" as const,
          };
        }
        if (guard?.onlyIfNeverDispatched) {
          const commandPrefix = `scheduled-task:${active.id}:`;
          const commandPrefixUpper = `scheduled-task:${active.id};`;
          const alreadyDispatched =
            active.threadId !== null ||
            active.lastRunStatus === "succeeded" ||
            active.lastRunStatus === "running" ||
            (yield* sql`
              SELECT 1 FROM orchestration_command_receipts
              WHERE status = 'accepted'
                AND command_id >= ${commandPrefix}
                AND command_id < ${commandPrefixUpper}
              LIMIT 1
            `.pipe(
              NodeSqliteClient.readOnly,
              Effect.map((rows) => rows.length > 0),
              Effect.mapError((cause) =>
                taskError("Could not check prior schedule dispatches.", {
                  taskId: active.id,
                  cause,
                }),
              ),
            ));
          if (alreadyDispatched) {
            return {
              task: active,
              threadId: null,
              dispatchFailed: false,
              skipped: "already_ran" as const,
            };
          }
        }
        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        const managedIds = yield* getWatchdogManagedIds();
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            (CONTEXT_MODE && isContextWatchdogManagedTask(active, managedIds)) ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt) ||
            // The clock can step back after the poll picked a later slot for a missed one.
            (slot !== undefined &&
              DateTime.toEpochMillis(slot) > DateTime.toEpochMillis(startedAt)))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // Re-verify fixed-time slot eligibility against the reloaded row so a concurrent edit
        // or timezone recomputation cannot dispatch a slot computed from a stale snapshot.
        if (
          trigger === "scheduled" &&
          active.schedule.type === "fixed_time" &&
          Option.isSome(parsedNextRunAt)
        ) {
          const defaultTimeZone = yield* getDefaultTimeZone();
          const eligibleSlot = isMissedFixedTimeRun(
            active.schedule,
            parsedNextRunAt.value,
            startedAt,
          )
            ? currentFixedTimeSlot(active.schedule, startedAt, defaultTimeZone)
            : parsedNextRunAt.value;
          if (eligibleSlot === null) {
            yield* rescheduleMissedRun(
              active,
              startedAt,
              "missed",
              "Missed a scheduled run because the server was not running at that time.",
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
          if (
            slot !== undefined &&
            DateTime.toEpochMillis(eligibleSlot) !== DateTime.toEpochMillis(slot)
          ) {
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // A used one-time task is due again only to prepare its failed run's workspace once
        // more, never to launch or send: the run already holds the prompt. Decided from the
        // row as read, so losing the claim below (the thread's own Retry won) launches nothing.
        // A Run now that failed before the task's time left its occurrence unused.
        if (
          trigger === "scheduled" &&
          pendingMessageId !== null &&
          active.schedule.type === "once" &&
          active.lastRunStatus === "failed" &&
          active.lastRunAt !== null &&
          Date.parse(active.lastRunAt) >= Date.parse(active.schedule.runAt)
        ) {
          const [retry] = yield* sql<{
            readonly threadId: ThreadId;
            readonly startedAtIso: string;
          }>`
            UPDATE scheduled_tasks
            SET next_run_at = NULL, last_run_status = 'succeeded', last_run_error = NULL
            WHERE task_id = ${active.id} AND pending_outcome_message_id = ${pendingMessageId}
              AND ${awaitsPreparationRetry}
            RETURNING pending_outcome_thread_id AS "threadId", last_run_at AS "startedAtIso"
          `.pipe(
            Effect.mapError((cause) =>
              taskError("Could not start schedule task retry.", { taskId: active.id, cause }),
            ),
          );
          if (retry === undefined) return { task: active, threadId: null, dispatchFailed: false };
          const retried = yield* threadManagement
            .getThreadRecords(retry.threadId, ["messages"], { messageIds: [pendingMessageId] })
            .pipe(
              Effect.flatMap(({ messages }) => {
                const runId = messages.find((message) => message.id === pendingMessageId)?.runId;
                return runId == null
                  ? Effect.succeed(false)
                  : threadLaunch
                      .retryPreparation({
                        commandId: CommandId.make(
                          `scheduled-task-retry:${active.id}:${startedAtIso}`,
                        ),
                        threadId: retry.threadId,
                        runId,
                      })
                      .pipe(Effect.as(true));
              }),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not retry scheduled task workspace preparation", {
                  taskId: active.id,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          // A refused retry leaves the failure as it was recorded, with nothing left to
          // wait for; a started one is followed like the first attempt.
          if (retried) {
            yield* watchRunOutcome(active.id, retry.startedAtIso, retry.threadId, pendingMessageId);
          } else {
            yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed', last_run_error = ${active.lastRunError},
                    pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
                WHERE task_id = ${active.id} AND last_run_at = ${retry.startedAtIso}
                  AND pending_outcome_message_id = ${pendingMessageId}
                  AND last_run_status = 'succeeded' AND next_run_at IS NULL
              `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not record schedule task retry.", { taskId: active.id, cause }),
              ),
            );
          }
          yield* notifyChanged;
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        const checksQueuedRun =
          trigger === "scheduled" && active.schedule.type !== "once" && active.threadId !== null;
        if (checksQueuedRun && active.threadId !== null) {
          const threadId = ThreadId.make(active.threadId);
          // A promoted message has left the queue. Check delivery first so a declined steer
          // that moves back to the queue is covered by the lookup below.
          if (
            pendingMessageId !== null &&
            scheduledTaskEffectiveSendMode(active) === "auto" &&
            (yield* threadManagement.hasUnreadSteer(threadId, pendingMessageId).pipe(
              Effect.mapError((cause) =>
                taskError("Could not check scheduled steer delivery.", {
                  taskId: active.id,
                  cause,
                }),
              ),
            ))
          ) {
            yield* rescheduleMissedRun(active, startedAt, "previous steer still unread");
            return { task: active, threadId: null, dispatchFailed: false };
          }
          const occurrence = yield* unfinishedOccurrence(
            active.id,
            threadId,
            scheduledTaskThreadMode(active) === "fresh_session",
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            const promotes =
              occurrence.state === "queued" &&
              scheduledTaskThreadMode(active) === "continue" &&
              active.sendMode === "auto" &&
              !isSlashCommand(occurrence.message);
            // A pause or edit during the lookup wins over promoting the waiting copy.
            if (promotes && (yield* findTask(active.id))?.updatedAt !== active.updatedAt) {
              return { task: active, threadId: null, dispatchFailed: false };
            }
            // A steering task sends the waiting copy now instead of adding a second one.
            const steered =
              promotes &&
              (yield* threadManagement
                .steerQueuedRun({
                  threadId,
                  commandId: CommandId.make(
                    `scheduled-task-steer-queued:${occurrence.runId}:${startedAtIso}`,
                  ),
                  queuedRunId: occurrence.runId,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Could not steer queued scheduled task", {
                      taskId: active.id,
                      queuedRunId: occurrence.runId,
                      reason: error._tag,
                    }).pipe(Effect.as(false)),
                  ),
                ));
            yield* rescheduleMissedRun(
              active,
              startedAt,
              steered
                ? "previous occurrence steered into the running turn"
                : occurrence.state === "awaiting"
                  ? "previous occurrence still awaiting background work"
                  : "previous occurrence still queued",
              occurrence.state === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // Run now and webhook deliveries are explicit requests, so only timed runs check first.
        if (trigger === "scheduled" && active.gateScript !== undefined) {
          const gate = yield* checkGate(active, active.gateScript);
          if (gate !== "passed") {
            yield* rescheduleMissedRun(
              active,
              // A clock step back during the gate must not offer the skipped slot again.
              DateTime.max(startedAt, yield* localNow),
              "gate script did not pass",
              gate === "skipped" ? undefined : gate,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // A pause or edit while the checks above awaited wins; the next poll reads the saved task.
        if (
          (checksQueuedRun || (trigger === "scheduled" && active.gateScript !== undefined)) &&
          (yield* findTask(active.id))?.updatedAt !== active.updatedAt
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // Reject queued deliveries after pause, same-id recreation or trigger changes.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : !active.enabled
                    ? "The task was paused before this delivery ran."
                    : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        // In-process wake dispatch for unsigned webhook tasks (e.g. Clerk-bridged schedules):
        // validate policy/signature/filters, claim the shared webhook replay key atomically
        // BEFORE dispatch (tied to accepted orchestration receipts), and render via `renderWebhookPrompt`.
        let renderedWebhookPrompt: string | undefined;
        if (webhook === undefined && active.schedule.type === "webhook") {
          if (guard?.webhookPayload === undefined) {
            return yield* taskError("Webhook tasks run when their URL receives a request.", {
              taskId: active.id,
            });
          }
          if (webhookPolicyBlock !== undefined) {
            return yield* taskError(webhookPolicyBlock, { taskId: active.id });
          }
          if (active.schedule.signature !== null) {
            return yield* taskError("Signed webhook tasks require their signed webhook endpoint.", {
              taskId: active.id,
            });
          }
          const syntheticRequest: WebhookRequest = {
            method: "POST",
            path: "/api/context/wakes",
            query: "",
            headers: { "content-type": "application/json" },
            bodyText: encodeUnknownJson(guard.webhookPayload),
          };
          if (findFailedWebhookFilter(active.schedule.filters ?? [], syntheticRequest) !== null) {
            return {
              task: active,
              threadId: null,
              dispatchFailed: false,
              skipped: "filtered" as const,
            };
          }
          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const rendered = renderWebhookPrompt(active.prompt, syntheticRequest, frameId);
          const candidatePrompt = guard.promptPrefix
            ? `${guard.promptPrefix}${rendered.prompt}`
            : rendered.prompt;
          if (candidatePrompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            return yield* taskError(PROMPT_TOO_LONG, { taskId: active.id });
          }
          renderedWebhookPrompt = candidatePrompt;

          const wakeWebhookReplayKey = webhookReplayKey(
            active.schedule.dedupe?.replayKey,
            syntheticRequest,
          );
          if (wakeWebhookReplayKey !== "") {
            const startedAtMs = DateTime.toEpochMillis(startedAt);
            const wakeDeliveryId = `wake:${fireKey}`;
            const claimResult = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const existingClaim = yield* resolveWebhookReplayClaim(
                    active.id,
                    wakeWebhookReplayKey,
                    startedAtMs,
                    replayClaimLiveness,
                  ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                  if (existingClaim.status === "accepted") {
                    return {
                      status: "replayed" as const,
                      threadId: existingClaim.threadId,
                    };
                  }
                  if (existingClaim.status === "dispatched") {
                    return {
                      status: "replayed" as const,
                      threadId: null as ThreadId | null,
                    };
                  }
                  if (
                    existingClaim.status === "in_flight" ||
                    existingClaim.status === "http_in_flight"
                  ) {
                    return { status: "in_flight" as const };
                  }
                  const inserted = yield* sql<{ readonly delivery_id: string }>`
                    INSERT INTO scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id, expires_at)
                    VALUES (${active.id}, ${wakeWebhookReplayKey}, ${wakeDeliveryId}, ${startedAtMs + 7 * 24 * 60 * 60 * 1_000})
                    ON CONFLICT(task_id, replay_key) DO NOTHING
                    RETURNING delivery_id
                  `;
                  if (inserted.length > 0) {
                    yield* Ref.update(activeWakeReplayDeliveries, (activeClaims) =>
                      new Map(activeClaims).set(
                        wakeDeliveryId,
                        (activeClaims.get(wakeDeliveryId) ?? 0) + 1,
                      ),
                    );
                    trackedWakeDeliveryId = wakeDeliveryId;
                    return { status: "claimed" as const };
                  }
                  return { status: "in_flight" as const };
                }),
              )
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not claim webhook replay key.", { taskId: active.id, cause }),
                ),
              );
            if (claimResult.status === "replayed") {
              return {
                task: active,
                threadId: claimResult.threadId,
                dispatchFailed: false,
                replayed: true as const,
              };
            }
            if (claimResult.status === "in_flight") {
              return yield* taskError("Schedule task is already running.", { taskId: active.id });
            }
            claimedWakeReplayDeliveryId = wakeDeliveryId;
            wakeCommandIdForRelease = commandId;
          }
        }

        dispatchedTask = active;
        if (webhook === undefined) yield* markRunning(active.id, startedAtIso);
        else
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* markRunning(active.id, startedAtIso, webhook.deliveryId);
                // Recovery must distinguish this delivery from other windows waiting on the same task.
                const pending =
                  yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running'
                  WHERE delivery_id = ${webhook.deliveryId} RETURNING delivery_id`;
                persistedWebhook = pending.length > 0;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not start webhook run.", { taskId: task.id, cause }),
              ),
            );

        // A clock step can give two runs the same timestamp. The new run now owns the row.
        failedReleases.delete(releaseKey(active.id, startedAtIso));
        startupRetries.delete(active.id);
        yield* notifyChanged;

        const prompt =
          webhook?.prompt ??
          renderedWebhookPrompt ??
          (guard?.promptPrefix ? `${guard.promptPrefix}${active.prompt}` : active.prompt);
        const threadMode = scheduledTaskThreadMode(active);
        const effectiveModelSelection =
          contextFallback === undefined
            ? active.modelSelection
            : ((yield* contextFallback.resolveForSchedule(active.modelSelection, {
                projectId: active.projectId,
              })).selection ?? active.modelSelection);

        const boundThreadId = active.threadId === null ? null : ThreadId.make(active.threadId);
        // The orchestrator queues a steer-or-start prompt that would not join the running turn as is.
        const boundMode = scheduledTaskEffectiveSendMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: boundMode,
              ...(contextFallback === undefined ? {} : { modelSelection: effectiveModelSelection }),
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: active.createdBy,
              creationSource: active.creationSource,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          shell === null || shell.projectId === projectId
                            ? Effect.fail(error)
                            : sendBound(threadId, shell.projectId, retries - 1),
                        ),
                      ),
              }),
            );

        // Capture defects and interrupts too so dispatch failures still reach markCompleted.
        const dispatch =
          boundThreadId === null
            ? yield* Effect.exit(
                resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                  Effect.flatMap((workspaceStrategy) =>
                    threadLaunch.launch({
                      commandId,
                      projectId: active.projectId,
                      title: active.title,
                      titleRenamed: true,
                      modelSelection: effectiveModelSelection,
                      runtimeMode: active.runtimeMode,
                      interactionMode: active.interactionMode,
                      workspaceStrategy,
                      initialMessage: {
                        messageId,
                        scheduledTaskId: active.id,
                        text: prompt,
                        attachments: [],
                      },
                      createdBy: active.createdBy,
                      creationSource: active.creationSource,
                    }),
                  ),
                  Effect.map((launched) => launched.threadId),
                  Effect.tap((threadId) =>
                    threadMode === "new_thread" ? Effect.void : bindThread(active, threadId),
                  ),
                  Effect.map((threadId) => ({ threadId, queued: false })),
                ),
              )
            : yield* Effect.exit(
                // The stored selection only seeds fresh threads. In Context Mode, bound runs
                // re-resolve effective fallback selection so schedules step down on limits and
                // return to their preferred selection once cooldowns expire.
                sendBound(boundThreadId, active.projectId, 2).pipe(
                  Effect.map((sent) => ({
                    threadId: boundThreadId,
                    queued: sent.delivery === "queued",
                  })),
                ),
              );

        // A lost reply can hide a committed command. Check on the writer so a reader
        // failure cannot strand an immediate delivery's replay key without a retry window.
        const [receipt] =
          webhook !== undefined && dispatch._tag === "Failure"
            ? yield* sql<{ aggregate_id: ThreadId }>`
                SELECT aggregate_id FROM orchestration_command_receipts
                WHERE command_id = ${commandId} AND status = 'accepted'
              `.pipe(Effect.onError(() => Ref.set(webhook.dispatched, true)))
            : [];
        const result =
          receipt === undefined
            ? dispatch
            : Exit.succeed({ threadId: receipt.aggregate_id, queued: false });
        const runSucceeded = result._tag === "Success";
        if (webhook !== undefined && runSucceeded) yield* Ref.set(webhook.dispatched, true);
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value.threadId : null;
        const lastRunQueued = runSucceeded && result.value.queued;
        const moved = result._tag === "Failure" && threadMovedAway(result.cause);
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const origin = yield* readWebhookOrigin;
        const record = Effect.gen(function* () {
          const [defaultTimeZone, currentManagedIds] = yield* Effect.all([
            getDefaultTimeZone(),
            getWatchdogManagedIds(),
          ]);
          let [row] = yield* getRows(task.id);
          // Completion replaces the running marker needed to recover a missing first binding.
          if (
            runSucceeded &&
            boundThreadId === null &&
            threadMode !== "new_thread" &&
            row?.thread_id === null
          ) {
            const [binding] = yield* sql<{ thread_id: string | null }>`
              UPDATE scheduled_tasks SET thread_id = ${recoveredThread([commandId])}
              WHERE task_id = ${active.id} AND created_at = ${active.createdAt}
                AND project_id = ${active.projectId} AND last_run_at = ${startedAtIso}
                AND last_run_webhook_delivery_id IS ${webhook?.deliveryId ?? null}
              RETURNING thread_id
            `;
            if (binding !== undefined) row = { ...row, thread_id: binding.thread_id };
          }
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          // An unscheduled run starts a fresh interval, unless an edit during dispatch saved a new slot.
          const keepIntervalSlot =
            trigger === "scheduled" || !isSameSchedule(active.schedule, scheduleSource.schedule);
          // A save that pointed the task at another thread mid-run is not refused by this move.
          const movedOff = moved && scheduleSource.threadId === active.threadId;
          const completed: ScheduledTask = {
            ...scheduleSource,
            enabled: scheduleSource.enabled && !movedOff,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            nextRunAt: movedOff
              ? null
              : nextRunAfterRun(
                  { ...scheduleSource, lastRunAt: startedAtIso },
                  completedAt,
                  defaultTimeZone,
                  currentManagedIds,
                  keepIntervalSlot ? scheduleSource.nextRunAt : null,
                ),
            lastRunStatus,
            lastRunError,
            lastRunQueued,
            lastRunInProgress: threadId !== null,
            runCount: scheduleSource.runCount + 1,
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            queued: lastRunQueued,
            startedAtIso,
            disable: movedOff,
            pendingOutcome: threadId === null ? null : { threadId, messageId },
          });
          let written = false;
          if (webhook === undefined) {
            written = yield* completion;
          } else {
            const pending = yield* sql<{ readonly delivery_ids_json: string }>`
              SELECT delivery_ids_json FROM scheduled_task_webhook_pending
              WHERE delivery_id = ${webhook.deliveryId}
            `;
            if (runSucceeded) {
              yield* sql`
                UPDATE scheduled_task_webhook_replay_keys
                SET delivery_id = ${`dispatched:${webhook.deliveryId}`}
                WHERE task_id = ${task.id} AND delivery_id = ${webhook.deliveryId}
              `;
              const completedRelayIds = new Set<string>();
              const addRelayIfApplicable = (id: string) => {
                if (id.startsWith("delivery:relay:")) {
                  completedRelayIds.add(id.slice("delivery:relay:".length));
                }
              };
              addRelayIfApplicable(webhook.deliveryId);
              if (pending[0]?.delivery_ids_json) {
                const parsed = decodeDeliveryIdsJson(pending[0].delivery_ids_json);
                if (Option.isSome(parsed)) {
                  for (const item of parsed.value) {
                    if (typeof item === "string") addRelayIfApplicable(item);
                  }
                }
              }
              for (const completedRelayId of completedRelayIds) {
                yield* sql`
                  DELETE FROM scheduled_task_webhook_relay_deliveries
                  WHERE relay_delivery_id = ${`\u0000claim:${completedRelayId}`}
                `;
              }
            }
            if (pending.length === 0) written = yield* completion;
            else {
              const counted =
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${runSucceeded ? "completed" : "failed"}
                WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
              if (counted.length > 0) written = yield* completion;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          return { recorded: written ? completed : current, written };
        });
        const recordCompletion = sql.withTransaction(record);
        const { recorded, written } = yield* (
          contextStore === undefined
            ? recordCompletion
            : contextStore.withTimeZoneLock(recordCompletion)
        ).pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError(
                  webhook === undefined
                    ? "Could not record schedule task run."
                    : "Could not record webhook completion.",
                  { taskId: task.id, cause },
                ),
          ),
        );
        if (runSucceeded) {
          claimedWakeReplayDeliveryId = null;
        } else {
          yield* releaseUnacceptedWakeReplay();
        }
        if (written) yield* notifyChanged;
        if (written && threadId !== null) {
          yield* watchRunOutcome(active.id, startedAtIso, threadId, messageId);
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded };
      }).pipe(
        Effect.onError((cause) =>
          Effect.all([
            releaseUnacceptedWakeReplay(),
            // Leave timed runs and persisted webhook windows running on shutdown so
            // startup can recover their receipts and any missing first thread binding.
            (trigger === "scheduled" || persistedWebhook) && Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : releaseStuckRun(
                  dispatchedTask,
                  startedAtIso,
                  errorMessage(cause),
                  trigger === "scheduled",
                  persistedWebhook,
                ),
          ]),
        ),
        Effect.ensuring(untrackWakeReplay),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (reserved) =>
          reserved
            ? run
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed<RunTaskResult>({ task, threadId: null, dispatchFailed: false }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
    ) {
      const updated = yield* withDefaultTimeZoneLock(
        task.schedule,
        Effect.gen(function* () {
          const [defaultTimeZone, managedIds] = yield* Effect.all([
            getDefaultTimeZone(),
            getWatchdogManagedIds(),
          ]);
          const next = nextRunAt(task, now, defaultTimeZone, managedIds, task.nextRunAt);
          yield* Effect.logInfo("Skipping schedule task run", {
            taskId: task.id,
            reason,
            missedRunAt: task.nextRunAt,
            rescheduledTo: next,
          });
          // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
          return yield* sql`
            UPDATE scheduled_tasks
            SET next_run_at = ${next},
                updated_at = ${iso(now)}
                ${
                  runError === undefined
                    ? sql``
                    : sql`, last_run_status = CASE
                        WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                        THEN 'failed' ELSE last_run_status END,
                      last_run_error = CASE
                        WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                        THEN ${runError} ELSE last_run_error END`
                }
            WHERE task_id = ${task.id}
              AND next_run_at IS ${task.nextRunAt}
              AND last_run_at IS ${task.lastRunAt}
              AND updated_at = ${task.updatedAt}
            RETURNING task_id
          `.pipe(
            Effect.mapError((cause) =>
              taskError("Could not reschedule missed schedule task run.", {
                taskId: task.id,
                cause,
              }),
            ),
          );
        }),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const slotCorrections = makeSlotCorrections();
    // Saved slots are instants, so a zone change leaves them at the old zone's time of day,
    // and a clock that was ahead leaves them further away than the schedule allows.
    const correctSlots = Effect.fn("ScheduledTaskService.correctSlots")(function* (
      now: DateTime.Zoned,
    ) {
      const runCorrect = Effect.gen(function* () {
        const defaultTimeZone = yield* getDefaultTimeZone();
        const rows = yield* sql<{
          readonly task_id: string;
          readonly schedule_json: string;
          readonly next_run_at: string;
          readonly last_run_at: string | null;
          readonly saved_at: string;
        }>`
          SELECT task_id, schedule_json, next_run_at, last_run_at,
            -- A run that ends after the clock is put back still counted from its start.
            MAX(updated_at, COALESCE(last_run_at, updated_at)) AS saved_at
          FROM scheduled_tasks
          WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) {
          const schedule = yield* Effect.option(decodeScheduleJson(row.schedule_json));
          const saved = DateTime.make(row.next_run_at);
          if (Option.isNone(schedule) || Option.isNone(saved)) continue;
          const savedAt = Option.getOrUndefined(DateTime.make(row.saved_at));
          const slot =
            slotCorrections.correct(
              row.task_id,
              schedule.value,
              saved.value,
              now,
              savedAt,
              row.last_run_at === null
                ? undefined
                : Option.getOrUndefined(DateTime.make(row.last_run_at)),
              defaultTimeZone,
            ) ?? rezonedFixedTimeSlot(schedule.value, saved.value, now, defaultTimeZone);
          if (slot === null) continue;
          yield* sql`
            UPDATE scheduled_tasks SET next_run_at = ${iso(slot)}, updated_at = ${iso(now)}
            WHERE task_id = ${row.task_id} AND next_run_at = ${row.next_run_at}
              AND schedule_json = ${row.schedule_json} AND last_run_status <> 'running'
          `;
          yield* notifyChanged;
        }
      });
      yield* contextStore === undefined ? runCorrect : contextStore.withTimeZoneLock(runCorrect);
    });
    // Unset until the first poll, which also covers a zone change while the server was off.
    const slotsZone = yield* Ref.make<string | null>(null);
    const pendingClockReturn = yield* Ref.make(false);

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        for (const [key, release] of failedReleases) {
          if (yield* release) failedReleases.delete(key);
        }
        for (const [id, retry] of startupRetries) {
          if (!(yield* retry)) continue;
          if (startupRetries.delete(id)) yield* notifyChanged;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowNs = yield* Clock.currentTimeNanos;
        const clock = slotCorrections.observe(nowMs);
        if (clock.returned) yield* Ref.set(pendingClockReturn, true);
        const prevPollFinished = yield* Ref.get(lastPollFinishedAtMs);
        if (prevPollFinished !== null && nowMs - prevPollFinished > WALL_CLOCK_JUMP_THRESHOLD_MS) {
          yield* Ref.update(wakeSettleUntilNs, (until) =>
            until > nowNs + WAKE_SETTLE_DELAY_NS ? until : nowNs + WAKE_SETTLE_DELAY_NS,
          );
          yield* dueTasks.invalidate;
        }
        if (nowNs < (yield* Ref.get(wakeSettleUntilNs))) {
          yield* Ref.set(lastPollFinishedAtMs, yield* Clock.currentTimeMillis);
          return;
        }
        const recordPollEnd = Ref.set(lastPollFinishedAtMs, nowMs).pipe(
          Effect.andThen(
            Clock.currentTimeMillis.pipe(Effect.flatMap((t) => Ref.set(lastPollFinishedAtMs, t))),
          ),
        );
        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
            const zone = DateTime.zoneToString(now.zone);
            const clockReturned = yield* Ref.getAndSet(pendingClockReturn, false);
            const previousZone = yield* Ref.get(slotsZone);
            // Until the time catches up, a run started while the clock was ahead can still save its
            // slot. That write ends the idle hint, so quiet polls skip the read.
            if (
              previousZone !== zone ||
              clockReturned ||
              (clock.behind && !(yield* dueTasks.isIdle(nowMs)))
            ) {
              yield* correctSlots(now).pipe(
                Effect.mapError((cause) =>
                  taskError("Could not correct the next run of schedule tasks.", { cause }),
                ),
              );
              yield* Ref.set(slotsZone, zone);
              // Lists carry the zone's name, also when no slot moved.
              if (previousZone !== null && previousZone !== zone) yield* notifyChanged;
            }
            if (yield* dueTasks.isIdle(nowMs)) return;
            const readVersion = yield* dueTasks.version;
            const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(
              NodeSqliteClient.readOnly,
              Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
            );
            // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
            const nextRunAt = next?.next_run_at ?? null;
            if (nextRunAt === null || nextRunAt > iso(now)) {
              const nextDueAt =
                nextRunAt === null
                  ? Option.some(Infinity)
                  : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
              if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
                yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
              }
              return;
            }
            const tasks = yield* listDueTasks(now).pipe(
              Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
            );
            const due = tasks.flatMap((task) =>
              task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
            );
            const defaultTimeZone = yield* getDefaultTimeZone();
            yield* Effect.forEach(
              due,
              ({ task, dueAt }) =>
                Effect.suspend(() => {
                  const slot = isMissedFixedTimeRun(task.schedule, dueAt, now)
                    ? currentFixedTimeSlot(task.schedule, now, defaultTimeZone)
                    : dueAt;
                  return slot === null
                    ? rescheduleMissedRun(
                        task,
                        now,
                        "missed",
                        "Missed a scheduled run because the server was not running at that time.",
                      )
                    : runTask(task, "scheduled", undefined, slot);
                }).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
                  ),
                  // Not awaited: a dispatch that never returns would hold the scheduler's
                  // permit and stop every other task. activeRuns keeps a task to one run.
                  Effect.forkIn(serviceScope, { startImmediately: true }),
                ),
              { discard: true },
            );
          }),
          recordPollEnd,
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const [defaultTimeZone, startupManagedIds] = yield* Effect.all([
        getDefaultTimeZone(),
        getWatchdogManagedIds(),
      ]);
      yield* Effect.forEach(
        stuck,
        // Runs per interrupted row while the layer builds, so a span each adds nothing.
        Effect.fnUntraced(function* (initial: ScheduledTaskRow) {
          const recover = Effect.fnUntraced(function* (row: ScheduledTaskRow) {
            const now = yield* localNow;
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const startedAt =
                task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
              // A clock step back across the interrupted slot must not hide it from the receipt check.
              const recoveryTime = Option.isSome(startedAt)
                ? DateTime.max(DateTime.setZone(startedAt.value, now.zone), now)
                : now;
              const slot = task.enabled
                ? currentFixedTimeSlot(task.schedule, recoveryTime, defaultTimeZone, {
                    ignoreCatchUpPolicy: true,
                  })
                : null;
              const scheduledNext =
                task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
              // A slot still on time that came after the interrupted run started was never sent,
              // unless an edit or re-enable during the run already saved a later occurrence. A
              // stored time between the two (another host zone's today) still means today's slot.
              const laterOccurrence =
                slot === null
                  ? null
                  : nextScheduledRunAt(task.schedule, slot, undefined, defaultTimeZone);
              const next =
                slot !== null &&
                Option.isSome(startedAt) &&
                DateTime.toEpochMillis(startedAt.value) < DateTime.toEpochMillis(slot) &&
                !(
                  laterOccurrence !== null &&
                  Option.isSome(scheduledNext) &&
                  DateTime.toEpochMillis(scheduledNext.value) >=
                    DateTime.toEpochMillis(laterOccurrence)
                )
                  ? iso(slot)
                  : nextRunAfterRun(task, now, defaultTimeZone, startupManagedIds);
              const hasIntervalSlot =
                task.enabled && task.schedule.type === "interval" && Option.isSome(scheduledNext);
              // A one-time run, a still-due fixed-time slot inside its grace period, or an interval
              // run that was due when it started (not a Run now ahead of it) commits its dispatch
              // with an accepted receipt; without one, run it again.
              const retryAt =
                next === null && task.enabled && task.schedule.type === "once"
                  ? DateTime.make(task.schedule.runAt)
                  : slot !== null &&
                      Option.isSome(startedAt) &&
                      DateTime.toEpochMillis(startedAt.value) >= DateTime.toEpochMillis(slot) &&
                      Option.isSome(scheduledNext) &&
                      DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(slot)
                    ? Option.some(slot)
                    : hasIntervalSlot &&
                        Option.isSome(startedAt) &&
                        DateTime.toEpochMillis(scheduledNext.value) <=
                          DateTime.toEpochMillis(startedAt.value)
                      ? scheduledNext
                      : Option.none();
              const wakePrefix = `scheduled-task:${task.id}:wake:`;
              const wakePrefixUpper = `scheduled-task:${task.id}:wake;`;
              const runCommandIds = Option.isSome(startedAt)
                ? directRunCommandIds(task.id, startedAt.value)
                : [];
              // An edit during dispatch can move the interval slot into the future. Its receipt
              // still determines cadence even though that slot cannot be retried.
              const accepted =
                (Option.isSome(retryAt) || hasIntervalSlot) &&
                Option.isSome(startedAt) &&
                (yield* sql<{ readonly command_id: string }>`
                  SELECT command_id FROM orchestration_command_receipts
                  WHERE status = 'accepted'
                    AND (
                      command_id IN ${sql.in(runCommandIds)}
                      OR (
                        command_id >= ${wakePrefix}
                        AND command_id < ${wakePrefixUpper}
                        AND accepted_at >= ${iso(startedAt.value)}
                      )
                    )
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.map((row) => row.command_id)),
                  Effect.orElseSucceed(() => false as const),
                ));
              const retry = Option.isSome(retryAt) && accepted !== false && accepted.length === 0;
              // A dispatched scheduled run keeps the cadence of its slot, as when it finishes.
              const keepCadence =
                accepted !== false && accepted.some((id) => id.endsWith(":scheduled"));
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    thread_id = ${recoveredThread(runCommandIds)},
                    next_run_at = ${retry ? iso(retryAt.value) : keepCadence ? nextRunAfterRun(task, now, defaultTimeZone, startupManagedIds, task.nextRunAt) : next},
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN ${retry ? 1 : 0} = 1 THEN 0 WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              return;
            }
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          });
          const result = yield* Effect.result(recover(initial));
          if (Result.isSuccess(result)) return;
          const { task_id: taskId, last_run_at: startedAt } = initial;
          yield* Effect.logWarning("Could not recover interrupted schedule task run", {
            taskId,
            cause: result.failure,
          });
          // A new run can claim the same timestamp while this retry waits for the writer.
          const retry = Effect.gen(function* () {
            const [row] = yield* sql<ScheduledTaskRow>`SELECT * FROM scheduled_tasks
              WHERE task_id IS ${taskId} AND last_run_status = 'running' AND last_run_at IS ${startedAt}`;
            const active: ReadonlySet<string> = yield* Ref.get(activeRuns);
            if (active.has(taskId) || !startupRetries.has(taskId)) return false;
            if (row) yield* recover(row);
            return true;
          }).pipe(sql.withTransaction);
          startupRetries.set(taskId, retry.pipe(Effect.orElseSucceed(() => false)));
        }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Older versions could leave a task on without its next run, which never comes due.
    yield* Effect.gen(function* () {
      const rows = yield* sql<ScheduledTaskRow>`
        SELECT * FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NULL AND last_run_status <> 'running'
      `.pipe(NodeSqliteClient.readOnly);
      const now = yield* localNow;
      for (const row of rows) {
        const task = yield* Effect.option(decodeRow(row));
        const next = Option.isSome(task) ? nextRunAfterRun(task.value, now) : null;
        // Webhook tasks and used one-time tasks have none, and a one-time task is not sent late.
        if (next === null || next <= iso(now)) continue;
        yield* sql`UPDATE scheduled_tasks SET next_run_at = ${next} WHERE task_id = ${row.task_id}`;
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not restore missing schedule task runs", { cause }),
      ),
    );

    // Resume outcome watches for turns a restart left unfinished.
    yield* sql<{
      task_id: ScheduledTaskId;
      last_run_at: string;
      pending_outcome_thread_id: ThreadId;
      pending_outcome_message_id: MessageId;
    }>`
      SELECT task_id, last_run_at, pending_outcome_thread_id, pending_outcome_message_id
      FROM scheduled_tasks
      WHERE pending_outcome_message_id IS NOT NULL AND last_run_at IS NOT NULL
    `.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) =>
            watchRunOutcome(
              row.task_id,
              row.last_run_at,
              row.pending_outcome_thread_id,
              row.pending_outcome_message_id,
            ),
          { discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not resume scheduled run outcome watches", { cause }),
      ),
    );

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      Effect.all([listRows(), getDefaultTimeZone()]).pipe(
        Effect.map(([tasks, defaultTimeZone]) => ({
          tasks,
          timeZone: defaultTimeZone ?? DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (input) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const initial = yield* findTask(id, null);
      const expected = input.expectedUpdatedAt;
      if (expected !== undefined && expected !== (initial?.updatedAt ?? null)) {
        return yield* scheduleConflict(id);
      }
      // An unchanged destination is not validated (it may be archived). Inherit the
      // binding at commit time so a concurrent unbind cannot restore the old thread.
      const threadId = input.threadId === initial?.threadId ? null : (input.threadId ?? null);
      if (threadId !== null && input.threadMode !== "new_thread") {
        yield* requireDestinationThread(threadId, input.projectId, id);
      }
      const workspaceStrategy = yield* resolveWorkspaceStrategy(
        input.projectId,
        input.workspaceStrategy,
      );
      const origin = yield* readWebhookOrigin;
      const runSave = Effect.gen(function* () {
        const persistedManagedIds = yield* getWatchdogManagedIds();
        const initialThreadMode = resolveThreadMode(input, initial);
        const shouldPersistManagedId =
          CONTEXT_MODE &&
          contextStore !== undefined &&
          id !== CONTEXT_WATCHDOG_TASK_ID &&
          !persistedManagedIds?.has(id) &&
          ((initial !== null && isContextWatchdogManagedTask(initial, persistedManagedIds)) ||
            isContextWatchdogManagedTask(
              {
                id,
                title: input.title,
                prompt: input.prompt,
                threadMode: initialThreadMode,
                runtimeMode: input.runtimeMode,
              },
              persistedManagedIds,
            ));
        const tx = saveTaskInTx(
          id,
          { ...input, threadId, workspaceStrategy },
          initial,
          origin,
          persistedManagedIds,
        );
        return yield* (
          shouldPersistManagedId
            ? contextStore.commitWatchdogManagedTaskId(id, tx)
            : sql.withTransaction(tx)
        ).pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not save schedule task.", { taskId: id, cause }),
          ),
        );
      });
      const saved = yield* contextStore !== undefined &&
      input.schedule.type === "fixed_time" &&
      input.schedule.timeZone == null
        ? contextStore.withTimeZoneLock(runSave)
        : runSave;
      yield* notifyChanged;
      return { task: saved };
    });

    const saveTaskInTx = Effect.fnUntraced(function* (
      id: ScheduledTaskId,
      input: UpsertInput,
      initial: ScheduledTask | null,
      origin: WebhookOrigin,
      persistedManagedIds: ReadonlySet<string> | undefined,
    ) {
      const now = yield* localNow;
      const existingTask = yield* findTask(id, origin);
      // BEGIN IMMEDIATE holds the writer through the save. Check before spending a secretRef.
      const expected = input.expectedUpdatedAt;
      if (expected !== undefined && expected !== (existingTask?.updatedAt ?? null)) {
        return yield* scheduleConflict(id);
      }
      if (input.requireExisting === true && existingTask === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      // Preserve a concurrent toggle or departure disable on an unrelated edit.
      const enabled =
        initial?.enabled === input.enabled && existingTask !== null
          ? existingTask.enabled
          : input.enabled;
      const gateScript =
        input.gateScript === undefined ? existingTask?.gateScript : input.gateScript;
      if (
        gateDenial !== undefined &&
        gateScript != null &&
        (enabled || gateScript !== existingTask?.gateScript)
      ) {
        return yield* taskError(gateDenial, { taskId: id });
      }
      if (enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(webhookPolicyBlock, { taskId: id });
      }
      const threadMode = resolveThreadMode(input, existingTask ?? initial);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project (and for independent tasks, its provider), so
      // moving either leaves the old thread for a fresh one on the next run.
      const movedOffThread =
        existingTask !== null &&
        keptThreadId === existingTask.threadId &&
        (existingTask.projectId !== input.projectId ||
          (threadMode !== "continue" &&
            existingTask.modelSelection.instanceId !== input.modelSelection.instanceId));
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        enabled && threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                input.schedule.signature == null
                  ? null
                  : {
                      header: input.schedule.signature.header.toLowerCase(),
                      encoding: input.schedule.signature.encoding,
                      prefix: input.schedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...(input.schedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: input.schedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                input.schedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : input.schedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
            : input.schedule.type === "fixed_time"
              ? (() => {
                  // Omitted keeps the stored timeZone so older web/mobile editors can re-save
                  // without erasing it; explicit `null` clears the override.
                  const timeZone =
                    input.schedule.timeZone === undefined
                      ? existingTask?.schedule.type === "fixed_time"
                        ? existingTask.schedule.timeZone
                        : undefined
                      : (input.schedule.timeZone ?? undefined);
                  const missedRunPolicy =
                    input.schedule.missedRunPolicy === undefined
                      ? existingTask?.schedule.type === "fixed_time"
                        ? existingTask.schedule.missedRunPolicy
                        : undefined
                      : (input.schedule.missedRunPolicy ?? undefined);
                  const maxCatchUpMs =
                    missedRunPolicy !== "run_once_on_wake"
                      ? undefined
                      : input.schedule.maxCatchUpMs === undefined
                        ? existingTask?.schedule.type === "fixed_time"
                          ? existingTask.schedule.maxCatchUpMs
                          : undefined
                        : (input.schedule.maxCatchUpMs ?? undefined);
                  return {
                    type: "fixed_time" as const,
                    timeOfDay: input.schedule.timeOfDay,
                    ...(input.schedule.weekdays === undefined
                      ? {}
                      : { weekdays: input.schedule.weekdays }),
                    ...(timeZone === undefined ? {} : { timeZone }),
                    ...(missedRunPolicy === undefined ? {} : { missedRunPolicy }),
                    ...(maxCatchUpMs === undefined ? {} : { maxCatchUpMs }),
                  };
                })()
              : input.schedule;
      // Preserve a legacy timezone migration that ran between `initial` and acquiring the
      // timezone lock so a prompt-only or toggle edit does not overwrite `schedule_json`
      // with the stale pre-migration wall time.
      const inputLeftInitialScheduleUnchanged =
        initial !== null && isSameSchedule(initial.schedule, schedule);
      let effectiveSchedule = schedule;
      if (
        initial !== null &&
        existingTask !== null &&
        existingTask.updatedAt !== initial.updatedAt &&
        schedule.type === "fixed_time" &&
        schedule.timeZone === undefined &&
        inputLeftInitialScheduleUnchanged &&
        existingTask.schedule.type === "fixed_time" &&
        existingTask.schedule.timeZone === undefined &&
        !isSameSchedule(existingTask.schedule, initial.schedule)
      ) {
        effectiveSchedule = existingTask.schedule;
      }
      const wasManaged =
        existingTask !== null && isContextWatchdogManagedTask(existingTask, persistedManagedIds);
      const willBeManaged =
        wasManaged ||
        isContextWatchdogManagedTask(
          {
            id,
            title: input.title,
            prompt: input.prompt,
            threadMode,
            runtimeMode: input.runtimeMode,
          },
          persistedManagedIds,
        );
      const nextManagedIds =
        willBeManaged && id !== CONTEXT_WATCHDOG_TASK_ID
          ? new Set([...(persistedManagedIds ?? []), id])
          : persistedManagedIds;
      const managedStatusUnchanged =
        existingTask !== null && (!CONTEXT_MODE || wasManaged === willBeManaged);
      const scheduleUnchanged =
        existingTask !== null &&
        managedStatusUnchanged &&
        existingTask.enabled === enabled &&
        isSameSchedule(existingTask.schedule, effectiveSchedule);
      if (!scheduleUnchanged) {
        yield* requireFutureOnce({ enabled, schedule: effectiveSchedule }, now, id);
      }
      let webhook;
      if (input.schedule.type === "webhook") {
        const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
        const token = existing?.token ?? (yield* newWebhookToken);
        const signature = input.schedule.signature;
        // A secretRef is a value the user entered for an agent; this
        // save consumes it, so it cannot be used again. A replay of a
        // save that already used it keeps the secret that save stored.
        const replay = input.commandId !== undefined && existing?.secret != null;
        const fromRef =
          signature?.secretRef === undefined
            ? undefined
            : yield* secretRequests
                .consume({ ref: signature.secretRef, projectId: input.projectId })
                .pipe(
                  Effect.catch((error) =>
                    replay ? Effect.void : Effect.fail(taskError(error.message, { taskId: id })),
                  ),
                );
        // A ref, when given, is the only source: a plain secret sent
        // alongside it must not replace what a replayed save stored.
        const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
        const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
        const secretChanged = signature == null || provided !== undefined || existing === null;
        if (signature != null && secret === null) {
          return yield* taskError("A webhook signature check needs a signing secret.", {
            taskId: id,
          });
        }
        webhook = { token, secret, secretChanged };
      } else {
        webhook = { token: null, secret: null, secretChanged: true };
      }
      const { createdFrom } = existingTask ?? initial ?? input;
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled,
        schedule: effectiveSchedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        // Omitted keeps the stored mode, so clients and tools that predate it keep it on re-save.
        sendMode: input.sendMode ?? existingTask?.sendMode ?? "queue",
        workspaceStrategy: input.workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? initial?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        ...(createdFrom === undefined ? {} : { createdFrom }),
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt(
              {
                id,
                title: input.title,
                prompt: input.prompt,
                threadMode,
                runtimeMode: input.runtimeMode,
                enabled,
                schedule: effectiveSchedule,
              },
              now,
              yield* getDefaultTimeZone(),
              nextManagedIds,
            ),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        ...(existingTask?.lastRunQueued === true ? { lastRunQueued: true } : {}),
        ...(existingTask?.lastRunInProgress === true ? { lastRunInProgress: true } : {}),
        runCount: existingTask?.runCount ?? 0,
        ...(gateScript == null ? {} : { gateScript }),
      };
      yield* saveTask(
        task,
        input.requireExisting === true,
        input.sendMode,
        scheduleUnchanged ? existingTask.schedule : null,
        threadId === null && input.unbindThread === true ? (existingTask?.threadId ?? null) : null,
        webhook,
      );
      return (yield* findTask(id, origin)) ?? task;
    });

    const setEnabledInTx = Effect.fnUntraced(function* (
      input: ScheduledTaskSetEnabledInput,
      origin: WebhookOrigin,
    ) {
      const existing = yield* findTask(input.id, origin);
      if (existing === null) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      if (existing.enabled === input.enabled) return { task: existing, changed: false as const };
      if (input.enabled && existing.gateScript !== undefined && gateDenial !== undefined) {
        return yield* taskError(gateDenial, { taskId: input.id });
      }
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      yield* requireFutureOnce(
        { enabled: input.enabled, schedule: existing.schedule },
        now,
        input.id,
      );
      const [defaultTimeZone, managedIds] = yield* Effect.all([
        getDefaultTimeZone(),
        getWatchdogManagedIds(),
      ]);
      const computed = nextRunAt(
        {
          ...existing,
          enabled: input.enabled,
        },
        now,
        defaultTimeZone,
        managedIds,
      );
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const updated = yield* sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET enabled = ${input.enabled ? 1 : 0},
            next_run_at = ${computed},
            updated_at = ${iso(now)}
        WHERE task_id = ${input.id}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not update schedule task.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      return {
        task: { ...existing, enabled: input.enabled, nextRunAt: computed, updatedAt: iso(now) },
        changed: true as const,
      };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      const origin = yield* readWebhookOrigin;
      const existing = yield* findTask(input.id, origin);
      if (existing !== null && existing.enabled === input.enabled) return { task: existing };
      const update = sql
        .withTransaction(setEnabledInTx(input, origin))
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      const result = yield* existing !== null
        ? withDefaultTimeZoneLock(existing.schedule, update)
        : update;
      if (result.changed) yield* notifyChanged;
      return { task: result.task };
    });

    const retargetProvider: ScheduledTaskService["Service"]["retargetProvider"] = Effect.fn(
      "ScheduledTaskService.retargetProvider",
    )(function* (input) {
      if (input.fromInstanceId === input.modelSelection.instanceId) {
        return { updatedTaskIds: [] };
      }
      const now = yield* localNow;
      const encoded = yield* encodeModelSelectionJson(input.modelSelection).pipe(
        Effect.mapError((cause) =>
          taskError("Could not encode schedule model selection.", { cause }),
        ),
      );
      const updated = yield* sql<{ readonly task_id: string }>`
        UPDATE scheduled_tasks
        SET model_selection_json = ${encoded},
            thread_id = NULL,
            updated_at = ${iso(now)}
        WHERE thread_mode != 'continue'
          AND json_valid(model_selection_json)
          AND COALESCE(
            json_extract(model_selection_json, '$.instanceId'),
            json_extract(model_selection_json, '$.provider')
          ) = ${input.fromInstanceId}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) => taskError("Could not retarget scheduled tasks.", { cause })),
      );
      if (updated.length > 0) yield* notifyChanged;
      return {
        updatedTaskIds: updated.map((row) => ScheduledTaskId.make(row.task_id)),
      };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input) =>
      deleteRow(input.id).pipe(
        Effect.andThen(forgetWebhookTask(input.id)),
        Effect.andThen(
          contextStore === undefined
            ? Effect.void
            : contextStore.forgetWatchdogManagedTaskId(input.id).pipe(Effect.ignore),
        ),
        Effect.andThen(notifyChanged),
        Effect.as({ id: input.id }),
      );

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const { removed, cancelled } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            const removed = yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
            // A task whose run opened this thread stays, but its outcome watch cannot read a
            // deleted thread. The deletion cancelled the run, so record that here.
            const cancelled = yield* sql`
            UPDATE scheduled_tasks
            SET last_run_error = CASE last_run_status
                  WHEN 'succeeded' THEN ${UNSUCCESSFUL_RUN_ERRORS.cancelled} ELSE last_run_error END,
                last_run_status = 'failed', last_run_queued = 0,
                next_run_at = CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE next_run_at END,
                pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
            WHERE pending_outcome_thread_id = ${threadId}
            RETURNING task_id
          `;
            return { removed, cancelled };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(
        removed,
        ({ task_id }) =>
          forgetWebhookTask(task_id).pipe(
            Effect.andThen(
              contextStore === undefined
                ? Effect.void
                : contextStore.forgetWatchdogManagedTaskId(task_id).pipe(Effect.ignore),
            ),
          ),
        { discard: true },
      );
      if (removed.length > 0 || cancelled.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql<{ task_id: ScheduledTaskId }>`
        UPDATE scheduled_tasks SET project_id = ${input.projectId}
        WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not move the thread's schedule tasks.", { cause }),
        ),
      );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type === "webhook" && input.webhookPayload === undefined) {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      const guard =
        input.onlyIfEnabled ||
        input.onlyIfNeverDispatched ||
        input.promptPrefix !== undefined ||
        input.fireKey !== undefined ||
        input.webhookPayload !== undefined
          ? {
              ...(input.onlyIfEnabled ? { onlyIfEnabled: true } : {}),
              ...(input.onlyIfNeverDispatched ? { onlyIfNeverDispatched: true } : {}),
              ...(input.promptPrefix === undefined ? {} : { promptPrefix: input.promptPrefix }),
              ...(input.fireKey === undefined ? {} : { fireKey: input.fireKey }),
              ...(input.webhookPayload === undefined
                ? {}
                : { webhookPayload: input.webhookPayload }),
            }
          : undefined;
      return yield* runTask(task, "manual", undefined, undefined, guard).pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliverySummaryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliverySummaryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliverySummaryRow>`
        SELECT
          d.delivery_id, d.task_id, d.received_at, d.method, d.headers_json,
          d.body_bytes, d.outcome, d.signature_verified, d.missing_fields_json, d.error,
          EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        yield* releaseReplay(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        ) OR relay_delivery_id IN (
          SELECT ${`\u0000claim:`} || substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        )`.pipe(Effect.mapError(dedupeError));
        if (deliveryId.startsWith("delivery:relay:")) {
          const relayId = deliveryId.slice("delivery:relay:".length);
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (${relayId}, ${`\u0000claim:${relayId}`})`.pipe(
            Effect.mapError(dedupeError),
          );
        }
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.all([
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
          Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
        ]);
      const dispatched = yield* Ref.make(false);
      return yield* runTask(task, "webhook", { deliveryId, prompt, dispatched }).pipe(
        Effect.flatMap(({ dispatchFailed }) =>
          dispatchFailed
            ? runOutcome("failed").pipe(
                Effect.andThen(markDeliveryFailed(deliveryId, "The run failed to start.")),
                Effect.andThen(releaseFailedDelivery(deliveryId)),
              )
            : runOutcome("started"),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
            ),
        }),
        Effect.as(true),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const started = yield* Ref.get(dispatched);
            yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
            yield* runOutcome(started ? "started" : "failed");
            yield* markDeliveryFailed(
              deliveryId,
              started
                ? "The run started, but completion could not be recorded."
                : "The run failed to start.",
            );
            if (!started) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const counted =
                      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
                WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                    if (counted.length > 0)
                      yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
                WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                  }),
                )
                .pipe(Effect.mapError(dedupeError));
              yield* releaseFailedDelivery(deliveryId);
            }
            // Pending windows retry the same command id to finish bookkeeping.
            return !started;
          }),
        ),
      );
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (schedule.type !== "webhook") return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        request.relayDeliveryId === undefined
          ? `delivery:${yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
              )}`
          : `delivery:relay:${request.relayDeliveryId}`,
      );
      // Claimed in its own table, kept longer than the relay holds a request,
      // because the delivery log is trimmed. A rate-limited delivery stays
      // held on the relay, so it must give up its claim or the next pass
      // would treat it as already delivered.
      let claimAcquired = false;
      let relayTracked = false;
      const untrackRelay = Effect.suspend(() => {
        if (!relayTracked || request.relayDeliveryId === undefined) return Effect.void;
        relayTracked = false;
        const relayId = request.relayDeliveryId;
        return Ref.update(activeRelayDeliveries, (active) => {
          const next = new Map(active);
          const count = (next.get(relayId) ?? 1) - 1;
          if (count <= 0) next.delete(relayId);
          else next.set(relayId, count);
          return next;
        });
      });
      const releaseClaim = <A>(result: A) =>
        !claimAcquired || request.relayDeliveryId === undefined
          ? untrackRelay.pipe(Effect.as(result))
          : sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id IN (${request.relayDeliveryId}, ${`\u0000claim:${request.relayDeliveryId}`})
              `.pipe(Effect.ignore, Effect.andThen(untrackRelay), Effect.as(result));
      // From the claim until the run is forked nothing may interrupt: a
      // request dropped in between (the relay hangs up after its timeout)
      // would leave a claimed delivery that never runs, or a queue slot that
      // is never released.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (request.relayDeliveryId !== undefined) {
            const relayId = request.relayDeliveryId;
            const pendingClaimKey = `\u0000claim:${relayId}`;
            const acquired = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const inserted = yield* sql<{ relay_delivery_id: string }>`
                    INSERT INTO scheduled_task_webhook_relay_deliveries
                      (relay_delivery_id, task_id, seen_at)
                    VALUES (${relayId}, ${task.id}, ${iso(now)})
                    ON CONFLICT (relay_delivery_id) DO NOTHING
                    RETURNING relay_delivery_id
                  `;
                  if (inserted.length > 0) {
                    yield* sql`
                      INSERT INTO scheduled_task_webhook_relay_deliveries
                        (relay_delivery_id, task_id, seen_at)
                      VALUES (${pendingClaimKey}, ${task.id}, ${iso(now)})
                      ON CONFLICT (relay_delivery_id) DO UPDATE SET seen_at = excluded.seen_at
                    `;
                    yield* Ref.update(activeRelayDeliveries, (active) =>
                      new Map(active).set(relayId, (active.get(relayId) ?? 0) + 1),
                    );
                    relayTracked = true;
                    return true;
                  }
                  // Only post-upgrade claims that still carry their pending-claim marker are
                  // eligible for abandoned-claim recovery; pre-upgrade relay rows and completed
                  // deliveries (whose marker was cleared on completion) stay deduplicated through
                  // their 48h retention window.
                  const pendingClaimMarker = yield* sql`
                    SELECT 1 FROM scheduled_task_webhook_relay_deliveries
                    WHERE relay_delivery_id = ${pendingClaimKey}
                    LIMIT 1
                  `;
                  if (pendingClaimMarker.length === 0) {
                    return false;
                  }
                  const ownerCmd = `scheduled-task:${task.id}:webhook:${deliveryId}`;
                  const ownerInitCmd = `${ownerCmd}:initial-message`;
                  const [acceptedRows, dispatchedReplayRows, pendingRows, liveRelay, liveHttp] =
                    yield* Effect.all([
                      sql`
                        SELECT 1 FROM orchestration_command_receipts
                        WHERE status = 'accepted'
                          AND command_id IN (${ownerCmd}, ${ownerInitCmd})
                        LIMIT 1
                      `,
                      sql`
                        SELECT 1 FROM scheduled_task_webhook_replay_keys
                        WHERE task_id = ${task.id}
                          AND delivery_id = ${`dispatched:${deliveryId}`}
                        LIMIT 1
                      `,
                      sql`
                        SELECT 1 FROM scheduled_task_webhook_pending
                        WHERE task_id = ${task.id}
                          AND state IN ('pending', 'dispatching', 'running', 'completed')
                          AND (
                            delivery_id = ${deliveryId}
                            OR EXISTS (
                              SELECT 1 FROM json_each(delivery_ids_json) WHERE value = ${deliveryId}
                            )
                          )
                        LIMIT 1
                      `,
                      Ref.get(activeRelayDeliveries).pipe(
                        Effect.map((active) => (active.get(relayId) ?? 0) > 0),
                      ),
                      replayClaimLiveness.isLiveHttpClaim(deliveryId),
                    ]);
                  if (
                    acceptedRows.length > 0 ||
                    dispatchedReplayRows.length > 0 ||
                    pendingRows.length > 0 ||
                    liveRelay ||
                    liveHttp
                  ) {
                    return false;
                  }
                  // Abandoned post-upgrade pre-accept relay claim: reclaim it.
                  yield* sql`
                    DELETE FROM scheduled_task_webhook_relay_deliveries
                    WHERE relay_delivery_id IN (${relayId}, ${pendingClaimKey})
                  `;
                  yield* sql`
                    DELETE FROM scheduled_task_webhook_replay_keys
                    WHERE task_id = ${task.id} AND delivery_id = ${deliveryId}
                  `;
                  const reclaimed = yield* sql<{ relay_delivery_id: string }>`
                    INSERT INTO scheduled_task_webhook_relay_deliveries
                      (relay_delivery_id, task_id, seen_at)
                    VALUES (${relayId}, ${task.id}, ${iso(now)})
                    ON CONFLICT (relay_delivery_id) DO NOTHING
                    RETURNING relay_delivery_id
                  `;
                  if (reclaimed.length === 0) return false;
                  yield* sql`
                    INSERT INTO scheduled_task_webhook_relay_deliveries
                      (relay_delivery_id, task_id, seen_at)
                    VALUES (${pendingClaimKey}, ${task.id}, ${iso(now)})
                    ON CONFLICT (relay_delivery_id) DO UPDATE SET seen_at = excluded.seen_at
                  `;
                  yield* Ref.update(activeRelayDeliveries, (active) =>
                    new Map(active).set(relayId, (active.get(relayId) ?? 0) + 1),
                  );
                  relayTracked = true;
                  return true;
                }),
              )
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not record webhook delivery.", { taskId: task.id, cause }),
                ),
              );
            if (!acquired) {
              yield* observe("duplicate");
              return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
            }
            claimAcquired = true;
            yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
              `.pipe(Effect.ignore);
          }
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          if (!task.enabled) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            maxAgeMinutes !== null &&
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
              maxAgeMinutes * 60_000
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            });
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
              .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const queueKey = `${task.id}\u0000${task.createdAt}`;
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
            if (
              (row?.count ?? 0) + ((yield* Ref.get(webhookQueued)).get(queueKey) ?? 0) >=
              WEBHOOK_MAX_QUEUED_PER_TASK
            )
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(effect).pipe(
              Effect.catch((cause) =>
                cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "queue_full"
                          ? ("queue_full" as const)
                          : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          const deduped =
            schedule.dedupe === undefined
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => replaceDeliveryRequest(ownerId, request),
                      replayClaimLiveness,
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return yield* releaseClaim({ _tag: "rate_limited", outcome: deduped.outcome } as const);
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "duplicate")
              return yield* releaseClaim({ _tag: "accepted", deliveryId, outcome } as const);
            claimAcquired = false;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const rendered = renderWebhookPrompt(task.prompt, request, frameId);
          // Providers trim the prompt before checking, so whitespace around
          // it is free.
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* log("dispatch_failed", {
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
              error: PROMPT_TOO_LONG,
            });
            yield* releaseReplay(deliveryId);
            yield* observe("prompt_too_long");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "prompt_too_long" as const,
            });
          }
          // Bound the deliveries one task holds, so steady traffic to a stuck
          // task cannot pile up parked fibers.
          yield* refundRejectionSlot;
          let queueReserved = false;
          const release = Effect.suspend(() => {
            if (!queueReserved) return Effect.void;
            queueReserved = false;
            return Effect.all([
              Ref.update(webhookQueued, (counts) => {
                const next = new Map(counts);
                const count = (next.get(queueKey) ?? 1) - 1;
                if (count <= 0) next.delete(queueKey);
                else next.set(queueKey, count);
                return next;
              }),
              Ref.update(activeHttpReplayDeliveries, (activeClaims) => {
                const next = new Map(activeClaims);
                const count = (next.get(deliveryId) ?? 1) - 1;
                if (count <= 0) next.delete(deliveryId);
                else next.set(deliveryId, count);
                return next;
              }),
            ]).pipe(Effect.asVoid);
          });
          // Serialize immediate reservations with persisted window admission.
          const reserveImmediate = Effect.gen(function* () {
            yield* checkCapacity;
            yield* reserve;
            yield* Ref.update(webhookQueued, (counts) =>
              new Map(counts).set(queueKey, (counts.get(queueKey) ?? 0) + 1),
            );
            yield* Ref.update(activeHttpReplayDeliveries, (activeClaims) =>
              new Map(activeClaims).set(deliveryId, (activeClaims.get(deliveryId) ?? 0) + 1),
            );
            queueReserved = true;
          });
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                reserveImmediate,
                replayClaimLiveness,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
              return outcome;
            }),
          ).pipe(Effect.onError(() => release));
          if (typeof admitted !== "string") {
            yield* release;
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return yield* releaseClaim({
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const);
          }
          if (admitted === "duplicate") {
            yield* release;
            yield* observe("duplicate");
            return yield* releaseClaim({
              _tag: "accepted",
              deliveryId,
              outcome: "duplicate",
            } as const);
          }
          yield* observe("accepted");
          const permit = yield* webhookPermit(task.id);
          yield* runWebhookDelivery(task, deliveryId, rendered.prompt).pipe(
            permit.withPermits(1),
            Effect.ensuring(release),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.forkIn(serviceScope),
          );
          // Dispatch owns the accepted delivery now; retries must keep its claim.
          claimAcquired = false;
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }).pipe(
          Effect.onError(() =>
            Effect.all([
              releaseClaim(undefined),
              (request.relayDeliveryId === undefined || claimAcquired
                ? releaseReplay(deliveryId)
                : Effect.void
              ).pipe(Effect.ignore),
            ]),
          ),
          Effect.ensuring(untrackRelay),
        ),
      );
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
      attributes: routineSpan,
    })(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                delivery_ids_json: string;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, delivery_ids_json, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                  yield* remove;
                } else {
                  yield* sql.withTransaction(
                    Effect.gen(function* () {
                      const completedRelayIds = new Set<string>();
                      if (entry.delivery_id.startsWith("delivery:relay:")) {
                        completedRelayIds.add(entry.delivery_id.slice("delivery:relay:".length));
                      }
                      const parsed = decodeDeliveryIdsJson(entry.delivery_ids_json);
                      if (Option.isSome(parsed)) {
                        for (const item of parsed.value) {
                          if (typeof item === "string" && item.startsWith("delivery:relay:")) {
                            completedRelayIds.add(item.slice("delivery:relay:".length));
                          }
                        }
                      }
                      for (const completedRelayId of completedRelayIds) {
                        yield* sql`
                          DELETE FROM scheduled_task_webhook_relay_deliveries
                          WHERE relay_delivery_id = ${`\u0000claim:${completedRelayId}`}
                        `;
                      }
                      yield* remove;
                    }),
                  );
                }
                continue;
              }
              // An accepted command belongs to its original thread, even if the task was rebound.
              // Finish its bookkeeping before parsing or dispatching the pending request again.
              if (entry.state === "running") {
                const fireKey = `${taskId}:webhook:${entry.delivery_id}`;
                const [receipt] = yield* sql<{ aggregate_id: ThreadId }>`
                  SELECT aggregate_id FROM orchestration_command_receipts
                  WHERE command_id = ${`scheduled-task:${fireKey}`} AND status = 'accepted'
                `.pipe(NodeSqliteClient.readOnly);
                if (receipt !== undefined) {
                  const threadId = receipt.aggregate_id;
                  const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
                  const [recorded] = yield* sql.withTransaction(
                    Effect.gen(function* () {
                      // Count each running window once, even when a newer run owns the outcome.
                      const counted = yield* sql`
                        UPDATE scheduled_tasks SET run_count = run_count + 1
                        WHERE task_id = ${taskId} AND EXISTS (
                          SELECT 1 FROM scheduled_task_webhook_pending
                          WHERE delivery_id = ${entry.delivery_id} AND state = 'running'
                        ) RETURNING task_id
                      `;
                      if (counted.length === 0) return [];
                      yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL
                      WHERE delivery_id = ${entry.delivery_id}`;
                      yield* sql`
                        UPDATE scheduled_task_webhook_replay_keys
                        SET delivery_id = ${`dispatched:${entry.delivery_id}`}
                        WHERE task_id = ${taskId} AND delivery_id = ${entry.delivery_id}
                      `;
                      const completedRelayIds = new Set<string>();
                      if (entry.delivery_id.startsWith("delivery:relay:")) {
                        completedRelayIds.add(entry.delivery_id.slice("delivery:relay:".length));
                      }
                      const parsed = decodeDeliveryIdsJson(entry.delivery_ids_json);
                      if (Option.isSome(parsed)) {
                        for (const item of parsed.value) {
                          if (typeof item === "string" && item.startsWith("delivery:relay:")) {
                            completedRelayIds.add(item.slice("delivery:relay:".length));
                          }
                        }
                      }
                      for (const completedRelayId of completedRelayIds) {
                        yield* sql`
                          DELETE FROM scheduled_task_webhook_relay_deliveries
                          WHERE relay_delivery_id = ${`\u0000claim:${completedRelayId}`}
                        `;
                      }
                      const latest = yield* sql<{ last_run_at: string }>`
                        UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL,
                          thread_id = ${recoveredWebhookThread}, pending_outcome_thread_id = ${threadId},
                          pending_outcome_message_id = ${messageId}
                        WHERE task_id = ${taskId} AND last_run_webhook_delivery_id = ${entry.delivery_id}
                        RETURNING last_run_at
                      `;
                      yield* remove;
                      return latest;
                    }),
                  );
                  yield* notifyChanged;
                  if (recorded !== undefined) {
                    yield* watchRunOutcome(taskId, recorded.last_run_at, threadId, messageId);
                  }
                  continue;
                }
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered: renderWebhookPrompt(task.prompt, request, frameId),
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered } = prepared.value;
              if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                if (taskJson !== null)
                  yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                if (!(yield* runWebhookDelivery(task, entry.delivery_id, rendered.prompt))) return;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    const recomputeDefaultTimeZoneSchedules: NonNullable<
      ScheduledTaskService["Service"]["recomputeDefaultTimeZoneSchedules"]
    > = Effect.fn("ScheduledTaskService.recomputeDefaultTimeZoneSchedules")(function* () {
      const now = yield* localNow;
      const [defaultTimeZone, managedIds] = yield* Effect.all([
        getDefaultTimeZone(),
        getWatchdogManagedIds(),
      ]);
      const updatedTaskIds = new Set<ScheduledTaskId>();

      // Run one-time legacy custom-schedule conversion, remaining default-TZ `nextRunAt`
      // recomputations, legacy-migration completion, and `user_time_zone_sync_pending` clearing
      // inside ONE atomic SQLite transaction so a crash can never leave a migrated DST slot
      // exposed to a second recomputation pass on startup.
      const legacyMigration =
        contextStore !== undefined ? yield* contextStore.getPendingLegacyScheduleMigration() : null;
      const runSync = Effect.gen(function* () {
        const rows = yield* selectAllRows();
        const tasks = yield* Effect.forEach(rows, (row) => decodeRow(row, null), {
          concurrency: 1,
        });
        const migratedTaskIds = new Set<ScheduledTaskId>();
        if (
          legacyMigration !== null &&
          defaultTimeZone !== undefined &&
          legacyMigration.fromTimeZone !== defaultTimeZone
        ) {
          for (const task of tasks) {
            if (
              task.schedule.type !== "fixed_time" ||
              task.schedule.timeZone !== undefined ||
              task.createdAt > legacyMigration.cutoffIso ||
              isContextBuiltInScheduleTask(task, managedIds)
            ) {
              continue;
            }
            const converted = convertFixedTimeScheduleTimeZone(
              task.schedule,
              legacyMigration.fromTimeZone,
              defaultTimeZone,
              now,
            );
            if (converted === null) continue;
            // Preserve the exact next legacy fire instant (including during fall-back repeated
            // DST hours) so the upcoming occurrence never shifts; subsequent runs use the
            // converted wall time in `defaultTimeZone`.
            const convertedNext =
              task.enabled && task.lastRunStatus !== "running"
                ? (nextRunAt(task, now, legacyMigration.fromTimeZone, managedIds) ??
                  nextRunAt({ ...task, schedule: converted }, now, defaultTimeZone, managedIds))
                : task.nextRunAt;
            const updated = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET schedule_json = ${encodeScheduleJson(converted)},
                  next_run_at = CASE WHEN last_run_status = 'running' THEN next_run_at ELSE ${convertedNext} END,
                  updated_at = ${iso(now)}
              WHERE task_id = ${task.id}
              RETURNING task_id
            `;
            if (updated.length > 0) {
              updatedTaskIds.add(task.id);
              migratedTaskIds.add(task.id);
            }
          }
        }

        for (const task of tasks) {
          if (
            migratedTaskIds.has(task.id) ||
            !task.enabled ||
            task.lastRunStatus === "running" ||
            task.schedule.type !== "fixed_time" ||
            task.schedule.timeZone !== undefined
          ) {
            continue;
          }
          const next = nextRunAt(task, now, defaultTimeZone, managedIds);
          if (next === task.nextRunAt) continue;
          const updated = yield* sql<{ task_id: string }>`
            UPDATE scheduled_tasks
            SET next_run_at = ${next}, updated_at = ${iso(now)}
            WHERE task_id = ${task.id} AND last_run_status <> 'running' AND updated_at = ${task.updatedAt}
            RETURNING task_id
          `;
          if (updated.length > 0) updatedTaskIds.add(task.id);
        }
      });

      yield* (
        contextStore !== undefined && defaultTimeZone !== undefined
          ? contextStore.commitTimeZoneSync(defaultTimeZone, runSync)
          : sql.withTransaction(runSync)
      ).pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not recompute schedule time zones.", { cause }),
        ),
      );
      if (updatedTaskIds.size > 0) yield* notifyChanged;
      return { updatedTaskIds: [...updatedTaskIds] };
    });

    const reconcileWatchdogManagedTimers: NonNullable<
      ScheduledTaskService["Service"]["reconcileWatchdogManagedTimers"]
    > = Effect.fn("ScheduledTaskService.reconcileWatchdogManagedTimers")(function* () {
      if (!CONTEXT_MODE) return;
      const runReconcile = Effect.gen(function* () {
        const now = yield* localNow;
        const [defaultTimeZone, persistedManagedIds] = yield* Effect.all([
          getDefaultTimeZone(),
          getWatchdogManagedIds(),
        ]);
        const tasks = yield* listRows().pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const managedIds = new Set(persistedManagedIds ?? []);
        let changed = false;
        for (const task of tasks) {
          if (isContextWatchdogManagedTask(task, managedIds)) {
            if (
              task.id !== CONTEXT_WATCHDOG_TASK_ID &&
              contextStore !== undefined &&
              !managedIds.has(task.id)
            ) {
              yield* contextStore.recordWatchdogManagedTaskId(task.id).pipe(Effect.ignore);
              managedIds.add(task.id);
            }
            if (task.nextRunAt !== null) {
              const cleared = yield* sql<{ task_id: string }>`
                UPDATE scheduled_tasks
                SET next_run_at = NULL, updated_at = ${iso(now)}
                WHERE task_id = ${task.id} AND next_run_at IS NOT NULL AND updated_at = ${task.updatedAt}
                RETURNING task_id
              `.pipe(
                Effect.mapError((cause) =>
                  taskError("Could not clear Watchdog timer.", { taskId: task.id, cause }),
                ),
              );
              if (cleared.length > 0) changed = true;
            }
            continue;
          }
          // Restore timers on enabled tasks whose title matched PR #46's looser title-only
          // boot cleanup, now excluded by the stricter legacy Scout predicate (including future
          // `once` tasks, even if a manual run started before `runAt`).
          if (
            CONTEXT_WATCHDOG_MANAGED_TITLES.has(task.title.trim().toLowerCase()) &&
            task.enabled &&
            task.lastRunStatus !== "running" &&
            task.nextRunAt === null &&
            (task.schedule.type === "interval" ||
              task.schedule.type === "fixed_time" ||
              task.schedule.type === "once")
          ) {
            const restoredNext =
              task.schedule.type === "once"
                ? nextRunAfterRun(task, now, defaultTimeZone, managedIds) !== null
                  ? nextRunAt(task, now, defaultTimeZone, managedIds)
                  : null
                : nextRunAt(task, now, defaultTimeZone, managedIds);
            if (restoredNext !== null) {
              const restored = yield* sql<{ task_id: string }>`
                UPDATE scheduled_tasks
                SET next_run_at = ${restoredNext}, updated_at = ${iso(now)}
                WHERE task_id = ${task.id}
                  AND enabled = 1
                  AND next_run_at IS NULL
                  AND last_run_status <> 'running'
                  AND updated_at = ${task.updatedAt}
                RETURNING task_id
              `.pipe(
                Effect.mapError((cause) =>
                  taskError("Could not restore recurring schedule timer.", {
                    taskId: task.id,
                    cause,
                  }),
                ),
              );
              if (restored.length > 0) changed = true;
            }
          }
        }
        if (changed) yield* notifyChanged;
      });
      if (contextStore !== undefined) {
        yield* contextStore.withTimeZoneLock(runReconcile);
      } else {
        yield* runReconcile;
      }
    });

    return ScheduledTaskService.of({
      list,
      find: findTask,
      findSettled,
      subscribeList,
      upsert,
      setEnabled,
      retargetProvider,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      runNow,
      recomputeDefaultTimeZoneSchedules,
      reconcileWatchdogManagedTimers,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
