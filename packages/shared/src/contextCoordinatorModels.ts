import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

export type ContextPresetRole = "coordinator" | "schedule";

export type ContextReasoningOptionId = "effort" | "reasoningEffort" | "thought_level";

export interface ContextModelEffortPreset {
  readonly model: string;
  readonly effort: string;
}

export interface ContextProviderRecommendedPresets {
  readonly coordinator: ContextModelEffortPreset;
  readonly schedule: ContextModelEffortPreset;
}

interface CanonicalProviderPreset {
  readonly instanceId: ProviderInstanceId;
  readonly optionId: ContextReasoningOptionId;
  readonly coordinator: ContextModelEffortPreset;
  readonly schedule: ContextModelEffortPreset;
  readonly worker: ContextModelEffortPreset;
}

const CLAUDE_PRESET: CanonicalProviderPreset = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  optionId: "effort",
  coordinator: { model: "claude-opus-5-6", effort: "low" },
  schedule: { model: "claude-opus-5-6", effort: "medium" },
  worker: { model: "claude-opus-5-6", effort: "medium" },
};

const CODEX_PRESET: CanonicalProviderPreset = {
  instanceId: ProviderInstanceId.make("codex"),
  optionId: "reasoningEffort",
  coordinator: { model: "gpt-6.2-sol", effort: "low" },
  schedule: { model: "gpt-6.2-sol", effort: "medium" },
  worker: { model: "gpt-6.2-sol", effort: "high" },
};

const ANTIGRAVITY_PRESET: CanonicalProviderPreset = {
  instanceId: ProviderInstanceId.make("antigravity"),
  optionId: "thought_level",
  coordinator: { model: "gemini-4-neon", effort: "medium" },
  schedule: { model: "gemini-4-neon", effort: "high" },
  worker: { model: "gemini-4-neon", effort: "high" },
};

const CANONICAL_PROVIDER_PRESETS: readonly [CanonicalProviderPreset, ...CanonicalProviderPreset[]] =
  [CLAUDE_PRESET, CODEX_PRESET, ANTIGRAVITY_PRESET];

const CANONICAL_PRESETS_BY_ID: ReadonlyMap<string, CanonicalProviderPreset> = new Map(
  CANONICAL_PROVIDER_PRESETS.map((entry) => [entry.instanceId, entry] as const),
);

/** Reasoning effort option IDs used across the canonical Context providers. */
export const CONTEXT_REASONING_OPTION_IDS: ReadonlySet<string> = new Set(
  CANONICAL_PROVIDER_PRESETS.map((entry) => entry.optionId),
);

const CLAUDE_POOL_INSTANCE_ID_RE = /^claudeAgent_[A-Za-z0-9_-]{1,32}$/u;

export const isCanonicalContextProviderId = (instanceId: string): boolean =>
  CANONICAL_PRESETS_BY_ID.has(instanceId);

export const isClaudePoolInstanceId = (instanceId: string): boolean =>
  instanceId === CLAUDE_PRESET.instanceId || CLAUDE_POOL_INSTANCE_ID_RE.test(instanceId);

const toRoleSelection = (
  entry: CanonicalProviderPreset,
  role: "coordinator" | "schedule" | "worker",
): ModelSelection => ({
  instanceId: entry.instanceId,
  model: entry[role].model,
  options: [{ id: entry.optionId, value: entry[role].effort }],
});

const mapNonEmpty = <T, R>(
  items: readonly [T, ...T[]],
  fn: (item: T) => R,
): readonly [R, ...R[]] => [fn(items[0]), ...items.slice(1).map(fn)];

/**
 * What Context's main chat runs on with each account, in the order a new install tries them. Setup
 * recommends the same.
 */
export const CONTEXT_COORDINATOR_MODELS: readonly [ModelSelection, ...ModelSelection[]] =
  mapNonEmpty(CANONICAL_PROVIDER_PRESETS, (entry) => toRoleSelection(entry, "coordinator"));

