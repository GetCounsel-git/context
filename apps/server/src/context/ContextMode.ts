// oxlint-disable effecttsgo/node-builtin-import -- synchronous path/home helpers shared across Context Mode modules.
import * as NodePath from "node:path";
import {
  DESKTOP_REF_PREFIX,
  MEMORY_CONSOLIDATION_FOLDER_SLUG,
  ensureMemoryLinkInFolder,
  memoryDirForWorkspacesRoot,
  syncAgentsInstructionsMirror,
} from "@t3tools/context-runtime";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type {
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  CONTEXT_MODE,
  CONTEXT_RUNTIME_MODE,
  contextWorkspacesRoot,
  IS_HOSTED_CONTEXT_MODE,
  IS_LOCAL_CONTEXT_MODE,
  isContextCoordinatorThread,
  isContextGitHubAuthenticated,
  isContextWorkerThread,
  resolveContextRuntimeMode,
  setContextBaseDir,
  type ContextRuntimeMode,
} from "@t3tools/provider-core/server/orchestrationInstructions";

import type * as ProjectService from "../project/ProjectService.ts";
import { BASE_CONTEXT_CLAUDE_DISALLOWED_TOOLS } from "./ContextHostConfig.ts";

export {
  CONTEXT_COORDINATOR_THREAD_ID,
  CONTEXT_MODE,
  CONTEXT_RUNTIME_MODE,
  contextWorkspacesRoot,
  IS_HOSTED_CONTEXT_MODE,
  IS_LOCAL_CONTEXT_MODE,
  isContextCoordinatorThread,
  isContextGitHubAuthenticated,
  isContextWorkerThread,
  resolveContextRuntimeMode,
  setContextBaseDir,
  type ContextRuntimeMode,
};

export const CONTEXT_MESSAGE_PREFIX = "context-message:";

/** Command id, deterministic T3 task id, and legacy titles for the Watchdog-driven Scout task. */
export const CONTEXT_WATCHDOG_COMMAND_ID = "context-proactivity-blind-spots";
export const CONTEXT_WATCHDOG_TASK_ID = `scheduled-task:${CONTEXT_WATCHDOG_COMMAND_ID}`;
export const CONTEXT_WATCHDOG_MANAGED_TITLES: ReadonlySet<string> = new Set([
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Match the stored legacy title exactly.
  "scout — blind spots",
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Match the stored legacy title exactly.
  "scout — watchdog",
  "scout - blind spots",
  "scout - watchdog",
]);

