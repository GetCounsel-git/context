/**
 * Provider sign-in orchestration and multi-account Claude pool lifecycle for Context Mode.
 * Staged add-account flows stay out of `settings.json` and routing until verified and deduplicated.
 */
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { stripServerAuthEnv } from "@t3tools/shared/serverAuthEnv";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { makeClaudeAuth } from "../provider/ClaudeAuth.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  CLAUDE_PRIMARY_INSTANCE_ID,
  ContextUsageFallback,
  isClaudePoolInstanceId,
} from "./ContextUsageFallback.ts";

/** One owner for every sign-in Context Mode starts, so `complete` and `pending` find their flows. */
export const CONTEXT_AUTH_OWNER_SESSION_ID = "context-control-plane";

const AUTH_WAIT = "30 seconds";
const AUTH_VERIFY_WAIT = "90 seconds";
const RECENT_COMPLETION_TTL_MS = 10 * 60 * 1000;
const STAGING_FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_RECENT_COMPLETIONS = 20;
const STAGING_FLOW_PREFIX = "claude-add-";

const CLAUDE_STRIPPED_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "ELECTRON_RUN_AS_NODE",
];

export interface PendingContextAuthFlow {
  readonly instanceId: string;
  readonly flowId: string;
  readonly acceptsCallback: boolean;
  readonly userCode?: string;
  readonly expiresAt: string | null;
}

export interface CompletedContextAuthFlow {
  readonly instanceId: string;
  readonly flowId: string;
  readonly completedAt: string;
}

export interface ContextClaudeAccount {
  readonly id: string;
  readonly account: string | null;
  readonly label: string | null;
  readonly connected: boolean;
  readonly probeOk: boolean;
  readonly limited: boolean;
  readonly resetAt: string | null;
}

export interface ClaudeAccountProbe {
  readonly loggedIn: boolean;
  readonly probeOk: boolean;
  readonly account: string | null;
  readonly label: string | null;
  readonly email: string | null;
  readonly orgId: string | null;
}

const recentlyCompletedFlows: Array<{
  readonly instanceId: string;
  readonly flowId: string;
  readonly completedAtMs: number;
}> = [];

interface StagingClaudeFlow {
  readonly flowId: string;
  readonly controllerFlowId: string;
  readonly instanceId: ProviderInstanceId;
  readonly targetDir: string;
  readonly scope: Scope.Closeable;
  readonly controller: ProviderAuthController;
  readonly expiresAtMs: number;
  readonly expiryFiber: Fiber.Fiber<void, never>;
  submitted: boolean;
}

const activeStagingFlows = new Map<string, StagingClaudeFlow>();

interface CommittedStagingOutcome {
  readonly completedAtMs: number;
  readonly result: CompleteContextAuthResult;
}

const committedStagingFlows = new Map<string, CommittedStagingOutcome>();

const pruneRecentCompletions = (nowMs: number) => {
  while (
    recentlyCompletedFlows.length > 0 &&
    nowMs - recentlyCompletedFlows[0]!.completedAtMs > RECENT_COMPLETION_TTL_MS
  ) {
    recentlyCompletedFlows.shift();
  }
  for (const [flowId, entry] of committedStagingFlows) {
    if (nowMs - entry.completedAtMs > RECENT_COMPLETION_TTL_MS) {
      committedStagingFlows.delete(flowId);
    }
  }
};

const recordCompletedFlow = (instanceId: string, flowId: string) =>
  Effect.map(Clock.currentTimeMillis, (nowMs) => {
    pruneRecentCompletions(nowMs);
    if (recentlyCompletedFlows.some((entry) => entry.flowId === flowId)) return;
    recentlyCompletedFlows.push({ instanceId, flowId, completedAtMs: nowMs });
    while (recentlyCompletedFlows.length > MAX_RECENT_COMPLETIONS) {
      recentlyCompletedFlows.shift();
    }
  });

export const isStagingClaudeFlowId = (flowId: string): boolean =>
  flowId.startsWith(STAGING_FLOW_PREFIX);

export const signInUrl = (state: ProviderAuthState): string | null =>
  state.authorizationUrl ??
  (state.interaction?.type === "browser" || state.interaction?.type === "deviceCode"
    ? state.interaction.url
    : null);

export const isTerminalAuthState = (state: ProviderAuthState): boolean =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

export const acceptsAuthCallback = (state: ProviderAuthState): boolean => {
  const interaction = state.interaction;
  return interaction?.type === "credentials"
    ? true
    : interaction?.type === "browser"
      ? (interaction.acceptsCallback ?? false)
      : false;
};

export const currentAuthState = (
  providerAuth: ProviderAuthService.ProviderAuthService["Service"],
  instanceId: ProviderInstanceId,
) =>
  providerAuth.subscribe({ instanceId }, CONTEXT_AUTH_OWNER_SESSION_ID).pipe(
    Stream.runHead,
    Effect.timeoutOption("2 seconds"),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<ProviderAuthState>()),
  );

