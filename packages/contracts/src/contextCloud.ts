/**
 * Signing in to a Context cloud account from the desktop app. The main process makes the calls and
 * keeps the tokens; the window only ever learns which step comes next.
 */
import * as Schema from "effect/Schema";

import { CalendarUpdateView } from "./calendarUpdate.ts";
import { ChatMessagePlatform, ChatMessageView } from "./chatMessage.ts";
import { EmailDraftFields } from "./emailDraft.ts";

const Text = Schema.String.check(Schema.isMaxLength(4_096));

/** Something the agent needs a yes for. `title` and `details` say what approving does. */
export const ContextCloudApproval = Schema.Struct({
  id: Text,
  kind: Text,
  title: Schema.String,
  details: Schema.Array(Schema.String),
  status: Schema.Literals([
    "pending",
    "approved",
    "applied",
    "failed",
    "declined",
    "expired",
    "closed",
  ]),
  /** The draft a calendar change can be drawn from. */
  draftId: Schema.optionalKey(Text),
});
export type ContextCloudApproval = typeof ContextCloudApproval.Type;

/** Something held for the person until they send it. `version` changes with its content. */
export const ContextCloudDraft = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("email"),
    version: Schema.String,
    fields: EmailDraftFields,
    /** The lines the body ends with that are a signature, to set apart. */
    bodySignature: Schema.NullOr(Schema.String),
    /** A signature kept apart from the body. */
    signature: Schema.NullOr(Schema.String),
    status: Schema.Literals(["pending", "sending", "sent"]),
    error: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("chat"),
    version: Schema.String,
    message: ChatMessageView,
  }),
  Schema.Struct({
    kind: Schema.Literal("calendar"),
    version: Schema.String,
    update: CalendarUpdateView,
  }),
]);
export type ContextCloudDraft = typeof ContextCloudDraft.Type;

const Addresses = Schema.Array(Schema.String).check(Schema.isMaxLength(100));

/** `id` is also what a reply names. */
export const ContextCloudMessage = Schema.Struct({
  id: Text,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  createdAt: Text,
  replyToId: Schema.NullOr(Text),
  files: Schema.Array(
    Schema.Struct({ fileId: Text, name: Text, sizeBytes: Schema.NullOr(Schema.Number) }),
  ),
  reactions: Schema.Array(Schema.Struct({ emoji: Text })),
  approval: Schema.optionalKey(ContextCloudApproval),
});
export type ContextCloudMessage = typeof ContextCloudMessage.Type;

/** Someone a message can mention. The handle, title and picture tell two of one name apart. */
export const ContextCloudPerson = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  handle: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  imageUrl: Schema.NullOr(Schema.String),
});
export type ContextCloudPerson = typeof ContextCloudPerson.Type;

/** A channel a message can link to. */
export const ContextCloudChannel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  isPrivate: Schema.Boolean,
  isMember: Schema.Boolean,
});
export type ContextCloudChannel = typeof ContextCloudChannel.Type;

/** Empty text is the default line. */
export const ContextCloudSignature = Schema.Struct({ enabled: Schema.Boolean, text: Text });
export type ContextCloudSignature = typeof ContextCloudSignature.Type;

export const ContextCloudProvider = Schema.Literals(["google", "microsoft"]);
export type ContextCloudProvider = typeof ContextCloudProvider.Type;

