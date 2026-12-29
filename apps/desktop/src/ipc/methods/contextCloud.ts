import { ContextCloudRequest, ContextCloudResult } from "@t3tools/contracts/contextCloud";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import {
  cancelCloudSignIn,
  forgetCloudAccess,
  runCloudAuth,
  type CloudSession,
} from "../../app/ContextCloudAuth.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

const StoredSession = Schema.fromJsonString(
  Schema.Struct({
    email: Schema.String,
    refreshToken: Schema.String,
    organizationId: Schema.optionalKey(Schema.String),
  }),
);

const encodeSession = Schema.encodeEffect(StoredSession);
const decodeSession = Schema.decodeEffect(StoredSession);

const sessionPath = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  return path.join(environment.stateDir, "context-cloud-session.bin");
});

/** Encrypted with the system keychain; without it nothing is kept. */
const saveSession = Effect.fn("desktop.contextCloud.saveSession")(function* (
  session: CloudSession,
) {
  const storage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fileSystem = yield* FileSystem.FileSystem;
  const encoded = yield* encodeSession(session);
  yield* fileSystem.writeFile(yield* sessionPath, yield* storage.encryptString(encoded));
});

const loadSession = Effect.gen(function* () {
  const storage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fileSystem = yield* FileSystem.FileSystem;
  const bytes = yield* fileSystem.readFile(yield* sessionPath);
  return yield* decodeSession(yield* storage.decryptString(bytes));
}).pipe(Effect.option, Effect.map(Option.getOrNull));

const clearSession = Effect.gen(function* () {
  forgetCloudAccess();
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.remove(yield* sessionPath, { force: true });
});

const readStatus = Effect.map(loadSession, (session) =>
  session === null
    ? { type: "signedOut" as const }
    : { type: "signedIn" as const, email: session.email },
);

export const contextCloud = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONTEXT_CLOUD_CHANNEL,
  payload: ContextCloudRequest,
  result: ContextCloudResult,
  handler: Effect.fn("desktop.ipc.contextCloud")(function* (request) {
    if (request.type === "status") return yield* readStatus;
    if (request.type === "cancel" || request.type === "signOut") {
      cancelCloudSignIn();
      if (request.type === "signOut") yield* clearSession;
      return yield* readStatus;
    }
    const shell = yield* ElectronShell.ElectronShell;
    const windows = yield* ElectronWindow.ElectronWindow;
    const context = yield* Effect.context<
      | DesktopEnvironment.DesktopEnvironment
      | ElectronSafeStorage.ElectronSafeStorage
      | ElectronShell.ElectronShell
      | FileSystem.FileSystem
      | Path.Path
    >();
    const runPromise = Effect.runPromiseWith(context);
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const result = yield* Effect.promise(() =>
      runCloudAuth(
        {
          // Points a development build at another Counsel server.
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- a development override with no setting of its own
          apiUrl: process.env.CONTEXT_CLOUD_API_URL,
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- the same override for WorkOS
          workosUrl: process.env.CONTEXT_CLOUD_WORKOS_URL,
          loadSession: () => runPromise(loadSession),
          clearSession: () => runPromise(clearSession),
          openExternal: (url) => runPromise(shell.openExternal(url)),
          saveDownload: async (name, bytes) => {
            // The name came over the network: only its last part, and no hidden file.
            const safe = name.split(/[/\\]/).at(-1)?.replace(/^\.+/, "") || "file";
            const dot = safe.lastIndexOf(".");
            const [stem, extension] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
            const folder = Electron.app.getPath("downloads");
            for (let n = 0; n < 100; n += 1) {
              const target = path.join(folder, n === 0 ? safe : `${stem} (${n})${extension}`);
              if (await runPromise(fileSystem.exists(target))) continue;
              await runPromise(fileSystem.writeFile(target, bytes, { flag: "wx" }));
              Electron.shell.showItemInFolder(target);
              return;
            }
            throw new Error("Too many files with that name");
          },
          onOpenUrl: (listener) => {
            const handle = (event: { preventDefault: () => void }, url: string) => {
              event.preventDefault();
              listener(url);
            };
            Electron.app.on("open-url", handle);
            return () => void Electron.app.off("open-url", handle);
          },
          saveSession: (session) => runPromise(saveSession(session)),
        },
        request,
      ),
    );
    if (request.type === "provider" && result.type !== "failed") {
      const window = yield* windows.currentMainOrFirst;
      if (Option.isSome(window)) yield* windows.reveal(window.value);
    }
    return result;
  }),
});
