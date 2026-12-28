import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import {
  desktopMessageFromToolItem,
  isDesktopReaction,
  isDesktopSendMessage,
} from "@t3tools/shared/toolOutput";

/** What woke the main chat for a run the user never heard about. */
export type QuietRunSource = "schedule" | "thread" | "other";

/** One finished main-chat run that was started by something other than the user and said nothing. */
export interface QuietRun {
  readonly runId: string;
  /** The item that started the run; the group is placed where the first one sits. */
  readonly anchorItemId: string;
  readonly at: string;
  readonly source: QuietRunSource;
  /** The schedule that sent the run's message straight to the main chat. */
  readonly scheduledTaskId: string | null;
  /** The thread that sent it, such as a schedule's own thread. */
  readonly senderThreadId: string | null;
}

/** Back-to-back quiet runs, shown as one row at the latest run's time. */
export interface QuietRunGroup {
  readonly id: string;
  readonly anchorItemId: string;
  readonly at: string;
  readonly runs: ReadonlyArray<QuietRun>;
}

const TERMINAL_ATTEMPT_STATUSES = new Set<OrchestrationV2RunAttempt["status"]>([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

interface RunScan {
  anchorItemId: string | null;
  at: string | null;
  source: QuietRunSource;
  scheduledTaskId: string | null;
  senderThreadId: string | null;
  spoke: boolean;
  fromUser: boolean;
  closed: boolean;
  streaming: boolean;
}

/**
 * Finds main-chat runs that something other than the user started (a schedule, a thread's
 * report, a wake) and that ended without a message or reaction to the user, then groups runs that
 * follow each other with nothing the user saw in between. A run still going, or one the user
 * started, is never quiet.
 */
export function collectQuietRunGroups(input: {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly attempts?: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "runId" | "status">>;
  readonly createdAt: (row: OrchestrationV2ProjectedTurnItem) => string;
}): QuietRunGroup[] {
  const scans = new Map<string, RunScan>();
  const order: string[] = [];
  for (const row of input.items) {
    const { item } = row;
    if (item.runId === null || row.visibility === "inherited") continue;
    let scan = scans.get(item.runId);
    if (scan === undefined) {
      scan = {
        anchorItemId: null,
        at: null,
        source: "other",
        scheduledTaskId: null,
        senderThreadId: null,
        spoke: false,
        fromUser: false,
        closed: false,
        streaming: false,
      };
      scans.set(item.runId, scan);
      order.push(item.runId);
    }
    if (item.type === "user_message") {
      if (item.createdBy === "user") {
        scan.fromUser = true;
      } else if (scan.anchorItemId === null) {
        scan.anchorItemId = item.id;
        scan.at = input.createdAt(row);
        scan.scheduledTaskId = item.scheduledTaskId ?? null;
        scan.senderThreadId = item.senderThreadId ?? null;
        scan.source =
          item.scheduledTaskId !== undefined
            ? "schedule"
            : item.senderThreadId !== undefined
              ? "thread"
              : "other";
      }
    } else if (item.type === "assistant_message") {
      scan.streaming = item.streaming;
      if (item.text.trim()) scan.closed = true;
    } else if (item.type === "dynamic_tool") {
      if (isDesktopReaction(item.toolName)) scan.spoke = true;
      // A send that was refused still counts as an attempt to speak; leave it out of quiet runs.
      if (isDesktopSendMessage(item.toolName)) scan.spoke = true;
      else if (desktopMessageFromToolItem(item)) scan.spoke = true;
    }
  }

  const finishedRunIds =
    input.attempts === undefined
      ? null
      : new Set(
          input.attempts
            .filter((attempt) => TERMINAL_ATTEMPT_STATUSES.has(attempt.status))
            .map((attempt) => attempt.runId as string),
        );
  const runningRunIds =
    input.attempts === undefined
      ? null
      : new Set(
          input.attempts
            .filter((attempt) => !TERMINAL_ATTEMPT_STATUSES.has(attempt.status))
            .filter((attempt) => attempt.status !== "superseded")
            .map((attempt) => attempt.runId as string),
        );

  const quietByAnchor = new Map<string, QuietRun>();
  for (const runId of order) {
    const scan = scans.get(runId);
    if (scan === undefined || scan.anchorItemId === null || scan.at === null) continue;
    if (scan.spoke || scan.fromUser || scan.streaming) continue;
    if (runningRunIds?.has(runId)) continue;
    if (finishedRunIds !== null && !finishedRunIds.has(runId)) continue;
    // Without attempt data, only a run that closed with a reply counts as finished.
    if (finishedRunIds === null && !scan.closed) continue;
    quietByAnchor.set(scan.anchorItemId, {
      runId,
      anchorItemId: scan.anchorItemId,
      at: scan.at,
      source: scan.source,
      scheduledTaskId: scan.scheduledTaskId,
      senderThreadId: scan.senderThreadId,
    });
  }

  // Quiet runs with nothing the user saw between them share one row, placed at the latest run.
  const groups: QuietRunGroup[] = [];
  let current: QuietRun[] = [];
  const close = () => {
    const latest = current.at(-1);
    if (latest !== undefined) {
      groups.push({
        id: `quiet-runs:${current[0]!.anchorItemId}`,
        anchorItemId: latest.anchorItemId,
        at: latest.at,
        runs: current,
      });
    }
    current = [];
  };
  for (const row of input.items) {
    const { item } = row;
    if (row.visibility === "inherited") continue;
    const quiet = quietByAnchor.get(item.id);
    if (quiet !== undefined) {
      current.push(quiet);
      continue;
    }
    const seenByUser =
      (item.type === "user_message" && item.createdBy === "user") ||
      (item.type === "dynamic_tool" &&
        (isDesktopReaction(item.toolName) || desktopMessageFromToolItem(item) !== undefined));
    if (seenByUser) close();
  }
  close();
  return groups;
}

/** Context's built-in routines, which show by their plain names rather than internal titles. */
export type BuiltInRoutine = "morning-brief" | "check-in" | "memory-tidy-up";

const BUILT_IN_ROUTINES: Readonly<Record<string, BuiltInRoutine>> = {
  "scheduled-task:context-proactivity-daily": "morning-brief",
  "scheduled-task:context-proactivity-blind-spots": "check-in",
  "scheduled-task:context-memory-consolidation": "memory-tidy-up",
};

const BUILT_IN_ROUTINE_TITLES: Readonly<Record<string, BuiltInRoutine>> = {
  "Scout - Morning Brief": "morning-brief",
  "Scout - Blind spots": "check-in",
  "Memory consolidation": "memory-tidy-up",
};

export type QuietRunName =
  | { readonly kind: "built-in"; readonly routine: BuiltInRoutine }
  | { readonly kind: "title"; readonly title: string }
  | null;

/**
 * Names the automation behind a quiet run: the schedule that sent it, the schedule whose thread
 * sent it, or failing that the sending thread's own title.
 */
export function quietRunName(
  run: Pick<QuietRun, "scheduledTaskId" | "senderThreadId">,
  tasks: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly threadId: string | null;
  }>,
  senderThreadTitle: string | null,
): QuietRunName {
  const task =
    (run.scheduledTaskId === null
      ? undefined
      : tasks.find((candidate) => candidate.id === run.scheduledTaskId)) ??
    (run.senderThreadId === null
      ? undefined
      : tasks.find((candidate) => candidate.threadId === run.senderThreadId));
  const taskId = task?.id ?? run.scheduledTaskId;
  const routine = taskId === null ? undefined : BUILT_IN_ROUTINES[taskId];
  if (routine !== undefined) return { kind: "built-in", routine };
  const title = task?.title ?? senderThreadTitle;
  // A built-in routine's own thread carries its internal title; show its plain name instead.
  const routineByTitle = title ? BUILT_IN_ROUTINE_TITLES[title] : undefined;
  if (routineByTitle !== undefined) return { kind: "built-in", routine: routineByTitle };
  return title ? { kind: "title", title } : null;
}

type ScheduledTaskRef = {
  readonly id: string;
  readonly title: string;
  readonly threadId: string | null;
};

/**
 * Only the user's own schedules get a quiet-run notice. Worker reports, other wakes and
 * Context's built-in routines run silently by design, so they never show one.
 */
export function isUserScheduleQuietRun(
  run: Pick<QuietRun, "scheduledTaskId" | "senderThreadId">,
  tasks: ReadonlyArray<ScheduledTaskRef>,
): boolean {
  const task =
    (run.scheduledTaskId === null
      ? undefined
      : tasks.find((candidate) => candidate.id === run.scheduledTaskId)) ??
    (run.senderThreadId === null
      ? undefined
      : tasks.find((candidate) => candidate.threadId === run.senderThreadId));
  if (task === undefined) return false;
  return (
    BUILT_IN_ROUTINES[task.id] === undefined && BUILT_IN_ROUTINE_TITLES[task.title] === undefined
  );
}

/** The group with only the user's own schedules left, or null when none are. */
export function userScheduleQuietRunGroup(
  group: QuietRunGroup,
  tasks: ReadonlyArray<ScheduledTaskRef>,
): QuietRunGroup | null {
  const runs = group.runs.filter((run) => isUserScheduleQuietRun(run, tasks));
  const latest = runs.at(-1);
  if (latest === undefined) return null;
  return runs.length === group.runs.length ? group : { ...group, at: latest.at, runs };
}
