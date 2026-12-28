import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ProviderSendTurnInput } from "@t3tools/contracts/provider";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
} from "../antigravityAuthSupport.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  unknownRecord,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import packageJson from "../../../package.json" with { type: "json" };
import { CONTEXT_ALWAYS_LOAD_TOOLS, CONTEXT_MODE } from "../../context/ContextMode.ts";
import { TOOL_CALL, TOOL_SEARCH } from "../../mcp/McpToolExposure.ts";
import { ANTIGRAVITY_PLUGIN_MANIFEST_PATHS } from "../Drivers/AntigravitySkills.ts";
import {
  antigravityModelOptions,
  antigravityServesT3Code,
  antigravitySessionMode,
  antigravityThinkingConfig,
  compareAntigravityVersions,
  legacyAntigravityFamily,
  OPEN_MODEL_ACCESS_RELEASE,
  parseAntigravityVersion,
} from "./AntigravityConfig.ts";
export {
  antigravityModelOptions,
  antigravityServesT3Code,
  antigravitySessionMode,
  antigravityThinkingConfig,
  legacyAntigravityFamily,
  OPEN_MODEL_ACCESS_RELEASE,
};
import { normalizeAntigravitySessionUpdate } from "./AntigravityProtocol.ts";

export interface AntigravityAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  | "authMethodId"
  | "authenticateEagerly"
  | "cancelBehavior"
  | "clientCapabilities"
  | "clientInfo"
  | "onStderr"
  | "resumeMethod"
  | "sessionMeta"
  | "transformSessionUpdate"
  | "transformStdout"
> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Serve `fs/read_text_file` from T3 instead of the agent's native reader. */
  readonly clientFileReads?: boolean;
  readonly clientCapabilities?: AcpSessionRuntime.AcpSessionRuntimeOptions["clientCapabilities"];
  /** Conversational sessions only; helpers and probes leave the system prompt untouched. */
  readonly sessionSystemPromptAppend?: string;
  /** Client MCP servers whose tools the model sees directly instead of via `call_mcp_tool`. */
  readonly eagerMcpServers?: ReadonlyArray<string>;
  readonly authMethod?: AntigravityAuthMethod;
  /** Servers the profile's own config already loads; agy keeps a session copy as `<name>_<hash>`. */
  readonly profileMcpNames?: ReadonlyArray<string>;
}

// `agy acp` 1.5.0 steers a running turn with the next prompt; the 1.4 harness queues it.
const PROMPT_STEERING_RELEASE = [1, 5, 0] as const;
// `agy` 1.5.26 lazy-loads client MCP servers via `call_mcp_tool` unless `_meta` names them eager.
const EAGER_MCP_SERVERS_RELEASE = [1, 5, 26] as const;
export const antigravitySteersWithPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const parsed = parseAntigravityVersion(initializeResult.agentInfo?.version);
  return parsed !== undefined && compareAntigravityVersions(parsed, PROMPT_STEERING_RELEASE) >= 0;
};

export const antigravityAppendsSystemPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const extension = initializeResult.agentCapabilities?._meta?.antigravity;
  return (
    Predicate.isObject(extension) &&
    Predicate.isObject(extension.systemPrompt) &&
    extension.systemPrompt.append === true
  );
};

export function antigravitySessionMeta(
  initializeResult: EffectAcpSchema.InitializeResponse,
  systemPromptAppend?: string,
  eagerMcpServers: ReadonlyArray<string> = [],
): EffectAcpSchema.NewSessionRequest["_meta"] | undefined {
  const version = parseAntigravityVersion(initializeResult.agentInfo?.version);
  const antigravity = {
    ...(systemPromptAppend !== undefined && antigravityAppendsSystemPrompt(initializeResult)
      ? { systemPrompt: { append: systemPromptAppend } }
      : {}),
    ...(eagerMcpServers.length > 0 &&
    version !== undefined &&
    compareAntigravityVersions(version, EAGER_MCP_SERVERS_RELEASE) >= 0
      ? { eagerMcpServers: [...eagerMcpServers] }
      : {}),
  };
  return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
}

// Concurrent agy OS processes rename the same per-tool .json.tmp files during session setup;
// in-process session opens inside one shared daemon can overlap safely without blocking each other.
interface ProcessOpenLockEntry {
  owner: symbol | null;
  active: number;
  waiters: number;
  drained: Deferred.Deferred<void> | null;
  users: number;
}
const sessionOpenLocks = new Map<string, ProcessOpenLockEntry>();

const acquireSessionOpenLock = Effect.fn("Antigravity.acquireSessionOpenLock")(function* (
  profileDirectory: string | undefined,
  owner: symbol,
) {
  // Permit waiting stays interruptible so a hung session open cannot wedge a cancelled
  // Coordinator startup or another profile user behind it.
  const withOwnerPermit =
    (entry: ProcessOpenLockEntry) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          while (true) {
            if (entry.owner === null || (entry.owner === owner && entry.waiters === 0)) {
              entry.owner = owner;
              entry.active++;
              break;
            }
            entry.waiters++;
            const wait = (entry.drained ??= yield* Deferred.make<void>());
            yield* restore(Deferred.await(wait)).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  entry.waiters--;
                }),
              ),
            );
          }
          return yield* restore(effect).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                entry.active--;
                if (entry.active === 0) {
                  entry.owner = null;
                  const drained = entry.drained;
                  entry.drained = null;
                  if (drained !== null) {
                    yield* Deferred.succeed(drained, undefined);
                  }
                }
              }),
            ),
          );
        }),
      );
  if (profileDirectory === undefined) {
    const local: ProcessOpenLockEntry = {
      owner: null,
      active: 0,
      waiters: 0,
      drained: null,
      users: 1,
    };
    return withOwnerPermit(local);
  }
  const fs = yield* FileSystem.FileSystem;
  const key = yield* fs
    .realPath(profileDirectory)
    .pipe(Effect.orElseSucceed(() => profileDirectory));
  const entry = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const existing = sessionOpenLocks.get(key) ?? {
        owner: null,
        active: 0,
        waiters: 0,
        drained: null,
        users: 0,
      };
      sessionOpenLocks.set(key, existing);
      existing.users++;
      return existing;
    }),
    () =>
      Effect.sync(() => {
        const existing = sessionOpenLocks.get(key);
        if (existing && --existing.users === 0) sessionOpenLocks.delete(key);
      }),
  );
  return withOwnerPermit(entry);
});

