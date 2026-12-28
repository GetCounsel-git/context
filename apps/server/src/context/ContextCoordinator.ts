/**
 * Eager and self-healing bootstrap for the Context Mode Coordinator project and thread
 * (`context-coordinator`), plus Coordinator model resolution for MCP sends (`t3_thread_send`).
 */
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { resolveFallbackProviderInstanceId } from "./ContextHostConfig.ts";
import { CONTEXT_COORDINATOR_THREAD_ID, contextCoordinatorWorkspace } from "./ContextMode.ts";
import { CLAUDE_PRIMARY_INSTANCE_ID, ContextUsageFallback } from "./ContextUsageFallback.ts";

export const DEFAULT_COORDINATOR_MODEL: ModelSelection = {
  instanceId: CLAUDE_PRIMARY_INSTANCE_ID,
  model: "claude-opus-5-5",
};

const PERSONAL_COORDINATOR_FALLBACKS: ReadonlyArray<ModelSelection> = [
  DEFAULT_COORDINATOR_MODEL,
  {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.2-sol",
    options: [{ id: "reasoningEffort", value: "low" }],
  },
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "low" }],
  },
];

const pickFallbackProviderSelection = (
  instanceId: ProviderInstanceId,
  providers: ReadonlyArray<ServerProvider> | undefined,
  explicitlyConfigured: boolean,
): ModelSelection => {
  // Preserve hosted Counsel's pinned gpt-6.2-sol model when no explicit override was set.
  if (!explicitlyConfigured && instanceId === "counsel") {
    return {
      instanceId,
      model: "gpt-6.2-sol",
      options: [{ id: "reasoningEffort", value: "low" }],
    };
  }
  const provider = providers?.find((candidate) => candidate.instanceId === instanceId);
  const catalog = provider?.models.filter((model) => model.isLegacy !== true) ?? [];
  const chosen =
    catalog.find((model) => model.isDefault === true) ?? catalog[0] ?? provider?.models[0];
  const supportsReasoningEffort =
    chosen?.capabilities?.optionDescriptors?.some((option) => option.id === "reasoningEffort") ??
    (provider?.driver === "codex" || instanceId === "codex" || instanceId === "counsel");
  return {
    instanceId,
    model: chosen?.slug ?? "gpt-6.2-sol",
    ...(supportsReasoningEffort ? { options: [{ id: "reasoningEffort", value: "low" }] } : {}),
  };
};

/** Serializes concurrent bootstrap/self-heal callers so project/thread creation never races. */
const ensureCoordinatorLock = Semaphore.makeUnsafe(1);

export interface EnsureContextCoordinatorDeps {
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly projects: ProjectService.ProjectService["Service"];
  readonly threadLaunch: ThreadLaunch.ThreadLaunchService["Service"];
  readonly serverSettings: ServerSettingsService.ServerSettingsService["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem?: FileSystem.FileSystem | undefined;
  readonly fallback?: ContextUsageFallback["Service"] | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
}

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
    const explicitlyConfigured = settings.contextHost.fallbackProviderInstanceId !== undefined;
    return pickFallbackProviderSelection(hostFallbackId, providers, explicitlyConfigured);
  }
  const byId =
    providers === undefined
      ? undefined
      : new Map(providers.map((provider) => [provider.instanceId, provider] as const));
  const authenticatedPersonal = PERSONAL_COORDINATOR_FALLBACKS.find(
    (candidate) =>
      isEnabled(candidate.instanceId) &&
      byId?.get(candidate.instanceId)?.auth.status === "authenticated",
  );
  if (authenticatedPersonal !== undefined) {
    return authenticatedPersonal;
  }
  // Prefer an installed provider before falling back to an uninstalled default on first boot.
  const installedPersonal = PERSONAL_COORDINATOR_FALLBACKS.find(
    (candidate) =>
      isEnabled(candidate.instanceId) && byId?.get(candidate.instanceId)?.installed === true,
  );
  if (installedPersonal !== undefined) {
    return installedPersonal;
  }
  const enabledPersonal = PERSONAL_COORDINATOR_FALLBACKS.find((candidate) =>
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
    return existingFast.deletedAt === null ? existingFast : null;
  }
  return yield* ensureCoordinatorLock.withPermits(1)(
    Effect.gen(function* () {
      const existing = yield* deps.threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
      if (existing !== null) {
        return existing.deletedAt === null ? existing : null;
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
      return shell !== null && shell.deletedAt === null ? shell : null;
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
    const providerRegistry = Option.getOrUndefined(
      yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
    );
    const providers =
      providerRegistry === undefined
        ? undefined
        : yield* providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => undefined));
    return yield* ensureContextCoordinatorWith(
      { threads, projects, threadLaunch, serverSettings, random, fileSystem, fallback, providers },
      requested,
    );
  },
);
