/**
 * Loopback control plane for Context Mode (`/api/context/*`), driven by the context-sidecar on the
 * same machine. These routes skip T3's environment auth: they answer only a loopback peer with no
 * browser origin and no proxy hop, plus `Authorization: Bearer $CONTEXT_LOCAL_TOKEN` when set.
 */
import {
  CommandId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskError, ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";
import {
  getRecommendedContextPreset,
  getRecommendedContextPresets,
} from "@t3tools/shared/contextCoordinatorModels";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { isValidIanaTimeZone } from "../scheduledTasks/Schedule.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  completeClaudeAddAccountFlow,
  completeContextAuthFlow,
  disconnectClaudeAccount,
  disconnectProvider,
  isDisconnectableInstanceId,
  isStagingClaudeFlowId,
  listClaudeAccounts,
  listPendingContextAuth,
  signedIn,
  startClaudeAddAccountFlow,
  startContextAuthFlow,
} from "./ContextAuth.ts";
import { DEFAULT_COORDINATOR_MODEL, ensureContextCoordinator } from "./ContextCoordinator.ts";
import {
  resolveContextKernelOwnership,
  resolveFallbackProviderInstanceId,
} from "./ContextHostConfig.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  CONTEXT_MESSAGE_PREFIX,
  CONTEXT_MODE,
  IS_LOCAL_CONTEXT_MODE,
  contextCoordinatorWorkspace,
  contextReposRoot,
  ensureContextScheduleTarget,
  getBootContextSkillsDir,
  inboundAttribute,
  recordBootContextSkillsDir,
} from "./ContextMode.ts";
import { ContextRuntimeService, syncBuiltInSchedules } from "./ContextRuntimeService.ts";
import { ContextStore } from "./ContextStore.ts";
import {
  CLAUDE_PRIMARY_INSTANCE_ID,
  ContextUsageFallback,
  isClaudePoolInstanceId,
  resolveContextProviderDriverHint,
} from "./ContextUsageFallback.ts";
import { ContextWakeRequest, dispatchContextWake } from "./ContextWakes.ts";

const DEFAULT_MODEL: ModelSelection = DEFAULT_COORDINATOR_MODEL;

const NO_STORE = { "cache-control": "no-store" };
const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });
const fail = (status: number, errorCode: string, message: string) =>
  json({ ok: false, errorCode, message }, status);

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const peerAddress = (request: HttpServerRequest.HttpServerRequest): string | undefined => {
  const source = request.source as { readonly socket?: { readonly remoteAddress?: string } };
  return source?.socket?.remoteAddress;
};

const localControlToken = (): string | undefined =>
  process.env.CONTEXT_LOCAL_TOKEN?.trim() || undefined;

/** Undefined when allowed; otherwise the response that refuses the request. */
const refusal = (request: HttpServerRequest.HttpServerRequest) => {
  const peer = peerAddress(request);
  const origin = request.headers.origin;
  // A forwarding header means a proxy on this machine relayed someone else's request.
  if (
    peer === undefined ||
    !LOOPBACK_PEERS.has(peer) ||
    request.headers["x-forwarded-for"] !== undefined ||
    request.headers.forwarded !== undefined ||
    (origin !== undefined && !LOOPBACK_ORIGIN.test(origin))
  ) {
    return fail(403, "forbidden", "Context control routes answer loopback callers only.");
  }
  const token = localControlToken();
  if (IS_LOCAL_CONTEXT_MODE && !token) {
    return fail(
      403,
      "forbidden",
      "Context control routes require CONTEXT_LOCAL_TOKEN in local mode.",
    );
  }
  if (token && request.headers.authorization !== `Bearer ${token}`) {
    return fail(401, "unauthorized", "Missing or wrong bearer token.");
  }
  return undefined;
};

const BODY_MAX_BYTES = 256 * 1024;

const readBody = Effect.fn("ContextControl.readBody")(function* <S extends Schema.Top>(schema: S) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const contentLength = Number(request.headers["content-length"] ?? "0");
  if (!Number.isFinite(contentLength) || contentLength > BODY_MAX_BYTES) return Option.none();
  // Cap at the reader level so chunked requests without Content-Length cannot buffer unboundedly.
  const raw = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(BODY_MAX_BYTES)),
    Effect.option,
  );
  if (Option.isNone(raw) || Buffer.byteLength(raw.value, "utf8") > BODY_MAX_BYTES) {
    return Option.none();
  }
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema as never))(raw.value).pipe(
    Effect.option,
  ) as Effect.Effect<Option.Option<S["Type"]>>;
});

/** A route that runs `handler` only for an allowed caller, and answers 500 on any defect. */
const route = <E, R>(
  method: "GET" | "POST",
  path: HttpRouter.PathInput,
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpRouter.add(
    method,
    path,
    Effect.gen(function* () {
      const denied = refusal(yield* HttpServerRequest.HttpServerRequest);
      if (denied !== undefined) return denied;
      return yield* handler.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Context control request failed", { path, cause }).pipe(
            Effect.as(fail(500, "failed", "The request failed. See the server log.")),
          ),
        ),
      );
    }),
  );

const MessageRequest = Schema.Struct({
  clientRequestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  text: Schema.String.check(Schema.isMinLength(1)),
  timestamp: Schema.optional(Schema.NullOr(Schema.String)),
  timezone: Schema.optional(Schema.NullOr(Schema.String)),
  channel: Schema.optional(Schema.NullOr(Schema.String)),
  messageRef: Schema.optional(Schema.NullOr(Schema.String)),
  replyToRef: Schema.optional(Schema.NullOr(Schema.String)),
  conversationScope: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(256)))),
  providerInstanceId: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * Model options keyed by the provider's option id, e.g. `{ effort: "low" }`. Applied only with
   * `providerInstanceId`, they replace the selection's options and stay the thread's pick.
   */
  options: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean]))),
  ),
});

/** The sidecar's options map as model-selection options, dropping blank entries. */
const modelOptions = (
  options: Readonly<Record<string, string | boolean>> | null | undefined,
): Array<{ id: string; value: string | boolean }> =>
  Object.entries(options ?? {}).flatMap(([id, value]) => {
    const option = typeof value === "string" ? value.trim() : value;
    return id.trim() && option !== "" ? [{ id: id.trim(), value: option }] : [];
  });

