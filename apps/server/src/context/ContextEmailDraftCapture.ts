/**
 * Desktop only: tracks a draft the model made straight through a mail connector, so it shows
 * up even when the model never calls `email_draft_register`. Reads finished tool calls from the
 * orchestration event stream; the server holds no mailbox access of its own.
 */
import {
  createdDraftProvider,
  parseDraftAttachments,
  parseDraftSnapshot,
} from "@t3tools/shared/emailDraftTool";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import { cacheDraftAttachments, draftAttachmentsDir } from "./ContextEmailDraftAttachments.ts";
import { OUTLOOK_ACCOUNT, registerEmailDraft } from "./ContextEmailDrafts.ts";
import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

export { createdDraftProvider };

export interface CapturedGmailDraft {
  readonly draftId: string;
  readonly mailThreadId: string | null;
  readonly account: string;
}

const MAX_DEPTH = 6;

const collect = (value: unknown, depth: number, objects: object[], texts: string[]): void => {
  if (depth > MAX_DEPTH) return;
  if (typeof value === "string") {
    texts.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collect(item, depth + 1, objects, texts);
  } else if (Predicate.isObject(value)) {
    objects.push(value);
    for (const item of Object.values(value)) collect(item, depth + 1, objects, texts);
  }
};

const stringField = (source: object, key: string): string | null => {
  const value = (source as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
};

const textField = (texts: ReadonlyArray<string>, key: string): string | null => {
  const pattern = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`, "u");
  for (const text of texts) {
    const found = pattern.exec(text);
    if (found?.[1] !== undefined) return found[1];
  }
  return null;
};

const accountFromViewUrl = (url: string | null): string | null => {
  const found = url === null ? null : /authuser=([^#&"\\\s]+)/u.exec(url);
  if (found?.[1] === undefined) return null;
  try {
    return decodeURIComponent(found[1]).toLowerCase();
  } catch {
    return found[1].toLowerCase();
  }
};

/**
 * Reads a `create_draft` result, which may arrive as an object or as JSON text. Returns null
 * unless it names both the draft and the mailbox it is in.
 */
export const parseGmailCreateDraftOutput = (output: unknown): CapturedGmailDraft | null => {
  const objects: object[] = [];
  const texts: string[] = [];
  collect(output, 0, objects, texts);
  const draftObject = objects.find((item) => stringField(item, "id") !== null);
  const draftId = draftObject ? stringField(draftObject, "id") : textField(texts, "id");
  if (draftId === null) return null;
  const mailThreadId = draftObject
    ? stringField(draftObject, "threadId")
    : textField(texts, "threadId");
  const viewUrl = draftObject ? stringField(draftObject, "viewUrl") : textField(texts, "viewUrl");
  const account = accountFromViewUrl(viewUrl);
  return account === null ? null : { draftId, mailThreadId, account };
};

/** Reads an Outlook `create_draft` result, which is text with an `id: ...` line. */
export const parseOutlookCreateDraftOutput = (output: unknown): CapturedGmailDraft | null => {
  const objects: object[] = [];
  const texts: string[] = [];
  collect(output, 0, objects, texts);
  const fromObject = objects.map((item) => stringField(item, "id")).find((id) => id !== null);
  const fromText = texts
    .map((text) => /(?:^|\n)\s*id:\s*([A-Za-z0-9+/=_-]+)/u.exec(text)?.[1])
    .find((id) => id !== undefined);
  const draftId = fromObject ?? fromText ?? null;
  return draftId === null ? null : { draftId, mailThreadId: null, account: OUTLOOK_ACCOUNT };
};

export const layer = IS_LOCAL_CONTEXT_MODE
  ? Layer.effectDiscard(
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
        yield* forkParked(
          Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) => {
            if (event.type !== "turn-item.updated") return Effect.void;
            const item = event.payload;
            if (item.type !== "dynamic_tool" || item.status !== "completed") return Effect.void;
            const provider = createdDraftProvider(item.toolName);
            if (provider === null) return Effect.void;
            const captured =
              provider === "gmail"
                ? parseGmailCreateDraftOutput(item.output)
                : parseOutlookCreateDraftOutput(item.output);
            if (captured === null) return Effect.void;
            const snapshot = parseDraftSnapshot(item.input);
            const input = Predicate.isObject(item.input)
              ? (item.input as Record<string, unknown>)
              : {};
            return Effect.gen(function* () {
              // Context keeps its own copy of the files, so a save can attach them again.
              const attachments = yield* cacheDraftAttachments(
                fileSystem,
                path,
                draftAttachmentsDir(path, providerStatusCacheDir, provider, captured.draftId),
                parseDraftAttachments(item.input),
              ).pipe(Effect.orElseSucceed(() => []));
              yield* registerEmailDraft(sql, {
                provider,
                account: captured.account,
                draftId: captured.draftId,
                mailThreadId: captured.mailThreadId,
                originThreadId: event.threadId,
                snapshot:
                  snapshot === null
                    ? null
                    : attachments.length > 0
                      ? { ...snapshot, attachments }
                      : snapshot,
                replyToMessageId:
                  typeof input.replyToMessageId === "string" ? input.replyToMessageId : null,
              });
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not track a Gmail draft", { cause }),
              ),
            );
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Email draft capture stopped", { cause }),
            ),
          ),
        );
      }),
    )
  : Layer.empty;
