const SERVER_AUTH_ENV_KEYS = [
  "CONTEXT_LOCAL_TOKEN",
  "T3CODE_DEV_AUTH_TOKEN",
  "T3CODE_BITBUCKET_ACCESS_TOKEN",
  "T3CODE_BITBUCKET_API_TOKEN",
  "T3CODE_OTLP_HEADERS",
  "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
] as const;

const SERVER_AUTH_ENV_KEY_SET: ReadonlySet<string> = new Set(SERVER_AUTH_ENV_KEYS);

export function isServerAuthEnvKey(name: string): boolean {
  return SERVER_AUTH_ENV_KEY_SET.has(name.toUpperCase());
}

/**
 * Strips host-only server authentication secrets from an environment before passing it to child
 * processes. Removed keys stay as `undefined` so spawns with `extendEnv: true` drop them instead
 * of copying them back from `process.env`.
 */
export function stripServerAuthEnv<V = string>(
  env: Readonly<Record<string, V | undefined>>,
): Record<string, V | undefined> {
  let scrubbed: Record<string, V | undefined> | undefined;
  for (const key of Object.keys(env)) {
    if (!isServerAuthEnvKey(key) || env[key] === undefined) continue;
    scrubbed ??= { ...env };
    scrubbed[key] = undefined;
  }
  return scrubbed ?? env;
}

/**
 * Returns a copy of `env` with `undefined` values and host-only server auth secrets omitted.
 * Used for APIs such as `worker_threads.Worker` that stringify `undefined` values instead of
 * omitting them.
 */
export function omitServerAuthEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isServerAuthEnvKey(key)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

/**
 * Returns an overlay unsetting any host-only server auth secrets present in `hostEnv`, or
 * `undefined` when none are set. Used for spawns that extend `process.env` without starting from it.
 */
export function serverAuthEnvUnsetOverlay(
  hostEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv | undefined {
  let overlay: NodeJS.ProcessEnv | undefined;
  for (const key of Object.keys(hostEnv)) {
    if (!isServerAuthEnvKey(key) || hostEnv[key] === undefined) continue;
    overlay ??= {};
    overlay[key] = undefined;
  }
  return overlay;
}