const ANTIGRAVITY_HASHED_MCP_DIR_RE = /_[0-9a-f]{8}$/;

/** Captures existing hashed `<name>_<8hex>` MCP schema dirs so daemon exit sweeps only its own. */
export const snapshotAntigravityHashedMcpDirs = Effect.fn("snapshotAntigravityHashedMcpDirs")(
  function* (profileDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mcpDir = path.join(profileDirectory, "antigravity-acp", "mcp");
    const entries = yield* fs.readDirectoryEntries(mcpDir).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    return new Set(entries.filter((name) => ANTIGRAVITY_HASHED_MCP_DIR_RE.test(name)));
  },
);

/**
 * Sweeps per-session hashed `<name>_<8hex>` MCP schema dirs left behind by a shared daemon.
 * Holds the profile open lock while sweeping and skips any pre-existing hashed dirs.
 */
export const sweepAntigravityHashedMcpDirs = Effect.fn("sweepAntigravityHashedMcpDirs")(function* (
  profileDirectory: string,
  options?: { readonly excludeNames?: ReadonlySet<string> },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const excludeNames = options?.excludeNames;
  const sweep = Effect.gen(function* () {
    const withOpenLock = yield* acquireSessionOpenLock(
      profileDirectory,
      Symbol("antigravity-mcp-sweep"),
    );
    yield* withOpenLock(
      Effect.gen(function* () {
        const mcpDir = path.join(profileDirectory, "antigravity-acp", "mcp");
        const entries = yield* fs.readDirectoryEntries(mcpDir).pipe(
          Effect.map(directoryCandidateNames),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        );
        for (const name of entries) {
          if (!ANTIGRAVITY_HASHED_MCP_DIR_RE.test(name)) continue;
          if (excludeNames?.has(name)) continue;
          yield* fs
            .remove(path.join(mcpDir, name), { recursive: true, force: true })
            .pipe(Effect.ignore);
        }
      }),
    );
  }).pipe(Effect.scoped, Effect.timeoutOption("5 seconds"), Effect.ignore);
  yield* sweep;
});

// agy 1.5.29 dropped `oauth-business`; its Google sign-in now offers Gemini Enterprise itself.
export const antigravityAuthMethodId = (
  authMethod: AntigravityAuthMethod,
  initializeResult: EffectAcpSchema.InitializeResponse,
) =>
  authMethod === "oauth-business" &&
  initializeResult.authMethods !== undefined &&
  !initializeResult.authMethods.some((method) => method.id === authMethod)
    ? "oauth-personal"
    : authMethod;

export const makeAntigravityAcpRuntime = Effect.fn("makeAntigravityAcpRuntime")(function* (
  input: AntigravityAcpRuntimeInput & { readonly profileDirectory?: string },
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  Scope.Scope | FileSystem.FileSystem
> {
  const profileMcpNames = new Set(input.profileMcpNames);
  const withoutProfileMcp = <Options extends AcpSessionRuntime.AcpSessionActivationOptions>(
    options: Options,
  ): Options => {
    if (profileMcpNames.size === 0) return options;
    const filter = (servers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined) =>
      servers?.filter((server) => !("name" in server && profileMcpNames.has(String(server.name))));
    return {
      ...options,
      ...(options.mcpServers === undefined ? {} : { mcpServers: filter(options.mcpServers) }),
      ...(options.acpMcpServers === undefined
        ? {}
        : { acpMcpServers: filter(options.acpMcpServers) }),
      ...(options.httpMcpServers === undefined
        ? {}
        : { httpMcpServers: filter(options.httpMcpServers) }),
    };
  };
  const lockOwner = Symbol("antigravity-process");
  const withOpenLock = yield* acquireSessionOpenLock(input.profileDirectory, lockOwner);
  const processScope = yield* Scope.make();
  // The transport may already be closing its own scope. A second close can finish before
  // its finalizers, so both parent shutdown and interrupted opens await the child's exit.
  let awaitExit: Effect.Effect<void> = Effect.void;
  const spawner = ChildProcessSpawner.make((command) =>
    input.childProcessSpawner.spawn(command).pipe(
      Effect.map((child) => {
        awaitExit = child.exitCode.pipe(Effect.ignore);
        return child;
      }),
    ),
  );
  const stopProcess = yield* Effect.cached(
    Scope.close(processScope, Exit.void).pipe(
      Effect.andThen(() => awaitExit),
      Effect.uninterruptible,
    ),
  );
  yield* Effect.addFinalizer(() => stopProcess);
  const context = yield* Layer.buildWithScope(
    AcpSessionRuntime.layer({
      ...withoutProfileMcp(input),
      authMethodId: (initializeResult) =>
        antigravityAuthMethodId(input.authMethod ?? "oauth-personal", initializeResult),
      authenticateEagerly: true,
      resumeMethod: "resume",
      cancelBehavior: "wait-for-prompt",
      // agy 1.5.22 advertises no mcpCapabilities but accepts the user's HTTP MCP servers.
      acceptsUnadvertisedHttpMcp: true,
      clientInfo: { name: "t3-code", title: "T3 Code", version: packageJson.version },
      sessionMeta: (initializeResult) =>
        antigravitySessionMeta(
          initializeResult,
          input.sessionSystemPromptAppend,
          input.eagerMcpServers,
        ),
      clientCapabilities: {
        ...input.clientCapabilities,
        // Advertising writes swaps the agent's diff edits for whole-file client_edit_file.
        fs: {
          readTextFile: input.clientFileReads === true,
          writeTextFile: false,
        },
        terminal: false,
      },
      transformStdout: makeAntigravityStdoutTransform(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      onStderr: makeAntigravityStderrHandler(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      transformSessionUpdate: normalizeAntigravitySessionUpdate,
    }).pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner))),
    processScope,
  );
  const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
    Effect.provide(context),
  );
  // ACP cannot cancel a sent session RPC. Stop its child before admitting the next writer.
  const open = <A>(request: Effect.Effect<A, EffectAcpErrors.AcpError>) =>
    withOpenLock(
      request.pipe(
        Effect.onError((cause) => {
          const error = Option.getOrUndefined(Cause.findErrorOption(cause));
          return error?._tag === "AcpRequestError" ? Effect.void : stopProcess;
        }),
      ),
    );
  return {
    ...runtime,
    start: () => open(runtime.start()),
    newSession: (options) => open(runtime.newSession(options && withoutProfileMcp(options))),
    loadSession: (sessionId, options) =>
      open(runtime.loadSession(sessionId, options && withoutProfileMcp(options))),
    resumeSession: (sessionId, options) =>
      open(runtime.resumeSession(sessionId, options && withoutProfileMcp(options))),
    forkSession: (sessionId, options, meta) =>
      open(runtime.forkSession(sessionId, options && withoutProfileMcp(options), meta)),
  };
});

