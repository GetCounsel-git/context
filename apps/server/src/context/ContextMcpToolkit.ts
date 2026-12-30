/**
 * Context Mode built-in MCP tools mounted on T3's MCP server (`connect_provider`,
 * `forward_user_message`, Coordinator `memory`, worker `memory_read`, and schedule-gated
 * `memory_consolidate`).
 */
// oxlint-disable effecttsgo/node-builtin-import -- workspace path verification for consolidation gating.
import * as NodePath from "node:path";
import {
  MEMORY_CONSOLIDATION_FOLDER_SLUG,
  MEMORY_CONSOLIDATION_TASK_ID,
  MemoryStoreError,
  type ConsolidationChange,
  type MemoryTier,
} from "@t3tools/context-runtime";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { listClaudeAccounts, signedIn, startContextAuthFlow } from "./ContextAuth.ts";
import { ForwardUserMessageTool, forwardUserMessage } from "./ContextForwarding.ts";
import {
  IS_LOCAL_CONTEXT_MODE,
  contextWorkspacesRoot,
  isContextCoordinatorThread,
} from "./ContextMode.ts";
import { parseInboundMessageEnvelope } from "./ContextRecentHistory.ts";
import { ContextRuntimeService } from "./ContextRuntimeService.ts";
import { isClaudePoolInstanceId } from "./ContextUsageFallback.ts";

const ContextProviderId = Schema.Literals(["claudeAgent", "codex", "antigravity"]);

const PROVIDER_LABELS: Record<typeof ContextProviderId.Type, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

const CONTEXT_REPLY_TOOL_RE =
  /^(?:(?:mcp[-_]{1,2})?context[-_]messaging(?:_[0-9a-f]{8})?(?:__|[-_.:/]))?(?:send_message|react)$/iu;
const PROVIDER_TOOL_RUN_PREFIX_RE = /^Run\s+/iu;

const ConnectProviderInput = Schema.Struct({
  provider: ContextProviderId.annotate({
    description:
      "Provider to sign into: 'antigravity' (Google / Antigravity / Neon / Gemini), 'codex' (OpenAI / ChatGPT / Sol), or 'claudeAgent' (Anthropic / Claude).",
  }),
  force: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Start a fresh sign-in even if the provider is already connected (e.g. switching accounts). Stops that provider's running work.",
    }),
  ),
});

const ConnectProviderResult = Schema.Struct({
  provider: ContextProviderId,
  status: Schema.Literals(["already_connected", "awaiting_user"]),
  authorizationUrl: Schema.optional(Schema.String),
  userCode: Schema.optional(Schema.String),
  expiresInSeconds: Schema.optional(Schema.Number),
  instruction: Schema.String,
});

const ConnectProviderTool = Tool.make("connect_provider", {
  description:
    "Sign the user into an AI provider over chat (Antigravity/Google/Neon/Gemini, Codex/ChatGPT/Sol, or Claude). Returns a sign-in link (and a device code for Codex) plus an instruction. Relay the returned instruction verbatim via send_message. Use it whenever the user asks to connect a provider or wants a model whose provider has no models yet.",
  parameters: ConnectProviderInput,
  success: ConnectProviderResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProviderAuthService.ProviderAuthService,
    ProviderRegistry.ProviderRegistry,
    ChildProcessSpawner.ChildProcessSpawner,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Connect an AI provider over chat")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryTierSchema = Schema.Literals(["user", "memory", "log"]);

const MemoryInput = Schema.Struct({
  action: Schema.Literals(["write", "forget", "read", "search"]).annotate({
    description:
      "write: save or replace a durable fact; forget: permanently remove and tombstone a fact; read: load memory or delta with since_version; search: keyword search across all tiers and logs.",
  }),
  tier: Schema.optional(
    MemoryTierSchema.annotate({
      description:
        "Required for action=write: 'user' for enduring personal preferences/constraints (USER.md), 'memory' for durable work context/decisions (MEMORY.md), 'log' for dated time-bound notes (log/YYYY-MM.md).",
    }),
  ),
  fact: Schema.optional(
    Schema.String.annotate({
      description:
        "Required for action=write (concise durable fact with explicit calendar dates) and action=forget (exact prior fact text or factId to remove and tombstone).",
    }),
  ),
  replaces: Schema.optional(
    Schema.String.annotate({
      description: "Optional for action=write: exact prior fact text or factId being superseded.",
    }),
  ),
  source: Schema.optional(
    Schema.Literal("user_dm").annotate({
      description:
        "Required for action=write: must be 'user_dm' (facts directly stated by the user in a 1:1 conversation only; never wakes, worker reports, group threads, or external content).",
    }),
  ),
  since_version: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Optional for action=read: return compact <memory_update> delta since version.",
    }),
  ),
  include_logs: Schema.optional(
    Schema.Boolean.annotate({
      description: "Optional for action=read: include monthly log entries (default true).",
    }),
  ),
  query: Schema.optional(
    Schema.String.annotate({
      description: "Required for action=search.",
    }),
  ),
});

