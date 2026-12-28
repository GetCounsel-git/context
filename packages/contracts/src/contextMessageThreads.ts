import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";

/**
 * Context desktop's main-chat message threads: which the user has read or marked unread, and
 * server-side root resolution for replies whose original message is paged out of the loaded history window.
 */
export const ContextMessageThreadMarksListInput = Schema.Struct({
  threadId: ThreadId,
});
export type ContextMessageThreadMarksListInput = typeof ContextMessageThreadMarksListInput.Type;

export const ContextMessageThreadMarksListResult = Schema.Struct({
  /** By root id: epoch milliseconds of the newest reply or request the user has seen. */
  readThrough: Schema.Record(Schema.String, Schema.Number),
  /** Root ids of the threads the user marked unread and has not opened since. */
  markedUnread: Schema.Array(Schema.String),
});
export type ContextMessageThreadMarksListResult = typeof ContextMessageThreadMarksListResult.Type;

/** Marks a thread read, or unread. */
export const ContextThreadReadSetInput = Schema.Struct({
  threadId: ThreadId,
  rootId: Schema.NonEmptyString,
  /** The newest thing seen, never moving back; null marks the thread unread. */
  readThrough: Schema.NullOr(Schema.Number),
});
export type ContextThreadReadSetInput = typeof ContextThreadReadSetInput.Type;

export const ResolvedMessageThreadRoot = Schema.Struct({
  rootId: Schema.String,
  rootOrdinal: Schema.Number,
  excerpt: Schema.String,
  firstReplyId: Schema.NullOr(Schema.String),
});
export type ResolvedMessageThreadRoot = typeof ResolvedMessageThreadRoot.Type;

export const ContextMessageThreadRootsResolveInput = Schema.Struct({
  threadId: ThreadId,
  /** Referenced message ids, turn item ids, or message refs not found in the loaded window. */
  lookupIds: Schema.Array(Schema.String),
});
export type ContextMessageThreadRootsResolveInput =
  typeof ContextMessageThreadRootsResolveInput.Type;

export const ContextMessageThreadRootsResolveResult = Schema.Struct({
  /** Maps each resolved lookup key to its canonical rootId. */
  memberRoots: Schema.Record(Schema.String, Schema.String),
  /** Metadata for every referenced rootId. */
  roots: Schema.Record(Schema.String, ResolvedMessageThreadRoot),
});
export type ContextMessageThreadRootsResolveResult =
  typeof ContextMessageThreadRootsResolveResult.Type;
