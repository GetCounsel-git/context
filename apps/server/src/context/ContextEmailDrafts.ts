/**
 * Desktop-only references to email drafts that live in the user's own mailbox. Only ids are
 * kept; content stays in the mailbox and nothing here sends mail. Gated on
 * `IS_LOCAL_CONTEXT_MODE`: a hosted server never creates the table or serves the tools.
 */
import { EmailDraftAttachment } from "@t3tools/contracts/emailDraft";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

const MAIL_PROVIDERS = ["gmail", "outlook"] as const;
const DRAFT_STATUSES = ["pending", "sent", "discarded"] as const;
const LIST_LIMIT = 50;

export const initializeEmailDraftTable = Effect.fn("ContextEmailDrafts.initializeTable")(function* (
  sql: SqlClient.SqlClient,
) {
  if (!IS_LOCAL_CONTEXT_MODE) return;
  yield* sql`
      CREATE TABLE IF NOT EXISTS context_email_drafts (
        provider TEXT NOT NULL CHECK (provider IN ('gmail', 'outlook')),
        account TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        mail_thread_id TEXT,
        origin_thread_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'sent', 'discarded')),
        sent_message_id TEXT,
        snapshot TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider, account, draft_id)
      )
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_context_email_drafts_status_created
      ON context_email_drafts(status, created_at)
    `;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(context_email_drafts)`;
  if (!columns.some((column) => column.name === "snapshot")) {
    yield* sql`ALTER TABLE context_email_drafts ADD COLUMN snapshot TEXT`;
  }
  // A draft saved with attachments is made again under a new id; the old row points at it.
  if (!columns.some((column) => column.name === "replaced_by")) {
    yield* sql`ALTER TABLE context_email_drafts ADD COLUMN replaced_by TEXT`;
  }
  // The email a reply draft answers, so a draft made again stays in its conversation.
  if (!columns.some((column) => column.name === "reply_to_message_id")) {
    yield* sql`ALTER TABLE context_email_drafts ADD COLUMN reply_to_message_id TEXT`;
  }
});

/** What the draft looked like when it was made; the mailbox holds the live copy. */
export const DraftSnapshotSchema = Schema.Struct({
  to: Schema.Array(Schema.String),
  cc: Schema.Array(Schema.String),
  bcc: Schema.Array(Schema.String),
  subject: Schema.String,
  body: Schema.String,
  attachments: Schema.optional(Schema.Array(EmailDraftAttachment)),
});
export type DraftSnapshot = typeof DraftSnapshotSchema.Type;
export const DraftSnapshotJson = Schema.fromJsonString(DraftSnapshotSchema);
const encodeSnapshotJson = Schema.encodeEffect(DraftSnapshotJson);

const Provider = Schema.Literals(MAIL_PROVIDERS).annotate({
  description: "Mail provider that holds the draft: 'gmail' or 'outlook'.",
});
const Account = Schema.String.check(Schema.isNonEmpty()).annotate({
  description: "Email address of the mailbox that holds the draft.",
});
/**
 * The Outlook connector acts for one signed-in account and its draft results do not name it, so
 * every Outlook draft is keyed to one account; this keeps a registered and a captured draft one row.
 */
export const OUTLOOK_ACCOUNT = "default";

export const normalizeDraftAccount = (provider: (typeof MAIL_PROVIDERS)[number], account: string) =>
  provider === "outlook" ? OUTLOOK_ACCOUNT : account.trim().toLowerCase();

export interface EmailDraftRegistration {
  readonly provider: (typeof MAIL_PROVIDERS)[number];
  readonly account: string;
  readonly draftId: string;
  readonly mailThreadId: string | null;
  readonly originThreadId: string | null;
  readonly snapshot?: DraftSnapshot | null;
  readonly replyToMessageId?: string | null;
}

/** Idempotent: a draft already sent or discarded keeps its status when registered again. */
export const registerEmailDraft = Effect.fn("ContextEmailDrafts.register")(function* (
  sql: SqlClient.SqlClient,
  input: EmailDraftRegistration,
) {
  yield* initializeEmailDraftTable(sql);
  const now = DateTime.formatIso(yield* DateTime.now);
  const account = normalizeDraftAccount(input.provider, input.account);
  const snapshotJson = input.snapshot
    ? yield* encodeSnapshotJson(input.snapshot).pipe(Effect.orDie)
    : null;
  yield* sql`
    INSERT INTO context_email_drafts
      (provider, account, draft_id, mail_thread_id, origin_thread_id, snapshot,
       reply_to_message_id, created_at, updated_at)
    VALUES
      (${input.provider}, ${account}, ${input.draftId}, ${input.mailThreadId},
       ${input.originThreadId}, ${snapshotJson}, ${input.replyToMessageId ?? null},
       ${now}, ${now})
    ON CONFLICT(provider, account, draft_id) DO UPDATE SET
      mail_thread_id = COALESCE(excluded.mail_thread_id, mail_thread_id),
      snapshot = COALESCE(excluded.snapshot, snapshot),
      reply_to_message_id = COALESCE(excluded.reply_to_message_id, reply_to_message_id),
      updated_at = excluded.updated_at
  `;
});

const DraftId = Schema.String.check(Schema.isNonEmpty()).annotate({
  description: "The provider's draft id, exactly as the mail connector returned it.",
});

const DraftRow = Schema.Struct({
  provider: Provider,
  account: Schema.String,
  draftId: Schema.String,
  mailThreadId: Schema.NullOr(Schema.String),
  originThreadId: Schema.NullOr(Schema.String),
  status: Schema.Literals(DRAFT_STATUSES),
  createdAt: Schema.String,
});

interface DraftSqlRow {
  readonly provider: (typeof MAIL_PROVIDERS)[number];
  readonly account: string;
  readonly draft_id: string;
  readonly mail_thread_id: string | null;
  readonly origin_thread_id: string | null;
  readonly status: (typeof DRAFT_STATUSES)[number];
  readonly created_at: string;
}

const toRow = (row: DraftSqlRow): typeof DraftRow.Type => ({
  provider: row.provider,
  account: row.account,
  draftId: row.draft_id,
  mailThreadId: row.mail_thread_id,
  originThreadId: row.origin_thread_id,
  status: row.status,
  createdAt: row.created_at,
});

const RegisterTool = Tool.make("email_draft_register", {
  description:
    "Record an email draft you just created in the user's mailbox with the mail connector (Gmail or Outlook), so it can be reviewed and sent later. Pass the draft id the connector returned. Only the id is kept; the content stays in the mailbox. This never sends anything. Call it once per draft; registering the same draft again is harmless.",
  parameters: Schema.Struct({
    provider: Provider,
    account: Account,
    draftId: DraftId,
    mailThreadId: Schema.optional(Schema.String).annotate({
      description: "The mail thread id the draft belongs to, when it is a reply.",
    }),
  }),
  success: DraftRow,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Register an email draft")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ListTool = Tool.make("email_draft_list", {
  description: `List email drafts Context is tracking, newest first (up to ${LIST_LIMIT}). Defaults to drafts still waiting to be sent. Returns ids only; read the draft from the mailbox to see its content.`,
  parameters: Schema.Struct({
    status: Schema.optional(Schema.Literals(DRAFT_STATUSES)).annotate({
      description: "Filter by status. Defaults to 'pending'.",
    }),
  }),
  success: Schema.Struct({ drafts: Schema.Array(DraftRow) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List tracked email drafts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DiscardTool = Tool.make("email_draft_discard", {
  description:
    "Stop tracking a draft that is no longer wanted, after deleting it from the mailbox with the mail connector. Only drafts still waiting can be discarded. This does not delete anything from the mailbox itself.",
  parameters: Schema.Struct({ provider: Provider, account: Account, draftId: DraftId }),
  success: Schema.Struct({ discarded: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Stop tracking an email draft")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ContextEmailDraftToolkit = Toolkit.make(RegisterTool, ListTool, DiscardTool);

const failWith = (code: "capability_denied" | "orchestration_error", message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code, message }));

/** Every handler re-checks the mode and the caller, so a mis-registered tool still cannot run. */
const requireDesktopThread = Effect.gen(function* () {
  if (!IS_LOCAL_CONTEXT_MODE) {
    return yield* failWith("capability_denied", "Email draft tracking is desktop-only.");
  }
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* failWith("capability_denied", "Only a Context thread can track email drafts.");
  }
  yield* initializeEmailDraftTable(yield* SqlClient.SqlClient).pipe(Effect.catch(sqlFailure));
  return scope.thread.threadId;
});

const sqlFailure = () => failWith("orchestration_error", "Could not read or write email drafts.");

export const layer = McpToolAccess.toLayer(ContextEmailDraftToolkit, {
  email_draft_register: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const originThreadId = yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const account = normalizeDraftAccount(input.provider, input.account);
      yield* registerEmailDraft(sql, {
        provider: input.provider,
        account,
        draftId: input.draftId,
        mailThreadId: input.mailThreadId ?? null,
        originThreadId,
      }).pipe(Effect.catch(sqlFailure));
      const rows = yield* sql<DraftSqlRow>`
        SELECT provider, account, draft_id, mail_thread_id, origin_thread_id, status, created_at
        FROM context_email_drafts
        WHERE provider = ${input.provider} AND account = ${account} AND draft_id = ${input.draftId}
      `.pipe(Effect.catch(sqlFailure));
      const row = rows[0];
      if (row === undefined) return yield* sqlFailure();
      return toRow(row);
    }),
  ),
  email_draft_list: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const status = input.status ?? "pending";
      const rows = yield* sql<DraftSqlRow>`
        SELECT provider, account, draft_id, mail_thread_id, origin_thread_id, status, created_at
        FROM context_email_drafts
        WHERE status = ${status}
        ORDER BY created_at DESC
        LIMIT ${LIST_LIMIT}
      `.pipe(Effect.catch(sqlFailure));
      return { drafts: rows.map(toRow) };
    }),
  ),
  email_draft_discard: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.formatIso(yield* DateTime.now);
      const account = normalizeDraftAccount(input.provider, input.account);
      const rows = yield* sql<{ readonly draft_id: string }>`
        UPDATE context_email_drafts
        SET status = 'discarded', updated_at = ${now}
        WHERE provider = ${input.provider} AND account = ${account}
          AND draft_id = ${input.draftId} AND status = 'pending'
        RETURNING draft_id
      `.pipe(Effect.catch(sqlFailure));
      return { discarded: rows.length > 0 };
    }),
  ),
});
