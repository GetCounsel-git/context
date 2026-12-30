/**
 * The first screen of setup in the desktop app: run Context on this computer, or sign in to a
 * Context cloud account.
 */
import { claimCloudMessages, clearCloudMessages } from "./contextCloudMessages";
import type {
  ContextCloudProvider,
  ContextCloudRequest,
  ContextCloudResult,
} from "@t3tools/contracts/contextCloud";
import { T, useGT } from "gt-react";
import { CloudIcon, LaptopIcon } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";

import { GoogleIcon, MicrosoftIcon } from "../Icons";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";

export type ContextCloud = (request: ContextCloudRequest) => Promise<ContextCloudResult>;

type Failed = Extract<ContextCloudResult, { type: "failed" }>;

interface Signup {
  readonly code: string;
  readonly email: string;
  readonly organizationName: string;
  readonly firstName: string;
  readonly lastName: string;
}

// English whatever the app's language: it is written to our team. `encodeURIComponent`, not
// `URLSearchParams`, whose `+` mail apps show as it is.
const CONTACT_TEAM_BODY = `Hi Context team,

I'd like access to Context in the cloud. Could we set up a quick call?

Thanks`;
const CONTACT_TEAM_URL = `mailto:founders@getcounsel.co?subject=${encodeURIComponent("Context cloud access")}&body=${encodeURIComponent(CONTACT_TEAM_BODY)}`;

type View =
  | { at: "choose" }
  | { at: "email" }
  | { at: "emailCode"; email: string }
  | { at: "mfa"; challenge: Extract<ContextCloudResult, { type: "mfa" }> }
  | { at: "emailVerification"; pendingToken: string }
  | { at: "invite" }
  | { at: "signupDetails"; code: string }
  | { at: "signupCode"; signup: Signup }
  | { at: "requested"; organizationName: string };

interface Field {
  readonly name: string;
  readonly label: string;
  readonly type?: "email";
  readonly optional?: boolean;
}

/** One question, its fields and the button that answers it. */
function Form({
  title,
  line,
  fields,
  submit,
  busy,
  error,
  onSubmit,
  onBack,
}: {
  title: string;
  line?: ReactNode;
  fields: ReadonlyArray<Field>;
  submit: string;
  busy: boolean;
  error: ReactNode;
  onSubmit: (values: Record<string, string>) => void;
  onBack: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const read = (name: string) => values[name]?.trim() ?? "";
  const complete = fields.every(({ name, optional }) => optional || read(name) !== "");
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (complete && !busy) {
      onSubmit(Object.fromEntries(fields.map(({ name }) => [name, read(name)])));
    }
  };
  return (
    <form className="mx-auto w-full max-w-sm" onSubmit={send}>
      <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
      {line ? <p className="mt-0.5 text-pretty text-muted-foreground">{line}</p> : null}
      <div className="mt-5 flex flex-col gap-2">
        {fields.map(({ name, label, type }, index) => (
          <Input
            key={name}
            aria-label={label}
            placeholder={label}
            type={type ?? "text"}
            autoFocus={index === 0}
            value={values[name] ?? ""}
            onChange={(event) => {
              const { value } = event.currentTarget;
              setValues((current) => ({ ...current, [name]: value }));
            }}
          />
        ))}
      </div>
      {error}
      <footer className="mt-6 flex items-center justify-between">
        <Button type="button" size="sm-pill" variant="ghost-muted" onClick={onBack}>
          <T>Back</T>
        </Button>
        <Button type="submit" size="sm-pill" variant="inverse" disabled={!complete || busy}>
          {busy ? <Spinner size="xs" aria-hidden /> : null}
          {submit}
        </Button>
      </footer>
    </form>
  );
}

function Panel({
  icon,
  title,
  line,
  children,
}: {
  icon: ReactNode;
  title: string;
  line: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-80 flex-col rounded-2xl border border-border/60 bg-card p-6">
      <span className="text-muted-foreground" aria-hidden>
        {icon}
      </span>
      <h2 className="mt-3 text-base font-semibold">{title}</h2>
      <p className="mt-0.5 text-pretty text-muted-foreground">{line}</p>
      <div className="mt-auto flex flex-col gap-2 pt-6">{children}</div>
    </div>
  );
}

