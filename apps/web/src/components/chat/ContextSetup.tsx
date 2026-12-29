/**
 * Setup for Context's main chat: its own screens in place of the chat, one step at a time. Sign in to
 * a provider, connect the apps work lives in, choose the models, then let Context learn how they
 * work. Every step can be skipped or continued as it is, and what is still missing is one quiet line
 * in the chat. All of it is only drawn here: it costs no usage, and the model never sees it.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { ContextConnectorsResult } from "@t3tools/contracts/contextConnectors";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { managedInstanceLocks } from "@t3tools/client-runtime/provider-instance-settings";
import { CONTEXT_COORDINATOR_MODELS } from "@t3tools/shared/contextCoordinatorModels";
import { isWebUrl } from "@t3tools/shared/url";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import {
  readEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  agentSetupSteps,
  isAuthRunning,
  isInstallRunning,
  NO_SETUP_MARKS,
  ownInstallState,
  setUpInstance,
  welcomeSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useQuietThreadShellSelector } from "../../state/entities";
import { useManagedPolicy } from "../../state/managedPolicy";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useDefaultModelsPage } from "../onboarding/ContextDefaultModels";
import { CodeForm, useWelcomeSetup, type WelcomeSetup } from "../onboarding/WelcomeAgentSetup";
import { ProviderAuthCredentialsForm } from "../settings/ProviderAuthenticationSection";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  APPS,
  AppRow,
  ChoiceRow,
  type ConnectorCheck,
  DoneMark,
  GRAY_RINGS,
  openInBrowser,
  SERVICE_NAMES,
  useConnectorCheck,
  useConnectProblem,
  useOpenConnector,
  useRecheckOnFocus,
} from "./ContextConnectChat";
import {
  appStatus,
  connectedApps,
  type ContextConnectApp,
  ContextSetupProgress,
  deriveLearningStatus,
  hasLearned,
  isMailMissing,
  isProviderUsable,
  type LearningFailureReason,
  type LearningStatus,
  mainChatOption,
  mainChatSignIn,
  NEW_SETUP_PROGRESS,
  offeredApps,
  presetModelSelection,
  setupApp,
  type SetupProvider,
  setupProviders,
  type SetupStep,
} from "./contextConnect.logic";
import { releaseMainChatPick, useSaveContextModels } from "./contextModels";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

const QUIET = { reportFailure: false, reportDefect: false } as const;

const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

const STEPS: ReadonlyArray<SetupStep> = ["sign_in", "apps", "default_models", "learn"];

/** So the keyboard and screen readers follow from one screen to the next. */
const focusOnMount = (heading: HTMLElement | null) => heading?.focus({ preventScroll: true });

/**
 * One screen of setup: how far along it is, what it asks for, and the ways on from it. The buttons
 * keep their place from screen to screen, whatever is above them.
 */
function SetupScreen({
  icon,
  title,
  line,
  onBack,
  onSkip,
  next,
  children,
}: {
  icon?: ReactNode;
  title: string;
  line?: ReactNode;
  onBack?: (() => void) | undefined;
  onSkip?: (() => void) | undefined;
  /** The one filled button. */
  next?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <>
      <header>
        <h1
          key={title}
          ref={focusOnMount}
          tabIndex={-1}
          className="flex items-center gap-2 text-lg font-semibold tracking-tight outline-none"
        >
          {icon}
          {title}
        </h1>
        {line ? <p className="mt-0.5 text-pretty text-muted-foreground">{line}</p> : null}
      </header>
      <div className="mt-5 min-h-32">{children}</div>
      <footer className="mt-6 -ms-2.5 flex items-center gap-1">
        {onBack ? (
          <Button size="sm-pill" variant="ghost-muted" onClick={onBack}>
            <T>Back</T>
          </Button>
        ) : null}
        <div className="flex-1" />
        {onSkip ? (
          <Button size="sm-pill" variant="ghost-muted" onClick={onSkip}>
            <T>Skip</T>
          </Button>
        ) : null}
        {next}
      </footer>
    </>
  );
}

function SetupProgressBar({ step }: { step: SetupStep }) {
  const gt = useGT();
  const current = STEPS.indexOf(step);
  return (
    <div className="mb-6 flex gap-1">
      <span className="sr-only">
        {gt`Step ${{ step: current + 1 }} of ${{ total: STEPS.length }}`}
      </span>
      {STEPS.map((each, index) => (
        <span
          key={each}
          aria-hidden
          className={cn("h-0.5 w-6 rounded-full", index <= current ? "bg-foreground" : "bg-border")}
        />
      ))}
    </div>
  );
}

const LIST = "divide-y divide-border/60";
const LIST_ROW = "py-2.5";

