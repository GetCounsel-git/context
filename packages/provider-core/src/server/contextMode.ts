// oxlint-disable effecttsgo/node-builtin-import -- synchronous local hosts.yml and workspace path probes for Context Mode.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";

export type ContextRuntimeMode = "off" | "local" | "hosted";

export function resolveContextRuntimeMode(raw: string | undefined): ContextRuntimeMode {
  const normalized = raw?.trim().toLowerCase();
  if (
    normalized === undefined ||
    normalized === "" ||
    normalized === "0" ||
    normalized === "false" ||
    normalized === "off"
  ) {
    return "off";
  }
  if (normalized === "local") return "local";
  if (normalized === "hosted" || normalized === "1") return "hosted";
  throw new Error(
    `Unsupported T3CODE_CONTEXT_MODE="${raw}". Expected "local", "hosted", "1", or "off".`,
  );
}

/**
 * Context Mode (`T3CODE_CONTEXT_MODE=local|hosted`, with `1` aliased to `hosted`) runs T3 Code
 * as the runtime of Context, a personal coordinator agent. Read once: fixed for the process.
 */
export const CONTEXT_RUNTIME_MODE: ContextRuntimeMode = resolveContextRuntimeMode(
  process.env.T3CODE_CONTEXT_MODE,
);

export const CONTEXT_MODE = CONTEXT_RUNTIME_MODE !== "off";
export const IS_LOCAL_CONTEXT_MODE = CONTEXT_RUNTIME_MODE === "local";
export const IS_HOSTED_CONTEXT_MODE = CONTEXT_RUNTIME_MODE === "hosted";

/**
 * The single Coordinator thread. A fixed id lets every check ask "is this the Coordinator?" by
 * thread id alone: delegated children inherit its project, tool overrides and working folder.
 */
export const CONTEXT_COORDINATOR_THREAD_ID = ThreadId.make("context-coordinator");

export const isContextCoordinatorThread = (threadId: string): boolean =>
  CONTEXT_MODE && threadId === CONTEXT_COORDINATOR_THREAD_ID;

/** A worker or scheduled agent: any Context Mode thread other than the Coordinator. */
export const isContextWorkerThread = (threadId: string): boolean =>
  CONTEXT_MODE && threadId !== CONTEXT_COORDINATOR_THREAD_ID;

let configuredContextBaseDir: string | null = null;

/** Records the resolved server baseDir (including CLI `--base-dir` and Electron bootstrap). */
export function setContextBaseDir(baseDir: string | null): void {
  const trimmed = baseDir?.trim();
  configuredContextBaseDir = trimmed && trimmed.length > 0 ? NodePath.resolve(trimmed) : null;
}

/**
 * Workspaces root:
 * - explicit `CONTEXT_WORKSPACES_DIR` always wins
 * - in `local` mode: `<resolvedBaseDir>/workspaces` (or `$T3CODE_HOME/workspaces`, else `~/.context/workspaces`)
 * - in `hosted` mode: `/data/workspaces`
 */
export const contextWorkspacesRoot = (): string => {
  const explicit = process.env.CONTEXT_WORKSPACES_DIR?.trim();
  if (explicit) return NodePath.resolve(explicit);
  if (IS_LOCAL_CONTEXT_MODE) {
    if (configuredContextBaseDir !== null) {
      return NodePath.join(configuredContextBaseDir, "workspaces");
    }
    const envHome = process.env.T3CODE_HOME?.trim();
    const base = envHome ? NodePath.resolve(envHome) : NodePath.join(NodeOS.homedir(), ".context");
    return NodePath.join(base, "workspaces");
  }
  return "/data/workspaces";
};

const canonicalPathForComparison = (value: string): string => {
  const resolved = NodePath.resolve(value);
  try {
    return normalizeProjectPathForComparison(NodeFS.realpathSync(resolved));
  } catch {
    return normalizeProjectPathForComparison(resolved);
  }
};

/**
 * True when `cwd` is `<workspaces>/worker` or under `<workspaces>/schedules/*`, where managed
 * `CLAUDE.md` / `AGENTS.md` files already own the Context worker role rules.
 */
export const hasContextManagedWorkerInstructions = (cwd: string | null | undefined): boolean => {
  const trimmed = cwd?.trim();
  if (!trimmed) return false;
  const cwdKey = canonicalPathForComparison(trimmed);
  const root = contextWorkspacesRoot();
  const workerKey = canonicalPathForComparison(NodePath.join(root, "worker"));
  if (cwdKey === workerKey) return true;
  const schedulesKey = canonicalPathForComparison(NodePath.join(root, "schedules"));
  return cwdKey !== schedulesKey && isSameOrInsideProjectPath(schedulesKey, cwdKey);
};

/**
 * Lean role-boundary fallback for Context Mode workers running outside managed worker/schedule
 * folders (e.g. git repo worktrees that do not load `<workspaces>/worker/CLAUDE.md`).
 */
export const CONTEXT_WORKER_INSTRUCTIONS = `## Context worker

You are a Context worker, not the Coordinator; only the Coordinator messages the user or connects providers. Own the user's outcome end-to-end, not merely the immediate step, and return the complete deliverable, never bouncing work back. You may use \`delegate_task\` unless your brief forbids it, but do not pass the whole task on untouched.`;

/** Returns the worker fallback prompt only for folders without managed Context worker instructions. */
export const contextWorkerFallbackInstructions = (cwd: string | null | undefined): string =>
  CONTEXT_MODE && !hasContextManagedWorkerInstructions(cwd) ? CONTEXT_WORKER_INSTRUCTIONS : "";

const ghHostsFilePath = (): string => {
  const ghConfigDir = process.env.GH_CONFIG_DIR?.trim();
  if (ghConfigDir) return NodePath.join(ghConfigDir, "hosts.yml");
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) return NodePath.join(xdgConfigHome, "gh", "hosts.yml");
  return NodePath.join(NodeOS.homedir(), ".config", "gh", "hosts.yml");
};

/**
 * Fast, local, zero-network check of whether `gh` is signed in to `github.com`.
 * Checks `GH_TOKEN`/`GITHUB_TOKEN` first, then parses `$GH_CONFIG_DIR/hosts.yml` for a
 * top-level `github.com:` block carrying a non-empty `oauth_token` or `user` entry.
 */
export const isContextGitHubAuthenticated = (): boolean => {
  if (process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim()) {
    return true;
  }
  let raw: string;
  try {
    raw = NodeFS.readFileSync(ghHostsFilePath(), "utf8");
  } catch {
    return false;
  }
  let inGithubHost = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) {
      const hostMatch = /^["']?([^"':\s]+)["']?\s*:/.exec(line);
      inGithubHost = hostMatch?.[1]?.toLowerCase() === "github.com";
      continue;
    }
    if (!inGithubHost) continue;
    const fieldMatch = /^\s+(?:oauth_token|user)\s*:\s*(.+?)\s*$/.exec(line);
    if (!fieldMatch) continue;
    const value = fieldMatch[1]!.replace(/^["']|["']$/g, "").trim();
    if (value && value !== "null" && value !== "~") {
      return true;
    }
  }
  return false;
};
