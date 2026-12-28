/**
 * Desktop only: read, edit, send or discard a held Slack or Teams message from its card. `send`,
 * which only the card's confirm calls, is the one path that posts, through a one-shot headless
 * Claude allowed exactly one connector tool; thread sessions can only propose.
 */
import type {
  ChatMessageActionInput,
  ChatMessageActionResult,
  ChatMessageListInput,
  ChatMessageListResult,
  ChatMessageView,
} from "@t3tools/contracts/chatMessage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { stripServerAuthEnv } from "@t3tools/shared/serverAuthEnv";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { readCalendarToolOutcome } from "./ContextCalendarUpdateActions.ts";
import {
  chatMessageProblems,
  initializeChatMessageTable,
  listChatMessages,
  readChatMessage,
  transitionChatMessage,
  updateChatMessageFields,
} from "./ContextChatMessages.ts";
import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

const RUN_TIMEOUT = "180 seconds";
const LIST_THREAD_LIMIT = 200;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * The connector tool each message may call. The Teams names and arguments are the Microsoft 365
 * connector's, checked against its schemas. The Slack name follows the claude.ai Slack
 * connector's naming and is unverified here (it was not signed in): if it is wrong, sending fails
 * cleanly with "could not reach Slack" and nothing is posted.
 */
export const CHAT_SEND_TOOLS = {
  slack: "mcp__claude_ai_Slack__slack_send_message",
  teamsChannel: "mcp__claude_ai_Microsoft_365__teams_send_channel_message",
  teamsChat: "mcp__claude_ai_Microsoft_365__teams_send_chat_message",
  teamsReply: "mcp__claude_ai_Microsoft_365__teams_reply_channel_message",
} as const;

/** Every connector tool that posts to Slack or Teams, which thread sessions may never call. */
export const CHAT_SEND_TOOL_NAMES: ReadonlyArray<string> = [
  ...Object.values(CHAT_SEND_TOOLS),
  "mcp__claude_ai_Slack__slack_schedule_message",
];

export function chatSendTool(view: Pick<ChatMessageView, "platform" | "kind">): string {
  if (view.platform === "slack") return CHAT_SEND_TOOLS.slack;
  if (view.kind === "thread_reply") return CHAT_SEND_TOOLS.teamsReply;
  if (view.kind === "channel") return CHAT_SEND_TOOLS.teamsChannel;
  return CHAT_SEND_TOOLS.teamsChat;
}

/** The Teams connector's exact arguments for a message. */
export function teamsArguments(view: ChatMessageView): Record<string, unknown> {
  const { destination, fields } = view;
  const mentions = view.mentions
    .filter((person) => person.id.trim() !== "" && person.name.trim() !== "")
    .map((person) => ({ id: person.id, displayName: person.name }));
  const common = {
    body: fields.text,
    bodyType: "text",
    ...(mentions.length > 0 ? { mentions } : {}),
  };
  if (view.kind === "thread_reply") {
    return {
      teamId: destination.teamId,
      channelId: destination.id,
      messageId: destination.threadId,
      ...common,
    };
  }
  if (view.kind === "channel") {
    return { teamId: destination.teamId, channelId: destination.id, ...common };
  }
  return { chatId: destination.id, ...common };
}

/** A web link to the posted message from the connector's result, when it gave one. */
export function postedPermalink(text: string): string | null {
  const named = /"permalink"\s*:\s*"(https:[^"]+)"/u.exec(text)?.[1];
  if (named !== undefined) return named;
  const url =
    /https:\/\/[^\s"'<>]*(?:slack\.com\/archives|teams\.microsoft\.com\/l\/message)[^\s"'<>]*/u.exec(
      text,
    )?.[0];
  return url ?? null;
}

const NOT_ON_DESKTOP = "Messages can only be sent from Context on desktop.";
const noConnector = (view: Pick<ChatMessageView, "platform">) =>
  view.platform === "slack"
    ? "Claude could not reach Slack. Check that the Slack connector is signed in to Claude."
    : "Claude could not reach Teams. Check that the Microsoft 365 connector is signed in to Claude.";