const SCHEDULE_ENV_FOLDER =
  /^<context_schedule_env(?:\s+[a-zA-Z_:][\w:.-]*="[^"\r\n]*")*\s+folder="([^"\r\n]+)"(?:\s+[a-zA-Z_:][\w:.-]*="[^"\r\n]*")*\s*\/>/;

const hasExactScoutScheduleEnvHeader = (prompt: string): boolean => {
  const match = SCHEDULE_ENV_FOLDER.exec(prompt.trimStart());
  if (!match) return false;
  return (
    normalizeProjectPathForComparison(match[1]!) ===
    normalizeProjectPathForComparison(NodePath.join(contextWorkspacesRoot(), "schedules", "scout"))
  );
};

export const isContextWatchdogManagedTask = (
  task: {
    readonly id?: string | undefined;
    readonly title?: string | undefined;
    readonly prompt?: string | undefined;
    readonly threadMode?: string | undefined;
    readonly runtimeMode?: string | undefined;
  },
  persistedManagedIds?: ReadonlySet<string>,
): boolean =>
  task.id === CONTEXT_WATCHDOG_TASK_ID ||
  (task.id !== undefined && persistedManagedIds?.has(task.id) === true) ||
  (task.title !== undefined &&
    CONTEXT_WATCHDOG_MANAGED_TITLES.has(task.title.trim().toLowerCase()) &&
    task.threadMode === "fresh_session" &&
    task.runtimeMode === "full-access" &&
    task.prompt !== undefined &&
    hasExactScoutScheduleEnvHeader(task.prompt));

const SCOUT_TASK_ID_PREFIX = "scheduled-task:context-proactivity-";

export const isContextScoutTask = (task: {
  readonly id: string;
  readonly prompt: string;
}): boolean =>
  task.id.startsWith(SCOUT_TASK_ID_PREFIX) || hasExactScoutScheduleEnvHeader(task.prompt);

const CONTEXT_BUILTIN_TASK_ID_PREFIXES = [
  SCOUT_TASK_ID_PREFIX,
  "scheduled-task:context-memory-consolidation",
] as const;

/** Sidecar-managed built-in schedules that stay on native `user_time_zone` rather than legacy server-TZ conversion. */
export const isContextBuiltInScheduleTask = (
  task: {
    readonly id?: string | undefined;
    readonly title?: string | undefined;
    readonly prompt?: string | undefined;
    readonly threadMode?: string | undefined;
    readonly runtimeMode?: string | undefined;
  },
  persistedManagedIds?: ReadonlySet<string>,
): boolean =>
  isContextWatchdogManagedTask(task, persistedManagedIds) ||
  (task.id !== undefined &&
    CONTEXT_BUILTIN_TASK_ID_PREFIXES.some((prefix) => task.id!.startsWith(prefix)));

/** User-manager slice holding all Context workers/subagents and their child commands. */
export const CONTEXT_WORKERS_SLICE = "context-workers.slice";
export const CONTEXT_WORKERS_PARENT_SLICE = "context.slice";

/**
 * Short idle timeout for dedicated Context worker and scheduled-task processes once their turn
 * ends. Normal finished delegates already release immediately via `releaseFinishedDelegateSessions`;
 * this caps remaining idle workers, watches, and `fresh_session` schedules (from 30 min on
 * Antigravity to 45 s) while keeping `context-coordinator` on the provider's full warm timeout.
 */
export const CONTEXT_WORKER_IDLE_TIMEOUT_MS = 45 * 1000;

export const resolveContextSessionIdleTimeoutMs = (input: {
  readonly baseTimeoutMs: number;
  readonly canResume: boolean;
  readonly supportsMultipleProviderThreads: boolean;
  readonly attachedThreadIds: ReadonlySet<string>;
}): number =>
  CONTEXT_MODE &&
  input.canResume &&
  !input.supportsMultipleProviderThreads &&
  input.attachedThreadIds.size > 0 &&
  [...input.attachedThreadIds].every(isContextWorkerThread)
    ? Math.min(input.baseTimeoutMs, CONTEXT_WORKER_IDLE_TIMEOUT_MS)
    : input.baseTimeoutMs;

const USER_MANAGER_MEMORY_HEADROOM_BYTES = 64 * 1024 * 1024;
const MIN_HEADROOM_THRESHOLD_BYTES = 4 * USER_MANAGER_MEMORY_HEADROOM_BYTES;
const USER_MANAGER_SWAP_HEADROOM_BYTES = 256 * 1024 * 1024;

const parseCgroupMemoryLimit = (text: string, allowZero = false): number | undefined => {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const bytes = Number(trimmed);
  return Number.isSafeInteger(bytes) && (allowZero ? bytes >= 0 : bytes > 0) ? bytes : undefined;
};

/**
 * Derives `context-workers.slice` swap ceiling from `user-<uid>.slice/memory.swap.max`.
 * Reserves 256 MiB for `systemd --user` when finite; preserves explicit `"max"` as `"infinity"`
 * so removing a host swap cap at runtime clears the worker cap too.
 */
export function contextWorkerSwapLimitFromHostCgroup(
  parentSwapMaxText: string,
): number | "infinity" | undefined {
  const trimmed = parentSwapMaxText.trim();
  if (trimmed === "max") return "infinity";
  const parentSwapMax = parseCgroupMemoryLimit(trimmed, true);
  if (parentSwapMax === undefined) return undefined;
  return Math.max(0, parentSwapMax - USER_MANAGER_SWAP_HEADROOM_BYTES);
}

/**
 * Derives `context-workers.slice` limits from `user-<uid>.slice`, reserving 64 MiB RAM and
 * 256 MiB swap so worker caps fire before `systemd --user` stalls.
 */
export function contextWorkerMemoryLimitsFromHostCgroup(
  parentHighText: string,
  parentMaxText: string,
  parentSwapMaxText?: string,
):
  | {
      readonly high: number | "infinity";
      readonly max: number;
      readonly swapMax?: number | "infinity" | undefined;
    }
  | undefined {
  const parentMax = parseCgroupMemoryLimit(parentMaxText);
  if (parentMax === undefined) return undefined;
  const subtractHeadroom = (bytes: number) =>
    bytes > MIN_HEADROOM_THRESHOLD_BYTES ? bytes - USER_MANAGER_MEMORY_HEADROOM_BYTES : bytes;
  const max = subtractHeadroom(parentMax);
  const swapMax =
    parentSwapMaxText === undefined
      ? undefined
      : contextWorkerSwapLimitFromHostCgroup(parentSwapMaxText);
  const parentHigh = parseCgroupMemoryLimit(parentHighText);
  const high =
    parentHigh === undefined || swapMax === 0
      ? "infinity"
      : Math.min(subtractHeadroom(parentHigh), max);
  return swapMax === undefined ? { high, max } : { high, max, swapMax };
}

export const inboundAttribute = (name: string, value: string | null | undefined) =>
  value == null || value === ""
    ? ""
    : ` ${name}="${value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")}"`;

/**
 * A user's message the sidecar delivered to the Coordinator (`POST /api/context/messages`).
 * Nobody watches the Coordinator's queue in an app, so such a send resumes a held queue, as a
 * person's send from the app does, and waits behind messages queued before it.
 */
export const isContextInboundMessage = (message: {
  readonly threadId: string;
  readonly createdBy: string;
  readonly creationSource: string;
  readonly scheduledTaskId?: unknown;
  readonly steerFollowUpOfRunId?: unknown;
}): boolean =>
  isContextCoordinatorThread(message.threadId) &&
  message.createdBy === "user" &&
  message.creationSource === "server" &&
  message.scheduledTaskId === undefined &&
  message.steerFollowUpOfRunId === undefined;

/**
 * Names a message typed in the desktop app with a ref, as external channels already do, so the
 * Coordinator can say which message it answers when several arrive during one turn. The user's
 * text is data here; a slash command stays bare so the provider still runs it.
 */
export const withDesktopMessageRef = (
  message: {
    readonly id: string;
    readonly threadId: string;
    readonly createdBy: string;
    readonly creationSource: string;
    readonly scheduledTaskId?: unknown;
  },
  text: string,
): string =>
  IS_LOCAL_CONTEXT_MODE &&
  isContextCoordinatorThread(message.threadId) &&
  message.createdBy === "user" &&
  message.creationSource !== "server" &&
  message.scheduledTaskId === undefined &&
  !/^\s*\//.test(text)
    ? `<inbound_message channel="desktop"${inboundAttribute("ref", `${DESKTOP_REF_PREFIX}${message.id}`)}>\n${text.replaceAll("</inbound_message", "&lt;/inbound_message")}\n</inbound_message>`
    : text;

/**
 * Whether the Coordinator's queue keeps going after `failedRun` failed. Nobody reviews it, so a
 * one-off provider error moves on to the next message; a sign-in or usage-limit failure, or a
 * second failure in a row (a provider that stays down), still holds it rather than failing every
 * waiting message.
 */
export const contextCoordinatorSkipsFailureHold = (
  threadId: string,
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
  },
  failedRun: OrchestrationV2Run,
  failureClass: OrchestrationV2ProviderFailureClass,
): boolean => {
  if (
    !isContextCoordinatorThread(threadId) ||
    failureClass === "permission_error" ||
    failureClass === "usage_limit"
  )
    return false;
  const previousRun = latestExecutedRun(projection.runs.filter((run) => run.id !== failedRun.id));
  const previousFailure = latestRootProviderFailure(previousRun, projection.turnItems)?.class;
  return previousFailure === undefined || previousFailure === "validation_error";
};

export const contextCoordinatorWorkspace = (): string =>
  NodePath.join(contextWorkspacesRoot(), "coordinator");

/** Shared folder for delegated workers, so they never load the Coordinator's CLAUDE.md. */
export const contextWorkerWorkspace = (): string =>
  NodePath.join(contextWorkspacesRoot(), "worker");

/**
 * A worker that would start in the Coordinator's folder (it inherits the Coordinator's project)
 * works in the shared worker folder instead. Repo, worktree and schedule folders are kept.
 */
export const contextThreadCwd = (threadId: string, cwd: string): string =>
  isContextWorkerThread(threadId) &&
  normalizeProjectPathForComparison(cwd) ===
    normalizeProjectPathForComparison(contextCoordinatorWorkspace())
    ? contextWorkerWorkspace()
    : cwd;

export const contextReposRoot = (): string => NodePath.join(contextWorkspacesRoot(), "repos");

export const CONTEXT_SKILLS_DIR_NAME = ".context-skills";

/** Canonical directory holding shared Context skills (`<root>/.context-skills`). */
export const contextSkillsDir = (): string =>
  NodePath.join(contextWorkspacesRoot(), CONTEXT_SKILLS_DIR_NAME);

/**
 * Returns the canonical `<root>/.context-skills` path when Context Mode is active and it is a
 * real directory (not a symlink) directly under the canonical workspaces root.
 */
export const resolveContextSkillsDir = Effect.fn("ContextMode.resolveContextSkillsDir")(
  function* () {
    if (!CONTEXT_MODE) return undefined;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const realRoot = yield* fileSystem
      .realPath(contextWorkspacesRoot())
      .pipe(Effect.orElseSucceed(() => undefined));
    if (realRoot === undefined) return undefined;
    const candidate = path.join(realRoot, CONTEXT_SKILLS_DIR_NAME);
    const info = yield* fileSystem.lstat(candidate).pipe(Effect.orElseSucceed(() => undefined));
    if (info?.type !== "Directory") return undefined;
    const realCandidate = yield* fileSystem
      .realPath(candidate)
      .pipe(Effect.orElseSucceed(() => undefined));
    return realCandidate === candidate ? realCandidate : undefined;
  },
);

let bootContextSkillsDir: string | null = null;

/**
 * Captures the canonical `<root>/.context-skills` directory present at server boot so
 * `GET /api/context/coordinator/status` can report live to the sidecar whether this running T3
 * process attaches Context skills natively (avoiding stale on-disk markers across rollbacks).
 */
export const recordBootContextSkillsDir = Effect.fn("ContextMode.recordBootContextSkillsDir")(
  function* () {
    bootContextSkillsDir = (yield* resolveContextSkillsDir()) ?? null;
    return bootContextSkillsDir;
  },
);

export const getBootContextSkillsDir = (): string | null => bootContextSkillsDir;

const contextScheduleWorkspace = (slug: string): string =>
  NodePath.join(contextWorkspacesRoot(), "schedules", slug);

/** The messaging MCP server (`send_message`, `react`): the Coordinator's only way to the user. */
export const CONTEXT_MESSAGING_MCP_SERVER = "context_messaging";

/**
 * Base Claude built-ins disallowed in Context Mode. Host-specific extra denials (e.g. duplicate
 * cloud connectors) are merged declaratively via `ContextHostConfig.resolveContextClaudeDisallowedTools`.
 */
export const CONTEXT_CLAUDE_DISALLOWED_TOOLS: ReadonlyArray<string> =
  BASE_CONTEXT_CLAUDE_DISALLOWED_TOOLS;

/**
 * Listed up front with `anthropic/alwaysLoad`, so no agent needs ToolSearch to reach them.
 * `contextHidesTool` narrows this per role: the Coordinator drops the schedule writes, workers
 * drop Coordinator-only tools and add deferred coding/PR/project/worktree tools behind ToolSearch.
 */
export const CONTEXT_ALWAYS_LOAD_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_cancel",
  "task_status",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_send",
  "t3_thread_wait",
  "connect_provider",
  "forward_user_message",
  "memory",
  "memory_read",
]);

