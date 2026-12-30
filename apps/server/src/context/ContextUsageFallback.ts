/**
 * Context Mode usage-limit fallback (Coordinator + Schedules): routes around exhausted model or
 * provider limits (preferred -> same-provider default -> other personal provider -> counsel)
 * without overwriting saved preferences, so turns auto-return once limits reset.
 */
import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2UsageLimitScope,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ServerProvider,
  type ServerProviderModel,
  isProviderAvailable,
} from "@t3tools/contracts/server";
import {
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import {
  CONTEXT_COORDINATOR_MODELS,
  CONTEXT_REASONING_OPTION_IDS,
  type ContextPresetRole,
  getRecommendedContextOptionId,
  getRecommendedContextPreset,
  isCanonicalContextProviderId,
  isClaudePoolInstanceId,
} from "@t3tools/shared/contextCoordinatorModels";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { resolveFallbackProviderInstanceId } from "./ContextHostConfig.ts";
import { CONTEXT_COORDINATOR_THREAD_ID, CONTEXT_MODE } from "./ContextMode.ts";

export type ContextFallbackRole = ContextPresetRole;

/** Legacy identifier preserved for hosted-mode compatibility; runtime resolves declaratively via `ContextHostConfig`. */
export const COUNSEL_PROVIDER_ID = ProviderInstanceId.make("counsel");

export const PERSONAL_PROVIDER_ORDER: ReadonlyArray<ProviderInstanceId> =
  CONTEXT_COORDINATOR_MODELS.map((selection) => selection.instanceId);

/**
 * Resolves the driver hint for canonical preset lookup without guessing a driver for arbitrary
 * custom fallback providers: only the legacy hosted fallback identifier defaults to `"codex"`
 * before `ProviderRegistry` has hydrated its driver.
 */
export function resolveContextProviderDriverHint(
  instanceId: string,
  providerDriver: string | undefined,
  settings?: ServerSettings,
): string | undefined {
  if (providerDriver !== undefined) return providerDriver;
  const fallbackId = resolveFallbackProviderInstanceId(settings);
  if (fallbackId !== null && instanceId === fallbackId && fallbackId === COUNSEL_PROVIDER_ID) {
    return "codex";
  }
  return undefined;
}

const DEFAULT_UNKNOWN_RESET_COOLDOWN_MS = 30 * 60 * 1000;
const MIN_PAST_RESET_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FALLBACK_HOPS = 10;
const STATE_FILENAME = "context-usage-cooldowns.json";

export const CLAUDE_PRIMARY_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");

export { isClaudePoolInstanceId };

export const isClaudeProvider = (
  provider: Pick<ServerProvider, "driver" | "instanceId"> | undefined,
): boolean =>
  provider?.driver === "claudeAgent" ||
  (provider !== undefined && isClaudePoolInstanceId(provider.instanceId));

function orderedClaudeProviders(
  providers: ReadonlyArray<ServerProvider>,
  excludeInstanceId?: ProviderInstanceId,
): ReadonlyArray<ServerProvider> {
  return providers
    .filter(
      (provider) =>
        provider.driver === "claudeAgent" &&
        (excludeInstanceId === undefined || provider.instanceId !== excludeInstanceId),
    )
    .toSorted((a, b) => {
      if (a.instanceId === CLAUDE_PRIMARY_INSTANCE_ID) return -1;
      if (b.instanceId === CLAUDE_PRIMARY_INSTANCE_ID) return 1;
      return a.instanceId.localeCompare(b.instanceId);
    });
}

/** `model: null` denotes a provider-wide cooldown; a model slug denotes a model-scoped cooldown. */
export interface UsageCooldownEntry {
  readonly instanceId: ProviderInstanceId;
  readonly model: string | null;
  readonly blockedUntilMs: number;
  readonly resetAt: string | null;
}

export interface ContextFallbackTarget {
  readonly instanceId: ProviderInstanceId;
  readonly model: string | null;
}

interface CommittedCoordinatorSwitch {
  readonly from: ContextFallbackTarget;
  readonly to: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  };
  readonly resetAt: string | null;
}

interface PersistedFallbackState {
  readonly version: 1;
  readonly cooldowns: ReadonlyArray<UsageCooldownEntry>;
  readonly coordinatorPreferred: ModelSelection | null;
  readonly coordinatorSwitch: CommittedCoordinatorSwitch | null;
}

export interface ContextFallbackStatus {
  readonly active: boolean;
  readonly exhausted: boolean;
  readonly recovering: boolean;
  readonly preferred: ContextFallbackTarget | null;
  readonly effective: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  } | null;
  readonly resetAt: string | null;
}

export interface ContextFallbackResolution {
  readonly selection: ModelSelection | null;
  readonly fellBack: boolean;
  readonly resetAt: string | null;
}

export const selectionAttemptKey = (
  selection: Pick<ModelSelection, "instanceId" | "model">,
): string => `${selection.instanceId}::${selection.model}`;

const cooldownKey = (instanceId: string, model: string | null): string =>
  `${instanceId}::${model ?? "*"}`;

function defaultEffortOptionKey(instanceId: string, driver?: string): string {
  return getRecommendedContextOptionId(instanceId, driver) ?? "reasoningEffort";
}

function buildPresetSelection(
  instanceId: ProviderInstanceId,
  provider: ServerProvider | undefined,
  role: ContextFallbackRole,
  settings?: ServerSettings,
): ModelSelection | null {
  const driver = resolveContextProviderDriverHint(instanceId, provider?.driver, settings);
  const preset = getRecommendedContextPreset(instanceId, { driver })?.[role];
  const models = provider?.models ?? [];
  const nonLegacy = models.filter((model) => model.isLegacy !== true);
  const catalog = nonLegacy.length > 0 ? nonLegacy : models;

  let chosenModel: ServerProviderModel | undefined;
  let modelSlug: string | undefined;
  if (preset) {
    const presetEntry = catalog.find((candidate) => candidate.slug === preset.model);
    if (catalog.length === 0 || presetEntry !== undefined) {
      modelSlug = preset.model;
      chosenModel = presetEntry;
    }
  }
  if (!modelSlug) {
    chosenModel = catalog.find((candidate) => candidate.isDefault === true) ?? catalog[0];
    modelSlug = chosenModel?.slug ?? preset?.model;
  }
  if (!modelSlug) return null;

  const options = buildEffortOptions(instanceId, driver, chosenModel, preset?.effort);
  return options.length > 0
    ? { instanceId, model: modelSlug, options }
    : { instanceId, model: modelSlug };
}

type ModelSelectionOptionEntry = NonNullable<ModelSelection["options"]>[number];

const encodeJsonString = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const isoFromMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