export function ContextWhereStep({
  cloud,
  onLocal,
  onCloud,
}: {
  cloud: ContextCloud;
  /** Without it only signing in is left to do, and that goes on to the cloud by itself. */
  onLocal?: () => void;
  onCloud: () => void;
}) {
  const gt = useGT();
  const [view, setView] = useState<View>({ at: "choose" });
  const [signedInAs, setSignedInAs] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [waitingFor, setWaitingFor] = useState<ContextCloudProvider | null>(null);
  const [failed, setFailed] = useState<Failed | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the account the desktop process has stored, and stops a browser sign-in on leaving
  useEffect(() => {
    let left = false;
    void cloud({ type: "status" }).then((result) => {
      if (left || result.type !== "signedIn") return;
      claimCloudMessages(result.email);
      setSignedInAs(result.email);
    });
    return () => {
      left = true;
      // A browser sign-in nobody is waiting for any more.
      void cloud({ type: "cancel" });
    };
  }, [cloud]);

  const go = (next: View) => {
    setFailed(null);
    setView(next);
  };

  /** Sends one step and follows where the answer says to go. */
  const send = async (request: ContextCloudRequest, sent?: View) => {
    setBusy(true);
    setFailed(null);
    const result = await cloud(request).catch((): Failed => ({ type: "failed", message: null }));
    setBusy(false);
    switch (result.type) {
      case "failed":
        setFailed(result);
        return;
      case "signedIn":
        claimCloudMessages(result.email);
        if (onLocal === undefined) {
          onCloud();
          return;
        }
        setSignedInAs(result.email);
        go({ at: "choose" });
        return;
      case "codeSent":
        if (sent) go(sent);
        return;
      case "mfa":
        go({ at: "mfa", challenge: result });
        return;
      case "emailVerification":
        go({ at: "emailVerification", pendingToken: result.pendingToken });
        return;
      case "signup": {
        if (result.status === "requested") {
          go({ at: "requested", organizationName: result.organizationName });
          return;
        }
        // The account exists now, so they sign in like anyone else.
        if (request.type !== "signupRedeem") return;
        const { email } = request;
        await send({ type: "emailCode", email }, { at: "emailCode", email });
        return;
      }
      case "signedOut":
        setSignedInAs(null);
        return;
      case "sent":
        return;
    }
  };

  const withProvider = async (provider: ContextCloudProvider) => {
    setWaitingFor(provider);
    await send({ type: "provider", provider });
    setWaitingFor((current) => (current === provider ? null : current));
  };

  const error = failed ? (
    <p className="mt-2 text-xs text-destructive" role="alert">
      {failed.message ?? gt`Couldn't reach Context. Try again.`}
    </p>
  ) : null;
  const form = { busy, error };
  const codeField = [{ name: "code", label: gt`Code` }];

  switch (view.at) {
    case "email":
      return (
        <Form
          {...form}
          key={view.at}
          title={gt`Sign in using email`}
          line={<T>Enter your email and we'll send you a code.</T>}
          fields={[{ name: "email", label: gt`Email`, type: "email" }]}
          submit={gt`Send code`}
          onBack={() => go({ at: "choose" })}
          onSubmit={({ email = "" }) =>
            void send({ type: "emailCode", email }, { at: "emailCode", email })
          }
        />
      );
    case "emailCode": {
      const { email } = view;
      return (
        <Form
          {...form}
          key={view.at}
          title={gt`Check your email`}
          line={gt`We sent a code to ${{ email }}.`}
          fields={codeField}
          submit={gt`Sign in`}
          onBack={() => go({ at: "email" })}
          onSubmit={({ code = "" }) => void send({ type: "verifyEmail", email, code })}
        />
      );
    }
    case "mfa": {
      const { type: _, ...challenge } = view.challenge;
      return (
        <Form
          {...form}
          key={view.at}
          title={gt`Two-factor code`}
          line={<T>Enter the code from your authenticator app.</T>}
          fields={codeField}
          submit={gt`Sign in`}
          onBack={() => go({ at: "choose" })}
          onSubmit={({ code = "" }) => void send({ type: "mfa", code, ...challenge })}
        />
      );
    }
    case "emailVerification": {
      const { pendingToken } = view;
      return (
        <Form
          {...form}
          key={view.at}
          title={gt`Check your email`}
          line={<T>Enter the code we emailed you to verify your address.</T>}
          fields={codeField}
          submit={gt`Sign in`}
          onBack={() => go({ at: "choose" })}
          onSubmit={({ code = "" }) => void send({ type: "emailVerification", code, pendingToken })}
        />
      );
    }
    case "invite":
      return (
        <Form
          {...form}
          key={view.at}
          title={gt`Use an invite code`}
          fields={[{ name: "code", label: gt`Invite code` }]}
          submit={gt`Continue`}
          onBack={() => go({ at: "choose" })}
          onSubmit={({ code = "" }) => go({ at: "signupDetails", code })}
        />
      );
    case "signupDetails": {
      const { code } = view;
      return (
        <Form
          {...form}
          key={view.at}
          title={gt`Create your account`}
          fields={[
            { name: "email", label: gt`Work email`, type: "email" },
            { name: "organizationName", label: gt`Organization name` },
            { name: "firstName", label: gt`First name`, optional: true },
            { name: "lastName", label: gt`Last name`, optional: true },
          ]}
          submit={gt`Send code`}
          onBack={() => go({ at: "invite" })}
          onSubmit={({ email = "", organizationName = "", firstName = "", lastName = "" }) =>
            void send(
              { type: "signupStart", code, email },
              { at: "signupCode", signup: { code, email, organizationName, firstName, lastName } },
            )
          }
        />
      );
    }
    case "signupCode": {
      const { signup } = view;
      const { email } = signup;
      return (
        <Form
          {...form}
          key={view.at}
          title={gt`Check your email`}
          line={gt`We sent a code to ${{ email }}.`}
          fields={codeField}
          submit={gt`Create account`}
          onBack={() => go({ at: "signupDetails", code: signup.code })}
          onSubmit={({ code: verificationCode = "" }) =>
            void send({ type: "signupRedeem", ...signup, verificationCode })
          }
        />
      );
    }
    case "requested": {
      const { organizationName } = view;
      return (
        <div className="mx-auto w-full max-w-sm">
          <h1 className="text-lg font-semibold tracking-tight">
            <T>Request sent</T>
          </h1>
          <p className="mt-0.5 text-pretty text-muted-foreground">
            {gt`We asked the admins of ${{ organizationName }} to let you in.`}
          </p>
          <Button
            className="mt-6"
            size="sm-pill"
            variant="ghost-muted"
            onClick={() => go({ at: "choose" })}
          >
            <T>Back</T>
          </Button>
        </div>
      );
    }
  }

  /** One shape for every way in; only the first is filled. */
  const wayIn = (label: string, icon: ReactNode, onClick: () => void, first = false) => (
    <Button
      size="sm-pill"
      variant={first ? "inverse" : "glass-outline"}
      disabled={busy && waitingFor === null}
      onClick={onClick}
    >
      {icon}
      {label}
    </Button>
  );
  const providerIcon = (provider: ContextCloudProvider, icon: ReactNode) =>
    waitingFor === provider ? <Spinner size="xs" aria-hidden /> : icon;

  const waysIn = (
    <>
      {wayIn(
        gt`Continue with Google`,
        providerIcon("google", <GoogleIcon />),
        () => void withProvider("google"),
        true,
      )}
      {wayIn(
        gt`Continue with Microsoft`,
        providerIcon("microsoft", <MicrosoftIcon />),
        () => void withProvider("microsoft"),
      )}
      {waitingFor ? (
        <p className="text-center text-xs text-muted-foreground" role="status">
          <T>Finish signing in in your browser.</T>
        </p>
      ) : (
        <div className="flex justify-center gap-4 text-xs">
          <InlineButton tone="muted" onClick={() => go({ at: "email" })}>
            <T>Continue with email</T>
          </InlineButton>
          <InlineButton tone="muted" onClick={() => go({ at: "invite" })}>
            <T>Use invite code</T>
          </InlineButton>
        </div>
      )}
      {error}
    </>
  );
  const contact = (
    <p className="text-center text-xs text-muted-foreground">
      <T>
        No account?{" "}
        <InlineButton onClick={() => void window.desktopBridge?.openExternal(CONTACT_TEAM_URL)}>
          Contact our team
        </InlineButton>
      </T>
    </p>
  );

  if (onLocal === undefined) {
    return (
      <div className="mx-auto w-full max-w-sm">
        <h1 className="text-center text-lg font-semibold tracking-tight">
          <T>Sign in to Context</T>
        </h1>
        <div className="mt-6 mb-4 flex flex-col gap-2">{waysIn}</div>
        {contact}
      </div>
    );
  }

  return (
    <>
      <h1 className="text-center text-lg font-semibold tracking-tight">
        <T>Where should Context run?</T>
      </h1>
      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        <Panel
          icon={<LaptopIcon className="size-6" />}
          title={gt`Local`}
          line={<T>Runs on this Mac with your own AI accounts. Your history stays here.</T>}
        >
          <Button size="sm-pill" variant="inverse" onClick={onLocal}>
            <T>Continue on this Mac</T>
          </Button>
        </Panel>
        <Panel
          icon={<CloudIcon className="size-6" />}
          title={gt`Cloud`}
          line={<T>Sign in with your Context account.</T>}
        >
          {signedInAs === null ? (
            waysIn
          ) : (
            <>
              <p
                className="text-center"
                role="status"
              >{gt`Signed in as ${{ email: signedInAs }}.`}</p>
              <Button size="sm-pill" variant="inverse" onClick={onCloud}>
                <T>Continue in the cloud</T>
              </Button>
            </>
          )}
        </Panel>
        {/* Under the cards, so both end on their buttons. */}
        {signedInAs === null ? (
          <div className="sm:col-start-2">{contact}</div>
        ) : (
          <div className="flex justify-center text-xs sm:col-start-2">
            <InlineButton
              tone="muted"
              onClick={() => {
                // The next account must not see this one's messages.
                clearCloudMessages();
                void send({ type: "signOut" });
              }}
            >
              <T>Sign out</T>
            </InlineButton>
          </div>
        )}
      </div>
    </>
  );
}