/** The user's text as data: a leading `/` can never become a slash command, nor close the tag. */
const inboundMessage = (body: typeof MessageRequest.Type) => {
  const scope = body.conversationScope?.replace(/[\r\n]+/gu, "").trim() || undefined;
  return `<inbound_message${inboundAttribute("timestamp", body.timestamp)}${inboundAttribute("tz", body.timezone)}${inboundAttribute(
    "channel",
    body.channel,
  )}${inboundAttribute("ref", body.messageRef)}${inboundAttribute("reply_to", body.replyToRef)}${inboundAttribute("scope", scope)}>\n${body.text.replaceAll(
    "</inbound_message",
    "&lt;/inbound_message",
  )}\n</inbound_message>`;
};

const resolveRequestedModelSelection = Effect.fn("ContextControl.resolveRequestedModelSelection")(
  function* (providerInstanceId: string | null | undefined, model: string | null | undefined) {
    if (!providerInstanceId) return undefined;
    const instanceId = ProviderInstanceId.make(providerInstanceId);
    if (model) return { instanceId, model };
    const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const chosen = provider?.models.find((candidate) => candidate.isDefault) ?? provider?.models[0];
    if (chosen) return { instanceId, model: chosen.slug };
    if (instanceId === DEFAULT_MODEL.instanceId) return DEFAULT_MODEL;
    return undefined;
  },
);

// Keep persistence and recomputation under one lock so an older request cannot overwrite
// a newer timezone's nextRunAt. A retry can finish a pending sync even if the zone didn't change.
const syncUserTimeZone = Effect.fn("ContextControl.syncUserTimeZone")(
  function* (contextStore: ContextStore["Service"], timeZone: string | null | undefined) {
    const tzUpdate = timeZone ? yield* contextStore.setUserTimeZone(timeZone) : null;
    const needsScheduleSync =
      tzUpdate?.changed === true || (yield* contextStore.isTimeZoneSyncPending());
    if (!needsScheduleSync) return tzUpdate;

    const targetTz = tzUpdate?.timeZone ?? (yield* contextStore.getUserTimeZone());
    const scheduledTasks = Option.getOrUndefined(
      yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService),
    );
    if (targetTz === null || scheduledTasks?.recomputeDefaultTimeZoneSchedules === undefined) {
      return yield* new ScheduledTaskError({ message: "Schedule timezone sync is unavailable." });
    }
    yield* scheduledTasks.recomputeDefaultTimeZoneSchedules();
    // The SQLite scheduler already clears the marker in the migration transaction.
    if (yield* contextStore.isTimeZoneSyncPending()) {
      yield* contextStore.clearTimeZoneSyncPending(targetTz);
    }
    return tzUpdate;
  },
  (effect, contextStore) => contextStore.withTimeZoneLock(effect),
);

const TimeZoneRequest = Schema.Struct({ timeZone: TrimmedNonEmptyString });

const timeZoneHandler = (capturedStore: ContextStore["Service"] | undefined) =>
  route(
    "POST",
    "/api/context/timezone",
    Effect.gen(function* () {
      const body = yield* readBody(TimeZoneRequest);
      if (Option.isNone(body) || !isValidIanaTimeZone(body.value.timeZone)) {
        return fail(400, "invalid_request", "Expected a valid IANA timeZone.");
      }
      const contextStore =
        capturedStore ?? Option.getOrUndefined(yield* Effect.serviceOption(ContextStore));
      if (contextStore === undefined) {
        return fail(503, "context_store_unavailable", "Context store is unavailable.");
      }
      const update = yield* syncUserTimeZone(contextStore, body.value.timeZone);
      return json({ ok: true, timeZone: body.value.timeZone, changed: update?.changed === true });
    }),
  );

const messagesHandler = (capturedStore: ContextStore["Service"] | undefined) =>
  route(
    "POST",
    "/api/context/messages",
    Effect.gen(function* () {
      const body = yield* readBody(MessageRequest);
      if (Option.isNone(body))
        return fail(400, "invalid_request", "Expected clientRequestId and text.");
      const request = body.value;
      const requested = yield* resolveRequestedModelSelection(
        request.providerInstanceId,
        request.model,
      );
      const options = modelOptions(request.options);
      const preferredSelection =
        requested === undefined || options.length === 0 ? requested : { ...requested, options };
      const fallback = Option.getOrUndefined(yield* Effect.serviceOption(ContextUsageFallback));
      const coordinator = yield* ensureContextCoordinator(preferredSelection);
      if (coordinator === null)
        return fail(500, "failed", "Could not create the Coordinator thread.");
      let modelSelection = preferredSelection;
      let fallbackResetAt: string | null = null;
      if (preferredSelection !== undefined && fallback !== undefined) {
        const resolved = yield* fallback.resolveForCoordinator(preferredSelection, {
          projectId: coordinator.projectId,
        });
        modelSelection = resolved.selection ?? preferredSelection;
        fallbackResetAt = resolved.resetAt;
      }
      // The same clientRequestId replays the same send, so a retried delivery never doubles.
      const key = `${CONTEXT_MESSAGE_PREFIX}${request.clientRequestId}`;
      const commandId = CommandId.make(key);
      const threads = yield* ThreadManagement.ThreadManagementService;
      const result = yield* threads.sendToThread({
        projectId: coordinator.projectId,
        commandId,
        threadId: coordinator.id,
        messageId: MessageId.make(key),
        text: inboundMessage(request),
        attachments: [],
        mode: "auto",
        ...(modelSelection === undefined ? {} : { modelSelection }),
        createdBy: "user",
        creationSource: "server",
      });
      const contextStore =
        capturedStore ?? Option.getOrUndefined(yield* Effect.serviceOption(ContextStore));
      if (contextStore !== undefined) {
        yield* syncUserTimeZone(
          contextStore,
          result.dispatch.replayed ? null : request.timezone,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Context timezone persistence/recompute failed", { cause }),
          ),
        );
      }
      if (contextStore !== undefined && request.channel?.trim().toLowerCase() !== "system") {
        // Use the accepted message's durable timestamp so steered messages carry their own send
        // time (not the earlier active turn's start) and crash/replay retries stay idempotent.
        const observedAtIso =
          result.message.createdAt !== undefined
            ? DateTime.formatIso(result.message.createdAt)
            : DateTime.formatIso(yield* DateTime.now);
        yield* contextStore
          .recordWatchdogUserMessage(observedAtIso)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("ContextWatchdog user-message tracking failed", { cause }),
            ),
          );
      }
      if (
        preferredSelection !== undefined &&
        modelSelection !== undefined &&
        fallback !== undefined
      ) {
        yield* fallback.recordCoordinatorDispatch(
          preferredSelection,
          modelSelection,
          fallbackResetAt,
        );
      }
      return json({
        ok: true,
        threadId: coordinator.id,
        runId: result.run.id,
        delivery: result.delivery === "restarted" ? "started" : result.delivery,
      });
    }),
  );