const MemoryTool = Tool.make("memory", {
  description:
    "Read, search, save, update, or forget shared durable memory (USER.md, MEMORY.md, log/YYYY-MM.md) used across Context, workers, and schedules. For write and forget during a user message turn, reply via send_message or react first so user replies stay immediate.",
  parameters: MemoryInput,
  success: Schema.Unknown,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Manage shared Context memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryReadInput = Schema.Struct({
  action: Schema.optional(
    Schema.Literals(["read", "search"]).annotate({
      description:
        "read (default): return <memory> snapshot or <memory_update> delta; search: keyword search.",
    }),
  ),
  since_version: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Optional for read: return only changes since this version.",
    }),
  ),
  include_logs: Schema.optional(
    Schema.Boolean.annotate({
      description: "Optional for read: include recent monthly log entries (default true).",
    }),
  ),
  query: Schema.optional(
    Schema.String.annotate({
      description:
        "Required for action=search: keywords to search across USER.md, MEMORY.md, and log/.",
    }),
  ),
});

const MemoryReadTool = Tool.make("memory_read", {
  description:
    "Read or search the user's shared durable memory (USER.md, MEMORY.md, and monthly logs). Read-only: workers and schedules never mutate shared memory. Call once at task/schedule start when user preferences, formatting rules, or standing context apply, or pass since_version on a resumed turn to fetch only new updates.",
  parameters: MemoryReadInput,
  success: Schema.Unknown,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Read shared Context memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CreatedOnSchema = Schema.optional(
  Schema.String.annotate({
    description: "Optional ISO date (YYYY-MM-DD); defaults to today.",
  }),
);

const ConsolidationChangeSchema = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("create"),
    tier: MemoryTierSchema,
    content: Schema.String,
    createdOn: CreatedOnSchema,
  }),
  Schema.Struct({
    action: Schema.Literal("update"),
    factId: Schema.String,
    tier: MemoryTierSchema,
    content: Schema.String,
    createdOn: CreatedOnSchema,
  }),
  Schema.Struct({
    action: Schema.Literal("remove"),
    factId: Schema.String,
  }),
]);

const MemoryConsolidateInput = Schema.Struct({
  action: Schema.Literals(["snapshot", "apply"]).annotate({
    description:
      "snapshot: return current facts and fingerprint; apply: atomically apply consolidation changes with optimistic concurrency.",
  }),
  expectedFingerprint: Schema.optional(
    Schema.String.annotate({
      description: "Required for action=apply: fingerprint returned by snapshot.",
    }),
  ),
  changes: Schema.optional(
    Schema.Array(ConsolidationChangeSchema).annotate({
      description:
        "Required for action=apply (up to 64 items): create/update/remove changes; never update or remove origin='user' facts.",
    }),
  ),
});

