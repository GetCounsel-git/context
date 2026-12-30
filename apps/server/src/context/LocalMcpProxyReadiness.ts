import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { resolveManagedLocalProxyServers } from "./ContextHostConfig.ts";
import { IS_HOSTED_CONTEXT_MODE } from "./ContextMode.ts";

export interface ServerSettingsReader {
  readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;
}

export interface LocalMcpEndpoint {
  readonly origin: string;
  readonly url: string;
  readonly serverNames: ReadonlyArray<string>;
}

export interface LocalMcpWaitResult {
  readonly ready: boolean;
  readonly waitedMs: number;
  readonly unreachable: ReadonlyArray<string>;
}

export interface LocalMcpWaitOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly phase?: string;
  readonly fetchImpl?: typeof fetch;
  /** Override split-mode legacy bridgeProxy origin detection (null disables the extra 3776 check). */
  readonly legacySplitBridgeOrigin?: string | null;
  /** Override detection of whether this host runs the managed Context sidecar when settings lack entries. */
  readonly hasManagedSidecar?: boolean;
}

/**
 * Covers even worst-case slow serial provider probes on an older `context-updater.sh` (~21–26s
 * nominal settle plus serial 16s Claude / 5s provider timeouts) before the old updater starts
 * `context-helper`/`context-sidecar`, while leaving HTTP command readiness unblocked.
 */
export const STARTUP_LOCAL_MCP_WAIT_TIMEOUT_MS = 90_000;
/**
 * Per-attempt wait when preparing a provider session that requires the managed local MCP proxy.
 * If still unreachable after this window, `prepareMcpSession` fails retryably so `EffectWorker`
 * retries across attempts instead of launching a tool-less worker.
 */
export const SESSION_LOCAL_MCP_WAIT_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_TOOLS_PROXY_PORT = 3774;
const DEFAULT_BRIDGE_PROXY_ORIGIN = "http://127.0.0.1:3776";
const HELPER_UNIT_PATH = "/etc/systemd/system/context-helper.service";
const SIDECAR_INSTALL_MARKER = "/opt/context/context-sidecar/package.json";

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function parseLoopbackHttpUrl(rawUrl: string): URL | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return isLoopbackHostname(parsed.hostname) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function isManagedContextMcpServer(name: string, settings?: ServerSettings): boolean {
  return resolveManagedLocalProxyServers(settings).has(name);
}

/** True when `settings.mcpServers` defines at least one Context-managed server (even if disabled). */
export function hasManagedContextMcpConfigured(settings: ServerSettings): boolean {
  const managed = resolveManagedLocalProxyServers(settings);
  if (managed.size === 0) return false;
  return Object.keys(settings.mcpServers).some((name) => managed.has(name));
}

export function collectManagedLocalMcpEndpointsFromServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
  settings?: ServerSettings,
): ReadonlyArray<LocalMcpEndpoint> {
  const managed = resolveManagedLocalProxyServers(settings);
  if (managed.size === 0) return [];
  const byOrigin = new Map<string, { url: string; serverNames: Array<string> }>();
  for (const server of servers) {
    if (!managed.has(server.name)) continue;
    if (server.transport.type !== "http") continue;
    const parsed = parseLoopbackHttpUrl(server.transport.url);
    if (parsed === undefined) continue;
    const existing = byOrigin.get(parsed.origin);
    if (existing !== undefined) {
      if (!existing.serverNames.includes(server.name)) {
        existing.serverNames.push(server.name);
      }
      continue;
    }
    byOrigin.set(parsed.origin, {
      url: parsed.toString(),
      serverNames: [server.name],
    });
  }
  return [...byOrigin.entries()].map(([origin, entry]) => ({
    origin,
    url: entry.url,
    serverNames: entry.serverNames,
  }));
}

const toolsProxyPortConfig = Config.String("CONTEXT_TOOLS_PROXY_PORT").pipe(Config.option);