/** Built-in memory tools gated dynamically on `resolveContextMemoryOwner(settings) === "t3"`. */
export const CONTEXT_MEMORY_TOOLS: ReadonlySet<string> = new Set([
  "memory",
  "memory_read",
  "memory_consolidate",
]);

let cachedMemoryOwnedByT3: boolean = IS_LOCAL_CONTEXT_MODE;

export const getContextMemoryOwnedByT3 = (): boolean => cachedMemoryOwnedByT3;

export const setContextMemoryOwnedByT3 = (owned: boolean): void => {
  cachedMemoryOwnedByT3 = owned;
};

/** Tools visible and callable only from the Coordinator thread (never workers or schedules). */
const CONTEXT_COORDINATOR_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "connect_provider",
  "forward_user_message",
  "memory",
]);

/** Schedule writes, built-in consolidation and connector checks belong to workers/schedules, not the Coordinator. */
const CONTEXT_WORKER_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "schedule_task",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "memory_read",
  "memory_consolidate",
  "connectors_find",
]);

/** Claude built-ins allowed on the Coordinator (read + shell only; no Write/Edit/Web/Agent). */
export const CONTEXT_CLAUDE_COORDINATOR_TOOLS: ReadonlyArray<string> = ["Read", "Bash"];

/**
 * Codex per-thread overrides for the Coordinator: keeps shell/read tools while disabling web,
 * subagent, prompt, and app tools, and keeping `code_mode_host` and direct MCP tools intact.
 */