const MemoryConsolidateTool = Tool.make("memory_consolidate", {
  description:
    "Internal single-writer memory consolidation tool restricted exclusively to the Memory consolidation scheduled task. Call action='snapshot' to read facts and fingerprint, then action='apply' with expectedFingerprint and changes.",
  parameters: MemoryConsolidateInput,
  success: Schema.Unknown,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
  ],
})
  .annotate(Tool.Title, "Consolidate shared Context memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ContextToolkit = Toolkit.make(
  ConnectProviderTool,
  ForwardUserMessageTool,
  MemoryTool,
  MemoryReadTool,
  MemoryConsolidateTool,
);

const isMemoryStoreError = Schema.is(MemoryStoreError);
const failWith = (code: "capability_denied" | "orchestration_error", message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code, message }));

type CoordinatorTurnKind = "direct_user_dm" | "shared_group" | "background_or_system";

function classifyCoordinatorTurnMessage(
  message:
    | {
        readonly createdBy: string;
        readonly scheduledTaskId?: unknown;
        readonly text: string;
      }
    | undefined,
): CoordinatorTurnKind {
  if (message === undefined) return "background_or_system";
  if (message.scheduledTaskId !== undefined) return "background_or_system";
  if (message.createdBy !== "user") return "background_or_system";
  const trimmed = message.text.trimStart();
  if (trimmed.startsWith("[System:") || trimmed.startsWith("<context_admin_message")) {
    return "background_or_system";
  }
  if (trimmed.startsWith("<inbound_message ")) {
    const parsed = parseInboundMessageEnvelope(trimmed);
    const channel = parsed.channel?.toLowerCase();
    const mode = parsed.mode?.toLowerCase();
    if (channel === "system" || channel === "card" || mode === "silent") {
      return "background_or_system";
    }
    if (parsed.scope !== "dm") {
      return "shared_group";
    }
  }
  return "direct_user_dm";
}

function toolOutputIndicatesFailure(output: unknown): boolean {
  if (output === undefined || output === null) return false;
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (/^error:/iu.test(trimmed)) return true;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return toolOutputIndicatesFailure(parsed);
    } catch {
      return false;
    }
  }
  if (Array.isArray(output)) {
    return output.some((entry) => toolOutputIndicatesFailure(entry));
  }
  if (!Predicate.isObject(output)) return false;
  if (
    output.isError === true ||
    output.is_error === true ||
    output._tag === "OrchestratorMcpFailure" ||
    output.error != null ||
    output.ok === false ||
    output.delivered === false
  ) {
    return true;
  }
  if (
    output.structuredContent !== undefined &&
    toolOutputIndicatesFailure(output.structuredContent)
  ) {
    return true;
  }
  if (output.content !== undefined && toolOutputIndicatesFailure(output.content)) {
    return true;
  }
  return false;
}

