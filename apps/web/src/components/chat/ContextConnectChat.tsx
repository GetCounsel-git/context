/**
 * The apps Context works in, connected on claude.ai or chatgpt.com: the check of which ones are, and
 * the Connect card under a message in which Context offers some.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ContextConnectorService,
  ContextConnectorsResult,
  ContextConnectorStatus,
} from "@t3tools/contracts/contextConnectors";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveContextAppOffers } from "@t3tools/shared/contextConnectorPages";
import { T, useGT } from "gt-react";
import { CheckIcon, PlugIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  GmailIcon,
  GoogleCalendarIcon,
  MicrosoftIcon,
  MicrosoftTeamsIcon,
  SlackIcon,
  type Icon,
} from "../Icons";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  connectAccountLabel,
  connectorStatus,
  type ContextConnectApp,
} from "./contextConnect.logic";
import { CONTEXT_COORDINATOR_THREAD_ID } from "./messageThreads";
import { AGENT_CARD } from "./TimelineRowParts";

export const APPS: Record<ContextConnectApp, { icon: Icon; name: string }> = {
  gmail: { icon: GmailIcon, name: "Gmail" },
  outlook: { icon: MicrosoftIcon, name: "Outlook" },
  google_calendar: { icon: GoogleCalendarIcon, name: "Google Calendar" },
  outlook_calendar: { icon: MicrosoftIcon, name: "Outlook Calendar" },
  slack: { icon: SlackIcon, name: "Slack" },
  teams: { icon: MicrosoftTeamsIcon, name: "Teams" },
};
const ICONS_BY_NAME: Record<string, Icon | undefined> = Object.fromEntries(
  Object.values(APPS).map(({ icon, name }) => [name, icon]),
);

/** The brand each service goes by. Its instance can be named after a tool the user never chose. */
export const SERVICE_NAMES: Record<ContextConnectorService, string> = {
  claude: "Claude",
  chatgpt: "ChatGPT",
};

export const openInBrowser = (url: string) =>
  readLocalApi()?.shell.openExternal(url) ?? Promise.reject(new Error("No browser to open."));

/** Gray focus rings, so they show on the inverse buttons. */
export const GRAY_RINGS =
  "[--contrast-ring:var(--muted-foreground)] [--ring:var(--muted-foreground)]";

/** A row in a list of things to sign in to or connect, with what to do about each on the right. */
export function ChoiceRow({
  icon,
  name,
  muted = false,
  detail,
  note,
  children,
}: {
  icon: ReactNode;
  name: string;
  /** Nothing can be done with it here. */
  muted?: boolean;
  detail?: string;
  /** What is going on with it, in a line of its own once there is something to say. */
  note?: string | null;
  children: ReactNode;
}) {
  return (
    <>
      <div className="flex min-h-7 items-center gap-3">
        <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden>
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate font-medium", muted && "text-muted-foreground")}>
            {name}
          </span>
          {detail ? <span className="block text-xs text-muted-foreground">{detail}</span> : null}
        </span>
        <span className="flex shrink-0 items-center gap-1">{children}</span>
      </div>
      {note ? (
        // As wide as the icon, so it lines up under the name.
        <p className="ps-8 text-xs text-pretty text-muted-foreground" role="status">
          {note}
        </p>
      ) : null}
    </>
  );
}

/** As far in as a pill button's label, so words and buttons share one right edge. */
const ROW_STATUS =
  "flex shrink-0 items-center gap-1 px-2.5 text-xs font-medium text-muted-foreground";

export function DoneMark({ children }: { children: ReactNode }) {
  return (
    <span className={ROW_STATUS}>
      <CheckIcon className="size-3.5 text-success-foreground" aria-hidden />
      {children}
    </span>
  );
}

function CheckingMark() {
  return (
    <span className={ROW_STATUS}>
      <Spinner size="xs" tone="muted" aria-hidden />
      <T>Checking</T>
    </span>
  );
}

export interface ConnectorCheck {
  readonly data: ContextConnectorsResult | null;
  readonly dataUpdatedAt: number;
  readonly isPending: boolean;
  /** The last check never came back with an answer. */
  readonly failed: boolean;
  /** Asks again, unless a check is already running: starting another would restart it. */
  readonly recheck: () => void;
}

/** Which apps are connected to the given account, or the main chat's account when omitted. */
export function useConnectorCheck(
  environmentId: EnvironmentId | null,
  targetInstanceId?: ProviderInstanceId | null,
): ConnectorCheck {
  const mainInstanceId = useQuietThreadShellSelector(
    targetInstanceId === undefined && environmentId
      ? scopeThreadRef(environmentId, CONTEXT_COORDINATOR_THREAD_ID)
      : null,
    (shell) => shell?.modelSelection.instanceId ?? null,
  );
  const instanceId = targetInstanceId === undefined ? mainInstanceId : targetInstanceId;
  const query =
    environmentId && instanceId
      ? serverEnvironment.contextConnectors({ environmentId, input: { instanceId } })
      : null;
  const { data, dataUpdatedAt, isPending, error } = useEnvironmentQuery(query);
  const live = useEnvironmentQueryRefresh(query);
  return {
    data,
    dataUpdatedAt,
    isPending,
    failed: error !== null,
    recheck: () => {
      if (!live.isPending()) live.refresh();
    },
  };
}

/** Connecting finishes in the browser, so coming back to this window is when to look again. */
export function useRecheckOnFocus(active: boolean, recheck: () => void) {
  const ownerWindow = useOwnerWindow();
  const onFocus = useEffectEvent(recheck);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window listener: nothing in the app says that a sign-in finished in the browser
  useEffect(() => {
    if (!active) return;
    const listener = () => onFocus();
    ownerWindow.addEventListener("focus", listener);
    return () => ownerWindow.removeEventListener("focus", listener);
  }, [active, ownerWindow]);
}