export const CONTEXT_CODEX_COORDINATOR_CONFIG: Readonly<Record<string, boolean | string>> = {
  "agents.enabled": false,
  web_search: "disabled",
  "features.view_image": false,
  "features.image_generation": false,
  "features.browser_use": false,
  "features.computer_use": false,
  "features.sleep_tool": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.apps": false,
  "features.goals": false,
  "features.plugins": false,
  "features.pets": false,
  "features.code_mode_only_strict_3p_tools": false,
  "tools.update_plan.enabled": false,
  "tools.experimental_request_user_input.enabled": false,
};

/** Every T3 tool the Coordinator may list or call (no ToolSearch proxy, no project/coding/PR tools, no schedule writes). */
const CONTEXT_COORDINATOR_TOOLS: ReadonlySet<string> = new Set(
  [...CONTEXT_ALWAYS_LOAD_TOOLS].filter((tool) => !CONTEXT_WORKER_ONLY_TOOLS.has(tool)),
);

/**
 * Project and worktree tools in Context Mode are only meaningful when GitHub (`gh`) is
 * authenticated on this Computer (all non-Coordinator projects are cloned GitHub repos).
 */
export const CONTEXT_GITHUB_PROJECT_TOOLS: ReadonlySet<string> = new Set([
  "t3_project_list",
  "t3_project_read",
  "t3_project_create",
  "t3_project_update",
  "t3_project_clone",
  "t3_worktree_handoff",
  "t3_worktree_status",
  "t3_worktree_list",
]);