type ErrorClass = "auth" | "usage_limit" | "error" | null;

const errorClass = (
  failureClass: OrchestrationV2ProviderFailureClass | null | undefined,
  loggedIn: boolean | undefined,
): ErrorClass =>
  failureClass == null
    ? null
    : failureClass === "usage_limit"
      ? "usage_limit"
      : loggedIn === false
        ? "auth"
        : "error";

const SEND_MESSAGE_TOOL = /(^|[_.:/])(send_message|react)$/;

const loadRecommendedPresetContext = Effect.gen(function* () {
  const [settings, providers] = yield* Effect.all([
    (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    ),
    (yield* ProviderRegistry.ProviderRegistry).getProviders.pipe(
      Effect.orElseSucceed(() => undefined),
    ),
  ]);
  return { settings, providers };
});

// The projection store is built with the layer: routes only reach services the router provides.
const coordinatorStatusRoute = Layer.unwrap(
  Effect.map(ProjectionStore.ProjectionStoreV2, (projectionStore) =>
    coordinatorStatus(projectionStore),
  ),
);

const coordinatorStatus = (projectionStore: ProjectionStore.ProjectionStoreV2["Service"]) =>
  route(
    "GET",
    "/api/context/coordinator/status",
    Effect.gen(function* () {
      const shell = yield* (yield* ThreadManagement.ThreadManagementService).getThreadShell(
        CONTEXT_COORDINATOR_THREAD_ID,
      );
      const fallbackService = Option.getOrUndefined(
        yield* Effect.serviceOption(ContextUsageFallback),
      );
      const { settings, providers } = yield* loadRecommendedPresetContext;
      const kernelOwnership = resolveContextKernelOwnership(settings);
      const fallbackProviderInstanceId = resolveFallbackProviderInstanceId(settings);
      const fallbackProviderDriver =
        fallbackProviderInstanceId === null
          ? undefined
          : resolveContextProviderDriverHint(
              fallbackProviderInstanceId,
              providers?.find((candidate) => candidate.instanceId === fallbackProviderInstanceId)
                ?.driver,
              settings,
            );
      const recommendedPresets = getRecommendedContextPresets({
        fallbackProviderInstanceId,
        fallbackProviderDriver,
      });
      if (shell === null || shell.deletedAt !== null) {
        const fallback =
          fallbackService === undefined
            ? null
            : yield* fallbackService.coordinatorStatus({
                latestRunFailedUsageLimit: false,
                latestUsageLimitResetAt: null,
              });
        return json({
          ok: true,
          threadId: null,
          status: "missing",
          latestRunId: null,
          latestRunStatus: null,
          lastErrorClass: null,
          usageLimitResetAt: null,
          latestRunCompletedAt: null,
          sentMessageInLatestRun: false,
          queuedRunCount: 0,
          heldQueueCount: 0,
          oldestQueuedAt: null,
          fallback,
          recommendedPresets,
          contextSkillsDir: getBootContextSkillsDir(),
          kernelOwnership,
        });
      }
      const { runs: queued } = yield* projectionStore.getThreadRecords(shell.id, ["runs"], {
        runStatuses: ["queued"],
      });
      const queuedRuns = queued.filter((candidate) => candidate.status === "queued");
      const oldestQueued = queuedRuns.reduce<(typeof queuedRuns)[number] | undefined>(
        (oldest, candidate) =>
          oldest === undefined || DateTime.isLessThan(candidate.requestedAt, oldest.requestedAt)
            ? candidate
            : oldest,
        undefined,
      );
      const latest =
        shell.latestRunId === null
          ? undefined
          : yield* projectionStore.getThreadRecords(shell.id, ["runs", "turnItems"], {
              runIds: [shell.latestRunId],
              turnItemRunIds: [shell.latestRunId],
            });
      const run = latest?.runs.find((candidate) => candidate.id === shell.latestRunId);
      const sent =
        latest?.turnItems.some(
          (item) =>
            item.runId === shell.latestRunId &&
            item.type === "dynamic_tool" &&
            item.status === "completed" &&
            item.toolName !== null &&
            SEND_MESSAGE_TOOL.test(item.toolName),
        ) ?? false;
      const authProbe =
        shell.lastErrorClass == null ? undefined : yield* signedIn(shell.providerInstanceId);
      const loggedIn = authProbe?.probeOk ? authProbe.loggedIn : undefined;
      const reportedErrorClass = errorClass(shell.lastErrorClass, loggedIn);
      const fallback =
        fallbackService === undefined
          ? null
          : yield* fallbackService.coordinatorStatus({
              projectId: shell.projectId,
              latestRunFailedUsageLimit:
                run?.status === "failed" && reportedErrorClass === "usage_limit",
              latestUsageLimitResetAt: shell.usageLimitResetAt ?? null,
            });
      return json({
        ok: true,
        threadId: shell.id,
        status: shell.status,
        latestRunId: shell.latestRunId,
        latestRunStatus: run?.status ?? null,
        lastErrorClass: reportedErrorClass,
        usageLimitResetAt: shell.usageLimitResetAt ?? null,
        latestRunCompletedAt: isoOrNull(shell.latestRunCompletedAt),
        sentMessageInLatestRun: sent,
        queuedRunCount: queuedRuns.length,
        // Queued messages with no active run wait for the next message or
        // `POST /api/context/coordinator/resume-queue`.
        heldQueueCount: queuedRuns.filter((candidate) => candidate.queueHeld === true).length,
        oldestQueuedAt: isoOrNull(oldestQueued?.requestedAt),
        fallback,
        recommendedPresets,
        contextSkillsDir: getBootContextSkillsDir(),
        kernelOwnership,
      });
    }),
  );