export const ContextCloudRequest = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status") }),
  Schema.Struct({ type: Schema.Literal("provider"), provider: ContextCloudProvider }),
  Schema.Struct({ type: Schema.Literal("cancel") }),
  Schema.Struct({ type: Schema.Literal("emailCode"), email: Text }),
  Schema.Struct({ type: Schema.Literal("verifyEmail"), email: Text, code: Text }),
  Schema.Struct({
    type: Schema.Literal("mfa"),
    code: Text,
    pendingToken: Text,
    challengeId: Text,
    integrationContext: Schema.optionalKey(Text),
  }),
  Schema.Struct({ type: Schema.Literal("emailVerification"), code: Text, pendingToken: Text }),
  Schema.Struct({ type: Schema.Literal("signupStart"), code: Text, email: Text }),
  Schema.Struct({
    type: Schema.Literal("signupRedeem"),
    code: Text,
    email: Text,
    verificationCode: Text,
    organizationName: Text,
    firstName: Text,
    lastName: Text,
  }),
  /** `id` stays the same on a retry, so one message is queued once. */
  Schema.Struct({
    type: Schema.Literal("send"),
    id: Text,
    text: Schema.String.check(Schema.isMaxLength(20_000)),
    replyToId: Schema.optionalKey(Text),
  }),
  /** The chat, newest first. `startAfter` is the id of the oldest message already held. */
  Schema.Struct({ type: Schema.Literal("messages"), startAfter: Schema.optionalKey(Text) }),
  /** The first decision counts, wherever it was made. */
  Schema.Struct({
    type: Schema.Literal("decide"),
    approvalId: Text,
    decision: Schema.Literals(["approve", "decline"]),
  }),
  /** A held email, or (`outbox`) a Slack or Teams message or a calendar change. */
  Schema.Struct({
    type: Schema.Literal("draft"),
    from: Schema.Literals(["email", "outbox"]),
    id: Text,
    action: Schema.Literals(["get", "save", "send", "discard", "attach", "detach"]),
    /** The version on screen: nothing newer is overwritten or sent unseen. */
    version: Schema.optionalKey(Text),
    /** For `save`, only what changed. */
    changes: Schema.optionalKey(
      Schema.Struct({
        subject: Schema.optionalKey(Schema.String),
        body: Schema.optionalKey(Schema.String),
        to: Schema.optionalKey(Addresses),
        cc: Schema.optionalKey(Addresses),
        bcc: Schema.optionalKey(Addresses),
        text: Schema.optionalKey(Schema.String),
        broadcast: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    /** For `attach`. */
    file: Schema.optionalKey(
      Schema.Struct({ name: Schema.String, type: Schema.String, data: Schema.Uint8Array }),
    ),
    /** For `detach`, one of the draft's own files. */
    fileId: Schema.optionalKey(Text),
  }),
  /** Who `@query`, or which channels `#query`, could mean in a message there. */
  Schema.Struct({
    type: Schema.Literals(["people", "channels"]),
    platform: ChatMessagePlatform,
    query: Schema.String.check(Schema.isMaxLength(40)),
  }),
  /** The signature on email drafts; `save` changes it. */
  Schema.Struct({
    type: Schema.Literal("signature"),
    save: Schema.optionalKey(ContextCloudSignature),
  }),
  /** Where to listen for a nudge that there is something new. */
  Schema.Struct({ type: Schema.Literal("socket") }),
  /** Reads a file that goes with a draft, to show it. */
  Schema.Struct({ type: Schema.Literal("draftFile"), fileId: Text }),
  /** Saves a file from the cloud to the Downloads folder. */
  Schema.Struct({ type: Schema.Literal("file"), fileId: Text, name: Text }),
  Schema.Struct({ type: Schema.Literal("signOut") }),
]);
export type ContextCloudRequest = typeof ContextCloudRequest.Type;

export const ContextCloudResult = Schema.Union([
  Schema.Struct({ type: Schema.Literal("signedIn"), email: Schema.String }),
  Schema.Struct({ type: Schema.Literal("signedOut") }),
  Schema.Struct({ type: Schema.Literal("codeSent") }),
  Schema.Struct({ type: Schema.Literal("sent"), message: ContextCloudMessage }),
  /** How an approval stands after a decision, and the message that asked for it. */
  Schema.Struct({
    type: Schema.Literal("approval"),
    messageId: Text,
    approval: ContextCloudApproval,
  }),
  Schema.Struct({
    type: Schema.Literal("messages"),
    messages: Schema.Array(ContextCloudMessage),
    hasMore: Schema.Boolean,
  }),
  /** Null when it is no longer held. */
  Schema.Struct({ type: Schema.Literal("draft"), draft: Schema.NullOr(ContextCloudDraft) }),
  /** Best match first. */
  Schema.Struct({ type: Schema.Literal("people"), people: Schema.Array(ContextCloudPerson) }),
  Schema.Struct({
    type: Schema.Literal("channels"),
    channels: Schema.Array(ContextCloudChannel),
  }),
  Schema.Struct({ type: Schema.Literal("signature"), signature: ContextCloudSignature }),
  Schema.Struct({ type: Schema.Literal("saved") }),
  Schema.Struct({
    type: Schema.Literal("draftFile"),
    mimeType: Schema.String,
    data: Schema.Uint8Array,
  }),
  Schema.Struct({ type: Schema.Literal("socket"), url: Text }),
  Schema.Struct({
    type: Schema.Literal("mfa"),
    pendingToken: Schema.String,
    challengeId: Schema.String,
    integrationContext: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("emailVerification"), pendingToken: Schema.String }),
  /** `requested`: the email's domain already has an organization, whose admins were asked. */
  Schema.Struct({
    type: Schema.Literal("signup"),
    status: Schema.Literals(["created", "requested"]),
    organizationName: Schema.String,
  }),
  /** `message` is the server's own words, or null when it could not be reached. */
  Schema.Struct({ type: Schema.Literal("failed"), message: Schema.NullOr(Schema.String) }),
]);
export type ContextCloudResult = typeof ContextCloudResult.Type;