/**
 * Tools forbidden for EVERY MCP caller in Context Mode (Coordinator, workers, and outside
 * OAuth clients): merges stay human-only on GitHub, project removal runs via Settings
 * over loopback `/api/context/projects/delete`, and linked environments are disabled.
 */
export const CONTEXT_DENIED_TOOLS: ReadonlySet<string> = new Set([
  "pull_request_merge",
  "t3_project_delete",
  "t3_environment_link",
  "t3_environment_links",
  "t3_environment_unlink",
  "t3_thread_handoff",
]);

export const CONTEXT_LINKED_ENVIRONMENTS_DISABLED =
  "Linked environments are disabled in Context Mode.";

/** Why linked environments are unavailable here, or undefined when allowed. */
export const linkedEnvironmentsDenial = (
  managedPolicy: ManagedPolicySummary | undefined,
): string | undefined =>
  managedCapabilityDenial(managedPolicy, "linkedEnvironments") ??
  (CONTEXT_MODE ? CONTEXT_LINKED_ENVIRONMENTS_DISABLED : undefined);

/**
 * GitHub-dependent coding tools in Context Mode (PRs, CI, issues, projects, and worktrees).
 * Hidden from workers whenever GitHub (`gh`) is disconnected; `pull_request_merge` and
 * `t3_project_delete` stay hard-denied in `CONTEXT_DENIED_TOOLS`.
 */
