import type { ReactNode } from "react";

/**
 * Holds a desktop chat's input over its messages, which scroll behind it and fade out at its top
 * edge, so nothing shows around or below it. The scrollbar's lane stays clear. Starts with a
 * STRIP_ROOM.
 */
export const COMPOSER_DOCK =
  "pointer-events-none absolute inset-x-0 bottom-0 before:absolute before:inset-y-0 before:start-0 before:end-(--app-scrollbar-width) before:-z-10 before:bg-background before:mask-t-from-[calc(100%-1.75rem)] before:mask-t-to-[calc(100%-0.875rem)]";

/**
 * Where the activity strip goes. It keeps the strip's height, so the strip never moves the chat, and
 * the chat scrolls with the pointer over anything but its buttons.
 */
export const STRIP_ROOM = "pointer-events-none min-h-7 [&_button]:pointer-events-auto";

/**
 * Plain status text above the input. The timeline scrolls behind it, so it fades what passes under
 * instead of sitting in a box of its own: solid to the middle of the text, gone just above it.
 */
export function ActivityStrip({ children }: { children: ReactNode }) {
  return (
    <div className="relative flex min-h-7 items-center gap-1.5 px-2 pb-1 text-foreground text-xs">
      <span
        aria-hidden
        className="pointer-events-none absolute -inset-x-2 -top-2 bottom-0 -z-10 bg-background mask-t-from-35% mask-t-to-100%"
      />
      {children}
    </div>
  );
}
