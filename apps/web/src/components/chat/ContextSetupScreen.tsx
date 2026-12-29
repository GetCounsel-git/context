import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import type { ConnectorCheck } from "./ContextConnectChat";
import type { SetupProvider } from "./contextConnect.logic";

/** What every step of setup is given. Most need only the ways on from it. */
export interface SetupStepProps {
  environmentId: EnvironmentId;
  options: ReadonlyArray<SetupProvider>;
  /** What the main chat runs on, signed in or not. */
  running: SetupProvider | undefined;
  picked: string | null;
  /** The main chat couldn't be moved to what was picked. */
  refused: boolean;
  check: ConnectorCheck;
  onPick: (instanceId: ProviderInstanceId | null) => void;
  onSignIn: () => void;
  /** Left out on the first step. */
  onBack: (() => void) | undefined;
  /** To the next step, whether this one was done or skipped. */
  onNext: () => void;
}

/** So the keyboard and screen readers follow from one screen to the next. */
const focusOnMount = (heading: HTMLElement | null) => heading?.focus({ preventScroll: true });

/**
 * One screen of setup: how far along it is, what it asks for, and the ways on from it. The buttons
 * keep their place from screen to screen, whatever is above them.
 */
export function SetupScreen({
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
