import { useGT } from "gt-react";
import { animateLiquidMark } from "~/lib/liquidMark/animateLiquidMark";
import { STILL_DOTS } from "~/lib/liquidMark/simulation";
import { cn } from "~/lib/utils";

/** The dot logo as moving water, in the current text colour. Decorative: label it nearby. */
export function LiquidMark({ className }: { className?: string }) {
  return (
    <span
      ref={animateLiquidMark}
      aria-hidden="true"
      className={cn("relative block shrink-0", className)}
    >
      <svg viewBox="-24 -24 48 48" className="block size-full fill-current">
        {STILL_DOTS.map(({ x, y, radius }) => (
          <circle key={`${x},${y}`} cx={x} cy={y} r={radius} />
        ))}
      </svg>
    </span>
  );
}

/** A screen's loading state: the moving logo, centred and muted, with "Loading" for screen readers. */
export function LiquidLoading({ className }: { className?: string }) {
  const gt = useGT();
  return (
    <div role="status" className={cn("flex w-full justify-center py-10", className)}>
      <LiquidMark className="size-9 text-muted-foreground" />
      <span className="sr-only">{gt`Loading`}</span>
    </div>
  );
}