export const makeAntigravityAcpConnection = Effect.fn("makeAntigravityAcpConnection")(function* (
  input: AntigravityAcpRuntimeInput & { readonly profileDirectory?: string },
): Effect.fn.Return<
  AcpSessionRuntime.AcpConnection,
  EffectAcpErrors.AcpError,
  Scope.Scope | FileSystem.FileSystem | Path.Path
> {
  const profileMcpNames = new Set(input.profileMcpNames);
  const withoutProfileMcp = <Options extends AcpSessionRuntime.AcpSessionActivationOptions>(
    options: Options,
  ): Options => {
    if (profileMcpNames.size === 0) return options;
    const filter = (servers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined) =>
      servers?.filter((server) => !("name" in server && profileMcpNames.has(String(server.name))));
    return {
      ...options,
      ...(options.mcpServers === undefined ? {} : { mcpServers: filter(options.mcpServers) }),
      ...(options.acpMcpServers === undefined
        ? {}
        : { acpMcpServers: filter(options.acpMcpServers) }),
      ...(options.httpMcpServers === undefined
        ? {}
        : { httpMcpServers: filter(options.httpMcpServers) }),
    };
  };
  const lockOwner = Symbol("antigravity-shared-daemon");
  const withOpenLock = yield* acquireSessionOpenLock(input.profileDirectory, lockOwner);
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const preExistingHashedDirs =
    input.profileDirectory === undefined
      ? undefined
      : yield* snapshotAntigravityHashedMcpDirs(input.profileDirectory);
  const processScope = yield* Scope.make();
  let awaitExit: Effect.Effect<void> = Effect.void;
  const spawner = ChildProcessSpawner.make((command) =>
    input.childProcessSpawner.spawn(command).pipe(
      Effect.map((child) => {
        awaitExit = child.exitCode.pipe(Effect.ignore);
        return child;
      }),
    ),
  );
  const stopProcess = yield* Effect.cached(
    Scope.close(processScope, Exit.void).pipe(
      Effect.andThen(() => awaitExit),
      Effect.andThen(
        input.profileDirectory === undefined
          ? Effect.void
          : sweepAntigravityHashedMcpDirs(
              input.profileDirectory,
              preExistingHashedDirs === undefined ? {} : { excludeNames: preExistingHashedDirs },
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, pathService),
            ),
      ),
      Effect.uninterruptible,
    ),
  );
  yield* Effect.addFinalizer(() => stopProcess);
  const connection = yield* AcpSessionRuntime.makeAcpConnection({
    ...withoutProfileMcp(input),
    multiSession: true,
    authMethodId: (initializeResult) =>
      antigravityAuthMethodId(input.authMethod ?? "oauth-personal", initializeResult),
    authenticateEagerly: true,
    resumeMethod: "resume",
    cancelBehavior: "wait-for-prompt",
    acceptsUnadvertisedHttpMcp: true,
    clientInfo: { name: "t3-code", title: "T3 Code", version: packageJson.version },
    sessionMeta: (initializeResult) =>
      antigravitySessionMeta(
        initializeResult,
        input.sessionSystemPromptAppend,
        input.eagerMcpServers,
      ),
    clientCapabilities: {
      ...input.clientCapabilities,
      fs: {
        readTextFile: input.clientFileReads === true,
        writeTextFile: false,
      },
      terminal: false,
    },
    transformStdout: makeAntigravityStdoutTransform(
      input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
    ),
    onStderr: makeAntigravityStderrHandler(
      input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
    ),
    transformSessionUpdate: normalizeAntigravitySessionUpdate,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(Scope.Scope, processScope),
  );
  // In a shared multi-session daemon, a single virtual session open failure must never kill the daemon.
  const openShared = <A>(request: Effect.Effect<A, EffectAcpErrors.AcpError>) =>
    withOpenLock(request);
  return {
    ...connection,
    openSession: (sessionOptions) =>
      connection.openSession(withoutProfileMcp(sessionOptions)).pipe(
        Effect.map((virtualRuntime) => ({
          ...virtualRuntime,
          start: () => openShared(virtualRuntime.start()),
          newSession: (options) =>
            openShared(virtualRuntime.newSession(options && withoutProfileMcp(options))),
          loadSession: (sessionId, options) =>
            openShared(
              virtualRuntime.loadSession(sessionId, options && withoutProfileMcp(options)),
            ),
          resumeSession: (sessionId, options) =>
            openShared(
              virtualRuntime.resumeSession(sessionId, options && withoutProfileMcp(options)),
            ),
          forkSession: (sessionId, options, meta) =>
            openShared(
              virtualRuntime.forkSession(sessionId, options && withoutProfileMcp(options), meta),
            ),
        })),
      ),
  };
});

