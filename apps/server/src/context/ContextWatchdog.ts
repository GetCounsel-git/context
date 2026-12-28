import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellThreadStatus } from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  CONTEXT_MODE,
  CONTEXT_WATCHDOG_TASK_ID,
  IS_LOCAL_CONTEXT_MODE,
  inboundAttribute,
  isContextScoutTask,
  isContextWatchdogManagedTask,
} from "./ContextMode.ts";
import {
  ContextStore,
  DEFAULT_WATCHDOG_QUIET_HOURS,
  type WatchdogQuietHours,
  type WatchdogState,
} from "./ContextStore.ts";

export const WATCHDOG_SILENCE_DEBOUNCE_MS = 10 * 60 * 1_000;
export const WATCHDOG_BURST_CAP_MS = 60 * 60 * 1_000;
const DISPATCH_FAILURE_BACKOFF_MS = 2 * 60 * 1_000;

const SCOUT_LEAD_MS = 60_000;
const SCOUT_OVERDUE_GRACE_MS = 2 * 60_000;

const ACTIVE_THREAD_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export type WatchdogTrigger = "silence_debounce" | "burst_cap";

export interface WatchdogTimingConfig {
  readonly silenceDebounceMs?: number;
  readonly burstCapMs?: number;
}

export type WatchdogDecision =
  | {
      readonly shouldFire: true;
      readonly trigger: WatchdogTrigger;
      readonly lastRunAt: string | null;
      readonly timeZone: string;
    }
  | {
      readonly shouldFire: false;
      readonly reason: "quiet_hours" | "coordinator_busy" | "waiting";
    };

function localTime(nowMs: number, timeZone: string) {
  const zone = Option.getOrElse(DateTime.zoneMakeNamed(timeZone), () => DateTime.zoneMakeLocal());
  return DateTime.setZone(DateTime.makeUnsafe(nowMs), zone);
}

export function isInQuietHours(
  nowMs: number,
  timeZone: string,
  quietHours: WatchdogQuietHours = DEFAULT_WATCHDOG_QUIET_HOURS,
): boolean {
  const hour = DateTime.toParts(localTime(nowMs, timeZone)).hour;
  if (quietHours.startHour === quietHours.endHour) return false;
  if (quietHours.startHour > quietHours.endHour) {
    return hour >= quietHours.startHour || hour < quietHours.endHour;
  }
  return hour >= quietHours.startHour && hour < quietHours.endHour;
}

const parseIsoMs = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const latestIso = (a: string | null, b: string | null): string | null => {
  const aMs = parseIsoMs(a);
  const bMs = parseIsoMs(b);
  if (aMs === null) return bMs === null ? null : b;
  if (bMs === null) return a;
  return aMs >= bMs ? a : b;
};

export function buildWatchdogHeader(input: {
  readonly trigger: WatchdogTrigger;
  readonly lastRunAt: string | null;
  readonly timeZone: string;
}): string {
  return `<context_watchdog_env${inboundAttribute("trigger", input.trigger)}${inboundAttribute(
    "lastRunAt",
    input.lastRunAt,
  )}${inboundAttribute("timeZone", input.timeZone)} />\n`;
}

export function evaluateWatchdogDecision(input: {
  readonly state: WatchdogState;
  readonly taskLastRunAt: string | null;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly quietHours?: WatchdogQuietHours;
  readonly coordinatorBusy: boolean;
  readonly config?: WatchdogTimingConfig;
}): WatchdogDecision {
  const quietHours = input.quietHours ?? DEFAULT_WATCHDOG_QUIET_HOURS;
  if (isInQuietHours(input.nowMs, input.timeZone, quietHours)) {
    return { shouldFire: false, reason: "quiet_hours" };
  }
  if (input.coordinatorBusy) {
    return { shouldFire: false, reason: "coordinator_busy" };
  }

  const dirtySinceMs = parseIsoMs(input.state.dirtySince);
  if (dirtySinceMs === null) return { shouldFire: false, reason: "waiting" };

  const lastUserMessageMs = parseIsoMs(input.state.lastUserMessageAt);
  const silenceDebounceMs = input.config?.silenceDebounceMs ?? WATCHDOG_SILENCE_DEBOUNCE_MS;
  const burstCapMs = input.config?.burstCapMs ?? WATCHDOG_BURST_CAP_MS;
  let trigger: WatchdogTrigger;
  if (lastUserMessageMs !== null && input.nowMs - lastUserMessageMs >= silenceDebounceMs) {
    trigger = "silence_debounce";
  } else if (input.nowMs - dirtySinceMs >= burstCapMs) {
    trigger = "burst_cap";
  } else {
    return { shouldFire: false, reason: "waiting" };
  }
  return {
    shouldFire: true,
    trigger,
    lastRunAt: latestIso(input.state.lastRunAt, input.taskLastRunAt),
    timeZone: input.timeZone,
  };
}

