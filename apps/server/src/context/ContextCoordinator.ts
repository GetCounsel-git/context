/**
 * Eager and self-healing bootstrap for the Context Mode Coordinator project and thread
 * (`context-coordinator`), plus Coordinator model resolution for MCP sends (`t3_thread_send`).
 */
import { DESKTOP_REF_PREFIX } from "@t3tools/context-runtime";
import { CommandId, ProjectId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { Project } from "@t3tools/contracts/project";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  CONTEXT_COORDINATOR_MODELS,
  getRecommendedContextModelSelection,
  isCanonicalContextProviderId,
} from "@t3tools/shared/contextCoordinatorModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { resolveFallbackProviderInstanceId } from "./ContextHostConfig.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  IS_LOCAL_CONTEXT_MODE,
  contextCoordinatorWorkspace,
} from "./ContextMode.ts";
import {
  availablePreset,
  ContextUsageFallback,
  resolveContextProviderDriverHint,
} from "./ContextUsageFallback.ts";

export const DEFAULT_COORDINATOR_MODEL: ModelSelection = CONTEXT_COORDINATOR_MODELS[0];

/** Fixed id and ref for the desktop main-chat welcome message, seeded once before any model turn. */
export const CONTEXT_WELCOME_TURN_ITEM_ID = TurnItemId.make("turn-item:context-welcome");
export const CONTEXT_WELCOME_REF = `${DESKTOP_REF_PREFIX}${CONTEXT_WELCOME_TURN_ITEM_ID}`;
export const CONTEXT_WELCOME_TEXT =
  "Hi, I'm Context. Welcome! I can help with what you're working on and handle background work while we talk. Feel free to jump in anytime.";
const WELCOME_SEEDED_KEY = "welcome_seeded_at";
const WELCOME_COMMAND_ID = CommandId.make("context-welcome");

const pickFallbackProviderSelection = (
  instanceId: ProviderInstanceId,
  providers: ReadonlyArray<ServerProvider> | undefined,
  settings: ServerSettings,
  explicitlyConfigured: boolean,
): ModelSelection => {
  const provider = providers?.find((candidate) => candidate.instanceId === instanceId);
  const driver = resolveContextProviderDriverHint(instanceId, provider?.driver, settings);
  const preset = getRecommendedContextModelSelection(instanceId, "coordinator", { driver });
  // Preserve the host fallback provider's canonical preset when no explicit override was set.
  if (!explicitlyConfigured && preset !== null) {
    return preset;
  }
  const catalog = provider?.models.filter((model) => model.isLegacy !== true) ?? [];
  const chosen =
    catalog.find((model) => model.isDefault === true) ?? catalog[0] ?? provider?.models[0];
  const fallbackOption = preset?.options?.[0];
  const selectedOption = (() => {
    if (fallbackOption === undefined) return undefined;
    const descriptors = chosen?.capabilities?.optionDescriptors;
    if (descriptors === undefined) {
      return driver !== undefined && isCanonicalContextProviderId(driver)
        ? fallbackOption
        : undefined;
    }
    const descriptor = descriptors.find((option) => option.id === fallbackOption.id);
    if (descriptor === undefined) return undefined;
    if (descriptor.type === "select") {
      const injected = new Set(descriptor.promptInjectedValues ?? []);
      return typeof fallbackOption.value === "string" &&
        descriptor.options.some(
          (option) => option.id === fallbackOption.value && !injected.has(option.id),
        )
        ? fallbackOption
        : undefined;
    }
    return typeof fallbackOption.value === "boolean" ? fallbackOption : undefined;
  })();
  const model = chosen?.slug ?? preset?.model ?? DEFAULT_COORDINATOR_MODEL.model;
  return {
    instanceId,
    model,
    ...(selectedOption !== undefined ? { options: [selectedOption] } : {}),
  };
};

/** Serializes concurrent bootstrap/self-heal callers so project/thread creation never races. */
const ensureCoordinatorLock = Semaphore.makeUnsafe(1);

export interface EnsureContextWelcomeDeps {
  readonly sql?: SqlClient.SqlClient | undefined;
  readonly eventSink?: EventSink.EventSinkV2["Service"] | undefined;
  readonly ids?: IdAllocator.IdAllocatorV2["Service"] | undefined;
}