export const makeContextChatMessageActions = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly cacheDir: string;
}) => {
  const { sql, spawner, fileSystem, path } = deps;

  /** One headless Claude with every built-in tool off and one connector tool allowed. */
  const runOneShot = Effect.fn("ContextChatMessageActions.runOneShot")(function* (
    toolName: string,
    prompt: string,
  ) {
    const workingDirectory = path.join(deps.cacheDir, "claude-chat-message");
    yield* fileSystem.makeDirectory(workingDirectory, { recursive: true });
    const env = stripServerAuthEnv(yield* HostProcess.Environment);
    const spawnCommand = yield* resolveSpawnCommand(
      "claude",
      [
        "-p",
        prompt,
        "--tools",
        "",
        "--allowedTools",
        toolName,
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--permission-mode",
        "dontAsk",
      ],
      { env },
    );
    const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      cwd: workingDirectory,
      env,
      extendEnv: false,
      shell: spawnCommand.shell,
      // Closed at once: a headless Claude waits on an open stdin.
      stdin: { stream: Stream.empty },
      forceKillAfter: "1 second",
    });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(command);
        const [stdout] = yield* Effect.all(
          [
            child.stdout.pipe(
              Stream.decodeText(),
              Stream.runFold(
                () => "",
                (acc, chunk) => acc + chunk,
              ),
            ),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return stdout;
      }),
    ).pipe(Effect.timeout(RUN_TIMEOUT));
  });

  const prompt = Effect.fn("ContextChatMessageActions.prompt")(function* (
    view: ChatMessageView,
    toolName: string,
  ) {
    if (view.platform === "teams") {
      const json = yield* encodeJson(teamsArguments(view));
      return `Call the ${toolName} tool exactly once with exactly these arguments, then stop:\n${json}`;
    }
    // The Slack connector's argument names aren't pinned here, so it gets the message to map.
    const message = yield* encodeJson({
      channelId: view.destination.id,
      threadTs: view.kind === "thread_reply" ? view.destination.threadId : null,
      alsoPostToChannel: view.kind === "thread_reply" ? view.fields.broadcast : null,
      text: view.fields.text,
    });
    return `Call the ${toolName} tool exactly once to post this message, exactly as written (Slack mrkdwn), to that channel or DM${
      view.kind === "thread_reply" ? " as a reply in that thread" : ""
    }, then stop. Use exactly these values:\n${message}`;
  });

  const send = Effect.fn("ContextChatMessageActions.send")(function* (view: ChatMessageView) {
    const problems = chatMessageProblems(view);
    if (problems.length > 0) return { ok: false as const, error: problems.join(" ") };
    // Claim it first, so a second click or a retry while one runs can't post it twice.
    const claimed = yield* transitionChatMessage(sql, view.id, ["pending", "failed"], "sending");
    if (!claimed) return { ok: false as const, error: "This message is already being sent." };
    const toolName = chatSendTool(view);
    const stdout = yield* runOneShot(toolName, yield* prompt(view, toolName)).pipe(
      Effect.catchCause(() => Effect.succeed("")),
    );
    // Every call must name the destination, so it can't post somewhere else.
    const outcome = readCalendarToolOutcome(stdout, toolName, view.destination.id);
    const sent = outcome.calls === 1 && !outcome.wrongTarget && !outcome.isError;
    if (!sent) {
      const error =
        outcome.calls === 0
          ? noConnector(view)
          : outcome.wrongTarget
            ? "The connector was called for a different channel or chat; nothing was posted there."
            : outcome.calls > 1
              ? "The connector was called more than once. Check the conversation before trying again."
              : outcome.text === ""
                ? noConnector(view)
                : outcome.text.slice(0, 400);
      yield* transitionChatMessage(sql, view.id, ["sending"], "failed", { error });
      return { ok: false as const, error };
    }
    yield* transitionChatMessage(sql, view.id, ["sending"], "sent", {
      permalink: postedPermalink(outcome.text),
    });
    return { ok: true as const };
  });

  const run = Effect.fn("ContextChatMessageActions.run")(function* (input: ChatMessageActionInput) {
    if (!IS_LOCAL_CONTEXT_MODE) return { ok: false, error: NOT_ON_DESKTOP } as const;
    yield* initializeChatMessageTable(sql);
    const view = yield* readChatMessage(sql, input.id);
    if (view === null) return { ok: false, error: "This message is not held here." } as const;
    if (input.action === "get") return { ok: true, message: view } as const;
    if (input.action === "discard") {
      const discarded = yield* transitionChatMessage(
        sql,
        view.id,
        ["pending", "failed"],
        "discarded",
      );
      if (!discarded) {
        return { ok: false, error: "This message can no longer be discarded." } as const;
      }
    } else if (input.action === "update") {
      const problems = chatMessageProblems({ ...view, fields: input.fields });
      if (problems.length > 0) return { ok: false, error: problems.join(" ") } as const;
      const saved = yield* updateChatMessageFields(sql, view, input.fields);
      if (!saved) return { ok: false, error: "This message can no longer be edited." } as const;
    } else {
      if (view.status !== "pending" && view.status !== "failed") {
        return {
          ok: false,
          error:
            view.status === "sent"
              ? "This message was already sent."
              : view.status === "sending"
                ? "This message is already being sent."
                : "This message was discarded.",
        } as const;
      }
      const outcome = yield* send(view);
      if (!outcome.ok) return outcome;
    }
    const next = yield* readChatMessage(sql, view.id);
    return next === null
      ? ({ ok: false, error: "This message is not held here." } as const)
      : ({ ok: true, message: next } as const);
  });

  /** Every message held for these threads, oldest first; empty off the desktop. */
  const list = Effect.fn("ContextChatMessageActions.list")(function* (input: ChatMessageListInput) {
    const ids = [...new Set(input.originThreadIds)].slice(0, LIST_THREAD_LIMIT);
    if (!IS_LOCAL_CONTEXT_MODE || ids.length === 0) return { messages: [] };
    yield* initializeChatMessageTable(sql);
    return { messages: yield* listChatMessages(sql, ids) };
  });

  return {
    list: (input: ChatMessageListInput): Effect.Effect<ChatMessageListResult> =>
      list(input).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Listing chat messages failed", { cause }).pipe(
            Effect.as({ messages: [] }),
          ),
        ),
      ),
    run: (input: ChatMessageActionInput): Effect.Effect<ChatMessageActionResult> =>
      run(input).pipe(
        Effect.map((result) => result as ChatMessageActionResult),
        Effect.catchCause((cause) =>
          Effect.logWarning("Chat message action failed", { cause }).pipe(
            Effect.as({
              ok: false,
              error:
                "Slack or Teams did not answer in time. Check the conversation before trying again.",
            } as ChatMessageActionResult),
          ),
        ),
      ),
  };
};