function buildEffortOptions(
  instanceId: string,
  driver: string | undefined,
  model: ServerProviderModel | undefined,
  desiredEffort: string | undefined,
): ReadonlyArray<ModelSelectionOptionEntry> {
  if (!desiredEffort) return [];
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  const reasoning = descriptors.find(
    (candidate) =>
      candidate.type === "select" &&
      (candidate.role === "reasoning" || CONTEXT_REASONING_OPTION_IDS.has(candidate.id)),
  );
  if (reasoning && reasoning.type === "select") {
    const injected = new Set(reasoning.promptInjectedValues ?? []);
    const accepted = reasoning.options.some(
      (option) => option.id === desiredEffort && !injected.has(option.id),
    );
    if (accepted) {
      return [{ id: reasoning.id, value: desiredEffort }];
    }
    const fallback = reasoning.options.find(
      (option) => option.isDefault === true && !injected.has(option.id),
    );
    return fallback ? [{ id: reasoning.id, value: fallback.id }] : [];
  }
  return [{ id: defaultEffortOptionKey(instanceId, driver), value: desiredEffort }];
}

function isProviderEligible(
  provider: ServerProvider | undefined,
  settings: ServerSettings | undefined,
  projectId: ProjectId | null | undefined,
  mode: "same_provider" | "other_personal" | "counsel",
): provider is ServerProvider {
  if (!provider || !provider.enabled) return false;
  if (!isProviderAvailable(provider)) return false;
  if (
    settings &&
    !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, provider.instanceId)
  ) {
    return false;
  }
  if (mode === "other_personal") {
    return provider.installed && provider.auth.status === "authenticated";
  }
  // Same-provider fallback and Counsel's included Codex instance stay eligible during initial
  // boot probe warmup (when `auth.status` is briefly `"unknown"`).
  return provider.auth.status !== "unauthenticated";
}

function earlierIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return aMs <= bMs ? a : b;
}

function computeCooldownBounds(
  resetAt: string | null | undefined,
  nowMs: number,
): { readonly blockedUntilMs: number; readonly resetAt: string | null } {
  const parsed = resetAt ? Date.parse(resetAt) : Number.NaN;
  if (Number.isFinite(parsed)) {
    if (parsed <= nowMs) {
      return { blockedUntilMs: nowMs + MIN_PAST_RESET_COOLDOWN_MS, resetAt: null };
    }
    const clamped = Math.min(parsed, nowMs + MAX_COOLDOWN_MS);
    return { blockedUntilMs: clamped, resetAt: isoFromMs(clamped) };
  }
  return { blockedUntilMs: nowMs + DEFAULT_UNKNOWN_RESET_COOLDOWN_MS, resetAt: null };
}

function classifyCooldownScope(
  selection: Pick<ModelSelection, "instanceId" | "model">,
  failure: Pick<OrchestrationV2ProviderFailure, "limitScope">,
  role: ContextFallbackRole,
  provider?: ServerProvider,
  settings?: ServerSettings,
): OrchestrationV2UsageLimitScope {
  if (failure.limitScope === "provider" || failure.limitScope === "model") {
    return failure.limitScope;
  }
  const fallbackProviderId = resolveFallbackProviderInstanceId(settings);
  if (fallbackProviderId != null && selection.instanceId === fallbackProviderId) return "provider";
  const defaultCandidate = buildPresetSelection(selection.instanceId, provider, role, settings);
  if (defaultCandidate === null || defaultCandidate.model === selection.model) {
    return "provider";
  }
  return "model";
}

/**
 * Claude publishes model-scoped weekly buckets (e.g. `seven_day_fable`) without `modelIds`;
 * narrow those through `windowLimitsModel` so a Fable bucket never blocks Opus.
 */
function liveExhaustedWindowForModel(
  provider: ServerProvider | undefined,
  nowMs: number,
  model: string,
) {
  if (provider?.driver !== "claudeAgent" || !provider.usageLimits) {
    return exhaustedUsageWindow(provider, nowMs, model);
  }
  const scopedWindows = provider.usageLimits.windows.filter((window) =>
    windowLimitsModel(window, model),
  );
  return exhaustedUsageWindow(
    { ...provider, usageLimits: { ...provider.usageLimits, windows: scopedWindows } },
    nowMs,
    model,
  );
}

function findActiveCooldown(
  cooldowns: ReadonlyMap<string, UsageCooldownEntry>,
  provider: ServerProvider | undefined,
  instanceId: ProviderInstanceId,
  model: string,
  nowMs: number,
): { readonly blocked: true; readonly resetAt: string | null } | { readonly blocked: false } {
  const providerWide = cooldowns.get(cooldownKey(instanceId, null));
  const modelScoped = cooldowns.get(cooldownKey(instanceId, model));
  const activeEntry =
    providerWide && providerWide.blockedUntilMs > nowMs
      ? providerWide
      : modelScoped && modelScoped.blockedUntilMs > nowMs
        ? modelScoped
        : undefined;
  const liveWindow = liveExhaustedWindowForModel(provider, nowMs, model);
  if (!activeEntry && !liveWindow) {
    return { blocked: false };
  }
  const entryReset = activeEntry
    ? (activeEntry.resetAt ?? isoFromMs(activeEntry.blockedUntilMs))
    : null;
  const windowReset = liveWindow?.resetsAt ?? null;
  return { blocked: true, resetAt: earlierIso(entryReset, windowReset) };
}

function providerSupportsSelection(provider: ServerProvider, selection: ModelSelection): boolean {
  if (provider.models.length === 0) return true;
  const model = provider.models.find((candidate) => candidate.slug === selection.model);
  if (!model) return false;
  const descriptors = model.capabilities?.optionDescriptors;
  if (!selection.options?.length || !descriptors) return true;
  const byId = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor] as const));
  return selection.options.every((opt) => {
    const descriptor = byId.get(opt.id);
    if (!descriptor) return false;
    if (descriptor.type === "select") {
      return typeof opt.value === "string" && descriptor.options.some((c) => c.id === opt.value);
    }
    return typeof opt.value === "boolean";
  });
}

/**
 * What to run instead of Context's own default model when the account doesn't have it, as on
 * ChatGPT's free plan. Null keeps the selection, which a model the user picked always does.
 */
export function availablePreset(
  selection: ModelSelection,
  provider: ServerProvider | undefined,
  role: ContextFallbackRole,
  settings?: ServerSettings,
): ModelSelection | null {
  if (provider === undefined || provider.models.length === 0) return null;
  const fallbackProviderId = resolveFallbackProviderInstanceId(settings);
  const isDirectPresetTarget =
    isCanonicalContextProviderId(selection.instanceId) ||
    (fallbackProviderId !== null && selection.instanceId === fallbackProviderId);
  if (!isDirectPresetTarget) return null;
  const driver = resolveContextProviderDriverHint(selection.instanceId, provider.driver, settings);
  const preset = getRecommendedContextPreset(selection.instanceId, { driver })?.[role];
  if (preset?.model !== selection.model) return null;
  if (provider.models.some((model) => model.slug === selection.model)) return null;
  return buildPresetSelection(selection.instanceId, provider, role, settings);
}

