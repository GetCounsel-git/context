// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
}

const KNOWN_SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;
const KNOWN_SHARED_DIRECTORY_NAMES: ReadonlySet<string> = new Set(KNOWN_SHARED_DIRECTORIES);

// Auth files, OAuth secrets, and their locks stay strictly private per shadow home.
const PRIVATE_ENTRY_NAMES = new Set([
  "auth.json",
  "auth.lock",
  "auth.json.lock",
  ".login.lock",
  "secrets",
  ".sandbox-secrets",
  "models_cache.json",
]);
// Codex writes originator-partitioned catalogs as models_cache.<originator>.json.
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;

function isPrivateEntryName(entryName: string): boolean {
  return PRIVATE_ENTRY_NAMES.has(entryName) || PARTITIONED_MODELS_CACHE_PATTERN.test(entryName);
}

// Windows SQLite names -wal/-shm after the path it opens, so a linked database gets a second WAL.
// Shadow homes open the shared databases in place through CODEX_SQLITE_HOME instead.
const SQLITE_ENTRY_PATTERN = /\.sqlite(?:-wal|-shm|-journal)?$/i;

// Per-home runtime trees and metadata that must not be symlinked from the shared home.
const SHADOW_LOCAL_ENTRY_NAMES = new Set([
  ".tmp",
  "log",
  "memories",
  "memories_v2",
  "memories_v2.lock",
  "memories_extensions",
  "tmp",
  ".DS_Store",
  ".sandbox",
  ".sandbox-bin",
  ".sandbox_migration",
  "installation_id",
  "version.json",
  "session_index.jsonl",
  "session_index.jsonl.lock",
  "history.jsonl",
]);

function isShadowLocalEntryName(entryName: string): boolean {
  return SHADOW_LOCAL_ENTRY_NAMES.has(entryName) || SQLITE_ENTRY_PATTERN.test(entryName);
}

// Legacy symlinks for these shadow-local entries are unlinked so Codex recreates local copies
// (notably .tmp, which Codex canonicalizes inside CODEX_HOME for automatic plugin Git staging).
const CLEANUP_SHADOW_LOCAL_SYMLINK_NAMES = new Set([
  ".tmp",
  ".sandbox",
  ".sandbox-bin",
  ".sandbox_migration",
  "installation_id",
  "version.json",
]);

// Shadow-local locks whose legacy symlinks are unlinked whenever their guarded target is not a symlink.
const PAIRED_SHADOW_LOCAL_LOCK_TARGETS = new Map<string, string>([
  ["memories_v2.lock", "memories_v2"],
  ["session_index.jsonl.lock", "session_index.jsonl"],
]);
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set([
  "mcp-oauth-locks",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
]);

const shadowHomeSemaphores = new Map<string, Semaphore.Semaphore>();

function getShadowHomeSemaphore(physicalShadowHomeKey: string): Semaphore.Semaphore {
  let semaphore = shadowHomeSemaphores.get(physicalShadowHomeKey);
  if (semaphore === undefined) {
    semaphore = Semaphore.makeUnsafe(1);
    shadowHomeSemaphores.set(physicalShadowHomeKey, semaphore);
  }
  return semaphore;
}

function normalizePhysicalPath(filePath: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? filePath.toLowerCase() : filePath;
}

function resolveHomePath(path: Path.Path, home: string, value: string | undefined): string {
  const expanded =
    value && value.trim().length > 0 ? expandHomePath(value, home) : path.join(home, ".codex");
  return path.resolve(expanded);
}

export const resolveCodexHomeLayout = Effect.fn("resolveCodexHomeLayout")(function* (
  config: CodexSettings,
): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sharedHomePath = resolveHomePath(path, home, config.homePath);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: config.homePath.trim().length > 0 ? sharedHomePath : undefined,
      continuationKey: `codex:home:${sharedHomePath}`,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
    continuationKey: `codex:home:${sharedHomePath}`,
  };
});

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes override it under their shadow .tmp directory.
const BUNDLED_MARKETPLACE = "openai-bundled";

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", "bundled-marketplaces", BUNDLED_MARKETPLACE);
  const setting = `marketplaces.${BUNDLED_MARKETPLACE}.source=${JSON.stringify(source)}`;
  const override = `-c ${quoteCliArg(setting)}`;
  // User launch args come last so an explicit source still wins.
  return launchArgs.length > 0 ? `${override} ${launchArgs}` : override;
}