const ClaudeAuthStatusJson = Schema.fromJsonString(
  Schema.Struct({
    loggedIn: Schema.Boolean,
    email: Schema.optional(Schema.NullOr(Schema.String)),
    orgId: Schema.optional(Schema.NullOr(Schema.String)),
    orgName: Schema.optional(Schema.NullOr(Schema.String)),
    storedLoginOrganizationUuid: Schema.optional(Schema.NullOr(Schema.String)),
    subscriptionType: Schema.optional(Schema.NullOr(Schema.String)),
    planTier: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeClaudeAuthStatusJson = Schema.decodeUnknownOption(ClaudeAuthStatusJson);

const trimmed = (value: string | null | undefined): string | null => {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
};

function formatClaudePlanTier(
  planTier: string | null,
  subscriptionType: string | null,
): string | null {
  const raw = `${planTier ?? ""} ${subscriptionType ?? ""}`.toLowerCase();
  if (raw.includes("enterprise")) return "Enterprise";
  if (raw.includes("team")) return "Team";
  if (raw.includes("max")) return "Max";
  if (raw.includes("pro")) return "Pro";
  return null;
}

function formatClaudeAccountLabel(input: {
  readonly email: string | null;
  readonly orgName: string | null;
  readonly planTier: string | null;
  readonly subscriptionType: string | null;
}): string | null {
  const plan = formatClaudePlanTier(input.planTier, input.subscriptionType);
  // Claude's default personal org name repeats the user's email ("foo@bar.com's Organization").
  const org =
    input.orgName &&
    (!input.email || !input.orgName.toLowerCase().includes(input.email.toLowerCase()))
      ? input.orgName
      : null;
  if (plan && org) return `${plan} · ${org}`;
  return plan ?? org;
}

function buildClaudeCommandEnv(configDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...stripServerAuthEnv(process.env) };
  for (const key of CLAUDE_STRIPPED_ENV_VARS) delete env[key];
  if (configDir) {
    env.CLAUDE_CONFIG_DIR = configDir;
  }
  return env;
}

const resolveInstanceClaudeRuntime = Effect.fn("ContextAuth.resolveInstanceClaudeRuntime")(
  function* (instanceId: string) {
    const settingsService = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    );
    const homeOpt = yield* Effect.serviceOption(HostProcess.HomeDirectory);
    const pathOpt = yield* Effect.serviceOption(Path.Path);
    const homeDir = Option.getOrElse(homeOpt, () => process.env.HOME ?? "/");
    let binaryPath = "claude";
    let configDir: string | undefined;

    if (settingsService !== undefined) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const entry = settings?.providerInstances[instanceId as ProviderInstanceId];
      const rawConfig =
        entry?.config && typeof entry.config === "object"
          ? (entry.config as { binaryPath?: unknown; homePath?: unknown })
          : undefined;
      if (typeof rawConfig?.binaryPath === "string" && rawConfig.binaryPath.trim().length > 0) {
        binaryPath = expandHomePath(rawConfig.binaryPath.trim(), homeDir);
      }
      if (typeof rawConfig?.homePath === "string" && rawConfig.homePath.trim().length > 0) {
        const expanded = expandHomePath(rawConfig.homePath.trim(), homeDir);
        configDir = Option.isSome(pathOpt) ? pathOpt.value.resolve(expanded) : expanded;
      }
    }
    return { binaryPath, configDir, homeDir };
  },
);

const probeClaudeDir = Effect.fn("ContextAuth.probeClaudeDir")(function* (input: {
  readonly binaryPath: string;
  readonly configDir?: string | undefined;
  readonly cwd: string;
}): Effect.fn.Return<ClaudeAccountProbe, never, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = buildClaudeCommandEnv(input.configDir);
  return yield* Effect.gen(function* () {
    const command = yield* resolveSpawnCommand(input.binaryPath, ["auth", "status", "--json"], {
      env,
    });
    const child = yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        env,
        extendEnv: false,
        shell: command.shell,
        cwd: input.cwd,
        forceKillAfter: "3 seconds",
      }),
    );
    const [stdout, , exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
        Stream.runDrain(child.stderr),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    const decoded = decodeClaudeAuthStatusJson(stdout.text);
    if (Option.isSome(decoded) && (Number(exitCode) === 0 || !decoded.value.loggedIn)) {
      const email = trimmed(decoded.value.email);
      const orgName = trimmed(decoded.value.orgName);
      const orgId =
        trimmed(decoded.value.orgId) ?? trimmed(decoded.value.storedLoginOrganizationUuid);
      const planTier = trimmed(decoded.value.planTier);
      const subscriptionType = trimmed(decoded.value.subscriptionType);
      return {
        loggedIn: decoded.value.loggedIn,
        probeOk: true,
        account: decoded.value.loggedIn ? (email ?? orgName) : null,
        label: decoded.value.loggedIn
          ? formatClaudeAccountLabel({ email, orgName, planTier, subscriptionType })
          : null,
        email: email?.toLowerCase() ?? null,
        orgId,
      };
    }
    return {
      loggedIn: false,
      probeOk: false,
      account: null,
      label: null,
      email: null,
      orgId: null,
    };
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption("4 seconds"),
    Effect.map((result) =>
      Option.getOrElse(result, () => ({
        loggedIn: false,
        probeOk: false,
        account: null,
        label: null,
        email: null,
        orgId: null,
      })),
    ),
    Effect.orElseSucceed(() => ({
      loggedIn: false,
      probeOk: false,
      account: null,
      label: null,
      email: null,
      orgId: null,
    })),
  );
});

/**
 * Probes one provider instance's auth status. For Claude instances, runs `claude auth status --json`
 * with that instance's own `CLAUDE_CONFIG_DIR` and `binaryPath`, returning account identity as well.
 * Returns `probeOk: false` on spawn/timeout errors so callers never mistake transient errors for logout.
 */
export const signedIn = Effect.fn("ContextAuth.signedIn")(function* (instanceId: string) {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const isClaude = provider?.driver === "claudeAgent" || isClaudePoolInstanceId(instanceId);
  if (!isClaude) {
    return {
      loggedIn: provider?.auth.status === "authenticated",
      probeOk: provider !== undefined,
      account: null as string | null,
    };
  }
  const runtime = yield* resolveInstanceClaudeRuntime(instanceId);
  const probed = yield* probeClaudeDir({
    binaryPath: runtime.binaryPath,
    configDir: runtime.configDir,
    cwd: runtime.homeDir,
  });
  return {
    loggedIn: probed.loggedIn,
    probeOk: probed.probeOk,
    account: probed.account,
  };
});