/**
 * Multi-tier fallback resolver for Coordinator turns, schedules, and reactive usage-limit recovery.
 * Tier 0: Claude pool siblings (same model/options); Tier 1: default preset; Tier 2: other providers; Tier 3: Counsel.
 */
export function resolveContextFallbackSelection(input: {
  readonly preferred: ModelSelection;
  readonly role: ContextFallbackRole;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly cooldowns: ReadonlyMap<string, UsageCooldownEntry>;
  readonly nowMs: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
  readonly attempted?: ReadonlySet<string>;
}): ContextFallbackResolution {
  const byId = new Map(input.providers.map((provider) => [provider.instanceId, provider] as const));
  const attempted = input.attempted ?? new Set<string>();
  const preferredKey = selectionAttemptKey(input.preferred);
  const preferredProvider = byId.get(input.preferred.instanceId);
  const preferredIsClaude =
    isClaudeProvider(preferredProvider) || isClaudePoolInstanceId(input.preferred.instanceId);
  const preferredBlock = findActiveCooldown(
    input.cooldowns,
    preferredProvider,
    input.preferred.instanceId,
    input.preferred.model,
    input.nowMs,
  );
  // If the preferred Claude slot is missing (e.g. removed secondary), logged out, or disabled while
  // providers are hydrated, rotate ONLY onto healthy Claude siblings (never jump to Codex/Counsel
  // on logout — cross-provider fallback is strictly for usage limits).
  const preferredUnavailable =
    preferredIsClaude &&
    (preferredProvider === undefined
      ? input.providers.length > 0
      : !preferredProvider.enabled || preferredProvider.auth.status === "unauthenticated");
  const unavailableOnly =
    !preferredBlock.blocked && preferredUnavailable && !attempted.has(preferredKey);
  const hostFallbackProviderId = resolveFallbackProviderInstanceId(input.settings);

  // If preferred is not usage-limited, not unavailable, and not already tried on this turn,
  // never fall back or report exhausted (e.g. during initial boot before provider probes settle).
  if (!preferredBlock.blocked && !preferredUnavailable && !attempted.has(preferredKey)) {
    return {
      selection:
        availablePreset(input.preferred, preferredProvider, input.role, input.settings) ??
        input.preferred,
      fellBack: false,
      resetAt: null,
    };
  }

  const candidates: Array<{
    readonly selection: ModelSelection;
    readonly mode: "same_provider" | "other_personal" | "counsel";
  }> = [];
  const seen = new Set<string>([preferredKey]);

  const pushCandidate = (
    candidate: ModelSelection | null,
    mode: "same_provider" | "other_personal" | "counsel",
  ) => {
    if (!candidate) return;
    const key = selectionAttemptKey(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ selection: candidate, mode });
  };

  const claudeSiblings = preferredIsClaude
    ? orderedClaudeProviders(input.providers, input.preferred.instanceId)
    : [];

  // Tier 0: other connected Claude accounts running the exact same model and options.
  for (const sibling of claudeSiblings) {
    if (!providerSupportsSelection(sibling, input.preferred)) continue;
    pushCandidate(
      {
        instanceId: sibling.instanceId,
        model: input.preferred.model,
        ...(input.preferred.options === undefined ? {} : { options: input.preferred.options }),
      },
      "other_personal",
    );
  }

  // Tier 1: same-provider default model (preferred first, then Claude siblings if preferred was non-default).
  if (hostFallbackProviderId === null || input.preferred.instanceId !== hostFallbackProviderId) {
    if (!unavailableOnly) {
      pushCandidate(
        buildPresetSelection(
          input.preferred.instanceId,
          preferredProvider,
          input.role,
          input.settings,
        ),
        "same_provider",
      );
    }
    for (const sibling of claudeSiblings) {
      pushCandidate(
        buildPresetSelection(sibling.instanceId, sibling, input.role, input.settings),
        "other_personal",
      );
    }
  }

  // Tier 2 & Tier 3 (other providers / host fallback) apply only for usage limits, never for a signed-out account.
  if (!unavailableOnly) {
    // Tier 2: other connected personal providers in deterministic order.
    for (const providerId of PERSONAL_PROVIDER_ORDER) {
      if (providerId === CLAUDE_PRIMARY_INSTANCE_ID) {
        if (preferredIsClaude) continue;
        for (const claude of orderedClaudeProviders(input.providers)) {
          pushCandidate(
            buildPresetSelection(claude.instanceId, claude, input.role, input.settings),
            "other_personal",
          );
        }
        continue;
      }
      if (providerId === input.preferred.instanceId) continue;
      pushCandidate(
        buildPresetSelection(providerId, byId.get(providerId), input.role, input.settings),
        "other_personal",
      );
    }

    // Tier 3: optional declarative host fallback provider (none in standalone local mode).
    if (hostFallbackProviderId !== null && input.preferred.instanceId !== hostFallbackProviderId) {
      pushCandidate(
        buildPresetSelection(
          hostFallbackProviderId,
          byId.get(hostFallbackProviderId),
          input.role,
          input.settings,
        ),
        "counsel",
      );
    }
  }

  const primaryResetAt = preferredBlock.blocked ? preferredBlock.resetAt : null;
  let earliestResetAt: string | null = primaryResetAt;

  for (const { selection: candidate, mode } of candidates) {
    const key = selectionAttemptKey(candidate);
    const provider = byId.get(candidate.instanceId);
    if (!isProviderEligible(provider, input.settings, input.projectId, mode)) {
      continue;
    }
    const block = findActiveCooldown(
      input.cooldowns,
      provider,
      candidate.instanceId,
      candidate.model,
      input.nowMs,
    );
    if (block.blocked) {
      earliestResetAt = earlierIso(earliestResetAt, block.resetAt);
      continue;
    }
    if (attempted.has(key)) {
      continue;
    }
    return {
      selection: candidate,
      fellBack: true,
      resetAt: primaryResetAt ?? earliestResetAt,
    };
  }

  if (unavailableOnly) {
    return {
      selection:
        preferredProvider === undefined
          ? { ...input.preferred, instanceId: CLAUDE_PRIMARY_INSTANCE_ID }
          : input.preferred,
      fellBack: false,
      resetAt: null,
    };
  }

  return {
    selection: null,
    fellBack: false,
    resetAt: earliestResetAt ?? primaryResetAt,
  };
}

