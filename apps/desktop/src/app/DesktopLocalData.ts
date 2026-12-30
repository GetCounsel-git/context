import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Asks the next launch to clear this app's data, before anything has it open. */
const MARKER_FILE_NAME = "clear-local-data";

/** In the browser profile: held by this launch, or not about the user. */
const KEPT_PROFILE_FILES: ReadonlySet<string> = new Set([
  "SingletonCookie",
  "SingletonLock",
  "SingletonSocket",
  "lockfile",
  "DevToolsActivePort",
  // Holds the key Windows encrypts saved sign-ins with.
  "Local State",
  "gpu-cache-electron-version",
  // Without it, the next launch would bring an older app's data back.
  "v1-local-storage-imported",
]);

interface LocalDataPaths {
  readonly baseDir: string;
  readonly stateDir: string;
}

export const requestClear = Effect.fn("desktop.localData.requestClear")(function* ({
  stateDir,
}: LocalDataPaths) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(path.join(stateDir, MARKER_FILE_NAME), "");
});

/**
 * Clears what the app keeps, when the last launch asked for it: chats, settings, sign-ins and
 * memory. Worktrees and the other workspaces stay, since they can hold the user's own work.
 */
export const clearIfRequested = Effect.fn("desktop.localData.clearIfRequested")(
  function* ({ baseDir, stateDir, userDataPath }: LocalDataPaths & { userDataPath: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const marker = path.join(stateDir, MARKER_FILE_NAME);
    if (!(yield* fs.exists(marker))) return;
    // One that cannot be removed must not keep the rest.
    const remove = (target: string) =>
      fs
        .remove(target, { recursive: true, force: true })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("could not clear local data", { target, error: error.message }),
          ),
        );
    const removeInside = Effect.fnUntraced(function* (
      directory: string,
      keep: (name: string) => boolean,
    ) {
      const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      for (const name of names) if (!keep(name)) yield* remove(path.join(directory, name));
    });
    yield* removeInside(userDataPath, (name) => KEPT_PROFILE_FILES.has(name));
    yield* remove(path.join(baseDir, "workspaces", "memory"));
    yield* removeInside(path.join(baseDir, "caches"), (name) => name === "worktree-checkouts");
    // The dev runner has its own files open here.
    yield* removeInside(
      stateDir,
      (name) => name === MARKER_FILE_NAME || name.startsWith("dev-runner"),
    );
    // Last, so a launch cut short clears again, and never after there is new data.
    yield* fs.remove(marker, { force: true });
  },
  (effect) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not clear local data", { error: error.message }),
      ),
    ),
);