const readConfiguredToolsProxyPort = Effect.fn("Context.readConfiguredToolsProxyPort")(
  function* () {
    const raw = yield* toolsProxyPortConfig;
    return Option.flatMap(raw, (value) => {
      const trimmed = value.trim();
      return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
    });
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

function defaultManagedToolsProxyEndpoint(
  configuredPort: Option.Option<string>,
  settings?: ServerSettings,
): LocalMcpEndpoint {
  const rawPort = Number(Option.getOrElse(configuredPort, () => String(DEFAULT_TOOLS_PROXY_PORT)));
  const port =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : DEFAULT_TOOLS_PROXY_PORT;
  const origin = `http://127.0.0.1:${port}`;
  const managed = [...resolveManagedLocalProxyServers(settings)];
  return {
    origin,
    url: `${origin}/tools-mcp`,
    serverNames: managed,
  };
}

const detectManagedSidecar = Effect.fn("Context.detectManagedSidecar")(function* (
  configuredPort: Option.Option<string>,
) {
  if (!IS_HOSTED_CONTEXT_MODE) return false;
  if (Option.isSome(configuredPort)) return true;
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  if (fs === undefined) return false;
  return yield* fs.exists(SIDECAR_INSTALL_MARKER).pipe(Effect.orElseSucceed(() => false));
});

/**
 * On a split-mode host running an older pre-`/healthz` sidecar, `toolsProxy` (3774) answers
 * `405` on `GET /tools-mcp` locally even while `bridgeProxy` (3776) is still down. Inspect the
 * installed helper unit to find the loopback bridge forwarder origin so both listeners are checked.
 */
const detectLegacySplitBridgeOrigin = Effect.gen(function* () {
  if (!IS_HOSTED_CONTEXT_MODE) return null;
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  if (fs === undefined) return null;
  const hasHelperUnit = yield* fs.exists(HELPER_UNIT_PATH).pipe(Effect.orElseSucceed(() => false));
  if (!hasHelperUnit) return null;
  const unitText = yield* fs.readFileString(HELPER_UNIT_PATH).pipe(Effect.orElseSucceed(() => ""));
  const match = /^Environment=CONTEXT_BRIDGE_PROXY_URL=(\S+)$/m.exec(unitText);
  const parsed = match?.[1] ? parseLoopbackHttpUrl(match[1]) : undefined;
  return parsed?.origin ?? DEFAULT_BRIDGE_PROXY_ORIGIN;
});

export function collectManagedLocalMcpEndpoints(
  settings: ServerSettings,
): ReadonlyArray<LocalMcpEndpoint> {
  const managed = resolveManagedLocalProxyServers(settings);
  if (managed.size === 0) return [];
  const servers: Array<ResolvedMcpServer> = Object.entries(settings.mcpServers)
    .filter(([name, server]) => server.enabled && managed.has(name))
    .map(([name, server]) => ({ name, transport: server.transport }));
  return collectManagedLocalMcpEndpointsFromServers(servers, settings);
}

async function probeBridgeOrigin(
  bridgeOrigin: string,
  signal: AbortSignal,
  probeTimeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const healthzRes = await fetchImpl(`${bridgeOrigin}/healthz`, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
  });
  await healthzRes.body?.cancel();
  if (healthzRes.status === 200) return true;
  if (healthzRes.status !== 404) return false;
  const mcpRes = await fetchImpl(`${bridgeOrigin}/mcp`, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
  });
  await mcpRes.body?.cancel();
  return mcpRes.status === 405;
}

const probeLocalMcpEndpoint = (
  endpoint: LocalMcpEndpoint,
  options: {
    readonly probeTimeoutMs: number;
    readonly fetchImpl: typeof fetch;
    readonly legacySplitBridgeOrigin: string | null;
  },
): Effect.Effect<boolean> =>
  Effect.tryPromise({
    try: async (signal): Promise<boolean> => {
      const healthzResponse = await options.fetchImpl(`${endpoint.origin}/healthz`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(options.probeTimeoutMs)]),
      });
      await healthzResponse.body?.cancel();
      if (healthzResponse.status === 200) {
        return true;
      }
      if (healthzResponse.status !== 404) {
        return false;
      }
      // Pre-`/healthz` sidecar release: `GET /tools-mcp` or `GET /mcp` returns exact `405` once
      // the listener is bound. In split mode, also verify `bridgeProxy` (3776) so half-up proxy
      // chains cannot pass readiness.
      const fallbackResponse = await options.fetchImpl(endpoint.url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(options.probeTimeoutMs)]),
      });
      await fallbackResponse.body?.cancel();
      if (fallbackResponse.status !== 405) {
        return false;
      }
      if (
        options.legacySplitBridgeOrigin !== null &&
        options.legacySplitBridgeOrigin !== endpoint.origin
      ) {
        return await probeBridgeOrigin(
          options.legacySplitBridgeOrigin,
          signal,
          options.probeTimeoutMs,
          options.fetchImpl,
        );
      }
      return true;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));