/**
 * Resolves a Claude model selection across the connected Claude account pool only (never switches
 * to another AI provider). Keeps the exact same model and options so delegated workers route
 * around cooled-down or signed-out Claude accounts seamlessly.
 */
export function resolveClaudePoolSelectionPure(input: {
  readonly preferred: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly cooldowns: ReadonlyMap<string, UsageCooldownEntry>;
  readonly nowMs: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
}): ModelSelection {
  const byId = new Map(input.providers.map((provider) => [provider.instanceId, provider] as const));
  const preferredProvider = byId.get(input.preferred.instanceId);
  if (!isClaudeProvider(preferredProvider) && !isClaudePoolInstanceId(input.preferred.instanceId)) {
    return input.preferred;
  }
  const preferredBlock = findActiveCooldown(
    input.cooldowns,
    preferredProvider,
    input.preferred.instanceId,
    input.preferred.model,
    input.nowMs,
  );
  const preferredUnavailable =
    preferredProvider === undefined
      ? input.providers.length > 0
      : !preferredProvider.enabled ||
        preferredProvider.auth.status === "unauthenticated" ||
        !isProviderAvailable(preferredProvider);
  if (!preferredBlock.blocked && !preferredUnavailable) {
    return input.preferred;
  }
  for (const sibling of orderedClaudeProviders(input.providers, input.preferred.instanceId)) {
    if (!isProviderEligible(sibling, input.settings, input.projectId, "other_personal")) {
      continue;
    }
    if (!providerSupportsSelection(sibling, input.preferred)) {
      continue;
    }
    const block = findActiveCooldown(
      input.cooldowns,
      sibling,
      sibling.instanceId,
      input.preferred.model,
      input.nowMs,
    );
    if (!block.blocked) {
      return {
        instanceId: sibling.instanceId,
        model: input.preferred.model,
        ...(input.preferred.options === undefined ? {} : { options: input.preferred.options }),
      };
    }
  }
  return input.preferred;
}

export interface ContextUsageFallbackShape {
  readonly recordCoordinatorPreferred: (selection: ModelSelection) => Effect.Effect<void>;
  readonly recordCoordinatorDispatch: (
    preferred: ModelSelection,
    effective: ModelSelection,
    resetAt: string | null,
    options?: { readonly preservePreferred?: boolean },
  ) => Effect.Effect<void>;
  readonly getCoordinatorPreferred: Effect.Effect<ModelSelection | null>;
  readonly resolveForCoordinator: (
    preferred: ModelSelection,
    options?: { readonly projectId?: ProjectId | null; readonly attempted?: ReadonlySet<string> },
  ) => Effect.Effect<ContextFallbackResolution>;
  readonly resolveForSchedule: (
    preferred: ModelSelection,
    options?: { readonly projectId?: ProjectId | null; readonly attempted?: ReadonlySet<string> },
  ) => Effect.Effect<ContextFallbackResolution>;
  readonly resolveClaudePoolSelection: (
    preferred: ModelSelection,
    options?: { readonly projectId?: ProjectId | null },
  ) => Effect.Effect<ModelSelection>;
  readonly getAccountLimitStatus: (
    instanceId: ProviderInstanceId,
    model?: string | null,
  ) => Effect.Effect<{ readonly limited: boolean; readonly resetAt: string | null }>;
  readonly recordUsageLimit: (
    selection: Pick<ModelSelection, "instanceId" | "model">,
    failure: Pick<OrchestrationV2ProviderFailure, "resetAt" | "limitScope">,
    role: ContextFallbackRole,
  ) => Effect.Effect<void>;
  readonly clearCooldowns: (
    instanceId: ProviderInstanceId,
    model?: string | null,
  ) => Effect.Effect<void>;
  readonly updateCoordinatorPreference: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string | null;
    readonly options?: ReadonlyArray<ModelSelectionOptionEntry>;
    readonly clearCooldown: boolean;
  }) => Effect.Effect<void>;
  readonly coordinatorStatus: (input: {
    readonly projectId?: ProjectId | null;
    readonly latestRunFailedUsageLimit: boolean;
    readonly latestUsageLimitResetAt: string | null;
  }) => Effect.Effect<ContextFallbackStatus | null>;
  readonly setCoordinatorRecovering: (recovering: boolean) => Effect.Effect<void>;
}

export class ContextUsageFallback extends Context.Service<
  ContextUsageFallback,
  ContextUsageFallbackShape
>()("t3/context/ContextUsageFallback") {}

interface RuntimeState {
  readonly cooldowns: Map<string, UsageCooldownEntry>;
  readonly coordinatorPreferred: ModelSelection | null;
  readonly coordinatorSwitch: CommittedCoordinatorSwitch | null;
  readonly coordinatorRecovering: boolean;
}

function parsePersistedState(
  raw: string,
  nowMs: number,
): {
  cooldowns: Map<string, UsageCooldownEntry>;
  coordinatorPreferred: ModelSelection | null;
  coordinatorSwitch: CommittedCoordinatorSwitch | null;
} {
  const cooldowns = new Map<string, UsageCooldownEntry>();
  let coordinatorPreferred: ModelSelection | null = null;
  let coordinatorSwitch: CommittedCoordinatorSwitch | null = null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedFallbackState>;
    if (Array.isArray(parsed.cooldowns)) {
      for (const entry of parsed.cooldowns) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof entry.instanceId !== "string" ||
          !entry.instanceId ||
          (entry.model !== null && typeof entry.model !== "string") ||
          typeof entry.blockedUntilMs !== "number" ||
          !Number.isFinite(entry.blockedUntilMs) ||
          entry.blockedUntilMs <= nowMs
        ) {
          continue;
        }
        const normalized: UsageCooldownEntry = {
          instanceId: ProviderInstanceId.make(entry.instanceId),
          model: entry.model,
          blockedUntilMs: entry.blockedUntilMs,
          resetAt: typeof entry.resetAt === "string" ? entry.resetAt : null,
        };
        cooldowns.set(cooldownKey(normalized.instanceId, normalized.model), normalized);
      }
    }
    const pref = parsed.coordinatorPreferred as Partial<ModelSelection> | null | undefined;
    if (
      pref &&
      typeof pref === "object" &&
      typeof pref.instanceId === "string" &&
      pref.instanceId.trim() !== "" &&
      typeof pref.model === "string" &&
      pref.model.trim() !== ""
    ) {
      coordinatorPreferred = {
        instanceId: ProviderInstanceId.make(pref.instanceId),
        model: pref.model,
        ...(Array.isArray(pref.options) ? { options: pref.options } : {}),
      };
    }
    const sw = parsed.coordinatorSwitch as Partial<CommittedCoordinatorSwitch> | null | undefined;
    if (
      sw &&
      typeof sw === "object" &&
      sw.from &&
      typeof sw.from.instanceId === "string" &&
      sw.from.instanceId.trim() !== "" &&
      (sw.from.model === null || typeof sw.from.model === "string") &&
      sw.to &&
      typeof sw.to.instanceId === "string" &&
      sw.to.instanceId.trim() !== "" &&
      typeof sw.to.model === "string" &&
      sw.to.model.trim() !== ""
    ) {
      coordinatorSwitch = {
        from: {
          instanceId: ProviderInstanceId.make(sw.from.instanceId),
          model: sw.from.model,
        },
        to: {
          instanceId: ProviderInstanceId.make(sw.to.instanceId),
          model: sw.to.model,
        },
        resetAt: typeof sw.resetAt === "string" ? sw.resetAt : null,
      };
    }
  } catch {
    // Ignore corrupt cache file; fresh cooldown state is safe.
  }
  return { cooldowns, coordinatorPreferred, coordinatorSwitch };
}