/** Returns all configured Claude instance IDs, primary `"claudeAgent"` first. */
const listClaudeInstanceIds = Effect.fn("ContextAuth.listClaudeInstanceIds")(function* () {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const settingsService = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const ids = new Set<string>([CLAUDE_PRIMARY_INSTANCE_ID]);
  for (const provider of providers) {
    if (provider.driver === "claudeAgent") ids.add(provider.instanceId);
  }
  if (settingsService !== undefined) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings) {
      for (const [id, entry] of Object.entries(settings.providerInstances)) {
        if (entry.driver === "claudeAgent") ids.add(id);
      }
    }
  }
  return [...ids].toSorted((a, b) => {
    if (a === CLAUDE_PRIMARY_INSTANCE_ID) return -1;
    if (b === CLAUDE_PRIMARY_INSTANCE_ID) return 1;
    return a.localeCompare(b);
  });
});

interface ProbedClaudeSlot extends ClaudeAccountProbe {
  readonly id: string;
}

const probeAllClaudeSlots = Effect.fn("ContextAuth.probeAllClaudeSlots")(function* () {
  const ids = yield* listClaudeInstanceIds();
  return yield* Effect.forEach(
    ids,
    (id) =>
      Effect.gen(function* () {
        const runtime = yield* resolveInstanceClaudeRuntime(id);
        const probe = yield* probeClaudeDir({
          binaryPath: runtime.binaryPath,
          configDir: runtime.configDir,
          cwd: runtime.homeDir,
        });
        return { id, ...probe } satisfies ProbedClaudeSlot;
      }),
    { concurrency: "unbounded" },
  );
});

/**
 * Lists every connected Claude account (enriched with active cooldown/usage-limit state) plus
 * family-level readiness (`loggedIn` = any Claude account connected, `probeOk` = at least one
 * slot probed cleanly).
 */
export const listClaudeAccounts = Effect.fn("ContextAuth.listClaudeAccounts")(function* () {
  const slots = yield* probeAllClaudeSlots();
  const fallback = Option.getOrUndefined(yield* Effect.serviceOption(ContextUsageFallback));
  const settingsService = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const settings =
    settingsService !== undefined
      ? yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const accounts: Array<ContextClaudeAccount> = [];
  for (const slot of slots) {
    // Keep signed-out secondary slots visible so users can still remove an expired secondary account.
    const isSecondary = slot.id !== CLAUDE_PRIMARY_INSTANCE_ID;
    if (!slot.loggedIn && !isSecondary) continue;
    const limit =
      slot.loggedIn && fallback !== undefined
        ? yield* fallback.getAccountLimitStatus(ProviderInstanceId.make(slot.id))
        : { limited: false, resetAt: null };
    const storedName =
      settings?.providerInstances[ProviderInstanceId.make(slot.id)]?.displayName ?? null;
    accounts.push({
      id: slot.id,
      account: slot.loggedIn ? slot.account : (storedName ?? "Claude account"),
      label: slot.loggedIn ? slot.label : "Signed out",
      connected: slot.loggedIn,
      probeOk: slot.probeOk,
      limited: limit.limited,
      resetAt: limit.resetAt,
    });
  }
  const connectedAccounts = accounts.filter((entry) => entry.connected);
  const anyLoggedIn = connectedAccounts.length > 0;
  const anyProbeOk = slots.some((slot) => slot.probeOk);
  return {
    loggedIn: anyLoggedIn,
    probeOk: anyProbeOk,
    account: connectedAccounts[0]?.account ?? null,
    accounts,
  };
});

export type StartContextAuthResult =
  | {
      readonly ok: true;
      readonly instanceId: string;
      readonly accountId?: string;
      readonly flowId: string;
      readonly authorizationUrl: string;
      readonly acceptsCallback: boolean;
      readonly userCode?: string;
      readonly expiresInSeconds: number;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly errorCode: string;
      readonly message: string;
    };