/**
 * Idempotently re-runs Context workspace bootstrap, skills discovery refresh, built-in schedule
 * sync, and Coordinator shared-memory sync according to current `ServerSettings.contextHost`.
 */
const runtimeSyncRoute = route(
  "POST",
  "/api/context/runtime/sync",
  Effect.gen(function* () {
    const runtimeOption = yield* Effect.serviceOption(ContextRuntimeService);
    if (Option.isNone(runtimeOption)) {
      return fail(503, "context_runtime_unavailable", "Context runtime service is unavailable.");
    }
    const runtime = runtimeOption.value;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    return yield* runtime.withSyncLock(
      Effect.gen(function* () {
        const freshSettings =
          serverSettings.reloadFromDisk !== undefined
            ? yield* serverSettings.reloadFromDisk
            : yield* serverSettings.getSettings;
        const kernelOwnership = resolveContextKernelOwnership(freshSettings);
        const bootstrapResult = yield* runtime.bootstrapWorkspace(freshSettings);
        yield* recordBootContextSkillsDir().pipe(Effect.ignore);
        const syncedScheduleIds = yield* syncBuiltInSchedules(freshSettings);
        yield* runtime.syncCoordinatorMemory(threads, freshSettings);
        return json({
          ok: true,
          kernelOwnership,
          syncedSkills: bootstrapResult?.syncedSkills ?? [],
          syncedScheduleIds,
        });
      }),
    );
  }),
);

/** Starts the Coordinator's held queue, oldest message first: the sidecar's safety net. */
const resumeQueueRoute = route(
  "POST",
  "/api/context/coordinator/resume-queue",
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const shell = yield* threads.getThreadShell(CONTEXT_COORDINATOR_THREAD_ID);
    if (shell === null || shell.deletedAt !== null)
      return fail(404, "missing", "There is no Coordinator thread.");
    const queuedRuns = Effect.map(
      threads.getThreadRecords(shell.id, ["runs"], { runStatuses: ["queued"] }),
      ({ runs }) => runs.filter((run) => run.status === "queued"),
    );
    if ((yield* queuedRuns).length === 0) return json({ ok: true, threadId: shell.id });
    const random = yield* SecureRandom.SecureRandom;
    const refused = yield* threads
      .dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`context-resume-queue:${yield* random.uuidV4()}`),
        threadId: shell.id,
      })
      .pipe(
        Effect.as(undefined),
        // A usage limit or disabled provider refuses the resume; the sidecar retries later.
        Effect.catchTags({
          OrchestratorDispatchError: (error) =>
            Effect.succeed(userFacingDispatchErrorMessage(error) ?? error.message),
          ThreadManagementProviderInstanceDisabledError: (error) => Effect.succeed(error.message),
        }),
      );
    if (refused !== undefined) return fail(409, "not_resumed", refused);
    // A busy provider session holds the queue again as it starts.
    if ((yield* queuedRuns).some((run) => run.queueHeld === true))
      return fail(409, "still_held", "The Coordinator's queue is held again; try later.");
    return json({ ok: true, threadId: shell.id });
  }),
);

const isoOrNull = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.formatIso(value);

const queryParam = (request: HttpServerRequest.HttpServerRequest, name: string) =>
  new URLSearchParams(request.url.split("?", 2)[1] ?? "").get(name);

const authStatusRoute = route(
  "GET",
  "/api/context/auth/status",
  Effect.gen(function* () {
    const instanceId = queryParam(yield* HttpServerRequest.HttpServerRequest, "instanceId");
    if (!instanceId) return fail(400, "invalid_request", "Pass ?instanceId=.");
    const shell: OrchestrationV2ThreadShell | null =
      yield* (yield* ThreadManagement.ThreadManagementService).getThreadShell(
        CONTEXT_COORDINATOR_THREAD_ID,
      );
    const coordinator = shell !== null && shell.deletedAt === null ? shell : null;
    const { settings, providers } = yield* loadRecommendedPresetContext;
    const providerDriver = resolveContextProviderDriverHint(
      instanceId,
      providers?.find((candidate) => candidate.instanceId === instanceId)?.driver,
      settings,
    );
    const recommended = getRecommendedContextPreset(instanceId, {
      driver: providerDriver,
    });
    if (instanceId === CLAUDE_PRIMARY_INSTANCE_ID) {
      const family = yield* listClaudeAccounts();
      return json({
        ok: true,
        instanceId,
        loggedIn: family.loggedIn,
        probeOk: family.probeOk,
        account: family.account,
        accounts: family.accounts,
        recommended,
        coordinatorThreadId: coordinator?.id ?? null,
        lastErrorClass: errorClass(
          coordinator?.lastErrorClass,
          family.probeOk ? family.loggedIn : undefined,
        ),
        usageLimitResetAt: coordinator?.usageLimitResetAt ?? null,
      });
    }
    const probe = yield* signedIn(instanceId);
    return json({
      ok: true,
      instanceId,
      loggedIn: probe.loggedIn,
      probeOk: probe.probeOk,
      ...(probe.account ? { account: probe.account } : {}),
      recommended,
      coordinatorThreadId: coordinator?.id ?? null,
      lastErrorClass: errorClass(
        coordinator?.lastErrorClass,
        probe.probeOk ? probe.loggedIn : undefined,
      ),
      usageLimitResetAt: coordinator?.usageLimitResetAt ?? null,
    });
  }),
);

const authPendingRoute = route(
  "GET",
  "/api/context/auth/pending",
  Effect.gen(function* () {
    const { pending, recentCompletions } = yield* listPendingContextAuth();
    return json({ ok: true, pending, recentCompletions });
  }),
);