function sameSwitch(
  a: CommittedCoordinatorSwitch | null,
  b: CommittedCoordinatorSwitch | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.from.instanceId === b.from.instanceId &&
    a.from.model === b.from.model &&
    a.to.instanceId === b.to.instanceId &&
    a.to.model === b.to.model &&
    a.resetAt === b.resetAt
  );
}

const makeService = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;

  const statePath = path.join(config.stateDir, STATE_FILENAME);
  const nowMs = yield* Clock.currentTimeMillis;
  const initialRaw = yield* fs.readFileString(statePath).pipe(Effect.orElseSucceed(() => ""));
  const initial = initialRaw
    ? parsePersistedState(initialRaw, nowMs)
    : {
        cooldowns: new Map<string, UsageCooldownEntry>(),
        coordinatorPreferred: null,
        coordinatorSwitch: null,
      };

  const stateRef = yield* Ref.make<RuntimeState>({
    cooldowns: initial.cooldowns,
    coordinatorPreferred: initial.coordinatorPreferred,
    coordinatorSwitch: initial.coordinatorSwitch,
    coordinatorRecovering: false,
  });
  const persistSemaphore = yield* Semaphore.make(1);

  const persist = persistSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* Ref.get(stateRef);
      const now = yield* Clock.currentTimeMillis;
      const activeCooldowns = [...current.cooldowns.values()].filter(
        (entry) => entry.blockedUntilMs > now,
      );
      const payload: PersistedFallbackState = {
        version: 1,
        cooldowns: activeCooldowns,
        coordinatorPreferred: current.coordinatorPreferred,
        coordinatorSwitch: current.coordinatorSwitch,
      };
      const encoded = yield* encodeJsonString(payload);
      const tmpPath = `${statePath}.tmp`;
      yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
      yield* fs.writeFileString(tmpPath, `${encoded}\n`, { mode: 0o600 });
      yield* fs.rename(tmpPath, statePath);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("context.usage_fallback.persist_failed", { cause }),
      ),
    ),
  );

  const pruneExpired = (now: number) =>
    Ref.update(stateRef, (state) => {
      let changed = false;
      for (const entry of state.cooldowns.values()) {
        if (entry.blockedUntilMs <= now) {
          changed = true;
          break;
        }
      }
      if (!changed) return state;
      const next = new Map<string, UsageCooldownEntry>();
      for (const [key, entry] of state.cooldowns) {
        if (entry.blockedUntilMs > now) next.set(key, entry);
      }
      return { ...state, cooldowns: next };
    });

  const resolve = Effect.fn("ContextUsageFallback.resolve")(function* (
    preferred: ModelSelection,
    role: ContextFallbackRole,
    options?: { readonly projectId?: ProjectId | null; readonly attempted?: ReadonlySet<string> },
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* pruneExpired(now);
    const [providers, settings, state] = yield* Effect.all([
      providerRegistry.getProviders,
      serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
      Ref.get(stateRef),
    ]);
    return resolveContextFallbackSelection({
      preferred,
      role,
      providers,
      cooldowns: state.cooldowns,
      nowMs: now,
      ...(settings === undefined ? {} : { settings }),
      ...(options?.projectId === undefined ? {} : { projectId: options.projectId }),
      ...(options?.attempted === undefined ? {} : { attempted: options.attempted }),
    });
  });

  const recordCoordinatorPreferred = Effect.fn("ContextUsageFallback.recordCoordinatorPreferred")(
    function* (selection: ModelSelection) {
      const changed = yield* Ref.modify(stateRef, (state) => {
        if (
          state.coordinatorPreferred !== null &&
          modelSelectionsEqual(state.coordinatorPreferred, selection)
        ) {
          return [false, state] as const;
        }
        return [true, { ...state, coordinatorPreferred: selection }] as const;
      });
      if (changed) yield* persist;
    },
  );

  const recordCoordinatorDispatch = Effect.fn("ContextUsageFallback.recordCoordinatorDispatch")(
    function* (
      preferred: ModelSelection,
      effective: ModelSelection,
      resetAt: string | null,
      options?: { readonly preservePreferred?: boolean },
    ) {
      const preservePreferred = options?.preservePreferred === true;
      const fellBack =
        effective.instanceId !== preferred.instanceId || effective.model !== preferred.model;
      const nextSwitch: CommittedCoordinatorSwitch | null = fellBack
        ? {
            from: { instanceId: preferred.instanceId, model: preferred.model },
            to: { instanceId: effective.instanceId, model: effective.model },
            resetAt,
          }
        : null;
      const changed = yield* Ref.modify(stateRef, (state) => {
        if (preservePreferred) {
          // MCP wakes must never overwrite a newer Settings/chat preference saved concurrently.
          if (
            state.coordinatorPreferred !== null &&
            !modelSelectionsEqual(state.coordinatorPreferred, preferred)
          ) {
            return [false, state] as const;
          }
          if (sameSwitch(state.coordinatorSwitch, nextSwitch)) {
            return [false, state] as const;
          }
          return [true, { ...state, coordinatorSwitch: nextSwitch }] as const;
        }
        const prefUnchanged =
          state.coordinatorPreferred !== null &&
          modelSelectionsEqual(state.coordinatorPreferred, preferred);
        if (prefUnchanged && sameSwitch(state.coordinatorSwitch, nextSwitch)) {
          return [false, state] as const;
        }
        return [
          true,
          { ...state, coordinatorPreferred: preferred, coordinatorSwitch: nextSwitch },
        ] as const;
      });
      if (changed) yield* persist;
    },
  );

  const recordUsageLimit = Effect.fn("ContextUsageFallback.recordUsageLimit")(function* (
    selection: Pick<ModelSelection, "instanceId" | "model">,
    failure: Pick<OrchestrationV2ProviderFailure, "resetAt" | "limitScope">,
    role: ContextFallbackRole,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const [providers, settings] = yield* Effect.all([
      providerRegistry.getProviders,
      serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
    ]);
    const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
    const scope = classifyCooldownScope(selection, failure, role, provider, settings);
    const { blockedUntilMs, resetAt } = computeCooldownBounds(failure.resetAt, now);
    const entry: UsageCooldownEntry = {
      instanceId: selection.instanceId,
      model: scope === "provider" ? null : selection.model,
      blockedUntilMs,
      resetAt,
    };
    const key = cooldownKey(entry.instanceId, entry.model);
    yield* Ref.update(stateRef, (state) => {
      const next = new Map(state.cooldowns);
      const existing = next.get(key);
      if (!existing || existing.blockedUntilMs < entry.blockedUntilMs) {
        next.set(key, entry);
      }
      return { ...state, cooldowns: next };
    });
    yield* persist;
    yield* Effect.logInfo("context.usage_fallback.cooldown_recorded", {
      instanceId: entry.instanceId,
      model: entry.model,
      scope,
      resetAt: entry.resetAt,
      blockedUntil: isoFromMs(entry.blockedUntilMs),
      role,
    });
  });

  const clearCooldowns = Effect.fn("ContextUsageFallback.clearCooldowns")(function* (
    instanceId: ProviderInstanceId,
    model?: string | null,
  ) {
    yield* Ref.update(stateRef, (state) => {
      const next = new Map(state.cooldowns);
      if (model) {
        for (const [key, entry] of next) {
          if (entry.instanceId === instanceId && (entry.model === null || entry.model === model)) {
            next.delete(key);
          }
        }
      } else {
        for (const [key, entry] of next) {
          if (entry.instanceId === instanceId) next.delete(key);
        }
      }
      const nextSwitch =
        state.coordinatorSwitch && state.coordinatorSwitch.from.instanceId === instanceId
          ? null
          : state.coordinatorSwitch;
      return { ...state, cooldowns: next, coordinatorSwitch: nextSwitch };
    });
    yield* persist;
  });

  const updateCoordinatorPreference = Effect.fn("ContextUsageFallback.updateCoordinatorPreference")(
    function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string | null;
      readonly options?: ReadonlyArray<ModelSelectionOptionEntry>;
      readonly clearCooldown: boolean;
    }) {
      const [providers, settings] = yield* Effect.all([
        providerRegistry.getProviders,
        serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
      ]);
      const provider = providers.find((entry) => entry.instanceId === input.instanceId);
      const resolvedModel =
        input.model ??
        provider?.models.find((candidate) => candidate.isDefault === true)?.slug ??
        provider?.models[0]?.slug ??
        buildPresetSelection(input.instanceId, provider, "coordinator", settings)?.model ??
        null;
      yield* Ref.update(stateRef, (state) => {
        const nextCooldowns = new Map(state.cooldowns);
        if (input.clearCooldown) {
          const matchesInstance = (candidate: ProviderInstanceId) => candidate === input.instanceId;
          for (const [key, entry] of nextCooldowns) {
            if (
              matchesInstance(entry.instanceId) &&
              (!resolvedModel || entry.model === null || entry.model === resolvedModel)
            ) {
              nextCooldowns.delete(key);
            }
          }
        }
        const nextPreferred: ModelSelection | null =
          resolvedModel === null
            ? state.coordinatorPreferred
            : input.options && input.options.length > 0
              ? { instanceId: input.instanceId, model: resolvedModel, options: input.options }
              : { instanceId: input.instanceId, model: resolvedModel };
        return {
          ...state,
          cooldowns: nextCooldowns,
          coordinatorPreferred: nextPreferred,
          coordinatorSwitch: input.clearCooldown ? null : state.coordinatorSwitch,
        };
      });
      yield* persist;
    },
  );

  const coordinatorStatus = Effect.fn("ContextUsageFallback.coordinatorStatus")(function* (input: {
    readonly projectId?: ProjectId | null;
    readonly latestRunFailedUsageLimit: boolean;
    readonly latestUsageLimitResetAt: string | null;
  }) {
    const now = yield* Clock.currentTimeMillis;
    yield* pruneExpired(now);
    const state = yield* Ref.get(stateRef);
    const preferred = state.coordinatorPreferred;
    if (preferred === null) return null;

    if (state.coordinatorRecovering) {
      return {
        active: false,
        exhausted: false,
        recovering: true,
        preferred: { instanceId: preferred.instanceId, model: preferred.model },
        effective: null,
        resetAt: input.latestUsageLimitResetAt,
      };
    }

    const resolution = yield* resolve(
      preferred,
      "coordinator",
      input.projectId === undefined ? undefined : { projectId: input.projectId },
    );

    // If the Coordinator's latest run is still a failed usage_limit run (exhausted, pending
    // approval, or recovery refused), never report an active fallback that would hide the failure.
    if (input.latestRunFailedUsageLimit) {
      return {
        active: false,
        exhausted: true,
        recovering: false,
        preferred: { instanceId: preferred.instanceId, model: preferred.model },
        effective: null,
        resetAt: resolution.resetAt ?? input.latestUsageLimitResetAt,
      };
    }

    const committed = state.coordinatorSwitch;
    if (
      committed !== null &&
      committed.from.instanceId === preferred.instanceId &&
      committed.from.model === preferred.model &&
      resolution.fellBack
    ) {
      return {
        active: true,
        exhausted: false,
        recovering: false,
        preferred: committed.from,
        effective: committed.to,
        resetAt: resolution.resetAt ?? committed.resetAt,
      };
    }

    return {
      active: false,
      exhausted: false,
      recovering: false,
      preferred: { instanceId: preferred.instanceId, model: preferred.model },
      effective: { instanceId: preferred.instanceId, model: preferred.model },
      resetAt: null,
    };
  });

  const resolveClaudePoolSelection = Effect.fn("ContextUsageFallback.resolveClaudePoolSelection")(
    function* (preferred: ModelSelection, options?: { readonly projectId?: ProjectId | null }) {
      const now = yield* Clock.currentTimeMillis;
      yield* pruneExpired(now);
      const [providers, settings, state] = yield* Effect.all([
        providerRegistry.getProviders,
        serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
        Ref.get(stateRef),
      ]);
      return resolveClaudePoolSelectionPure({
        preferred,
        providers,
        cooldowns: state.cooldowns,
        nowMs: now,
        ...(settings === undefined ? {} : { settings }),
        ...(options?.projectId === undefined ? {} : { projectId: options.projectId }),
      });
    },
  );

  const getAccountLimitStatus = Effect.fn("ContextUsageFallback.getAccountLimitStatus")(function* (
    instanceId: ProviderInstanceId,
    model?: string | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* pruneExpired(now);
    const [providers, state] = yield* Effect.all([
      providerRegistry.getProviders,
      Ref.get(stateRef),
    ]);
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const targetModel =
      model ??
      (state.coordinatorPreferred && isClaudePoolInstanceId(state.coordinatorPreferred.instanceId)
        ? state.coordinatorPreferred.model
        : undefined) ??
      CONTEXT_COORDINATOR_MODELS[0].model;
    const block = findActiveCooldown(state.cooldowns, provider, instanceId, targetModel, now);
    return block.blocked
      ? { limited: true, resetAt: block.resetAt }
      : { limited: false, resetAt: null };
  });

  const service: ContextUsageFallbackShape = {
    recordCoordinatorPreferred,
    recordCoordinatorDispatch,
    getCoordinatorPreferred: Effect.map(Ref.get(stateRef), (state) => state.coordinatorPreferred),
    resolveForCoordinator: (preferred, options) => resolve(preferred, "coordinator", options),
    resolveForSchedule: (preferred, options) => resolve(preferred, "schedule", options),
    resolveClaudePoolSelection,
    getAccountLimitStatus,
    recordUsageLimit,
    clearCooldowns,
    updateCoordinatorPreference,
    coordinatorStatus,
    setCoordinatorRecovering: (recovering) =>
      Ref.update(stateRef, (state) => ({ ...state, coordinatorRecovering: recovering })),
  };

  return service;
});