export function withCodexSqliteHome(
  layout: CodexHomeLayout,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  // A root sqlite_home in the shared config.toml still wins over this, for every instance alike.
  if (layout.mode !== "authOverlay" || environment.CODEX_SQLITE_HOME?.trim()) return environment;
  return { ...environment, CODEX_SQLITE_HOME: layout.sharedHomePath };
}

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals([
      "lstat",
      "stat",
      "realPath",
      "readLink",
      "makeDirectory",
      "readDirectory",
      "remove",
      "symlink",
    ]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Codex shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class CodexShadowHomePathConflictError extends Schema.TaggedError<CodexShadowHomePathConflictError>()(
  "CodexShadowHomePathConflictError",
  CodexShadowHomeContext,
) {
  override get message(): string {
    return `Codex shadow home path '${this.effectiveHomePath}' must be different from the shared home path '${this.sharedHomePath}'.`;
  }
}

export class CodexShadowHomeEntryConflictError extends Schema.TaggedError<CodexShadowHomeEntryConflictError>()(
  "CodexShadowHomeEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
  }
}

export class CodexShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<CodexShadowHomePrivateEntrySymlinkError>()(
  "CodexShadowHomePrivateEntrySymlinkError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePrivateEntrySymlinkError,
]);
export type CodexShadowHomeError = typeof CodexShadowHomeError.Type;

type LinkState =
  | {
      readonly _tag: "Missing";
    }
  | {
      readonly _tag: "NotSymlink";
      readonly type: FileSystem.File.Type;
    }
  | {
      readonly _tag: "Symlink";
      readonly target: string;
    };

const readLinkState = Effect.fn("CodexHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, CodexShadowHomeError> {
  const info = yield* input.fileSystem.lstat(input.linkPath).pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(Option.none<FileSystem.File.Info>())
          : new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "lstat",
              path: input.linkPath,
              entryName: input.entryName,
              cause,
            }),
    }),
  );
  if (Option.isNone(info)) {
    return { _tag: "Missing" };
  }
  if (info.value.type !== "SymbolicLink") {
    return { _tag: "NotSymlink", type: info.value.type };
  }
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed<LinkState>({ _tag: "Missing" })
          : new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readLink",
              path: input.linkPath,
              entryName: input.entryName,
              cause,
            }),
    }),
  );
});

const removeShadowSymlink = Effect.fn("CodexHomeLayout.removeShadowSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const entryPath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: entryPath,
  });
  if (state._tag === "Symlink") {
    yield* input.fileSystem.remove(entryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "remove",
                path: entryPath,
                entryName: input.entryName,
                cause,
              }),
      }),
    );
  }
});

const createSymlinkIdempotent = Effect.fn("CodexHomeLayout.createSymlinkIdempotent")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly entryName: string;
    readonly target: string;
    readonly link: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    yield* input.fileSystem.symlink(input.target, input.link).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (cause.reason._tag !== "AlreadyExists") {
            return new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "symlink",
              path: input.link,
              targetPath: input.target,
              entryName: input.entryName,
              cause,
            });
          }
          return readLinkState({
            ...input,
            linkPath: input.link,
          }).pipe(
            Effect.flatMap((reread) => {
              if (
                reread._tag === "Symlink" &&
                path.resolve(path.dirname(input.link), reread.target) === input.target
              ) {
                return Effect.void;
              }
              return new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "symlink",
                path: input.link,
                targetPath: input.target,
                entryName: input.entryName,
                cause,
              });
            }),
          );
        },
      }),
      // Windows refuses symlinks without Developer Mode, but a junction needs no privilege.
      // Junctions only link directories on local volumes, so they are only a fallback.
      Effect.catch((error) =>
        Effect.gen(function* () {
          const isDirectory =
            (yield* HostProcess.isWindows) &&
            (yield* input.fileSystem.stat(input.target).pipe(
              Effect.map((info) => info.type === "Directory"),
              Effect.orElseSucceed(() => false),
            ));
          if (!isDirectory) return yield* error;
          return yield* Effect.tryPromise({
            try: () => NodeFSP.symlink(input.target, input.link, "junction"),
            catch: () => error,
          });
        }),
      ),
    );
  },
);

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);

  if (!KNOWN_SHARED_DIRECTORY_NAMES.has(input.entryName)) {
    const targetState = yield* readLinkState({
      ...input,
      linkPath: target,
    });
    if (targetState._tag === "Missing") {
      return;
    }
  }

  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const createLink = createSymlinkIdempotent({
    ...input,
    target,
    link,
  });

  if (state._tag === "NotSymlink") {
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(input.entryName)) {
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName: input.entryName,
        linkPath: link,
        targetPath: target,
      });
    }

    if (input.entryName === "thread-writer-locks" && state.type === "Directory") {
      const lockNames = yield* input.fileSystem.readDirectory(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readDirectory",
              path: link,
              entryName: input.entryName,
              cause,
            }),
        }),
      );
      // Codex deletes a thread lock on release, so one that is left may still guard a live
      // writer. Keep the local directory until a later setup finds none.
      if (lockNames.some((name) => name.endsWith(".lock") && name !== ".coordination.lock")) {
        return yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
      }
    }

    yield* input.fileSystem.remove(link, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "remove",
                path: link,
                entryName: input.entryName,
                cause,
              }),
      }),
    );
    return yield* createLink;
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  if (resolvedExisting !== target) {
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "remove",
                path: link,
                entryName: input.entryName,
                cause,
              }),
      }),
    );
    yield* createLink;
  }
});

