import {
  markdownMinimapPreview,
  resolveTimelineMinimapPreview,
  type KnowsModel,
  type TimelineMinimapItem,
} from "./timelineMinimapItems";
import { modelMentionKey, modelMentionKeysAtom } from "./ModelMentionChip";
import { messageThreadUpdate } from "@t3tools/client-runtime/side-thread";
import { MessageThreads } from "./messageThreads";
import { ThreadStatusChip } from "./MessageThreadStatus";
import {
  Fragment,
  use,
  useImperativeHandle,
  useRef,
  useState,
  type AnimationEvent,
  type ComponentProps,
  type MouseEvent,
  type Ref,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkCount,
  resolveTimelineMinimapMarkIndex,
  resolveTimelineMinimapNavigationInteractive,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS,
  type TimelineMinimapIndexRange,
} from "./MessagesTimeline.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { useStableCallback } from "~/hooks/useStableCallback";

// A release outside the window can skip `mouseup`, so the next button-free
// `mousemove` also counts.
function onMouseButtonsReleased(target: HTMLElement, onRelease: () => void): () => void {
  const view = target.ownerDocument.defaultView ?? window;
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return;
    stop();
    onRelease();
  };
  const stop = () => {
    view.removeEventListener("mouseup", check);
    view.removeEventListener("mousemove", check);
  };
  view.addEventListener("mouseup", check);
  view.addEventListener("mousemove", check);
  return stop;
}

type MinimapControl = "rail" | "previous" | "next";

const FRESH_NEWS_GRACE_MS = 10_000;
const currentEpochMs = () => Date.now();
const ASSISTANT_MESSAGE_LABEL = msg("Assistant message");

/** Marks of running jobs grow and shrink together, whenever each job started. */
function synchronizeJobMarks(event: AnimationEvent<HTMLElement>) {
  if (!event.animationName.startsWith("minimap-job")) return;
  for (const animation of event.currentTarget.getAnimations({ subtree: true })) {
    if ("animationName" in animation && animation.animationName === event.animationName)
      animation.startTime = 0;
  }
}

interface TimelineMinimapViewportState {
  readonly visibleStartId: string | null;
  readonly visibleEndId: string | null;
  readonly strictVisibleStartId: string | null;
  readonly strictVisibleEndId: string | null;
  readonly currentId: string | null;
  readonly atEnd: boolean;
}

const EMPTY_VIEWPORT_STATE: TimelineMinimapViewportState = {
  visibleStartId: null,
  visibleEndId: null,
  strictVisibleStartId: null,
  strictVisibleEndId: null,
  currentId: null,
  atEnd: false,
};

