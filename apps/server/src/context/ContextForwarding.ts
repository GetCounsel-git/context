import { DESKTOP_REF_PREFIX } from "@t3tools/context-runtime";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import {
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
  OrchestratorMcpTarget,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  CONTEXT_MESSAGE_PREFIX,
  IS_LOCAL_CONTEXT_MODE,
  inboundAttribute,
  withDesktopMessageRef,
  isContextCoordinatorThread,
  isContextInboundMessage,
} from "./ContextMode.ts";
import {
  extractChildPromptScope,
  loadRecentCoordinatorContext,
  parseInboundMessageEnvelope,
  repliedMessageIdFromContext,
  resolveBatchScope,
  type ForwardedMessageAnchor,
} from "./ContextRecentHistory.ts";

const FORWARD_NOTE_MAX_CHARS = 1000;

const ForwardInput = Schema.Struct({
  messageRefs: Schema.NonEmptyArray(TrimmedNonEmptyString).annotate({
    description: "Copy each inbound_message ref once, in conversation order.",
  }),
  taskId: NodeId,
  note: Schema.optional(
    Schema.String.check(Schema.isMaxCodePoints(FORWARD_NOTE_MAX_CHARS)).pipe(
      Schema.decodeTo(TrimmedNonEmptyString),
    ),
  ).annotate({
    description: `Only off-chat routing or background not visible in recent user/Context messages (e.g. a notes folder, required provider, or newly updated preference). Recent same-scope chat context is attached automatically; never restate the request or prior chat. Max ${FORWARD_NOTE_MAX_CHARS} chars.`,
  }),
  title: OrchestratorMcpDelegateTaskInput.fields.title,
  target: Schema.optional(
    Schema.Struct({
      providerInstanceId: OrchestratorMcpTarget.fields.providerInstanceId,
      model: OrchestratorMcpTarget.fields.model,
      options: OrchestratorMcpTarget.fields.options,
    }),
  ),
});

