// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- portable synchronous Node runtime package with zero server dependency.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";

import { MemoryStore, memoryDirForWorkspacesRoot } from "../memory/MemoryStore.ts";
import { SCOUT_FOLDER_SLUG } from "../schedules/BuiltInSchedules.ts";
import {
  DOCS_AND_SPREADSHEETS_SKILL,
  FIRST_LOOK_SKILL,
  GET_TO_KNOW_USER_SKILL,
  RECURRING_SCHEDULES_SKILL,
  renderCoordinatorTemplate,
  renderGithubReposSkill,
  renderWorkerTemplate,
  type ContextTemplateRuntimeMode,
} from "./templates.ts";

export const CONTEXT_SKILLS_DIR_NAME = ".context-skills";
export const CONTEXT_HOST_OVERLAY_DIR_NAME = ".context-host";
export const HOST_EXTENSION_MARKER = "<!-- context:host -->";
const MANAGED_SECTION_RE =
  /<!-- context:([a-z0-9_-]+) -->\r?\n[\s\S]*?<!-- \/context:\1 -->(?:\r?\n)?/g;
const HOST_SECTION_INNER_RE =
  /^<!-- context:host -->\r?\n([\s\S]*?)<!-- \/context:host -->(?:\r?\n)?$/;

export interface BootstrapWorkspaceOptions {
  readonly workspacesRoot: string;
  readonly runtimeMode?: ContextTemplateRuntimeMode | undefined;
  readonly tempDir?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly includeDesktopSkills?: boolean | undefined;
  readonly includeGitHubSkill?: boolean | undefined;
  readonly initializeMemory?: boolean | undefined;
  readonly syncCodexHomeSkills?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly mailAndCalendarHint?: string | undefined;
}

export interface BootstrapWorkspaceResult {
  readonly workspacesRoot: string;
  readonly coordinatorDir: string;
  readonly workerDir: string;
  readonly memoryDir: string;
  readonly skillsDir: string;
  readonly syncedSkills: ReadonlyArray<string>;
}

