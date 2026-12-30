/**
 * Signing in to a Counsel cloud account from the desktop app. The main process makes the calls and
 * keeps the tokens; the window only ever learns which step comes next.
 */
import * as Schema from "effect/Schema";

const Text = Schema.String.check(Schema.isMaxLength(4_096));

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
});
export type ContextCloudMessage = typeof ContextCloudMessage.Type;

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
    firmName: Text,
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
  /** Where to listen for a nudge that there is something new. */
  Schema.Struct({ type: Schema.Literal("socket") }),
  /** Saves a file the VM sent to the Downloads folder. */
  Schema.Struct({ type: Schema.Literal("file"), fileId: Text, name: Text }),
  Schema.Struct({ type: Schema.Literal("signOut") }),
]);
export type ContextCloudRequest = typeof ContextCloudRequest.Type;

export const ContextCloudResult = Schema.Union([
  Schema.Struct({ type: Schema.Literal("signedIn"), email: Schema.String }),
  Schema.Struct({ type: Schema.Literal("signedOut") }),
  Schema.Struct({ type: Schema.Literal("codeSent") }),
  Schema.Struct({ type: Schema.Literal("sent"), message: ContextCloudMessage }),
  /** What was sent answered a question, so it goes on that message instead of in the chat. */
  Schema.Struct({ type: Schema.Literal("reacted"), messageId: Text, emoji: Text }),
  Schema.Struct({
    type: Schema.Literal("messages"),
    messages: Schema.Array(ContextCloudMessage),
    hasMore: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("saved") }),
  /** `url` carries a short-lived token that can only hear content-free nudges. */
  Schema.Struct({ type: Schema.Literal("socket"), url: Text }),
  Schema.Struct({
    type: Schema.Literal("mfa"),
    pendingToken: Schema.String,
    challengeId: Schema.String,
    integrationContext: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("emailVerification"), pendingToken: Schema.String }),
  /** `requested`: the email's domain already has a firm, whose admins were asked. */
  Schema.Struct({
    type: Schema.Literal("signup"),
    status: Schema.Literals(["created", "requested"]),
    firmName: Schema.String,
  }),
  /** `message` is Counsel's own words, or null when it could not be reached. */
  Schema.Struct({ type: Schema.Literal("failed"), message: Schema.NullOr(Schema.String) }),
]);
export type ContextCloudResult = typeof ContextCloudResult.Type;
