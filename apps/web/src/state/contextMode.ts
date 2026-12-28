import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom, primaryServerConfigAtom } from "./server";

export function isContextModeConfig(config: ServerConfig | null | undefined): boolean {
  return config?.environment.capabilities.contextMode === true;
}

export const isContextModeAtom = Atom.make((get): boolean => {
  if (isContextModeConfig(get(primaryServerConfigAtom))) return true;
  for (const config of get(environmentServerConfigsAtom).values()) {
    if (isContextModeConfig(config)) return true;
  }
  return false;
}).pipe(Atom.withLabel("web-is-context-mode"));

export function readIsContextMode(environmentId?: EnvironmentId | null): boolean {
  if (environmentId != null) {
    const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    if (config !== undefined) return isContextModeConfig(config);
  }
  return appAtomRegistry.get(isContextModeAtom);
}

export function useIsContextMode(environmentId?: EnvironmentId | null): boolean {
  const anyContextMode = useAtomValue(isContextModeAtom);
  const environmentConfigs = useAtomValue(environmentServerConfigsAtom);
  if (environmentId != null) {
    const config = environmentConfigs.get(environmentId);
    if (config !== undefined) return isContextModeConfig(config);
  }
  return anyContextMode;
}