export function findWatchdogTask(
  tasks: ReadonlyArray<ScheduledTask>,
  persistedManagedIds?: ReadonlySet<string>,
): ScheduledTask | null {
  const byId = tasks.find((task) => task.id === CONTEXT_WATCHDOG_TASK_ID);
  if (byId !== undefined) return byId;
  return tasks.find((task) => isContextWatchdogManagedTask(task, persistedManagedIds)) ?? null;
}

const isThreadBusy = Effect.fn("ContextWatchdog.isThreadBusy")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(threadId);
  if (shell === null || shell.deletedAt !== null) return false;
  return (
    ACTIVE_THREAD_STATUSES.has(shell.status) ||
    (shell.status === "queued" && threadId !== CONTEXT_COORDINATOR_THREAD_ID) ||
    shell.activityRunStatus != null
  );
});

const shouldDeferToScout = Effect.fn("ContextWatchdog.shouldDeferToScout")(function* (
  tasks: ReadonlyArray<ScheduledTask>,
  watchdog: ScheduledTask,
  threads: ThreadManagement.ThreadManagementService["Service"],
  nowMs: number,
) {
  const siblingIds = [];
  for (const sibling of tasks) {
    if (sibling.id === watchdog.id || !isContextScoutTask(sibling)) continue;
    siblingIds.push(sibling.id);
    if (!sibling.enabled) continue;
    if (sibling.lastRunStatus === "running") return true;
    const due = parseIsoMs(sibling.nextRunAt);
    if (due !== null && due >= nowMs - SCOUT_OVERDUE_GRACE_MS && due <= nowMs + SCOUT_LEAD_MS) {
      return true;
    }
    if (sibling.threadId !== null && (yield* isThreadBusy(threads, sibling.threadId))) return true;
  }
  if (siblingIds.length === 0) return false;

  // Earlier occurrences can still be active after a task is disabled or rebound to another thread.
  const sql = yield* SqlClient.SqlClient;
  const active = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_runs r
    JOIN orchestration_v2_projection_messages m ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
    JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
    WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND t.deleted_at IS NULL AND json_extract(m.payload_json, '$.scheduledTaskId') IN ${sql.in(siblingIds)}
    LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  return active.length > 0;
});

