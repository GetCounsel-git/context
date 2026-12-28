import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import { DESKTOP_BRAND } from "./DesktopBrand.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

export type DesktopTrayServices =
  | DesktopAssets.DesktopAssets
  | DesktopEnvironment.DesktopEnvironment
  | DesktopWindow.DesktopWindow
  | ElectronApp.ElectronApp;

/**
 * Menu Bar (macOS) / System Tray (Windows) persistence so closing the last window keeps
 * the embedded Context server and local schedules running in the background.
 *
 * @effect-expect-leaking DesktopAssets | DesktopEnvironment | DesktopWindow | ElectronApp
 */
export class DesktopTray extends Context.Service<
  DesktopTray,
  {
    readonly initialize: Effect.Effect<boolean, never, Scope.Scope | DesktopTrayServices>;
    readonly isActive: Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/app/DesktopTray") {}

class DesktopTrayInitError extends Schema.TaggedError<DesktopTrayInitError>()(
  "DesktopTrayInitError",
  { cause: Schema.Defect() },
) {}

const { logInfo, logWarning } = makeComponentLogger("desktop-tray");

const make = Effect.gen(function* () {
  const activeRef = yield* Ref.make(false);

  const initialize: DesktopTray["Service"]["initialize"] = Effect.gen(function* () {
    const assets = yield* DesktopAssets.DesktopAssets;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const electronApp = yield* ElectronApp.ElectronApp;

    // Linux desktop environments vary widely on AppIndicator availability; keep normal quit there.
    if (environment.platform !== "darwin" && environment.platform !== "win32") {
      return false;
    }

    const preferredTrayAsset =
      environment.platform === "darwin" ? "context-trayTemplate.png" : "context-tray.png";
    const trayIconPath = yield* assets
      .resolveResourcePath(preferredTrayAsset)
      .pipe(Effect.orElseSucceed(() => Option.none<string>()));
    const fallbackIconPaths = yield* assets.iconPaths;
    const resolvedPath = Option.orElse(trayIconPath, () => fallbackIconPaths.png);
    if (Option.isNone(resolvedPath)) {
      yield* logWarning("context tray icon missing; skipping tray persistence");
      return false;
    }

    const context = yield* Effect.context<DesktopTrayServices>();
    const runEffect = Effect.runPromiseWith(context);
    const runAction = (
      label: string,
      effect: Effect.Effect<unknown, unknown, DesktopTrayServices>,
    ) => {
      void runEffect(effect).catch((cause) => {
        void runEffect(logWarning(`context tray action failed: ${label}`, { cause })).catch(
          () => {},
        );
      });
    };

    const created = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const baseImage = Electron.nativeImage.createFromPath(resolvedPath.value);
          const isMacTemplate =
            environment.platform === "darwin" &&
            resolvedPath.value.endsWith("context-trayTemplate.png");
          const icon =
            baseImage.isEmpty() || isMacTemplate
              ? baseImage
              : baseImage.resize({
                  width: environment.platform === "darwin" ? 18 : 16,
                  height: environment.platform === "darwin" ? 18 : 16,
                  quality: "best",
                });
          if (isMacTemplate && !icon.isEmpty()) {
            icon.setTemplateImage(true);
          }
          const tray = new Electron.Tray(icon);
          try {
            tray.setToolTip(DESKTOP_BRAND.trayTooltip);

            const buildMenu = () => {
              const loginSettings = Electron.app.getLoginItemSettings();
              return Electron.Menu.buildFromTemplate([
                {
                  label: `Open ${DESKTOP_BRAND.productName}`,
                  click: () => runAction("activate", desktopWindow.activate),
                },
                { type: "separator" },
                {
                  label: "Launch at Login",
                  type: "checkbox",
                  checked: loginSettings.openAtLogin,
                  click: (menuItem) => {
                    try {
                      Electron.app.setLoginItemSettings({ openAtLogin: menuItem.checked });
                      tray.setContextMenu(buildMenu());
                    } catch (cause) {
                      void runEffect(
                        logWarning("failed to update Launch at Login setting", { cause }),
                      ).catch(() => {});
                    }
                  },
                },
                { type: "separator" },
                {
                  label: `Quit ${DESKTOP_BRAND.productName}`,
                  click: () => runAction("quit", electronApp.quit),
                },
              ]);
            };

            tray.setContextMenu(buildMenu());
            // On macOS, setContextMenu handles clicks natively; binding click on win32 activates directly.
            if (environment.platform === "win32") {
              tray.on("click", () => runAction("activate", desktopWindow.activate));
            }
            return tray;
          } catch (error) {
            if (!tray.isDestroyed()) {
              tray.destroy();
            }
            throw error;
          }
        },
        catch: (cause) => new DesktopTrayInitError({ cause }),
      }),
      (tray) =>
        Effect.sync(() => {
          if (!tray.isDestroyed()) {
            tray.destroy();
          }
        }).pipe(Effect.andThen(Ref.set(activeRef, false))),
    ).pipe(
      Effect.tap(() => Ref.set(activeRef, true)),
      Effect.tap(() => logInfo("context tray initialized", { platform: environment.platform })),
      Effect.as(true),
      Effect.catch((cause) =>
        logWarning("failed to initialize context tray; falling back to window-quit", {
          cause,
        }).pipe(Effect.as(false)),
      ),
    );

    return created;
  });

  return DesktopTray.of({
    initialize,
    isActive: Ref.get(activeRef),
  });
});

export const layer = Layer.effect(DesktopTray, make);
