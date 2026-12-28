import { use, useEffect, useRef, useState } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronUpIcon } from "lucide-react";
import {
  messageThreadChip,
  messageThreadUpdate,
  type messageThreadWorkers,
} from "@t3tools/client-runtime/side-thread";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { cn } from "~/lib/utils";
import { tickTextContent } from "../../lib/tickTextContent";
import { Button, InlineButton } from "../ui/button";
import { ActivityStrip } from "./ActivityStrip";
import { formatCompactElapsedSeconds } from "./AgentElapsed";
import { AgentTroubleStatus } from "./AgentTroubleStatus";
import { ComposerBanner } from "./ComposerBanner";
import { ESCAPE_LAYER_SELECTOR } from "./composerFocusRedirect";
import { LiquidMark } from "../LiquidMark";
import { MessageThreads } from "./messageThreads";
import type { TimelineRowSharedState } from "./timelineRowContext";
import { setActivityStepper } from "./activityPanelHost";
import { activityStepTarget, type ActivityStep } from "./activityNavigation.logic";

type Roster = ReturnType<typeof messageThreadWorkers>;
type Worker = Roster["active"][number];

/**
 * Opening is one motion: the count slides to the center, and on the way rises with the tray.
 * Closing runs it backwards. The two overlap, so the count turns the corner without stopping.
 */
const SLIDE =
  "transition-[translate,opacity] duration-300 ease-glide delay-190 group-data-open/jobs:delay-0 motion-reduce:transition-none";
const RISE =
  "transition-[translate,rotate] duration-360 ease-in-out delay-0 group-data-open/jobs:delay-130 motion-reduce:transition-none";

/**
 * Above the input: whether the agent itself is at work, and how much runs in the background. Only
 * the agent's own work moves, so motion always means it is busy.
 */