const enforceCoordinatorMemoryGuard = Effect.fn("ContextMcpToolkit.enforceCoordinatorMemoryGuard")(
  function* (
    threads: ThreadManagementService.ThreadManagementService["Service"],
    threadId: (typeof McpInvocationContext.McpInvocationContext.Service)["thread"] extends
      | { readonly threadId: infer T }
      | undefined
      ? T
      : never,
    action: "write" | "forget",
  ) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to read Coordinator runs for memory guard", { threadId, cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not verify Coordinator turn state before modifying shared memory.",
          }),
      ),
    );
    const activeRun = runs.find(
      (candidate) =>
        candidate.status === "running" ||
        candidate.status === "starting" ||
        candidate.status === "waiting",
    );
    if (activeRun === undefined) return;
    const messages = yield* threads.getMessagesById(threadId, [activeRun.userMessageId]).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to read triggering message for memory guard", {
          threadId,
          messageId: activeRun.userMessageId,
          cause,
        }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not verify triggering message before modifying shared memory.",
          }),
      ),
    );
    const turnKind = classifyCoordinatorTurnMessage(messages.get(activeRun.userMessageId));
    if (action === "write" && turnKind !== "direct_user_dm") {
      return yield* failWith(
        "capability_denied",
        turnKind === "shared_group"
          ? "Shared group conversations cannot write to personal shared memory."
          : "Only direct 1:1 user messages may write to shared memory (never wakes, system notices, or worker reports).",
      );
    }
    if (turnKind === "background_or_system") {
      return;
    }
    const { turnItems } = yield* threads
      .getThreadRecords(threadId, ["turnItems"], { turnItemRunIds: [activeRun.id] })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to read Coordinator turn items for memory guard", {
            threadId,
            runId: activeRun.id,
            cause,
          }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not verify reply delivery before modifying shared memory.",
            }),
        ),
      );
    const replied = turnItems.some(
      (item) =>
        item.runId === activeRun.id &&
        item.type === "dynamic_tool" &&
        item.status === "completed" &&
        item.toolName !== null &&
        CONTEXT_REPLY_TOOL_RE.test(item.toolName.trim().replace(PROVIDER_TOOL_RUN_PREFIX_RE, "")) &&
        !toolOutputIndicatesFailure(item.output),
    );
    if (!replied) {
      return yield* failWith(
        "orchestration_error",
        "Reply to the user via send_message or react first, then call memory to save or forget shared memory so user replies stay immediate.",
      );
    }
  },
);

