/**
 * Desktop-only persistence for Context's main-chat message threads: which the user has read or
 * marked unread, and an incremental thread-membership index so replies to paged-out roots stay in
 * their thread.
 * Gated on `IS_LOCAL_CONTEXT_MODE` with idempotent tables so upstream `Migrations.ts` stays clean.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ContextMessageThreadRootsResolveInput,
  ContextMessageThreadRootsResolveResult,
  ContextMessageThreadMarksListInput,
  ContextMessageThreadMarksListResult,
  ContextThreadReadSetInput,
  ResolvedMessageThreadRoot,
} from "@t3tools/contracts/contextMessageThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  desktopMessageFromToolItem,
  forwardedUserMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { CONTEXT_MESSAGE_PREFIX, IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const DESKTOP_REF_PREFIX = "desktop:";
const MAX_LOOKUP_IDS = 500;
const MAX_WORKER_DEPTH = 16;
const MAX_EXCERPT_CHARS = 240;

const EMPTY_MARKS_LIST: ContextMessageThreadMarksListResult = { readThrough: {}, markedUnread: [] };
const EMPTY_RESOLVED_ROOTS: ContextMessageThreadRootsResolveResult = {
  memberRoots: {},
  roots: {},
};

const runKey = (runId: string) => `run:${runId}`;
const WORKER_KEY_PREFIX = "worker:";
const workerKey = (childThreadId: string) => `${WORKER_KEY_PREFIX}${childThreadId}`;

function decodeXmlAttribute(header: string, name: string): string | undefined {
  const needle = ` ${name}="`;
  const start = header.indexOf(needle);
  if (start === -1) return undefined;
  const valueStart = start + needle.length;
  const end = header.indexOf('"', valueStart);
  if (end === -1) return undefined;
  return header
    .slice(valueStart, end)
    .replaceAll("&lt;", "<")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

function parseInboundHeader(item: {
  readonly creationSource?: unknown;
  readonly messageId: string;
  readonly text: string;
}): { readonly ref?: string; readonly replyTo?: string } | undefined {
  if (
    item.creationSource !== "server" ||
    !item.messageId.startsWith(CONTEXT_MESSAGE_PREFIX) ||
    !item.text.startsWith("<inbound_message ")
  ) {
    return undefined;
  }
  const newline = item.text.indexOf("\n");
  const header = newline === -1 ? item.text : item.text.slice(0, newline);
  const ref = decodeXmlAttribute(header, "ref");
  const replyTo = decodeXmlAttribute(header, "reply_to");
  return {
    ...(ref ? { ref } : {}),
    ...(replyTo ? { replyTo } : {}),
  };
}

function plainExcerpt(raw: string): string {
  let body = raw;
  if (body.startsWith("<inbound_message ")) {
    const newline = body.indexOf("\n");
    if (newline !== -1) body = body.slice(newline + 1);
    if (body.endsWith("</inbound_message>")) {
      body = body.slice(0, -"</inbound_message>".length);
    }
  }
  const compact = body.replace(/\s+/gu, " ").trim();
  return compact.length <= MAX_EXCERPT_CHARS
    ? compact
    : `${compact.slice(0, MAX_EXCERPT_CHARS - 1)}…`;
}

function repliedMessageIdFromContext(context: unknown): string | undefined {
  if (!Predicate.isObject(context) || !Array.isArray(context.records)) return undefined;
  for (const record of context.records) {
    if (!Predicate.isObject(record) || record.kind !== "response") continue;
    const citation = record.citation;
    if (Predicate.isObject(citation) && typeof citation.messageId === "string") {
      return citation.messageId;
    }
  }
  return undefined;
}

interface TurnItemRow {
  readonly turn_item_id: string;
  readonly ordinal: number;
  readonly type: string;
  readonly status: string;
  readonly payload_json: string;
}

interface RootRecord {
  readonly rootId: string;
  readonly rootOrdinal: number;
  readonly excerpt: string;
  firstReplyId: string | null;
}

const initializeTables = Effect.fn("ContextMessageThreads.initializeTables")(function* (
  sql: SqlClient.SqlClient,
) {
  if (!IS_LOCAL_CONTEXT_MODE) return;
  yield* sql`DROP TABLE IF EXISTS context_settled_threads`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS context_thread_reads (
      thread_id    TEXT NOT NULL,
      root_id      TEXT NOT NULL,
      read_through INTEGER NOT NULL,
      PRIMARY KEY (thread_id, root_id)
    )
  `;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(context_thread_reads)`;
  if (!columns.some((column) => column.name === "marked_unread")) {
    yield* sql`ALTER TABLE context_thread_reads ADD COLUMN marked_unread INTEGER NOT NULL DEFAULT 0`;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS context_message_thread_state (
      thread_id    TEXT PRIMARY KEY,
      last_ordinal INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS context_message_thread_roots (
      thread_id      TEXT NOT NULL,
      root_id        TEXT NOT NULL,
      root_ordinal   INTEGER NOT NULL,
      root_excerpt   TEXT NOT NULL,
      first_reply_id TEXT,
      PRIMARY KEY (thread_id, root_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS context_message_thread_members (
      thread_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      root_id   TEXT NOT NULL,
      PRIMARY KEY (thread_id, member_id)
    )
  `;
});

export class ContextMessageThreads extends Context.Service<
  ContextMessageThreads,
  {
    readonly listMarks: (
      input: ContextMessageThreadMarksListInput,
    ) => Effect.Effect<ContextMessageThreadMarksListResult>;
    readonly setRead: (input: ContextThreadReadSetInput) => Effect.Effect<void>;
    readonly resolveRoots: (
      input: ContextMessageThreadRootsResolveInput,
    ) => Effect.Effect<ContextMessageThreadRootsResolveResult>;
  }
>()("t3/context/ContextMessageThreads") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const indexLock = Semaphore.makeUnsafe(1);
  if (IS_LOCAL_CONTEXT_MODE) {
    yield* initializeTables(sql).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to initialize Context message thread tables", { cause }),
      ),
    );
  }

  const syncIndex = Effect.fn("ContextMessageThreads.syncIndex")(function* (threadId: ThreadId) {
    const stateRows = yield* sql<{ readonly last_ordinal: number }>`
      SELECT last_ordinal FROM context_message_thread_state WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    let lastOrdinal = stateRows[0]?.last_ordinal ?? 0;

    const maxRows = yield* sql<{ readonly max_ordinal: number | null }>`
      SELECT MAX(ordinal) AS max_ordinal
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    const maxOrdinal = maxRows[0]?.max_ordinal ?? null;
    if (maxOrdinal === null) return;

    const reset = maxOrdinal < lastOrdinal;
    if (reset) lastOrdinal = 0;

    const rows = yield* sql<TurnItemRow>`
      SELECT turn_item_id, ordinal, type, status, payload_json
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
        AND ordinal > ${lastOrdinal}
        AND type IN ('user_message', 'dynamic_tool', 'subagent')
      ORDER BY ordinal ASC, turn_item_id ASC
    `.pipe(NodeSqliteClient.readOnly);
    if (rows.length === 0 && !reset) return;

    const existingRoots = reset
      ? []
      : yield* sql<{
          readonly root_id: string;
          readonly root_ordinal: number;
          readonly root_excerpt: string;
          readonly first_reply_id: string | null;
        }>`
          SELECT root_id, root_ordinal, root_excerpt, first_reply_id
          FROM context_message_thread_roots
          WHERE thread_id = ${threadId}
        `.pipe(NodeSqliteClient.readOnly);
    const existingMembers = reset
      ? []
      : yield* sql<{ readonly member_id: string; readonly root_id: string }>`
          SELECT member_id, root_id
          FROM context_message_thread_members
          WHERE thread_id = ${threadId}
        `.pipe(NodeSqliteClient.readOnly);

    const roots = new Map<string, RootRecord>(
      existingRoots.map((row) => [
        row.root_id,
        {
          rootId: row.root_id,
          rootOrdinal: row.root_ordinal,
          excerpt: row.root_excerpt,
          firstReplyId: row.first_reply_id,
        },
      ]),
    );
    const members = new Map<string, string>(
      existingMembers.map((row) => [row.member_id, row.root_id]),
    );

    const parsedRows: Array<{ readonly row: TurnItemRow; readonly item: Record<string, unknown> }> =
      [];
    let firstPendingOrdinal: number | undefined;
    for (const row of rows) {
      if (
        firstPendingOrdinal === undefined &&
        row.status !== "completed" &&
        row.status !== "failed" &&
        row.status !== "cancelled"
      ) {
        firstPendingOrdinal = row.ordinal;
      }
      const parsed = decodeUnknownJson(row.payload_json);
      if (Option.isSome(parsed) && Predicate.isObject(parsed.value)) {
        parsedRows.push({ row, item: parsed.value });
      }
    }

    const forwardedRefByWorker = new Map<string, string>();
    for (const { row, item } of parsedRows) {
      if (row.type !== "dynamic_tool" || row.status === "failed") continue;
      const forwarded = forwardedUserMessageFromToolItem({
        toolName: typeof item.toolName === "string" ? item.toolName : null,
        input: item.input,
        output: item.output,
      });
      if (!forwarded || forwarded.isFollowUp) continue;
      const firstRef = forwarded.messageRefs[0];
      if (!firstRef) continue;
      if (forwarded.threadId && !forwardedRefByWorker.has(forwarded.threadId)) {
        forwardedRefByWorker.set(forwarded.threadId, firstRef);
      }
      if (forwarded.taskId && !forwardedRefByWorker.has(forwarded.taskId)) {
        forwardedRefByWorker.set(forwarded.taskId, firstRef);
      }
    }

    const dirtyRoots = new Map<string, RootRecord>();
    const dirtyMembers = new Map<string, string>();
    const recordMember = (memberId: string, rootId: string) => {
      if (members.get(memberId) === rootId) return;
      members.set(memberId, rootId);
      dirtyMembers.set(memberId, rootId);
    };
    const recordRoot = (record: RootRecord) => {
      roots.set(record.rootId, record);
      dirtyRoots.set(record.rootId, record);
    };

    for (const { row, item } of parsedRows) {
      const runId = typeof item.runId === "string" ? item.runId : null;
      if (row.type === "user_message") {
        const messageId = typeof item.messageId === "string" ? item.messageId : undefined;
        const text = typeof item.text === "string" ? item.text : "";
        if (item.createdBy === "user" && messageId) {
          const answered = repliedMessageIdFromContext(item.context);
          const inbound = parseInboundHeader({
            creationSource: item.creationSource,
            messageId,
            text,
          });
          const existingRootId =
            (answered
              ? (members.get(answered) ?? (roots.has(answered) ? answered : undefined))
              : undefined) ?? (inbound?.replyTo ? members.get(inbound.replyTo) : undefined);
          const rootId = existingRootId ?? messageId;
          if (!existingRootId && !roots.has(rootId)) {
            recordRoot({
              rootId,
              rootOrdinal: row.ordinal,
              excerpt: plainExcerpt(text),
              firstReplyId: null,
            });
          }
          recordMember(messageId, rootId);
          recordMember(`${DESKTOP_REF_PREFIX}${messageId}`, rootId);
          if (inbound?.ref) recordMember(inbound.ref, rootId);
          if (runId) recordMember(runKey(runId), rootId);
          continue;
        }
        const senderThreadId = typeof item.senderThreadId === "string" ? item.senderThreadId : null;
        if (senderThreadId && runId) {
          const owner = members.get(workerKey(senderThreadId));
          if (owner) recordMember(runKey(runId), owner);
        }
        continue;
      }

      if (row.type === "subagent") {
        const childThreadId = typeof item.childThreadId === "string" ? item.childThreadId : null;
        const subagentId = typeof item.subagentId === "string" ? item.subagentId : null;
        const sourceMessageRef =
          typeof item.sourceMessageRef === "string" ? item.sourceMessageRef : undefined;
        const explicitRef =
          sourceMessageRef ??
          (childThreadId ? forwardedRefByWorker.get(childThreadId) : undefined) ??
          (subagentId ? forwardedRefByWorker.get(subagentId) : undefined);
        const existingOwner = childThreadId ? members.get(workerKey(childThreadId)) : undefined;
        const runOwner = runId ? members.get(runKey(runId)) : undefined;
        const owner =
          existingOwner ??
          (explicitRef ? members.get(explicitRef) : undefined) ??
          (explicitRef === undefined ? runOwner : undefined);
        if (owner && childThreadId && !existingOwner) {
          recordMember(workerKey(childThreadId), owner);
        }
        continue;
      }

      if (row.type !== "dynamic_tool" || row.status !== "completed") continue;
      const sent = desktopMessageFromToolItem({
        toolName: typeof item.toolName === "string" ? item.toolName : null,
        input: item.input,
        output: item.output,
      });
      if (!sent) continue;
      const itemId = typeof item.id === "string" ? item.id : row.turn_item_id;
      let rootId =
        (sent.replyToRef ? members.get(sent.replyToRef) : undefined) ??
        (runId ? members.get(runKey(runId)) : undefined);
      if (!rootId) {
        rootId = itemId;
        if (!roots.has(rootId)) {
          recordRoot({
            rootId,
            rootOrdinal: row.ordinal,
            excerpt: plainExcerpt(sent.text),
            firstReplyId: itemId,
          });
        }
      } else {
        const root = roots.get(rootId);
        if (root && root.firstReplyId === null) {
          root.firstReplyId = itemId;
          dirtyRoots.set(root.rootId, root);
        }
      }
      recordMember(itemId, rootId);
      if (sent.ref) recordMember(sent.ref, rootId);
    }

    const nextOrdinal =
      firstPendingOrdinal !== undefined
        ? Math.max(lastOrdinal, firstPendingOrdinal - 1)
        : (rows.at(-1)?.ordinal ?? lastOrdinal);

    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (reset) {
          yield* sql`DELETE FROM context_message_thread_roots WHERE thread_id = ${threadId}`;
          yield* sql`DELETE FROM context_message_thread_members WHERE thread_id = ${threadId}`;
        }
        for (const root of dirtyRoots.values()) {
          yield* sql`
            INSERT INTO context_message_thread_roots
              (thread_id, root_id, root_ordinal, root_excerpt, first_reply_id)
            VALUES
              (${threadId}, ${root.rootId}, ${root.rootOrdinal}, ${root.excerpt}, ${root.firstReplyId})
            ON CONFLICT(thread_id, root_id) DO UPDATE SET
              first_reply_id = COALESCE(context_message_thread_roots.first_reply_id, excluded.first_reply_id)
          `;
        }
        for (const [memberId, rootId] of dirtyMembers) {
          yield* sql`
            INSERT INTO context_message_thread_members (thread_id, member_id, root_id)
            VALUES (${threadId}, ${memberId}, ${rootId})
            ON CONFLICT(thread_id, member_id) DO UPDATE SET root_id = excluded.root_id
          `;
        }
        yield* sql`
          INSERT INTO context_message_thread_state (thread_id, last_ordinal)
          VALUES (${threadId}, ${nextOrdinal})
          ON CONFLICT(thread_id) DO UPDATE SET last_ordinal = excluded.last_ordinal
        `;
      }),
    );
  });

  const listMarks = Effect.fn("ContextMessageThreads.listMarks")(function* (
    input: ContextMessageThreadMarksListInput,
  ) {
    if (!IS_LOCAL_CONTEXT_MODE) return EMPTY_MARKS_LIST;
    return yield* sql<{
      readonly root_id: string;
      readonly read_through: number;
      readonly marked_unread: number;
    }>`
      SELECT root_id, read_through, marked_unread
      FROM context_thread_reads
      WHERE thread_id = ${input.threadId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows): ContextMessageThreadMarksListResult => ({
        // Marked unread before it was ever read, a thread has no read time.
        readThrough: Object.fromEntries(
          rows.flatMap((row) => (row.read_through > 0 ? [[row.root_id, row.read_through]] : [])),
        ),
        markedUnread: rows.flatMap((row) => (row.marked_unread ? [row.root_id] : [])),
      })),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to list message thread marks", { cause }).pipe(
          Effect.as(EMPTY_MARKS_LIST),
        ),
      ),
    );
  });

  const setRead = Effect.fn("ContextMessageThreads.setRead")(function* (
    input: ContextThreadReadSetInput,
  ) {
    if (!IS_LOCAL_CONTEXT_MODE) return;
    yield* sql`
      INSERT INTO context_thread_reads (thread_id, root_id, read_through, marked_unread)
      VALUES (
        ${input.threadId}, ${input.rootId}, ${input.readThrough ?? 0},
        ${input.readThrough === null ? 1 : 0}
      )
      ON CONFLICT(thread_id, root_id) DO UPDATE SET
        read_through = MAX(context_thread_reads.read_through, excluded.read_through),
        marked_unread = excluded.marked_unread
    `.pipe(Effect.orDie);
  });

  const resolveRoots = Effect.fn("ContextMessageThreads.resolveRoots")(function* (
    input: ContextMessageThreadRootsResolveInput,
  ) {
    if (!IS_LOCAL_CONTEXT_MODE) return EMPTY_RESOLVED_ROOTS;
    const keys = [...new Set(input.lookupIds.map((id) => id.trim()).filter(Boolean))].slice(
      0,
      MAX_LOOKUP_IDS,
    );
    if (keys.length === 0) return EMPTY_RESOLVED_ROOTS;
    return yield* indexLock
      .withPermit(
        Effect.gen(function* () {
          yield* syncIndex(input.threadId);
          const matchedMembers = yield* sql<{
            readonly member_id: string;
            readonly root_id: string;
          }>`
          SELECT member_id, root_id
          FROM context_message_thread_members
          WHERE thread_id = ${input.threadId}
            AND member_id IN ${sql.in(keys)}
        `.pipe(NodeSqliteClient.readOnly);

          const memberRoots: Record<string, string> = {};
          const rootIds = new Set<string>();
          for (const row of matchedMembers) {
            memberRoots[row.member_id] = row.root_id;
            rootIds.add(row.root_id);
          }
          // A worker's own workers work for the same message. The index only holds the main chat's.
          const nested = keys.filter(
            (key) => key.startsWith(WORKER_KEY_PREFIX) && memberRoots[key] === undefined,
          );
          if (nested.length > 0) {
            const ancestors = yield* sql<{
              readonly member_id: string;
              readonly root_id: string;
            }>`
            WITH RECURSIVE ancestors(member_id, thread_id, depth) AS (
              SELECT ${WORKER_KEY_PREFIX} || thread_id, thread_id, 0
              FROM orchestration_v2_projection_threads
              WHERE thread_id IN ${sql.in(nested.map((key) => key.slice(WORKER_KEY_PREFIX.length)))}
              UNION
              SELECT ancestors.member_id,
                json_extract(thread.payload_json, '$.lineage.parentThreadId'),
                ancestors.depth + 1
              FROM ancestors
              JOIN orchestration_v2_projection_threads AS thread
                ON thread.thread_id = ancestors.thread_id
              WHERE ancestors.depth < ${MAX_WORKER_DEPTH}
            )
            SELECT ancestors.member_id, member.root_id
            FROM ancestors
            JOIN context_message_thread_members AS member
              ON member.thread_id = ${input.threadId}
              AND member.member_id = ${WORKER_KEY_PREFIX} || ancestors.thread_id
            ORDER BY ancestors.depth DESC
          `.pipe(NodeSqliteClient.readOnly);
            // Deepest first, so the nearest ancestor is the one that stays.
            for (const row of ancestors) memberRoots[row.member_id] = row.root_id;
            for (const key of nested) {
              const rootId = memberRoots[key];
              if (rootId !== undefined) rootIds.add(rootId);
            }
          }
          // Also allow direct lookup by root_id when a caller only holds the root id.
          for (const key of keys) {
            if (memberRoots[key] === undefined) rootIds.add(key);
          }

          const roots: Record<string, ResolvedMessageThreadRoot> = {};
          if (rootIds.size > 0) {
            const matchedRoots = yield* sql<{
              readonly root_id: string;
              readonly root_ordinal: number;
              readonly root_excerpt: string;
              readonly first_reply_id: string | null;
            }>`
            SELECT root_id, root_ordinal, root_excerpt, first_reply_id
            FROM context_message_thread_roots
            WHERE thread_id = ${input.threadId}
              AND root_id IN ${sql.in([...rootIds])}
          `.pipe(NodeSqliteClient.readOnly);
            for (const row of matchedRoots) {
              roots[row.root_id] = {
                rootId: row.root_id,
                rootOrdinal: row.root_ordinal,
                excerpt: row.root_excerpt,
                firstReplyId: row.first_reply_id,
              };
              if (keys.includes(row.root_id) && memberRoots[row.root_id] === undefined) {
                memberRoots[row.root_id] = row.root_id;
              }
            }
          }
          return { memberRoots, roots };
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to resolve Context message thread roots", { cause }).pipe(
            Effect.as(EMPTY_RESOLVED_ROOTS),
          ),
        ),
      );
  });

  return ContextMessageThreads.of({
    listMarks,
    setRead,
    resolveRoots,
  });
});

export const layer = Layer.effect(ContextMessageThreads, make);
