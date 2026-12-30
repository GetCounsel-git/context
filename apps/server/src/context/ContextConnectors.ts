/**
 * Desktop only: which apps (Gmail, Slack, ...) are connected to the account the main chat runs on,
 * Claude or ChatGPT. Neither is given a prompt, so a check costs no usage, but Claude does open
 * every connector.
 * Run it from setup, when the user asks or to suggest an app, never as a background health check.
 */
import type { McpServerStatus, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  ContextConnectorService,
  ContextConnectorsInput,
  ContextConnectorsResult,
  ContextConnectorStatus,
} from "@t3tools/contracts/contextConnectors";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { chatGptConnectorName, CONTEXT_SETUP_APPS } from "@t3tools/shared/contextConnectorPages";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import { buildClaudeCapabilitiesProbeQueryOptions } from "../provider/ClaudeProvider.ts";
import { resolveCodexLaunchArgs } from "../provider/codexLaunchArgs.ts";
import { makeCodexAppServerHelper } from "../provider/CodexProvider.ts";
import {
  codexHomeLaunchArgs,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "../provider/Drivers/CodexHomeLayout.ts";
import { resolveClaudeSdkExecutablePath } from "../provider/Drivers/ClaudeExecutable.ts";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "../provider/Drivers/ClaudeHome.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";
import { CLAUDE_PRIMARY_INSTANCE_ID, ContextUsageFallback } from "./ContextUsageFallback.ts";

/** Claude puts this before the names of the account's connectors. */
const NAME_PREFIX = "claude.ai ";
/** The connectors worth waiting for. Any other the user added may be slow without mattering here. */
const AWAITED_NAMES = new Set(
  Object.values(CONTEXT_SETUP_APPS.claude).map(({ connector }) => `${NAME_PREFIX}${connector}`),
);

const CHECK_TIMEOUT = "40 seconds";
const POLL_INTERVAL = "250 millis";
// Claude loads the list after it starts, so no rows at first says nothing about the account.
const LIST_WAIT_MS = 8_000;
const CONNECT_WAIT_MS = 15_000;

const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const decodeSettingsEnv = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ env: Schema.Record(Schema.String, Schema.String) })),
);

class ContextConnectorsCheckError extends Schema.TaggedError<ContextConnectorsCheckError>()(
  "ContextConnectorsCheckError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The provider did not report its connectors.";
  }
}

const only = (state: Exclude<ContextConnectorsResult["state"], "listed">) =>
  ({ state }) satisfies ContextConnectorsResult;

const connectorStatus = ({ status }: McpServerStatus): ContextConnectorStatus => {
  if (status === "needs-auth") return "not_connected";
  return status === "connected" ? "connected" : "unknown";
};

const isUsableConnectorProvider = (provider: ServerProvider) =>
  provider.enabled &&
  (provider.driver === "claudeAgent" || provider.driver === "codex") &&
  (provider.auth.status === "authenticated" ||
    (provider.installed &&
      provider.status === "ready" &&
      provider.auth.status !== "unauthenticated"));

export class ContextConnectors extends Context.Service<
  ContextConnectors,
  {
    /** Whose apps the main chat uses, or null for a provider that has none. */
    readonly service: (
      input: ContextConnectorsInput,
    ) => Effect.Effect<ContextConnectorService | null>;
    readonly check: (input: ContextConnectorsInput) => Effect.Effect<ContextConnectorsResult>;
  }
