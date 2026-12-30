/**
 * Desktop only: fast local project snapshot (reusing `AgentSessionScanner` + parallel git/gh state)
 * and provider-matched fast-model selection for the post-onboarding "Quick first look" worker.
 */
import * as NodeOS from "node:os";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import { isContextGitHubAuthenticated } from "./ContextMode.ts";

const RECENT_PROJECT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENRICHED_REPOS = 6;
const MAX_OPEN_PRS = 15;
const GIT_CMD_TIMEOUT = "3 seconds";
const GH_CMD_TIMEOUT = "5 seconds";
const FIRST_LOOK_SCAN_DEADLINE = "10 seconds";
const MAX_CMD_OUTPUT_BYTES = 256 * 1024;

export interface FirstLookFastModelTarget {
  readonly providerInstanceId: ProviderInstanceId;
  readonly driver: string;
  readonly model: string;
  readonly optionKey: string;
  readonly optionValue: string;
}

/** Per-provider fast model and low-effort option for the Quick first look worker. */
export function resolveFirstLookFastModel(
  driver: string | undefined,
  instanceId: ProviderInstanceId,
): FirstLookFastModelTarget | null {
  if (driver === "claudeAgent" || (!driver && /^claudeAgent(?:_|$)/u.test(instanceId))) {
    return {
      providerInstanceId: instanceId,
      driver: "claudeAgent",
      model: "claude-haiku-5-5",
      optionKey: "effort",
      optionValue: "low",
    };
  }
  if (driver === "codex" || (!driver && /^codex(?:_|$)/u.test(instanceId))) {
    return {
      providerInstanceId: instanceId,
      driver: "codex",
      model: "gpt-6.2-sol",
      optionKey: "reasoningEffort",
      optionValue: "low",
    };
  }
  if (driver === "antigravity" || (!driver && /^antigravity(?:_|$)/u.test(instanceId))) {
    return {
      providerInstanceId: instanceId,
      driver: "antigravity",
      model: "gemini-helium",
      optionKey: "thought_level",
      optionValue: "low",
    };
  }
  return null;
}

const normalizeSlash = (value: string): string => value.replaceAll("\\", "/").replace(/\/+$/u, "");

/** Extra Context-specific guard against Context internal workspaces, temp dirs, and caches. */
export function isContextFirstLookExcludedPath(
  candidatePath: string,
  homeDir: string,
  tmpDirs: ReadonlyArray<string>,
): boolean {
  const norm = normalizeSlash(candidatePath);
  const homeNorm = normalizeSlash(homeDir);
  if (norm === homeNorm) return true;
  for (const tmp of tmpDirs) {
    const tmpNorm = normalizeSlash(tmp);
    if (norm === tmpNorm || norm.startsWith(`${tmpNorm}/`)) return true;
  }
  if (
    norm.startsWith("/tmp/") ||
    norm === "/tmp" ||
    norm.startsWith("/private/tmp/") ||
    norm === "/private/tmp" ||
    norm.startsWith("/var/folders/") ||
    norm.startsWith("/private/var/folders/")
  ) {
    return true;
  }
  if (
    norm === `${homeNorm}/.context` ||
    norm.startsWith(`${homeNorm}/.context/`) ||
    norm.startsWith(`${homeNorm}/.cache/`) ||
    norm.startsWith(`${homeNorm}/Downloads/`) ||
    norm === `${homeNorm}/Downloads` ||
    norm.startsWith(`${homeNorm}/Documents/Codex/`) ||
    norm === `${homeNorm}/Documents/Codex` ||
    norm.startsWith(`${homeNorm}/.t3/scratch/`) ||
    norm.startsWith(`${homeNorm}/CounselWorker/`)
  ) {
    return true;
  }
  if (/(?:^|\/)(?:\.t3|\.context)\/workspaces(?:\/|$)/u.test(norm)) return true;
  if (/(?:^|\/)workspaces\/(?:coordinator|worker|schedules)(?:\/|$)/u.test(norm)) return true;
  return false;
}

