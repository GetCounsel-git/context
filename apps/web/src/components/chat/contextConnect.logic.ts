/** What setup shows in Context's main chat: the sign-in, the apps to connect, and learning. */
import {
  isProviderCheckPending,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  shellRuntime,
  threadRunStatusIsActive,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type {
  ContextConnectorService,
  ContextConnectorsResult,
  ContextConnectorStatus,
} from "@t3tools/contracts/contextConnectors";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CONTEXT_SETUP_APPS } from "@t3tools/shared/contextConnectorPages";
import {
  CONTEXT_COORDINATOR_MODELS,
  CONTEXT_WORKER_MODELS,
} from "@t3tools/shared/contextCoordinatorModels";
import { desktopMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { getOnboardingProviderState } from "../../onboarding/providerReadiness.logic";
import { DEV_REPLAY_INSTANCE_ID } from "../../onboarding/welcomePage.logic";

export type SetupStep = "sign_in" | "apps" | "default_models" | "learn";

/** Only what the user chose. Everything else is read from the account and the thread. */
export const ContextSetupProgress = Schema.Struct({
  /**
   * Where setup is. `new` shows it to a chat nobody has used yet, and `sign_in` shows only that step,
   * for a chat whose provider was signed out.
   */
  at: Schema.Literals(["new", "sign_in", "apps", "default_models", "learn", "done"]),
  /** The provider picked to run the main chat, until it does. Its setup can lead to Settings. */
  picked: Schema.optionalKey(Schema.String),
  /** The one-line note that email isn't connected was closed. */
  reminderHidden: Schema.Boolean,
  /** The attempt at learning whose failure was put off. */
  learningPutOffAttempt: Schema.optionalKey(Schema.Int),
});
export type ContextSetupProgress = typeof ContextSetupProgress.Type;

export const NEW_SETUP_PROGRESS: ContextSetupProgress = { at: "new", reminderHidden: false };

/** An API key or another cloud can be ready without reporting a sign-in. */
export const isProviderUsable = (provider: ServerProvider) =>
  provider.enabled &&
  (provider.auth.status === "authenticated" || getOnboardingProviderState(provider) === "ready");

export interface SetupProvider {
  readonly provider: ServerProvider;
  readonly name: string;
  /** Whose apps it can use, or null for a provider that has none. */
  readonly service: ContextConnectorService | null;
  /** Claude, ChatGPT and Antigravity come first. */
  readonly main: boolean;
}

/** Named after the account people sign in with. The rest go by their own name. */
const MAIN_PROVIDERS: ReadonlyArray<{
  readonly driver: string;
  readonly name?: string;
  readonly service: ContextConnectorService | null;
}> = [
  { driver: "claudeAgent", name: "Claude", service: "claude" },
  { driver: "codex", name: "ChatGPT", service: "chatgpt" },
  { driver: "antigravity", service: null },
];

/**
 * What the main chat can run on: one instance of each main provider, then every other provider by
 * name. A main provider with several accounts shows a usable one, the chat's own if it can.
 */
export const setupProviders = (
  providers: ReadonlyArray<ServerProvider>,
  policy: ManagedPolicySummary | undefined,
  current: string | null,
): ReadonlyArray<SetupProvider> => {
  const allowed = providers.filter(
    ({ driver, instanceId }) =>
      isManagedDriverAllowed(policy, driver) && instanceId !== DEV_REPLAY_INSTANCE_ID,
  );
  const main = MAIN_PROVIDERS.flatMap(({ driver, name, service }) => {
    const rank = (candidate: ServerProvider) =>
      (isProviderUsable(candidate) ? 4 : 0) +
      (candidate.instanceId === current ? 2 : 0) +
      (candidate.instanceId === driver ? 1 : 0);
    const [provider] = allowed
      .filter((candidate) => candidate.driver === driver)
      .toSorted((a, b) => rank(b) - rank(a));
    return provider === undefined
      ? []
      : [
          {
            provider,
            name: name ?? resolveProviderInstanceDisplayName(provider),
            service,
            main: true,
          },
        ];
  });
  const others = allowed
    .filter((provider) => MAIN_PROVIDERS.every(({ driver }) => driver !== provider.driver))
    .map((provider) => ({
      provider,
      name: resolveProviderInstanceDisplayName(provider),
      service: null,
      main: false,
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  return [...main, ...others];
};

/**
 * The option the main chat runs on. A Claude chat moves between Claude accounts by itself, so any
 * of them counts. It never moves to another provider without being asked.
 */
export const mainChatOption = (options: ReadonlyArray<SetupProvider>, current: string | null) =>
  options.find(({ provider }) => provider.instanceId === current) ??
  (current !== null && /^claudeAgent(_|$)/u.test(current)
    ? options.find(({ service }) => service === "claude")
    : undefined);

/**
 * Whether the main chat needs a sign-in first. `checking` is a first status still on its way, so
 * nobody who is signed in sees the sign-in flash by.
 */
export function mainChatSignIn(
  options: ReadonlyArray<SetupProvider>,
  current: string | null,
): "needed" | "checking" | "ready" {
  if (options.length === 0) return "ready";
  if (current === null) return "checking";
  const provider = mainChatOption(options, current)?.provider;
  if (provider === undefined) return "needed";
  if (isProviderUsable(provider)) return "ready";
  return isProviderCheckPending(provider) ? "checking" : "needed";
}

/**
 * The model from `presets` for this provider, or its own default when the account doesn't have that
 * one. Null if it has none to offer.
 */
export function presetModelSelection(
  { instanceId, driver, models }: ServerProvider,
  presets: ReadonlyArray<ModelSelection>,
): ModelSelection | null {
  const current = models.filter((model) => model.isLegacy !== true);
  const catalog = current.length > 0 ? current : models;
  // The default account of each of these goes by the name of its provider.
  const defaultId: string = driver;
  const preset = presets.find((entry) => entry.instanceId === defaultId);
  const entry =
    catalog.find((model) => model.slug === preset?.model) ??
    catalog.find((model) => model.isDefault) ??
    catalog[0];
  const model = entry?.slug ?? preset?.model ?? DEFAULT_MODEL_BY_PROVIDER[driver];
  if (model === undefined) return null;
  return model === preset?.model ? { ...preset, instanceId } : { instanceId, model };
}

export interface ContextModelRecommendation {
  readonly option: SetupProvider;
  readonly coordinator: ModelSelection;
  readonly worker: ModelSelection;
}

/** What to run on, from the first signed-in provider: Claude, then ChatGPT, then Antigravity. */
export function recommendContextModels(
  options: ReadonlyArray<SetupProvider>,
): ContextModelRecommendation | null {
  for (const option of options) {
    if (!isProviderUsable(option.provider)) continue;
    const coordinator = presetModelSelection(option.provider, CONTEXT_COORDINATOR_MODELS);
    const worker = presetModelSelection(option.provider, CONTEXT_WORKER_MODELS);
    if (coordinator !== null && worker !== null) return { option, coordinator, worker };
  }
  return null;
}

export type ContextConnectApp =
  | "gmail"
  | "outlook"
  | "google_calendar"
  | "outlook_calendar"
  | "slack"
  | "teams";

/** An app's connector and page on the account that was checked, if that service has it. */
export const setupApp = (
  { service = "claude" }: ContextConnectorsResult,
  app: ContextConnectApp,
): { readonly connector: string; readonly page: string } | undefined => {
  const apps: Partial<Record<ContextConnectApp, { connector: string; page: string }>> =
    CONTEXT_SETUP_APPS[service];
  return apps[app];
};

/** An account lists only connectors that were added, so one it doesn't name isn't connected. */
export const connectorStatus = (
  result: ContextConnectorsResult | null,
  connector: string,
): ContextConnectorStatus =>
  result?.state === "listed"
    ? (result.listed?.find((row) => row.name === connector)?.status ?? "not_connected")
    : "unknown";

export const appStatus = (result: ContextConnectorsResult, app: ContextConnectApp) => {
  const known = setupApp(result, app);
  return known === undefined ? "unknown" : connectorStatus(result, known.connector);
};

const SETUP_APPS: ReadonlyArray<ContextConnectApp> = [
  "gmail",
  "outlook",
  "google_calendar",
  "outlook_calendar",
  "slack",
  "teams",
];

export const connectedApps = (result: ContextConnectorsResult): ReadonlyArray<ContextConnectApp> =>
  SETUP_APPS.filter((app) => appStatus(result, app) === "connected");

/** The apps to list. Where Outlook's calendar connects on its own, it is listed once Outlook is. */
export const offeredApps = (result: ContextConnectorsResult): ReadonlyArray<ContextConnectApp> =>
  SETUP_APPS.filter(
    (app) =>
      setupApp(result, app) !== undefined &&
      (app !== "outlook_calendar" ||
        appStatus(result, app) === "connected" ||
        appStatus(result, "outlook") === "connected"),
  );

/** Email is known not to be connected, rather than the check having failed. */
export const isMailMissing = (result: ContextConnectorsResult | null) =>
  result?.state === "empty" ||
  (result?.state === "listed" &&
    (["gmail", "outlook"] as const).every((app) => appStatus(result, app) === "not_connected"));

/**
 * How to recognize the checked account in the browser. One email can hold a personal and a team
 * account, so the organization is named too, unless it is the default one named after the email.
 */
export function connectAccountLabel({ account }: ContextConnectorsResult): string | null {
  const email = account?.email || null;
  const organization = account?.organization || null;
  if (email === null || organization === null) return email ?? organization;
  return organization.startsWith(email) ? email : `${email} (${organization})`;
}

const LEARNING_MESSAGE_ID = "context-get-to-know";
/** A run that hit a limit can still move to another provider, and a report can still be on its way. */
const LEARNING_GRACE_MS = 15_000;

export type LearningFailureReason = "usage_limit" | "stopped" | "error";

export type LearningStatus =
  | { readonly state: "not_started" }
  | {
      readonly state: "working" | "finished";
      readonly attempt: number;
    }
  | {
      readonly state: "failed";
      readonly attempt: number;
      readonly reason: LearningFailureReason;
      /** Until then, in epoch milliseconds, the work may still carry on by itself. */
      readonly settlesAt: number | null;
    };

const learningAttempt = (messageId: string): number | null => {
  if (messageId === LEARNING_MESSAGE_ID) return 1;
  if (!messageId.startsWith(`${LEARNING_MESSAGE_ID}:`)) return null;
  const attempt = Number(messageId.slice(LEARNING_MESSAGE_ID.length + 1));
  return Number.isInteger(attempt) ? attempt : null;
};

/** Learning was asked for before, however it went. */
export const hasLearned = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.some((run) => learningAttempt(run.userMessageId) !== null);

const wasStopped = (status: string) =>
  status === "interrupted" || status === "cancelled" || status === "rolled_back";

/**
 * Where the latest attempt at learning stands, read from the main chat. An attempt is its first
 * run, every run that carried it on, the workers they started, and the runs those workers' results
 * came back to. It finished only if a result came back and the user was told about it.
 */
export function deriveLearningStatus({
  runs,
  visibleTurnItems,
  workerShells,
  workerTasks,
}: {
  runs: ReadonlyArray<OrchestrationV2Run>;
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  workerShells: ReadonlyArray<OrchestrationV2ThreadShell>;
  workerTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
}): LearningStatus {
  const attempts = runs.flatMap((run) => learningAttempt(run.userMessageId) ?? []);
  if (attempts.length === 0) return { state: "not_started" };
  const attempt = Math.max(...attempts);

  const items = visibleTurnItems.map((row) => row.item);
  const chain = new Set<string>();
  /** The runs a worker's result came back to, and those that carried them on. */
  const reporting = new Set<string>();
  const workers = new Map<string, Extract<(typeof items)[number], { type: "subagent" }>>();
  const workerThreads = new Set<string>();
  const wakeMessages = new Set<string>();
  // A result can join a turn the user started, whose own workers are not part of this.
  const usersRuns = new Set<string>();
  for (const item of items) {
    if (item.type === "user_message" && item.createdBy === "user" && item.runId !== null) {
      usersRuns.add(item.runId);
    }
  }
  const add = (set: Set<string>, id: string) => {
    if (set.has(id)) return false;
    set.add(id);
    return true;
  };
  // Each pass can find a run that leads to more workers, whose results lead to more runs.
  for (let grew = true; grew;) {
    grew = false;
    for (const run of runs) {
      const source =
        run.manualContinuationOfRunId ??
        run.restartContinuationOfRunId ??
        run.usageLimitContinuationOfRunId;
      const woken = wakeMessages.has(run.userMessageId);
      if (
        learningAttempt(run.userMessageId) === attempt ||
        woken ||
        (source != null && chain.has(source))
      ) {
        grew = add(chain, run.id) || grew;
      }
      if (woken || (source != null && reporting.has(source))) {
        grew = add(reporting, run.id) || grew;
      }
      const delivery = chain.has(run.id) ? run.delegatedCompletion?.delivery : null;
      if (delivery) grew = add(wakeMessages, delivery.messageId) || grew;
    }
    for (const item of items) {
      const { runId } = item;
      if (runId === null) continue;
      if (item.type === "subagent") {
        if (!chain.has(runId) || usersRuns.has(runId) || workers.has(item.subagentId)) continue;
        workers.set(item.subagentId, item);
        if (item.childThreadId !== null) workerThreads.add(item.childThreadId);
        grew = true;
      } else if (
        (item.type === "notification" &&
          ((item.source.kind === "delegated_task" &&
            item.source.taskIds.some((id) => workers.has(id))) ||
            ((item.source.kind === "delegated_task" || item.source.kind === "subagent") &&
              item.source.childThreadId !== undefined &&
              workerThreads.has(item.source.childThreadId)))) ||
        (item.type === "user_message" &&
          item.senderThreadId !== undefined &&
          workerThreads.has(item.senderThreadId))
      ) {
        grew = add(chain, runId) || grew;
        grew = add(reporting, runId) || grew;
      }
    }
  }

  const chainRuns = runs.filter((run) => chain.has(run.id));
  const completedRuns = new Set<string>(
    chainRuns.filter((run) => run.status === "completed").map((run) => run.id),
  );
  let told = false;
  for (const item of items) {
    if (item.type !== "dynamic_tool" || item.status !== "completed" || item.runId === null)
      continue;
    if (!chain.has(item.runId) || desktopMessageFromToolItem(item) === undefined) continue;
    if (reporting.has(item.runId) && completedRuns.has(item.runId)) told = true;
  }
  const shells = workerShells.filter((shell) => workerThreads.has(shell.id));
  const finishedWorker =
    [...workers.values()].some((worker) => worker.status === "completed") ||
    shells.some((shell) => shell.status === "completed");
  const delivered = told && finishedWorker;

  const active =
    chainRuns.some(
      (run) =>
        threadRunStatusIsActive(run.status) ||
        // Pending only until the wake run for `delivery.messageId` appears in `runs`.
        (run.delegatedCompletion?.disposition === "open" &&
          run.delegatedCompletion.delivery !== null &&
          !runs.some(
            (other) => other.userMessageId === run.delegatedCompletion?.delivery?.messageId,
          )),
    ) ||
    [...workers.values()].some((worker) => isOrchestrationV2WorkActive(worker.status)) ||
    workerTasks.some(
      (task) =>
        task.kind === "subagent" &&
        ((task.runId !== undefined && chain.has(task.runId) && !usersRuns.has(task.runId)) ||
          (task.childThreadId !== undefined && workerThreads.has(task.childThreadId))),
    ) ||
    // A worker the user writes to after its report is not learning again.
    (!delivered && shells.some((shell) => threadRuntimeIsActive(shellRuntime(shell))));
  if (active) return { state: "working", attempt };
  if (delivered) return { state: "finished", attempt };

  const lastRun = chainRuns.reduce((last, run) => (run.ordinal > last.ordinal ? run : last));
  // An attempt that is further back than the loaded history, or whose workers are folded out of it,
  // can't show that it reported.
  const loaded =
    items.some(
      (item) => item.type === "user_message" && learningAttempt(item.messageId) === attempt,
    ) &&
    !items.some(
      (item) =>
        item.runId !== null && chain.has(item.runId) && item.deferredWork?.deferredTurn === true,
    );
  if (!loaded && lastRun.status === "completed") {
    return { state: "finished", attempt };
  }

  const hitLimit =
    items.some(
      (item) =>
        item.type === "error" &&
        item.runId !== null &&
        chain.has(item.runId) &&
        // One that carried on elsewhere is behind it.
        (item.runId === lastRun.id || workers.size === 0) &&
        item.failure.class === "usage_limit",
    ) || shells.some((shell) => shell.lastErrorClass === "usage_limit");
  const stopped =
    wasStopped(lastRun.status) ||
    (!finishedWorker && [...workers.values()].some((worker) => wasStopped(worker.status)));
  const reason = hitLimit ? "usage_limit" : stopped ? "stopped" : "error";
  const settledAt = Math.max(
    ...chainRuns.map((run) => (run.completedAt ? DateTime.toEpochMillis(run.completedAt) : 0)),
    ...[...workers.values()].map((worker) => DateTime.toEpochMillis(worker.updatedAt)),
  );
  return {
    state: "failed",
    attempt,
    reason,
    settlesAt: reason === "stopped" || settledAt === 0 ? null : settledAt + LEARNING_GRACE_MS,
  };
}