export const startContextAuthFlow = Effect.fn("ContextAuth.start")(function* (input: {
  readonly instanceId: string;
  readonly methodId?: string;
}): Effect.fn.Return<StartContextAuthResult, never, ProviderAuthService.ProviderAuthService> {
  const instanceId = ProviderInstanceId.make(input.instanceId);
  const providerAuth = yield* ProviderAuthService.ProviderAuthService;

  // Cancel any existing flow owned by Context Mode so retries always get a fresh link/code.
  const existing = yield* currentAuthState(providerAuth, instanceId);
  if (
    Option.isSome(existing) &&
    existing.value.flowId !== null &&
    !isTerminalAuthState(existing.value)
  ) {
    yield* providerAuth
      .cancel({ instanceId, flowId: existing.value.flowId }, CONTEXT_AUTH_OWNER_SESSION_ID)
      .pipe(Effect.ignore);
  }

  const started = yield* providerAuth
    .start(
      {
        instanceId,
        // Unset picks the provider's default: Codex's is the ChatGPT device-code sign-in.
        ...(input.methodId === undefined ? {} : { methodId: input.methodId }),
        callbackMode: "client",
      },
      CONTEXT_AUTH_OWNER_SESSION_ID,
    )
    .pipe(Effect.result);
  if (started._tag === "Failure") {
    return { ok: false, status: 400, errorCode: "failed", message: started.failure.message };
  }

  const flowId = started.success.flowId;
  const ready = yield* providerAuth.subscribe({ instanceId }, CONTEXT_AUTH_OWNER_SESSION_ID).pipe(
    Stream.filter(
      (state) =>
        state.flowId === flowId &&
        ((state.phase === "waiting" && signInUrl(state) !== null) || isTerminalAuthState(state)),
    ),
    Stream.runHead,
    Effect.timeoutOption(AUTH_WAIT),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<ProviderAuthState>()),
  );
  if (Option.isNone(ready)) {
    return {
      ok: false,
      status: 504,
      errorCode: "failed",
      message: "The sign-in link did not appear in time. Start again.",
    };
  }

  const state = ready.value;
  const authorizationUrl = signInUrl(state);
  if (state.phase !== "waiting" || authorizationUrl === null || state.flowId === null) {
    return {
      ok: false,
      status: 400,
      errorCode: "failed",
      message: state.message ?? `Sign-in ended: ${state.phase}.`,
    };
  }

  const now = yield* DateTime.now;
  const interaction = state.interaction;
  const userCode = interaction?.type === "deviceCode" ? interaction.userCode : undefined;
  const acceptsCallback = acceptsAuthCallback(state);
  const expiresInSeconds =
    state.expiresAt === null
      ? 300
      : Math.max(
          0,
          Math.round(
            (DateTime.toEpochMillis(DateTime.makeUnsafe(state.expiresAt)) -
              DateTime.toEpochMillis(now)) /
              1000,
          ),
        );

  // Device-code / browser-only flows complete without a chat paste-back: watch in the background
  // so `/api/context/auth/pending` surfaces the completion reliably even between sidecar ticks.
  if (!acceptsCallback) {
    const startedFlowId = state.flowId;
    const watchSeconds = Math.max(60, expiresInSeconds + 30);
    yield* providerAuth.subscribe({ instanceId }, CONTEXT_AUTH_OWNER_SESSION_ID).pipe(
      Stream.filter((next) => next.flowId === startedFlowId && isTerminalAuthState(next)),
      Stream.runHead,
      Effect.timeoutOption(`${watchSeconds} seconds`),
      Effect.map(Option.flatten),
      Effect.tap((ended) =>
        Option.isSome(ended) && ended.value.phase === "succeeded"
          ? recordCompletedFlow(input.instanceId, startedFlowId)
          : Effect.void,
      ),
      Effect.ignore,
      Effect.forkDetach,
    );
  }

  return {
    ok: true,
    instanceId: input.instanceId,
    ...(isClaudePoolInstanceId(input.instanceId) ? { accountId: input.instanceId } : {}),
    flowId: state.flowId,
    authorizationUrl,
    acceptsCallback,
    ...(userCode === undefined ? {} : { userCode }),
    expiresInSeconds,
  };
});

export type CompleteContextAuthResult =
  | {
      readonly ok: true;
      readonly loggedIn: boolean;
      readonly account?: string | null;
      readonly accountId?: string;
      readonly accounts?: ReadonlyArray<ContextClaudeAccount>;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly errorCode: string;
      readonly message: string;
    };

const classifyCompleteFailure = (message: string): CompleteContextAuthResult =>
  /no longer active/i.test(message)
    ? { ok: false, status: 410, errorCode: "expired", message }
    : /already sent/i.test(message)
      ? { ok: false, status: 400, errorCode: "already_submitted", message }
      : { ok: false, status: 400, errorCode: "invalid_code", message };

export const completeContextAuthFlow = Effect.fn("ContextAuth.complete")(function* (input: {
  readonly instanceId: string;
  readonly flowId: string;
  readonly code: string;
}): Effect.fn.Return<
  CompleteContextAuthResult,
  never,
  | ProviderAuthService.ProviderAuthService
  | ProviderRegistry.ProviderRegistry
  | ChildProcessSpawner.ChildProcessSpawner
> {
  const instanceId = ProviderInstanceId.make(input.instanceId);
  const flowId = input.flowId;
  const providerAuth = yield* ProviderAuthService.ProviderAuthService;
  const current = yield* currentAuthState(providerAuth, instanceId);
  const code = input.code.trim();
  const interaction =
    Option.isSome(current) && current.value.flowId === flowId
      ? current.value.interaction
      : undefined;
  // Antigravity personal Google login expects a credentials `respond`; Claude expects browser `complete`.
  const submitted =
    interaction?.type === "credentials" && interaction.fields.length === 1
      ? yield* providerAuth
          .respond(
            {
              instanceId,
              flowId,
              interactionId: interaction.id,
              response: {
                type: "credentials",
                values: { [interaction.fields[0]!.name]: code },
              },
            },
            CONTEXT_AUTH_OWNER_SESSION_ID,
          )
          .pipe(Effect.result)
      : yield* providerAuth
          .complete({ instanceId, flowId, callbackUrl: code }, CONTEXT_AUTH_OWNER_SESSION_ID)
          .pipe(Effect.result);
  if (submitted._tag === "Failure") return classifyCompleteFailure(submitted.failure.message);

  // `complete`/`respond` return while the CLI still verifies; the answer is the flow's end.
  const ended = yield* providerAuth.subscribe({ instanceId }, CONTEXT_AUTH_OWNER_SESSION_ID).pipe(
    Stream.filter((state) => state.flowId === flowId && isTerminalAuthState(state)),
    Stream.runHead,
    Effect.timeoutOption(AUTH_VERIFY_WAIT),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<ProviderAuthState>()),
  );
  if (Option.isNone(ended)) {
    return {
      ok: false,
      status: 504,
      errorCode: "failed",
      message: "Sign-in did not finish in time.",
    };
  }
  if (ended.value.phase !== "succeeded") {
    return {
      ok: false,
      status: 400,
      errorCode: "invalid_code",
      message: ended.value.message ?? "The code was not accepted.",
    };
  }
  const probe = yield* signedIn(instanceId);
  if (isClaudePoolInstanceId(instanceId)) {
    if (probe.loggedIn) {
      const runtime = yield* resolveInstanceClaudeRuntime(instanceId);
      const verified = yield* probeClaudeDir({
        binaryPath: runtime.binaryPath,
        configDir: runtime.configDir,
        cwd: runtime.homeDir,
      });
      if (verified.email) {
        const existingSlots = yield* probeAllClaudeSlots();
        const duplicate = existingSlots.find(
          (slot) =>
            slot.id !== instanceId &&
            slot.loggedIn &&
            slot.email === verified.email &&
            (!verified.orgId || !slot.orgId || slot.orgId === verified.orgId),
        );
        if (duplicate) {
          yield* providerAuth.logout({ instanceId }).pipe(Effect.ignore);
          return {
            ok: false,
            status: 409,
            errorCode: "duplicate_account",
            message: `${verified.account ?? verified.email} is already connected. Sign in with a different Claude account.`,
          };
        }
      }
    }
    const family = yield* listClaudeAccounts();
    return {
      ok: true,
      loggedIn: probe.loggedIn,
      account: probe.account,
      accountId: instanceId,
      accounts: family.accounts,
    };
  }
  return { ok: true, loggedIn: probe.loggedIn };
});