>()("t3/context/ContextConnectors") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;

  const usageFallback = yield* Effect.serviceOption(ContextUsageFallback);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const codex = yield* makeCodexAppServerHelper();
  /** Single-flight map so concurrent checks for the same provider instance share one probe. */
  const inFlight = new Map<string, Deferred.Deferred<ContextConnectorsResult>>();

  const instances = serverSettings.getSettings.pipe(Effect.map(deriveProviderInstanceConfigMap));

  /** The provider whose apps apply: the main chat's own when connectable, else a signed-in Claude or ChatGPT. */
  const mainInstance = Effect.fn("ContextConnectors.mainInstance")(function* ({
    instanceId,
  }: ContextConnectorsInput) {
    let targetId = instanceId;
    if (Option.isSome(usageFallback)) {
      const status = yield* usageFallback.value
        .coordinatorStatus({
          latestRunFailedUsageLimit: false,
          latestUsageLimitResetAt: null,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (status?.active && (targetId === undefined || status.effective?.instanceId === targetId)) {
        targetId = status.preferred?.instanceId ?? targetId;
      } else if (targetId === undefined) {
        const preferred = yield* usageFallback.value.getCoordinatorPreferred;
        targetId = preferred?.instanceId;
      }
    }
    const configured = yield* instances;
    const resolvedId = targetId ?? CLAUDE_PRIMARY_INSTANCE_ID;
    const primary = configured[resolvedId];
    if (Option.isSome(providerRegistry)) {
      const providers = yield* providerRegistry.value.getProviders.pipe(
        Effect.orElseSucceed(() => []),
      );
      const primaryProvider = providers.find((provider) => provider.instanceId === resolvedId);
      const primaryUsable =
        primary !== undefined &&
        serviceOf(primary) !== null &&
        resolveProviderInstanceEnabled(primary) &&
        (primaryProvider === undefined || isUsableConnectorProvider(primaryProvider));
      if (primaryUsable) {
        return { instanceId: resolvedId, instance: primary };
      }
      const fallback = (["claudeAgent", "codex"] as const).flatMap((driver) =>
        providers
          .filter((provider) => {
            const config = configured[provider.instanceId];
            return (
              provider.driver === driver &&
              isUsableConnectorProvider(provider) &&
              config !== undefined &&
              resolveProviderInstanceEnabled(config)
            );
          })
          .toSorted((a, b) =>
            a.instanceId === driver
              ? -1
              : b.instanceId === driver
                ? 1
                : a.instanceId.localeCompare(b.instanceId),
          ),
      )[0];
      if (fallback !== undefined) {
        return { instanceId: fallback.instanceId, instance: configured[fallback.instanceId] };
      }
    }
    return { instanceId: resolvedId, instance: primary };
  });

  const serviceOf = (
    instance: ProviderInstanceConfig | undefined,
  ): ContextConnectorService | null =>
    instance?.driver === "claudeAgent" ? "claude" : instance?.driver === "codex" ? "chatgpt" : null;

  const askChatGpt = Effect.fn("ContextConnectors.askChatGpt")(function* (
    instance: ProviderInstanceConfig,
  ) {
    if (!resolveProviderInstanceEnabled(instance)) return only("unsupported");
    const config = yield* decodeCodexSettings(instance.config ?? {});
    // The same home and sign-in that Codex threads run with.
    const environment = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(instance.environment, yield* HostProcess.Environment),
    );
    const layout = yield* resolveCodexHomeLayout(
      !config.homePath.trim() && environment.CODEX_HOME?.trim()
        ? { ...config, homePath: environment.CODEX_HOME }
        : config,
    );
    return yield* codex.withClient(
      {
        binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
        homePath: layout.effectiveHomePath,
        launchArgs: resolveCodexLaunchArgs(
          codexHomeLaunchArgs(path, layout, config.launchArgs),
          environment,
        ),
        environment: withCodexSqliteHome(layout, environment),
      },
      ({ client }) =>
        Effect.gen(function* () {
          const { account } = yield* client.request("account/read", {});
          if (!account) return only("signed_out");
          if (account.type !== "chatgpt") return only("no_account");
          const { apps } = yield* client.request("app/installed", { forceRefresh: true });
          return {
            state: "listed",
            listed: apps.map(({ id, runtimeName, enabled, callable }) => ({
              name: chatGptConnectorName(id) ?? runtimeName ?? id,
              // One turned off in Codex is on the account already, so connecting it changes nothing.
              status: !enabled ? "unknown" : callable ? "connected" : "not_connected",
            })),
            account: { email: account.email ?? null, organization: null },
          } satisfies ContextConnectorsResult;
        }),
    );
  });

  const askClaude = Effect.fn("ContextConnectors.askClaude")(function* (
    instance: ProviderInstanceConfig,
  ) {
    if (!resolveProviderInstanceEnabled(instance)) {
      return only("unsupported");
    }
    const config = yield* decodeClaudeSettings(instance.config ?? {});
    // A folder of its own, so no project's settings or connector choices apply.
    const cwd = path.join(providerStatusCacheDir, "claude-connectors");
    yield* fileSystem.makeDirectory(cwd, { recursive: true });
    const processEnvironment = yield* makeClaudeEnvironment(
      config,
      yield* mergeClaudeProcessEnvironment(
        { ...config, enabled: true },
        instance.environment,
        process.env,
      ),
    );
    // Settings files stay unloaded to keep the user's own MCP servers and plugins from starting,
    // but their env can hold the proxy or API key that chats run with.
    const settingsEnv = yield* fileSystem
      .readFileString(
        path.join(yield* resolveClaudeHomePath(config, processEnvironment), "settings.json"),
      )
      .pipe(
        Effect.flatMap(decodeSettingsEnv),
        Effect.map((settings) => settings.env),
        Effect.orElseSucceed(() => ({})),
      );
    const environment: NodeJS.ProcessEnv = { ...processEnvironment, ...settingsEnv };
    const executablePath = yield* resolveClaudeSdkExecutablePath(
      expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      environment,
    );
    const platform = yield* HostProcess.Platform;
    const abortController = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    );
    // Strict MCP config hides account connectors too, so it is left out.
    const { strictMcpConfig: _, ...options } = buildClaudeCapabilitiesProbeQueryOptions({
      executablePath,
      abortController,
      environment,
      cwd,
      managedMcpConfig: false,
      spawnVia:
        platform === "win32"
          ? "launcher-thread"
          : platform === "linux"
            ? LaunchedChild.makeLaunch(spawner)
            : undefined,
    });
    const { query } = yield* Effect.tryPromise({
      try: () => import("@anthropic-ai/claude-agent-sdk"),
      catch: (cause) => new ContextConnectorsCheckError({ cause }),
    });
    const claude = yield* Effect.try({
      try: () =>
        query({
          // oxlint-disable-next-line require-yield -- never yields, so no prompt reaches the API
          prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
            await new Promise<void>((resolve) =>
              abortController.signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          })(),
          options: {
            ...options,
            settingSources: [],
            env: {
              ...options.env,
              ENABLE_CLAUDEAI_MCP_SERVERS: environment.ENABLE_CLAUDEAI_MCP_SERVERS,
            },
          },
        }),
      catch: (cause) => new ContextConnectorsCheckError({ cause }),
    });
    const { account } = yield* Effect.tryPromise({
      try: () => claude.initializationResult(),
      catch: (cause) => new ContextConnectorsCheckError({ cause }),
    });
    if (!account?.email && !account?.subscriptionType) {
      const hasCredentials = [account?.tokenSource, account?.apiKeySource].some(
        (source) => source !== undefined && source !== "none",
      );
      const otherCloud = account?.apiProvider !== undefined && account.apiProvider !== "firstParty";
      return only(hasCredentials || otherCloud ? "no_account" : "signed_out");
    }

    const checkedAccount = {
      email: account.email ?? null,
      organization: account.organization ?? null,
    };
    const startedAt = yield* Clock.currentTimeMillis;
    while (true) {
      const rows = (yield* Effect.tryPromise({
        try: () => claude.mcpServerStatus(),
        catch: (cause) => new ContextConnectorsCheckError({ cause }),
      })).filter((row) => row.scope === "claudeai");
      const waited = (yield* Clock.currentTimeMillis) - startedAt;
      const waiting =
        rows.length === 0
          ? waited < LIST_WAIT_MS
          : waited < CONNECT_WAIT_MS &&
            rows.some((row) => row.status === "pending" && AWAITED_NAMES.has(row.name));
      if (!waiting) {
        if (rows.length === 0) return { ...only("empty"), account: checkedAccount };
        return {
          state: "listed",
          listed: rows.map((row) => ({
            name: row.name.startsWith(NAME_PREFIX) ? row.name.slice(NAME_PREFIX.length) : row.name,
            status: connectorStatus(row),
          })),
          account: checkedAccount,
        } satisfies ContextConnectorsResult;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

  const service = (input: ContextConnectorsInput) =>
    mainInstance(input).pipe(
      Effect.map(({ instance }) => serviceOf(instance)),
      Effect.orElseSucceed(() => null),
    );

  const check = (input: ContextConnectorsInput): Effect.Effect<ContextConnectorsResult> =>
    IS_LOCAL_CONTEXT_MODE
      ? Effect.gen(function* () {
          const { instanceId: key, instance } = yield* mainInstance(input);
          const checked = serviceOf(instance);
          if (instance === undefined || checked === null) return only("unsupported");
          const existing = inFlight.get(key);
          if (existing !== undefined) {
            return yield* Deferred.await(existing);
          }
          const deferred = Deferred.makeUnsafe<ContextConnectorsResult>();
          inFlight.set(key, deferred);
          const answer = Effect.gen(function* () {
            return checked === "claude" ? yield* askClaude(instance) : yield* askChatGpt(instance);
          }).pipe(
            Effect.scoped,
            Effect.timeout(CHECK_TIMEOUT),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not check the account's connectors", { cause }).pipe(
                Effect.as(only("failed")),
              ),
            ),
            Effect.map((result) => ({ ...result, service: checked })),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.tap((result) => Deferred.succeed(deferred, result)),
            Effect.onInterrupt(() =>
              Deferred.succeed(deferred, { ...only("failed"), service: checked }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                if (inFlight.get(key) === deferred) inFlight.delete(key);
              }),
            ),
          );
          yield* Effect.forkDetach(answer);
          return yield* Deferred.await(deferred);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not find the main chat's provider", { cause }).pipe(
              Effect.as(only("failed")),
            ),
          ),
        )
      : Effect.succeed(only("unsupported"));

  return ContextConnectors.of({ service, check });
});

export const layer = Layer.effect(ContextConnectors, make);
