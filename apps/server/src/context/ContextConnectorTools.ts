/**
 * Desktop only: lets Context look an app up before suggesting it, so it offers only what can be
 * connected and isn't yet, by the name that puts a Connect panel under a message.
 */
import { ContextConnectorStatus } from "@t3tools/contracts/contextConnectors";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { findContextApps } from "@t3tools/shared/contextConnectorPages";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ContextConnectors } from "./ContextConnectors.ts";
import {
  CONTEXT_COORDINATOR_THREAD_ID,
  IS_LOCAL_CONTEXT_MODE,
  isContextCoordinatorThread,
} from "./ContextMode.ts";

const FindTool = Tool.make("connectors_find", {
  description:
    "Look up whether setup apps (mail, calendar, team chat) can be connected to the account Context runs on (Claude or ChatGPT), and whether they already are. Pass every app you want to check in one call: it takes several seconds. Report only an app whose status is `not_connected`, by its `name` here, in a `Needs user action:` line so the Coordinator can offer a Connect button. `unknown` means the check didn't finish, so don't suggest it. An app that isn't in `apps` can't be connected this way. `connected` lists everything connected, in case an app goes by another name there.",
  parameters: Schema.Struct({
    names: Schema.Array(Schema.String.check(Schema.isNonEmpty())).annotate({
      description: 'App names as people say them, such as "Gmail", "Google Calendar", or "Slack".',
    }),
  }),
  success: Schema.Struct({
    apps: Schema.Array(Schema.Struct({ name: Schema.String, status: ContextConnectorStatus })),
    connected: Schema.Array(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Find apps to connect")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ContextConnectorToolkit = Toolkit.make(FindTool);

export const layer = McpToolAccess.toLayer(ContextConnectorToolkit, {
  connectors_find: McpToolAccess.actsAsCaller(({ names }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (
        !IS_LOCAL_CONTEXT_MODE ||
        scope.thread === undefined ||
        isContextCoordinatorThread(scope.thread.threadId)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a Context worker on the desktop can look up connectors.",
        });
      }
      const connectors = yield* Effect.serviceOption(ContextConnectors);
      if (Option.isNone(connectors)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a Context worker on the desktop can look up connectors.",
        });
      }
      const main = yield* (yield* ThreadManagementService.ThreadManagementService)
        .getThreadShell(CONTEXT_COORDINATOR_THREAD_ID)
        .pipe(Effect.orElseSucceed(() => null));
      const result = yield* connectors.value.check(
        main === null ? {} : { instanceId: main.modelSelection.instanceId },
      );
      const found = result.service === undefined ? [] : findContextApps(names, result.service);
      const listed = result.listed ?? [];
      return {
        apps: found.map(({ name, connector }) => ({
          name,
          status:
            result.state === "listed"
              ? (listed.find((row) => row.name === connector)?.status ?? "not_connected")
              : "unknown",
        })),
        connected: listed.filter((row) => row.status === "connected").map((row) => row.name),
      };
    }),
  ),
});