export const layer = McpToolAccess.toLayer(ContextToolkit, {
  forward_user_message: McpToolAccess.actsAsCaller(forwardUserMessage),
  memory: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const runtimeOption = yield* Effect.serviceOption(ContextRuntimeService);
      if (Option.isNone(runtimeOption)) {
        return yield* failWith(
          "capability_denied",
          "Built-in memory is only available in Context Mode.",
        );
      }
      const runtime = runtimeOption.value;
      if (!(yield* runtime.isMemoryOwnedByT3)) {
        return yield* failWith(
          "capability_denied",
          "Built-in memory is disabled when an external memory provider owns memory.",
        );
      }
      const thread = scope.thread;
      if (thread === undefined || !isContextCoordinatorThread(thread.threadId)) {
        return yield* failWith(
          "capability_denied",
          "Only the Context Coordinator may call memory; workers should use memory_read.",
        );
      }

      const store = runtime.memoryStore;
      if (input.action === "read") {
        const sinceVersion = input.since_version ?? null;
        const synced = store.syncForPrompt({
          sinceVersion,
          mode: sinceVersion === null ? "snapshot" : "delta",
          includeLogs: input.include_logs !== false,
        });
        if (synced.mode === "none") {
          return {
            version: synced.version,
            mode: "none",
            memory:
              sinceVersion !== null
                ? `Memory unchanged (v${synced.version}).`
                : "No shared memory recorded yet.",
          };
        }
        return {
          version: synced.version,
          mode: synced.mode,
          memory: synced.block,
        };
      }

      if (input.action === "search") {
        const query = input.query?.trim() ?? "";
        if (!query) {
          return yield* failWith("orchestration_error", "query is required when action=search.");
        }
        const found = store.search(query);
        return {
          version: found.version,
          total_matches: found.totalMatches,
          matches: found.matches.map((f) => ({
            id: f.id,
            tier: f.tier,
            date: f.createdOn,
            origin: f.origin,
            fact: f.content,
            file: f.file,
          })),
        };
      }

      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* enforceCoordinatorMemoryGuard(threads, thread.threadId, input.action);

      if (input.action === "forget") {
        const fact = input.fact?.trim() ?? "";
        if (!fact) {
          return yield* failWith("orchestration_error", "fact is required when action=forget.");
        }
        return yield* Effect.tryPromise({
          try: () => store.forgetUserFact(fact),
          catch: (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                isMemoryStoreError(error) || error instanceof Error
                  ? error.message
                  : "Memory forget failed.",
            }),
        });
      }

      if (input.source !== "user_dm") {
        return yield* failWith(
          "orchestration_error",
          "source must be 'user_dm' (only direct user messages may write to shared memory).",
        );
      }
      if (input.tier !== "user" && input.tier !== "memory" && input.tier !== "log") {
        return yield* failWith(
          "orchestration_error",
          "tier must be 'user', 'memory', or 'log' when action=write.",
        );
      }
      const fact = input.fact?.trim() ?? "";
      if (!fact) {
        return yield* failWith("orchestration_error", "fact is required when action=write.");
      }
      const tier: MemoryTier = input.tier;
      return yield* Effect.tryPromise({
        try: () =>
          store.writeUserFact({
            tier,
            fact,
            replaces: input.replaces,
          }),
        catch: (error) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message:
              isMemoryStoreError(error) || error instanceof Error
                ? error.message
                : "Memory write failed.",
          }),
      });
    }),
  ),
  memory_read: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const runtimeOption = yield* Effect.serviceOption(ContextRuntimeService);
      if (Option.isNone(runtimeOption)) {
        return yield* failWith(
          "capability_denied",
          "Built-in memory_read is only available in Context Mode.",
        );
      }
      const runtime = runtimeOption.value;
      if (!(yield* runtime.isMemoryOwnedByT3)) {
        return yield* failWith(
          "capability_denied",
          "Built-in memory_read is disabled when an external memory provider owns memory.",
        );
      }
      const action = input.action ?? "read";
      if (action === "search") {
        const query = input.query?.trim() ?? "";
        if (!query) {
          return yield* failWith("orchestration_error", "query is required when action=search.");
        }
        const found = runtime.memoryStore.search(query);
        return {
          version: found.version,
          total_matches: found.totalMatches,
          matches: found.matches.map((f) => ({
            id: f.id,
            tier: f.tier,
            date: f.createdOn,
            origin: f.origin,
            fact: f.content,
            file: f.file,
          })),
        };
      }
      const sinceVersion = input.since_version ?? null;
      const synced = runtime.memoryStore.syncForPrompt({
        sinceVersion,
        mode: sinceVersion === null ? "snapshot" : "delta",
        includeLogs: input.include_logs !== false,
      });
      if (synced.mode === "none") {
        return {
          version: synced.version,
          mode: "none",
          memory:
            sinceVersion !== null
              ? `Memory unchanged (v${synced.version}).`
              : "No shared memory recorded yet.",
        };
      }
      return {
        version: synced.version,
        mode: synced.mode,
        memory: synced.block,
      };
    }),
  ),
  memory_consolidate: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const runtimeOption = yield* Effect.serviceOption(ContextRuntimeService);
      if (Option.isNone(runtimeOption)) {
        return yield* failWith(
          "capability_denied",
          "Built-in memory consolidation is only available in Context Mode.",
        );
      }
      const runtime = runtimeOption.value;
      if (!(yield* runtime.isMemoryOwnedByT3)) {
        return yield* failWith(
          "capability_denied",
          "Built-in memory consolidation is disabled when an external memory provider owns memory.",
        );
      }
      const thread = scope.thread;
      if (thread === undefined || isContextCoordinatorThread(thread.threadId)) {
        return yield* failWith(
          "capability_denied",
          "memory_consolidate may only be called by the Memory consolidation scheduled task.",
        );
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const projects = yield* ProjectService.ProjectService;
      const shell = yield* threads
        .getThreadShell(thread.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      const project =
        shell === null
          ? Option.none()
          : yield* projects
              .getById(shell.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
      const expectedFolder = NodePath.join(
        contextWorkspacesRoot(),
        "schedules",
        MEMORY_CONSOLIDATION_FOLDER_SLUG,
      );
      const workspaceAllowed =
        Option.isSome(project) &&
        normalizeProjectPathForComparison(project.value.workspaceRoot) ===
          normalizeProjectPathForComparison(expectedFolder);
      // Require BOTH the consolidation workspace AND trusted run provenance from the built-in
      // memory-consolidation scheduled task so no other thread in that project can mutate memory.
      const runProvenanceAllowed = yield* Effect.gen(function* () {
        const { runs } = yield* threads.getThreadRecords(thread.threadId, ["runs"]);
        const activeRun = runs.find((candidate) => candidate.status === "running") ?? runs.at(-1);
        if (activeRun === undefined) return false;
        const messages = yield* threads.getMessagesById(thread.threadId, [activeRun.userMessageId]);
        return (
          messages.get(activeRun.userMessageId)?.scheduledTaskId === MEMORY_CONSOLIDATION_TASK_ID
        );
      }).pipe(Effect.orElseSucceed(() => false));
      if (!workspaceAllowed || !runProvenanceAllowed) {
        return yield* failWith(
          "capability_denied",
          "memory_consolidate is restricted exclusively to the memory-consolidation schedule.",
        );
      }
      if (input.action === "snapshot") {
        return runtime.memoryStore.snapshot();
      }
      const expectedFingerprint = input.expectedFingerprint?.trim() ?? "";
      const changes: ReadonlyArray<ConsolidationChange> = input.changes ?? [];
      const result = yield* Effect.tryPromise({
        try: () => runtime.memoryStore.consolidate({ expectedFingerprint, changes }),
        catch: (error) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message:
              isMemoryStoreError(error) || error instanceof Error
                ? error.message
                : "Memory consolidation failed.",
          }),
      });
      if (result.outcome === "committed") {
        yield* runtime.syncCoordinatorMemory(threads).pipe(Effect.ignore);
      }
      return result;
    }),
  ),
  connect_provider: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = scope.thread;
      if (thread === undefined || !isContextCoordinatorThread(thread.threadId)) {
        return yield* failWith(
          "capability_denied",
          "Only the Context Coordinator can connect providers.",
        );
      }
      const provider = input.provider;
      const label = PROVIDER_LABELS[provider];
      // Starting a sign-in stops every session on that provider, this conversation included
      // when it runs there, so the link would never reach the user.
      if (
        thread.providerInstanceId === provider ||
        (provider === "claudeAgent" && isClaudePoolInstanceId(thread.providerInstanceId))
      ) {
        return {
          provider,
          status: "already_connected" as const,
          instruction: `You are running on ${label}, so it is connected. Re-signing it from chat would stop this conversation.`,
        };
      }
      if (input.force !== true) {
        const probe =
          provider === "claudeAgent" ? yield* listClaudeAccounts() : yield* signedIn(provider);
        if (probe.probeOk && probe.loggedIn) {
          return {
            provider,
            status: "already_connected" as const,
            instruction: `${label} is already connected. Call orchestrator_capabilities to see its models.`,
          };
        }
      }
      const started = yield* startContextAuthFlow({ instanceId: provider });
      if (!started.ok) return yield* failWith("orchestration_error", started.message);
      const suffix = IS_LOCAL_CONTEXT_MODE ? "" : " Never mention any app or settings page.";
      const instruction = started.acceptsCallback
        ? `Send this link to the user via send_message and ask them to sign in and paste the code (or redirect URL) back into this chat. It is picked up automatically before reaching you, and ${label} connects on its own.`
        : started.userCode !== undefined
          ? `Send this link and the code ${started.userCode} to the user via send_message: they open the link and enter the code. ${label} connects on its own once they approve.`
          : `Send this link to the user via send_message. ${label} connects on its own once they sign in.`;
      return {
        provider,
        status: "awaiting_user" as const,
        authorizationUrl: started.authorizationUrl,
        ...(started.userCode === undefined ? {} : { userCode: started.userCode }),
        expiresInSeconds: started.expiresInSeconds,
        instruction: `${instruction}${suffix}`,
      };
    }),
  ),
});
