/**
 * Desktop only: read, edit or send a tracked email draft when the user clicks the card. The
 * mailbox is reached by a one-shot headless Claude that may call exactly one connector tool.
 * That process is separate from thread sessions, so their send block does not apply to it.
 */
import type {
  EmailDraftActionInput,
  EmailDraftActionResult,
  EmailDraftFields,
  EmailDraftListInput,
  EmailDraftListResult,
  EmailDraftView,
} from "@t3tools/contracts/emailDraft";
import { emailBodyHtml } from "@t3tools/shared/emailDraftTool";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { stripServerAuthEnv } from "@t3tools/shared/serverAuthEnv";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  attachmentsRoot,
  cachedAttachmentFiles,
  draftAttachmentsDir,
} from "./ContextEmailDraftAttachments.ts";
import { parseGmailCreateDraftOutput } from "./ContextEmailDraftCapture.ts";
import { DraftSnapshotJson, initializeEmailDraftTable } from "./ContextEmailDrafts.ts";
import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

const RUN_TIMEOUT = "180 seconds";
// How many times one draft may have been made again; ends a loop in a damaged table.
const MAX_REPLACEMENTS = 20;
// A chat links at most this many workers in one lookup.
const LIST_THREAD_LIMIT = 200;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeSnapshot = Schema.decodeUnknownOption(DraftSnapshotJson);
const encodeSnapshot = Schema.encodeEffect(DraftSnapshotJson);

type Provider = EmailDraftActionInput["provider"];

interface ConnectorTool {
  /** The claude.ai connector tool the one-shot run may call, and nothing else. */
  readonly name: string;
  readonly idArgument: "draftId" | "messageId";
}

const SEND_TOOLS: Record<Provider, ConnectorTool> = {
  gmail: { name: "mcp__claude_ai_Gmail__send_message", idArgument: "draftId" },
  outlook: { name: "mcp__claude_ai_Microsoft_365__outlook_send_draft", idArgument: "messageId" },
};
// Saving a Gmail draft with attachments makes it again with these, from Context's copies.
const GMAIL_CREATE_TOOL: ConnectorTool = {
  name: "mcp__claude_ai_Gmail__create_draft",
  idArgument: "draftId",
};
const GMAIL_DELETE_TOOL: ConnectorTool = {
  name: "mcp__claude_ai_Gmail__delete_draft",
  idArgument: "draftId",
};
const DELETE_TOOLS: Record<Provider, ConnectorTool> = {
  gmail: GMAIL_DELETE_TOOL,
  outlook: { name: "mcp__claude_ai_Microsoft_365__outlook_delete_draft", idArgument: "messageId" },
};
const UPDATE_TOOLS: Record<Provider, ConnectorTool> = {
  gmail: { name: "mcp__claude_ai_Gmail__update_draft", idArgument: "draftId" },
  outlook: { name: "mcp__claude_ai_Microsoft_365__outlook_update_draft", idArgument: "messageId" },
};

interface ToolOutcome {
  readonly calls: number;
  readonly wrongTarget: boolean;
  readonly isError: boolean;
  readonly text: string;
}

const resultText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      Predicate.isObject(part) && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n");
};

/** Reads a `claude -p --output-format stream-json` transcript for one connector tool's call and result. */
export const readToolOutcome = (
  stdout: string,
  tool: ConnectorTool,
  draftId: string,
): ToolOutcome => {
  let calls = 0;
  let wrongTarget = false;
  let isError = false;
  let text = "";
  for (const line of stdout.split("\n")) {
    const parsed = Option.getOrNull(decodeJsonLine(line));
    if (!Predicate.isObject(parsed)) continue;
    const message = (parsed as { message?: unknown }).message;
    const content = Predicate.isObject(message) ? (message as { content?: unknown }).content : null;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!Predicate.isObject(part)) continue;
      const block = part as Record<string, unknown>;
      if (block.type === "tool_use" && block.name === tool.name) {
        calls += 1;
        const input = block.input;
        const target = Predicate.isObject(input)
          ? (input as Record<string, unknown>)[tool.idArgument]
          : undefined;
        if (target !== draftId) wrongTarget = true;
      } else if (block.type === "tool_result") {
        isError = isError || block.is_error === true;
        text += `${resultText(block.content)}\n`;
      }
    }
  }
  return { calls, wrongTarget, isError, text: text.trim() };
};