const syncLocalDesktopUserMessage = Effect.fn("ContextWatchdog.syncLocalDesktopUserMessage")(
  function* (store: ContextStore["Service"], lastSyncedRef: Ref.Ref<string | null>) {
    if (!IS_LOCAL_CONTEXT_MODE) return;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly created_at: string | null }>`
      SELECT created_at
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${CONTEXT_COORDINATOR_THREAD_ID}
        AND role = 'user'
        AND json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile')
      ORDER BY created_at DESC
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => []),
    );
    const latestAt = rows[0]?.created_at ?? null;
    if (latestAt === null || latestAt.length === 0) return;
    const previous = yield* Ref.get(lastSyncedRef);
    if (previous !== null && latestAt <= previous) return;
    yield* store.recordWatchdogUserMessage(latestAt).pipe(Effect.ignore);
    yield* Ref.set(lastSyncedRef, latestAt);
  },
);

const makeTick = Effect.gen(function* () {
  const storeOption = yield* Effect.serviceOption(ContextStore);
  if (Option.isNone(storeOption)) return null;
  const store = storeOption.value;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const backoffUntilMs = yield* Ref.make(0);
  const lastSyncedLocalUserMessageAt = yield* Ref.make<string | null>(null);

  return Effect.fn("ContextWatchdog.tick")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs < (yield* Ref.get(backoffUntilMs))) return;
    yield* syncLocalDesktopUserMessage(store, lastSyncedLocalUserMessageAt);

    const [{ tasks, timeZone: fallbackTimeZone }, managedTaskIds] = yield* Effect.all([
      scheduledTasks.list(),
      store.getWatchdogManagedTaskIds(),
    ]);
    const task = findWatchdogTask(tasks, managedTaskIds);
    if (task === null) return;
    if (task.id !== CONTEXT_WATCHDOG_TASK_ID && !managedTaskIds.has(task.id)) {
      yield* store.recordWatchdogManagedTaskId(task.id).pipe(Effect.ignore);
    }
    if (!task.enabled || task.lastRunStatus === "running") return;

    const [state, userTimeZone, quietHours, coordinatorBusy] = yield* Effect.all([
      store.getWatchdogState(),
      store.getUserTimeZone(),
      store.getWatchdogQuietHours(),
      isThreadBusy(threads, CONTEXT_COORDINATOR_THREAD_ID).pipe(Effect.orElseSucceed(() => true)),
    ]);
    const timeZone =
      userTimeZone ?? fallbackTimeZone ?? DateTime.zoneToString(DateTime.zoneMakeLocal());

    const decision = evaluateWatchdogDecision({
      state,
      // A failed launch updates last_run_at before dispatch and must not advance the scan boundary.
      taskLastRunAt: task.lastRunStatus === "succeeded" ? task.lastRunAt : null,
      nowMs,
      timeZone,
      quietHours,
      coordinatorBusy,
    });
    if (!decision.shouldFire || (yield* shouldDeferToScout(tasks, task, threads, nowMs))) return;

    const header = buildWatchdogHeader({
      trigger: decision.trigger,
      lastRunAt: decision.lastRunAt,
      timeZone: decision.timeZone,
    });
    const dispatched = yield* scheduledTasks
      .runNow({
        id: task.id,
        onlyIfEnabled: true,
        promptPrefix: header,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("ContextWatchdog dispatch failed", {
            taskId: task.id,
            trigger: decision.trigger,
            message: error.message,
          }).pipe(Effect.as(null)),
        ),
      );
    if (dispatched === null || dispatched.skipped !== undefined) {
      if (dispatched === null) {
        yield* Ref.set(backoffUntilMs, nowMs + DISPATCH_FAILURE_BACKOFF_MS);
      }
      return;
    }
    if (dispatched.threadId === null) {
      yield* Ref.set(backoffUntilMs, nowMs + DISPATCH_FAILURE_BACKOFF_MS);
      return;
    }

    const dispatchedAtIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    yield* store.recordWatchdogDispatch({
      dispatchedAtIso,
      snapshotLastUserMessageAt: state.lastUserMessageAt,
    });
  });
});

/** Mounted only in Context Mode; reconciles Watchdog/legacy timers and retries any pending TZ sync. */
export const workerLayer = CONTEXT_MODE
  ? Layer.effectDiscard(
      Effect.gen(function* () {
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
        const storeOption = yield* Effect.serviceOption(ContextStore);
        if (scheduledTasks.reconcileWatchdogManagedTimers !== undefined) {
          yield* scheduledTasks
            .reconcileWatchdogManagedTimers()
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Context startup Watchdog timer reconcile failed", { cause }),
              ),
            );
        }
        if (Option.isSome(storeOption)) {
          const store = storeOption.value;
          yield* store
            .withTimeZoneLock(
              Effect.gen(function* () {
                if (!(yield* store.isTimeZoneSyncPending())) return;
                const pendingTz = yield* store.getUserTimeZone();
                if (
                  pendingTz !== null &&
                  scheduledTasks.recomputeDefaultTimeZoneSchedules !== undefined
                ) {
                  yield* scheduledTasks.recomputeDefaultTimeZoneSchedules();
                  yield* store.clearTimeZoneSyncPending(pendingTz);
                }
              }),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Context startup schedule timezone recompute failed", { cause }),
              ),
            );
        }
        const tick = yield* makeTick;
        if (tick === null) return;
        const scheduler = yield* Scheduler.Scheduler;
        yield* scheduler.register("context-watchdog", tick());
      }),
    )
  : Layer.empty;
