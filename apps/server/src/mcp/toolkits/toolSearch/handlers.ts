import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { IS_LOCAL_CONTEXT_MODE } from "../../../context/ContextMode.ts";
import { ContextRuntimeService } from "../../../context/ContextRuntimeService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { ToolSearchToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ToolSearchToolkit, {
  tool_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((current) =>
          McpInvocationContext.requireThreadScope(current, "tool_search"),
        ),
      );
      const exposure = yield* McpToolExposure.McpToolExposure;
      const runtimeOption = yield* Effect.serviceOption(ContextRuntimeService);
      const memoryOwnedByT3 = Option.isSome(runtimeOption)
        ? yield* runtimeOption.value.isMemoryOwnedByT3
        : IS_LOCAL_CONTEXT_MODE;
      return yield* exposure.search(scope.thread.providerSessionId, query, {
        mode: scope.toolExposure,
        threadId: scope.thread.threadId,
        memoryOwnedByT3,
      });
    }),
  ),
});