const AuthStartRequest = Schema.Struct({
  instanceId: Schema.String.check(Schema.isMinLength(1)),
  methodId: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  addAccount: Schema.optional(Schema.Boolean),
});

const authStartRoute = route(
  "POST",
  "/api/context/auth/start",
  Effect.gen(function* () {
    const body = yield* readBody(AuthStartRequest);
    if (Option.isNone(body)) return fail(400, "invalid_request", "Expected instanceId.");
    const isClaudeAdd =
      body.value.instanceId === CLAUDE_PRIMARY_INSTANCE_ID && body.value.addAccount === true;
    const started = isClaudeAdd
      ? yield* startClaudeAddAccountFlow()
      : yield* startContextAuthFlow({
          instanceId: body.value.instanceId,
          ...(body.value.methodId === undefined ? {} : { methodId: body.value.methodId }),
        });
    if (!started.ok) return fail(started.status, started.errorCode, started.message);
    return json({
      ok: true,
      flowId: started.flowId,
      authorizationUrl: started.authorizationUrl,
      acceptsCallback: started.acceptsCallback,
      ...(started.accountId === undefined ? {} : { accountId: started.accountId }),
      ...(started.userCode === undefined ? {} : { userCode: started.userCode }),
      expiresInSeconds: started.expiresInSeconds,
    });
  }),
);

const AuthCompleteRequest = Schema.Struct({
  instanceId: Schema.String.check(Schema.isMinLength(1)),
  flowId: Schema.String.check(Schema.isMinLength(1)),
  code: Schema.String.check(Schema.isMinLength(1)),
});

const authCompleteRoute = route(
  "POST",
  "/api/context/auth/complete",
  Effect.gen(function* () {
    const body = yield* readBody(AuthCompleteRequest);
    if (Option.isNone(body))
      return fail(400, "invalid_request", "Expected instanceId, flowId, code.");
    const isStaging = isStagingClaudeFlowId(body.value.flowId);
    const completed = isStaging
      ? yield* completeClaudeAddAccountFlow({
          flowId: body.value.flowId,
          code: body.value.code,
        })
      : yield* completeContextAuthFlow({
          instanceId: body.value.instanceId,
          flowId: body.value.flowId,
          code: body.value.code,
        });
    if (!completed.ok) return fail(completed.status, completed.errorCode, completed.message);
    if (completed.loggedIn) {
      const fallbackService = Option.getOrUndefined(
        yield* Effect.serviceOption(ContextUsageFallback),
      );
      if (fallbackService !== undefined) {
        yield* fallbackService.clearCooldowns(
          ProviderInstanceId.make(completed.accountId ?? body.value.instanceId),
        );
      }
    }
    return json({
      ok: true,
      loggedIn: completed.loggedIn,
      ...(completed.account === undefined ? {} : { account: completed.account }),
      ...(completed.accountId === undefined ? {} : { accountId: completed.accountId }),
      ...(completed.accounts === undefined ? {} : { accounts: completed.accounts }),
    });
  }),
);

const AuthDisconnectRequest = Schema.Struct({
  instanceId: Schema.String.check(Schema.isMinLength(1)),
  accountId: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
});

const authDisconnectRoute = route(
  "POST",
  "/api/context/auth/disconnect",
  Effect.gen(function* () {
    const body = yield* readBody(AuthDisconnectRequest);
    if (Option.isNone(body)) return fail(400, "invalid_request", "Expected instanceId.");
    if (isDisconnectableInstanceId(body.value.instanceId)) {
      const result = yield* disconnectProvider(body.value.instanceId);
      if (!result.ok) return fail(409, "failed", "Could not sign out. Try again.");
      return json({ ok: true, connected: false, account: null });
    }
    if (
      body.value.instanceId !== CLAUDE_PRIMARY_INSTANCE_ID &&
      !isClaudePoolInstanceId(body.value.instanceId)
    ) {
      return fail(400, "unsupported", "That provider cannot be disconnected here.");
    }
    const targetAccountId = body.value.accountId ?? body.value.instanceId;
    if (!isClaudePoolInstanceId(targetAccountId)) {
      return fail(400, "invalid_request", "Invalid Claude account id.");
    }
    const result = yield* disconnectClaudeAccount(targetAccountId);
    if (!result.ok) return fail(result.status, result.errorCode, result.message);
    return json({
      ok: true,
      connected: result.connected,
      account: result.account,
      accounts: result.accounts,
    });
  }),
);

const FallbackClearRequest = Schema.Struct({
  instanceId: Schema.String.check(Schema.isMinLength(1)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  options: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean]))),
  ),
  clearCooldown: Schema.optional(Schema.Boolean),
  updatePreferred: Schema.optional(Schema.Boolean),
});

/** Updates stored Coordinator preference and/or clears usage-limit cooldowns after a Settings change. */
const fallbackClearRoute = route(
  "POST",
  "/api/context/fallback/clear",
  Effect.gen(function* () {
    const body = yield* readBody(FallbackClearRequest);
    if (Option.isNone(body)) return fail(400, "invalid_request", "Expected instanceId.");
    const fallbackService = Option.getOrUndefined(
      yield* Effect.serviceOption(ContextUsageFallback),
    );
    if (fallbackService === undefined) {
      return fail(503, "fallback_unavailable", "Usage fallback is not active on this server.");
    }
    const instanceId = ProviderInstanceId.make(body.value.instanceId);
    const model =
      typeof body.value.model === "string" && body.value.model.trim()
        ? body.value.model.trim()
        : null;
    const clearCooldown = body.value.clearCooldown !== false;
    if (body.value.updatePreferred === true) {
      const options = modelOptions(body.value.options);
      yield* fallbackService.updateCoordinatorPreference({
        instanceId,
        model,
        ...(options.length > 0 ? { options } : {}),
        clearCooldown,
      });
      const coordinator = yield* ensureContextCoordinator().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Context Coordinator ensure on preference sync failed", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
      return json({ ok: true, coordinatorThreadId: coordinator?.id ?? null });
    } else if (clearCooldown) {
      yield* fallbackService.clearCooldowns(instanceId, model);
    }
    return json({ ok: true });
  }),
);

