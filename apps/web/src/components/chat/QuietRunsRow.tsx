import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { CalendarClockIcon } from "lucide-react";
import { use, useId, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { formatShortTimestamp } from "../../timestampFormat";
import { TimelineRowCtx } from "./timelineRowContext";
import {
  quietRunName,
  type QuietRun,
  type QuietRunGroup,
  type QuietRunName,
} from "./quietRuns.logic";

type TaskSummary = {
  readonly id: string;
  readonly title: string;
  readonly threadId: string | null;
};

// Plain muted text where an assistant message would sit: no bubble, no rule, no icon.
const LINE_CLASS = "ms-1 flex items-center gap-1.5 text-2xs leading-4 text-muted-foreground/80";

/**
 * A plain, unstyled line in the main chat where an automation ran without telling the user, so they
 * can see their schedules are running. Earlier runs in the same stretch open upwards.
 */
export function QuietRunsRow({ group }: { group: QuietRunGroup }) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const environmentId = ctx.threadRef?.environmentId ?? null;
  const [open, setOpen] = useState(false);
  const olderId = useId();
  const latest = group.runs.at(-1);
  if (latest === undefined) return null;
  const older = group.runs.slice(0, -1);

  return (
    <div className="flex flex-col gap-0.5">
      {open ? (
        <div id={olderId} className="flex flex-col gap-0.5">
          {older.map((run) => (
            <div key={run.runId} className={LINE_CLASS}>
              <QuietRunText run={run} environmentId={environmentId} />
            </div>
          ))}
        </div>
      ) : null}
      <div className={LINE_CLASS}>
        <QuietRunText run={latest} environmentId={environmentId} />
        {older.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={olderId}
            onClick={() => setOpen((value) => !value)}
            className="cursor-pointer rounded-sm text-2xs leading-4 text-muted-foreground/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            {open ? gt`Hide earlier` : gt`+${{ count: older.length }} earlier`}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function QuietRunText(props: { run: QuietRun; environmentId: EnvironmentId | null }) {
  return props.environmentId === null ? (
    <QuietRunLabel run={props.run} tasks={[]} senderThreadTitle={null} />
  ) : (
    <QuietRunWithTasks run={props.run} environmentId={props.environmentId} />
  );
}

function QuietRunWithTasks(props: { run: QuietRun; environmentId: EnvironmentId }) {
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    useMessages(),
  );
  const tasks: ReadonlyArray<TaskSummary> = tasksQuery.data?.tasks ?? [];
  return props.run.senderThreadId === null ? (
    <QuietRunLabel run={props.run} tasks={tasks} senderThreadTitle={null} />
  ) : (
    <QuietRunWithSender
      run={props.run}
      tasks={tasks}
      environmentId={props.environmentId}
      senderThreadId={props.run.senderThreadId as ThreadId}
    />
  );
}

function QuietRunWithSender(props: {
  run: QuietRun;
  tasks: ReadonlyArray<TaskSummary>;
  environmentId: EnvironmentId;
  senderThreadId: ThreadId;
}) {
  const shell = useAtomValue(
    environmentThreadShells.threadShellAtom({
      environmentId: props.environmentId,
      threadId: props.senderThreadId,
    }),
  );
  return (
    <QuietRunLabel run={props.run} tasks={props.tasks} senderThreadTitle={shell?.title ?? null} />
  );
}

function QuietRunLabel(props: {
  run: QuietRun;
  tasks: ReadonlyArray<TaskSummary>;
  senderThreadTitle: string | null;
}) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const name: QuietRunName = quietRunName(props.run, props.tasks, props.senderThreadTitle);
  const time = formatShortTimestamp(props.run.at, ctx.timestampFormat);
  const label =
    name === null
      ? props.run.source === "schedule"
        ? gt`A scheduled task ran`
        : props.run.source === "thread"
          ? gt`A thread checked in`
          : gt`Something ran`
      : name.kind === "title"
        ? gt`${{ name: name.title }} ran`
        : name.routine === "morning-brief"
          ? gt`Morning brief ran`
          : name.routine === "check-in"
            ? gt`Check-in ran`
            : gt`Memory tidy-up ran`;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {/* The same icon as the thread's automations, so it reads as a schedule at a glance. */}
      <CalendarClockIcon className="size-3 shrink-0" aria-hidden />
      {label}
      {time ? <span className="tabular-nums opacity-60">{time}</span> : null}
    </span>
  );
}
