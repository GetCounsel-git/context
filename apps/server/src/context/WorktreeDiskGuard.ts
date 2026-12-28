import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { CONTEXT_MODE } from "./ContextMode.ts";

export const DISK_PRESSURE_OPERATION = "GitVcsDriver.createWorktree.diskPressure";

const CLEANUP_USAGE = 0.8;
const STOP_USAGE = 0.92;

export class WorktreeDiskGuard extends Context.Reference<{
  readonly check: (destination: string) => Effect.Effect<string | null>;
  readonly register: (
    requestSweep: Effect.Effect<void>,
    drain: Effect.Effect<void>,
  ) => Effect.Effect<void>;
}>("t3/context/WorktreeDiskGuard", {
  defaultValue: () => ({ check: () => Effect.succeed(null), register: () => Effect.void }),
}) {}

const make = Effect.gen(function* () {
  const { storageUsage } = yield* HostResources.HostResources;
  if (!CONTEXT_MODE || !storageUsage) return WorktreeDiskGuard.defaultValue();

  // Cleanup itself needs Git, so bind its automatic queue once both services exist.
  const cleanup = yield* Ref.make({ request: Effect.void, drain: Effect.void });
  const register = Effect.fn("WorktreeDiskGuard.register")(function* (
    requestSweep: Effect.Effect<void>,
    drain: Effect.Effect<void>,
  ) {
    const request = yield* Effect.cachedWithTTL(requestSweep, "5 minutes");
    yield* Ref.set(cleanup, { request, drain });
  });

  const check = Effect.fn("WorktreeDiskGuard.check")(function* (destination: string) {
    const usage = yield* storageUsage(destination);
    if (usage === null || usage < CLEANUP_USAGE) return null;
    const { request, drain } = yield* Ref.get(cleanup);
    yield* request;
    if (usage < STOP_USAGE) return null;

    // Restores can hold a lease that cleanup needs. Bound the wait, leaving the sweep running.
    const finished = yield* drain.pipe(Effect.timeoutOption("5 seconds"));
    const after = yield* storageUsage(destination);
    if (after !== null && after < STOP_USAGE) return null;
    if (Option.isNone(finished)) {
      return "Cannot create a worktree because disk usage is at least 92%. Cleanup is still running. Retry in a few minutes or free up disk space.";
    }
    return "Cannot create a worktree because disk usage is at least 92%. Free up disk space or remove unused worktrees, then retry.";
  });
  return WorktreeDiskGuard.of({ check, register });
});

export const layer = Layer.effect(WorktreeDiskGuard, make);