export const CONTEXT_GITHUB_TOOLS: ReadonlySet<string> = new Set([
  // Pull requests & CI (no pull_request_merge)
  "pull_request_read",
  "pull_request_list",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "list_thread_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "write_pull_request_guides",
  "read_pull_request_guide",
  "ci_logs",
  "ci_rerun",
  // Issues
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  // Projects & worktrees (no t3_project_delete)
  ...CONTEXT_GITHUB_PROJECT_TOOLS,
]);

/**
 * Deferred T3 coding, PR, CI, issue, project, worktree and thread tools for Context Mode workers
 * and direct threads opened from the T3 app.
 * `pull_request_merge` is intentionally omitted: merges remain human-only on GitHub.
 */
export const CONTEXT_WORKER_CODING_TOOLS: ReadonlySet<string> = new Set([
  ...CONTEXT_GITHUB_TOOLS,
  // Thread & orchestration helpers
  "t3_thread_launch",
  "create_threads",
  "t3_thread_update",
  "t3_thread_organize",
  "t3_thread_search",
  "t3_thread_interrupt",
  "t3_workflow_stop",
  "t3_background_wait",
  "t3_submit_output",
  // Deferred proxy search/call for harnesses without native ToolSearch (e.g. Antigravity)
  "tool_search",
  "tool_call",
]);

/**
 * Desktop-only tools that hold an agent's email drafts, calendar changes and Slack/Teams messages as
 * cards the user reviews (ContextEmailDrafts.ts, ContextCalendarUpdateTools.ts,
 * ContextChatMessageTools.ts). Workers need them: the connectors' calendar, Slack and Teams write
 * tools are switched off on desktop, so these are the only way to propose such a change.
 */
export const CONTEXT_WORKER_ARTIFACT_TOOLS: ReadonlySet<string> = new Set(
  IS_LOCAL_CONTEXT_MODE
    ? [
        "email_draft_register",
        "email_draft_list",
        "email_draft_discard",
        "calendar_update_propose",
        "calendar_update_list",
        "calendar_update_withdraw",
        "chat_message_propose",
        "chat_message_list",
        "chat_message_withdraw",
      ]
    : [],
);

/** Every T3 tool a non-Coordinator thread (worker, schedule, or direct T3 thread) may access. */
const CONTEXT_WORKER_TOOLS: ReadonlySet<string> = new Set([
  ...[...CONTEXT_ALWAYS_LOAD_TOOLS].filter((tool) => !CONTEXT_COORDINATOR_ONLY_TOOLS.has(tool)),
  "memory_consolidate",
  ...(IS_LOCAL_CONTEXT_MODE ? ["connectors_find"] : []),
  ...CONTEXT_WORKER_ARTIFACT_TOOLS,
  ...CONTEXT_WORKER_CODING_TOOLS,
]);