export interface EnsureContextCoordinatorDeps extends EnsureContextWelcomeDeps {
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly projects: ProjectService.ProjectService["Service"];
  readonly threadLaunch: ThreadLaunch.ThreadLaunchService["Service"];
  readonly serverSettings: ServerSettingsService.ServerSettingsService["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem?: FileSystem.FileSystem | undefined;
  readonly fallback?: ContextUsageFallback["Service"] | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
}

/**
 * Desktop only: seeds the main chat's first assistant welcome message once on an empty Coordinator
 * thread so the user sees it straight away without waiting for a model turn.
 */
export const ensureContextWelcome = Effect.fn("ContextCoordinator.ensureContextWelcome")(
  function* (deps: EnsureContextWelcomeDeps) {
    if (
      !IS_LOCAL_CONTEXT_MODE ||
      deps.sql === undefined ||
      deps.eventSink === undefined ||
      deps.ids === undefined
    ) {
      return false;
    }
    const { sql, eventSink, ids } = deps;
    const isFreshEmptyThread = sql<{ readonly allowed: number }>`
      SELECT NOT EXISTS (
        SELECT 1 FROM context_kv WHERE key = ${WELCOME_SEEDED_KEY}
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${CONTEXT_COORDINATOR_THREAD_ID}
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE thread_id = ${CONTEXT_COORDINATOR_THREAD_ID}
      ) AS allowed
    `.pipe(Effect.map((rows) => rows[0]?.allowed === 1));
    if (!(yield* isFreshEmptyThread)) return false;

    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const eventId = yield* ids.allocate.event({
      threadId: CONTEXT_COORDINATOR_THREAD_ID,
      commandId: WELCOME_COMMAND_ID,
    });
    const committed = yield* eventSink.write({
      onlyIf: isFreshEmptyThread.pipe(Effect.orElseSucceed(() => false)),
      events: [
        {
          id: eventId,
          type: "turn-item.updated",
          threadId: CONTEXT_COORDINATOR_THREAD_ID,
          occurredAt: now,
          payload: {
            id: CONTEXT_WELCOME_TURN_ITEM_ID,
            threadId: CONTEXT_COORDINATOR_THREAD_ID,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position.
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "dynamic_tool",
            toolName: "mcp__context_messaging__send_message",
            input: { text: CONTEXT_WELCOME_TEXT },
            output: {
              delivered: true,
              channel: "desktop",
              ref: CONTEXT_WELCOME_REF,
              deliveredAt: nowIso,
            },
          },
        },
      ],
    });
    if (committed.length === 0) return false;
    yield* sql`
      INSERT INTO context_kv (key, value, updated_at)
      VALUES (${WELCOME_SEEDED_KEY}, ${nowIso}, ${nowIso})
      ON CONFLICT(key) DO NOTHING
    `;
    return true;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not seed Context welcome message", { cause }).pipe(Effect.as(false)),
  ),
);

const pickInitialCoordinatorModelSelection = (
  settings: ServerSettings,
  project: Project,
  requested: ModelSelection | undefined,
  preferred: ModelSelection | null,
  providers: ReadonlyArray<ServerProvider> | undefined,
): ModelSelection => {
  if (requested !== undefined) return requested;
  const isEnabled = (instanceId: ProviderInstanceId) =>
    resolveProjectProviderInstanceEnabled(settings, project.id, instanceId);
  const chosen = settings.coordinatorModelSelection;
  if (chosen !== null && isEnabled(chosen.instanceId)) return chosen;
  if (preferred !== null && isEnabled(preferred.instanceId)) {
    return preferred;
  }
  const projectDefault = resolveProjectSettings(settings, project.id, project).settings
    .defaultModelSelection;
  if (projectDefault !== null && isEnabled(projectDefault.instanceId)) {
    return projectDefault;
  }
  const hostFallbackId = resolveFallbackProviderInstanceId(settings);
  if (hostFallbackId !== null && isEnabled(hostFallbackId)) {
    const explicitlyConfigured =
      settings.contextHost.fallbackProviderInstanceId !== undefined &&
      settings.contextHost.fallbackProviderInstanceId !== null;
    return pickFallbackProviderSelection(hostFallbackId, providers, settings, explicitlyConfigured);
  }
  const byId =
    providers === undefined
      ? undefined
      : new Map(providers.map((provider) => [provider.instanceId, provider] as const));
  const authenticatedPersonal = CONTEXT_COORDINATOR_MODELS.find(
    (candidate) =>
      isEnabled(candidate.instanceId) &&
      byId?.get(candidate.instanceId)?.auth.status === "authenticated",
  );
  if (authenticatedPersonal !== undefined) {
    const provider = byId?.get(authenticatedPersonal.instanceId);
    return availablePreset(authenticatedPersonal, provider, "coordinator") ?? authenticatedPersonal;
  }
  // Prefer an installed provider before falling back to an uninstalled default on first boot.
  const installedPersonal = CONTEXT_COORDINATOR_MODELS.find(
    (candidate) =>
      isEnabled(candidate.instanceId) && byId?.get(candidate.instanceId)?.installed === true,
  );
  if (installedPersonal !== undefined) {
    return installedPersonal;
  }
  const enabledPersonal = CONTEXT_COORDINATOR_MODELS.find((candidate) =>
    isEnabled(candidate.instanceId),
  );
  return enabledPersonal ?? DEFAULT_COORDINATOR_MODEL;
};

/**
 * Ensures the Context Coordinator project (`<workspaces>/coordinator`) and thread
 * (`context-coordinator`) exist. Idempotent and serialized under concurrent callers; returns `null`
 * if the thread was tombstoned (`deletedAt !== null`).
 */
export const ensureContextCoordinatorWith = Effect.fn(
  "ContextCoordinator.ensureContextCoordinatorWith",
)(function* (deps: EnsureContextCoordinatorDeps, requested?: ModelSelection) {
  const existingFast = yield* deps.threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
  if (existingFast !== null) {
    if (existingFast.deletedAt !== null) return null;
    yield* ensureContextWelcome(deps);
    return existingFast;
  }
  return yield* ensureCoordinatorLock.withPermits(1)(
    Effect.gen(function* () {
      const existing = yield* deps.threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
      if (existing !== null) {
        if (existing.deletedAt !== null) return null;
        yield* ensureContextWelcome(deps);
        return existing;
      }
      const workspaceRoot = contextCoordinatorWorkspace();
      // `bootstrap` looks the folder up before it would create it, so it must exist first.
      if (deps.fileSystem !== undefined) {
        yield* deps.fileSystem.makeDirectory(workspaceRoot, { recursive: true });
      }
      const { project } = yield* deps.projects
        .bootstrap({
          commandId: CommandId.make(yield* deps.random.uuidV4()),
          projectId: ProjectId.make(yield* deps.random.uuidV4()),
          title: "Context",
          workspaceRoot,
          createWorkspaceRootIfMissing: true,
        })
        .pipe(
          Effect.catchTags({
            ProjectConflictError: (error) =>
              deps.projects.getByWorkspaceRoot(workspaceRoot).pipe(
                Effect.flatMap(
                  Option.match({
                    onSome: (found) => Effect.succeed({ project: found, created: false as const }),
                    onNone: () => Effect.fail(error),
                  }),
                ),
              ),
          }),
        );
      const settings = yield* deps.serverSettings.getSettings;
      const preferred =
        requested !== undefined || deps.fallback === undefined
          ? null
          : yield* deps.fallback.getCoordinatorPreferred;
      const modelSelection = pickInitialCoordinatorModelSelection(
        settings,
        project,
        requested,
        preferred,
        deps.providers,
      );
      const launched = yield* deps.threadLaunch
        .launch({
          commandId: CommandId.make(`context-coordinator-launch:${yield* deps.random.uuidV4()}`),
          threadId: CONTEXT_COORDINATOR_THREAD_ID,
          projectId: project.id,
          title: "Coordinator",
          titleRenamed: true,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true as const),
          Effect.catchIf(
            (error): error is ThreadLaunch.ThreadLaunchError =>
              error._tag === "ThreadLaunchError" && error.operation === "create-thread",
            (error) =>
              deps.threads
                .getThreadShell(CONTEXT_COORDINATOR_THREAD_ID)
                .pipe(
                  Effect.flatMap((reloaded) =>
                    reloaded !== null && reloaded.deletedAt === null
                      ? Effect.succeed(false as const)
                      : Effect.fail(error),
                  ),
                ),
          ),
        );
      void launched;
      const shell = yield* deps.threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
      if (shell === null || shell.deletedAt !== null) return null;
      yield* ensureContextWelcome(deps);
      return shell;
    }),
  );
});

/** Context-yielding wrapper around `ensureContextCoordinatorWith`. */
export const ensureContextCoordinator = Effect.fn("ContextCoordinator.ensureContextCoordinator")(
  function* (requested?: ModelSelection) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
    const serverSettings = yield* ServerSettingsService.ServerSettingsService;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
    const fallback = Option.getOrUndefined(yield* Effect.serviceOption(ContextUsageFallback));
    const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const eventSink = Option.getOrUndefined(yield* Effect.serviceOption(EventSink.EventSinkV2));
    const ids = Option.getOrUndefined(yield* Effect.serviceOption(IdAllocator.IdAllocatorV2));
    const providerRegistry = Option.getOrUndefined(
      yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
    );
    const providers =
      providerRegistry === undefined
        ? undefined
        : yield* providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => undefined));
    return yield* ensureContextCoordinatorWith(
      {
        threads,
        projects,
        threadLaunch,
        serverSettings,
        random,
        fileSystem,
        fallback,
        providers,
        sql,
        eventSink,
        ids,
      },
      requested,
    );
  },
);
