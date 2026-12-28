import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as AcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

export const ANTIGRAVITY_SHARED_DAEMON_IDLE_TTL = Duration.minutes(30);
export const ANTIGRAVITY_SHARED_DAEMON_MAX_SESSIONS = 64;

export interface AntigravityStartedDaemon {
  readonly connection: AcpSessionRuntime.AcpConnection;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly logFile: string | undefined;
  readonly profileMcpNames: ReadonlyArray<string>;
}

export type AntigravityDaemonAcquireResult =
  | {
      readonly _tag: "Borrowed";
      readonly runtime: AcpSessionRuntime.AcpSessionRuntimeService;
      readonly initializeResult: EffectAcpSchema.InitializeResponse;
      readonly logFile: string | undefined;
      readonly profileMcpNames: ReadonlyArray<string>;
    }
  | { readonly _tag: "Unsupported" };

interface AntigravityDaemonOwnerState {
  daemon: AntigravityStartedDaemon | null;
  daemonScope: Scope.Closeable | null;
  borrowers: number;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
  closed: boolean;
}

export interface AntigravityDaemonOwner {
  readonly acquireSession: (
    sessionOptions: AcpSessionRuntime.AcpOpenSessionOptions,
  ) => Effect.Effect<
    AntigravityDaemonAcquireResult,
    AcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly closeIdle: Effect.Effect<void>;
  readonly closeAll: Effect.Effect<void>;
  readonly isRunning: Effect.Effect<boolean>;
}

/**
 * Owns one warm multi-session `agy acp` daemon per Antigravity provider instance (mirroring
 * `OpenCodeServerOwner`). Worker threads borrow virtual sessions over this connection and
 * release them on turn/idle close, while the daemon stays warm up to `idleTtl` and recycles
 * once idle after `maxSessions` or if any virtual session fails to confirm `session/close`.
 */