/**
 * In Context Mode denied tools are hidden from every caller (including outside OAuth clients),
 * and each thread role sees and calls only its allowlist.
 */
export const contextHidesTool = (tool: string, fromThread: boolean, threadId?: string): boolean => {
  if (!CONTEXT_MODE) return false;
  if (CONTEXT_DENIED_TOOLS.has(tool)) return true;
  if (CONTEXT_GITHUB_TOOLS.has(tool) && !isContextGitHubAuthenticated()) {
    return true;
  }
  if (CONTEXT_MEMORY_TOOLS.has(tool) && !cachedMemoryOwnedByT3) {
    return true;
  }
  if (!fromThread) return false;
  if (threadId !== undefined && isContextCoordinatorThread(threadId)) {
    return !CONTEXT_COORDINATOR_TOOLS.has(tool);
  }
  return !CONTEXT_WORKER_TOOLS.has(tool);
};

/** A schedule's folder name from its title: lowercase words joined by dashes. */
const contextScheduleSlug = (title: string): string =>
  title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "") || "schedule";

const SCHEDULE_ENV_TAG = "<context_schedule_env";

/** Every run of an independent scheduled agent starts knowing whom to report to. */
export const withContextScheduleEnv = (prompt: string, folder: string): string =>
  prompt.startsWith(SCHEDULE_ENV_TAG)
    ? prompt
    : `${SCHEDULE_ENV_TAG} coordinatorThreadId="${CONTEXT_COORDINATOR_THREAD_ID}" folder="${folder}" />\n\n${prompt}`;

const scheduleInstructions = `# Scheduled agent

You are one of Context's scheduled agents. This folder is yours and persists between runs: keep
your notes and state here. Each run starts a fresh session, so read them first.

Report to the Coordinator only when something changed or needs its attention: call
\`t3_thread_send\` with \`threadId: "${CONTEXT_COORDINATOR_THREAD_ID}"\`, \`mode: "auto"\` and a short,
self-contained message, unless your schedule prompt specifies different reporting rules (e.g. quiet
background runs). When nothing changed, end the run without sending anything. You cannot message
the user yourself.
`;

/**
 * Fallback for the worker folder's CLAUDE.md until the sidecar syncs its own `worker` section,
 * which replaces this one between the markers.
 */
const WORKER_SECTION_PATTERN =
  /<!-- context:worker -->\r?\n[\s\S]*?<!-- \/context:worker -->(?:\r?\n)?/;
const HOST_SECTION_PATTERN = /<!-- context:host -->\r?\n[\s\S]*?<!-- \/context:host -->(?:\r?\n)?/;

const workerInstructions = `<!-- context:worker -->
# Context worker

You are a Context worker or scheduled agent, not the Coordinator, and cannot message the user.
Own the task end-to-end. Return the complete deliverable with a concise handoff (for a scheduled run
with \`<context_schedule_env>\`, call \`t3_thread_send\` to the Coordinator only when something
changed, unless your schedule prompt specifies otherwise); never hand work back to the Coordinator
to finish. You may call \`delegate_task\` when splitting work or using another model helps, unless
your brief says not to spawn subagents, but do not simply pass your whole task on untouched.
<!-- /context:worker -->
`;

const extractWorkerSection = (content: string): string => {
  const match = WORKER_SECTION_PATTERN.exec(content);
  if (!match) return workerInstructions;
  const workerPart = match[0].endsWith("\n") ? match[0] : `${match[0]}\n`;
  const hostMatch = HOST_SECTION_PATTERN.exec(content);
  if (!hostMatch) return workerPart;
  const hostPart = hostMatch[0].endsWith("\n") ? hostMatch[0] : `${hostMatch[0]}\n`;
  return `${workerPart}\n${hostPart}`;
};

