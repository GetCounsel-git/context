/**
 * Context Mode persistence inside T3's existing SQLite database (`SqlClient`).
 *
 * Initializes Context-owned tables idempotently (`CREATE TABLE IF NOT EXISTS`) without adding
 * entries to upstream `Migrations.ts`, so nightly upstream T3 merges stay conflict-free and
 * `checkMigrationHistory` never collides with future upstream migration numbers.
 */
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { currentServerTimeZone, isValidIanaTimeZone } from "../scheduledTasks/Schedule.ts";

export interface WatchdogQuietHours {
  readonly startHour: number;
  readonly endHour: number;
}

export const DEFAULT_WATCHDOG_QUIET_HOURS: WatchdogQuietHours = {
  startHour: 23,
  endHour: 8,
};

export interface WatchdogState {
  readonly lastRunAt: string | null;
  readonly dirtySince: string | null;
  readonly lastUserMessageAt: string | null;
}

export interface StoredWakeReceipt {
  readonly wakeId: string;
  readonly source: string;
  readonly targetKind: string;
  readonly resultJson: string;
  readonly createdAt: string;
}

export interface LegacyScheduleTimeZoneMigration {
  readonly fromTimeZone: string;
  readonly cutoffIso: string;
}

const KEY_USER_TIME_ZONE = "user_time_zone";
const KEY_USER_TIME_ZONE_SYNC_PENDING = "user_time_zone_sync_pending";
const KEY_LEGACY_SCHEDULE_MIGRATION = "legacy_schedule_migration";
const KEY_WATCHDOG_QUIET_HOURS = "watchdog_quiet_hours";
const KEY_WATCHDOG_MANAGED_TASK_IDS = "watchdog_managed_task_ids";
const WAKE_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

function parseLegacyScheduleMigration(
  raw: string | undefined,
): LegacyScheduleTimeZoneMigration | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { fromTimeZone?: unknown; cutoffIso?: unknown };
    if (
      typeof parsed.fromTimeZone === "string" &&
      isValidIanaTimeZone(parsed.fromTimeZone) &&
      typeof parsed.cutoffIso === "string" &&
      parsed.cutoffIso.length > 0
    ) {
      return { fromTimeZone: parsed.fromTimeZone.trim(), cutoffIso: parsed.cutoffIso };
    }
  } catch {
    // Ignore malformed migration records.
  }
  return null;
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const isValidHour = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 23;

function parseQuietHours(raw: string | undefined): WatchdogQuietHours {
  if (!raw) return DEFAULT_WATCHDOG_QUIET_HOURS;
  try {
    const parsed = JSON.parse(raw) as { startHour?: unknown; endHour?: unknown };
    if (isValidHour(parsed.startHour) && isValidHour(parsed.endHour)) {
      return { startHour: parsed.startHour, endHour: parsed.endHour };
    }
  } catch {
    // Ignore malformed stored overrides and use the default quiet-hours window.
  }
  return DEFAULT_WATCHDOG_QUIET_HOURS;
}

function parseManagedTaskIds(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return new Set(
        parsed.filter((item): item is string => typeof item === "string" && item.length > 0),
      );
    }
  } catch {
    // Ignore malformed stored sets.
  }
  return new Set();
}