export const makeAntigravityDaemonOwner = Effect.fn("AntigravityDaemonOwner.make")(
  function* (input: {
    readonly startDaemon: Effect.Effect<
      AntigravityStartedDaemon,
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    >;
    readonly idleTtl?: Duration.Input;
    readonly maxSessions?: number;
  }): Effect.fn.Return<AntigravityDaemonOwner, never, Scope.Scope> {
    const idleTtl = Duration.fromInputUnsafe(input.idleTtl ?? ANTIGRAVITY_SHARED_DAEMON_IDLE_TTL);
    const maxSessions = input.maxSessions ?? ANTIGRAVITY_SHARED_DAEMON_MAX_SESSIONS;
    const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const mutex = yield* Semaphore.make(1);
    const state: AntigravityDaemonOwnerState = {
      daemon: null,
      daemonScope: null,
      borrowers: 0,
      idleCloseFiber: null,
      closed: false,
    };

    const cancelIdleClose = Effect.fn("AntigravityDaemonOwner.cancelIdleClose")(function* () {
      const fiber = state.idleCloseFiber;
      state.idleCloseFiber = null;
      if (fiber !== null) {
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
      }
    });

    const closeDaemon = Effect.fn("AntigravityDaemonOwner.closeDaemon")(function* (
      expected?: AntigravityStartedDaemon,
    ) {
      if (expected !== undefined && state.daemon !== expected) {
        return;
      }
      const scope = state.daemonScope;
      state.daemon = null;
      state.daemonScope = null;
      if (scope !== null) {
        yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
      }
    });

    const watchDaemonExit = Effect.fn("AntigravityDaemonOwner.watchDaemonExit")(function* (
      daemon: AntigravityStartedDaemon,
    ) {
      yield* daemon.connection.exitCode;
      yield* mutex.withPermit(
        Effect.gen(function* () {
          if (state.daemon !== daemon) {
            return;
          }
          yield* cancelIdleClose();
          yield* closeDaemon(daemon);
        }),
      );
    });

    const releaseDaemon = (daemon: AntigravityStartedDaemon) =>
      mutex.withPermit(
        Effect.gen(function* () {
          if (state.daemon !== daemon) {
            return;
          }
          state.borrowers = Math.max(0, state.borrowers - 1);
          if (state.borrowers > 0) {
            return;
          }
          yield* cancelIdleClose();
          const tainted = yield* daemon.connection.isTainted;
          const sessionsServed = yield* daemon.connection.sessionsServedCount;
          if (tainted || sessionsServed >= maxSessions) {
            yield* closeDaemon(daemon);
            return;
          }
          state.idleCloseFiber = yield* Effect.sleep(idleTtl).pipe(
            Effect.andThen(
              mutex.withPermit(
                Effect.gen(function* () {
                  if (state.daemon !== daemon || state.borrowers > 0) {
                    return;
                  }
                  state.idleCloseFiber = null;
                  yield* closeDaemon(daemon);
                }),
              ),
            ),
            Effect.forkIn(ownerScope),
          );
        }),
      );

    const borrowDaemon = mutex.withPermit(
      Effect.gen(function* () {
        if (state.closed) {
          return yield* new AcpErrors.AcpTransportError({
            detail: "The Antigravity daemon owner has already shut down.",
            cause: undefined,
          });
        }
        yield* cancelIdleClose();
        if (state.daemon !== null) {
          const running = yield* state.daemon.connection.isRunning;
          const tainted = yield* state.daemon.connection.isTainted;
          if (running && !tainted) {
            state.borrowers += 1;
            return { _tag: "Ready" as const, daemon: state.daemon };
          }
          if (!running || state.borrowers === 0) {
            yield* closeDaemon(state.daemon);
          } else {
            // A tainted daemon still has active sibling leases; do not pile new sessions onto it.
            return { _tag: "Unsupported" as const };
          }
        }

        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const daemonScope = yield* Scope.make();
            const started = yield* Effect.exit(
              restore(input.startDaemon.pipe(Effect.provideService(Scope.Scope, daemonScope))),
            );
            if (Exit.isFailure(started)) {
              yield* Scope.close(daemonScope, Exit.void).pipe(Effect.ignore);
              return yield* Effect.failCause(started.cause);
            }
            const daemon = started.value;
            // Shared mode requires confirmed native session/close so Stop and unload never leak work.
            if (daemon.initializeResult.agentCapabilities?.sessionCapabilities?.close == null) {
              yield* Scope.close(daemonScope, Exit.void).pipe(Effect.ignore);
              return { _tag: "Unsupported" as const };
            }
            state.daemon = daemon;
            state.daemonScope = daemonScope;
            state.borrowers = 1;
            yield* watchDaemonExit(daemon).pipe(Effect.forkIn(ownerScope));
            return { _tag: "Ready" as const, daemon };
          }),
        );
      }),
    );

    yield* Effect.addFinalizer(() =>
      mutex.withPermit(
        Effect.gen(function* () {
          state.closed = true;
          yield* cancelIdleClose();
          state.borrowers = 0;
          yield* closeDaemon();
        }),
      ),
    );

    const closeIdle = mutex.withPermit(
      Effect.gen(function* () {
        if (state.borrowers > 0) {
          return;
        }
        yield* cancelIdleClose();
        yield* closeDaemon();
      }),
    );

    const closeAll = mutex.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleClose();
        state.borrowers = 0;
        yield* closeDaemon();
      }),
    );

    const acquireSession = Effect.fn("AntigravityDaemonOwner.acquireSession")(function* (
      sessionOptions: AcpSessionRuntime.AcpOpenSessionOptions,
    ): Effect.fn.Return<
      AntigravityDaemonAcquireResult,
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      const callerScope = yield* Effect.scope;
      const borrowed = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* restore(borrowDaemon);
          if (result._tag === "Unsupported") {
            return result;
          }
          const { daemon } = result;
          // Register lease release FIRST on callerScope so LIFO finalizers close the virtual
          // session (and potentially mark the daemon tainted) BEFORE releaseDaemon checks state.
          yield* Scope.addFinalizer(callerScope, releaseDaemon(daemon));
          return { _tag: "Ready" as const, daemon };
        }),
      );
      if (borrowed._tag === "Unsupported") {
        return { _tag: "Unsupported" };
      }
      const { daemon } = borrowed;
      const runtime = yield* daemon.connection
        .openSession(sessionOptions)
        .pipe(Effect.provideService(Scope.Scope, callerScope));
      return {
        _tag: "Borrowed",
        runtime,
        initializeResult: daemon.initializeResult,
        logFile: daemon.logFile,
        profileMcpNames: daemon.profileMcpNames,
      };
    });

    return {
      acquireSession,
      closeIdle,
      closeAll,
      isRunning: Effect.sync(() => state.daemon !== null),
    } satisfies AntigravityDaemonOwner;
  },
);