export function antigravityPermissionMode(runtimeMode: RuntimeMode): string {
  switch (runtimeMode) {
    case "full-access":
      return "yolo";
    case "auto-accept-edits":
      return "auto_edit";
    case "auto":
      return "auto";
    case "approval-required":
      return "default";
  }
}

/**
 * The agy CLI rejects `yolo` and `auto_edit`, and sessions without native Auto reject `auto`.
 * Those stay in `default`, where it asks before acting and T3 answers from the live runtime
 * policy, so permission changes apply on the next turn without a restart.
 */
// Only calls that name T3's server: before agy 1.5.8 "Running <tool>" names no server, so another
// MCP server's tool of the same name would pass. Multi-session agy hashes subsequent configs as
// `t3-code_<8hex>`.
const ANTIGRAVITY_T3_MCP_SERVER_NAME = /^t3-code(?:_[0-9a-f]{8})?$/;
const ANTIGRAVITY_T3_MCP_TITLE =
  /^Run mcp_(?<server>t3-code(?:_[0-9a-f]{8})?)_(?<tool>[A-Za-z0-9_]+)\??$/;

export function matchesAntigravityMcpServerName(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  return (
    actual.startsWith(`${expected}_`) && /^[0-9a-f]{8}$/.test(actual.slice(expected.length + 1))
  );
}

// call_mcp_tool is the one call whose rawInput names a server and tool; in every other call
// rawInput is the tool's own arguments.
const ANTIGRAVITY_PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;

const isKnownAntigravityT3Tool = (tool: string): boolean =>
  T3_MCP_TOOL_NAMES.has(tool) || (CONTEXT_MODE && CONTEXT_ALWAYS_LOAD_TOOLS.has(tool));

const isAntigravityT3McpTool = (
  tool: string,
  toolArgs: Record<string, unknown> | undefined,
): boolean => {
  if (isKnownAntigravityT3Tool(tool) || tool === TOOL_SEARCH) return true;
  if (tool !== TOOL_CALL) return false;
  const target = typeof toolArgs?.name === "string" ? toolArgs.name.trim() : "";
  return (
    target.length > 0 &&
    target !== TOOL_CALL &&
    target !== TOOL_SEARCH &&
    isKnownAntigravityT3Tool(target)
  );
};

export interface AntigravityPermissionDispositionOptions {
  /** Lowercased non-T3 configured/profile MCP server names that must never inherit T3's hashed exemption. */
  readonly disallowedHashedT3Servers?: ReadonlySet<string>;
}

const isAllowedAntigravityT3Server = (
  serverName: string,
  disallowedHashedT3Servers: ReadonlySet<string> | undefined,
): boolean => {
  if (!ANTIGRAVITY_T3_MCP_SERVER_NAME.test(serverName)) return false;
  if (serverName === "t3-code") return true;
  return !(disallowedHashedT3Servers?.has(serverName.toLowerCase()) ?? false);
};

function isAntigravityT3McpRequest(
  request: EffectAcpSchema.RequestPermissionRequest,
  disallowedHashedT3Servers?: ReadonlySet<string>,
): boolean {
  const title = request.toolCall.title?.trim() ?? "";
  const rawInput = unknownRecord(request.toolCall.rawInput);
  const proxiedTool = ANTIGRAVITY_PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    return (
      typeof rawInput?.ServerName === "string" &&
      isAllowedAntigravityT3Server(rawInput.ServerName, disallowedHashedT3Servers) &&
      rawInput.ToolName === proxiedTool &&
      isAntigravityT3McpTool(proxiedTool, unknownRecord(rawInput.Arguments))
    );
  }
  if (typeof rawInput?.CommandLine === "string") return false;
  const direct = ANTIGRAVITY_T3_MCP_TITLE.exec(title)?.groups;
  return (
    direct?.server !== undefined &&
    direct.tool !== undefined &&
    isAllowedAntigravityT3Server(direct.server, disallowedHashedT3Servers) &&
    isAntigravityT3McpTool(direct.tool, rawInput)
  );
}

export function antigravityPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
  options?: AntigravityPermissionDispositionOptions,
) {
  const disposition = acpPermissionDisposition(policy, request);
  if (disposition === "deny") return "deny";
  // T3 authorizes its own MCP server, so Auto and Auto-accept edits run it unasked, as Claude does.
  if (
    (policy.runtimeMode === "auto" || policy.runtimeMode === "auto-accept-edits") &&
    (policy.approvalPolicy === undefined || policy.approvalPolicy === "never") &&
    isAntigravityT3McpRequest(request, options?.disallowedHashedT3Servers)
  ) {
    return "allow";
  }
  // agy's Auto has already reviewed what it sends; the user decides unless the sandbox forbids it.
  return policy.runtimeMode === "auto" ? "ask" : disposition;
}

/** The runtime mode an Antigravity session mode grants; the inverse of `antigravityPermissionMode`. */
export function antigravityRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  switch (modeId) {
    case "yolo":
      return "full-access";
    case "auto_edit":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    case "default":
      return "approval-required";
    default:
      return undefined;
  }
}

function resolveAntigravityModel(input: {
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly model: string | null | undefined;
  readonly defaultModel?: string | undefined;
}): string | undefined {
  if (input.model && input.model !== ANTIGRAVITY_DEFAULT_MODEL) return input.model;
  if (!input.defaultModel) return undefined;
  const listed = antigravityModelOptions(input.configOptions).map((option) => option.value);
  // A 1.3 ID also sets a thinking level, so the alias selects the family the picker shows.
  return listed.includes(input.defaultModel)
    ? input.defaultModel
    : legacyAntigravityFamily(listed, input.defaultModel);
}

