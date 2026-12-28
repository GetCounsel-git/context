// oxlint-disable-next-line effecttsgo/node-builtin-import -- Keys need a deterministic digest, not random bytes.
import * as NodeCrypto from "node:crypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTask, ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { renderWebhookPrompt, type WebhookRequest } from "./webhookTemplate.ts";

export function webhookReplayKey(template: string | undefined, request: WebhookRequest): string {
  if (template === undefined) return "";
  const rendered = renderWebhookPrompt(template, request, "", true);
  return rendered.missing.length > 0 || rendered.prompt === ""
    ? ""
    : NodeCrypto.createHash("sha256").update(rendered.prompt).digest("hex");
}

function key(template: string | undefined, request: WebhookRequest): string {
  return webhookReplayKey(template, request);
}

export const releaseWebhookReplay = Effect.fn("ScheduledTaskService.releaseWebhookReplay")(
  function* (deliveryId: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM scheduled_task_webhook_replay_keys WHERE delivery_id = ${deliveryId}`;
  },
);

export type WebhookReplayClaimState =
  | { readonly status: "none" }
  | { readonly status: "accepted"; readonly threadId: ThreadId }
  | { readonly status: "dispatched" }
  | { readonly status: "in_flight" }
  | { readonly status: "http_in_flight" };

export interface WebhookReplayLiveness {
  readonly isLiveWakeClaim?: (deliveryId: string) => Effect.Effect<boolean>;
  readonly isLiveHttpClaim?: (deliveryId: string) => Effect.Effect<boolean>;
}

const neverLiveClaim = (_deliveryId: string) => Effect.succeed(false);

/**
 * Inspects any existing replay claim for `(taskId, replayKey)` across wake and HTTP origins,
 * deleting abandoned pre-accept claims left behind after a restart so they can be reclaimed.
 */
export const resolveWebhookReplayClaim = Effect.fn(
  "ScheduledTaskService.resolveWebhookReplayClaim",
)(function* (
  taskId: string,
  replayKey: string,
  now: number,
  liveness: WebhookReplayLiveness = {},
): Effect.fn.Return<WebhookReplayClaimState, SqlError.SqlError, SqlClient.SqlClient> {
  if (replayKey === "") return { status: "none" } as const;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM scheduled_task_webhook_replay_keys WHERE expires_at <= ${now}`;
  const existing = yield* sql<{ readonly delivery_id: string }>`
    SELECT delivery_id
    FROM scheduled_task_webhook_replay_keys
    WHERE task_id = ${taskId} AND replay_key = ${replayKey}
    LIMIT 1
  `;
  const ownerDeliveryId = existing[0]?.delivery_id;
  if (ownerDeliveryId === undefined) return { status: "none" } as const;

  const isWake = ownerDeliveryId.startsWith("wake:");
  const isDispatchedHttp = ownerDeliveryId.startsWith("dispatched:");
  const rawDeliveryId = isWake
    ? ownerDeliveryId.slice("wake:".length)
    : isDispatchedHttp
      ? ownerDeliveryId.slice("dispatched:".length)
      : ownerDeliveryId;
  const ownerCmd = isWake
    ? `scheduled-task:${rawDeliveryId}`
    : `scheduled-task:${taskId}:webhook:${rawDeliveryId}`;
  const ownerInitCmd = `${ownerCmd}:initial-message`;
  const accepted = yield* sql<{
    readonly command_id: string;
    readonly aggregate_id: string;
  }>`
    SELECT command_id, aggregate_id
    FROM orchestration_command_receipts
    WHERE status = 'accepted'
      AND command_id IN (${ownerCmd}, ${ownerInitCmd})
  `;
  const acceptedReceipt =
    accepted.find((row) => row.command_id === ownerInitCmd) ??
    accepted.find((row) => row.command_id === ownerCmd);
  if (acceptedReceipt !== undefined) {
    return {
      status: "accepted" as const,
      threadId: ThreadId.make(acceptedReceipt.aggregate_id),
    };
  }
  if (isDispatchedHttp) {
    return { status: "dispatched" as const };
  }
  if (isWake) {
    const isLiveWakeClaim = liveness.isLiveWakeClaim ?? neverLiveClaim;
    if (yield* isLiveWakeClaim(ownerDeliveryId)) {
      return { status: "in_flight" as const };
    }
    yield* sql`
      DELETE FROM scheduled_task_webhook_replay_keys
      WHERE task_id = ${taskId}
        AND replay_key = ${replayKey}
        AND delivery_id = ${ownerDeliveryId}
    `;
    return { status: "none" as const };
  }
  const pendingRows = yield* sql<{ readonly state: string }>`
    SELECT state FROM scheduled_task_webhook_pending
    WHERE delivery_id = ${ownerDeliveryId}
    LIMIT 1
  `;
  const pendingState = pendingRows[0]?.state;
  if (pendingState === "completed") {
    return { status: "dispatched" as const };
  }
  const isLiveHttpClaim = liveness.isLiveHttpClaim ?? neverLiveClaim;
  if (
    pendingState === "pending" ||
    pendingState === "dispatching" ||
    pendingState === "running" ||
    (yield* isLiveHttpClaim(ownerDeliveryId))
  ) {
    return { status: "http_in_flight" as const };
  }
  // Abandoned pre-accept HTTP claim (e.g. crash before orchestration accepted): reclaim it.
  yield* sql`
    DELETE FROM scheduled_task_webhook_replay_keys
    WHERE task_id = ${taskId}
      AND replay_key = ${replayKey}
      AND delivery_id = ${ownerDeliveryId}
  `;
  return { status: "none" as const };
});