export const ForwardUserMessageTool = Tool.make("forward_user_message", {
  description:
    "Forward the user's messages verbatim, including file IDs, reply context, and automatic recent same-scope conversation history. Pass taskId='new' to start an async worker with optional title and target. For follow-ups, reuse the returned taskId to steer mid-turn when possible, otherwise start or queue a turn (only intervening chat since the last forward is attached). Completion wakes you.",
  parameters: ForwardInput,
  success: Schema.Struct({
    taskId: NodeId,
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    delivery: OrchestratorMcpThreadSendResult.fields.delivery,
    status: Schema.String,
    link: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    OrchestratorMcpService.OrchestratorMcpService,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Forward user messages to a task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const quoteNote = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

export const forwardUserMessage = Effect.fn("Context.forwardUserMessage")(function* (
  input: typeof ForwardInput.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined || !isContextCoordinatorThread(scope.thread.threadId)) {
    return yield* failure(
      "capability_denied",
      "Only the Context Coordinator can forward user messages.",
    );
  }
  const { threadId } = scope.thread;
  const { messageRefs, taskId, note, title, target } = input;
  if (new Set(messageRefs).size !== messageRefs.length) {
    return yield* failure("invalid_request", "Include each message ref only once.");
  }
  if (taskId !== "new" && (title !== undefined || target !== undefined)) {
    return yield* failure("invalid_request", "Only a new task takes title or target.");
  }

  const threads = yield* ThreadManagementService.ThreadManagementService;
  // A desktop message's ref is made from its id; only an external channel's is in its text.
  const typed = IS_LOCAL_CONTEXT_MODE
    ? yield* threads
        .getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user"],
          messageIds: messageRefs
            .filter((ref) => ref.startsWith(DESKTOP_REF_PREFIX))
            .map((ref) => MessageId.make(ref.slice(DESKTOP_REF_PREFIX.length))),
        })
        .pipe(
          Effect.mapError(() => failure("orchestration_error", "Could not read desktop messages.")),
        )
    : { messages: [] };
  const typedByRef = new Map(
    typed.messages
      .filter(
        (message) =>
          message.createdBy === "user" &&
          message.creationSource !== "server" &&
          message.scheduledTaskId === undefined,
      )
      .map((message) => [
        `${DESKTOP_REF_PREFIX}${message.id}`,
        {
          message,
          envelope: withDesktopMessageRef(
            message,
            projectComposerContextForProvider({
              text: message.text,
              records: message.context?.records ?? [],
            }),
          ),
        },
      ]),
  );
  const refs = messageRefs.map((ref) => inboundAttribute("ref", ref));
  const { messages } = yield* threads
    .getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      messageTextContainsAny: refs,
    })
    .pipe(
      Effect.mapError(() => failure("orchestration_error", "Could not read inbound messages.")),
    );

  // Only the server-generated opening line can identify a message. Its body can quote any ref.
  const inbound = messages.filter(
    (message) =>
      isContextInboundMessage(message) &&
      message.id.startsWith(CONTEXT_MESSAGE_PREFIX) &&
      message.text.startsWith("<inbound_message "),
  );
  const envelopes: string[] = [];
  const forwardedAnchors: ForwardedMessageAnchor[] = [];
  for (const [index, attribute] of refs.entries()) {
    const desktop = typedByRef.get(messageRefs[index]!);
    if (desktop !== undefined) {
      envelopes.push(desktop.envelope);
      forwardedAnchors.push({
        messageId: desktop.message.id,
        scope: "dm",
        replyToRef: repliedMessageIdFromContext(desktop.message.context),
        timestampMs: DateTime.toEpochMillis(desktop.message.createdAt),
      });
      continue;
    }
    const matches = inbound.filter(({ text }) => {
      const header = text.slice(0, text.indexOf("\n"));
      return header.includes(attribute) && !header.includes(inboundAttribute("channel", "system"));
    });
    const match = matches[0];
    if (match === undefined || matches.length !== 1) {
      return yield* failure(
        "invalid_request",
        `User message ref ${messageRefs[index]} ${match === undefined ? "not found" : "is ambiguous"}. Nothing was forwarded.`,
      );
    }
    envelopes.push(match.text);
    const parsed = parseInboundMessageEnvelope(match.text);
    forwardedAnchors.push({
      messageId: match.id,
      scope: parsed.scope,
      replyToRef: parsed.replyTo,
      timestampMs: parsed.timestampMs ?? DateTime.toEpochMillis(match.createdAt),
    });
  }

  const batchScope = resolveBatchScope(forwardedAnchors);
  if (batchScope === null) {
    return yield* failure(
      "invalid_request",
      "Cannot forward messages from different conversation scopes together.",
    );
  }

  let targetChild: { readonly taskId: string; readonly childThreadId: ThreadId } | undefined;
  if (taskId !== "new") {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"], {
        subagentIds: [taskId],
      })
      .pipe(Effect.mapError(() => failure("orchestration_error", "Could not read the task.")));
    const child = subagents.find((task) => task.id === taskId && task.origin === "app_owned");
    if (child?.childThreadId == null) {
      return yield* failure("task_not_found", `No local Coordinator task with id ${taskId}.`);
    }
    const childScope = extractChildPromptScope(child.prompt);
    if (childScope !== undefined && childScope !== batchScope) {
      return yield* failure(
        "invalid_request",
        "Cannot forward messages into a task started in a different conversation scope.",
      );
    }
    targetChild = { taskId, childThreadId: child.childThreadId };
  }

  const recentConversation = yield* loadRecentCoordinatorContext({
    threadId,
    forwardedMessages: forwardedAnchors,
    ...(targetChild === undefined ? {} : { targetChild }),
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to load recent Coordinator context for forward_user_message", {
        cause,
      }).pipe(Effect.as("")),
    ),
  );

  const message = [
    "[T3 Code: Forwarded verbatim from the user by the Context Coordinator.]",
    ...(recentConversation ? [recentConversation] : []),
    ...(note === undefined ? [] : [`[Coordinator background] ${quoteNote(note)}`]),
    ...envelopes,
  ].join("\n\n");
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  if (targetChild === undefined) {
    const task = yield* service.delegateTask(
      scope,
      { task: message, title, target, mode: "async", sourceMessageRef: messageRefs[0] },
      "user",
    );
    if (task.childThreadId === null) {
      return yield* failure("orchestration_error", "Expected a local task.");
    }
    return {
      taskId: task.taskId,
      threadId: task.childThreadId,
      runId: task.childRunId,
      status: task.status,
      delivery: "started" as const,
      link: task.link,
    };
  }
  const sent = yield* service.sendToThread(
    scope,
    { threadId: targetChild.childThreadId, message, mode: "auto" },
    "user",
  );
  const { threadId: childThreadId, runId, status, delivery, link } = sent;
  return { taskId: sent.taskId ?? taskId, threadId: childThreadId, runId, status, delivery, link };
});