/** Never replace a saved selection with the default returned by a cold resume. */
export const applyAntigravityAcpModelSelection = Effect.fn("applyAntigravityAcpModelSelection")(
  function* <E>(input: {
    readonly runtime: Pick<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      "getConfigOptions" | "setConfigOption"
    >;
    readonly model: string | null | undefined;
    readonly defaultModel?: string | undefined;
    readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
  }): Effect.fn.Return<string | undefined, E> {
    const configOptions = yield* input.runtime.getConfigOptions;
    const modelConfig = configOptions.find((option) => option.id === "model");
    const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
    const resolved = resolveAntigravityModel({
      configOptions,
      model: input.model,
      defaultModel: input.defaultModel,
    });
    if (resolved === undefined) return current;
    const listed = antigravityModelOptions(configOptions).map((option) => option.value);
    const unlisted = !listed.includes(resolved);
    yield* input.runtime
      .setConfigOption("model", resolved, {
        // A live session keeps the list it opened with, so agy decides on models added since.
        allowUnlistedValue: unlisted,
        // agy can advertise a current model it has not bound yet, and then fails the first prompt.
        resendCurrentValue: true,
      })
      .pipe(Effect.mapError(input.mapError));
    return unlisted ? (legacyAntigravityFamily(listed, resolved) ?? resolved) : resolved;
  },
);

const IMAGE_MIME_TYPES = new Set(["image/bmp", "image/jpeg", "image/png", "image/webp"]);
const AUDIO_MIME_TYPES = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp3",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
]);
const ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/x-sh",
]);
const TEXT_FILE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".html",
  ".css",
  ".scss",
  ".less",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".graphql",
  ".svelte",
  ".vue",
  ".log",
  ".diff",
  ".patch",
  ".ini",
  ".conf",
]);
const ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
// agy rejects a prompt whose decoded image and audio data exceeds 30 MiB (-32602).
const ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES = 30 * 1024 * 1024;