const claudeAccountsRootDir = Effect.fn("ContextAuth.claudeAccountsRootDir")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.stateDir, "providers", "claude");
});

const cleanupStagingFlow = Effect.fn("ContextAuth.cleanupStagingFlow")(function* (
  flow: StagingClaudeFlow,
  removeDir: boolean,
) {
  activeStagingFlows.delete(flow.flowId);
  yield* Fiber.interrupt(flow.expiryFiber).pipe(Effect.ignore);
  yield* Scope.close(flow.scope, Exit.void).pipe(Effect.ignore);
  if (removeDir) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(flow.targetDir, { recursive: true, force: true }).pipe(Effect.ignore);
  }
});

const pruneAbandonedStagingDirs = Effect.fn("ContextAuth.pruneAbandonedStagingDirs")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* claudeAccountsRootDir();
  const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
  const activeDirs = new Set<string>([...activeStagingFlows.values()].map((f) => f.instanceId));
  const configuredIds = new Set<string>(yield* listClaudeInstanceIds());
  for (const name of entries) {
    if (name === ".staging") {
      yield* fs.remove(path.join(root, name), { recursive: true, force: true }).pipe(Effect.ignore);
      continue;
    }
    if (!isClaudePoolInstanceId(name) || name === CLAUDE_PRIMARY_INSTANCE_ID) continue;
    if (activeDirs.has(name) || configuredIds.has(name)) continue;
    yield* fs.remove(path.join(root, name), { recursive: true, force: true }).pipe(Effect.ignore);
  }
});

const JsonUnknown = Schema.fromJsonString(Schema.Unknown);
const decodeJsonUnknown = Schema.decodeUnknownOption(JsonUnknown);
const encodeJsonUnknown = Schema.encodeUnknownEffect(JsonUnknown);

class InvalidClaudeSettingsError extends Schema.TaggedError<InvalidClaudeSettingsError>()(
  "InvalidClaudeSettingsError",
  {
    settingsPath: Schema.String,
  },
) {}

const ensureAutoMemoryDisabled = Effect.fn("ContextAuth.ensureAutoMemoryDisabled")(function* (
  claudeConfigDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const settingsPath = path.join(claudeConfigDir, "settings.json");
  const fileExists = yield* fs.exists(settingsPath);
  const targetPath = fileExists ? yield* fs.realPath(settingsPath) : settingsPath;
  let parsed: Record<string, unknown> = {};
  if (fileExists) {
    const existing = yield* fs.readFileString(targetPath);
    if (existing.trim().length > 0) {
      const decoded = decodeJsonUnknown(existing);
      if (
        Option.isNone(decoded) ||
        decoded.value === null ||
        typeof decoded.value !== "object" ||
        Array.isArray(decoded.value)
      ) {
        return yield* new InvalidClaudeSettingsError({ settingsPath: targetPath });
      }
      parsed = decoded.value as Record<string, unknown>;
    }
  }
  if (parsed.autoMemoryEnabled !== false) {
    parsed = { ...parsed, autoMemoryEnabled: false };
    const encoded = yield* encodeJsonUnknown(parsed);
    const suffix = (yield* random.uuidV4()).replaceAll("-", "").slice(0, 8);
    const tmpPath = path.join(
      path.dirname(targetPath),
      `.${path.basename(targetPath)}.${process.pid}.${suffix}.tmp`,
    );
    yield* fs.writeFileString(tmpPath, `${encoded}\n`, { mode: 0o600, flag: "wx" }).pipe(
      Effect.andThen(fs.rename(tmpPath, targetPath)),
      Effect.onError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
    );
  }
});

/**
 * Starts a sign-in for an additional Claude account. Reuses `"claudeAgent"` when signed out;
 * otherwise stages `claude auth login --claudeai` in a new isolated directory kept out of routing until verified.
 */