const failureText = (outcome: ToolOutcome, fallback: string): string => {
  if (outcome.calls === 0) return fallback;
  if (outcome.wrongTarget)
    return "The mail connector was called on a different draft; nothing was changed.";
  return outcome.text === "" ? fallback : outcome.text.slice(0, 400);
};

const NOT_ON_DESKTOP = "Email drafts can only be sent from Context on desktop.";
const KEEP_ATTACHMENTS_IN_MAILBOX =
  "Saving here would drop this draft's attachments, because Context has no copy of them. Edit it in your mailbox instead.";
const ATTACHMENTS_NEED_RECIPIENT =
  "Add a recipient first: a draft with attachments needs one before it can be saved here.";
const NO_CONNECTOR =
  "Claude could not reach the mail connector. Check that the Gmail or Microsoft 365 connector is signed in to Claude.";

export const makeContextEmailDraftActions = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly cacheDir: string;
}) => {
  const { sql, spawner, fileSystem, path } = deps;

  const readDraft = Effect.fn("ContextEmailDraftActions.read")(function* (
    input: Pick<EmailDraftActionInput, "provider" | "account" | "draftId">,
  ) {
    const account = input.provider === "outlook" ? "default" : input.account.trim().toLowerCase();
    // A draft saved with attachments was made again; its old id leads to the new one.
    let draftId = input.draftId;
    let row:
      | {
          readonly account: string;
          readonly status: EmailDraftView["status"];
          readonly snapshot: string | null;
          readonly sent_message_id: string | null;
          readonly replaced_by: string | null;
        }
      | undefined;
    for (let hop = 0; hop < MAX_REPLACEMENTS; hop++) {
      const rows = yield* sql<{
        readonly account: string;
        readonly status: EmailDraftView["status"];
        readonly snapshot: string | null;
        readonly sent_message_id: string | null;
        readonly replaced_by: string | null;
      }>`
        SELECT account, status, snapshot, sent_message_id, replaced_by FROM context_email_drafts
        WHERE provider = ${input.provider} AND draft_id = ${draftId}
          AND (${input.account} = '' OR account = ${account})
        ORDER BY created_at DESC LIMIT 1
      `;
      row = rows[0];
      if (row?.replaced_by == null) break;
      draftId = row.replaced_by;
    }
    if (row === undefined) return null;
    const view: EmailDraftView = {
      provider: input.provider,
      account: row.account,
      draftId,
      status: row.status,
      snapshot: row.snapshot === null ? null : Option.getOrNull(decodeSnapshot(row.snapshot)),
      sentMessageId: row.sent_message_id,
    };
    return view;
  });

  /** One headless Claude with every built-in tool off and one connector tool allowed. */
  const runOneShot = Effect.fn("ContextEmailDraftActions.runOneShot")(function* (
    tool: ConnectorTool,
    prompt: string,
    // A folder the run may read, so the connector can attach its files by reference.
    readDir?: string,
  ) {
    const workingDirectory = path.join(deps.cacheDir, "claude-email-draft");
    yield* fileSystem.makeDirectory(workingDirectory, { recursive: true });
    const env = stripServerAuthEnv(yield* HostProcess.Environment);
    const spawnCommand = yield* resolveSpawnCommand(
      "claude",
      [
        "-p",
        prompt,
        "--tools",
        readDir === undefined ? "" : "Read",
        "--allowedTools",
        readDir === undefined ? tool.name : `${tool.name},Read(${readDir}/**)`,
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
        const [stdout, exitCode] = yield* Effect.all(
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
        return { stdout, exitCode };
      }),
    ).pipe(Effect.timeout(RUN_TIMEOUT));
  });

  const touch = Effect.fn("ContextEmailDraftActions.touch")(function* (
    view: EmailDraftView,
    changes: { readonly sentMessageId?: string; readonly snapshot?: EmailDraftFields },
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    if (changes.sentMessageId !== undefined) {
      yield* sql`
        UPDATE context_email_drafts SET status = 'sent', sent_message_id = ${changes.sentMessageId}, updated_at = ${now}
        WHERE provider = ${view.provider} AND account = ${view.account} AND draft_id = ${view.draftId}
      `;
    }
    if (changes.snapshot !== undefined) {
      const json = yield* encodeSnapshot(changes.snapshot);
      yield* sql`
        UPDATE context_email_drafts SET snapshot = ${json}, updated_at = ${now}
        WHERE provider = ${view.provider} AND account = ${view.account} AND draft_id = ${view.draftId}
      `;
    }
  });

  const send = Effect.fn("ContextEmailDraftActions.send")(function* (view: EmailDraftView) {
    const tool = SEND_TOOLS[view.provider];
    const run = yield* runOneShot(
      tool,
      `Call the ${tool.name} tool exactly once with ${tool.idArgument} set to ${view.draftId} and no other arguments, then stop.`,
    );
    const outcome = readToolOutcome(run.stdout, tool, view.draftId);
    const sentId =
      view.provider === "gmail"
        ? (/"id"\s*:\s*"([^"]+)"/u.exec(outcome.text)?.[1] ?? null)
        : "sent";
    const sent =
      outcome.calls === 1 &&
      !outcome.wrongTarget &&
      !outcome.isError &&
      sentId !== null &&
      (view.provider === "outlook" || /"SENT"/u.test(outcome.text));
    if (!sent) return { ok: false as const, error: failureText(outcome, NO_CONNECTOR) };
    yield* touch(view, { sentMessageId: view.provider === "gmail" ? sentId : "" });
    return { ok: true as const };
  });

  /**
   * Gmail drops a draft's attachments on any edit, and won't take them back by reference on an
   * edit. So a draft with attachments is made again: a new draft with the edits and Context's
   * copies of the files, then the old one deleted. The old row points at the new one.
   */
  const replaceWithAttachments = Effect.fn("ContextEmailDraftActions.replaceWithAttachments")(
    function* (view: EmailDraftView, fields: EmailDraftFields) {
      const attachments = view.snapshot?.attachments ?? [];
      if (view.provider !== "gmail") {
        return { ok: false as const, error: KEEP_ATTACHMENTS_IN_MAILBOX };
      }
      const oldDir = draftAttachmentsDir(path, deps.cacheDir, view.provider, view.draftId);
      const files = yield* cachedAttachmentFiles(fileSystem, path, oldDir, attachments);
      if (files === null) return { ok: false as const, error: KEEP_ATTACHMENTS_IN_MAILBOX };
      if (fields.to.length + fields.cc.length + fields.bcc.length === 0) {
        return { ok: false as const, error: ATTACHMENTS_NEED_RECIPIENT };
      }
      const replyRows = yield* sql<{ readonly reply_to_message_id: string | null }>`
        SELECT reply_to_message_id FROM context_email_drafts
        WHERE provider = ${view.provider} AND account = ${view.account} AND draft_id = ${view.draftId}
      `;
      const replyTo = replyRows[0]?.reply_to_message_id ?? null;
      const argumentsJson = yield* encodeJson({
        to: fields.to,
        cc: fields.cc,
        bcc: fields.bcc,
        subject: fields.subject,
        body: fields.body,
        htmlBody: emailBodyHtml(fields.body, null),
        attachments: files.map((file) => ({
          content: file.reference,
          filename: file.filename,
          mimeType: file.mimeType,
        })),
        ...(replyTo === null ? {} : { replyToMessageId: replyTo }),
      });
      const created = yield* runOneShot(
        GMAIL_CREATE_TOOL,
        `Call the ${GMAIL_CREATE_TOOL.name} tool exactly once with exactly these arguments, then stop:\n${argumentsJson}`,
        attachmentsRoot(path, deps.cacheDir),
      );
      const outcome = readToolOutcome(created.stdout, GMAIL_CREATE_TOOL, "");
      const made = parseGmailCreateDraftOutput(outcome.text);
      if (outcome.calls !== 1 || outcome.isError || made === null) {
        return { ok: false as const, error: failureText(outcome, NO_CONNECTOR) };
      }

      const newDir = draftAttachmentsDir(path, deps.cacheDir, view.provider, made.draftId);
      yield* fileSystem.rename(oldDir, newDir);
      const snapshotJson = yield* encodeSnapshot({ ...fields, attachments });
      const now = DateTime.formatIso(yield* DateTime.now);
      // The new draft keeps the old one's thread and place in the chat.
      yield* sql`
        INSERT INTO context_email_drafts
          (provider, account, draft_id, mail_thread_id, origin_thread_id, snapshot,
           reply_to_message_id, created_at, updated_at)
        SELECT provider, ${made.account}, ${made.draftId}, ${made.mailThreadId}, origin_thread_id,
          ${snapshotJson}, reply_to_message_id, created_at, ${now}
        FROM context_email_drafts
        WHERE provider = ${view.provider} AND account = ${view.account} AND draft_id = ${view.draftId}
      `;
      yield* sql`
        UPDATE context_email_drafts
        SET replaced_by = ${made.draftId}, status = 'discarded', updated_at = ${now}
        WHERE provider = ${view.provider} AND account = ${view.account} AND draft_id = ${view.draftId}
      `;

      const removed = yield* runOneShot(
        GMAIL_DELETE_TOOL,
        `Call the ${GMAIL_DELETE_TOOL.name} tool exactly once with draftId set to ${view.draftId} and no other arguments, then stop.`,
      );
      const deletion = readToolOutcome(removed.stdout, GMAIL_DELETE_TOOL, view.draftId);
      if (deletion.calls !== 1 || deletion.wrongTarget || deletion.isError) {
        yield* Effect.logWarning("The replaced draft was left in the mailbox", {
          draftId: view.draftId,
        });
      }
      return { ok: true as const };
    },
  );

  /** Deletes the draft from the mailbox, then marks it deleted here and drops its file copies. */
  const remove = Effect.fn("ContextEmailDraftActions.remove")(function* (view: EmailDraftView) {
    const tool = DELETE_TOOLS[view.provider];
    const run = yield* runOneShot(
      tool,
      `Call the ${tool.name} tool exactly once with ${tool.idArgument} set to ${view.draftId} and no other arguments, then stop.`,
    );
    const outcome = readToolOutcome(run.stdout, tool, view.draftId);
    if (outcome.calls !== 1 || outcome.wrongTarget || outcome.isError) {
      return { ok: false as const, error: failureText(outcome, NO_CONNECTOR) };
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE context_email_drafts SET status = 'discarded', updated_at = ${now}
      WHERE provider = ${view.provider} AND account = ${view.account} AND draft_id = ${view.draftId}
    `;
    yield* fileSystem
      .remove(draftAttachmentsDir(path, deps.cacheDir, view.provider, view.draftId), {
        recursive: true,
      })
      .pipe(Effect.ignore);
    return { ok: true as const };
  });

  const update = Effect.fn("ContextEmailDraftActions.update")(function* (
    view: EmailDraftView,
    fields: EmailDraftFields,
  ) {
    if ((view.snapshot?.attachments?.length ?? 0) > 0) {
      return yield* replaceWithAttachments(view, fields);
    }
    const tool = UPDATE_TOOLS[view.provider];
    const argumentsJson = yield* encodeJson({
      [tool.idArgument]: view.draftId,
      to: fields.to,
      cc: fields.cc,
      bcc: fields.bcc,
      subject: fields.subject,
      body: fields.body,
      // The HTML carries the signature's look and link, which plain text can't.
      ...(view.provider === "outlook"
        ? { bodyType: "text" }
        : { htmlBody: emailBodyHtml(fields.body, null) }),
    });
    const run = yield* runOneShot(
      tool,
      `Call the ${tool.name} tool exactly once with exactly these arguments, then stop:\n${argumentsJson}`,
    );
    const outcome = readToolOutcome(run.stdout, tool, view.draftId);
    if (outcome.calls !== 1 || outcome.wrongTarget || outcome.isError || outcome.text === "") {
      return { ok: false as const, error: failureText(outcome, NO_CONNECTOR) };
    }
    yield* touch(view, { snapshot: fields });
    return { ok: true as const };
  });

  const run = Effect.fn("ContextEmailDraftActions.run")(function* (input: EmailDraftActionInput) {
    if (!IS_LOCAL_CONTEXT_MODE)
      return { ok: false, error: NOT_ON_DESKTOP } as EmailDraftActionResult;
    yield* initializeEmailDraftTable(sql);
    const view = yield* readDraft(input);
    if (view === null) {
      return { ok: false, error: "This draft is not tracked here." } as EmailDraftActionResult;
    }
    if (input.action === "get") return { ok: true, draft: view } as EmailDraftActionResult;
    if (view.status !== "pending") {
      return {
        ok: false,
        error:
          view.status === "sent" ? "This draft was already sent." : "This draft was discarded.",
      } as EmailDraftActionResult;
    }
    const outcome =
      input.action === "send"
        ? yield* send(view)
        : input.action === "delete"
          ? yield* remove(view)
          : yield* update(view, input.fields);
    if (!outcome.ok) return outcome as EmailDraftActionResult;
    const next = yield* readDraft(input);
    return next === null
      ? ({ ok: false, error: "This draft is not tracked here." } as EmailDraftActionResult)
      : ({ ok: true, draft: next } as EmailDraftActionResult);
  });

  /** Every draft tracked for these threads, oldest first; empty off the desktop. */
  const list = Effect.fn("ContextEmailDraftActions.list")(function* (input: EmailDraftListInput) {
    const ids = [...new Set(input.originThreadIds)].slice(0, LIST_THREAD_LIMIT);
    if (!IS_LOCAL_CONTEXT_MODE || ids.length === 0) return { drafts: [] };
    yield* initializeEmailDraftTable(sql);
    const rows = yield* sql<{
      readonly provider: Provider;
      readonly account: string;
      readonly draft_id: string;
      readonly origin_thread_id: string;
      readonly status: EmailDraftView["status"];
      readonly snapshot: string | null;
      readonly sent_message_id: string | null;
      readonly created_at: string;
    }>`
      SELECT provider, account, draft_id, origin_thread_id, status, snapshot, sent_message_id,
        created_at
      FROM context_email_drafts
      WHERE origin_thread_id IN ${sql.in(ids)} AND replaced_by IS NULL
      ORDER BY created_at ASC
    `;
    return {
      drafts: rows.map((row) => ({
        provider: row.provider,
        account: row.account,
        draftId: row.draft_id,
        status: row.status,
        snapshot: row.snapshot === null ? null : Option.getOrNull(decodeSnapshot(row.snapshot)),
        sentMessageId: row.sent_message_id,
        originThreadId: row.origin_thread_id,
        createdAt: row.created_at,
      })),
    };
  });

  return {
    list: (input: EmailDraftListInput): Effect.Effect<EmailDraftListResult> =>
      list(input).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Listing email drafts failed", { cause }).pipe(
            Effect.as({ drafts: [] }),
          ),
        ),
      ),
    run: (input: EmailDraftActionInput): Effect.Effect<EmailDraftActionResult> =>
      run(input).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Email draft action failed", { cause }).pipe(
            Effect.as({
              ok: false,
              error:
                "The mail connector did not answer in time. Check the mailbox before trying again.",
            } as EmailDraftActionResult),
          ),
        ),
      ),
  };
};
