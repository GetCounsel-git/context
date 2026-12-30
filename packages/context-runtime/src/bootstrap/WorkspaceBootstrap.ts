// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- portable synchronous Node runtime package with zero server dependency.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";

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

/** Verifies every segment from `rootReal` to `targetPath` is a real directory inside `rootReal`. */
function ensureRealDirInsideRoot(
  rootReal: string,
  targetPath: string,
  options: { readonly create?: boolean } = {},
): string | null {
  const resolved = NodePath.resolve(targetPath);
  const rel = NodePath.relative(rootReal, resolved);
  if (rel === "") return rootReal;
  if (NodePath.isAbsolute(rel) || rel.split(NodePath.sep).includes("..")) {
    return null;
  }
  let current = rootReal;
  for (const segment of rel.split(NodePath.sep).filter(Boolean)) {
    current = NodePath.join(current, segment);
    const info = NodeFS.lstatSync(current, { throwIfNoEntry: false });
    if (info === undefined) {
      if (options.create !== true) return null;
      NodeFS.mkdirSync(current, { mode: 0o755 });
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return null;
    }
  }
  try {
    const real = NodeFS.realpathSync(current);
    return isSameOrInsideProjectPath(rootReal, real) ? real : null;
  } catch {
    return null;
  }
}

/**
 * Reads an optional host overlay file under `<workspacesRoot>/.context-host/<fileName>` with
 * symlink containment checks. Returns `undefined` when absent or invalid.
 */
function readOptionalHostOverlay(rootReal: string, fileName: string): string | undefined {
  const overlayDir = ensureRealDirInsideRoot(
    rootReal,
    NodePath.join(rootReal, CONTEXT_HOST_OVERLAY_DIR_NAME),
  );
  if (overlayDir === null) return undefined;
  const candidate = NodePath.join(overlayDir, fileName);
  const info = NodeFS.lstatSync(candidate, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isFile()) return undefined;
  try {
    const realCandidate = NodeFS.realpathSync(candidate);
    if (!isSameOrInsideProjectPath(overlayDir, realCandidate)) return undefined;
    return NodeFS.readFileSync(realCandidate, "utf8").trim();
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
  const claudeInfo = NodeFS.lstatSync(claudeMd, { throwIfNoEntry: false });
  if (!claudeInfo || claudeInfo.isSymbolicLink() || !claudeInfo.isFile()) return "preserved";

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
    allowEmptyHostSlot: true,
    pruneMissingSections: ["github", "memory"],
  });
  if (merged !== currentAgents) {
    writeFileAtomicSync(agentsMd, merged);
  }
  return "copy";
}

function writeExclusiveBackup(filePath: string, content: string): void {
  const primary = `${filePath}.bak`;
  try {
    NodeFS.writeFileSync(primary, content, { encoding: "utf8", flag: "wx" });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return;
  }
  const fallback = `${filePath}.${NodeCrypto.randomBytes(4).toString("hex")}.bak`;
  try {
    NodeFS.writeFileSync(fallback, content, { encoding: "utf8", flag: "wx" });
  } catch {
    // Non-fatal: skip backup if exclusive creation fails.
  }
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
  // Never follow symlinks when rewriting managed instruction files.
  if (!info || info.isSymbolicLink() || !info.isFile()) return;
  const current = NodeFS.readFileSync(filePath, "utf8");
  if (!current.includes(requiredMarker)) {
    writeExclusiveBackup(filePath, current);
    writeFileAtomicSync(filePath, template);
    return;
  }
  const next = syncManagedSectionsContent(current, template, options);
  if (next !== current) {
    writeFileAtomicSync(filePath, next);
  }
}

function ensureCanonicalSkillsDir(rootReal: string, skillsDir: string): string | null {
  const realSkillsDir = ensureRealDirInsideRoot(rootReal, skillsDir, { create: true });
  if (realSkillsDir === null) return null;
  const expected = NodePath.join(rootReal, CONTEXT_SKILLS_DIR_NAME);
  return normalizeProjectPathForComparison(realSkillsDir) ===
    normalizeProjectPathForComparison(expected)
    ? realSkillsDir
    : null;
}