export const startClaudeAddAccountFlow = Effect.fn("ContextAuth.startClaudeAddAccountFlow")(
  function* (): Effect.fn.Return<
    StartContextAuthResult,
    never,
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | ChildProcessSpawner.ChildProcessSpawner
    | ProviderAuthService.ProviderAuthService
    | ProviderRegistry.ProviderRegistry
    | ServerSettings.ServerSettingsService
  > {
    const primary = yield* signedIn(CLAUDE_PRIMARY_INSTANCE_ID);
    if (primary.probeOk && !primary.loggedIn) {
      return yield* startContextAuthFlow({
        instanceId: CLAUDE_PRIMARY_INSTANCE_ID,
        methodId: "claudeai",
      });
    }

    // Keep at most one active staging flow per VM, never interrupting one already committing.
    for (const prior of activeStagingFlows.values()) {
      if (prior.submitted) {
        return {
          ok: false,
          status: 409,
          errorCode: "in_progress",
          message: "Finishing another Claude sign-in. Try again in a moment.",
        };
      }
      yield* cleanupStagingFlow(prior, true);
    }
    yield* pruneAbandonedStagingDirs();

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const runtime = yield* resolveInstanceClaudeRuntime(CLAUDE_PRIMARY_INSTANCE_ID);
    const root = yield* claudeAccountsRootDir();
    const suffix = (yield* random.uuidV4()).replaceAll("-", "").slice(0, 8);
    const flowId = `${STAGING_FLOW_PREFIX}${(yield* random.uuidV4()).replaceAll("-", "").slice(0, 16)}`;
    const instanceId = ProviderInstanceId.make(`claudeAgent_${suffix}`);
    // Allocate the final CLAUDE_CONFIG_DIR path up front (never renamed) so macOS Keychain hashes
    // stay valid too, while keeping the instance out of `settings.json` until verified & deduplicated.
    const targetDir = path.join(root, instanceId);

    const prepared = yield* fs
      .makeDirectory(targetDir, { recursive: true, mode: 0o700 })
      .pipe(Effect.result);
    if (prepared._tag === "Failure") {
      return {
        ok: false,
        status: 500,
        errorCode: "failed",
        message: "Could not prepare Claude sign-in.",
      };
    }

    const platform = Option.getOrElse(
      yield* Effect.serviceOption(HostProcess.Platform),
      () => "linux" as NodeJS.Platform,
    );
    const flowScope = yield* Scope.make();
    const controller = yield* makeClaudeAuth({
      instanceId,
      credentialKey: targetDir,
      binaryPath: runtime.binaryPath,
      environment: buildClaudeCommandEnv(targetDir),
      onChanged: Effect.void,
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.HomeDirectory, runtime.homeDir),
      Scope.provide(flowScope),
    );

    const started = yield* controller
      .start(CONTEXT_AUTH_OWNER_SESSION_ID, undefined, "claudeai", undefined, "client")
      .pipe(Effect.result);
    if (started._tag === "Failure" || started.success.flowId === null) {
      yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
      yield* fs.remove(targetDir, { recursive: true, force: true }).pipe(Effect.ignore);
      return {
        ok: false,
        status: 400,
        errorCode: "failed",
        message:
          started._tag === "Failure" ? started.failure.message : "Could not start Claude sign-in.",
      };
    }

    const controllerFlowId = started.success.flowId;
    const ready = yield* controller.subscribe(CONTEXT_AUTH_OWNER_SESSION_ID).pipe(
      Stream.filter(
        (state) =>
          state.flowId === controllerFlowId &&
          ((state.phase === "waiting" && signInUrl(state) !== null) || isTerminalAuthState(state)),
      ),
      Stream.runHead,
      Effect.timeoutOption(AUTH_WAIT),
      Effect.map(Option.flatten),
      Effect.orElseSucceed(() => Option.none<ProviderAuthState>()),
    );
    if (Option.isNone(ready)) {
      yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
      yield* fs.remove(targetDir, { recursive: true, force: true }).pipe(Effect.ignore);
      return {
        ok: false,
        status: 504,
        errorCode: "failed",
        message: "The sign-in link did not appear in time. Start again.",
      };
    }

    const readyState = ready.value;
    const authorizationUrl = signInUrl(readyState);
    if (readyState.phase !== "waiting" || authorizationUrl === null) {
      yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
      yield* fs.remove(targetDir, { recursive: true, force: true }).pipe(Effect.ignore);
      return {
        ok: false,
        status: 400,
        errorCode: "failed",
        message: readyState.message ?? `Sign-in ended: ${readyState.phase}.`,
      };
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const expiresAtMs =
      readyState.expiresAt !== null
        ? DateTime.toEpochMillis(DateTime.makeUnsafe(readyState.expiresAt))
        : nowMs + STAGING_FLOW_TTL_MS;
    const ttlMs = Math.max(1000, expiresAtMs - nowMs);
    const expiryFiber = yield* Effect.sleep(`${ttlMs} millis`).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const current = activeStagingFlows.get(flowId);
          if (!current || current.submitted) return Effect.void;
          activeStagingFlows.delete(flowId);
          return Scope.close(current.scope, Exit.void).pipe(
            Effect.andThen(fs.remove(current.targetDir, { recursive: true, force: true })),
            Effect.ignore,
          );
        }),
      ),
      Effect.forkDetach,
    );
    const flow: StagingClaudeFlow = {
      flowId,
      controllerFlowId,
      instanceId,
      targetDir,
      scope: flowScope,
      controller,
      expiresAtMs,
      expiryFiber,
      submitted: false,
    };
    activeStagingFlows.set(flowId, flow);

    return {
      ok: true,
      instanceId: CLAUDE_PRIMARY_INSTANCE_ID,
      accountId: instanceId,
      flowId,
      authorizationUrl,
      acceptsCallback: acceptsAuthCallback(readyState),
      expiresInSeconds: Math.max(0, Math.round(ttlMs / 1000)),
    };
  },
);

/**
 * Completes a staged Claude add-account flow via `makeClaudeAuth`, verifies `claude auth status --json`,
 * rejects duplicates against existing connected Claude accounts, and commits into `settings.json`.
 */