export function TimelineMinimap({
  ref,
  environmentId,
  scrollNode,
  hasPersistentGutter,
  hitStrip: { left: hitStripLeft, width: hitStripWidth },
  items,
  stripMap: _stripMap,
  onMarksRegroup,
  onSelect,
}: {
  environmentId: EnvironmentId;
  scrollNode: HTMLElement;
  hasPersistentGutter: boolean;
  hitStrip: { left: number; width: number };
  ref: Ref<{
    setViewport(state: TimelineMinimapViewportState): void;
    step(direction: "previous" | "next"): boolean;
  }>;
  items: ReadonlyArray<TimelineMinimapItem>;
  stripMap: Map<string, HTMLSpanElement>;
  /** A rail resize moved items to other strips, so their in-view state is stale. */
  onMarksRegroup: () => void;
  onSelect: (item: TimelineMinimapItem) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = use(RegistryContext);
  const [mountedAt] = useState(currentEpochMs);
  const [dismissedNewsIds, setDismissedNewsIds] = useState<ReadonlySet<string>>(() => new Set());
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  // Owned here by stable item ids so scroll re-renders only the minimap and history prepends never
  // shift highlights for a frame.
  const [viewport, setViewportState] = useState<TimelineMinimapViewportState>(EMPTY_VIEWPORT_STATE);

  const [railHeight, setRailHeight] = useState(0);
  // A rail too short for every item groups neighbours onto one strip; the pointer and
  // keyboard still resolve single items.
  const markCount = resolveTimelineMinimapMarkCount(items.length, railHeight);
  const handleRailResize = useStableCallback((height: number) => {
    setRailHeight(height);
    if (resolveTimelineMinimapMarkCount(items.length, height) !== markCount) onMarksRegroup();
  });
  const railRef = (node: HTMLDivElement | null) => {
    if (!node) return;
    setRailHeight(node.getBoundingClientRect().height);
    return observeResize(node, ([entry]) => {
      if (entry) handleRailResize(entry.contentRect.height);
    });
  };

  const pressedOnStripRef = useRef(false);
  const [passThrough, setPassThrough] = useState(false);
  // The painted layer is not a descendant of the hit targets, so CSS :hover and :focus can't reach it.
  const [hoveredControl, setHoveredControl] = useState<MinimapControl | null>(null);
  const [focus, setFocus] = useState<{ control: MinimapControl; visible: boolean } | null>(null);
  const trackControl = (control: MinimapControl) => {
    const updateFocus = (event: SyntheticEvent<HTMLElement>) =>
      setFocus({
        control,
        visible: event.currentTarget.matches(":focus-visible, :has(:focus-visible)"),
      });
    return {
      onMouseEnter: () => setHoveredControl(control),
      onMouseLeave: () => setHoveredControl(null),
      onFocus: updateFocus,
      // A key press makes a mouse-focused control :focus-visible without another focus event.
      onKeyDown: updateFocus,
      onBlur: () => setFocus(null),
    };
  };

  const threads = use(MessageThreads);
  const threadRootIdOf = (item: TimelineMinimapItem) =>
    item.threadRootId === undefined ? item.id : item.threadRootId;
  const isUnread = (item: TimelineMinimapItem) => {
    const rootId = threadRootIdOf(item);
    return rootId !== null && threads?.isUnread(rootId) === true;
  };
  const hasRunningJob = (item: TimelineMinimapItem) => {
    const rootId = threadRootIdOf(item);
    return rootId !== null && (threads?.roots.get(rootId)?.workers.size ?? 0) > 0;
  };
  /** An unread thread previews what arrived, not its first answer. Inline, that has its own mark. */
  const readModelCatalog = (): KnowsModel => {
    const keys = registry.get(modelMentionKeysAtom(environmentId));
    return (instanceId, model) => keys.has(modelMentionKey(instanceId, model));
  };
  const previewOf = (item: TimelineMinimapItem | null) => {
    if (!item) return null;
    const rootId = threadRootIdOf(item);
    const latest =
      rootId !== null && !threads?.inline && isUnread(item)
        ? threads?.roots.get(rootId)?.latestReply
        : undefined;
    if (item.fromAssistant) {
      if (latest && latest.id !== item.id) {
        const heading = markdownMinimapPreview(item.assistantText, readModelCatalog);
        const body = markdownMinimapPreview(latest.text, readModelCatalog);
        return {
          heading,
          fallbackHeading: heading === null && body === null ? ("assistant" as const) : null,
          body,
        };
      }
      const body = markdownMinimapPreview(latest?.text ?? item.assistantText, readModelCatalog);
      return {
        heading: null,
        fallbackHeading: body === null ? ("assistant" as const) : null,
        body,
      };
    }
    const resolved = resolveTimelineMinimapPreview(
      latest ? { ...item, assistantText: latest.text } : item,
      readModelCatalog,
    );
    return {
      heading: resolved?.userText ?? null,
      fallbackHeading: resolved?.userText === null ? ("user" as const) : null,
      body: resolved?.assistantText ?? null,
    };
  };
  const updatedAt = (item: TimelineMinimapItem) => {
    const rootId = threadRootIdOf(item);
    const root = rootId === null ? undefined : threads?.roots.get(rootId);
    return root ? messageThreadUpdate(root).at : 0;
  };
  const newest =
    items
      .filter((item) => {
        const rootId = threadRootIdOf(item);
        return rootId !== null && threads?.hasUpdate(rootId);
      })
      .toSorted((a, b) => updatedAt(b) - updatedAt(a))[0] ?? null;
  const newestIndex = newest === null ? -1 : items.indexOf(newest);
  const newestRootId = newest === null ? null : threadRootIdOf(newest);
  const newsRoot = newestRootId === null ? undefined : threads?.roots.get(newestRootId);
  const newsId = newsRoot?.latestId ?? null;
  const newsAt = newest ? updatedAt(newest) : 0;
  // Announce only updates that arrive after mount, and never replay once faded or dismissed.
  const news =
    newest && newsId && newsAt >= mountedAt - FRESH_NEWS_GRACE_MS && !dismissedNewsIds.has(newsId)
      ? previewOf(newest)
      : null;
  const dismissNews = (id: string) =>
    setDismissedNewsIds((previous) => (previous.has(id) ? previous : new Set(previous).add(id)));
  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const activeItem = previewOf(
    resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null),
  );
  const navigationInteractive =
    resolveTimelineMinimapNavigationInteractive(hitStripWidth) && !passThrough;
  const activeTopPercent =
    resolvedActiveIndex === null
      ? 0
      : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length);
  const itemIndexById = new Map(items.map((item, index) => [item.id, index]));
  const resolveIdRange = (
    startId: string | null,
    endId: string | null,
  ): TimelineMinimapIndexRange | null => {
    const start = startId === null ? undefined : itemIndexById.get(startId);
    const end = endId === null ? undefined : itemIndexById.get(endId);
    if (start === undefined && end === undefined) return null;
    if (start === undefined) return { start: end!, end: end! };
    if (end === undefined) return { start, end: start };
    return start <= end ? { start, end } : { start: end, end: start };
  };
  const resolvedCurrentIndex =
    viewport.currentId === null ? null : (itemIndexById.get(viewport.currentId) ?? null);
  const previousItem =
    resolvedCurrentIndex === null ? null : (items[resolvedCurrentIndex - 1] ?? null);
  const nextItem =
    resolvedCurrentIndex === null || viewport.atEnd
      ? null
      : (items[resolvedCurrentIndex + 1] ?? null);
  const currentMarkedIndex = resolvedCurrentIndex ?? 0;
  // A focused button that becomes disabled loses focus without a blur event.
  if (
    (focus?.control === "previous" && previousItem === null) ||
    (focus?.control === "next" && nextItem === null)
  ) {
    setFocus(null);
  }
  useImperativeHandle(ref, () => ({
    setViewport: (next) => {
      setViewportState((previous) =>
        previous.visibleStartId === next.visibleStartId &&
        previous.visibleEndId === next.visibleEndId &&
        previous.strictVisibleStartId === next.strictVisibleStartId &&
        previous.strictVisibleEndId === next.strictVisibleEndId &&
        previous.currentId === next.currentId &&
        previous.atEnd === next.atEnd
          ? previous
          : next,
      );
    },
    step: (direction) => {
      const item = direction === "previous" ? previousItem : nextItem;
      if (item) onSelect(item);
      return item !== null;
    },
  }));

  const marks: TimelineMinimapItem[][] = Array.from({ length: markCount }, () => []);
  for (const [index, item] of items.entries()) {
    marks[resolveTimelineMinimapMarkIndex(index, items.length, markCount)]?.push(item);
  }
  const resolvedVisibleRange = resolveIdRange(viewport.visibleStartId, viewport.visibleEndId);
  const resolvedStrictVisibleRange = resolveIdRange(
    viewport.strictVisibleStartId,
    viewport.strictVisibleEndId,
  );
  const visibleMarkStart =
    resolvedVisibleRange === null
      ? null
      : resolveTimelineMinimapMarkIndex(resolvedVisibleRange.start, items.length, markCount);
  const visibleMarkEnd =
    resolvedVisibleRange === null
      ? null
      : resolveTimelineMinimapMarkIndex(resolvedVisibleRange.end, items.length, markCount);
  const newsInView =
    newest !== null &&
    newestIndex >= 0 &&
    ((resolvedStrictVisibleRange !== null &&
      newestIndex >= resolvedStrictVisibleRange.start &&
      newestIndex <= resolvedStrictVisibleRange.end) ||
      (viewport.atEnd && newest.rowIndex >= 0 && newestIndex === items.length - 1));
  const activeMarkIndex =
    resolvedActiveIndex === null
      ? null
      : resolveTimelineMinimapMarkIndex(resolvedActiveIndex, items.length, markCount);

  const resolveActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length,
      railTop: rect.top,
      railHeight: rect.height,
      pointerY: event.clientY,
    });
  };

  const updateActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const nextIndex = resolveActiveIndexFromPointer(event);
    setActiveIndex(nextIndex);
  };

  const moveActiveIndex = (delta: number) => {
    setActiveIndex((current) => {
      const base = current ?? currentMarkedIndex;
      return Math.max(0, Math.min(items.length - 1, base + delta));
    });
  };

  if (items.length < TIMELINE_MINIMAP_MIN_ITEMS) {
    return null;
  }

  const railControl = trackControl("rail");
  // A drag that started in the messages, such as a text selection, passes through.
  const dragPassThrough = {
    onMouseDown: (event: MouseEvent<HTMLElement>) => {
      if (pressedOnStripRef.current) return;
      pressedOnStripRef.current = true;
      onMouseButtonsReleased(event.currentTarget, () => {
        pressedOnStripRef.current = false;
      });
    },
    onMouseMove: (event: MouseEvent<HTMLElement>) => {
      if (event.buttons === 0 || pressedOnStripRef.current || passThrough) return;
      setPassThrough(true);
      onMouseButtonsReleased(event.currentTarget, () => setPassThrough(false));
    },
  };
  const hitArea = (
    <div
      className={cn(
        "pointer-events-none absolute bottom-0 h-[calc(100cqh+var(--chat-header-height,0px))] w-18",
        // Align to the viewport edge even when the scroller's lane insets differ.
        "left-[calc(50%-50cqw+(var(--chat-lane-inset-end,0px)-var(--chat-lane-inset-start,0px))/2+var(--desktop-chat-skew,0px))]",
        !hasPersistentGutter && "hidden [@media(pointer:fine)]:block",
      )}
      data-testid="timeline-minimap"
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
    >
      <div className="relative h-full w-full select-none">
        <div
          className={cn(
            "absolute top-1/2 -translate-y-1/2",
            hitStripWidth > 0 && !passThrough ? "pointer-events-auto" : "pointer-events-none",
          )}
          ref={railRef}
          {...dragPassThrough}
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            left: hitStripLeft,
            width: hitStripWidth,
          }}
        >
          <TimelineMinimapNavigationButton
            direction="previous"
            disabled={previousItem === null}
            controlProps={trackControl("previous")}
            interactive={navigationInteractive}
            onClick={() => {
              if (previousItem) onSelect(previousItem);
            }}
          />
          <button
            aria-label={gt`Jump to message: ${{
              text:
                activeItem?.heading ??
                activeItem?.body ??
                (activeItem?.fallbackHeading === "assistant"
                  ? m(ASSISTANT_MESSAGE_LABEL)
                  : gt`User message`),
            }}`}
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none"
            onBlur={() => {
              railControl.onBlur();
              setActiveIndex(null);
            }}
            onClick={(event) => {
              const withoutPointer = event.detail === 0;
              const nextIndex = withoutPointer
                ? (resolvedActiveIndex ?? currentMarkedIndex)
                : resolveActiveIndexFromPointer(event);
              const selectedItem = nextIndex === null ? null : (items[nextIndex] ?? null);
              if (selectedItem) onSelect(selectedItem);
              if (!withoutPointer) event.currentTarget.blur();
            }}
            onFocus={(event) => {
              railControl.onFocus(event);
              setActiveIndex((current) => current ?? currentMarkedIndex);
            }}
            // Capture so Escape dismisses the preview before embedded side-chat bubble listeners.
            onKeyDownCapture={(event) => {
              if (event.key !== "Escape" || activeItem === null || event.defaultPrevented) return;
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              event.stopPropagation();
              setActiveIndex(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveActiveIndex(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveActiveIndex(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(items.length - 1);
              }
            }}
            onMouseEnter={railControl.onMouseEnter}
            onMouseLeave={() => {
              railControl.onMouseLeave();
              setActiveIndex(null);
            }}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return;
              updateActiveIndexFromPointer(event);
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          />
          <TimelineMinimapNavigationButton
            direction="next"
            disabled={nextItem === null}
            controlProps={trackControl("next")}
            interactive={navigationInteractive}
            onClick={() => {
              if (nextItem) onSelect(nextItem);
            }}
          />
        </div>
      </div>
    </div>
  );
  return (
    <>
      {createPortal(
        <div
          data-timeline-minimap-portal
          className="pointer-events-none visible sticky bottom-0 z-40 h-0"
        >
          {hitArea}
        </div>,
        scrollNode,
      )}
      {/* Everything visible is painted outside the scroller, or macOS scroll bounce drags it with the messages. */}
      <div
        className={cn(
          "pointer-events-none absolute bottom-0 left-0 top-[calc(-1*var(--chat-header-height,0px))] z-40 select-none",
          !hasPersistentGutter &&
            "hidden transition-opacity duration-150 [@media(pointer:fine)]:block",
          !hasPersistentGutter && hoveredControl === null && focus === null && "opacity-0",
        )}
      >
        <div
          className="absolute top-1/2 -translate-y-1/2"
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            left: hitStripLeft,
          }}
        >
          {focus?.control === "rail" && focus.visible ? (
            <span
              className="absolute inset-y-0 left-0 ring-2 ring-inset ring-ring/70"
              style={{ width: hitStripWidth }}
            />
          ) : null}
          {(["previous", "next"] as const).map((direction) => (
            <TimelineMinimapNavigationIcon
              key={direction}
              direction={direction}
              disabled={(direction === "previous" ? previousItem : nextItem) === null}
              hovered={hoveredControl === direction}
              focused={focus?.control === direction}
              focusVisible={focus?.control === direction && focus.visible}
            />
          ))}
          {marks.map((markItems, index) => {
            const top = `${resolveTimelineMinimapTopPercent(index, markCount)}%`;
            const activeDistance =
              activeMarkIndex === null ? null : Math.abs(index - activeMarkIndex);
            const inView =
              visibleMarkStart !== null &&
              visibleMarkEnd !== null &&
              index >= visibleMarkStart &&
              index <= visibleMarkEnd;
            const lit = markItems.some(isUnread);
            // Unread marks and the ones the pointer enlarges keep their own look.
            const showsJob =
              !lit &&
              (activeDistance === null || activeDistance > 2) &&
              markItems.some(hasRunningJob);
            return (
              <Fragment key={markItems[0]?.id ?? index}>
                {/* Compositor-friendly on purpose: in-view state and the hover fisheye animate constantly
                    (every scroll tick and streaming update flips a band of strips), so the strip
                    animates only transform and opacity. */}
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full transition-transform duration-150 after:absolute after:inset-0 after:rounded-full after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100",
                    lit
                      ? "h-[3px] bg-info after:bg-info"
                      : activeDistance === 0
                        ? "bg-muted-foreground/60 after:bg-foreground/55"
                        : "bg-muted-foreground/25 after:bg-foreground/55",
                    activeDistance === 0
                      ? "scale-x-100"
                      : activeDistance === 1 || lit
                        ? "scale-x-[0.667]"
                        : activeDistance === 2
                          ? "scale-x-[0.417]"
                          : "scale-x-[0.333]",
                    // On screen, the mark never drops below the shade that says so.
                    showsJob &&
                      "[--minimap-job-rest:0.3] data-[in-view=true]:[--minimap-job-rest:0.55] after:bg-foreground motion-safe:animate-minimap-job motion-safe:after:animate-minimap-job-glow motion-reduce:scale-x-[0.875] motion-reduce:after:opacity-100!",
                  )}
                  data-in-view={inView ? "true" : "false"}
                  data-minimap-strip
                  onAnimationStart={synchronizeJobMarks}
                  style={{ top }}
                />
                {news && newest && newsId && markItems.includes(newest) ? (
                  // Shows once when something arrives, unless its message or first reply is on screen.
                  // Uses `invisible` instead of `hidden` (display:none) so scrolling never restarts the animation.
                  // Painted over the strip rather than inside it, so it takes its own clicks.
                  <button
                    key={newsId}
                    type="button"
                    tabIndex={-1}
                    data-minimap-news
                    data-in-view={newsInView ? "true" : "false"}
                    onAnimationEnd={() => dismissNews(newsId)}
                    onMouseEnter={railControl.onMouseEnter}
                    onMouseLeave={railControl.onMouseLeave}
                    onMouseMove={dragPassThrough.onMouseMove}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      dragPassThrough.onMouseDown(event);
                    }}
                    onWheel={({ ctrlKey, deltaX, deltaY }) => {
                      // Outside the scroller, so a scroll that starts here is handed to it.
                      if (ctrlKey || Math.abs(deltaY) <= Math.abs(deltaX)) return;
                      scrollNode.dispatchEvent(new WheelEvent("wheel", { deltaY }));
                      scrollNode.scrollBy({ top: deltaY, behavior: "instant" });
                    }}
                    onClick={() => {
                      dismissNews(newsId);
                      onSelect(newest);
                    }}
                    className={cn(
                      passThrough ? "pointer-events-none" : "pointer-events-auto",
                      "absolute left-7 block cursor-pointer border bg-popover w-max max-w-72 -translate-y-1/2 animate-minimap-news rounded-xl px-3 py-2 text-left text-popover-foreground text-xs shadow-lg shadow-black/20 data-[in-view=true]:invisible data-[in-view=true]:pointer-events-none",
                      activeItem !== null && "invisible pointer-events-none",
                    )}
                    style={{ top }}
                  >
                    {news.heading !== null || news.fallbackHeading !== null ? (
                      <span dir="auto" className="block truncate font-medium">
                        {news.heading ??
                          (news.fallbackHeading === "assistant" ? (
                            m(ASSISTANT_MESSAGE_LABEL)
                          ) : (
                            <T>User message</T>
                          ))}
                      </span>
                    ) : null}
                    {newsRoot?.waitingKind ? (
                      <span
                        className={cn(
                          "block",
                          (news.heading !== null || news.fallbackHeading !== null) && "mt-1",
                        )}
                      >
                        <ThreadStatusChip chip={newsRoot.waitingKind} />
                      </span>
                    ) : news.body ? (
                      <span
                        dir="auto"
                        className={cn(
                          "block truncate",
                          news.heading === null && news.fallbackHeading === null
                            ? "font-medium"
                            : "text-muted-foreground",
                        )}
                      >
                        {news.body}
                      </span>
                    ) : null}
                  </button>
                ) : null}
              </Fragment>
            );
          })}
          {activeItem ? (
            // Display-only: it overlaps the message column, and the strip keeps tracking beneath it.
            <span
              className="absolute left-8 w-80 -translate-y-1/2"
              style={{ top: `${activeTopPercent}%` }}
            >
              <span className="dropdown-glass block rounded-xl p-3 text-left text-popover-foreground shadow-xl shadow-black/25">
                {activeItem.heading !== null || activeItem.fallbackHeading !== null ? (
                  <span
                    dir="auto"
                    className="block max-w-full truncate text-sm font-medium leading-5"
                  >
                    {activeItem.heading ??
                      (activeItem.fallbackHeading === "assistant" ? (
                        m(ASSISTANT_MESSAGE_LABEL)
                      ) : (
                        <T>User message</T>
                      ))}
                  </span>
                ) : null}
                {activeItem.body ? (
                  <span
                    dir="auto"
                    className={cn(
                      "line-clamp-3 max-h-[3.75rem] text-sm leading-5",
                      activeItem.heading === null && activeItem.fallbackHeading === null
                        ? "text-popover-foreground"
                        : "mt-1 text-muted-foreground",
                    )}
                  >
                    {activeItem.body}
                  </span>
                ) : null}
              </span>
            </span>
          ) : null}
        </div>
      </div>
    </>
  );
}

