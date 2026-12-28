/**
 * The agent's calendar tools (desktop only): propose, list and withdraw. A change reaching outside
 * the user's firm is held for the card's confirm; any other is applied at once, as on iOS. The
 * store is ContextCalendarUpdates.ts; applying is ContextCalendarUpdateActions.ts.
 */
import {
  CalendarUpdateKind,
  CalendarUpdateProvider,
  type CalendarUpdateView,
} from "@t3tools/contracts/calendarUpdate";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { calendarChangeNeedsApproval } from "@t3tools/shared/calendarUpdate";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeContextCalendarUpdateActions } from "./ContextCalendarUpdateActions.ts";
import {
  calendarProposalProblems,
  completeCalendarFields,
  initializeCalendarUpdateTable,
  insertCalendarUpdate,
  listCalendarUpdates,
  ProposalFields,
  readCalendarUpdate,
  transitionCalendarUpdate,
  type CalendarUpdateProposal,
} from "./ContextCalendarUpdates.ts";
import { IS_LOCAL_CONTEXT_MODE } from "./ContextMode.ts";

const LIST_LIMIT = 50;

const ProposalView = Schema.Struct({
  id: Schema.String,
  kind: CalendarUpdateKind,
  status: Schema.String,
  note: Schema.String,
});

const ProposeTool = Tool.make("calendar_update_propose", {
  description: [
    "Propose adding, changing or cancelling an event on the user's calendar. Use this instead of any calendar connector's create, update or delete tool: those are switched off on desktop.",
    "A change that invites or notifies anyone outside the user's firm is held as a card the user edits and confirms; nothing changes until they do, so say it is ready for them to confirm. Any other change is applied straight away. The result's status and note say which happened.",
    "For an update or cancel, first look the event up with the calendar connector, pass its eventId, and pass `original` with the event as it is now so the card can show what changes. For an update, `event` only needs the fields that change.",
    "Proposing again for the same event replaces the earlier pending proposal.",
  ].join(" "),
  parameters: Schema.Struct({
    provider: CalendarUpdateProvider.annotate({
      description: "'google' for Google Calendar, 'outlook' for Outlook / Microsoft 365.",
    }),
    account: Schema.String.check(Schema.isNonEmpty()).annotate({
      description: "Email address of the calendar's account.",
    }),
    kind: CalendarUpdateKind.annotate({
      description: "'create' a new event, 'update' an existing one, or 'cancel' it.",
    }),
    eventId: Schema.optional(Schema.String).annotate({
      description: "The existing event's id, exactly as the calendar connector returned it.",
    }),
    calendarId: Schema.optional(Schema.String).annotate({
      description: "A non-default calendar's id. Omit for the primary calendar.",
    }),
    event: Schema.optional(ProposalFields),
    original: Schema.optional(ProposalFields).annotate({
      description: "For update or cancel: the event as it is now.",
    }),
  }),
  success: ProposalView,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
    // A change inside the firm is applied at once, through the same one-shot run as a confirm.
    ChildProcessSpawner.ChildProcessSpawner,
    FileSystem.FileSystem,
    Path.Path,
    ServerConfig.ServerConfig,
  ],
})
  .annotate(Tool.Title, "Propose a calendar change")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ListTool = Tool.make("calendar_update_list", {
  description: `List the calendar changes this thread proposed, oldest first (up to ${LIST_LIMIT}), with their status: pending (waiting for the user), applied, discarded or failed.`,
  success: Schema.Struct({ updates: Schema.Array(ProposalView) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List proposed calendar changes")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WithdrawTool = Tool.make("calendar_update_withdraw", {
  description:
    "Withdraw a calendar change you proposed that is still waiting for the user, for example when plans changed. It never touches the calendar.",
  parameters: Schema.Struct({ id: Schema.String.check(Schema.isNonEmpty()) }),
  success: Schema.Struct({ withdrawn: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SqlClient.SqlClient,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Withdraw a proposed calendar change")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ContextCalendarUpdateToolkit = Toolkit.make(ProposeTool, ListTool, WithdrawTool);

const failWith = (
  code: "capability_denied" | "invalid_request" | "orchestration_error",
  message: string,
) => Effect.fail(new OrchestratorMcpFailure({ code, message }));

const sqlFailure = () =>
  failWith("orchestration_error", "Could not read or write proposed calendar changes.");

/** Every handler re-checks the mode and the caller, so a mis-registered tool still cannot run. */
const requireDesktopThread = Effect.gen(function* () {
  if (!IS_LOCAL_CONTEXT_MODE) {
    return yield* failWith("capability_denied", "Proposed calendar changes are desktop-only.");
  }
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* failWith(
      "capability_denied",
      "Only a Context thread can propose calendar changes.",
    );
  }
  yield* initializeCalendarUpdateTable(yield* SqlClient.SqlClient).pipe(Effect.catch(sqlFailure));
  return scope.thread.threadId;
});

const PENDING_NOTE =
  "It invites or notifies someone outside the user's firm, so it is held for the user to review and confirm on a card. Nothing has changed on the calendar yet.";

const toProposalView = (view: CalendarUpdateView): typeof ProposalView.Type => ({
  id: view.id,
  kind: view.kind,
  status: view.status,
  note:
    view.status === "pending"
      ? PENDING_NOTE
      : view.status === "applied"
        ? "Applied: the calendar was changed."
        : (view.error ?? view.status),
});

export const layer = McpToolAccess.toLayer(ContextCalendarUpdateToolkit, {
  calendar_update_propose: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const originThreadId = yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const original =
        input.original === undefined ? null : completeCalendarFields(input.original, null);
      const proposal: CalendarUpdateProposal = {
        provider: input.provider,
        account: input.account.trim().toLowerCase(),
        calendarId: input.calendarId?.trim() || null,
        kind: input.kind,
        eventId: input.eventId?.trim() || null,
        fields: completeCalendarFields(input.event, input.kind === "create" ? null : original),
        original: input.kind === "create" ? null : original,
        originThreadId,
      };
      const problems = calendarProposalProblems(proposal);
      if (problems.length > 0) return yield* failWith("invalid_request", problems.join(" "));
      const view = yield* insertCalendarUpdate(sql, proposal).pipe(Effect.catch(sqlFailure));
      // As on iOS, only a change that reaches outside the firm waits for the user.
      if (calendarChangeNeedsApproval(view)) return toProposalView(view);
      const actions = makeContextCalendarUpdateActions({
        sql,
        spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        cacheDir: (yield* ServerConfig.ServerConfig).providerStatusCacheDir,
      });
      yield* actions.run({ action: "apply", id: view.id });
      const after = yield* readCalendarUpdate(sql, view.id).pipe(Effect.catch(sqlFailure));
      return toProposalView(after ?? view);
    }),
  ),
  calendar_update_list: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const originThreadId = yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const views = yield* listCalendarUpdates(sql, [originThreadId]).pipe(
        Effect.catch(sqlFailure),
      );
      return { updates: views.slice(-LIST_LIMIT).map(toProposalView) };
    }),
  ),
  calendar_update_withdraw: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const originThreadId = yield* requireDesktopThread;
      const sql = yield* SqlClient.SqlClient;
      const view = yield* readCalendarUpdate(sql, input.id).pipe(Effect.catch(sqlFailure));
      if (view === null || view.originThreadId !== originThreadId) return { withdrawn: false };
      const withdrawn = yield* transitionCalendarUpdate(sql, input.id, ["pending"], "discarded", {
        error: "Withdrawn by the agent.",
      }).pipe(Effect.catch(sqlFailure));
      return { withdrawn };
    }),
  ),
});