/** What Context recommends for scheduled tasks with each account, in the same order. */
export const CONTEXT_SCHEDULE_MODELS: readonly [ModelSelection, ...ModelSelection[]] = mapNonEmpty(
  CANONICAL_PROVIDER_PRESETS,
  (entry) => toRoleSelection(entry, "schedule"),
);

/** What setup recommends for the work the main chat hands off, in the same order. */
export const CONTEXT_WORKER_MODELS: readonly [ModelSelection, ...ModelSelection[]] = mapNonEmpty(
  CANONICAL_PROVIDER_PRESETS,
  (entry) => toRoleSelection(entry, "worker"),
);

export interface ResolveContextPresetOptions {
  readonly driver?: string | undefined;
}

const resolveCanonicalEntry = (
  instanceId: string,
  driver?: string,
): CanonicalProviderPreset | null => {
  const direct = CANONICAL_PRESETS_BY_ID.get(instanceId);
  if (direct !== undefined) return direct;
  if (driver !== undefined) {
    return CANONICAL_PRESETS_BY_ID.get(driver) ?? null;
  }
  if (isClaudePoolInstanceId(instanceId)) return CLAUDE_PRESET;
  return null;
};

const toRecommendedPresets = (
  entry: CanonicalProviderPreset,
): ContextProviderRecommendedPresets => ({
  coordinator: { ...entry.coordinator },
  schedule: { ...entry.schedule },
});

/**
 * Resolves the canonical reasoning effort option ID for a provider instance, or `null` when the
 * provider has no canonical preset.
 */
export function getRecommendedContextOptionId(
  instanceId: string,
  driver?: string,
): ContextReasoningOptionId | null {
  return resolveCanonicalEntry(instanceId, driver)?.optionId ?? null;
}

/**
 * Resolves the canonical recommended coordinator and schedule presets for a provider instance, or
 * `null` when the provider has no canonical preset.
 */
export function getRecommendedContextPreset(
  instanceId: string,
  options?: ResolveContextPresetOptions,
): ContextProviderRecommendedPresets | null {
  const entry = resolveCanonicalEntry(instanceId, options?.driver);
  return entry === null ? null : toRecommendedPresets(entry);
}

/**
 * Resolves the canonical `ModelSelection` (model plus reasoning effort option) for a provider
 * instance and role, or `null` when the provider has no canonical preset.
 */
export function getRecommendedContextModelSelection(
  instanceId: ProviderInstanceId,
  role: ContextPresetRole,
  options?: ResolveContextPresetOptions,
): ModelSelection | null {
  const entry = resolveCanonicalEntry(instanceId, options?.driver);
  if (entry === null) return null;
  return {
    instanceId,
    model: entry[role].model,
    options: [{ id: entry.optionId, value: entry[role].effort }],
  };
}

/**
 * Returns the canonical recommended preset map keyed by provider instance ID, optionally including
 * the configured host fallback provider when it resolves to a canonical preset.
 */
export function getRecommendedContextPresets(options?: {
  readonly fallbackProviderInstanceId?: ProviderInstanceId | null | undefined;
  readonly fallbackProviderDriver?: string | undefined;
}): Record<string, ContextProviderRecommendedPresets> {
  const entries: Array<[string, ContextProviderRecommendedPresets]> =
    CANONICAL_PROVIDER_PRESETS.map((entry) => [entry.instanceId, toRecommendedPresets(entry)]);
  const seen = new Set<string>(entries.map(([key]) => key));
  const fallbackId = options?.fallbackProviderInstanceId;
  if (fallbackId != null && !seen.has(fallbackId)) {
    const fallbackPreset = getRecommendedContextPreset(fallbackId, {
      driver: options?.fallbackProviderDriver,
    });
    if (fallbackPreset !== null) {
      entries.push([fallbackId, fallbackPreset]);
    }
  }
  return Object.fromEntries(entries);
}