// Keep .tmp a real shadow directory for Codex Git staging, while still exposing shared bundled
// marketplaces at the path targeted by codexHomeLaunchArgs when the shared home provides them.
const ensureBundledMarketplaces = Effect.fn("CodexHomeLayout.ensureBundledMarketplaces")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = ".tmp/bundled-marketplaces";
    const target = path.join(input.sharedHomePath, ".tmp", "bundled-marketplaces");
    const targetState = yield* readLinkState({
      ...input,
      entryName,
      linkPath: target,
    });
    if (targetState._tag === "Missing") {
      return;
    }

    const shadowTmpDir = path.join(input.effectiveHomePath, ".tmp");
    const shadowTmpState = yield* readLinkState({
      ...input,
      entryName: ".tmp",
      linkPath: shadowTmpDir,
    });
    if (
      shadowTmpState._tag === "Symlink" ||
      (shadowTmpState._tag === "NotSymlink" && shadowTmpState.type !== "Directory")
    ) {
      return;
    }
    if (shadowTmpState._tag === "Missing") {
      yield* input.fileSystem.makeDirectory(shadowTmpDir, { recursive: true }).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "makeDirectory",
              path: shadowTmpDir,
              entryName: ".tmp",
              cause,
            }),
        }),
      );
    }

    const link = path.join(shadowTmpDir, "bundled-marketplaces");
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: link,
    });
    if (state._tag === "NotSymlink") {
      return;
    }
    if (state._tag === "Missing") {
      return yield* createSymlinkIdempotent({
        ...input,
        entryName,
        target,
        link,
      });
    }
    const resolvedExisting = path.resolve(path.dirname(link), state.target);
    if (resolvedExisting !== target) {
      yield* input.fileSystem.remove(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.void
              : new CodexShadowHomeFileSystemError({
                  sharedHomePath: input.sharedHomePath,
                  effectiveHomePath: input.effectiveHomePath,
                  operation: "remove",
                  path: link,
                  entryName,
                  cause,
                }),
        }),
      );
      yield* createSymlinkIdempotent({
        ...input,
        entryName,
        target,
        link,
      });
    }
  },
);

const ensureShadowAuthIsPrivate = Effect.fn("CodexHomeLayout.ensureShadowAuthIsPrivate")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "auth.json";
    const authPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: authPath,
    });
    if (state._tag === "Symlink") {
      return yield* new CodexShadowHomePrivateEntrySymlinkError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        path: authPath,
      });
    }
  },
);

