/**
 * Built-in in-process `context_messaging` MCP HTTP endpoint (`/mcp/context-messaging`).
 * Authenticated exclusively by the Coordinator's `McpSessionRegistry` bearer token.
 */
import { DesktopMessagingError } from "@t3tools/context-runtime";
import * as FileSystem from "effect/FileSystem";
import {
  attachmentFileExtension,
  createAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { findContextApps } from "@t3tools/shared/contextConnectorPages";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ContextConnectors } from "./ContextConnectors.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  IS_LOCAL_CONTEXT_MODE,
  isContextCoordinatorThread,
} from "./ContextMode.ts";
import { ContextRuntimeService } from "./ContextRuntimeService.ts";

/** Whose apps the main chat can offer to connect. */
const mainChatService = Effect.gen(function* () {
  const connectors = yield* Effect.serviceOption(ContextConnectors);
  if (Option.isNone(connectors)) return null;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const main = yield* threads
    .getThreadShell(CONTEXT_COORDINATOR_THREAD_ID)
    .pipe(Effect.orElseSucceed(() => null));
  return yield* connectors.value.service(
    main === null ? {} : { instanceId: main.modelSelection.instanceId },
  );
});

class ContextMessagingCallError extends Schema.TaggedError<ContextMessagingCallError>()(
  "ContextMessagingCallError",
  { message: Schema.String },
) {}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isDesktopMessagingError = Schema.is(DesktopMessagingError);

export const CONTEXT_MESSAGING_MCP_PATH = "/mcp/context-messaging";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" };

const SEND_MESSAGE_TOOL = {
  name: "send_message",
  description:
    "Send a message to the user in Context Desktop chat. Pass replyToRef when answering a specific message ref so your reply threads under it. Pass absolute local file paths under the workspace or temp directory in attach_local_paths (up to 5 files, 25 MiB each) to attach files. Name apps in connect_apps to put a Connect button for each under the message.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", minLength: 1, maxLength: 100_000 },
      replyToRef: {
        type: "string",
        description:
          "Optional: copy an inbound_message ref verbatim to thread under it; omit for plain desktop messages.",
      },
      attach_local_paths: {
        type: "array",
        items: { type: "string" },
        maxItems: 5,
        description: "Absolute local file paths under the workspace or temp directory to attach.",
      },
      connect_apps: {
        type: "array",
        items: { type: "string" },
        maxItems: 3,
        description:
          'Apps to offer to connect (such as "Gmail", "Outlook", "Google Calendar", "Slack", or "Teams"), using the name a worker reported. The app adds the button, so never write a link or say where to click.',
      },
    },
    required: ["text"],
    additionalProperties: false,
  },
  _meta: { "anthropic/alwaysLoad": true },
} as const;

const REACT_TOOL = {
  name: "react",
  description: "React to a desktop chat message with a single emoji.",
  inputSchema: {
    type: "object",
    properties: {
      targetRef: {
        type: "string",
        description: "Message ref from an inbound_message or a ref returned by send_message.",
      },
      emoji: {
        type: "string",
        description: "Single emoji reaction.",
      },
    },
    required: ["targetRef", "emoji"],
    additionalProperties: false,
  },
  _meta: { "anthropic/alwaysLoad": true },
} as const;

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

const jsonRpcResult = (id: unknown, result: unknown) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", id: id ?? null, result },
    { status: 200, headers: NO_STORE },
  );

const jsonRpcError = (id: unknown, code: number, message: string, status = 200) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { status, headers: NO_STORE },
  );

const toolTextResult = (payload: unknown, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(payload) }],
  ...(isError ? { isError: true } : {}),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stripToolSummary = (args: Record<string, unknown>): Record<string, unknown> => {
  if (!("toolSummary" in args)) return args;
  const { toolSummary: _ignored, ...rest } = args;
  return rest;
};