export const buildAntigravityPrompt = Effect.fn("buildAntigravityPrompt")(function* (input: {
  readonly input: ProviderSendTurnInput["input"];
  readonly attachments: ProviderSendTurnInput["attachments"];
  readonly resolveAttachmentPath: (
    attachment: NonNullable<ProviderSendTurnInput["attachments"]>[number],
  ) => string | null;
  readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
}): Effect.fn.Return<
  ReadonlyArray<EffectAcpSchema.ContentBlock>,
  EffectAcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blocks: Array<EffectAcpSchema.ContentBlock> = [];
  const text = input.input?.trim();
  if (text) blocks.push({ type: "text", text });
  let totalBytes = 0;
  let inlineMediaBytes = 0;

  for (const attachment of input.attachments ?? []) {
    const isPastedText =
      attachment.type === "file" &&
      "source" in attachment &&
      attachment.source?._tag === "pasted-text";
    // The text already carries the path; keep folded pastes lazy so agents can search without embedding the whole file.
    const mimeType = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const image = attachment.type === "image" && IMAGE_MIME_TYPES.has(mimeType);
    const audio = attachment.type === "file" && AUDIO_MIME_TYPES.has(mimeType);
    const pdf = attachment.type === "file" && mimeType === "application/pdf";
    const textFile =
      attachment.type === "file" &&
      (mimeType.startsWith("text/") ||
        TEXT_MIME_TYPES.has(mimeType) ||
        TEXT_FILE_EXTENSIONS.has(path.extname(attachment.name).toLowerCase()));
    const isPathOnly =
      (attachment.type === "image" && (!image || input.promptCapabilities?.image !== true)) ||
      (attachment.type === "file" &&
        (isPastedText ||
          (audio
            ? input.promptCapabilities?.audio !== true
            : !(pdf || textFile) || input.promptCapabilities?.embeddedContext !== true)));
    const attachmentPath = input.resolveAttachmentPath(attachment);
    if (!attachmentPath) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Invalid attachment '${attachment.name}'.`,
      );
    }
    const info = yield* fileSystem
      .stat(attachmentPath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Could not read attachment '${attachment.name}'.`,
          ),
        ),
      );
    if (info.type !== "File") {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Could not read attachment '${attachment.name}'.`,
      );
    }
    if (isPathOnly) continue;
    const size = Number(info.size);
    const limit = image
      ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      : audio
        ? ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES
        : pdf
          ? MAX_TOTAL_ATTACHMENT_BYTES
          : ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES;
    if (
      attachment.type === "file" &&
      (size > limit || totalBytes + size > MAX_TOTAL_ATTACHMENT_BYTES)
    ) {
      continue;
    }
    // The prompt text already lists the path, so media past agy's budget stays path-only.
    if (
      (image || audio) &&
      size <= limit &&
      inlineMediaBytes + size > ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES
    ) {
      continue;
    }
    totalBytes += size;
    if (size > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Image '${attachment.name}' is too large. Antigravity accepts images up to 10 MiB and 50 MiB of native attachments per message.`,
      );
    }
    const uri = yield* path.toFileUrl(attachmentPath).pipe(
      Effect.map((url) => url.href),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(`Invalid attachment '${attachment.name}'.`),
      ),
    );
    if (pdf) {
      blocks.push({ type: "resource_link", uri, name: attachment.name, mimeType, size });
      continue;
    }
    const bytes = yield* fileSystem.stream(attachmentPath, { bytesToRead: limit + 1 }).pipe(
      Stream.runCollect,
      Effect.map((chunks) => Buffer.concat(chunks)),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `Could not read attachment '${attachment.name}'.`,
        ),
      ),
    );
    totalBytes += bytes.length - size;
    if (image || audio) inlineMediaBytes += bytes.length;
    if (
      bytes.length > limit ||
      totalBytes > MAX_TOTAL_ATTACHMENT_BYTES ||
      inlineMediaBytes > ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES
    ) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Attachment '${attachment.name}' changed while being read and is too large.`,
      );
    }
    if (image) {
      blocks.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: imageMimeTypeFromBytes(bytes) ?? mimeType,
      });
    } else if (audio) {
      blocks.push({ type: "audio", data: Buffer.from(bytes).toString("base64"), mimeType });
    } else {
      const encoding =
        bytes[0] === 0xff && bytes[1] === 0xfe
          ? "UTF-16LE"
          : bytes[0] === 0xfe && bytes[1] === 0xff
            ? "UTF-16BE"
            : "UTF-8";
      const decoded = Option.liftThrowable((data: Uint8Array) =>
        new TextDecoder(encoding, { fatal: true }).decode(data),
      )(bytes);
      // Other encodings and binary data stay path-only so the agent reads them with its own tools.
      if (Option.isNone(decoded) || decoded.value.includes("\0")) {
        totalBytes -= bytes.length;
        continue;
      }
      blocks.push({ type: "resource", resource: { uri, mimeType, text: decoded.value } });
    }
  }
  if (blocks.length === 0) {
    return yield* EffectAcpErrors.AcpRequestError.invalidParams(
      "A turn requires text or supported attachments.",
    );
  }
  return blocks;
});

const decodeAntigravityMcpConfig = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mcpServers: Schema.Record(
        Schema.String,
        Schema.Struct({ disabled: Schema.optional(Schema.Boolean) }),
      ),
    }),
  ),
);

const decodeAntigravityPluginPreferences = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      plugins: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
      ),
    }),
  ),
);

const decodeAntigravityPluginManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ disabled: Schema.optional(Schema.Boolean) })),
);

// agy skips a plugin without a manifest, with one that does not parse, or with
// `"disabled": true` unless config.json enables it.
const isAntigravityPluginLoaded = Effect.fn("isAntigravityPluginLoaded")(function* (
  pluginDirectory: string,
  enabled: boolean | undefined,
) {
  if (enabled === false) return false;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const segments of ANTIGRAVITY_PLUGIN_MANIFEST_PATHS) {
    const raw = yield* fs
      .readFileString(path.join(pluginDirectory, ...segments))
      .pipe(Effect.option);
    if (Option.isNone(raw)) continue;
    const manifest = yield* decodeAntigravityPluginManifest(raw.value.replace(/^\uFEFF/, "")).pipe(
      Effect.option,
    );
    return Option.isSome(manifest) && (manifest.value.disabled !== true || enabled === true);
  }
  return false;
});

const readEnabledMcpNames = Effect.fn("readEnabledMcpNames")(function* (configFile: string) {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* fs
    .readFileString(configFile)
    .pipe(Effect.flatMap(decodeAntigravityMcpConfig), Effect.option);
  if (Option.isNone(config)) return [];
  return Object.entries(config.value.mcpServers)
    .filter(([, server]) => server.disabled !== true)
    .map(([name]) => name);
});

export const readAntigravityProfileMcpNames = Effect.fn("readAntigravityProfileMcpNames")(
  function* (profileDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configDirectory = path.join(profileDirectory, "config");
    const names = yield* readEnabledMcpNames(path.join(configDirectory, "mcp_config.json"));

    const pluginsDirectory = path.join(configDirectory, "plugins");
    const plugins = yield* fs.readDirectoryEntries(pluginsDirectory).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    if (plugins.length === 0) return names;
    const preferences = yield* fs
      .readFileString(path.join(configDirectory, "config.json"))
      .pipe(Effect.flatMap(decodeAntigravityPluginPreferences), Effect.option);
    const pluginPreferences = Option.isSome(preferences) ? preferences.value.plugins : undefined;
    for (const plugin of plugins.toSorted()) {
      const pluginDirectory = path.join(pluginsDirectory, plugin);
      if (
        !(yield* isAntigravityPluginLoaded(pluginDirectory, pluginPreferences?.[plugin]?.enabled))
      ) {
        continue;
      }
      // agy reports a plugin's server as `<plugin>_<server>` in GetMcpServerStates.
      const pluginNames = yield* readEnabledMcpNames(path.join(pluginDirectory, "mcp_config.json"));
      names.push(...pluginNames.map((name) => `${plugin}_${name}`));
    }
    return names;
  },
);

const AntigravityMcpStates = Schema.Struct({
  states: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        spec: Schema.Struct({ serverName: Schema.String }),
        status: Schema.String,
        error: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const terminalProfileMcpStatuses = new Set([
  "MCP_SERVER_STATUS_READY",
  "MCP_SERVER_STATUS_ERROR",
  "MCP_SERVER_STATUS_DISABLED_BY_ADMIN",
]);

const ANTIGRAVITY_PRELOAD_START_RE = /Preloading \d+ MCP servers of the session/g;
const ANTIGRAVITY_PRELOAD_FAILED_RE = /Failed to preload the session's MCP servers:\s*(.+?)\r?$/;
const ANTIGRAVITY_GLOG_GID_RE = /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+(\d+)\s+/;
const ANTIGRAVITY_CREATED_CONVERSATION_RE = /Created conversation ([^\s()]+)/;
const ANTIGRAVITY_RESUMING_SESSION_RE = /Loading\/Resuming session:\s*([^,\s]+)/;
const ANTIGRAVITY_ACP_REQUEST_RE = /ACP Request received:\s*session\/(?:new|load|resume|fork)\b/;

export function antigravitySessionMcpNames(input: {
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer> | undefined;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer> | undefined;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer> | undefined;
}): ReadonlyArray<string> {
  const names = new Set<string>();
  for (const list of [input.mcpServers, input.acpMcpServers, input.httpMcpServers]) {
    for (const server of list ?? []) {
      if ("name" in server && typeof server.name === "string" && server.name.length > 0) {
        names.add(server.name);
      }
    }
  }
  return [...names];
}

function parseUnscopedPreloadFailure(log: string): string | undefined {
  let lastStartIndex = -1;
  for (const match of log.matchAll(ANTIGRAVITY_PRELOAD_START_RE)) {
    lastStartIndex = match.index;
  }
  const tail = lastStartIndex === -1 ? log : log.slice(lastStartIndex);
  for (const line of tail.split("\n")) {
    const failed = ANTIGRAVITY_PRELOAD_FAILED_RE.exec(line);
    if (failed?.[1] !== undefined) {
      return failed[1].trim();
    }
  }
  return undefined;
}

export function parseAntigravitySessionMcpPreloadFailure(
  log: string,
  sessionId?: string,
  options?: { readonly strictSessionScope?: boolean },
): string | undefined {
  const strict = options?.strictSessionScope === true;
  if (sessionId === undefined || sessionId.length === 0) {
    return strict ? undefined : parseUnscopedPreloadFailure(log);
  }
  const lines = log.split("\n");
  let sawGlogLine = false;
  let lastCreated: { readonly gid: string; readonly lineIndex: number } | undefined;
  let lastResumed: { readonly gid: string; readonly lineIndex: number } | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const gidMatch = ANTIGRAVITY_GLOG_GID_RE.exec(line);
    if (gidMatch?.[1] === undefined) continue;
    sawGlogLine = true;
    const gid = gidMatch[1];
    const created = ANTIGRAVITY_CREATED_CONVERSATION_RE.exec(line)?.[1];
    if (created === sessionId) {
      lastCreated = { gid, lineIndex: index };
      continue;
    }
    const resumed = ANTIGRAVITY_RESUMING_SESSION_RE.exec(line)?.[1];
    if (resumed === sessionId) {
      lastResumed = { gid, lineIndex: index };
    }
  }
  if (!sawGlogLine) {
    // On a shared daemon, never attribute unscoped log lines to a specific session.
    return strict ? undefined : parseUnscopedPreloadFailure(log);
  }
  const match =
    lastCreated !== undefined &&
    (lastResumed === undefined || lastCreated.lineIndex > lastResumed.lineIndex)
      ? { kind: "created" as const, ...lastCreated }
      : lastResumed !== undefined
        ? { kind: "resumed" as const, ...lastResumed }
        : undefined;
  if (match === undefined) {
    return undefined;
  }
  if (match.kind === "created") {
    // session/new logs: Preloading -> (optional Failed to preload) -> Created conversation <id>.
    const segment: Array<string> = [];
    for (let index = match.lineIndex - 1; index >= 0; index--) {
      const line = lines[index]!;
      const gid = ANTIGRAVITY_GLOG_GID_RE.exec(line)?.[1];
      if (gid !== match.gid) continue;
      if (
        ANTIGRAVITY_CREATED_CONVERSATION_RE.test(line) ||
        ANTIGRAVITY_RESUMING_SESSION_RE.test(line)
      ) {
        break;
      }
      segment.push(line);
      if (ANTIGRAVITY_ACP_REQUEST_RE.test(line)) break;
    }
    return parseUnscopedPreloadFailure(segment.reverse().join("\n"));
  }
  // session/resume logs: Loading/Resuming session: <id> -> Preloading -> (optional Failed to preload).
  const segment: Array<string> = [];
  for (let index = match.lineIndex + 1; index < lines.length; index++) {
    const line = lines[index]!;
    const gid = ANTIGRAVITY_GLOG_GID_RE.exec(line)?.[1];
    if (gid !== match.gid) continue;
    if (
      ANTIGRAVITY_ACP_REQUEST_RE.test(line) ||
      ANTIGRAVITY_CREATED_CONVERSATION_RE.test(line) ||
      ANTIGRAVITY_RESUMING_SESSION_RE.test(line)
    ) {
      break;
    }
    segment.push(line);
  }
  return parseUnscopedPreloadFailure(segment.join("\n"));
}

export const readAntigravitySessionMcpPreloadFailure = Effect.fn(
  "readAntigravitySessionMcpPreloadFailure",
)(function* (
  logFile: string,
  logOffset = 0,
  sessionId?: string,
  options?: { readonly strictSessionScope?: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const log = yield* fs.readFileString(logFile).pipe(Effect.option);
  if (Option.isNone(log)) return undefined;
  const slice =
    logOffset > 0 && logOffset <= log.value.length ? log.value.slice(logOffset) : log.value;
  return parseAntigravitySessionMcpPreloadFailure(slice, sessionId, options);
});

export interface WaitForAntigravityMcpServersOptions {
  readonly sessionMcpNames?: ReadonlyArray<string>;
  readonly logOffset?: number;
  readonly sessionId?: string;
  /** True on a shared daemon: only attribute session-ID-correlated log lines to session servers. */
  readonly strictSessionScope?: boolean;
}

export interface AntigravityMcpWaitResult {
  readonly erroredServers: ReadonlyArray<{
    readonly serverName: string;
    readonly error?: string;
  }>;
  readonly sessionPreloadFailure?: string;
  readonly timedOut: boolean;
}

const PROFILE_MCP_EARLY_POLL_DELAYS: ReadonlyArray<Duration.Duration> = [
  Duration.millis(25),
  Duration.millis(50),
  Duration.millis(75),
  Duration.millis(100),
  Duration.millis(125),
  Duration.millis(125),
];
const PROFILE_MCP_STEADY_POLL_DELAY = Duration.millis(250);

// Poll shortly after session setup so fast servers do not sit through a 250ms tick,
// while staying aligned to 250ms/500ms boundaries before settling to the 250ms cadence.
export const antigravityProfileMcpPollSchedule = Schedule.spaced(
  PROFILE_MCP_STEADY_POLL_DELAY,
).pipe(
  Schedule.modifyDelay(({ attempt, duration }) =>
    Effect.succeed(PROFILE_MCP_EARLY_POLL_DELAYS[attempt - 1] ?? duration),
  ),
);

// agy registers profile MCP tools asynchronously and preloads ACP session MCP servers during
// session/new and session/resume. Wait for profile MCP servers and any session MCP servers
// reported by GetMcpServerStates, without stalling when agy omits session servers from that RPC.
export const waitForAntigravityProfileMcpServers = Effect.fn("waitForAntigravityProfileMcpServers")(
  function* (
    profileDirectory: string,
    logFile: string,
    options?: WaitForAntigravityMcpServersOptions,
  ): Effect.fn.Return<AntigravityMcpWaitResult, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const profileNames = yield* readAntigravityProfileMcpNames(profileDirectory);
    const profileNameSet = new Set(profileNames);
    const sessionNames = [
      ...new Set(
        (options?.sessionMcpNames ?? []).filter(
          (name) => name.length > 0 && !profileNameSet.has(name),
        ),
      ),
    ];
    if (profileNames.length === 0 && sessionNames.length === 0) {
      return { erroredServers: [], timedOut: false };
    }

    const log = yield* fs.readFileString(logFile).pipe(Effect.option);
    if (Option.isNone(log)) {
      return { erroredServers: [], timedOut: false };
    }
    const logOffset = options?.logOffset ?? 0;
    const sessionLogSlice =
      logOffset > 0 && logOffset <= log.value.length ? log.value.slice(logOffset) : log.value;
    const strictSessionScope = options?.strictSessionScope === true;
    const sessionPreloadFailure =
      sessionNames.length > 0
        ? parseAntigravitySessionMcpPreloadFailure(sessionLogSlice, options?.sessionId, {
            strictSessionScope,
          })
        : undefined;
    if (sessionPreloadFailure !== undefined) {
      yield* Effect.logWarning("Antigravity session MCP preload failed before prompt", {
        reason: sessionPreloadFailure,
        sessionNames,
      });
    }

    const port = Number(
      /^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/m.exec(
        log.value,
      )?.[1],
    );
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return {
        erroredServers: [],
        ...(sessionPreloadFailure === undefined ? {} : { sessionPreloadFailure }),
        timedOut: false,
      };
    }

    type McpStateEntry = NonNullable<(typeof AntigravityMcpStates.Type)["states"]>[number];
    let latestStateList: ReadonlyArray<McpStateEntry> = [];
    const matchingSessionStates = (
      states: ReadonlyArray<McpStateEntry>,
      expectedName: string,
    ): ReadonlyArray<McpStateEntry> =>
      strictSessionScope
        ? []
        : states.filter((state) =>
            matchesAntigravityMcpServerName(state.spec.serverName, expectedName),
          );

    const settled = HttpClient.post(
      `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`,
      {
        headers: { "Connect-Protocol-Version": "1" },
        body: HttpBody.text("{}", "application/json"),
      },
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AntigravityMcpStates)),
      Effect.map(({ states = [] }) => {
        const byName = new Map(states.map((state) => [state.spec.serverName, state]));
        latestStateList = states;
        const profileReady = profileNames.every((name) => {
          const state = byName.get(name);
          return state !== undefined && terminalProfileMcpStatuses.has(state.status);
        });
        // Current agy builds omit ACP session MCP servers from GetMcpServerStates; only wait on
        // session servers that a dedicated language server reports in a non-terminal state.
        // Shared daemons rely on session-correlated glog lines since GetMcpServerStates is daemon-wide.
        const sessionReady = sessionNames.every((name) => {
          const matching = matchingSessionStates(states, name);
          return matching.every((state) => terminalProfileMcpStatuses.has(state.status));
        });
        return profileReady && sessionReady;
      }),
      Effect.orElseSucceed(() => true),
    );
    const waitResult = yield* settled.pipe(
      Effect.repeat({ schedule: antigravityProfileMcpPollSchedule, while: (ready) => !ready }),
      Effect.timeoutOption("10 seconds"),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(FetchHttpClient.layer),
    );
    const timedOut = Option.isNone(waitResult);
    const latestByName = new Map(latestStateList.map((state) => [state.spec.serverName, state]));
    const erroredServers: Array<{ readonly serverName: string; readonly error?: string }> = [];
    for (const serverName of profileNames) {
      const state = latestByName.get(serverName);
      if (state?.status !== "MCP_SERVER_STATUS_ERROR") continue;
      erroredServers.push({
        serverName,
        ...(state.error === undefined ? {} : { error: state.error }),
      });
    }
    for (const serverName of sessionNames) {
      for (const state of matchingSessionStates(latestStateList, serverName)) {
        if (state.status !== "MCP_SERVER_STATUS_ERROR") continue;
        erroredServers.push({
          serverName: state.spec.serverName,
          ...(state.error === undefined ? {} : { error: state.error }),
        });
      }
    }
    if (erroredServers.length > 0) {
      yield* Effect.logWarning("Antigravity MCP server settled in error state", {
        erroredServers,
      });
    }
    if (timedOut) {
      const unsettledServers = [
        ...profileNames.filter((serverName) => {
          const state = latestByName.get(serverName);
          return state === undefined || !terminalProfileMcpStatuses.has(state.status);
        }),
        ...sessionNames.filter((serverName) =>
          matchingSessionStates(latestStateList, serverName).some(
            (state) => !terminalProfileMcpStatuses.has(state.status),
          ),
        ),
      ];
      yield* Effect.logWarning("Timed out waiting for Antigravity MCP servers to settle", {
        unsettledServers,
      });
    }
    return {
      erroredServers,
      ...(sessionPreloadFailure === undefined ? {} : { sessionPreloadFailure }),
      timedOut,
    };
  },
);