export interface FirstLookOpenPr {
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly updatedAt: string;
  readonly isDraft: boolean;
}

export interface FirstLookProject {
  readonly name: string;
  readonly repoSlug: string | null;
  readonly sources: ReadonlyArray<string>;
  readonly branch: string;
  readonly uncommittedFiles: number;
  readonly recentBranches: ReadonlyArray<{
    readonly branch: string;
    readonly relativeTime: string;
    readonly subject: string;
  }>;
  readonly recentCommits: ReadonlyArray<{
    readonly relativeTime: string;
    readonly subject: string;
  }>;
  readonly openPrs: ReadonlyArray<FirstLookOpenPr>;
  readonly lastActivityMs: number;
}

export interface FirstLookSnapshot {
  readonly recentProjects: ReadonlyArray<FirstLookProject>;
  readonly extraActivePrRepos: ReadonlyArray<{
    readonly repository: string;
    readonly openPrs: ReadonlyArray<FirstLookOpenPr>;
  }>;
}

const parseGitHubSlug = (remoteOrRepo: string | null | undefined): string | null => {
  if (!remoteOrRepo) return null;
  const trimmed = remoteOrRepo.trim();
  if (/^[^/\s:]+\/[^/\s:]+$/u.test(trimmed)) return trimmed;
  const match = /github\.com[:/]([^/\s]+\/[^/\s.]+?)(?:\.git)?$/iu.exec(trimmed);
  return match?.[1] ?? null;
};