export const layer = Layer.effect(ContextUsageFallback, makeService);

/**
 * Reactive Coordinator fallback worker (Context Mode only): reconciles any stranded usage-limit
 * run on startup and continues `usage_limit`-failed runs on the next eligible tier via
 * `manualContinuationOfRunId`. Orchestrator's locked completion reaction releases held queued runs.
 */
const makeCoordinatorWorker = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const fallbackOption = yield* Effect.serviceOption(ContextUsageFallback);
  if (Option.isNone(fallbackOption)) return;
  const fallback = fallbackOption.value;

  const semaphore = yield* Semaphore.make(1);
  const handledRunIds = new Set<string>();
  let activeChain: {
    continuationMessageId: MessageId;
    attempted: Set<string>;
    hops: number;
  } | null = null;

  const rememberHandled = (runId: RunId) => {
    handledRunIds.add(runId);
    if (handledRunIds.size > 200) {
      const oldest = handledRunIds.values().next().value;
      if (oldest !== undefined) handledRunIds.delete(oldest);
    }
  };

  const handleFailedRun = (runId: RunId) =>
    semaphore.withPermits(1)(
      Effect.gen(function* () {
        if (handledRunIds.has(runId)) return;
        const shell = yield* threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
        if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
          activeChain = null;
          return;
        }

        const { runs, turnItems } = yield* projections.getThreadRecords(
          CONTEXT_COORDINATOR_THREAD_ID,
          ["runs", "turnItems"],
          { turnItemTypes: ["error"], turnItemStatuses: ["failed"], turnItemRunIds: [runId] },
        );
        const run = runs.find((candidate) => candidate.id === runId);
        if (!run || run.status !== "failed") return;
        const isActiveChainRun =
          activeChain !== null && run.userMessageId === activeChain.continuationMessageId;
        if (shell.pendingRuntimeRequest !== null || latestExecutedRun(runs)?.id !== run.id) {
          if (isActiveChainRun) activeChain = null;
          return;
        }

        const failure = latestRootProviderFailure(run, turnItems);
        if (failure?.class !== "usage_limit") {
          if (isActiveChainRun) activeChain = null;
          return;
        }

        rememberHandled(run.id);
        yield* fallback.setCoordinatorRecovering(true);
        let dispatchedMessageId: MessageId | null = null;
        yield* Effect.gen(function* () {
          yield* fallback.recordUsageLimit(run.modelSelection, failure, "coordinator");

          const attempted = isActiveChainRun ? new Set(activeChain!.attempted) : new Set<string>();
          const hops = isActiveChainRun ? activeChain!.hops : 0;
          attempted.add(selectionAttemptKey(run.modelSelection));

          if (hops >= MAX_FALLBACK_HOPS) {
            activeChain = null;
            yield* Effect.logWarning("context.usage_fallback.coordinator_hop_cap", {
              runId: run.id,
              hops,
              attempted: [...attempted],
            });
            return;
          }

          const preferred = (yield* fallback.getCoordinatorPreferred) ?? run.modelSelection;
          const resolution = yield* fallback.resolveForCoordinator(preferred, {
            projectId: shell.projectId,
            attempted,
          });
          if (resolution.selection === null) {
            activeChain = null;
            yield* Effect.logWarning("context.usage_fallback.coordinator_exhausted", {
              runId: run.id,
              preferred,
              attempted: [...attempted],
              resetAt: resolution.resetAt ?? failure.resetAt ?? null,
            });
            return;
          }

          const continuationMessageId = MessageId.make(`context-usage-fallback:${run.id}`);
          dispatchedMessageId = continuationMessageId;
          activeChain = {
            continuationMessageId,
            attempted,
            hops: hops + 1,
          };

          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`context-usage-fallback:${run.id}`),
            messageId: continuationMessageId,
            threadId: CONTEXT_COORDINATOR_THREAD_ID,
            manualContinuationOfRunId: run.id,
            modelSelection: resolution.selection,
            text: "",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });

          yield* fallback.recordCoordinatorDispatch(
            preferred,
            resolution.selection,
            resolution.resetAt,
          );

          yield* Effect.logInfo("context.usage_fallback.coordinator_switched", {
            failedRunId: run.id,
            fromInstanceId: run.modelSelection.instanceId,
            fromModel: run.modelSelection.model,
            toInstanceId: resolution.selection.instanceId,
            toModel: resolution.selection.model,
            hop: hops + 1,
            resetAt: resolution.resetAt,
          });
        }).pipe(
          Effect.catchCause((cause) => {
            if (
              dispatchedMessageId !== null &&
              activeChain?.continuationMessageId === dispatchedMessageId
            ) {
              activeChain = null;
            }
            return Effect.logWarning("context.usage_fallback.coordinator_recovery_failed", {
              runId: run.id,
              cause,
            });
          }),
          Effect.ensuring(fallback.setCoordinatorRecovering(false)),
        );
      }),
    );

  const clearActiveChainIfMatch = (userMessageId: MessageId) =>
    semaphore.withPermits(1)(
      Effect.sync(() => {
        if (activeChain !== null && activeChain.continuationMessageId === userMessageId) {
          activeChain = null;
        }
      }),
    );

  const recordNonCoordinatorUsageLimit = Effect.fn(
    "ContextUsageFallback.recordNonCoordinatorUsageLimit",
  )(
    function* (threadId: ThreadId, runId: RunId) {
      if (handledRunIds.has(runId)) return;
      const { runs, turnItems } = yield* projections.getThreadRecords(
        threadId,
        ["runs", "turnItems"],
        {
          runIds: [runId],
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
          turnItemRunIds: [runId],
        },
      );
      const run = runs.find((candidate) => candidate.id === runId);
      if (!run || run.status !== "failed") return;
      if (!isClaudePoolInstanceId(run.modelSelection.instanceId)) return;
      const failure = latestRootProviderFailure(run, turnItems);
      if (failure?.class !== "usage_limit") return;
      rememberHandled(run.id);
      yield* fallback.recordUsageLimit(run.modelSelection, failure, "schedule");
    },
    (effect, threadId, runId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("context.usage_fallback.worker_cooldown_record_failed", {
            threadId,
            runId,
            cause,
          }),
        ),
      ),
  );

  // The model chosen in setup or Settings is the authority once there is one: it moves the existing
  // main chat, whose next turn then runs on it. A provider can't change mid-turn, so a refused move
  // is made again when the turn ends.
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const applyChosenModel = Effect.gen(function* () {
    const chosen = (yield* serverSettings.getSettings).coordinatorModelSelection;
    if (chosen === null) return;
    const preferred = yield* fallback.getCoordinatorPreferred;
    if (preferred === null || !modelSelectionsEqual(preferred, chosen)) {
      yield* fallback.updateCoordinatorPreference({ ...chosen, clearCooldown: false });
    }
    const shell = yield* threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
    if (shell === null || shell.deletedAt !== null) return;
    const { selection } = yield* fallback.resolveForCoordinator(chosen, {
      projectId: shell.projectId,
    });
    const target = selection ?? chosen;
    if (modelSelectionsEqual(shell.modelSelection, target)) return;
    yield* threads.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(
        `context-chosen-model:${target.model}:${yield* Clock.currentTimeMillis}`,
      ),
      threadId: CONTEXT_COORDINATOR_THREAD_ID,
      modelSelection: target,
    });
  }).pipe(
    Effect.catchTags({ OrchestratorProviderSelectionBusyError: () => Effect.void }),
    Effect.catchCause((cause) =>
      Effect.logWarning("context.usage_fallback.chosen_model_failed", { cause }),
    ),
  );
  yield* Stream.fromEffect(serverSettings.getSettings).pipe(
    Stream.concat(serverSettings.streamChanges),
    Stream.map((settings) => settings.coordinatorModelSelection),
    Stream.changesWith(
      (a, b) => a === b || (a !== null && b !== null && modelSelectionsEqual(a, b)),
    ),
    Stream.runForEach(() => applyChosenModel),
    forkParked,
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
      if (event.type !== "run.updated") {
        return Effect.void;
      }
      if (event.threadId !== CONTEXT_COORDINATOR_THREAD_ID) {
        if (event.payload.status === "failed") {
          return recordNonCoordinatorUsageLimit(event.threadId, event.payload.id).pipe(
            Effect.forkDetach,
            Effect.asVoid,
          );
        }
        return Effect.void;
      }
      if (event.payload.status === "failed") {
        return handleFailedRun(event.payload.id).pipe(
          Effect.andThen(applyChosenModel),
          Effect.forkDetach,
          Effect.asVoid,
        );
      }
      if (
        event.payload.status === "completed" ||
        event.payload.status === "interrupted" ||
        event.payload.status === "cancelled"
      ) {
        return clearActiveChainIfMatch(event.payload.userMessageId).pipe(
          Effect.andThen(applyChosenModel),
          Effect.forkDetach,
          Effect.asVoid,
        );
      }
      return Effect.void;
    }),
  );

  // The main chat is created before its provider has said which models the account has.
  // Only step down once authenticated and ready, and restore the preset if a temporary model gap resolves.
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  let steppedDownFrom: {
    readonly original: ModelSelection;
    readonly fallback: ModelSelection;
  } | null = null;
  const leaveMissingModel = Effect.fn("ContextUsageFallback.leaveMissingModel")(
    function* (providers: ReadonlyArray<ServerProvider>) {
      const shell = yield* threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
      if (shell === null || shell.deletedAt !== null) return;
      const provider = providers.find(
        (candidate) => candidate.instanceId === shell.modelSelection.instanceId,
      );
      if (
        provider === undefined ||
        !provider.enabled ||
        provider.auth.status !== "authenticated" ||
        provider.status !== "ready"
      ) {
        return;
      }
      if (steppedDownFrom !== null) {
        if (!modelSelectionsEqual(shell.modelSelection, steppedDownFrom.fallback)) {
          steppedDownFrom = null;
        } else if (
          provider.models.some((model) => model.slug === steppedDownFrom!.original.model)
        ) {
          const restored = steppedDownFrom.original;
          steppedDownFrom = null;
          yield* threads.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make(
              `context-restore-model:${shell.modelSelection.model}:${restored.model}:${yield* Clock.currentTimeMillis}`,
            ),
            threadId: CONTEXT_COORDINATOR_THREAD_ID,
            modelSelection: restored,
          });
          return;
        }
      }
      const settings = isCanonicalContextProviderId(shell.modelSelection.instanceId)
        ? undefined
        : yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      const available = availablePreset(shell.modelSelection, provider, "coordinator", settings);
      if (available === null) return;
      steppedDownFrom = { original: shell.modelSelection, fallback: available };
      yield* threads.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(
          `context-available-model:${shell.modelSelection.model}:${available.model}:${yield* Clock.currentTimeMillis}`,
        ),
        threadId: CONTEXT_COORDINATOR_THREAD_ID,
        modelSelection: available,
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("context.usage_fallback.available_model_failed", { cause }),
    ),
  );
  yield* Stream.fromEffect(providerRegistry.getProviders).pipe(
    Stream.concat(providerRegistry.streamChanges),
    Stream.runForEach(leaveMissingModel),
    forkParked,
  );

  // Startup reconciliation: recover a Coordinator usage-limit failure stranded by a restart.
  yield* Effect.gen(function* () {
    const shell = yield* threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
    if (
      shell !== null &&
      shell.deletedAt === null &&
      shell.status === "failed" &&
      shell.lastErrorClass === "usage_limit" &&
      shell.latestRunId !== null
    ) {
      yield* handleFailedRun(shell.latestRunId);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("context.usage_fallback.startup_reconcile_failed", { cause }),
    ),
    Effect.forkDetach,
  );
});

export const workerLayer = CONTEXT_MODE ? Layer.effectDiscard(makeCoordinatorWorker) : Layer.empty;
