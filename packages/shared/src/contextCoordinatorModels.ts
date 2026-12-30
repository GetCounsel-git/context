import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

/**
 * What Context's main chat runs on with each account, in the order a new install tries them. Setup
 * recommends the same.
 */
export const CONTEXT_COORDINATOR_MODELS: readonly [ModelSelection, ...ModelSelection[]] = [
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-6",
    options: [{ id: "effort", value: "low" }],
  },
  {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.2-sol",
    options: [{ id: "reasoningEffort", value: "low" }],
  },
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "medium" }],
  },
];

/** What setup recommends for the work the main chat hands off, in the same order. */
export const CONTEXT_WORKER_MODELS: readonly [ModelSelection, ...ModelSelection[]] = [
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-6",
    options: [{ id: "effort", value: "medium" }],
  },
  {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.2-sol",
    options: [{ id: "reasoningEffort", value: "high" }],
  },
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  },
];
