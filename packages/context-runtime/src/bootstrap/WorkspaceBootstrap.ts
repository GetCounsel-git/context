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
  GITHUB_REPOS_SKILL,
  RECURRING_SCHEDULES_SKILL,
  renderCoordinatorTemplate,
  renderWorkerTemplate,
} from "./templates.ts";

export const CONTEXT_SKILLS_DIR_NAME = ".context-skills";
export const HOST_EXTENSION_MARKER = "<!-- context:host -->";
const MANAGED_SECTION_RE =
  /<!-- context:([a-z0-9_-]+) -->\r?\n[\s\S]*?<!-- \/context:\1 -->(?:\r?\n)?/g;
const HOST_SECTION_INNER_RE =
  /^<!-- context:host -->\r?\n([\s\S]*?)<!-- \/context:host -->(?:\r?\n)?$/;

export interface BootstrapWorkspaceOptions {
  readonly workspacesRoot: string;
  readonly tempDir?: string | undefined;
  readonly includeGitHubSkill?: boolean | undefined;
  readonly initializeMemory?: boolean | undefined;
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
 * Updates owned `<!-- context:NAME -->` blocks in `existing` from `template` while preserving
 * user edits outside markers AND leaving any `<!-- context:host -->` slot untouched.
 */
export function syncManagedSectionsContent(
  existing: string,
  template: string,
  options: { readonly syncHostSlot?: boolean } = {},
): string {
  const templateSections = new Map<string, string>();
  for (const match of template.matchAll(MANAGED_SECTION_RE)) {
    const name = match[1]!;
    templateSections.set(name, match[0]);
  }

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
      // Preserve an existing non-empty destination host block when the source host block is empty.
      if (incomingBody.length === 0 && existingBody.length > 0) {
        return fullMatch;
      }
      return replacement;
    }
    return templateSections.get(name) ?? fullMatch;
  });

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
  const merged = syncManagedSectionsContent(currentAgents, claudeContent, { syncHostSlot: true });
  if (merged !== currentAgents) {
    writeFileAtomicSync(agentsMd, merged);
  }
  return "copy";
}

function ensureManagedMarkdownFile(
  filePath: string,
  template: string,
  requiredMarker: string,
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
  const next = syncManagedSectionsContent(current, template);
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
 * Bootstraps a standalone local Context workspace tree (`coordinator/`, `worker/`, `memory/`,
 * `.context-skills/`) without mutating any global user CLI config (`~/.claude`, `~/.codex`).
 */
export function bootstrapLocalContextWorkspace(
  options: BootstrapWorkspaceOptions,
): BootstrapWorkspaceResult {
  const workspacesRoot = NodePath.resolve(options.workspacesRoot);
  const tempDir = NodePath.resolve(options.tempDir ?? NodeOS.tmpdir());
  const platform = options.platform ?? NodeOS.platform();
  const coordinatorDir = NodePath.join(workspacesRoot, "coordinator");
  const workerDir = NodePath.join(workspacesRoot, "worker");
  const memoryDir = memoryDirForWorkspacesRoot(workspacesRoot);
  const skillsDir = NodePath.join(workspacesRoot, CONTEXT_SKILLS_DIR_NAME);

  NodeFS.mkdirSync(coordinatorDir, { recursive: true });
  NodeFS.mkdirSync(workerDir, { recursive: true });

  const notesFolder = NodePath.join(workspacesRoot, "schedules", SCOUT_FOLDER_SLUG);
  const coordinatorTemplate = renderCoordinatorTemplate({
    workspacesRoot,
    tempDir,
    notesFolder,
    includeGitHubSkill: options.includeGitHubSkill === true,
  });
  const workerTemplate = renderWorkerTemplate({
    workspacesRoot,
    tempDir,
    notesFolder,
    mailAndCalendarHint: options.mailAndCalendarHint,
  });

  ensureManagedMarkdownFile(
    NodePath.join(coordinatorDir, "CLAUDE.md"),
    coordinatorTemplate,
    "<!-- context:core -->",
  );
  syncAgentsInstructionsMirror(coordinatorDir, platform);

  ensureManagedMarkdownFile(
    NodePath.join(workerDir, "CLAUDE.md"),
    workerTemplate,
    "<!-- context:worker -->",
  );
  syncAgentsInstructionsMirror(workerDir, platform);

  if (options.initializeMemory !== false) {
    const memoryStore = new MemoryStore(memoryDir);
    memoryStore.ensureInitialized();
  }

  const syncedSkills: string[] = [];
  if (ensureCanonicalSkillsDir(skillsDir)) {
    if (syncManagedSkill(skillsDir, "recurring-schedules", RECURRING_SCHEDULES_SKILL)) {
      syncedSkills.push("recurring-schedules");
    }
    if (syncManagedSkill(skillsDir, "docs-and-spreadsheets", DOCS_AND_SPREADSHEETS_SKILL)) {
      syncedSkills.push("docs-and-spreadsheets");
    }
    if (syncManagedSkill(skillsDir, "get-to-know-user", GET_TO_KNOW_USER_SKILL)) {
      syncedSkills.push("get-to-know-user");
    }
    if (syncManagedSkill(skillsDir, "first-look", FIRST_LOOK_SKILL)) {
      syncedSkills.push("first-look");
    }
    if (options.includeGitHubSkill === true) {
      if (syncManagedSkill(skillsDir, "github-repos", GITHUB_REPOS_SKILL)) {
        syncedSkills.push("github-repos");
      }
    }
    ensureClaudeSkillsMirror(skillsDir, platform);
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