export const completeClaudeAddAccountFlow = Effect.fn("ContextAuth.completeClaudeAddAccountFlow")(
  function* (input: {
    readonly flowId: string;
    readonly code: string;
  }): Effect.fn.Return<
    CompleteContextAuthResult,
    never,
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | ChildProcessSpawner.ChildProcessSpawner
    | ProviderRegistry.ProviderRegistry
    | ServerSettings.ServerSettingsService
  > {
    const nowMs = yield* Clock.currentTimeMillis;
    pruneRecentCompletions(nowMs);
    const cached = committedStagingFlows.get(input.flowId);
    if (cached) return cached.result;

    const flow = activeStagingFlows.get(input.flowId);
    if (!flow || flow.expiresAtMs <= nowMs) {
      if (flow) yield* cleanupStagingFlow(flow, true);
      return {
        ok: false,
        status: 410,
        errorCode: "expired",
        message: "That sign-in expired. Start again for a fresh link.",
      };
    }

    if (flow.submitted) {
      return {
        ok: false,
        status: 400,
        errorCode: "already_submitted",
        message: "A code was already sent. Start sign-in again to retry.",
      };
    }

    const submitted = yield* flow.controller
      .complete(CONTEXT_AUTH_OWNER_SESSION_ID, {
        flowId: flow.controllerFlowId,
        callbackUrl: input.code.trim(),
      })
      .pipe(Effect.result);
    if (submitted._tag === "Failure") {
      return classifyCompleteFailure(submitted.failure.message);
    }

    flow.submitted = true;
    // Cancel expiry immediately so a timer firing mid-exchange can never delete the directory.
    yield* Fiber.interrupt(flow.expiryFiber).pipe(Effect.ignore);

    const ended = yield* flow.controller.subscribe(CONTEXT_AUTH_OWNER_SESSION_ID).pipe(
      Stream.filter(
        (state) => state.flowId === flow.controllerFlowId && isTerminalAuthState(state),
      ),
      Stream.runHead,
      Effect.timeoutOption(AUTH_VERIFY_WAIT),
      Effect.map(Option.flatten),
      Effect.orElseSucceed(() => Option.none<ProviderAuthState>()),
    );
    if (Option.isNone(ended)) {
      yield* cleanupStagingFlow(flow, true);
      return {
        ok: false,
        status: 504,
        errorCode: "failed",
        message: "Sign-in did not finish in time. Start again.",
      };
    }
    // Close only the auth controller scope; keep `flow` in `activeStagingFlows` through verification
    // and settings commit so concurrent orphan pruning cannot delete its directory mid-commit.
    yield* Scope.close(flow.scope, Exit.void).pipe(Effect.ignore);

    if (ended.value.phase !== "succeeded") {
      yield* cleanupStagingFlow(flow, true);
      return {
        ok: false,
        status: 400,
        errorCode: "invalid_code",
        message:
          ended.value.message ??
          "That code didn't work. Check you copied all of it, or start again.",
      };
    }

    const runtime = yield* resolveInstanceClaudeRuntime(CLAUDE_PRIMARY_INSTANCE_ID);
    const verified = yield* probeClaudeDir({
      binaryPath: runtime.binaryPath,
      configDir: flow.targetDir,
      cwd: runtime.homeDir,
    });
    if (!verified.probeOk || !verified.loggedIn) {
      yield* cleanupStagingFlow(flow, true);
      return {
        ok: false,
        status: 400,
        errorCode: "invalid_code",
        message: "Claude did not report a signed-in account. Start sign-in again.",
      };
    }

    // Deduplicate against already-connected Claude accounts before committing.
    if (verified.email) {
      const existingSlots = yield* probeAllClaudeSlots();
      const duplicate = existingSlots.find(
        (slot) =>
          slot.loggedIn &&
          slot.email === verified.email &&
          (!verified.orgId || !slot.orgId || slot.orgId === verified.orgId),
      );
      if (duplicate) {
        yield* cleanupStagingFlow(flow, true);
        return {
          ok: false,
          status: 409,
          errorCode: "duplicate_account",
          message: `${verified.account ?? verified.email} is already connected. Sign in with a different Claude account.`,
        };
      }
    }

    const instanceId = flow.instanceId;
    const targetDir = flow.targetDir;

    const committed = yield* Effect.gen(function* () {
      yield* ensureAutoMemoryDisabled(targetDir);
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      yield* serverSettings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: verified.account ?? "Claude",
          enabled: true,
          config: {
            homePath: targetDir,
            ...(runtime.binaryPath !== "claude" ? { binaryPath: runtime.binaryPath } : {}),
          },
        },
      });
    }).pipe(Effect.result);

    if (committed._tag === "Failure") {
      yield* cleanupStagingFlow(flow, true);
      return {
        ok: false,
        status: 500,
        errorCode: "failed",
        message: "Could not save the connected Claude account. Try again.",
      };
    }
    // Now durably owned by `settings.json`, safe to release staging ownership.
    activeStagingFlows.delete(flow.flowId);

    // Wait briefly for `ProviderInstanceRegistryHydration` to materialize the new live instance.
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const providers: ReadonlyArray<ServerProvider> = yield* providerRegistry.getProviders;
      if (providers.some((candidate) => candidate.instanceId === instanceId)) break;
      yield* Effect.sleep("150 millis");
    }

    const fallback = Option.getOrUndefined(yield* Effect.serviceOption(ContextUsageFallback));
    if (fallback !== undefined) {
      yield* fallback.clearCooldowns(instanceId);
    }

    const family = yield* listClaudeAccounts();
    const result: CompleteContextAuthResult = {
      ok: true,
      loggedIn: true,
      account: verified.account,
      accountId: instanceId,
      accounts: family.accounts,
    };
    committedStagingFlows.set(input.flowId, {
      completedAtMs: yield* Clock.currentTimeMillis,
      result,
    });
    return result;
  },
);

export type DisconnectClaudeAccountResult =
  | {
      readonly ok: true;
      readonly connected: boolean;
      readonly account: string | null;
      readonly accounts: ReadonlyArray<ContextClaudeAccount>;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly errorCode: string;
      readonly message: string;
    };

/**
 * Signs out a single Claude account (`"claudeAgent"` or a pooled `"claudeAgent_*"` instance).
 * Primary `"claudeAgent"` stays registered (signed out); pooled instances are removed from
 * `settings.json` and their managed directory under `$T3CODE_HOME/userdata/providers/claude/`
 * is deleted.
 */