/** Opens an app's page on claude.ai or chatgpt.com. `late` is once a check after that still misses it. */
export function useOpenConnector<App extends string>(
  statusOf: (app: App) => ContextConnectorStatus,
  { isPending, dataUpdatedAt }: ConnectorCheck,
) {
  const [sent, setSent] = useState<{ app: App; at: number } | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  const waiting = sent !== null && statusOf(sent.app) !== "connected" ? sent : null;
  const open = (app: App, page: string) => {
    setOpenFailed(false);
    setSent({ app, at: Date.now() });
    openInBrowser(page).catch(() => setOpenFailed(true));
  };
  return {
    /** The app that was opened and isn't connected yet. */
    waitingFor: waiting?.app ?? null,
    openFailed,
    late: waiting !== null && !isPending && dataUpdatedAt > waiting.at,
    open,
  };
}

const NEEDS_IT_APPROVAL: ReadonlySet<string> = new Set(["Outlook", "Outlook Calendar", "Teams"]);

/** What to say about an app that was opened in the browser and isn't connected yet. */
export function useConnectProblem(result: ContextConnectorsResult | null) {
  const gt = useGT();
  const account = result && connectAccountLabel(result);
  const chatGpt = result?.service === "chatgpt";
  const site = chatGpt ? "chatgpt.com" : "claude.ai";
  const service = SERVICE_NAMES[chatGpt ? "chatgpt" : "claude"];
  const appsPage = chatGpt ? "chatgpt.com/apps" : "claude.ai/customize/connectors";
  return (
    name: string,
    status: ContextConnectorStatus,
    { openFailed, late }: { openFailed: boolean; late: boolean },
  ) => {
    if (openFailed)
      return gt`Your browser didn't open. Go to ${{ appsPage }} and connect ${{ name }} there.`;
    if (!late) return gt`Finish in your browser.`;
    if (status === "unknown") return gt`${{ name }} couldn't be checked just now.`;
    if (NEEDS_IT_APPROVAL.has(name))
      return account === null
        ? gt`${{ name }} isn't connected yet. Your IT team may need to approve ${{ service }}, or ${{ site }} is on a different account.`
        : gt`${{ name }} isn't connected yet. Your IT team may need to approve ${{ service }}, or ${{ site }} isn't signed in as ${{ account }}.`;
    return account === null
      ? gt`${{ name }} isn't connected yet. Make sure ${{ site }} is on the same account you use here.`
      : gt`${{ name }} isn't connected yet. Make sure ${{ site }} is signed in as ${{ account }}.`;
  };
}

/** An app to connect. What to do in the browser, or what went wrong there, is under its name. */
export function AppRow({
  icon,
  name,
  status,
  check,
  note,
  primary = false,
  onConnect,
}: {
  icon: ReactNode;
  name: string;
  status: ContextConnectorStatus;
  check: ConnectorCheck;
  /** Given once the app was opened and isn't connected yet. */
  note: string | null;
  /** Connecting is the one thing to do here. */
  primary?: boolean;
  onConnect: () => void;
}) {
  const gt = useGT();
  return (
    <ChoiceRow icon={icon} name={name} note={note}>
      {status === "connected" ? (
        <DoneMark>
          <T>Connected</T>
        </DoneMark>
      ) : check.data === null ? (
        <CheckingMark />
      ) : (
        <>
          {note === null ? null : check.isPending ? (
            <CheckingMark />
          ) : (
            <Button size="sm-pill" variant="ghost-muted" onClick={check.recheck}>
              <T>Check again</T>
            </Button>
          )}
          <Button
            size="sm-pill"
            variant={primary && note === null ? "inverse" : "glass-outline"}
            aria-label={gt`Connect ${{ name }}`}
            onClick={onConnect}
          >
            <T>Connect</T>
          </Button>
        </>
      )}
    </ChoiceRow>
  );
}

/** The Connect card under a message in which Context offers apps. It stays once it's answered. */
export function MessageConnectOffers({
  names,
  environmentId,
}: {
  names: ReadonlyArray<string>;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const check = useConnectorCheck(environmentId);
  const result = check.data;
  const statusOf = (connector: string) => connectorStatus(result, connector);
  const { waitingFor, open, ...opened } = useOpenConnector(statusOf, check);
  useRecheckOnFocus(waitingFor !== null, check.recheck);
  const problemWith = useConnectProblem(result);
  // Most go by the same name on both services, so the rows hold their place during the check.
  const offers = resolveContextAppOffers(names, result?.service ?? "claude");
  return (
    <div className="w-full min-w-0 pt-1">
      <ul
        className={cn(
          AGENT_CARD,
          GRAY_RINGS,
          "divide-y divide-border/60 text-sm leading-5.5 text-foreground",
        )}
      >
        {offers.map(({ name, connector, page, availableOnService, requiredService }) => {
          const AppIcon = ICONS_BY_NAME[name] ?? PlugIcon;
          const service = SERVICE_NAMES[requiredService];
          return (
            <li key={name} className="px-3.5 py-2">
              {availableOnService ? (
                <AppRow
                  icon={<AppIcon className="size-5" />}
                  name={name}
                  status={statusOf(connector)}
                  check={check}
                  note={
                    connector === waitingFor ? problemWith(name, statusOf(connector), opened) : null
                  }
                  primary
                  onConnect={() => open(connector, page)}
                />
              ) : (
                <ChoiceRow icon={<AppIcon className="size-5 opacity-50" />} name={name} muted>
                  <span className={ROW_STATUS}>{gt`Available on ${{ service }}`}</span>
                </ChoiceRow>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