const claimReplayKey = Effect.fn(function* (
  taskId: string,
  replayKey: string,
  deliveryId: string,
  now: number,
) {
  if (replayKey === "") return;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM scheduled_task_webhook_replay_keys WHERE expires_at <= ${now}`;
  yield* sql`INSERT INTO scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id, expires_at)
    VALUES (${taskId}, ${replayKey}, ${deliveryId}, ${now + 7 * 24 * 60 * 60 * 1000})`;
});

export const acceptWebhookDedupe = Effect.fn("ScheduledTaskService.acceptWebhookDedupe")(function* (
  task: ScheduledTask,
  request: WebhookRequest,
  deliveryId: string,
  now: number,
  reserve: Effect.Effect<void, "first_rejected" | "rejected">,
  reserveCoalescedLog: Effect.Effect<boolean>,
  checkCapacity: Effect.Effect<void, "queue_full" | ScheduledTaskError>,
  replaceDeliveryRequest: (ownerId: string) => Effect.Effect<void, ScheduledTaskError>,
  liveness: WebhookReplayLiveness = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const dedupe = task.schedule.type === "webhook" ? task.schedule.dedupe : undefined;
  if (dedupe === undefined) return "run" as const;
  const replayKey = key(dedupe.replayKey, request);
  const existingClaim = yield* resolveWebhookReplayClaim(task.id, replayKey, now, liveness);
  if (
    existingClaim.status === "accepted" ||
    existingClaim.status === "dispatched" ||
    existingClaim.status === "http_in_flight"
  ) {
    return "duplicate" as const;
  }
  if (existingClaim.status === "in_flight") {
    return yield* Effect.fail("queue_full" as const);
  }
  const coalesceKey = key(dedupe.coalesceKey, request);
  if (coalesceKey === "") return "run" as const;
  const pending = yield* sql<{
    delivery_id: string;
  }>`SELECT delivery_id FROM scheduled_task_webhook_pending
    WHERE task_id = ${task.id} AND coalesce_key = ${coalesceKey} AND state = 'pending' AND due_at > ${now}`;
  const logCoalesced = pending.length > 0 ? yield* reserveCoalescedLog : true;
  if (pending.length === 0) {
    yield* checkCapacity;
    yield* reserve;
  }
  // Coalesced requests retain their validation slot, bounding writes without dropping accepted payloads.
  yield* claimReplayKey(task.id, replayKey, pending[0]?.delivery_id ?? deliveryId, now);
  const requestJson = yield* encodePendingRequest({
    method: request.method,
    path: request.path,
    query: request.query,
    headers: request.headers,
    bodyText: request.bodyText,
  });
  if (pending.length > 0) {
    yield* sql`UPDATE scheduled_task_webhook_pending SET request_json = ${requestJson},
      delivery_ids_json = json_insert(delivery_ids_json, '$[#]', ${deliveryId}) WHERE delivery_id = ${pending[0]!.delivery_id}`;
    yield* replaceDeliveryRequest(pending[0]!.delivery_id);
    return logCoalesced ? ("coalesced" as const) : ("coalesced_unlogged" as const);
  }
  // Expired windows are immutable, even if the scheduler has not dispatched them yet.
  yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching'
    WHERE task_id = ${task.id} AND coalesce_key = ${coalesceKey} AND state = 'pending' AND due_at <= ${now}`;
  yield* sql`INSERT INTO scheduled_task_webhook_pending (delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json)
    VALUES (${deliveryId}, ${task.id}, ${coalesceKey}, ${now + (dedupe.coalesceWindowSeconds ?? 120) * 1000}, ${yield* encodePendingTask(task)}, ${requestJson}, json_array(${deliveryId}))`;
  return "pending" as const;
});

export const acceptImmediateWebhookDedupe = Effect.fn(
  "ScheduledTaskService.acceptImmediateWebhookDedupe",
)(function* (
  task: ScheduledTask,
  request: WebhookRequest,
  deliveryId: string,
  now: number,
  reserve: Effect.Effect<void, "first_rejected" | "rejected" | "queue_full" | ScheduledTaskError>,
  liveness: WebhookReplayLiveness = {},
) {
  const replayKey = key(
    task.schedule.type === "webhook" ? task.schedule.dedupe?.replayKey : undefined,
    request,
  );
  const existingClaim = yield* resolveWebhookReplayClaim(task.id, replayKey, now, liveness);
  if (
    existingClaim.status === "accepted" ||
    existingClaim.status === "dispatched" ||
    existingClaim.status === "http_in_flight"
  ) {
    return "duplicate" as const;
  }
  if (existingClaim.status === "in_flight") {
    return yield* Effect.fail("queue_full" as const);
  }
  yield* reserve;
  yield* claimReplayKey(task.id, replayKey, deliveryId, now);
  return "run" as const;
});

const PendingTaskJson = Schema.fromJsonString(ScheduledTask);
export const encodePendingTask = Schema.encodeEffect(PendingTaskJson);
export const decodePendingTask = Schema.decodeUnknownEffect(PendingTaskJson);
const PendingRequestJson = Schema.fromJsonString(
  Schema.Struct({
    method: Schema.String,
    path: Schema.String,
    query: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
    bodyText: Schema.String,
  }),
);
const encodePendingRequest = Schema.encodeEffect(PendingRequestJson);
export const decodePendingRequest = Schema.decodeUnknownEffect(PendingRequestJson);
export const dedupeError = (cause: unknown) =>
  new ScheduledTaskError({ message: "Could not persist webhook dedupe state.", cause });