export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;

  const platform = yield* HostProcess.Platform;
  if (
    normalizePhysicalPath(layout.sharedHomePath, platform) ===
    normalizePhysicalPath(effectiveHomePath, platform)
  ) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  const realPathOf = (directoryPath: string) =>
    fileSystem.realPath(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "realPath",
            path: directoryPath,
            cause,
          }),
      }),
    );

  const statOf = (directoryPath: string) =>
    fileSystem.stat(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "stat",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all([makeDirectory(layout.sharedHomePath), makeDirectory(effectiveHomePath)], {
    concurrency: "unbounded",
  });

  const [sharedRealPath, shadowRealPath, sharedStat, shadowStat] = yield* Effect.all(
    [
      realPathOf(layout.sharedHomePath),
      realPathOf(effectiveHomePath),
      statOf(layout.sharedHomePath),
      statOf(effectiveHomePath),
    ],
    { concurrency: "unbounded" },
  );

  const sharedPhysicalKey = normalizePhysicalPath(sharedRealPath, platform);
  const shadowPhysicalKey = normalizePhysicalPath(shadowRealPath, platform);
  const sameInode =
    sharedStat.dev === shadowStat.dev &&
    Option.isSome(sharedStat.ino) &&
    Option.isSome(shadowStat.ino) &&
    sharedStat.ino.value !== 0n &&
    sharedStat.ino.value === shadowStat.ino.value;

  if (sharedPhysicalKey === shadowPhysicalKey || sameInode) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const readDirectoryEntries = (directoryPath: string) =>
    fileSystem.readDirectory(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "readDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* getShadowHomeSemaphore(shadowPhysicalKey).withPermits(1)(
    Effect.gen(function* () {
      yield* Effect.all(
        KNOWN_SHARED_DIRECTORIES.map((directory) =>
          makeDirectory(path.join(layout.sharedHomePath, directory)),
        ),
        { concurrency: "unbounded" },
      );

      const [sharedEntryNames, shadowEntryNames] = yield* Effect.all(
        [readDirectoryEntries(layout.sharedHomePath), readDirectoryEntries(effectiveHomePath)],
        { concurrency: "unbounded" },
      );
      const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
      for (const entryName of sharedEntryNames) {
        if (!isPrivateEntryName(entryName) && !isShadowLocalEntryName(entryName)) {
          entries.add(entryName);
        }
      }

      yield* Effect.forEach(
        shadowEntryNames,
        (entryName) =>
          Effect.gen(function* () {
            if (
              (entryName !== "auth.json" && isPrivateEntryName(entryName)) ||
              SQLITE_ENTRY_PATTERN.test(entryName) ||
              CLEANUP_SHADOW_LOCAL_SYMLINK_NAMES.has(entryName)
            ) {
              return yield* removeShadowSymlink({
                fileSystem,
                sharedHomePath: layout.sharedHomePath,
                effectiveHomePath,
                entryName,
              });
            }

            const pairedTarget = PAIRED_SHADOW_LOCAL_LOCK_TARGETS.get(entryName);
            if (pairedTarget !== undefined) {
              const targetState = yield* readLinkState({
                fileSystem,
                sharedHomePath: layout.sharedHomePath,
                effectiveHomePath,
                entryName: pairedTarget,
                linkPath: path.join(effectiveHomePath, pairedTarget),
              });
              if (targetState._tag !== "Symlink") {
                return yield* removeShadowSymlink({
                  fileSystem,
                  sharedHomePath: layout.sharedHomePath,
                  effectiveHomePath,
                  entryName,
                });
              }
            }
          }),
        { discard: true },
      );

      const isWindows = yield* HostProcess.isWindows;
      yield* Effect.forEach(
        entries,
        (entryName) => {
          if (isPrivateEntryName(entryName)) {
            return Effect.void;
          }
          const linked = ensureSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName,
          });
          // Without Developer Mode, Windows refuses to symlink a file, and Codex then creates its own
          // copy in the shadow home. Either way the entry stays local instead of disabling the provider.
          return isWindows && !KNOWN_SHARED_DIRECTORY_NAMES.has(entryName)
            ? linked.pipe(
                Effect.catchIf(
                  (error) =>
                    error._tag === "CodexShadowHomeEntryConflictError" ||
                    (error._tag === "CodexShadowHomeFileSystemError" &&
                      error.operation === "symlink"),
                  (error) =>
                    Effect.logDebug("Codex shadow home entry is not shared.", {
                      entryName,
                      detail: error.message,
                    }),
                ),
              )
            : linked;
        },
        { discard: true },
      );

      yield* ensureBundledMarketplaces({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
      });

      yield* ensureShadowAuthIsPrivate({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
      });
    }),
  );
});

/** Edits of the shared config.toml. Watches its folder, because editors often replace the file. */
export const codexSharedConfigChanges = (layout: CodexHomeLayout) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return fileSystem.watch(layout.sharedHomePath).pipe(
        Stream.filter((event) => path.basename(event.path) === "config.toml"),
        Stream.as(undefined),
      );
    }),
  ).pipe(Stream.ignoreCause({ log: true }));

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