export const gatherFirstLookSnapshot = Effect.fn("ContextFirstLook.gather")(
  function* (scanner: AgentSessionScanner.AgentSessionScanner["Service"]) {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const homeDir = yield* HostProcess.HomeDirectory;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const rawTmp = NodeOS.tmpdir();
    const realTmp = yield* fileSystem.realPath(rawTmp).pipe(Effect.orElseSucceed(() => rawTmp));
    const tmpDirs = [rawTmp, realTmp];

    const runShort = (
      command: string,
      args: ReadonlyArray<string>,
      timeout: typeof GIT_CMD_TIMEOUT | typeof GH_CMD_TIMEOUT,
    ) =>
      processRunner
        .run({
          command,
          args,
          timeout,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: MAX_CMD_OUTPUT_BYTES,
          outputMode: "truncate",
        })
        .pipe(
          Effect.map((result) =>
            result.code === 0 && !result.timedOut ? result.stdout.trim() : null,
          ),
          Effect.orElseSucceed(() => null),
        );

    const scanResult = yield* scanner.scan.pipe(
      Effect.orElseSucceed(() => ({ candidates: [], scannedAt: "" })),
    );

    // Keep only Claude Code / Codex candidates, double-checked against Context/temp paths.
    const seen = new Set<string>();
    const gitCandidates = scanResult.candidates
      .filter((candidate) => {
        if (candidate.git === null) return false;
        const hasCodingSource = candidate.sources.some(
          (source) => source === "claudeAgent" || source === "codex",
        );
        if (!hasCodingSource) return false;
        const resolved = path.resolve(candidate.path);
        if (isContextFirstLookExcludedPath(resolved, homeDir, tmpDirs)) return false;
        const key = normalizeProjectPathForComparison(resolved);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_ENRICHED_REPOS);

    const openPrsEffect: Effect.Effect<ReadonlyArray<FirstLookOpenPr>> =
      isContextGitHubAuthenticated()
        ? runShort(
            "gh",
            [
              "search",
              "prs",
              "--author=@me",
              "--state=open",
              `--limit=${MAX_OPEN_PRS}`,
              "--json",
              "repository,number,title,updatedAt,isDraft",
            ],
            GH_CMD_TIMEOUT,
          ).pipe(
            Effect.map((stdout) => {
              if (!stdout) return [];
              try {
                const parsed = JSON.parse(stdout) as Array<{
                  repository?: { nameWithOwner?: string };
                  number?: number;
                  title?: string;
                  updatedAt?: string;
                  isDraft?: boolean;
                }>;
                return parsed.flatMap((row) =>
                  row.repository?.nameWithOwner &&
                  typeof row.number === "number" &&
                  typeof row.title === "string"
                    ? [
                        {
                          repository: row.repository.nameWithOwner,
                          number: row.number,
                          title: row.title,
                          updatedAt: row.updatedAt ?? "",
                          isDraft: row.isDraft === true,
                        },
                      ]
                    : [],
                );
              } catch {
                return [];
              }
            }),
          )
        : Effect.succeed([]);

    const [enrichedRepos, openPrs] = yield* Effect.all(
      [
        Effect.forEach(
          gitCandidates,
          (candidate) =>
            Effect.gen(function* () {
              const [branch, status, recentRefs, logHead] = yield* Effect.all(
                [
                  runShort(
                    "git",
                    ["-C", candidate.path, "rev-parse", "--abbrev-ref", "HEAD"],
                    GIT_CMD_TIMEOUT,
                  ),
                  runShort("git", ["-C", candidate.path, "status", "--porcelain"], GIT_CMD_TIMEOUT),
                  runShort(
                    "git",
                    [
                      "-C",
                      candidate.path,
                      "for-each-ref",
                      "--sort=-committerdate",
                      "--count=4",
                      "--format=%(committerdate:unix)|%(committerdate:relative)|%(refname:short)|%(contents:subject)",
                      "refs/heads/",
                    ],
                    GIT_CMD_TIMEOUT,
                  ),
                  runShort(
                    "git",
                    ["-C", candidate.path, "log", "-n", "4", "--format=%ct|%cr|%s"],
                    GIT_CMD_TIMEOUT,
                  ),
                ],
                { concurrency: "unbounded" },
              );

              const uncommittedFiles = status ? status.split("\n").filter(Boolean).length : 0;
              const parsedBranches = (recentRefs ?? "")
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                  const [ts, rel, ref, ...subjectParts] = line.split("|");
                  const unixSec = Number(ts);
                  return {
                    tsMs: Number.isFinite(unixSec) ? unixSec * 1000 : 0,
                    branch: ref ?? "",
                    relativeTime: rel ?? "",
                    subject: subjectParts.join("|"),
                  };
                });
              const parsedCommits = (logHead ?? "")
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                  const [ts, rel, ...subjectParts] = line.split("|");
                  const unixSec = Number(ts);
                  return {
                    tsMs: Number.isFinite(unixSec) ? unixSec * 1000 : 0,
                    relativeTime: rel ?? "",
                    subject: subjectParts.join("|"),
                  };
                });
              const sessionMs = candidate.lastActiveAt
                ? Date.parse(candidate.lastActiveAt) || 0
                : 0;
              const latestGitMs = Math.max(
                parsedBranches[0]?.tsMs ?? 0,
                parsedCommits[0]?.tsMs ?? 0,
              );
              const repoSlug = parseGitHubSlug(candidate.git?.repository);
              return {
                name: candidate.title,
                repoSlug,
                sources: candidate.sources.filter(
                  (source) => source === "claudeAgent" || source === "codex",
                ),
                branch: branch ?? "unknown",
                uncommittedFiles,
                recentBranches: parsedBranches
                  .slice(0, 3)
                  .map(({ branch: b, relativeTime, subject }) => ({
                    branch: b,
                    relativeTime,
                    subject,
                  })),
                recentCommits: parsedCommits.slice(0, 3).map(({ relativeTime, subject }) => ({
                  relativeTime,
                  subject,
                })),
                baseActivityMs: Math.max(sessionMs, latestGitMs),
              };
            }),
          { concurrency: 4 },
        ),
        openPrsEffect,
      ],
      { concurrency: "unbounded" },
    );

    const prsByRepo = new Map<string, Array<FirstLookOpenPr>>();
    for (const pr of openPrs) {
      const key = pr.repository.toLowerCase();
      const list = prsByRepo.get(key) ?? [];
      list.push(pr);
      prsByRepo.set(key, list);
    }

    const recentProjects: Array<FirstLookProject> = [];
    for (const repo of enrichedRepos) {
      const repoPrs = repo.repoSlug ? (prsByRepo.get(repo.repoSlug.toLowerCase()) ?? []) : [];
      const latestPrMs = repoPrs.reduce(
        (max, pr) => Math.max(max, Date.parse(pr.updatedAt) || 0),
        0,
      );
      const lastActivityMs = Math.max(repo.baseActivityMs, latestPrMs);
      if (nowMs - lastActivityMs > RECENT_PROJECT_WINDOW_MS) continue;
      recentProjects.push({
        name: repo.name,
        repoSlug: repo.repoSlug,
        sources: repo.sources,
        branch: repo.branch,
        uncommittedFiles: repo.uncommittedFiles,
        recentBranches: repo.recentBranches,
        recentCommits: repo.recentCommits,
        openPrs: repoPrs.slice(0, 4),
        lastActivityMs,
      });
    }
    recentProjects.sort((left, right) => right.lastActivityMs - left.lastActivityMs);

    const coveredSlugs = new Set(
      recentProjects.map((project) => project.repoSlug?.toLowerCase()).filter(Boolean),
    );
    const extraByRepo = new Map<string, Array<FirstLookOpenPr>>();
    for (const pr of openPrs) {
      if (coveredSlugs.has(pr.repository.toLowerCase())) continue;
      const updatedMs = Date.parse(pr.updatedAt) || 0;
      if (nowMs - updatedMs > RECENT_PROJECT_WINDOW_MS) continue;
      const list = extraByRepo.get(pr.repository) ?? [];
      list.push(pr);
      extraByRepo.set(pr.repository, list);
    }

    const extraActivePrRepos = Array.from(extraByRepo.entries(), ([repository, prs]) => ({
      repository,
      openPrs: prs.slice(0, 4),
    }));

    return { recentProjects, extraActivePrRepos } satisfies FirstLookSnapshot;
  },
  Effect.timeoutOption(FIRST_LOOK_SCAN_DEADLINE),
  Effect.map((result) =>
    result._tag === "Some" ? result.value : { recentProjects: [], extraActivePrRepos: [] },
  ),
  Effect.orElseSucceed((): FirstLookSnapshot => ({ recentProjects: [], extraActivePrRepos: [] })),
);

