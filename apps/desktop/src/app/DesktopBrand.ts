/**
 * Centralized desktop app flavor & identity constants for Context Desktop.
 * Keeps Electron packaging, Chromium userData, home directory, protocol scheme,
 * and embedded server defaults cleanly isolated from upstream T3 Code installs.
 */
export const DESKTOP_BRAND = {
  baseName: "Context",
  productName: "Context",
  appId: "com.contextsystems.mac",
  devAppId: "com.contextsystems.mac.dev",
  defaultHomeDirName: ".context",
  userDataDirName: "context-desktop",
  devUserDataDirName: "context-desktop-dev",
  protocolScheme: "context",
  devProtocolScheme: "context-dev",
  linuxDesktopEntryName: "co.getcounsel.Context.desktop",
  devLinuxDesktopEntryName: "co.getcounsel.Context.Development.desktop",
  defaultContextMode: "local" as const,
  trayTooltip: "Context",
  skipLegacyT3UserDataImport: true,
  skipGlobalT3CliInstall: true,
} as const;