/** Skips a path that already exists, even as a dangling link or one a concurrent run just made. */
const ignoreAlreadyExists = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
): Effect.Effect<A | void, PlatformError.PlatformError, R> =>
  effect.pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.void,
    ),
  );

/**
 * Makes `folder` with its CLAUDE.md and Win32-safe AGENTS.md mirror (symlink on POSIX, copy/sync
 * fallback on Windows without Developer Mode); keeps what exists.
 */
const ensureAgentFolder = Effect.fn("ContextMode.ensureAgentFolder")(function* (
  folder: string,
  instructions: Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const claudeMd = NodePath.join(folder, "CLAUDE.md");
  yield* fileSystem.makeDirectory(folder, { recursive: true });
  if (!(yield* fileSystem.exists(claudeMd))) {
    yield* ignoreAlreadyExists(
      fileSystem.writeFileString(claudeMd, yield* instructions, { flag: "wx" }),
    );
  }
  yield* Effect.try({
    try: () => {
      syncAgentsInstructionsMirror(folder);
      if (cachedMemoryOwnedByT3) {
        const memoryDir = memoryDirForWorkspacesRoot(contextWorkspacesRoot());
        ensureMemoryLinkInFolder(folder, memoryDir);
      }
    },
    catch: () => undefined,
  }).pipe(Effect.ignore);
});

/** The shared worker folder (`<root>/worker`): made before a worker session opens there. */
export const ensureContextWorkerFolder = () =>
  ensureAgentFolder(contextWorkerWorkspace(), Effect.succeed(workerInstructions));

/**
 * A scheduled agent's folder (`<root>/schedules/<slug>`). Its CLAUDE.md starts as the schedule
 * header plus the worker folder's CLAUDE.md (as last synced, else the built-in `worker` section),
 * so its managed sections keep syncing like the worker folder's.
 */
export const ensureContextScheduleFolder = (slug: string) =>
  ensureAgentFolder(
    contextScheduleWorkspace(slug),
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const worker = yield* fileSystem
        .readFileString(NodePath.join(contextWorkerWorkspace(), "CLAUDE.md"))
        .pipe(
          Effect.map(extractWorkerSection),
          Effect.orElseSucceed(() => workerInstructions),
        );
      return `${scheduleInstructions}\n${worker}`;
    }),
  );

/**
 * An independent scheduled agent's target: its folder (`<root>/schedules/<slug>`) and project,
 * made on first use, and its prompt prefixed with `<context_schedule_env>`. Agent-made and
 * sidecar-seeded schedules both go through here, so every schedule gets the same setup.
 * `projects` is passed in, not yielded: importing its tag here would make an import cycle.
 */
export const ensureContextScheduleTarget = Effect.fn("ContextMode.ensureContextScheduleTarget")(
  function* (
    projects: Pick<ProjectService.ProjectService["Service"], "bootstrap">,
    title: string,
    prompt: string,
  ) {
    const rawSlug = contextScheduleSlug(title);
    // Reserve `memory-consolidation` for the built-in consolidation task so ordinary schedules
    // cannot share its project root.
    const slug = rawSlug === MEMORY_CONSOLIDATION_FOLDER_SLUG ? `${rawSlug}-custom` : rawSlug;
    const folder = contextScheduleWorkspace(slug);
    yield* ensureContextScheduleFolder(slug);
    const random = yield* SecureRandom.SecureRandom;
    // `bootstrap` reuses the project already registered for this folder.
    const { project } = yield* projects.bootstrap({
      commandId: CommandId.make(yield* random.uuidV4()),
      projectId: ProjectId.make(yield* random.uuidV4()),
      title,
      workspaceRoot: folder,
      createWorkspaceRootIfMissing: true,
    });
    return { project, folder, prompt: withContextScheduleEnv(prompt, folder) };
  },
);