function syncManagedSkill(realSkillsDir: string, name: string, content: string): boolean {
  const targetDir = ensureRealDirInsideRoot(
    realSkillsDir,
    NodePath.join(realSkillsDir, ".agents", "skills", name),
    { create: true },
  );
  if (targetDir === null) return false;
  const skillFile = NodePath.join(targetDir, "SKILL.md");
  const info = NodeFS.lstatSync(skillFile, { throwIfNoEntry: false });
  if (info !== undefined && (info.isSymbolicLink() || !info.isFile())) {
    return false;
  }
  const existing = info !== undefined ? NodeFS.readFileSync(skillFile, "utf8") : null;
  if (existing !== content) {
    writeFileAtomicSync(skillFile, content);
  }
  return true;
}

function pruneManagedSkill(realSkillsDir: string, name: string, homeDir?: string): void {
  const skillsRoot = ensureRealDirInsideRoot(
    realSkillsDir,
    NodePath.join(realSkillsDir, ".agents", "skills"),
  );
  if (skillsRoot === null) return;
  const candidate = NodePath.join(skillsRoot, name);
  const info = NodeFS.lstatSync(candidate, { throwIfNoEntry: false });
  if (info && !info.isSymbolicLink() && info.isDirectory()) {
    try {
      NodeFS.rmSync(candidate, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
  if (homeDir) {
    const homeLink = NodePath.join(homeDir, ".agents", "skills", name);
    const linkInfo = NodeFS.lstatSync(homeLink, { throwIfNoEntry: false });
    if (linkInfo?.isSymbolicLink()) {
      try {
        const target = NodeFS.readlinkSync(homeLink);
        const resolved = NodePath.resolve(NodePath.dirname(homeLink), target);
        if (
          normalizeProjectPathForComparison(resolved) ===
          normalizeProjectPathForComparison(candidate)
        ) {
          NodeFS.unlinkSync(homeLink);
        }
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

/** Links `<skillsDir>/.claude/skills -> ../.agents/skills` using a Win32 junction or POSIX symlink. */
function ensureClaudeSkillsMirror(
  realSkillsDir: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): void {
  const targetDir = ensureRealDirInsideRoot(
    realSkillsDir,
    NodePath.join(realSkillsDir, ".agents", "skills"),
    { create: true },
  );
  const claudeDir = ensureRealDirInsideRoot(
    realSkillsDir,
    NodePath.join(realSkillsDir, ".claude"),
    {
      create: true,
    },
  );
  if (targetDir === null || claudeDir === null) return;
  const claudeSkills = NodePath.join(claudeDir, "skills");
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
 * Links validated real skill directories under `<skillsDir>/.agents/skills/<name>` into
 * `<homeDir>/.agents/skills/<name>` (skip-if-exists) for harnesses that read `$HOME/.agents/skills`.
 */
function syncCodexHomeSkillsLinks(
  realSkillsDir: string,
  homeDir: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): void {
  const sourceSkillsRoot = ensureRealDirInsideRoot(
    realSkillsDir,
    NodePath.join(realSkillsDir, ".agents", "skills"),
  );
  if (sourceSkillsRoot === null) return;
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
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const sourcePath = ensureRealDirInsideRoot(
      sourceSkillsRoot,
      NodePath.join(sourceSkillsRoot, entry.name),
    );
    if (sourcePath === null) continue;
    const skillMdInfo = NodeFS.lstatSync(NodePath.join(sourcePath, "SKILL.md"), {
      throwIfNoEntry: false,
    });
    if (!skillMdInfo || skillMdInfo.isSymbolicLink() || !skillMdInfo.isFile()) continue;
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

/** Ensures `<folder>/memory` links to an initialized `<workspacesRoot>/memory` without disturbing real dirs. */
export function ensureMemoryLinkInFolder(
  folder: string,
  memoryDir: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): void {
  const folderInfo = NodeFS.lstatSync(folder, { throwIfNoEntry: false });
  if (!folderInfo || folderInfo.isSymbolicLink() || !folderInfo.isDirectory()) return;
  const memInfo = NodeFS.lstatSync(memoryDir, { throwIfNoEntry: false });
  if (!memInfo || memInfo.isSymbolicLink() || !memInfo.isDirectory()) return;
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
 * `worker/memory`, and any existing real `schedules/<slug>/memory` folders.
 */
export function ensureWorkspaceMemoryReady(
  workspacesRoot: string,
  platform: NodeJS.Platform = NodeOS.platform(),
): string {
  const resolvedRoot = NodePath.resolve(workspacesRoot);
  NodeFS.mkdirSync(resolvedRoot, { recursive: true });
  const rootReal = NodeFS.realpathSync(resolvedRoot);
  const memoryDir = memoryDirForWorkspacesRoot(rootReal);
  const memoryStore = new MemoryStore(memoryDir);
  memoryStore.ensureInitialized();

  const coordDir = ensureRealDirInsideRoot(rootReal, NodePath.join(rootReal, "coordinator"));
  if (coordDir !== null) ensureMemoryLinkInFolder(coordDir, memoryDir, platform);

  const workerDir = ensureRealDirInsideRoot(rootReal, NodePath.join(rootReal, "worker"));
  if (workerDir !== null) ensureMemoryLinkInFolder(workerDir, memoryDir, platform);

  const schedulesDir = ensureRealDirInsideRoot(rootReal, NodePath.join(rootReal, "schedules"));
  if (schedulesDir !== null) {
    try {
      for (const entry of NodeFS.readdirSync(schedulesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const scheduleDir = ensureRealDirInsideRoot(
          schedulesDir,
          NodePath.join(schedulesDir, entry.name),
        );
        if (scheduleDir !== null) {
          ensureMemoryLinkInFolder(scheduleDir, memoryDir, platform);
        }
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
  const resolvedRoot = NodePath.resolve(options.workspacesRoot);
  NodeFS.mkdirSync(resolvedRoot, { recursive: true });
  const rootReal = NodeFS.realpathSync(resolvedRoot);
  const runtimeMode: ContextTemplateRuntimeMode = options.runtimeMode ?? "local";
  const includeDesktopSkills = options.includeDesktopSkills ?? runtimeMode === "local";
  const syncCodexHomeSkills = options.syncCodexHomeSkills ?? runtimeMode === "hosted";
  const includeMemory = options.initializeMemory !== false;
  const tempDir = NodePath.resolve(options.tempDir ?? NodeOS.tmpdir());
  const homeDir = NodePath.resolve(options.homeDir ?? NodeOS.homedir());
  const platform = options.platform ?? NodeOS.platform();

  const coordinatorDir = ensureRealDirInsideRoot(rootReal, NodePath.join(rootReal, "coordinator"), {
    create: true,
  });
  const workerDir = ensureRealDirInsideRoot(rootReal, NodePath.join(rootReal, "worker"), {
    create: true,
  });
  if (coordinatorDir === null || workerDir === null) {
    throw new Error("Context coordinator or worker directory escaped workspaces root.");
  }
  const memoryDir = memoryDirForWorkspacesRoot(rootReal);
  const skillsDir = NodePath.join(rootReal, CONTEXT_SKILLS_DIR_NAME);

  const coordinatorHostOverlay = readOptionalHostOverlay(rootReal, "coordinator.md");
  const workerHostOverlay = readOptionalHostOverlay(rootReal, "worker.md");

  const notesFolder = NodePath.join(rootReal, "schedules", SCOUT_FOLDER_SLUG);
  const coordinatorTemplate = renderCoordinatorTemplate({
    workspacesRoot: rootReal,
    tempDir,
    notesFolder,
    runtimeMode,
    includeGitHubSkill: options.includeGitHubSkill === true,
    includeMemorySection: includeMemory,
    hostOverlay: coordinatorHostOverlay,
  });
  const workerTemplate = renderWorkerTemplate({
    workspacesRoot: rootReal,
    tempDir,
    notesFolder,
    runtimeMode,
    includeMemorySection: includeMemory,
    mailAndCalendarHint: runtimeMode === "local" ? options.mailAndCalendarHint : undefined,
    hostOverlay: workerHostOverlay,
  });

  const pruneCoordinatorSections = [
    ...(options.includeGitHubSkill === true ? [] : ["github"]),
    ...(includeMemory ? [] : ["memory"]),
  ];

  ensureManagedMarkdownFile(
    NodePath.join(coordinatorDir, "CLAUDE.md"),
    coordinatorTemplate,
    "<!-- context:core -->",
    {
      syncHostSlot: coordinatorHostOverlay !== undefined,
      allowEmptyHostSlot: coordinatorHostOverlay !== undefined,
      ...(pruneCoordinatorSections.length > 0
        ? { pruneMissingSections: pruneCoordinatorSections }
        : {}),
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

  // Keep existing real schedule folders' worker and host sections synced with worker/CLAUDE.md.
  const schedulesDir = ensureRealDirInsideRoot(rootReal, NodePath.join(rootReal, "schedules"));
  if (schedulesDir !== null) {
    try {
      for (const entry of NodeFS.readdirSync(schedulesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const scheduleDir = ensureRealDirInsideRoot(
          schedulesDir,
          NodePath.join(schedulesDir, entry.name),
        );
        if (scheduleDir === null) continue;
        const scheduleClaudeMd = NodePath.join(scheduleDir, "CLAUDE.md");
        const claudeInfo = NodeFS.lstatSync(scheduleClaudeMd, { throwIfNoEntry: false });
        if (!claudeInfo || claudeInfo.isSymbolicLink() || !claudeInfo.isFile()) continue;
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

  if (includeMemory) {
    ensureWorkspaceMemoryReady(rootReal, platform);
  }

  const syncedSkills: string[] = [];
  const realSkillsDir = ensureCanonicalSkillsDir(rootReal, skillsDir);
  if (realSkillsDir !== null) {
    if (syncManagedSkill(realSkillsDir, "recurring-schedules", RECURRING_SCHEDULES_SKILL)) {
      syncedSkills.push("recurring-schedules");
    }
    if (syncManagedSkill(realSkillsDir, "docs-and-spreadsheets", DOCS_AND_SPREADSHEETS_SKILL)) {
      syncedSkills.push("docs-and-spreadsheets");
    }
    if (includeDesktopSkills) {
      if (syncManagedSkill(realSkillsDir, "get-to-know-user", GET_TO_KNOW_USER_SKILL)) {
        syncedSkills.push("get-to-know-user");
      }
      if (syncManagedSkill(realSkillsDir, "first-look", FIRST_LOOK_SKILL)) {
        syncedSkills.push("first-look");
      }
    }
    if (options.includeGitHubSkill === true) {
      if (syncManagedSkill(realSkillsDir, "github-repos", renderGithubReposSkill(rootReal))) {
        syncedSkills.push("github-repos");
      }
    } else {
      pruneManagedSkill(realSkillsDir, "github-repos", syncCodexHomeSkills ? homeDir : undefined);
    }
    ensureClaudeSkillsMirror(realSkillsDir, platform);
    if (syncCodexHomeSkills) {
      syncCodexHomeSkillsLinks(realSkillsDir, homeDir, platform);
    }
  }

  return {
    workspacesRoot: rootReal,
    coordinatorDir,
    workerDir,
    memoryDir,
    skillsDir,
    syncedSkills,
  };
}

/** Backward-compatible alias for `bootstrapContextWorkspace`. */
export const bootstrapLocalContextWorkspace = bootstrapContextWorkspace;