const makePostHandler = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const runtimeOption = yield* Effect.serviceOption(ContextRuntimeService);
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Option.isNone(runtimeOption)) {
      return HttpServerResponse.empty({ status: 404, headers: NO_STORE });
    }
    const runtime = runtimeOption.value;
    if (request.headers.origin !== undefined) {
      return HttpServerResponse.empty({ status: 403 });
    }
    const token = parseBearerToken(request);
    if (token === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "unauthorized", message: "Missing bearer token." },
        { status: 401, headers: NO_STORE },
      );
    }
    const scope = yield* registry.resolve(token);
    if (scope === undefined) {
      return HttpServerResponse.jsonUnsafe(
        { error: "unauthorized", message: "Invalid or expired MCP credential." },
        { status: 401, headers: NO_STORE },
      );
    }
    if (!isContextCoordinatorThread(scope.thread.threadId)) {
      return HttpServerResponse.jsonUnsafe(
        { error: "forbidden", message: "Only the Context Coordinator may call context_messaging." },
        { status: 403, headers: NO_STORE },
      );
    }

    const raw = yield* request.text.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
      Effect.option,
    );
    if (Option.isNone(raw)) {
      return jsonRpcError(null, -32700, "Invalid or oversized request body.", 400);
    }
    const decoded = decodeUnknownJson(raw.value);
    if (Option.isNone(decoded)) {
      return jsonRpcError(null, -32700, "Parse error.", 400);
    }
    const parsed = decoded.value;
    if (Array.isArray(parsed)) {
      return jsonRpcError(null, -32600, "JSON-RPC batches are not supported.", 400);
    }
    if (!isRecord(parsed)) {
      return jsonRpcError(null, -32600, "Invalid JSON-RPC request.", 400);
    }

    const msg = parsed as JsonRpcRequest;
    const method = typeof msg.method === "string" ? msg.method : "";
    const id = msg.id;

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return HttpServerResponse.empty({ status: 202, headers: NO_STORE });
    }
    if (method === "ping") {
      return jsonRpcResult(id, {});
    }
    if (method === "initialize") {
      return jsonRpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "context-messaging", version: "1.0.0" },
      });
    }

    if (method === "tools/list") {
      return jsonRpcResult(id, {
        tools: [SEND_MESSAGE_TOOL, REACT_TOOL],
      });
    }

    if (method === "tools/call") {
      const params = isRecord(msg.params) ? msg.params : {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const rawArgs = isRecord(params.arguments) ? stripToolSummary(params.arguments) : {};

      if (toolName === "send_message") {
        const text = typeof rawArgs.text === "string" ? rawArgs.text : "";
        const replyToRef = typeof rawArgs.replyToRef === "string" ? rawArgs.replyToRef : undefined;
        const attachLocalPaths = Array.isArray(rawArgs.attach_local_paths)
          ? rawArgs.attach_local_paths.filter((item): item is string => typeof item === "string")
          : undefined;
        const wantedApps = Array.isArray(rawArgs.connect_apps)
          ? rawArgs.connect_apps.filter((item): item is string => typeof item === "string")
          : [];
        const service = wantedApps.length === 0 ? null : yield* mainChatService;
        const connectable = (names: ReadonlyArray<string>) =>
          service === null ? [] : findContextApps(names, service);
        const droppedApps = wantedApps.filter((name) => connectable([name]).length === 0);
        const connectApps = connectable(wantedApps).map(({ name }) => name);
        const offered = {
          ...(connectApps.length === 0 ? {} : { connectApps }),
          ...(droppedApps.length === 0
            ? {}
            : {
                droppedConnectApps: droppedApps,
                note: `Sent message without Connect buttons for ${droppedApps.join(", ")} (unavailable on this account).`,
              }),
        };
        const result = yield* Effect.tryPromise({
          try: () =>
            runtime.desktopMessaging.sendMessage({
              text,
              replyToRef,
              attach_local_paths: attachLocalPaths,
            }),
          catch: (error) =>
            new ContextMessagingCallError({
              message:
                isDesktopMessagingError(error) || error instanceof Error
                  ? error.message
                  : "Failed to deliver desktop message.",
            }),
        }).pipe(
          Effect.flatMap((delivered) =>
            Effect.gen(function* () {
              if (!delivered.attachments?.length)
                return toolTextResult({ ...delivered, ...offered });
              yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
              const attachments = yield* Effect.forEach(
                delivered.attachments,
                ({ path, name, mimeType, sizeBytes }) =>
                  Effect.gen(function* () {
                    const id = createAttachmentId(
                      scope.thread.threadId,
                      attachmentFileExtension(name),
                    );
                    if (!id)
                      return yield* new ContextMessagingCallError({
                        message: "Invalid attachment id.",
                      });
                    const attachment = { type: "file" as const, id, name, mimeType, sizeBytes };
                    const destination = resolveAttachmentPath({ attachmentsDir, attachment });
                    if (!destination)
                      return yield* new ContextMessagingCallError({
                        message: "Invalid attachment path.",
                      });
                    yield* fileSystem.copyFile(path, destination);
                    return attachment;
                  }),
              );
              return toolTextResult({ ...delivered, ...offered, attachments });
            }),
          ),
          Effect.catch((error) => Effect.succeed(toolTextResult({ error: error.message }, true))),
        );
        return jsonRpcResult(id, result);
      }

      if (toolName === "react") {
        const targetRef = typeof rawArgs.targetRef === "string" ? rawArgs.targetRef : "";
        const emoji = typeof rawArgs.emoji === "string" ? rawArgs.emoji : "";
        const result = yield* Effect.tryPromise({
          try: () => runtime.desktopMessaging.react({ targetRef, emoji }),
          catch: (error) =>
            new ContextMessagingCallError({
              message:
                isDesktopMessagingError(error) || error instanceof Error
                  ? error.message
                  : "Failed to react to desktop message.",
            }),
        }).pipe(
          Effect.map((reacted) => toolTextResult(reacted)),
          Effect.catch((error) => Effect.succeed(toolTextResult({ error: error.message }, true))),
        );
        return jsonRpcResult(id, result);
      }

      return jsonRpcError(id, -32601, `Unknown tool: ${toolName}`);
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  });
});

export const layer = IS_LOCAL_CONTEXT_MODE
  ? HttpRouter.use((router) =>
      Effect.gen(function* () {
        const postHandler = yield* makePostHandler;
        yield* router.add(
          "*",
          CONTEXT_MESSAGING_MCP_PATH,
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            if (request.headers.origin !== undefined) {
              return HttpServerResponse.empty({ status: 403, headers: NO_STORE });
            }
            if (request.method === "HEAD") {
              return HttpServerResponse.empty({
                status: 204,
                headers: {
                  ...NO_STORE,
                  "x-context-desktop-replies": "1",
                },
              });
            }
            if (request.method === "POST") {
              return yield* postHandler;
            }
            return HttpServerResponse.empty({ status: 405, headers: NO_STORE });
          }),
        );
      }),
    )
  : Layer.empty;
