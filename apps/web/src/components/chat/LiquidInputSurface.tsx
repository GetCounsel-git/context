import { useId, useLayoutEffect, useRef, type ReactNode } from "react";

import { liquidInput } from "~/lib/liquidInput";
import { cn } from "~/lib/utils";

/** Keeps an input's contents inside the pill while Send is out: the drop's width and its gap. */
export const LIQUID_INPUT_ROOM = "me-12.75";

/**
 * The desktop input's pill, behind its contents, and the send button that splits off its end. Fills
 * the nearest positioned parent, whose size never changes with `sendOut`.
 */
export function LiquidInputSurface({
  sendOut,
  sendRef,
  className,
  children,
}: {
  sendOut: boolean;
  /** Receives the element the send button goes in, when it isn't given as `children`. */
  sendRef?: (element: HTMLElement | null) => void;
  className?: string;
  children?: ReactNode;
}) {
  const inkId = useId();
  const surfaceRef = useRef<SVGSVGElement>(null);
  const buttonRef = useRef<HTMLDivElement>(null);
  const liquidRef = useRef<ReturnType<typeof liquidInput>>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the frame loop that draws the pill
  useLayoutEffect(() => {
    if (!surfaceRef.current || !buttonRef.current) return;
    const liquid = liquidInput(surfaceRef.current, buttonRef.current);
    liquidRef.current = liquid;
    return liquid.dispose;
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the drawn motion, which React does not render
  useLayoutEffect(() => liquidRef.current?.setOut(sendOut), [sendOut]);
  return (
    <>
      <svg
        ref={surfaceRef}
        aria-hidden
        className="pointer-events-none absolute inset-0 z-0 size-full overflow-visible text-sent-message drop-shadow-xs dark:drop-shadow-none rtl:-scale-x-100"
      >
        <radialGradient id={inkId} gradientUnits="userSpaceOnUse">
          <stop stopColor="currentColor" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </radialGradient>
        <path className="fill-(--chat-composer-glass-surface)/(--glass-opacity) stroke-(--chat-composer-contrast-outline)" />
        <path fill={`url(#${inkId})`} stroke={`url(#${inkId})`} />
      </svg>
      <div
        ref={buttonRef}
        data-send-out={sendOut || undefined}
        className={cn("absolute end-0 bottom-0 z-20 size-10.25", className)}
      >
        <div ref={sendRef} className="contents">
          {children}
        </div>
      </div>
    </>
  );
}