export interface ContextStoreShape {
  readonly getUserTimeZone: () => Effect.Effect<string | null>;
  readonly setUserTimeZone: (
    timeZone: string,
  ) => Effect.Effect<
    { readonly changed: boolean; readonly timeZone: string } | null,
    SqlError.SqlError
  >;
  readonly isTimeZoneSyncPending: () => Effect.Effect<boolean>;
  readonly clearTimeZoneSyncPending: (
    syncedTimeZone: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Pending one-time migration preserving pre-existing custom `fixed_time` schedules on first `null -> user_time_zone` transition. */
  readonly getPendingLegacyScheduleMigration: () => Effect.Effect<LegacyScheduleTimeZoneMigration | null>;
  /**
   * Runs `writeInTx` (legacy custom-schedule migration + default-TZ schedule recomputation),
   * clears any pending legacy migration marker, and clears `user_time_zone_sync_pending` for
   * `syncedTimeZone` in ONE atomic SQLite transaction, updating caches only after commit.
   */
  readonly commitTimeZoneSync: <A, E, R>(
    syncedTimeZone: string,
    writeInTx: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError.SqlError, R>;
  /** Serializes user time-zone writes with schedule recomputation so older runs never overwrite newer zones. */
  readonly withTimeZoneLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly getWatchdogManagedTaskIds: () => Effect.Effect<ReadonlySet<string>>;
  readonly recordWatchdogManagedTaskId: (taskId: string) => Effect.Effect<void, SqlError.SqlError>;
  /** Runs `writeInTx` and persists `taskId` as Watchdog-managed in one atomic SQLite transaction, updating the in-memory cache only after commit. */
  readonly commitWatchdogManagedTaskId: <A, E, R>(
    taskId: string,
    writeInTx: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError.SqlError, R>;
  readonly forgetWatchdogManagedTaskId: (taskId: string) => Effect.Effect<void, SqlError.SqlError>;
  readonly getWatchdogQuietHours: () => Effect.Effect<WatchdogQuietHours, SqlError.SqlError>;
  readonly setWatchdogQuietHours: (
    hours: WatchdogQuietHours,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly getWatchdogState: () => Effect.Effect<WatchdogState, SqlError.SqlError>;
  readonly recordWatchdogUserMessage: (
    atIso: string,
  ) => Effect.Effect<WatchdogState, SqlError.SqlError>;
  readonly recordWatchdogDispatch: (input: {
    readonly dispatchedAtIso: string;
    readonly snapshotLastUserMessageAt: string | null;
  }) => Effect.Effect<WatchdogState, SqlError.SqlError>;
  readonly getWakeReceipt: (
    wakeId: string,
  ) => Effect.Effect<StoredWakeReceipt | null, SqlError.SqlError>;
  readonly getWakeReceiptByFireKey: (
    fireKey: string,
  ) => Effect.Effect<StoredWakeReceipt | null, SqlError.SqlError>;
  readonly saveWakeReceipt: (
    receipt: StoredWakeReceipt,
    fireKey?: string | null,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
}

export class ContextStore extends Context.Service<ContextStore, ContextStoreShape>()(
  "t3/context/ContextStore",
) {}

export const initializeContextTables = Effect.fn("ContextStore.initializeContextTables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
      CREATE TABLE IF NOT EXISTS context_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
  yield* sql`
      CREATE TABLE IF NOT EXISTS context_watchdog_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_run_at TEXT,
        dirty_since TEXT,
        last_user_message_at TEXT,
        updated_at TEXT NOT NULL
      )
    `;
  yield* sql`
      CREATE TABLE IF NOT EXISTS context_wake_receipts (
        wake_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_context_wake_receipts_created_at
      ON context_wake_receipts(created_at)
    `;
  yield* sql`
      CREATE TABLE IF NOT EXISTS context_wake_fire_aliases (
        fire_key TEXT PRIMARY KEY,
        wake_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_context_wake_fire_aliases_created_at
      ON context_wake_fire_aliases(created_at)
    `;
});

const makeContextStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* initializeContextTables(sql);

  const nowIso = () => Effect.map(DateTime.now, DateTime.formatIso);
  const cutoffIso = DateTime.formatIso(
    DateTime.subtract(yield* DateTime.now, { milliseconds: WAKE_RECEIPT_RETENTION_MS }),
  );
  yield* sql`
    DELETE FROM context_wake_receipts WHERE created_at < ${cutoffIso}
  `.pipe(Effect.ignore);
  yield* sql`
    DELETE FROM context_wake_fire_aliases WHERE created_at < ${cutoffIso}
  `.pipe(Effect.ignore);

  const initialRows = yield* sql<{ readonly key: string; readonly value: string }>`
    SELECT key, value FROM context_kv
    WHERE key IN (
      ${KEY_USER_TIME_ZONE},
      ${KEY_USER_TIME_ZONE_SYNC_PENDING},
      ${KEY_LEGACY_SCHEDULE_MIGRATION},
      ${KEY_WATCHDOG_QUIET_HOURS},
      ${KEY_WATCHDOG_MANAGED_TASK_IDS}
    )
  `.pipe(NodeSqliteClient.readOnly);
  const initialMap = new Map(initialRows.map((row) => [row.key, row.value] as const));
  const storedTz = initialMap.get(KEY_USER_TIME_ZONE);
  const initialTz = storedTz && isValidIanaTimeZone(storedTz) ? storedTz.trim() : null;
  const initialSyncPending = initialMap.get(KEY_USER_TIME_ZONE_SYNC_PENDING) === "1";
  const initialLegacyMigration = parseLegacyScheduleMigration(
    initialMap.get(KEY_LEGACY_SCHEDULE_MIGRATION),
  );
  const initialQuietHours = parseQuietHours(initialMap.get(KEY_WATCHDOG_QUIET_HOURS));
  const initialManagedIds = parseManagedTaskIds(initialMap.get(KEY_WATCHDOG_MANAGED_TASK_IDS));
  const cachedUserTimeZone = yield* Ref.make<string | null>(initialTz);
  const cachedTimeZoneSyncPending = yield* Ref.make<boolean>(initialSyncPending);
  const cachedLegacyMigration = yield* Ref.make<LegacyScheduleTimeZoneMigration | null>(
    initialLegacyMigration,
  );
  const cachedQuietHours = yield* Ref.make<WatchdogQuietHours>(initialQuietHours);
  const cachedManagedTaskIds = yield* Ref.make<ReadonlySet<string>>(initialManagedIds);
  const timeZoneLock = yield* Semaphore.make(1);
  const managedTaskIdsLock = yield* Semaphore.make(1);

  const readWatchdogState = (): Effect.Effect<WatchdogState, SqlError.SqlError> =>
    sql<{
      readonly last_run_at: string | null;
      readonly dirty_since: string | null;
      readonly last_user_message_at: string | null;
    }>`
      SELECT last_run_at, dirty_since, last_user_message_at
      FROM context_watchdog_state
      WHERE id = 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => {
        const row = rows[0];
        return {
          lastRunAt: row?.last_run_at ?? null,
          dirtySince: row?.dirty_since ?? null,
          lastUserMessageAt: row?.last_user_message_at ?? null,
        };
      }),
    );

  const getUserTimeZone: ContextStoreShape["getUserTimeZone"] = () => Ref.get(cachedUserTimeZone);

  const isTimeZoneSyncPending: ContextStoreShape["isTimeZoneSyncPending"] = () =>
    Ref.get(cachedTimeZoneSyncPending);

  const setUserTimeZone: ContextStoreShape["setUserTimeZone"] = Effect.fn(
    "ContextStore.setUserTimeZone",
  )(function* (raw: string) {
    if (!isValidIanaTimeZone(raw)) return null;
    const normalized = raw.trim();
    const previous = yield* Ref.get(cachedUserTimeZone);
    if (previous === normalized) {
      return { changed: false, timeZone: normalized };
    }
    const updatedAt = yield* nowIso();
    const serverTz = previous === null ? currentServerTimeZone() : null;
    const candidateLegacyMigration: LegacyScheduleTimeZoneMigration | null =
      previous === null && serverTz !== null && serverTz !== normalized
        ? { fromTimeZone: serverTz, cutoffIso: updatedAt }
        : null;
    // Mark schedule recomputation (and any first-ever legacy custom schedule migration) pending
    // atomically with the zone change, uninterruptibly through cache updates so client disconnect
    // can never leave SQLite committed with stale in-memory flags.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const recordedLegacyMigration = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO context_kv (key, value, updated_at)
              VALUES (${KEY_USER_TIME_ZONE}, ${normalized}, ${updatedAt})
              ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at
            `;
            yield* sql`
              INSERT INTO context_kv (key, value, updated_at)
              VALUES (${KEY_USER_TIME_ZONE_SYNC_PENDING}, '1', ${updatedAt})
              ON CONFLICT(key) DO UPDATE SET
                value = '1',
                updated_at = excluded.updated_at
            `;
            if (previous === null) {
              const serialized =
                candidateLegacyMigration === null ? "" : encodeJson(candidateLegacyMigration);
              const inserted = yield* sql<{ readonly value: string }>`
                INSERT INTO context_kv (key, value, updated_at)
                VALUES (${KEY_LEGACY_SCHEDULE_MIGRATION}, ${serialized}, ${updatedAt})
                ON CONFLICT(key) DO NOTHING
                RETURNING value
              `;
              if (inserted.length > 0) {
                return candidateLegacyMigration;
              }
            }
            return undefined;
          }),
        );
        yield* Ref.set(cachedUserTimeZone, normalized);
        yield* Ref.set(cachedTimeZoneSyncPending, true);
        if (recordedLegacyMigration !== undefined) {
          yield* Ref.set(cachedLegacyMigration, recordedLegacyMigration);
        }
      }),
    );
    return { changed: true, timeZone: normalized };
  });

  const getPendingLegacyScheduleMigration: ContextStoreShape["getPendingLegacyScheduleMigration"] =
    () => Ref.get(cachedLegacyMigration);

  const commitTimeZoneSync: ContextStoreShape["commitTimeZoneSync"] = <A, E, R>(
    syncedTimeZone: string,
    writeInTx: Effect.Effect<A, E, R>,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const updatedAt = yield* nowIso();
        const { result, clearedSyncPending } = yield* sql.withTransaction(
          Effect.gen(function* () {
            const written = yield* writeInTx;
            const hadLegacy = (yield* Ref.get(cachedLegacyMigration)) !== null;
            if (hadLegacy) {
              yield* sql`
                INSERT INTO context_kv (key, value, updated_at)
                VALUES (${KEY_LEGACY_SCHEDULE_MIGRATION}, '', ${updatedAt})
                ON CONFLICT(key) DO UPDATE SET
                  value = '',
                  updated_at = excluded.updated_at
              `;
            }
            const clearedRows = yield* sql<{ readonly key: string }>`
              UPDATE context_kv
              SET value = '0', updated_at = ${updatedAt}
              WHERE key = ${KEY_USER_TIME_ZONE_SYNC_PENDING}
                AND EXISTS (
                  SELECT 1 FROM context_kv
                  WHERE key = ${KEY_USER_TIME_ZONE} AND value = ${syncedTimeZone}
                )
              RETURNING key
            `;
            return { result: written, clearedSyncPending: clearedRows.length > 0 };
          }),
        );
        yield* Ref.set(cachedLegacyMigration, null);
        if (clearedSyncPending && (yield* Ref.get(cachedUserTimeZone)) === syncedTimeZone) {
          yield* Ref.set(cachedTimeZoneSyncPending, false);
        }
        return result;
      }),
    );

  const clearTimeZoneSyncPending: ContextStoreShape["clearTimeZoneSyncPending"] = Effect.fn(
    "ContextStore.clearTimeZoneSyncPending",
  )(function* (syncedTimeZone: string) {
    const current = yield* Ref.get(cachedUserTimeZone);
    if (current !== syncedTimeZone) return;
    const updatedAt = yield* nowIso();
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* sql`
          UPDATE context_kv
          SET value = '0', updated_at = ${updatedAt}
          WHERE key = ${KEY_USER_TIME_ZONE_SYNC_PENDING}
            AND EXISTS (
              SELECT 1 FROM context_kv
              WHERE key = ${KEY_USER_TIME_ZONE} AND value = ${syncedTimeZone}
            )
        `;
        if ((yield* Ref.get(cachedUserTimeZone)) === syncedTimeZone) {
          yield* Ref.set(cachedTimeZoneSyncPending, false);
        }
      }),
    );
  });

  const getWatchdogManagedTaskIds: ContextStoreShape["getWatchdogManagedTaskIds"] = () =>
    Ref.get(cachedManagedTaskIds);

  const writeManagedTaskIdsSql = Effect.fn("ContextStore.writeManagedTaskIdsSql")(function* (
    next: ReadonlySet<string>,
  ) {
    const updatedAt = yield* nowIso();
    const serialized = encodeJson([...next].toSorted());
    yield* sql`
      INSERT INTO context_kv (key, value, updated_at)
      VALUES (${KEY_WATCHDOG_MANAGED_TASK_IDS}, ${serialized}, ${updatedAt})
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `;
  });

  const persistManagedTaskIds = Effect.fn("ContextStore.persistManagedTaskIds")(function* (
    next: ReadonlySet<string>,
  ) {
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* writeManagedTaskIdsSql(next);
        yield* Ref.set(cachedManagedTaskIds, next);
      }),
    );
  });

  const recordWatchdogManagedTaskId: ContextStoreShape["recordWatchdogManagedTaskId"] = Effect.fn(
    "ContextStore.recordWatchdogManagedTaskId",
  )(function* (taskId: string) {
    if (!taskId) return;
    yield* managedTaskIdsLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(cachedManagedTaskIds);
        if (current.has(taskId)) return;
        const next = new Set(current);
        next.add(taskId);
        yield* persistManagedTaskIds(next);
      }),
    );
  });

  const commitWatchdogManagedTaskId: ContextStoreShape["commitWatchdogManagedTaskId"] = <A, E, R>(
    taskId: string,
    writeInTx: Effect.Effect<A, E, R>,
  ) =>
    managedTaskIdsLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* Ref.get(cachedManagedTaskIds);
          const needsPersist = taskId.length > 0 && !current.has(taskId);
          const next = needsPersist ? new Set([...current, taskId]) : current;
          const result = yield* sql.withTransaction(
            Effect.gen(function* () {
              const written = yield* writeInTx;
              if (needsPersist) {
                yield* writeManagedTaskIdsSql(next);
              }
              return written;
            }),
          );
          if (needsPersist) {
            yield* Ref.set(cachedManagedTaskIds, next);
          }
          return result;
        }),
      ),
    );

  const forgetWatchdogManagedTaskId: ContextStoreShape["forgetWatchdogManagedTaskId"] = Effect.fn(
    "ContextStore.forgetWatchdogManagedTaskId",
  )(function* (taskId: string) {
    if (!taskId) return;
    yield* managedTaskIdsLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(cachedManagedTaskIds);
        if (!current.has(taskId)) return;
        const next = new Set(current);
        next.delete(taskId);
        yield* persistManagedTaskIds(next);
      }),
    );
  });

  const getWatchdogQuietHours: ContextStoreShape["getWatchdogQuietHours"] = () =>
    Ref.get(cachedQuietHours);

  const setWatchdogQuietHours: ContextStoreShape["setWatchdogQuietHours"] = Effect.fn(
    "ContextStore.setWatchdogQuietHours",
  )(function* (hours: WatchdogQuietHours) {
    if (!isValidHour(hours.startHour) || !isValidHour(hours.endHour)) return;
    const normalized: WatchdogQuietHours = {
      startHour: hours.startHour,
      endHour: hours.endHour,
    };
    const updatedAt = yield* nowIso();
    const serialized = encodeJson(normalized);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO context_kv (key, value, updated_at)
          VALUES (${KEY_WATCHDOG_QUIET_HOURS}, ${serialized}, ${updatedAt})
          ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at
        `;
        yield* Ref.set(cachedQuietHours, normalized);
      }),
    );
  });

  const getWatchdogState: ContextStoreShape["getWatchdogState"] = () => readWatchdogState();

  const recordWatchdogUserMessage: ContextStoreShape["recordWatchdogUserMessage"] = Effect.fn(
    "ContextStore.recordWatchdogUserMessage",
  )(function* (atIso: string) {
    // Ignore replays of messages already covered by `last_run_at`; keep earliest `dirty_since`
    // across a burst and advance `last_user_message_at` monotonically.
    yield* sql`
      INSERT INTO context_watchdog_state (id, last_run_at, dirty_since, last_user_message_at, updated_at)
      VALUES (1, NULL, ${atIso}, ${atIso}, ${atIso})
      ON CONFLICT(id) DO UPDATE SET
        dirty_since = CASE
          WHEN context_watchdog_state.last_run_at IS NOT NULL
            AND excluded.last_user_message_at <= context_watchdog_state.last_run_at
          THEN context_watchdog_state.dirty_since
          ELSE COALESCE(context_watchdog_state.dirty_since, excluded.dirty_since)
        END,
        last_user_message_at = CASE
          WHEN context_watchdog_state.last_run_at IS NOT NULL
            AND excluded.last_user_message_at <= context_watchdog_state.last_run_at
          THEN context_watchdog_state.last_user_message_at
          WHEN context_watchdog_state.last_user_message_at IS NULL
            OR excluded.last_user_message_at > context_watchdog_state.last_user_message_at
          THEN excluded.last_user_message_at
          ELSE context_watchdog_state.last_user_message_at
        END,
        updated_at = excluded.updated_at
    `;
    return yield* readWatchdogState();
  });

  const recordWatchdogDispatch: ContextStoreShape["recordWatchdogDispatch"] = Effect.fn(
    "ContextStore.recordWatchdogDispatch",
  )(function* ({ dispatchedAtIso, snapshotLastUserMessageAt }) {
    yield* sql`
      INSERT INTO context_watchdog_state (id, last_run_at, dirty_since, last_user_message_at, updated_at)
      VALUES (1, ${dispatchedAtIso}, NULL, NULL, ${dispatchedAtIso})
      ON CONFLICT(id) DO UPDATE SET
        last_run_at = CASE
          WHEN context_watchdog_state.last_run_at IS NULL
            OR excluded.last_run_at > context_watchdog_state.last_run_at
          THEN excluded.last_run_at
          ELSE context_watchdog_state.last_run_at
        END,
        dirty_since = CASE
          WHEN context_watchdog_state.last_user_message_at IS NULL
            OR (${snapshotLastUserMessageAt} IS NOT NULL
                AND context_watchdog_state.last_user_message_at <= ${snapshotLastUserMessageAt})
          THEN NULL
          ELSE context_watchdog_state.last_user_message_at
        END,
        last_user_message_at = CASE
          WHEN context_watchdog_state.last_user_message_at IS NULL
            OR (${snapshotLastUserMessageAt} IS NOT NULL
                AND context_watchdog_state.last_user_message_at <= ${snapshotLastUserMessageAt})
          THEN NULL
          ELSE context_watchdog_state.last_user_message_at
        END,
        updated_at = excluded.updated_at
    `;
    return yield* readWatchdogState();
  });

  const getWakeReceipt: ContextStoreShape["getWakeReceipt"] = (wakeId: string) =>
    sql<{
      readonly wake_id: string;
      readonly source: string;
      readonly target_kind: string;
      readonly result_json: string;
      readonly created_at: string;
    }>`
      SELECT wake_id, source, target_kind, result_json, created_at
      FROM context_wake_receipts
      WHERE wake_id = ${wakeId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => {
        const row = rows[0];
        if (!row) return null;
        return {
          wakeId: row.wake_id,
          source: row.source,
          targetKind: row.target_kind,
          resultJson: row.result_json,
          createdAt: row.created_at,
        };
      }),
    );

  const getWakeReceiptByFireKey: ContextStoreShape["getWakeReceiptByFireKey"] = (fireKey: string) =>
    sql<{
      readonly wake_id: string;
      readonly source: string;
      readonly target_kind: string;
      readonly result_json: string;
      readonly created_at: string;
    }>`
      SELECT r.wake_id, r.source, r.target_kind, r.result_json, r.created_at
      FROM context_wake_fire_aliases a
      INNER JOIN context_wake_receipts r ON r.wake_id = a.wake_id
      WHERE a.fire_key = ${fireKey}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => {
        const row = rows[0];
        if (!row) return null;
        return {
          wakeId: row.wake_id,
          source: row.source,
          targetKind: row.target_kind,
          resultJson: row.result_json,
          createdAt: row.created_at,
        };
      }),
    );

  const saveWakeReceipt: ContextStoreShape["saveWakeReceipt"] = (
    receipt: StoredWakeReceipt,
    fireKey?: string | null,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const insertedReceipt = yield* sql<{ readonly wake_id: string }>`
          INSERT INTO context_wake_receipts (wake_id, source, target_kind, result_json, created_at)
          VALUES (${receipt.wakeId}, ${receipt.source}, ${receipt.targetKind}, ${receipt.resultJson}, ${receipt.createdAt})
          ON CONFLICT(wake_id) DO NOTHING
          RETURNING wake_id
        `;
        if (fireKey) {
          const insertedAlias = yield* sql<{ readonly fire_key: string }>`
            INSERT INTO context_wake_fire_aliases (fire_key, wake_id, created_at)
            VALUES (${fireKey}, ${receipt.wakeId}, ${receipt.createdAt})
            ON CONFLICT(fire_key) DO NOTHING
            RETURNING fire_key
          `;
          return insertedReceipt.length > 0 && insertedAlias.length > 0;
        }
        return insertedReceipt.length > 0;
      }),
    );

  const withTimeZoneLock: ContextStoreShape["withTimeZoneLock"] = Effect.fn(
    "ContextStore.withTimeZoneLock",
  )(function* (effect) {
    return yield* timeZoneLock.withPermits(1)(effect);
  });

  return ContextStore.of({
    getUserTimeZone,
    setUserTimeZone,
    isTimeZoneSyncPending,
    clearTimeZoneSyncPending,
    getPendingLegacyScheduleMigration,
    commitTimeZoneSync,
    withTimeZoneLock,
    getWatchdogManagedTaskIds,
    recordWatchdogManagedTaskId,
    commitWatchdogManagedTaskId,
    forgetWatchdogManagedTaskId,
    getWatchdogQuietHours,
    setWatchdogQuietHours,
    getWatchdogState,
    recordWatchdogUserMessage,
    recordWatchdogDispatch,
    getWakeReceipt,
    getWakeReceiptByFireKey,
    saveWakeReceipt,
  });
});

export const layer = Layer.effect(ContextStore, makeContextStore);