export const hasRecentFirstLookProjects = (snapshot: FirstLookSnapshot): boolean =>
  snapshot.recentProjects.length > 0 || snapshot.extraActivePrRepos.length > 0;

/** Compact, privacy-safe summary injected into the Quick first look worker brief. */
export function formatFirstLookSnapshot(snapshot: FirstLookSnapshot): string {
  const lines: Array<string> = [];
  for (const project of snapshot.recentProjects) {
    const label = project.repoSlug ?? project.name;
    const dirty =
      project.uncommittedFiles > 0 ? `, uncommitted files: ${project.uncommittedFiles}` : "";
    lines.push(`### ${label} (branch: ${project.branch}${dirty})`);
    for (const branch of project.recentBranches) {
      lines.push(`- branch ${branch.branch} (${branch.relativeTime}): ${branch.subject}`);
    }
    if (project.recentBranches.length === 0) {
      for (const commit of project.recentCommits) {
        lines.push(`- commit (${commit.relativeTime}): ${commit.subject}`);
      }
    }
    for (const pr of project.openPrs) {
      const draft = pr.isDraft ? " [draft]" : "";
      const date = pr.updatedAt ? pr.updatedAt.slice(0, 10) : "";
      lines.push(`- PR #${pr.number}${draft}: ${pr.title}${date ? ` (updated ${date})` : ""}`);
    }
    lines.push("");
  }
  for (const extra of snapshot.extraActivePrRepos) {
    lines.push(`### ${extra.repository} (open PRs updated this week)`);
    for (const pr of extra.openPrs) {
      const draft = pr.isDraft ? " [draft]" : "";
      const date = pr.updatedAt ? pr.updatedAt.slice(0, 10) : "";
      lines.push(`- PR #${pr.number}${draft}: ${pr.title}${date ? ` (updated ${date})` : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}