export const waitForLocalMcpEndpoints = Effect.fn("Context.waitForLocalMcpEndpoints")(function* (
  endpoints: ReadonlyArray<LocalMcpEndpoint>,
  options: LocalMcpWaitOptions = {},
): Effect.fn.Return<LocalMcpWaitResult> {
  if (endpoints.length === 0) {
    return { ready: true, waitedMs: 0, unreachable: [] };
  }
  const timeoutMs = Math.max(0, options.timeoutMs ?? STARTUP_LOCAL_MCP_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const probeTimeoutMs = Math.max(100, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const phase = options.phase ?? "startup";
  const fetchImpl = options.fetchImpl ?? fetch;
  const legacySplitBridgeOrigin =
    options.legacySplitBridgeOrigin !== undefined
      ? options.legacySplitBridgeOrigin
      : yield* detectLegacySplitBridgeOrigin;

  const startedAt = yield* Clock.currentTimeMillis;
  const deadline = startedAt + timeoutMs;
  let pending = [...endpoints];
  let waited = false;

  while (pending.length > 0) {
    const results = yield* Effect.forEach(
      pending,
      (endpoint) =>
        probeLocalMcpEndpoint(endpoint, {
          probeTimeoutMs,
          fetchImpl,
          legacySplitBridgeOrigin,
        }).pipe(Effect.map((ready) => ({ endpoint, ready }))),
      { concurrency: "unbounded" },
    );
    pending = results.filter(({ ready }) => !ready).map(({ endpoint }) => endpoint);
    if (pending.length === 0) {
      break;
    }

    const now = yield* Clock.currentTimeMillis;
    if (!waited) {
      waited = true;
      yield* Effect.logInfo("Waiting for managed local MCP proxy endpoints before continuing", {
        phase,
        timeoutMs,
        endpoints: pending.map((endpoint) => ({
          origin: endpoint.origin,
          servers: endpoint.serverNames,
        })),
      });
    }
    const remainingMs = deadline - now;
    if (remainingMs <= 0) {
      const waitedMs = (yield* Clock.currentTimeMillis) - startedAt;
      const unreachable = pending.map((endpoint) => endpoint.origin);
      yield* Effect.logWarning("Timed out waiting for managed local MCP proxy endpoints", {
        phase,
        waitedMs,
        unreachable,
      });
      return { ready: false, waitedMs, unreachable };
    }
    yield* Effect.sleep(Duration.millis(Math.min(pollIntervalMs, remainingMs)));
  }

  const waitedMs = (yield* Clock.currentTimeMillis) - startedAt;
  if (waited) {
    yield* Effect.logInfo("Managed local MCP proxy endpoints are ready", {
      phase,
      waitedMs,
      endpoints: endpoints.map((endpoint) => endpoint.origin),
    });
  }
  return { ready: true, waitedMs, unreachable: [] };
});

export const isManagedSidecarHost = Effect.fn("Context.isManagedSidecarHost")(function* () {
  const configuredPort = yield* readConfiguredToolsProxyPort();
  return yield* detectManagedSidecar(configuredPort);
});

export const waitForConfiguredLocalMcpProxies = Effect.fn(
  "Context.waitForConfiguredLocalMcpProxies",
)(function* (
  serverSettings: ServerSettingsReader,
  options: LocalMcpWaitOptions = {},
): Effect.fn.Return<LocalMcpWaitResult> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? STARTUP_LOCAL_MCP_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const phase = options.phase ?? "startup";
  const configuredPort = yield* readConfiguredToolsProxyPort();
  const hasManagedSidecar =
    options.hasManagedSidecar !== undefined
      ? options.hasManagedSidecar
      : yield* detectManagedSidecar(configuredPort);

  const startedAt = yield* Clock.currentTimeMillis;
  const deadline = startedAt + timeoutMs;
  let waitedForSettings = false;
  let loggedSettingsError = false;
  let lastSettings: ServerSettings | undefined;
  let endpoints: ReadonlyArray<LocalMcpEndpoint> = [];

  while (true) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.catch((cause) =>
        (loggedSettingsError
          ? Effect.void
          : Effect.logWarning("Failed to read settings while checking local MCP proxy readiness", {
              phase,
              cause,
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  loggedSettingsError = true;
                }),
              ),
            )
        ).pipe(Effect.as(undefined)),
      ),
    );
    if (settings !== undefined) {
      lastSettings = settings;
      if (hasManagedContextMcpConfigured(settings)) {
        endpoints = collectManagedLocalMcpEndpoints(settings);
        break;
      }
      if (!hasManagedSidecar) {
        return { ready: true, waitedMs: 0, unreachable: [] };
      }
    } else if (!hasManagedSidecar) {
      return { ready: false, waitedMs: 0, unreachable: [] };
    }

    // On a managed host during cold boot, settings.json may still be empty or reloading while
    // context-helper runs bootstrapWorkspace. Wait until the managed entries are loaded instead of
    // releasing recovery with an empty MCP configuration.
    const remainingMs = deadline - (yield* Clock.currentTimeMillis);
    if (remainingMs <= 0) {
      const fallback = defaultManagedToolsProxyEndpoint(configuredPort, lastSettings);
      const waitedMs = (yield* Clock.currentTimeMillis) - startedAt;
      yield* Effect.logWarning(
        "Timed out waiting for managed Context MCP settings to load before startup recovery",
        { phase, waitedMs, expectedOrigin: fallback.origin },
      );
      return { ready: false, waitedMs, unreachable: [fallback.origin] };
    }
    if (!waitedForSettings) {
      waitedForSettings = true;
      yield* Effect.logInfo("Waiting for managed Context MCP settings before startup recovery", {
        phase,
        timeoutMs,
      });
    }
    yield* Effect.sleep(Duration.millis(Math.min(pollIntervalMs, remainingMs)));
  }

  const remainingMs = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
  const proxyResult = yield* waitForLocalMcpEndpoints(endpoints, {
    ...options,
    timeoutMs: remainingMs,
  });
  return {
    ...proxyResult,
    waitedMs: (yield* Clock.currentTimeMillis) - startedAt,
  };
});
