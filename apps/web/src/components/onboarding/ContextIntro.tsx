/**
 * The two setup pages that explain Context instead of asking for something: how a request becomes
 * work, and that Context also starts things itself. Each drawing plays once and then rests on its
 * finished picture, which is all that shows with reduced motion. The captions say everything the
 * drawings do, so screen readers skip the drawings.
 */
import { T, useGT } from "gt-react";
import { CalendarClockIcon, CheckIcon, LoaderCircleIcon, SunriseIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { SetupScreen, type SetupStepProps } from "../chat/ContextSetupScreen";
import { AGENT_FILL } from "../chat/TimelineRowParts";
import { AntigravityIcon, ClaudeAI, type Icon, OpenAI } from "../Icons";
import { Button } from "../ui/button";
import "./context-intro.css";

type IntroStepProps = Pick<SetupStepProps, "onBack" | "onNext">;

/** There is nothing to do on these pages, so nothing to skip. */
function IntroScreen({
  title,
  line,
  onBack,
  onNext,
  children,
}: IntroStepProps & { title: string; line: ReactNode; children: ReactNode }) {
  return (
    <SetupScreen
      title={title}
      line={line}
      onBack={onBack}
      next={
        <Button size="sm-pill" variant="inverse" onClick={onNext}>
          <T>Continue</T>
        </Button>
      }
    >
      {children}
    </SetupScreen>
  );
}

/** Context's mark: the one you talk to, with the others around it. */
function ContextMark() {
  return (
    <svg viewBox="0 0 32 32" className="size-7 fill-foreground">
      <circle cx="16" cy="16" r="4.6" />
      {[0, 45, 90, 135, 180, 225, 270, 315].map((angle) => (
        <circle key={angle} cx="16" cy="3.4" r="2.5" transform={`rotate(${angle} 16 16)`} />
      ))}
    </svg>
  );
}

/** A message, wordless unless what it says matters to the drawing. */
function Bubble({
  from,
  intro,
  children,
}: {
  from: "user" | "context";
  /** Its part in the drawing's timeline, if it arrives during it. */
  intro?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-intro={intro}
      className={cn(
        "flex min-h-7 w-fit max-w-full flex-col justify-center gap-1.5 rounded-2xl px-3 py-1.5 text-xs",
        from === "user" ? "self-end bg-sent-message text-sent-message-foreground" : AGENT_FILL,
      )}
    >
      {children}
    </div>
  );
}

/** A line of a message, without its words. */
function Line({ className }: { className: string }) {
  return <span className={cn("h-1.5 max-w-full rounded-full bg-current/25", className)} />;
}

function Worker({
  icon: WorkerIcon,
  name,
  intro,
  status = <CheckIcon className="size-4" />,
}: {
  icon: Icon;
  /** A product's name, which is the same in every language. */
  name: string;
  intro?: string;
  status?: ReactNode;
}) {
  return (
    <div data-intro={intro} className="flex items-center gap-2.5">
      <WorkerIcon className="size-5 shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
      <span className="grid size-4 shrink-0 text-muted-foreground *:col-start-1 *:row-start-1">
        {status}
      </span>
    </div>
  );
}

function Captions({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-2 gap-x-8">{children}</dl>;
}

function Caption({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div>
      <dt className="font-medium">{title}</dt>
      <dd className="mt-0.5 text-pretty text-muted-foreground">{children}</dd>
    </div>
  );
}

/** You ask in the one chat, a worker does it on the AI you named, and the answer comes back there. */
export function HowItWorksStep({ onBack, onNext }: IntroStepProps) {
  const gt = useGT();
  return (
    <IntroScreen
      title={gt`How I work`}
      line={<T>You talk to me, your main assistant. I hand tasks to workers.</T>}
      onBack={onBack}
      onNext={onNext}
    >
      <div
        aria-hidden
        className="mb-6 grid h-40 grid-cols-[minmax(0,1fr)_1.75rem_2.75rem_9rem] select-none"
      >
        {/* The chat goes on above what fits here. */}
        <div className="flex flex-col justify-end gap-1.5 overflow-hidden mask-t-from-55% pe-4">
          <Bubble from="context">
            <Line className="w-20" />
          </Bubble>
          <Bubble from="user">
            <Line className="w-28" />
          </Bubble>
          <Bubble from="context">
            <Line className="w-36" />
          </Bubble>
          <Bubble from="user" intro="ask">
            <T>Use ChatGPT for this.</T>
          </Bubble>
          <Bubble from="context" intro="answer">
            <Line className="w-24" />
          </Bubble>
        </div>
        <div className="relative self-center">
          <span
            data-intro="mark"
            className="absolute -inset-1.5 rounded-full border-2 border-foreground/40"
          />
          <ContextMark />
        </div>
        <svg
          viewBox="0 0 44 160"
          fill="none"
          strokeWidth="2"
          strokeLinecap="round"
          className="h-40 w-11 stroke-foreground/30"
        >
          <path d="M7 80C26 80 18 27 37 27" />
          <path d="M7 80H37" />
          <path
            d="M7 80C26 80 18 133 37 133"
            pathLength={1}
            strokeDasharray="1 2"
            data-intro="hand-over"
          />
          {/* The finished work on its way back. */}
          <circle r="3.5" stroke="none" data-intro="bring-back" className="fill-foreground" />
        </svg>
        <div className="grid grid-cols-1 grid-rows-3">
          <Worker icon={AntigravityIcon} name="Antigravity" />
          <Worker icon={ClaudeAI} name="Claude" />
          <Worker
            icon={OpenAI}
            name="ChatGPT"
            intro="worker"
            status={
              <>
                <LoaderCircleIcon data-intro="working" className="size-4" />
                <CheckIcon data-intro="worked" className="size-4" />
              </>
            }
          />
        </div>
      </div>
      <Captions>
        <Caption title={<T>One ongoing chat</T>}>
          <T>It never starts over, and I remember what matters.</T>
        </Caption>
        <Caption title={<T>Workers for every task</T>}>
          <T>Each can use any AI you've connected. Just tell me which.</T>
        </Caption>
      </Captions>
    </IntroScreen>
  );
}

/** A mark on the week's line, lit as the line reaches it, and what Context says at that point. */
function Moment({
  icon: MomentIcon,
  intro,
  children,
}: {
  icon: typeof SunriseIcon;
  intro: "morning" | "scheduled";
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col items-start justify-end gap-3">
      <Bubble from="context" intro={`${intro}-message`}>
        {children}
      </Bubble>
      <span className="relative -ms-2 bg-background px-2">
        <span
          data-intro={intro}
          className="absolute inset-x-1 -inset-y-1 rounded-full border-2 border-foreground/40"
        />
        <MomentIcon className="size-5" />
      </span>
    </div>
  );
}

/** Time passes, and Context speaks up without having been asked. */
export function ProactivityStep({ onBack, onNext }: IntroStepProps) {
  const gt = useGT();
  return (
    <IntroScreen
      title={gt`I don't wait to be asked`}
      line={<T>Sometimes I'll message you first.</T>}
      onBack={onBack}
      onNext={onNext}
    >
      <div aria-hidden className="relative mb-3 grid h-20 grid-cols-2 gap-x-8 select-none">
        <div className="absolute inset-x-0 bottom-2.25 h-0.5 overflow-hidden bg-border">
          <div data-intro="time" className="h-full bg-foreground/40" />
        </div>
        <Moment icon={SunriseIcon} intro="morning">
          <Line className="w-36" />
          <Line className="w-24" />
        </Moment>
        <Moment icon={CalendarClockIcon} intro="scheduled">
          <Line className="w-32" />
          <Line className="w-20" />
        </Moment>
      </div>
      <Captions>
        <Caption title={<T>Weekday mornings</T>}>
          <T>I check whether I can help with anything. If not, I stay quiet.</T>
        </Caption>
        <Caption title={<T>On a schedule</T>}>
          <T>Ask once for something every Friday, and I'll keep doing it.</T>
        </Caption>
      </Captions>
      <p className="mt-5 text-muted-foreground">
        <T>I always ask before I contact anyone for you.</T>
      </p>
    </IntroScreen>
  );
}
