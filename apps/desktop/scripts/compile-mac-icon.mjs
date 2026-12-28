// Compiles an Icon Composer project into the Assets.car that gives macOS 26 the light, dark and
// tinted app icon. Older versions of macOS use the .icns instead.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Name of the project without `.icon`. The app's Info.plist names it in CFBundleIconName. */
export const MAC_ICON_NAME = "app-icon";

export function compileMacIcon(projectPath, assetsCarPath) {
  const output = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "context-mac-icon-"));
  try {
    const result = NodeChildProcess.spawnSync(
      "xcrun",
      [
        "actool",
        projectPath,
        "--compile",
        output,
        "--output-partial-info-plist",
        NodePath.join(output, "partial.plist"),
        "--app-icon",
        MAC_ICON_NAME,
        "--platform",
        "macosx",
        "--target-device",
        "mac",
        "--minimum-deployment-target",
        "26.0",
        "--output-format",
        "human-readable-text",
        "--errors",
      ],
      { encoding: "utf8" },
    );
    const compiled = NodePath.join(output, "Assets.car");
    if (result.status !== 0 || !NodeFS.existsSync(compiled)) {
      const details = [result.error?.message, result.stdout, result.stderr].filter(Boolean);
      throw new Error(`Compiling ${projectPath} needs Xcode 26 or newer.\n${details.join("\n")}`);
    }
    NodeFS.copyFileSync(compiled, assetsCarPath);
  } finally {
    NodeFS.rmSync(output, { recursive: true, force: true });
  }
}

if (import.meta.main) compileMacIcon(process.argv[2], process.argv[3]);