function pathExistsRaw(filePath: string): boolean {
  try {
    NodeFS.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = NodePath.dirname(targetPath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const temp = NodePath.join(
    dir,
    `.${NodePath.basename(targetPath)}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`,
  );
  NodeFS.writeFileSync(temp, content, "utf8");
  try {
    NodeFS.renameSync(temp, targetPath);
  } catch (error) {
    try {
      NodeFS.unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

/**
 * Reads an optional host overlay file under `<workspacesRoot>/.context-host/<fileName>`.
 * Returns `undefined` when absent so callers preserve any existing `<!-- context:host -->` slot.
 */
function readOptionalHostOverlay(workspacesRoot: string, fileName: string): string | undefined {
  const overlayDir = NodePath.join(workspacesRoot, CONTEXT_HOST_OVERLAY_DIR_NAME);
  const candidate = NodePath.join(overlayDir, fileName);
  const info = NodeFS.lstatSync(candidate, { throwIfNoEntry: false });
  if (!info || !info.isFile()) return undefined;
  try {
    return NodeFS.readFileSync(candidate, "utf8").trim();
  } catch {
    return undefined;
  }
}

/**
 * Updates owned `<!-- context:NAME -->` blocks in `existing` from `template` while preserving
 * user edits outside markers AND leaving any `<!-- context:host -->` slot untouched unless
 * `options.syncHostSlot` is true.
 */
export function syncManagedSectionsContent(
  existing: string,
  template: string,
  options: {
    readonly syncHostSlot?: boolean;
    readonly allowEmptyHostSlot?: boolean;
    readonly pruneMissingSections?: ReadonlyArray<string>;
  } = {},
): string {
  const templateSections = new Map<string, string>();
  for (const match of template.matchAll(MANAGED_SECTION_RE)) {
    const name = match[1]!;
    templateSections.set(name, match[0]);
  }
  const pruneSet =
    options.pruneMissingSections && options.pruneMissingSections.length > 0
      ? new Set(options.pruneMissingSections)
      : null;

  let updated = existing;
  const seen = new Set<string>();
  updated = updated.replace(MANAGED_SECTION_RE, (fullMatch, name: string) => {
    seen.add(name);
    if (name === "host") {
      if (options.syncHostSlot !== true) {
        return fullMatch;
      }
      const replacement = templateSections.get(name);
      if (replacement === undefined) return fullMatch;
      const incomingBody = replacement.match(HOST_SECTION_INNER_RE)?.[1]?.trim() ?? "";
      const existingBody = fullMatch.match(HOST_SECTION_INNER_RE)?.[1]?.trim() ?? "";
      // Preserve an existing non-empty destination host block unless explicitly cleared by an overlay file.
      if (
        options.allowEmptyHostSlot !== true &&
        incomingBody.length === 0 &&
        existingBody.length > 0
      ) {
        return fullMatch;
      }
      return replacement;
    }
    const replacement = templateSections.get(name);
    if (replacement !== undefined) return replacement;
    if (pruneSet?.has(name)) return "";
    return fullMatch;
  });

  if (pruneSet !== null) {
    updated = updated.replace(/\n{3,}/g, "\n\n");
  }

  for (const [name, block] of templateSections.entries()) {
    if (seen.has(name)) continue;
    const sep = updated.endsWith("\n\n") ? "" : updated.endsWith("\n") ? "\n" : "\n\n";
    updated = `${updated}${sep}${block}`;
  }
  return updated;
}

/**
 * Ensures `AGENTS.md` mirrors `CLAUDE.md` cleanly across POSIX (symlink) and Windows (atomic copy/sync
 * fallback when Developer Mode symlinks are unavailable).
 */
export function syncAgentsInstructionsMirror(
  folder: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): "symlink" | "copy" | "preserved" {
  const claudeMd = NodePath.join(folder, "CLAUDE.md");
  const agentsMd = NodePath.join(folder, "AGENTS.md");
  if (!NodeFS.existsSync(claudeMd)) return "preserved";

  const existing = NodeFS.lstatSync(agentsMd, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    return "symlink";
  }

  if (platform !== "win32" && existing === undefined) {
    try {
      NodeFS.symlinkSync("CLAUDE.md", agentsMd);
      return "symlink";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return "preserved";
      if (code !== "EPERM" && code !== "EACCES" && code !== "ENOTSUP") {
        throw error;
      }
    }
  }

  const claudeContent = NodeFS.readFileSync(claudeMd, "utf8");
  if (existing === undefined) {
    writeFileAtomicSync(agentsMd, claudeContent);
    return "copy";
  }
  if (!existing.isFile()) {
    return "preserved";
  }
  const currentAgents = NodeFS.readFileSync(agentsMd, "utf8");
  if (currentAgents === claudeContent) {
    return "copy";
  }
  const merged = syncManagedSectionsContent(currentAgents, claudeContent, {
    syncHostSlot: true,
    pruneMissingSections: ["github"],
  });
  if (merged !== currentAgents) {
    writeFileAtomicSync(agentsMd, merged);
  }
  return "copy";
}

function ensureManagedMarkdownFile(
  filePath: string,
  template: string,
  requiredMarker: string,
  options: {
    readonly syncHostSlot?: boolean;
    readonly allowEmptyHostSlot?: boolean;
    readonly pruneMissingSections?: ReadonlyArray<string>;
  } = {},
): void {
  if (!pathExistsRaw(filePath)) {
    writeFileAtomicSync(filePath, template);
    return;
  }
  const info = NodeFS.lstatSync(filePath, { throwIfNoEntry: false });
  if (!info || (!info.isFile() && !info.isSymbolicLink())) return;
  const current = NodeFS.readFileSync(filePath, "utf8");
  if (!current.includes(requiredMarker)) {
    NodeFS.copyFileSync(filePath, `${filePath}.bak`);
    writeFileAtomicSync(filePath, template);
    return;
  }
  const next = syncManagedSectionsContent(current, template, options);
  if (next !== current) {
    writeFileAtomicSync(filePath, next);
  }
}

function ensureCanonicalSkillsDir(skillsDir: string): boolean {
  const existing = NodeFS.lstatSync(skillsDir, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) return false;
  } else {
    NodeFS.mkdirSync(skillsDir, { recursive: true, mode: 0o755 });
  }
  const expected = NodePath.join(
    NodeFS.realpathSync(NodePath.dirname(skillsDir)),
    NodePath.basename(skillsDir),
  );
  const real = NodeFS.realpathSync(skillsDir);
  return normalizeProjectPathForComparison(real) === normalizeProjectPathForComparison(expected);
}

function syncManagedSkill(skillsDir: string, name: string, content: string): boolean {
  const agentsSkillsDir = NodePath.join(skillsDir, ".agents", "skills", name);
  NodeFS.mkdirSync(agentsSkillsDir, { recursive: true });
  const skillFile = NodePath.join(agentsSkillsDir, "SKILL.md");
  const existing = NodeFS.existsSync(skillFile) ? NodeFS.readFileSync(skillFile, "utf8") : null;
  if (existing !== content) {
    writeFileAtomicSync(skillFile, content);
  }
  return true;
}

/** Links `<skillsDir>/.claude/skills -> ../.agents/skills` using a Win32 junction or POSIX symlink. */
function ensureClaudeSkillsMirror(
  skillsDir: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): void {
  const claudeDir = NodePath.join(skillsDir, ".claude");
  const claudeSkills = NodePath.join(claudeDir, "skills");
  const targetDir = NodePath.join(skillsDir, ".agents", "skills");
  NodeFS.mkdirSync(targetDir, { recursive: true });
  NodeFS.mkdirSync(claudeDir, { recursive: true });
  if (pathExistsRaw(claudeSkills)) return;
  try {
    if (platform === "win32") {
      NodeFS.symlinkSync(targetDir, claudeSkills, "junction");
    } else {
      NodeFS.symlinkSync(NodePath.join("..", ".agents", "skills"), claudeSkills, "dir");
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      // Non-fatal: providers that read `.agents/skills` still work directly.
    }
  }
}

/**
 * Links every skill directory under `<skillsDir>/.agents/skills/<name>` into
 * `<homeDir>/.agents/skills/<name>` (skip-if-exists) so harnesses like Codex discover both
 * built-in and host-provided skills on hosted VMs.
 */
function syncCodexHomeSkillsLinks(
  skillsDir: string,
  homeDir: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): void {
  const sourceSkillsRoot = NodePath.join(skillsDir, ".agents", "skills");
  if (!NodeFS.existsSync(sourceSkillsRoot)) return;
  const targetSkillsRoot = NodePath.join(homeDir, ".agents", "skills");
  try {
    NodeFS.mkdirSync(targetSkillsRoot, { recursive: true });
  } catch {
    return;
  }
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(sourceSkillsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const sourcePath = NodePath.join(sourceSkillsRoot, entry.name);
    const linkPath = NodePath.join(targetSkillsRoot, entry.name);
    if (pathExistsRaw(linkPath)) continue;
    try {
      if (platform === "win32") {
        NodeFS.symlinkSync(sourcePath, linkPath, "junction");
      } else {
        NodeFS.symlinkSync(sourcePath, linkPath, "dir");
      }
    } catch {
      // Skip non-fatal link errors (e.g. concurrent creation or read-only home).
    }
  }
}

/** Ensures `<folder>/memory` links to `<workspacesRoot>/memory` without disturbing real directories. */
export function ensureMemoryLinkInFolder(
  folder: string,
  memoryDir: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): void {
  if (!NodeFS.existsSync(folder)) return;
  const linkPath = NodePath.join(folder, "memory");
  if (pathExistsRaw(linkPath)) return;
  try {
    if (platform === "win32") {
      NodeFS.symlinkSync(memoryDir, linkPath, "junction");
    } else {
      const relativeTarget = NodePath.relative(folder, memoryDir);
      NodeFS.symlinkSync(relativeTarget, linkPath, "dir");
    }
  } catch {
    // Non-fatal: memory MCP tools still access the canonical memoryDir directly.
  }
}

/**
 * Initializes `<workspacesRoot>/memory` and symlinks it into `coordinator/memory`,
 * `worker/memory`, and any existing `schedules/<slug>/memory` folders.
 */
export function ensureWorkspaceMemoryReady(
  workspacesRoot: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): string {
  const root = NodePath.resolve(workspacesRoot);
  const memoryDir = memoryDirForWorkspacesRoot(root);
  const memoryStore = new MemoryStore(memoryDir);
  memoryStore.ensureInitialized();

  ensureMemoryLinkInFolder(NodePath.join(root, "coordinator"), memoryDir, platform);
  ensureMemoryLinkInFolder(NodePath.join(root, "worker"), memoryDir, platform);

  const schedulesDir = NodePath.join(root, "schedules");
  if (NodeFS.existsSync(schedulesDir)) {
    try {
      for (const entry of NodeFS.readdirSync(schedulesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        ensureMemoryLinkInFolder(NodePath.join(schedulesDir, entry.name), memoryDir, platform);
      }
    } catch {
      // Ignore unreadable schedules directory.
    }
  }

  return memoryDir;
}

/**
 * Bootstraps a Context workspace tree (`coordinator/`, `worker/`, `memory/`, `.context-skills/`).
 * Supports both local desktop mode (zero mutation of global CLI config) and hosted mode (with
 * single-writer `.context-host/{coordinator,worker}.md` overlays and Codex home skill links).
 */
export function bootstrapContextWorkspace(
  options: BootstrapWorkspaceOptions,
): BootstrapWorkspaceResult {
  const workspacesRoot = NodePath.resolve(options.workspacesRoot);
  const runtimeMode: ContextTemplateRuntimeMode = options.runtimeMode ?? "local";
  const includeDesktopSkills = options.includeDesktopSkills ?? runtimeMode === "local";
  const syncCodexHomeSkills = options.syncCodexHomeSkills ?? runtimeMode === "hosted";
  const tempDir = NodePath.resolve(options.tempDir ?? NodeOS.tmpdir());
  const homeDir = NodePath.resolve(options.homeDir ?? NodeOS.homedir());
  const platform = options.platform ?? NodeOS.platform();
  const coordinatorDir = NodePath.join(workspacesRoot, "coordinator");
  const workerDir = NodePath.join(workspacesRoot, "worker");
  const memoryDir = memoryDirForWorkspacesRoot(workspacesRoot);
  const skillsDir = NodePath.join(workspacesRoot, CONTEXT_SKILLS_DIR_NAME);

  NodeFS.mkdirSync(coordinatorDir, { recursive: true });
  NodeFS.mkdirSync(workerDir, { recursive: true });

  const coordinatorHostOverlay = readOptionalHostOverlay(workspacesRoot, "coordinator.md");
  const workerHostOverlay = readOptionalHostOverlay(workspacesRoot, "worker.md");

  const notesFolder = NodePath.join(workspacesRoot, "schedules", SCOUT_FOLDER_SLUG);
  const coordinatorTemplate = renderCoordinatorTemplate({
    workspacesRoot,
    tempDir,
    notesFolder,
    runtimeMode,
    includeGitHubSkill: options.includeGitHubSkill === true,
    hostOverlay: coordinatorHostOverlay,
  });
  const workerTemplate = renderWorkerTemplate({
    workspacesRoot,
    tempDir,
    notesFolder,
    runtimeMode,
    mailAndCalendarHint: runtimeMode === "local" ? options.mailAndCalendarHint : undefined,
    hostOverlay: workerHostOverlay,
  });

  ensureManagedMarkdownFile(
    NodePath.join(coordinatorDir, "CLAUDE.md"),
    coordinatorTemplate,
    "<!-- context:core -->",
    {
      syncHostSlot: coordinatorHostOverlay !== undefined,
      allowEmptyHostSlot: coordinatorHostOverlay !== undefined,
      ...(options.includeGitHubSkill === true ? {} : { pruneMissingSections: ["github"] }),
    },
  );
  syncAgentsInstructionsMirror(coordinatorDir, platform);

  ensureManagedMarkdownFile(
    NodePath.join(workerDir, "CLAUDE.md"),
    workerTemplate,
    "<!-- context:worker -->",
    {
      syncHostSlot: workerHostOverlay !== undefined,
      allowEmptyHostSlot: workerHostOverlay !== undefined,
    },
  );
  syncAgentsInstructionsMirror(workerDir, platform);

  // Keep existing schedule folders' worker and host sections synced with worker/CLAUDE.md.
  const schedulesDir = NodePath.join(workspacesRoot, "schedules");
  if (NodeFS.existsSync(schedulesDir)) {
    try {
      for (const entry of NodeFS.readdirSync(schedulesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const scheduleDir = NodePath.join(schedulesDir, entry.name);
        const scheduleClaudeMd = NodePath.join(scheduleDir, "CLAUDE.md");
        if (!NodeFS.existsSync(scheduleClaudeMd)) continue;
        const current = NodeFS.readFileSync(scheduleClaudeMd, "utf8");
        if (!current.includes("<!-- context:worker -->")) continue;
        const next = syncManagedSectionsContent(current, workerTemplate, {
          syncHostSlot: workerHostOverlay !== undefined,
          allowEmptyHostSlot: workerHostOverlay !== undefined,
        });
        if (next !== current) {
          writeFileAtomicSync(scheduleClaudeMd, next);
        }
        syncAgentsInstructionsMirror(scheduleDir, platform);
      }
    } catch {
      // Non-fatal: individual schedule folders can be refreshed on next sync.
    }
  }

  if (options.initializeMemory !== false) {
    ensureWorkspaceMemoryReady(workspacesRoot, platform);
  }

  const syncedSkills: string[] = [];
  if (ensureCanonicalSkillsDir(skillsDir)) {
    if (syncManagedSkill(skillsDir, "recurring-schedules", RECURRING_SCHEDULES_SKILL)) {
      syncedSkills.push("recurring-schedules");
    }
    if (syncManagedSkill(skillsDir, "docs-and-spreadsheets", DOCS_AND_SPREADSHEETS_SKILL)) {
      syncedSkills.push("docs-and-spreadsheets");
    }
    if (includeDesktopSkills) {
      if (syncManagedSkill(skillsDir, "get-to-know-user", GET_TO_KNOW_USER_SKILL)) {
        syncedSkills.push("get-to-know-user");
      }
      if (syncManagedSkill(skillsDir, "first-look", FIRST_LOOK_SKILL)) {
        syncedSkills.push("first-look");
      }
    }
    if (options.includeGitHubSkill === true) {
      if (syncManagedSkill(skillsDir, "github-repos", renderGithubReposSkill(workspacesRoot))) {
        syncedSkills.push("github-repos");
      }
    }
    ensureClaudeSkillsMirror(skillsDir, platform);
    if (syncCodexHomeSkills) {
      syncCodexHomeSkillsLinks(skillsDir, homeDir, platform);
    }
  }

  return {
    workspacesRoot,
    coordinatorDir,
    workerDir,
    memoryDir,
    skillsDir,
    syncedSkills,
  };
}

/** Backward-compatible alias for `bootstrapContextWorkspace`. */
export const bootstrapLocalContextWorkspace = bootstrapContextWorkspace;