export const disconnectClaudeAccount = Effect.fn("ContextAuth.disconnectClaudeAccount")(function* (
  accountId: string,
): Effect.fn.Return<
  DisconnectClaudeAccountResult,
  never,
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | ProviderAuthService.ProviderAuthService
  | ProviderRegistry.ProviderRegistry
  | ServerSettings.ServerSettingsService
> {
  const knownIds = yield* listClaudeInstanceIds();
  if (!knownIds.includes(accountId)) {
    // Idempotent success for a pooled Claude account that was already removed from another device.
    if (isClaudePoolInstanceId(accountId)) {
      const family = yield* listClaudeAccounts();
      return {
        ok: true,
        connected: family.loggedIn,
        account: family.account,
        accounts: family.accounts,
      };
    }
    return {
      ok: false,
      status: 404,
      errorCode: "not_found",
      message: "That Claude account is not connected.",
    };
  }
  const instanceId = ProviderInstanceId.make(accountId);
  const runtime = yield* resolveInstanceClaudeRuntime(accountId);
  const providerAuth = yield* ProviderAuthService.ProviderAuthService;
  const logoutResult = yield* providerAuth.logout({ instanceId }).pipe(Effect.result);
  if (logoutResult._tag === "Failure" && accountId === CLAUDE_PRIMARY_INSTANCE_ID) {
    // Re-probe: if already logged out, treat disconnect as idempotent success.
    const probe = yield* signedIn(accountId);
    if (probe.probeOk && probe.loggedIn) {
      return {
        ok: false,
        status: 500,
        errorCode: "failed",
        message: "Could not sign out of Claude. Try again.",
      };
    }
  }

  const fallback = Option.getOrUndefined(yield* Effect.serviceOption(ContextUsageFallback));
  if (fallback !== undefined) {
    yield* fallback.clearCooldowns(instanceId);
  }

  if (accountId !== CLAUDE_PRIMARY_INSTANCE_ID) {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const removed = yield* serverSettings
      .updateProviderInstance({ operation: "remove", instanceId })
      .pipe(Effect.result);
    if (removed._tag === "Failure") {
      return {
        ok: false,
        status: 500,
        errorCode: "failed",
        message: "Could not remove that Claude account. Try again.",
      };
    }

    // Strictly confine directory deletion to direct children of `$T3CODE_HOME/userdata/providers/claude`.
    if (runtime.configDir) {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const root = path.resolve(yield* claudeAccountsRootDir());
      const resolvedDir = path.resolve(runtime.configDir);
      if (path.dirname(resolvedDir) === root && path.basename(resolvedDir) === accountId) {
        const dirRemoved = yield* fs
          .remove(resolvedDir, { recursive: true, force: true })
          .pipe(Effect.result);
        const stillExists = yield* fs.exists(resolvedDir).pipe(Effect.orElseSucceed(() => false));
        if (dirRemoved._tag === "Failure" && stillExists) {
          return {
            ok: false,
            status: 500,
            errorCode: "failed",
            message: "Could not remove the saved credentials for that Claude account. Try again.",
          };
        }
      }
    }

    // Wait briefly for `ProviderInstanceRegistryHydration` to drop the removed instance.
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const providers: ReadonlyArray<ServerProvider> = yield* providerRegistry.getProviders;
      if (!providers.some((candidate) => candidate.instanceId === instanceId)) break;
      yield* Effect.sleep("100 millis");
    }
  }

  const family = yield* listClaudeAccounts();
  return {
    ok: true,
    connected: family.loggedIn,
    account: family.account,
    accounts: family.accounts,
  };
});

/** The providers besides Claude that a person can sign out of; Counsel's included model never is. */
const DISCONNECTABLE_INSTANCE_IDS: ReadonlySet<string> = new Set(["codex", "antigravity"]);

export const isDisconnectableInstanceId = (instanceId: string): boolean =>
  DISCONNECTABLE_INSTANCE_IDS.has(instanceId);

/** Signs out ChatGPT or Gemini. The instance stays registered, ready to be connected again. */
export const disconnectProvider = Effect.fn("ContextAuth.disconnectProvider")(function* (
  id: string,
) {
  const instanceId = ProviderInstanceId.make(id);
  const providerAuth = yield* ProviderAuthService.ProviderAuthService;
  const logoutResult = yield* providerAuth.logout({ instanceId }).pipe(Effect.result);
  const probe = yield* signedIn(id);
  // A failed sign-out only passes when the provider is known to be signed out already.
  if (logoutResult._tag === "Failure" && (probe.loggedIn || !probe.probeOk)) {
    return { ok: false as const };
  }
  const fallback = Option.getOrUndefined(yield* Effect.serviceOption(ContextUsageFallback));
  if (fallback !== undefined) yield* fallback.clearCooldowns(instanceId);
  return { ok: true as const };
});

export const listPendingContextAuth = Effect.fn("ContextAuth.listPending")(function* () {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const providerAuth = yield* ProviderAuthService.ProviderAuthService;
  const states = yield* Effect.forEach(
    providers,
    (provider) =>
      currentAuthState(providerAuth, provider.instanceId).pipe(
        Effect.map((state) => ({ instanceId: provider.instanceId, state })),
      ),
    { concurrency: "unbounded" },
  );
  const pending: Array<PendingContextAuthFlow> = [];
  for (const { instanceId, state } of states) {
    if (Option.isNone(state)) continue;
    const value = state.value;
    if (value.flowId === null || value.phase !== "waiting") continue;
    const userCode =
      value.interaction?.type === "deviceCode" ? value.interaction.userCode : undefined;
    pending.push({
      instanceId,
      flowId: value.flowId,
      acceptsCallback: acceptsAuthCallback(value),
      ...(userCode === undefined ? {} : { userCode }),
      expiresAt: value.expiresAt,
    });
  }
  pruneRecentCompletions(yield* Clock.currentTimeMillis);
  const recentCompletions: Array<CompletedContextAuthFlow> = recentlyCompletedFlows.map(
    ({ instanceId, flowId, completedAtMs }) => ({
      instanceId,
      flowId,
      completedAt: DateTime.formatIso(DateTime.makeUnsafe(completedAtMs)),
    }),
  );
  return { pending, recentCompletions };
});
