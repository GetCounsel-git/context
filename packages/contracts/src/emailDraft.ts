import * as Schema from "effect/Schema";

/** The Context desktop email draft card's one RPC: read a draft, edit it, or send it. */
export const EmailDraftProvider = Schema.Literals(["gmail", "outlook"]);

/** A file attached to a draft. `cached` is whether Context holds its own copy to resend. */
export const EmailDraftAttachment = Schema.Struct({
  filename: Schema.String,
  mimeType: Schema.String,
  size: Schema.Number,
  cached: Schema.Boolean,
  /** What to open or remove it by, for a draft held in the cloud. */
  id: Schema.optionalKey(Schema.String),
});
export type EmailDraftAttachment = typeof EmailDraftAttachment.Type;

export const EmailDraftFields = Schema.Struct({
  to: Schema.Array(Schema.String),
  cc: Schema.Array(Schema.String),
  bcc: Schema.Array(Schema.String),
  subject: Schema.String,
  body: Schema.String,
  /** Read-only from the client: the server keeps a draft's attachments itself. */
  attachments: Schema.optional(Schema.Array(EmailDraftAttachment)),
});
export type EmailDraftFields = typeof EmailDraftFields.Type;

const target = {
  provider: EmailDraftProvider,
  /** Empty to find the draft by its id alone. */
  account: Schema.String,
  draftId: Schema.String,
};

export const EmailDraftActionInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("get"), ...target }),
  Schema.Struct({ action: Schema.Literal("send"), ...target }),
  /** Deletes the draft from the mailbox and marks it deleted here. */
  Schema.Struct({ action: Schema.Literal("delete"), ...target }),
  Schema.Struct({ action: Schema.Literal("update"), ...target, fields: EmailDraftFields }),
]);
export type EmailDraftActionInput = typeof EmailDraftActionInput.Type;

export const EmailDraftView = Schema.Struct({
  provider: EmailDraftProvider,
  account: Schema.String,
  draftId: Schema.String,
  status: Schema.Literals(["pending", "sent", "discarded"]),
  snapshot: Schema.NullOr(EmailDraftFields),
  sentMessageId: Schema.NullOr(Schema.String),
});
export type EmailDraftView = typeof EmailDraftView.Type;

export const EmailDraftActionResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), draft: EmailDraftView }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);
export type EmailDraftActionResult = typeof EmailDraftActionResult.Type;

/** The drafts tracked for some threads: the main chat shows each worker's drafts by this. */
export const EmailDraftListInput = Schema.Struct({
  originThreadIds: Schema.Array(Schema.String),
});
export type EmailDraftListInput = typeof EmailDraftListInput.Type;

export const EmailDraftListItem = Schema.Struct({
  ...EmailDraftView.fields,
  originThreadId: Schema.String,
  createdAt: Schema.String,
});
export type EmailDraftListItem = typeof EmailDraftListItem.Type;

export const EmailDraftListResult = Schema.Struct({ drafts: Schema.Array(EmailDraftListItem) });
export type EmailDraftListResult = typeof EmailDraftListResult.Type;