function BusyLine({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-muted-foreground" role="status">
      <Spinner size="xs" tone="muted" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

function SettingsButton({
  environmentId,
  instanceId,
  primary = false,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
  primary?: boolean;
}) {
  return (
    <Button
      size="sm-pill"
      variant={primary ? "inverse" : "glass-outline"}
      render={<Link to="/settings/providers" search={{ environmentId, instanceId }} />}
    >
      <T>Open Settings</T>
    </Button>
  );
}

/**
 * The sign-in the user picked, from getting the provider ready to the last code. It opens the
 * browser by itself, since the click that picked the provider asked for exactly that.
 */
function SignInPanel({
  environmentId,
  option,
  preparing,
  canSignIn,
  setup,
  onSkip,
}: {
  environmentId: EnvironmentId;
  option: SetupProvider;
  /** Not on or installed yet, or its status is still being read. */
  preparing: boolean;
  canSignIn: boolean;
  setup: WelcomeSetup;
  onSkip: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { service, provider, name } = option;
  const { instanceId } = provider;
  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(
    provider.setup?.canInstall ? serverEnvironment.providerInstallState(target) : null,
    m,
  );
  const authQuery = useEnvironmentQuery(
    provider.setup?.canAuthenticate ? serverEnvironment.providerAuthState(target) : null,
    m,
  );
  const auth = authQuery.data;
  const flowId = auth?.flowId ?? null;
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, QUIET);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, QUIET);
  const [sending, setSending] = useState(false);
  const [rejected, setRejected] = useState(false);
  const [unopenedUrl, setUnopenedUrl] = useState<string | null>(null);
  const [othersShown, setOthersShown] = useState(false);
  const { copyToClipboard: copyLink, isCopied: linkCopied } = useCopyToClipboard();
  const { copyToClipboard: copyCode, isCopied: codeCopied } = useCopyToClipboard({
    target: {
      target: "sign-in code",
      unavailableMessage: msg("Clipboard API is unavailable while copying the sign-in code."),
      failureMessage: msg("Failed to copy the sign-in code to the clipboard."),
    },
  });

  const canStart = !preparing && authQuery.isSuccess && !isAuthRunning(auth);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the server's sign-in once the provider is ready for it, which can be minutes after the click when it has to be installed
  useEffect(() => {
    if (canStart) setup.beginSignIn(provider);
  }, [canStart, setup, provider]);

  const send = async (command: () => Promise<{ readonly _tag: "Success" | "Failure" }>) => {
    setSending(true);
    setRejected(false);
    const result = await command();
    setSending(false);
    setRejected(result._tag === "Failure");
    return result._tag === "Success";
  };
  const interaction = isAuthRunning(auth) ? (auth?.interaction ?? null) : null;
  const openPage = (url: string) => {
    setUnopenedUrl(null);
    (isWebUrl(url) ? openInBrowser(url) : Promise.reject(new Error("Not a web address."))).catch(
      () => setUnopenedUrl(url),
    );
    if (interaction?.type === "browser" && interaction.requiresConsent && flowId !== null) {
      void send(() =>
        respond({
          environmentId,
          input: {
            instanceId,
            flowId,
            interactionId: interaction.id,
            response: { type: "browser", action: "accept" },
          },
        }),
      );
    }
  };

  const steps = agentSetupSteps({
    phase: "signIn",
    auth,
    marks: NO_SETUP_MARKS,
    canAuthenticate: true,
  }).steps;
  const page = steps.find((step) => step.kind === "openPage");
  const pasteCode = steps.find((step) => step.kind === "pasteCode");
  const credentials = steps.find((step) => step.kind === "credentials");
  const deviceCode = interaction?.type === "deviceCode" ? interaction : null;

  const pageUrl = page?.url ?? null;
  const openedFlowRef = useRef<string | null>(null);
  const openFlowPage = useEffectEvent(openPage);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sign-in page's address arrives from the server after the click, so the browser can only open then, once for each sign-in
  useEffect(() => {
    if (pageUrl === null || flowId === null || openedFlowRef.current === flowId) return;
    openedFlowRef.current = flowId;
    openFlowPage(pageUrl);
  }, [pageUrl, flowId]);

  const started = setup.installs.get(instanceId);
  const install = started === undefined ? null : ownInstallState(started, installQuery.data);
  const starting = setup.startingSignIn.has(instanceId);
  const failed = auth?.phase === "failed" || setup.signInErrors.has(instanceId);
  const disabled = !canSignIn || sending;

  const method = setup.methods.get(instanceId) ?? auth?.methods?.[0]?.id ?? null;
  const others = preparing ? [] : (auth?.methods ?? []).filter(({ id }) => id !== method);
  const retry = (onClick: () => void) => (
    <Button size="sm-pill" variant="inverse" disabled={disabled} onClick={onClick}>
      <T>Try again</T>
    </Button>
  );

  const body = (() => {
    if (preparing) {
      const total = isInstallRunning(install) ? (install?.totalBytes ?? null) : null;
      if (total !== null && total > 0) {
        const percent = Math.min(100, Math.round(((install?.downloadedBytes ?? 0) / total) * 100));
        return (
          <>
            <BusyLine>{gt`Getting ${{ name }} ready, ${{ percent }}%`}</BusyLine>
            <div
              className="h-1 w-64 max-w-full overflow-hidden rounded-full bg-foreground/10"
              aria-hidden
            >
              <div className="h-full rounded-full bg-foreground" style={{ width: `${percent}%` }} />
            </div>
          </>
        );
      }
      if (!setup.preparing.has(instanceId)) {
        return (
          <>
            <p role="alert">{gt`${{ name }} couldn't be set up on this computer.`}</p>
            <div className="flex flex-wrap items-center gap-2">
              {retry(() => setup.retryInstall(instanceId))}
              <SettingsButton environmentId={environmentId} instanceId={instanceId} />
            </div>
          </>
        );
      }
      return <BusyLine>{gt`Getting ${{ name }} ready…`}</BusyLine>;
    }
    if (auth === null && authQuery.error !== null) {
      return (
        <>
          <p role="alert">
            <T>The sign-in couldn't be loaded.</T>
          </p>
          <div>{retry(authQuery.refresh)}</div>
        </>
      );
    }
    if (!isAuthRunning(auth)) {
      if (auth?.phase === "succeeded" && !starting) {
        return (
          <BusyLine>
            <T>Checking your sign-in…</T>
          </BusyLine>
        );
      }
      if (starting || (!failed && auth?.phase !== "cancelled")) {
        return <BusyLine>{gt`Opening the ${{ name }} sign-in…`}</BusyLine>;
      }
      return (
        <>
          <p role={failed ? "alert" : "status"}>
            {failed
              ? gt`The ${{ name }} sign-in didn't finish.`
              : gt`The ${{ name }} sign-in was stopped.`}
          </p>
          <div>{retry(() => setup.restartSignIn(provider))}</div>
        </>
      );
    }
    if (interaction?.type === "terminal") {
      return (
        <>
          <p>
            <T>This sign-in has to be finished in Settings.</T>
          </p>
          <div>
            <SettingsButton environmentId={environmentId} instanceId={instanceId} />
          </div>
        </>
      );
    }
    if (deviceCode !== null) {
      return (
        <>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <code className="font-mono text-2xl tracking-widest select-all">
              {deviceCode.userCode}
            </code>
            <Button
              size="sm-pill"
              variant="inverse"
              disabled={disabled}
              onClick={() => {
                copyCode(deviceCode.userCode, undefined);
                openPage(deviceCode.url);
              }}
            >
              {codeCopied ? <CheckIcon /> : <CopyIcon />}
              {gt`Copy code and open ${{ name }}`}
            </Button>
          </div>
          {service === "chatgpt" ? (
            <p className="text-xs text-muted-foreground">
              <T>First time? Turn on device code sign-in in ChatGPT security settings.</T>
            </p>
          ) : null}
        </>
      );
    }
    if (page === undefined && credentials === undefined) {
      return (
        <BusyLine>
          {auth?.phase === "verifying"
            ? gt`Checking your sign-in…`
            : gt`Opening the ${{ name }} sign-in…`}
        </BusyLine>
      );
    }
    const via = pasteCode?.via;
    const respondWith = (interactionId: string, values: Record<string, string>) =>
      flowId === null
        ? Promise.resolve(false)
        : send(() =>
            respond({
              environmentId,
              input: {
                instanceId,
                flowId,
                interactionId,
                response: { type: "credentials", values },
              },
            }),
          );
    const form =
      via?.type === "respond"
        ? via
        : credentials === undefined
          ? null
          : { interactionId: credentials.interactionId, fields: credentials.fields };
    return (
      <>
        {page !== undefined && pasteCode === undefined ? (
          <BusyLine>
            <T>Finish in your browser.</T>
          </BusyLine>
        ) : null}
        {via?.type === "complete" ? (
          <CodeForm
            placeholder={gt`Code from the sign-in page`}
            pill
            disabled={disabled || auth?.phase === "verifying"}
            onSubmit={(code) =>
              flowId === null
                ? Promise.resolve(false)
                : send(() =>
                    complete({ environmentId, input: { instanceId, flowId, callbackUrl: code } }),
                  )
            }
          />
        ) : null}
        {form === null ? null : (
          <ProviderAuthCredentialsForm
            key={form.interactionId}
            fields={form.fields}
            disabled={disabled}
            submitLabel={gt`Finish`}
            pill
            onSubmit={(values) => respondWith(form.interactionId, values)}
          />
        )}
      </>
    );
  })();

  // The page is only worth opening again while its sign-in waits, which is when a step has it.
  const reopen = !preparing && deviceCode === null ? pageUrl : null;
  const cancel = () => setup.cancel(instanceId);
  return (
    <SetupScreen
      icon={<ProviderIcon option={option} />}
      title={gt`Sign in to ${{ name }}`}
      line={
        preparing
          ? null
          : deviceCode !== null
            ? gt`Enter this code on the ${{ name }} page.`
            : page !== undefined && pasteCode !== undefined
              ? gt`Finish in your browser, then paste the code here.`
              : null
      }
      onBack={cancel}
      onSkip={() => {
        cancel();
        onSkip();
      }}
    >
      <div className="flex flex-col items-start gap-3">
        {body}
        {rejected ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            <T>That didn't work. Check it and try again.</T>
          </p>
        ) : null}
        {unopenedUrl !== null ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            <T>Your browser didn't open. Copy the link and open it yourself.</T>{" "}
            <InlineButton tone="default" onClick={() => copyLink(unopenedUrl, undefined)}>
              {linkCopied ? gt`Copied` : gt`Copy link`}
            </InlineButton>
          </p>
        ) : null}
        {reopen === null && others.length === 0 ? null : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            {reopen === null ? null : (
              <>
                <InlineButton tone="muted" onClick={() => openPage(reopen)}>
                  <T>Open the page again</T>
                </InlineButton>
                <InlineButton tone="muted" onClick={() => copyLink(reopen, undefined)}>
                  {linkCopied ? gt`Copied` : gt`Copy link`}
                </InlineButton>
              </>
            )}
            {others.length === 0 || othersShown ? null : (
              <InlineButton tone="muted" aria-expanded={false} onClick={() => setOthersShown(true)}>
                <T>Other ways to sign in</T>
              </InlineButton>
            )}
          </div>
        )}
        {others.length > 0 && othersShown ? (
          <div className="flex flex-wrap items-center gap-2">
            {others.map(({ id, name: methodName }) => (
              <Button
                key={id}
                size="xs-pill"
                variant="glass-outline"
                disabled={disabled}
                onClick={() => {
                  setOthersShown(false);
                  setRejected(false);
                  setup.switchMethod(provider, id);
                }}
              >
                {methodName}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
    </SetupScreen>
  );
}

function ProviderIcon({ option, small }: { option: SetupProvider; small?: boolean }) {
  return (
    <ProviderInstanceIcon
      driverKind={option.provider.driver}
      displayName={option.name}
      iconClassName={small ? "size-3" : "size-5"}
    />
  );
}

/** The first step: nothing works until a provider is signed in. */
function SignInStep({
  environmentId,
  options,
  running,
  picked,
  refused,
  onPick,
  onSkip,
  onNext,
}: {
  environmentId: EnvironmentId;
  options: ReadonlyArray<SetupProvider>;
  /** What the main chat runs on. */
  running: SetupProvider | undefined;
  picked: string | null;
  /** The main chat couldn't be moved to what was picked. */
  refused: boolean;
  onPick: (instanceId: ProviderInstanceId | null) => void;
  onSkip: () => void;
  onNext: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const managedPolicy = useManagedPolicy(environmentId);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const manageDenied = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  const canSignIn = canManage && serverConfig !== null;
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, QUIET);
  const persistInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const setupModeLocked = (provider: ServerProvider) =>
    managedInstanceLocks(managedPolicy, provider.driver, m)?.configKeys.has("setupMode") ?? false;
  const stepOf = (provider: ServerProvider) =>
    welcomeSetupStep(provider, serverConfig?.settings, setupModeLocked(provider));
  // Setup can't finish these here: the version is broken, or this server signs in by terminal only.
  const needsSettings = (provider: ServerProvider) => {
    const step = stepOf(provider);
    return step === "done" || step === "terminalInstall" || step === "terminalSignIn";
  };
  const setup = useWelcomeSetup({
    environmentId,
    setupModeLocked,
    turnOn: async (provider) => {
      // Reads the latest settings, since this can run long after a render.
      const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
      if (config === null) return false;
      const { instanceId, driver } = provider;
      const result = await persistInstance({
        operation: "upsert",
        instanceId,
        instance: setUpInstance(
          config.settings.providerInstances[instanceId] ?? { driver },
          setupModeLocked(provider),
        ),
      });
      if (result._tag === "Failure") return false;
      void refreshProviders({ environmentId, input: { instanceId } });
      return true;
    },
    finished: (instanceId) =>
      options.some(({ provider }) => provider.instanceId === instanceId && needsSettings(provider)),
    onCancel: () => onPick(null),
  });

  const open = options.find(({ provider }) => provider.instanceId === setup.queue[0]);
  if (open) {
    return (
      <SignInPanel
        key={open.provider.instanceId}
        environmentId={environmentId}
        option={open}
        preparing={stepOf(open.provider) !== "signIn"}
        canSignIn={canSignIn}
        setup={setup}
        onSkip={onSkip}
      />
    );
  }
  const chosen = options.find(({ provider }) => provider.instanceId === picked);
  if (chosen && !isProviderUsable(chosen.provider) && needsSettings(chosen.provider)) {
    const { name, provider } = chosen;
    return (
      <SetupScreen
        icon={<ProviderIcon option={chosen} />}
        title={gt`Set up ${{ name }}`}
        line={<T>Finish in Settings, then come back here.</T>}
        onBack={() => onPick(null)}
        onSkip={onSkip}
        next={
          <SettingsButton environmentId={environmentId} instanceId={provider.instanceId} primary />
        }
      />
    );
  }

  const isCurrent = (option: SetupProvider) =>
    option === running && isProviderUsable(option.provider);
  const signedIn = options.some(isCurrent);
  // The way on that takes one click, if there is one.
  const readyMain = options.some(({ main, provider }) => main && isProviderUsable(provider));
  const pick = ({ provider }: SetupProvider) => {
    onPick(provider.instanceId);
    if (!isProviderUsable(provider)) setup.start([provider.instanceId]);
  };
  const others = options.filter(({ main }) => !main);
  return (
    <SetupScreen
      title={gt`Hi, I'm Context`}
      line={
        manageDenied && serverConfig !== null ? (
          <T>Sign in on the computer Context runs on.</T>
        ) : signedIn ? (
          <T>Choose what I run on.</T>
        ) : (
          <T>Sign in to get started.</T>
        )
      }
      onSkip={signedIn ? undefined : onSkip}
      next={
        signedIn ? (
          <Button size="sm-pill" variant="inverse" onClick={onNext}>
            <T>Continue</T>
          </Button>
        ) : null
      }
    >
      <ul className={LIST}>
        {options
          .filter(({ main }) => main)
          .map((option) => {
            const { service, provider, name } = option;
            const usable = isProviderUsable(provider);
            return (
              <li key={provider.instanceId} className={LIST_ROW}>
                <ChoiceRow
                  icon={<ProviderIcon option={option} />}
                  name={name}
                  detail={
                    service === "claude"
                      ? gt`Works with Gmail, Outlook, Slack, and Teams`
                      : service === "chatgpt"
                        ? gt`Works with Gmail and Outlook`
                        : gt`No app connections`
                  }
                >
                  {isCurrent(option) ? (
                    <DoneMark>
                      <T>Signed in</T>
                    </DoneMark>
                  ) : (
                    <Button
                      size="sm-pill"
                      variant={signedIn || usable !== readyMain ? "glass-outline" : "inverse"}
                      aria-label={usable ? gt`Use ${{ name }}` : gt`Sign in to ${{ name }}`}
                      disabled={!usable && !canSignIn}
                      onClick={() => pick(option)}
                    >
                      {usable ? <T>Use</T> : <T>Sign in</T>}
                    </Button>
                  )}
                </ChoiceRow>
              </li>
            );
          })}
      </ul>
      {refused ? (
        <p role="alert" className="mt-2 text-xs text-destructive-foreground">
          <T>That didn't work. Try again.</T>
        </p>
      ) : null}
      {others.length === 0 ? null : (
        <div className="mt-4">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span id="context-setup-others">
              <T>Also without app connections</T>
            </span>
            {isManagedDriverAllowed(managedPolicy, ACP_REGISTRY_DRIVER_KIND) ? (
              // An agent added from the registry there is listed here with the others.
              <Button
                size="xs-pill"
                variant="ghost-muted"
                aria-label={gt`More providers in Settings`}
                render={<Link to="/settings/providers" search={{ environmentId }} />}
              >
                <T>More</T>
              </Button>
            ) : null}
          </div>
          <ul aria-labelledby="context-setup-others" className="mt-2 flex flex-wrap gap-1.5">
            {others.map((option) => (
              <li key={option.provider.instanceId}>
                <Button
                  size="xs-pill"
                  variant="glass-outline"
                  aria-pressed={isCurrent(option)}
                  disabled={!isProviderUsable(option.provider) && !canSignIn}
                  onClick={() => pick(option)}
                >
                  <ProviderIcon option={option} small />
                  {option.name}
                  {isCurrent(option) ? <CheckIcon aria-hidden /> : null}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </SetupScreen>
  );
}

/** The apps this account can connect. Any of them will do, so none has to come before another. */
function AppsStep({
  connectable,
  check,
  onBack,
  onNext,
}: {
  /** Whether the provider the main chat runs on has apps at all. */
  connectable: boolean;
  check: ConnectorCheck;
  onBack: () => void;
  onNext: () => void;
}) {
  const gt = useGT();
  const result = check.data;
  const statusOf = (app: ContextConnectApp) => (result ? appStatus(result, app) : "unknown");
  const { waitingFor, open, ...opened } = useOpenConnector(statusOf, check);
  const problemWith = useConnectProblem(result);
  useRecheckOnFocus(connectable, check.recheck);
  const listed = result?.state === "listed" || result?.state === "empty";
  const noAccount = connectable && result?.state === "no_account";
  const nothingToConnect = !connectable || noAccount;
  const anyConnected = result !== null && connectedApps(result).length > 0;
  const service = SERVICE_NAMES[result?.service ?? "claude"];
  return (
    <SetupScreen
      title={gt`Connect your apps`}
      line={
        !connectable
          ? gt`Apps need Claude or ChatGPT.`
          : noAccount
            ? gt`Apps need a ${{ service }} account. You're using an API key.`
            : gt`I work from what's in them.`
      }
      onBack={onBack}
      onSkip={anyConnected || nothingToConnect ? undefined : onNext}
      next={
        anyConnected || nothingToConnect ? (
          <Button size="sm-pill" variant="inverse" onClick={onNext}>
            <T>Continue</T>
          </Button>
        ) : null
      }
    >
      {nothingToConnect ? null : listed ? (
        <ul className={LIST}>
          {offeredApps(result).map((app) => {
            const { icon: AppIcon, name } = APPS[app];
            return (
              <li key={app} className={LIST_ROW}>
                <AppRow
                  icon={<AppIcon className="size-5" />}
                  name={name}
                  status={statusOf(app)}
                  check={check}
                  note={app === waitingFor ? problemWith(name, statusOf(app), opened) : null}
                  onConnect={() => {
                    const known = setupApp(result, app);
                    if (known !== undefined) open(app, known.page);
                  }}
                />
              </li>
            );
          })}
        </ul>
      ) : check.isPending || (result === null && !check.failed) ? (
        <BusyLine>
          <T>Checking your apps…</T>
        </BusyLine>
      ) : (
        <div className="flex flex-col items-start gap-3">
          <p role="alert">
            <T>Your apps couldn't be checked.</T>
          </p>
          <Button size="sm-pill" variant="inverse" onClick={check.recheck}>
            <T>Check again</T>
          </Button>
        </div>
      )}
    </SetupScreen>
  );
}

/** The models to run on. They come filled in, so there is nothing to skip. */
function DefaultModelsStep({
  onBack,
  onNext,
  ...input
}: Parameters<typeof useDefaultModelsPage>[0] & { onBack: () => void; onNext: () => void }) {
  const gt = useGT();
  const page = useDefaultModelsPage(input);
  const [saving, setSaving] = useState(false);
  const next = async () => {
    setSaving(true);
    const saved = page === null || (await page.save());
    setSaving(false);
    if (saved) onNext();
  };
  return (
    <SetupScreen
      title={gt`Choose my models`}
      line={page?.line}
      onBack={onBack}
      next={
        <Button size="sm-pill" variant="inverse" disabled={saving} onClick={() => void next()}>
          <T>Continue</T>
        </Button>
      }
    >
      {page?.rows}
    </SetupScreen>
  );
}

/** Asks before anything is read. Once it starts, Context says so in the chat, where it reports back. */
function LearnStep({
  environmentId,
  result,
  onBack,
  onSkip,
  onStarted,
}: {
  environmentId: EnvironmentId;
  result: ContextConnectorsResult | null;
  onBack: () => void;
  onSkip: () => void;
  onStarted: () => void;
}) {
  const gt = useGT();
  const getToKnow = useGetToKnow(environmentId);
  const [state, setState] = useState<"idle" | "starting" | "failed">("idle");
  const start = async () => {
    setState("starting");
    if (await getToKnow(false)) onStarted();
    else setState("failed");
  };
  return (
    <SetupScreen
      title={gt`Let me learn how you work`}
      line={<T>I'll read about 90 days from these apps. Nothing is sent or changed.</T>}
      onBack={onBack}
      onSkip={onSkip}
      next={
        <Button
          size="sm-pill"
          variant="inverse"
          disabled={state === "starting"}
          onClick={() => void start()}
        >
          {state === "failed" ? <T>Try again</T> : <T>Start learning</T>}
        </Button>
      }
    >
      <ul className={LIST}>
        {(result ? connectedApps(result) : []).map((app) => {
          const { icon: AppIcon, name } = APPS[app];
          return (
            <li key={app} className={LIST_ROW}>
              <ChoiceRow icon={<AppIcon className="size-5" />} name={name}>
                {null}
              </ChoiceRow>
            </li>
          );
        })}
      </ul>
      {state === "failed" ? (
        <p role="alert" className="mt-2 text-xs text-destructive-foreground">
          <T>That didn't start.</T>
        </p>
      ) : null}
    </SetupScreen>
  );
}

/** Asks for learning to start, or start over, and says whether it did. */
function useGetToKnow(environmentId: EnvironmentId | null) {
  const getToKnow = useAtomCommand(serverEnvironment.contextGetToKnow, {
    label: "get to know the user",
    ...QUIET,
  });
  return async (retry: boolean) => {
    if (environmentId === null) return false;
    const asked = await getToKnow({ environmentId, input: retry ? { retry } : {} });
    return (
      asked._tag === "Success" && asked.value.startedAt !== null && asked.value.failed !== true
    );
  };
}

const useSetupProgress = (environmentId: EnvironmentId | null) =>
  useLocalStorage(`context:setup:${environmentId ?? ""}`, NEW_SETUP_PROGRESS, ContextSetupProgress);

const EMPTY_PROVIDERS_ATOM = Atom.make<ReadonlyArray<ServerProvider> | null>(null);

const useMainChatProvider = (mainChat: ScopedThreadRef | null) =>
  useQuietThreadShellSelector(mainChat, (shell) => shell?.modelSelection.instanceId ?? null);

/** Moves the main chat to a provider, and says whether it did. */
function useMoveMainChat(mainChat: ScopedThreadRef) {
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    label: "switch the main chat's provider",
    ...QUIET,
  });
  const saveModels = useSaveContextModels();
  return async (target: ServerProvider) => {
    const modelSelection = presetModelSelection(target, CONTEXT_COORDINATOR_MODELS);
    if (modelSelection === null) return false;
    const { environmentId, threadId } = mainChat;
    const result = await setModelSelection({ environmentId, input: { threadId, modelSelection } });
    if (result._tag !== "Success") return false;
    // A saved choice would move the chat back.
    if (readEnvironmentSettings(environmentId).coordinatorModelSelection !== null) {
      return saveModels(environmentId, { coordinatorModelSelection: modelSelection });
    }
    releaseMainChatPick(environmentId);
    return true;
  };
}

/**
 * Setup's screens over the main chat, or null once it is finished or skipped. `ChatView` hides the
 * chat behind them.
 */
export function ContextSetup({
  mainChat,
  loading,
  runs,
}: {
  mainChat: ScopedThreadRef;
  loading: boolean;
  runs: ReadonlyArray<OrchestrationV2Run>;
}) {
  const gt = useGT();
  const { environmentId } = mainChat;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const policy = useManagedPolicy(environmentId);
  const current = useMainChatProvider(mainChat);
  const options = setupProviders(providers ?? [], policy, current);
  const running = mainChatOption(options, current);
  const signIn = providers === null ? "checking" : mainChatSignIn(options, current);
  const [{ at, picked = null }, setProgress] = useSetupProgress(environmentId);
  // They went back to the sign-in after it was done.
  const [revisiting, setRevisiting] = useState(false);
  const [refused, setRefused] = useState(false);
  const moveMainChat = useMoveMainChat(mainChat);
  // Known only once connected, which can be after the saved providers show. A move fails before that.
  const canMove = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const moveDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const check = useConnectorCheck(environmentId);
  const goTo = (next: ContextSetupProgress["at"]) => {
    setRevisiting(false);
    setRefused(false);
    setProgress(({ picked: _, ...progress }) => ({ ...progress, at: next }));
  };
  const connectable = running !== undefined && running.service !== null;

  const result = check.data;
  const staleKey =
    result !== null && running !== undefined && isStale(result, running)
      ? `${running.provider.instanceId}:${running.provider.auth.email ?? ""}`
      : null;
  const recheckedRef = useRef<string | null>(null);
  const recheckStale = useEffectEvent(check.recheck);
  const { isPending } = check;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a check from before the sign-in can land after it; asks once more for each sign-in, since the answer can stay the same
  useEffect(() => {
    if (staleKey === null || isPending || recheckedRef.current === staleKey) return;
    recheckedRef.current = staleKey;
    recheckStale();
  }, [staleKey, isPending]);

  const signingIn = signIn !== "ready" || picked !== null || revisiting;
  // A chat that was used before this existed is left alone.
  const shown =
    at === "new" ? !loading && runs.length === 0 : at === "sign_in" ? signingIn : at !== "done";
  const ready = options.find(
    ({ provider }) => provider.instanceId === picked && isProviderUsable(provider),
  )?.provider;
  const signedInAs =
    current === null || !(canMove || moveDenied)
      ? null
      : (ready?.instanceId ?? (at === "sign_in" && !signingIn ? current : null));
  const move = useEffectEvent(
    async () => ready === undefined || ready.instanceId === current || (await moveMainChat(ready)),
  );
  const settle = useEffectEvent((moved: boolean, to: ProviderInstanceId | undefined) => {
    setRefused(!moved);
    if (moved) setRevisiting(false);
    setProgress((progress) => {
      // Something else was picked in the meantime.
      if (progress.picked !== to) return progress;
      const { picked: _, ...rest } = progress;
      return moved && rest.at === "sign_in" ? { ...rest, at: "done" } : rest;
    });
  });
  const readyId = ready?.instanceId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sign-in finishes in the browser, so only the provider's status says when to move the chat to it. Setup goes on once the server took the move
  useEffect(() => {
    if (signedInAs !== null) void move().then((moved) => settle(moved, readyId));
  }, [signedInAs, readyId]);
  if (!shown) return null;

  const finish = () => goTo("done");
  const learnOrFinish = () => {
    const learnable = result !== null && connectedApps(result).length > 0;
    if (learnable && !hasLearned(runs)) goTo("learn");
    else finish();
  };
  const step: SetupStep = signingIn
    ? "sign_in"
    : at === "default_models" || at === "learn"
      ? at
      : "apps";
  return (
    <section
      data-context-setup
      aria-label={gt`Set up Context`}
      className={cn(
        GRAY_RINGS,
        "absolute inset-0 overflow-y-auto bg-background scrollbar-gutter-both",
      )}
    >
      <div className="mx-auto w-full max-w-lg animate-step-in px-6 pt-28 pb-10 text-sm leading-5.5 text-foreground motion-reduce:animate-none">
        {at === "sign_in" ? null : <SetupProgressBar step={step} />}
        {signIn === "checking" && picked === null ? (
          <BusyLine>
            <T>Checking your sign-in…</T>
          </BusyLine>
        ) : step === "sign_in" ? (
          <SignInStep
            environmentId={environmentId}
            options={options}
            running={running}
            picked={picked}
            refused={refused}
            onPick={(instanceId) => {
              // From here on setup stays, even if Context starts something in the chat by itself.
              const next = at === "new" ? "apps" : at;
              setRefused(false);
              setProgress(({ picked: _, ...progress }) => ({
                ...progress,
                at: next,
                ...(instanceId === null ? {} : { picked: instanceId }),
              }));
            }}
            onSkip={finish}
            onNext={() => goTo(at === "new" ? "apps" : at)}
          />
        ) : step === "apps" ? (
          <AppsStep
            connectable={connectable}
            check={check}
            onBack={() => setRevisiting(true)}
            // Coming back for an app doesn't ask about the models again.
            onNext={() =>
              readEnvironmentSettings(environmentId).coordinatorModelSelection === null
                ? goTo("default_models")
                : learnOrFinish()
            }
          />
        ) : step === "default_models" ? (
          <DefaultModelsStep
            environmentId={environmentId}
            options={options}
            running={running}
            onBack={() => goTo("apps")}
            onNext={learnOrFinish}
          />
        ) : (
          <LearnStep
            environmentId={environmentId}
            result={result}
            onBack={() => goTo("default_models")}
            onSkip={finish}
            onStarted={() =>
              // The answer can come after they went back, and then it changes nothing here.
              setProgress((progress) =>
                progress.at === "learn" && progress.picked === undefined
                  ? { ...progress, at: "done" }
                  : progress,
              )
            }
          />
        )}
      </div>
    </section>
  );
}

/** Says when the work's last chance to carry on by itself has passed, without polling. */
function useSettled(status: LearningStatus) {
  const settlesAt = status.state === "failed" ? status.settlesAt : null;
  const [settled, setSettled] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one timer for the end of the wait, after which the failure shows
  useEffect(() => {
    if (settlesAt === null) return;
    const timer = window.setTimeout(
      () => setSettled(settlesAt),
      Math.max(0, settlesAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [settlesAt]);
  return settlesAt === null || settled === settlesAt;
}

/** One quiet line in the chat: what is still missing, and the way to fix it. */
function SetupNote({
  children,
  action,
  onAction,
  hideLabel,
  onHide,
}: {
  children: ReactNode;
  action: string;
  onAction: () => void;
  hideLabel?: string;
  /** Left out for what the chat can't work without. */
  onHide?: () => void;
}) {
  return (
    <div
      className={cn(GRAY_RINGS, "flex items-center gap-2 text-xs text-muted-foreground")}
      role="status"
    >
      <span className="min-w-0">{children}</span>
      <Button size="xs-pill" variant="glass-outline" onClick={onAction}>
        {action}
      </Button>
      {onHide ? (
        <Button size="icon-xs-pill" variant="ghost-muted" aria-label={hideLabel} onClick={onHide}>
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

/** What setup left undone, for the end of the main chat. Null when that is nothing. */
export function useContextSetupNote(
  mainChat: ScopedThreadRef | null,
  {
    loading,
    runs,
    visibleTurnItems,
    workerShells,
    workerTasks,
  }: {
    loading: boolean;
    runs: ReadonlyArray<OrchestrationV2Run>;
    visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
    workerShells: ReadonlyArray<OrchestrationV2ThreadShell>;
    workerTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  },
): ReactNode {
  const gt = useGT();
  const environmentId = mainChat?.environmentId ?? null;
  const providers = useAtomValue(
    environmentId === null
      ? EMPTY_PROVIDERS_ATOM
      : serverEnvironment.providersValueAtom(environmentId),
  );
  const policy = useManagedPolicy(environmentId);
  const current = useMainChatProvider(mainChat);
  const signIn =
    providers === null
      ? "checking"
      : mainChatSignIn(setupProviders(providers, policy, current), current);
  const result = useConnectorCheck(environmentId).data;
  const [progress, setProgress] = useSetupProgress(environmentId);
  const getToKnow = useGetToKnow(environmentId);
  const [retried, setRetried] = useState(0);
  const status: LearningStatus =
    mainChat === null
      ? { state: "not_started" }
      : deriveLearningStatus({ runs, visibleTurnItems, workerShells, workerTasks });
  const settled = useSettled(status);
  if (mainChat === null || loading || signIn === "checking") return null;

  if (signIn === "needed") {
    return (
      <SetupNote
        action={gt`Sign in`}
        onAction={() =>
          setProgress((now) => ({ ...now, at: runs.length > 0 ? "sign_in" : "apps" }))
        }
      >
        <T>You're not signed in</T>
      </SetupNote>
    );
  }
  if (status.state === "failed") {
    const { attempt, reason } = status;
    if (!settled || progress.learningPutOffAttempt === attempt || retried === attempt) return null;
    const why: Record<LearningFailureReason, string> = {
      usage_limit: gt`Learning hit your plan's usage limit`,
      stopped: gt`Learning was stopped`,
      error: gt`Learning didn't finish`,
    };
    return (
      <SetupNote
        action={gt`Try again`}
        onAction={() => {
          setRetried(attempt);
          void getToKnow(true).then((started) => {
            if (!started) setRetried(0);
          });
        }}
        hideLabel={gt`Hide this reminder`}
        onHide={() => setProgress((now) => ({ ...now, learningPutOffAttempt: attempt }))}
      >
        {why[reason]}
      </SetupNote>
    );
  }
  if (status.state === "working" || progress.reminderHidden || !isMailMissing(result)) return null;
  return (
    <SetupNote
      action={gt`Connect`}
      onAction={() => setProgress((now) => ({ ...now, at: "apps" }))}
      hideLabel={gt`Hide this reminder`}
      onHide={() => setProgress((now) => ({ ...now, reminderHidden: true }))}
    >
      <T>Your email isn't connected</T>
    </SetupNote>
  );
}

/** The check says signed out, or off, while the provider it asked about is signed in. */
const isStale = (result: ContextConnectorsResult, { service, provider }: SetupProvider) =>
  service !== null &&
  (result.state === "signed_out" || result.state === "unsupported") &&
  (result.service === undefined || result.service === service) &&
  isProviderUsable(provider);