const MAX_PROJECT_LIST_PAGES = 20;

const realPathOrResolved = Effect.fn("ContextControl.realPathOrResolved")(function* (
  target: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(target);
  return yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
});

const coordinatorMatcher = Effect.fn("ContextControl.coordinatorMatcher")(function* () {
  const shell = yield* (yield* ThreadManagement.ThreadManagementService).getThreadShell(
    CONTEXT_COORDINATOR_THREAD_ID,
  );
  const coordinatorProjectId = shell !== null && shell.deletedAt === null ? shell.projectId : null;
  const rawRootKey = normalizeProjectPathForComparison(contextCoordinatorWorkspace());
  const realRootKey = normalizeProjectPathForComparison(
    yield* realPathOrResolved(contextCoordinatorWorkspace()),
  );
  return (project: Pick<Project, "id" | "workspaceRoot">): boolean => {
    if (coordinatorProjectId !== null) return project.id === coordinatorProjectId;
    const key = normalizeProjectPathForComparison(project.workspaceRoot);
    return key === rawRootKey || key === realRootKey;
  };
});

/**
 * Validates that `candidatePath` resolves to an exact `<owner>/<repo>` directory strictly inside
 * `contextReposRoot()`, and that `WorkspacePaths.normalizeWorkspaceRoot` (trim + resolve) cannot
 * alter the validated canonical path.
 */
const resolveRepoWorkspacePath = Effect.fn("ContextControl.resolveRepoWorkspacePath")(function* (
  candidatePath: string,
  options: { readonly requireExisting: boolean },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed !== candidatePath || !path.isAbsolute(trimmed)) {
    return {
      ok: false as const,
      code: "invalid_workspace",
      message: "Workspace path must be an absolute path inside the Context repos folder.",
    };
  }
  const reposRoot = contextReposRoot();
  if (options.requireExisting) {
    yield* fileSystem.makeDirectory(reposRoot, { recursive: true });
  }
  const realReposRoot = yield* realPathOrResolved(reposRoot);
  let canonicalTarget: string;
  if (options.requireExisting) {
    const stat = yield* fileSystem.stat(trimmed).pipe(Effect.option);
    if (Option.isNone(stat) || stat.value.type !== "Directory") {
      return {
        ok: false as const,
        code: "invalid_workspace",
        message: "Workspace directory does not exist.",
      };
    }
    canonicalTarget = yield* fileSystem.realPath(trimmed);
  } else {
    canonicalTarget = yield* realPathOrResolved(trimmed);
  }
  if (canonicalTarget !== canonicalTarget.trim()) {
    return {
      ok: false as const,
      code: "invalid_workspace",
      message: "Workspace path must not have leading or trailing whitespace.",
    };
  }
  const relative = path.relative(realReposRoot, canonicalTarget);
  const segments = relative.split(path.sep);
  if (
    relative === "" ||
    path.isAbsolute(relative) ||
    segments.length !== 2 ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return {
      ok: false as const,
      code: "invalid_workspace",
      message:
        "Workspace directory must be an <owner>/<repo> folder inside the Context repos folder.",
    };
  }
  return { ok: true as const, workspaceRoot: canonicalTarget };
});

const serializeProject = (
  project: Project,
  isCoordinatorProject: (project: Pick<Project, "id" | "workspaceRoot">) => boolean,
) => {
  const identity = project.repositoryIdentity;
  return {
    id: project.id,
    title: project.title,
    workspaceRoot: project.workspaceRoot,
    isCoordinator: isCoordinatorProject(project),
    repository:
      identity == null
        ? null
        : {
            provider: identity.provider ?? null,
            owner: identity.owner ?? null,
            name: identity.name ?? null,
            fullName:
              identity.owner && identity.name
                ? `${identity.owner}/${identity.name}`
                : (identity.displayName ?? null),
            remoteUrl: identity.locator.remoteUrl,
          },
  };
};

const listProjectsRoute = route(
  "GET",
  "/api/context/projects",
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const isCoordinatorProject = yield* coordinatorMatcher();
    const items: Array<ReturnType<typeof serializeProject>> = [];
    let cursor = 0;
    let truncated = false;
    for (let page = 0; page < MAX_PROJECT_LIST_PAGES; page += 1) {
      const result = yield* projects.listPage({ cursor, limit: 100 });
      for (const project of result.projects) {
        items.push(serializeProject(project, isCoordinatorProject));
      }
      if (result.nextCursor === null) {
        truncated = false;
        break;
      }
      cursor = result.nextCursor;
      truncated = true;
    }
    return json({ ok: true, projects: items, truncated });
  }),
);

const ProjectRegisterRequest = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  workspaceRoot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
});

