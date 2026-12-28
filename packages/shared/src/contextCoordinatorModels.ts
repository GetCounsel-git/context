import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

/** What Context's main chat runs on with each account, in the order a new install tries them. */
export const CONTEXT_COORDINATOR_MODELS: readonly [ModelSelection, ...ModelSelection[]] = [
  { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" },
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