export function WorkerActivity({
  roster,
  working,
  onOpenThread,
  onOpenWorkers,
  onStopWorker,
}: {
  roster: Roster;
  /** The agent itself is at work; its workers don't count. */
  working: boolean;
  onOpenThread: TimelineRowSharedState["onOpenThread"];
  onOpenWorkers: () => void;
  onStopWorker?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const threads = use(MessageThreads);
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  /** Inline no thread opens, so the shortcut goes on from the one it last went to. */
  const lastStepRef = useRef<string | null>(null);
  const threadKey = threads ? scopedThreadKey(threads.parent) : null;
  const count = roster.active.length;
  // The next worker to start shouldn't bring back a tray the user left open.
  if (open && !count) setOpen(false);
  /** The next/previous update shortcut walks the threads that hold more than the chat shows. */
  const stepThrough = (step: ActivityStep) => {
    if (!threads) return;
    const updates = [...threads.roots.values()]
      .filter((root) => root.laterReplyTimes.length > 0 || messageThreadChip(root) !== null)
      .map((root) => ({ id: root.rootId, at: messageThreadUpdate(root).at }))
      .toSorted((a, b) => b.at - a.at);
    const current = threads.inline ? lastStepRef.current : threads.openRootId;
    const target = activityStepTarget(updates, current, step);
    // Past the end, the next press starts over.
    lastStepRef.current = target?.id ?? null;
    if (target) threads.open(target.id);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registry entry for the next/previous update shortcut in ChatView, held until unmount; re-registered each render so it sees the current list
  useEffect(() => {
    if (!threadKey) return;
    setActivityStepper(threadKey, stepThrough);
    return () => setActivityStepper(threadKey, null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document keydown listener while the tray is open
  useEffect(() => {
    const toggle = toggleRef.current;
    if (!open || !toggle) return;
    const owner = toggle.ownerDocument;
    // Wherever focus is: unclaimed, Escape would stop the agent.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (owner.querySelector(ESCAPE_LAYER_SELECTOR)) return;
      event.preventDefault();
      setOpen(false);
      // A closed tray can't hold focus.
      if (toggle.closest("[data-open]")?.contains(owner.activeElement)) toggle.focus();
    };
    owner.addEventListener("keydown", onKeyDown);
    return () => owner.removeEventListener("keydown", onKeyDown);
  }, [open]);
  /** Undefined in Context's main chat for work no message asked for: its raw thread isn't for users. */
  const workerOpener = (worker: Worker) => {
    if (threads) {
      const { rootId } = worker;
      return rootId ? () => threads.open(rootId) : undefined;
    }
    const { remote, child } = worker;
    if (child) return () => onOpenThread(child);
    if (remote) return () => onOpenThread(remote.threadId, remote.environmentId);
    return onOpenWorkers;
  };
  // Other threads show their own work at the end of the timeline.
  const trouble = threads?.trouble ?? null;
  const status = threads !== null && trouble === null && working;
  if (!count && !status && !trouble && (threads || !roster.recent.length)) return null;
  return (
    <ActivityStrip>
      {trouble ? (
        // On its own line above the count, with room to wrap: it can end in when to continue. Taller
        // than the strip's backdrop is made for, so it brings its own; the open tray takes its place.
        <div
          className={cn(
            "bg-background transition-opacity duration-300 motion-reduce:transition-none",
            count && "pb-7",
            open && "opacity-0",
          )}
        >
          <AgentTroubleStatus trouble={trouble} />
        </div>
      ) : null}
      <div
        data-open={open || undefined}
        className={cn(
          "group/jobs pointer-events-none @container [--contrast-ring:var(--muted-foreground)] [--ring:var(--muted-foreground)]",
          count
            ? // Cut off where the tray tucks behind the input, so nothing waiting to rise shows below it.
              "absolute inset-x-0 bottom-0 overflow-clip [overflow-clip-margin:calc(1rem+1px)] [--chat-composer-drawer-inset:1.375rem]"
            : "flex-1",
        )}
      >
        {/* The row and the tray rise as one. As tall as the tray, so at rest it sits down by its own
            height, less the row. */}
        <div
          className={cn(
            count && "flow-root translate-y-[calc(100%-2rem)] group-data-open/jobs:translate-y-0",
            RISE,
          )}
        >
          <div
            className={cn(
              "flex items-center gap-1.5",
              count && "absolute inset-x-0 top-0 z-1 h-8 px-2 pt-1 pb-1",
            )}
          >
            {status ? (
              <span
                role="status"
                className={cn(
                  "flex items-center gap-1 font-medium group-data-open/jobs:translate-x-5",
                  SLIDE,
                )}
              >
                <LiquidMark className="size-5" />
                <T>Working</T>
              </span>
            ) : null}
            {count ? (
              <>
                {status ? (
                  <span
                    aria-hidden
                    className={cn("mx-1 h-3 w-px bg-border group-data-open/jobs:opacity-0", SLIDE)}
                  />
                ) : null}
                {/* Fills the rest of the row, so its own width gives the distance to the center. */}
                <div
                  className={cn(
                    "min-w-fit flex-1 group-data-open/jobs:translate-x-[calc(100%+0.5rem-50cqw)]",
                    SLIDE,
                  )}
                >
                  <div className={cn("w-fit group-data-open/jobs:-translate-x-1/2", SLIDE)}>
                    <InlineButton
                      ref={toggleRef}
                      tone="ghost"
                      aria-expanded={open}
                      className="pointer-events-auto"
                      onClick={() => setOpen(!open)}
                    >
                      {gt`${{ count }} in background`}
                      {/* An svg turned by itself would repaint every frame. */}
                      <span aria-hidden className={cn("group-data-open/jobs:rotate-180", RISE)}>
                        <ChevronUpIcon className="size-3" />
                      </span>
                    </InlineButton>
                  </div>
                </div>
              </>
            ) : threads ? null : (
              <Button
                size="compact"
                variant="ghost-muted"
                className="pointer-events-auto"
                onClick={onOpenWorkers}
              >
                <T>Recently finished</T>
              </Button>
            )}
          </div>
          {count ? (
            // Comes up under the row while the count slides across, so the count always has it behind.
            <ComposerBanner.Attachment
              // Out of reach rather than hidden: a hidden element can't be slid by the compositor.
              inert={!open}
              className={cn("translate-y-13 group-data-open/jobs:translate-y-0", SLIDE)}
            >
              <ComposerBanner.Root
                role="group"
                aria-label={gt`In background`}
                // It covers messages, which would show through the glass.
                className="pointer-events-auto [--glass-opacity:100%] before:backdrop-filter-none"
              >
                {/* Room for the row. */}
                <div className="h-7" />
                <ComposerBanner.Scroll>
                  <ul>
                    {roster.active.map((worker, i) => (
                      <WorkerRow
                        key={worker.key}
                        name={worker.title || gt`Worker ${{ number: i + 1 }}`}
                        startedAt={worker.startedAt}
                        onOpen={workerOpener(worker)}
                        onStop={
                          onStopWorker && worker.child
                            ? onStopWorker.bind(null, worker.child)
                            : undefined
                        }
                      />
                    ))}
                  </ul>
                </ComposerBanner.Scroll>
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          ) : null}
        </div>
      </div>
    </ActivityStrip>
  );
}

/** One worker: its title opens its thread where it has one to show, and Stop takes the place of its running time on hover. */
function WorkerRow({
  name,
  startedAt,
  onOpen,
  onStop,
}: {
  name: string;
  startedAt: number | null;
  onOpen: (() => void) | undefined;
  onStop: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <li className="group/worker relative mx-1.5 flex h-9 items-center gap-3 border-t border-border/60 text-sm">
      {onOpen ? (
        <button
          type="button"
          className="min-w-0 flex-1 cursor-pointer truncate text-start outline-none after:absolute after:inset-0 focus-visible:underline"
          onClick={onOpen}
        >
          {name}
        </button>
      ) : (
        <span className="min-w-0 flex-1 truncate">{name}</span>
      )}
      <span className="grid shrink-0 items-center justify-items-end *:col-start-1 *:row-start-1">
        {startedAt === null ? null : (
          <span
            className={
              onStop &&
              "transition-opacity group-focus-within/worker:opacity-0 group-hover/worker:opacity-0 pointer-coarse:opacity-0"
            }
          >
            <span
              // Whole minutes, so the list stays still.
              ref={tickTextContent((nowMs) => {
                const seconds = (nowMs - startedAt) / 1000;
                return seconds < 60
                  ? m(msg({ context: "elapsed time, under a minute" })`<1m`)
                  : formatCompactElapsedSeconds(seconds, m);
              }, true)}
              className="text-muted-foreground text-xs tabular-nums"
            />
          </span>
        )}
        {onStop ? (
          <span className="relative z-1 opacity-0 transition-opacity group-focus-within/worker:opacity-100 group-hover/worker:opacity-100 pointer-coarse:opacity-100">
            <Button
              size="xs"
              variant="glass-outline"
              aria-label={gt`Stop ${{ name }}`}
              onClick={onStop}
            >
              <T context="verb, stops a background job">Stop</T>
            </Button>
          </span>
        ) : null}
      </span>
    </li>
  );
}