const NAVIGATION_PLACEMENT = {
  previous: "absolute left-1 z-10 inline-flex -translate-x-1/2 bottom-[calc(100%+6px)]",
  next: "absolute left-1 z-10 inline-flex -translate-x-1/2 top-[calc(100%+6px)]",
};

/** The invisible hit target; `TimelineMinimapNavigationIcon` paints it. */
function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  controlProps,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  controlProps: ComponentProps<"span">;
  onClick: () => void;
}) {
  const gt = useGT();
  const previous = direction === "previous";
  const label = previous ? gt`Previous turn` : gt`Next turn`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            {...controlProps}
            className={cn(
              NAVIGATION_PLACEMENT[direction],
              "opacity-0",
              interactive ? "pointer-events-auto" : "pointer-events-none",
            )}
          />
        }
      >
        <Button
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          size="icon-micro"
          type="button"
          variant="ghost-muted"
        />
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  );
}

function TimelineMinimapNavigationIcon({
  direction,
  disabled,
  hovered,
  focused,
  focusVisible,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  hovered: boolean;
  focused: boolean;
  focusVisible: boolean;
}) {
  const Icon = direction === "previous" ? ChevronUpIcon : ChevronDownIcon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        NAVIGATION_PLACEMENT[direction],
        "rounded-sm transition-opacity duration-150",
        focusVisible && "ring-2 ring-inset ring-ring",
        hovered || focused ? "opacity-100" : "opacity-0",
      )}
      data-minimap-navigation-icon={direction}
    >
      <Button
        aria-disabled={disabled}
        data-pressed={hovered && !disabled ? "" : undefined}
        render={<span />}
        size="icon-micro"
        variant="ghost-muted"
      >
        <Icon className="size-4 text-foreground/90" />
      </Button>
    </span>
  );
}