const registerProjectRoute = route(
  "POST",
  "/api/context/projects",
  Effect.gen(function* () {
    const body = yield* readBody(ProjectRegisterRequest);
    if (Option.isNone(body)) {
      return fail(400, "invalid_request", "Expected title and workspaceRoot.");
    }
    const title = body.value.title.trim();
    if (!title) {
      return fail(400, "invalid_request", "Expected non-empty title.");
    }
    const resolved = yield* resolveRepoWorkspacePath(body.value.workspaceRoot, {
      requireExisting: true,
    });
    if (!resolved.ok) {
      return fail(400, resolved.code, resolved.message);
    }
    const projects = yield* ProjectService.ProjectService;
    const random = yield* SecureRandom.SecureRandom;
    const isCoordinatorProject = yield* coordinatorMatcher();
    const outcome = yield* projects
      .bootstrap({
        commandId: CommandId.make(yield* random.uuidV4()),
        projectId: ProjectId.make(yield* random.uuidV4()),
        title,
        workspaceRoot: resolved.workspaceRoot,
        createWorkspaceRootIfMissing: false,
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catchTags({
          ProjectInvalidError: (error) =>
            Effect.succeed({
              ok: false as const,
              status: 400,
              code: "invalid_project",
              message: error.message,
            }),
          ProjectConflictError: (error) =>
            Effect.succeed({
              ok: false as const,
              status: 409,
              code: "project_conflict",
              message: error.message,
            }),
        }),
      );
    if (!outcome.ok) {
      return fail(outcome.status, outcome.code, outcome.message);
    }
    return json({
      ok: true,
      created: outcome.result.created,
      project: serializeProject(outcome.result.project, isCoordinatorProject),
    });
  }),
);

const ProjectDeleteRequest = Schema.Struct({
  projectId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  force: Schema.optional(Schema.Boolean),
});

const deleteProjectRoute = route(
  "POST",
  "/api/context/projects/delete",
  Effect.gen(function* () {
    const body = yield* readBody(ProjectDeleteRequest);
    if (Option.isNone(body)) {
      return fail(400, "invalid_request", "Expected projectId.");
    }
    const projectId = ProjectId.make(body.value.projectId.trim());
    const projects = yield* ProjectService.ProjectService;
    const existing = yield* projects.getById(projectId);
    if (Option.isNone(existing)) {
      return json({ ok: true, deleted: false, projectId });
    }
    const isCoordinatorProject = yield* coordinatorMatcher();
    if (isCoordinatorProject(existing.value)) {
      return fail(400, "coordinator_protected", "Cannot delete the Coordinator project.");
    }
    const scoped = yield* resolveRepoWorkspacePath(existing.value.workspaceRoot, {
      requireExisting: false,
    });
    if (!scoped.ok) {
      return fail(
        400,
        "invalid_workspace",
        "Only repository projects inside the Context repos folder can be deleted here.",
      );
    }
    const random = yield* SecureRandom.SecureRandom;
    const outcome = yield* projects
      .delete({
        commandId: CommandId.make(yield* random.uuidV4()),
        projectId: existing.value.id,
        force: body.value.force ?? false,
      })
      .pipe(
        Effect.map(() => ({ ok: true as const })),
        Effect.catchTags({
          ProjectNotFoundError: () => Effect.succeed({ ok: true as const, missing: true }),
          ProjectNotEmptyError: (error) =>
            Effect.succeed({
              ok: false as const,
              status: 409,
              code: "project_not_empty",
              message: error.message,
            }),
        }),
      );
    if (!outcome.ok) {
      return fail(outcome.status, outcome.code, outcome.message);
    }
    return json({
      ok: true,
      deleted: !("missing" in outcome && outcome.missing),
      projectId: existing.value.id,
    });
  }),
);

const listSchedulesRoute = route(
  "GET",
  "/api/context/schedules",
  Effect.gen(function* () {
    const { tasks, timeZone } = yield* (yield* ScheduledTaskService.ScheduledTaskService).list();
    return json({ ok: true, tasks, timeZone });
  }),
);

const scheduleConflict = () =>
  fail(409, "schedule_conflict", "Schedule changed since it was read.");

const ScheduleUpsertRequest = Schema.Struct({
  commandId: CommandId,
  expectedUpdatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  schedule: ScheduledTaskUpsertSchedule,
  enabled: Schema.Boolean,
  modelSelection: Schema.optional(ModelSelection),
});

/**
 * Seeds an independent task whose id derives from `commandId`: replays keep run history and
 * unchanged `nextRunAt`, preserve `enabled` (only `set-enabled` toggles it, so retries cannot undo
 * a rollback pause), and keep `modelSelection` when omitted.
 */
const upsertScheduleRoute = route(
  "POST",
  "/api/context/schedules/upsert",
  Effect.gen(function* () {
    const body = yield* readBody(ScheduleUpsertRequest);
    if (Option.isNone(body)) {
      return fail(400, "invalid_request", "Expected commandId, title, prompt, schedule, enabled.");
    }
    const request = body.value;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const taskId = ScheduledTaskService.scheduledTaskIdForCommand(request.commandId);
    const existing = (yield* scheduledTasks.list()).tasks.find((task) => task.id === taskId);
    if (
      request.expectedUpdatedAt !== undefined &&
      request.expectedUpdatedAt !== (existing?.updatedAt ?? null)
    ) {
      return scheduleConflict();
    }
    const target = yield* ensureContextScheduleTarget(
      yield* ProjectService.ProjectService,
      request.title,
      request.prompt,
    );
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    const outcome = yield* scheduledTasks
      .upsert({
        commandId: request.commandId,
        expectedUpdatedAt: request.expectedUpdatedAt,
        title: request.title,
        prompt: target.prompt,
        enabled: existing?.enabled ?? request.enabled,
        schedule: request.schedule,
        projectId: target.project.id,
        threadId: null,
        threadMode: "fresh_session",
        workspaceStrategy: { type: "root" },
        modelSelection:
          request.modelSelection ??
          existing?.modelSelection ??
          resolveProjectSettings(settings, target.project.id, target.project).settings
            .defaultModelSelection ??
          DEFAULT_MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.map(({ task }) => ({ ok: true as const, task })),
        // A refusal (a past `once`, a policy block) carries no cause and is the caller's to fix;
        // a storage failure has one and stays a 500, so the caller retries it.
        Effect.catchIf(
          (error) =>
            error.cause === undefined || error.cause === ScheduledTaskService.SCHEDULE_CONFLICT,
          (error) => Effect.succeed({ ok: false as const, error }),
        ),
      );
    if (!outcome.ok) {
      return outcome.error.cause === ScheduledTaskService.SCHEDULE_CONFLICT
        ? scheduleConflict()
        : fail(422, "schedule_rejected", outcome.error.message);
    }
    return json({
      ok: true,
      taskId: outcome.task.id,
      enabled: outcome.task.enabled,
      folder: target.folder,
      ...(outcome.task.webhook === undefined ? {} : { webhookPath: outcome.task.webhook.path }),
    });
  }),
);

const ScheduleSetEnabledRequest = Schema.Struct({
  enabled: Schema.Boolean,
  taskIds: Schema.optional(Schema.Array(ScheduledTaskId)),
});

/**
 * Pauses or resumes the given tasks, or every task when `taskIds` is omitted. Returns only the
 * tasks this call changed, so a later resume can restore exactly the ones a pause turned off.
 */
const setSchedulesEnabledRoute = route(
  "POST",
  "/api/context/schedules/set-enabled",
  Effect.gen(function* () {
    const body = yield* readBody(ScheduleSetEnabledRequest);
    if (Option.isNone(body)) return fail(400, "invalid_request", "Expected enabled.");
    const { enabled, taskIds } = body.value;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const wanted = taskIds === undefined ? undefined : new Set<string>(taskIds);
    const { tasks } = yield* scheduledTasks.list();
    const updatedTaskIds: Array<ScheduledTaskId> = [];
    const failed: Array<{ taskId: ScheduledTaskId; message: string }> = [];
    for (const task of tasks) {
      if (task.enabled === enabled || (wanted !== undefined && !wanted.has(task.id))) continue;
      // One refused task (a past `once`, a policy block) must not strand the rest.
      yield* scheduledTasks.setEnabled({ id: task.id, enabled }).pipe(
        Effect.match({
          onSuccess: () => updatedTaskIds.push(task.id),
          onFailure: (error) => failed.push({ taskId: task.id, message: error.message }),
        }),
      );
    }
    return json({ ok: true, updatedTaskIds, failed });
  }),
);

const ScheduleRetargetProviderRequest = Schema.Struct({
  fromInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
});

/**
 * Moves independent scheduled tasks still pinned to `fromInstanceId` (e.g. Counsel's included
 * model) onto `modelSelection`, clearing any bound `fresh_session` thread so the next run
 * launches on the new provider. Leaves project, permissions, schedule, and other tasks untouched.
 */
const retargetSchedulesProviderRoute = route(
  "POST",
  "/api/context/schedules/retarget-provider",
  Effect.gen(function* () {
    const body = yield* readBody(ScheduleRetargetProviderRequest);
    if (Option.isNone(body)) {
      return fail(400, "invalid_request", "Expected fromInstanceId and modelSelection.");
    }
    const { updatedTaskIds } =
      yield* (yield* ScheduledTaskService.ScheduledTaskService).retargetProvider(body.value);
    return json({ ok: true, updatedTaskIds });
  }),
);

const ScheduleRunNowRequest = Schema.Struct({
  taskId: ScheduledTaskId,
  onlyIfEnabled: Schema.optional(Schema.Boolean),
  onlyIfNeverDispatched: Schema.optional(Schema.Boolean),
});

/**
 * Triggers one immediate manual run of a scheduled task (returns once dispatched, not when the
 * agent turn finishes). Delegates to `ScheduledTaskService.runNow` (which updates `lastRunAt`
 * and recomputes `nextRunAt` on completion). Optional guards (`onlyIfEnabled`,
 * `onlyIfNeverDispatched`) are enforced atomically while claiming the run.
 */
const runScheduleNowRoute = route(
  "POST",
  "/api/context/schedules/run-now",
  Effect.gen(function* () {
    const body = yield* readBody(ScheduleRunNowRequest);
    if (Option.isNone(body)) return fail(400, "invalid_request", "Expected taskId.");
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const outcome = yield* scheduledTasks
      .runNow({
        id: body.value.taskId,
        ...(body.value.onlyIfEnabled === undefined
          ? {}
          : { onlyIfEnabled: body.value.onlyIfEnabled }),
        ...(body.value.onlyIfNeverDispatched === undefined
          ? {}
          : { onlyIfNeverDispatched: body.value.onlyIfNeverDispatched }),
      })
      .pipe(
        Effect.map(({ task, threadId, skipped }) => ({
          ok: true as const,
          task,
          threadId,
          skipped,
        })),
        // A refusal (missing task, webhook task, already running) carries no cause and is returned
        // directly; storage failures keep a cause and stay 500 so the caller can retry.
        Effect.catchIf(
          (error) => error.cause === undefined,
          (error) => Effect.succeed({ ok: false as const, message: error.message }),
        ),
      );
    if (!outcome.ok) {
      if (outcome.message === "Schedule task is already running.") {
        return fail(409, "schedule_already_running", outcome.message);
      }
      return fail(422, "schedule_rejected", outcome.message);
    }
    return json({
      ok: true,
      taskId: outcome.task.id,
      threadId: outcome.threadId,
      ...(outcome.skipped === undefined ? {} : { skipped: outcome.skipped }),
      lastRunStatus: outcome.task.lastRunStatus,
      ...(outcome.task.lastRunError === null ? {} : { lastRunError: outcome.task.lastRunError }),
      ...(outcome.task.lastRunQueued === true ? { queued: true } : {}),
    });
  }),
);

const wakesHandler = (capturedStore: ContextStore["Service"] | undefined) =>
  route(
    "POST",
    "/api/context/wakes",
    Effect.gen(function* () {
      const body = yield* readBody(ContextWakeRequest);
      if (Option.isNone(body)) {
        return fail(400, "invalid_request", "Expected wakeId and a valid target.");
      }
      if (
        body.value.target.kind === "resume_thread" &&
        body.value.target.role === "developer" &&
        localControlToken() === undefined
      ) {
        return fail(
          403,
          "forbidden",
          "Developer-role wakes require CONTEXT_LOCAL_TOKEN to be configured.",
        );
      }
      const outcome = yield* dispatchContextWake(body.value, capturedStore);
      if (!outcome.ok) return fail(outcome.status, outcome.errorCode, outcome.message);
      return json(outcome);
    }),
  );

/** Mounted only in Context Mode; elsewhere these paths fall through to the app. */
export const layer = CONTEXT_MODE
  ? Layer.mergeAll(
      Layer.unwrap(
        Effect.map(Effect.serviceOption(ContextStore), (storeOption) => {
          const store = Option.getOrUndefined(storeOption);
          return Layer.mergeAll(
            messagesHandler(store),
            timeZoneHandler(store),
            wakesHandler(store),
          );
        }),
      ),
      authStartRoute,
      authCompleteRoute,
      authDisconnectRoute,
      authStatusRoute,
      authPendingRoute,
      fallbackClearRoute,
      coordinatorStatusRoute,
      runtimeSyncRoute,
      resumeQueueRoute,
      listProjectsRoute,
      registerProjectRoute,
      deleteProjectRoute,
      listSchedulesRoute,
      upsertScheduleRoute,
      setSchedulesEnabledRoute,
      retargetSchedulesProviderRoute,
      runScheduleNowRoute,
    )
  : Layer.empty;
