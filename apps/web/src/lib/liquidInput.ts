import { observeResize } from "./observeResize";

/**
 * The input's pill and the send button that splits off its end like a drop. The pill pulls back
 * while the drop swells out of it, joined by a neck that thins and snaps. The motion follows
 * Tinycast's compact bar. Sizes are pixels; the layout around it leaves room for DROP + GAP.
 */
const DROP = 41;
const GAP = 10;
const ROOM = DROP + GAP;
const CORNER = 24;
/** The drop starts this small, inside the pill's end. */
const START_SCALE = 0.36;
/** How tightly the neck curves as it snaps: under half the gap, so a resting drop stands apart. */
const NECK = 4.5;

interface Spring {
  readonly response: number;
  readonly damping: number;
}
/** The pill's end overshoots a little, then settles. */
const PILL: Spring = { response: 0.44, damping: 0.62 };
const BUTTON: Spring = { response: 0.44, damping: 0.86 };

interface Motion {
  value: number;
  velocity: number;
}

function advance(motion: Motion, target: number, spring: Spring, seconds: number) {
  const frequency = (2 * Math.PI) / spring.response;
  const steps = Math.ceil(seconds / 0.004);
  const step = seconds / steps;
  for (let index = 0; index < steps; index += 1) {
    const pull = frequency * frequency * (target - motion.value);
    motion.velocity += (pull - 2 * spring.damping * frequency * motion.velocity) * step;
    motion.value += motion.velocity * step;
  }
  return Math.abs(target - motion.value) < 0.001 && Math.abs(motion.velocity) < 0.01;
}

interface Circle {
  readonly x: number;
  readonly y: number;
  readonly r: number;
}

/** Where a neck of radius `neck` touches the pill's end and the drop, above (-1) or below (1). */
function neckSide(end: number, corner: Circle, drop: Circle, neck: number, side: -1 | 1) {
  const reach = drop.r + neck;
  const touch = (x: number, y: number, pill: { x: number; y: number }) => ({
    y,
    pill,
    drop: {
      x: drop.x + ((x - drop.x) * drop.r) / reach,
      y: drop.y + ((y - drop.y) * drop.r) / reach,
    },
  });
  // Against the straight part of a tall pill's end.
  const x = end + neck;
  const y = drop.y + side * Math.sqrt(Math.max(0, reach ** 2 - (x - drop.x) ** 2));
  if (side * (y - corner.y) <= 0) return touch(x, y, { x: end, y });
  // Against its rounded corner.
  const dx = drop.x - corner.x;
  const dy = drop.y - corner.y;
  const distance = Math.hypot(dx, dy);
  const round = corner.r + neck;
  const along = (distance ** 2 + round ** 2 - reach ** 2) / (2 * distance);
  const off = round ** 2 - along ** 2;
  if (off < 0) return null;
  const out = side * Math.sqrt(off);
  const cx = corner.x + (along * dx - out * dy) / distance;
  const cy = corner.y + (along * dy + out * dx) / distance;
  return touch(cx, cy, {
    x: corner.x + ((cx - corner.x) * corner.r) / round,
    y: corner.y + ((cy - corner.y) * corner.r) / round,
  });
}

/** One outline around the pill and the drop while they touch, and two once they part. */
function outline(width: number, height: number, end: number, drop: Circle) {
  const r = Math.min(CORNER, height / 2) - 0.5;
  const right = end - 0.5;
  const bottom = height - 0.5;
  const top: Circle = { x: right - r, y: 0.5 + r, r };
  const low: Circle = { x: right - r, y: bottom - r, r };
  const arc = (radius: number, x: number, y: number, large = 0, sweep = 1) =>
    `A${radius} ${radius} 0 ${large} ${sweep} ${x} ${y}`;
  const start = `M${0.5 + r} 0.5H${top.x}`;
  const back = `${arc(r, low.x, bottom)}H${0.5 + r}${arc(r, 0.5, low.y)}V${top.y}${arc(r, 0.5 + r, 0.5)}Z`;
  const alone = `${start}${arc(r, right, top.y)}V${low.y}${back}`;

  const inside =
    drop.x <= low.x || Math.hypot(drop.x - low.x, drop.y - low.y) + drop.r <= low.r + 0.01;
  if (inside) return alone;

  const gap = drop.x - drop.r - right;
  // Wide while the drop is still coming out, tighter as it leaves.
  const neck = NECK + Math.min(9, Math.max(0, -gap) * 0.4);
  const above = neckSide(right, top, drop, neck, -1);
  const below = neckSide(right, low, drop, neck, 1);
  if (above && below && below.y - above.y > 2 * neck) {
    const angle = (point: { x: number; y: number }) =>
      Math.atan2(point.y - drop.y, point.x - drop.x);
    const turn = (angle(below.drop) - angle(above.drop) + 4 * Math.PI) % (2 * Math.PI);
    return [
      start,
      above.pill.y > top.y
        ? `${arc(r, right, top.y)}V${above.pill.y}`
        : arc(r, above.pill.x, above.pill.y),
      arc(neck, above.drop.x, above.drop.y, 0, 0),
      arc(drop.r, below.drop.x, below.drop.y, turn > Math.PI ? 1 : 0),
      arc(neck, below.pill.x, below.pill.y, 0, 0),
      below.pill.y < low.y ? `V${low.y}` : "",
      back,
    ].join("");
  }
  const far = drop.x + drop.r;
  return `${alone}M${far} ${drop.y}${arc(drop.r, drop.x - drop.r, drop.y)}${arc(drop.r, far, drop.y)}Z`;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/**
 * Draws the pill in `surface` and moves `button`, which rests in the layout at the pill's far end.
 * `surface` holds the pill's path, then one that inks the drop with the button's color through a
 * gradient, so the color bleeds into the neck. The first `setOut` shows its state at once; later
 * ones animate, and may interrupt each other.
 */
export function liquidInput(surface: SVGSVGElement, button: HTMLElement) {
  const [path, ink] = surface.querySelectorAll("path");
  const bleed = surface.querySelector("radialGradient")!;
  const view = surface.ownerDocument.defaultView!;
  const reducedMotion = view.matchMedia("(prefers-reduced-motion: reduce)");
  const pill: Motion = { value: 0, velocity: 0 };
  const drop: Motion = { value: 0, velocity: 0 };
  let target: number | null = null;
  let frame = 0;
  let previous = 0;

  const draw = () => {
    const width = surface.clientWidth;
    const height = surface.clientHeight;
    if (width === 0 || height === 0) return;
    const scale = START_SCALE + (1 - START_SCALE) * drop.value;
    const travel = ROOM * (1 - drop.value);
    const end = width - ROOM * pill.value;
    const circle = {
      x: width - DROP / 2 - travel,
      y: height - DROP / 2,
      r: (DROP / 2) * scale - 0.5,
    };
    const shape = outline(width, height, end, circle);
    path?.setAttribute("d", shape);
    ink?.setAttribute("d", shape);
    // Solid from the middle of a drop still coming out, and all of it once it has left. The pill's
    // end clears as the neck thins.
    const gap = circle.x - circle.r - end;
    const solid = Math.max(end - 7, circle.x - circle.r * clamp((gap + 20) / 26));
    const clear = Math.min(end, solid) - 8 * (1 - clamp(gap / 7));
    // Centered past the drop, so a tall pill's side stays clear above it.
    const center = Math.max(circle.x, end) + 2 * circle.r;
    bleed.setAttribute("cx", String(center));
    bleed.setAttribute("cy", String(circle.y));
    bleed.setAttribute("r", String(center - clear));
    bleed.firstElementChild?.setAttribute("offset", String((center - solid) / (center - clear)));
    // The button itself takes over once the drop is whole, to show its own states.
    ink?.setAttribute("opacity", String(drop.value === 1 ? 0 : clamp((drop.value - 0.4) / 0.25)));
    button.style.opacity = String(clamp((drop.value - 0.88) / 0.1));
    // Until it shows, it lies over the text, where a click means the caret.
    button.inert = target !== 1 || drop.value < 0.88;
    const towardPill = view.getComputedStyle(surface).direction === "rtl" ? travel : -travel;
    button.style.transform = drop.value === 1 ? "" : `translateX(${towardPill}px) scale(${scale})`;
  };

  const rest = () => {
    pill.value = drop.value = target ?? 0;
    pill.velocity = drop.velocity = 0;
    draw();
  };

  const tick = (now: number) => {
    // A slow frame slows the motion down instead of making it jump.
    const seconds = Math.min(now - previous, 32) / 1000;
    previous = now;
    const pillRests = advance(pill, target ?? 0, PILL, seconds);
    const dropRests = advance(drop, target ?? 0, BUTTON, seconds);
    if (pillRests && dropRests) {
      frame = 0;
      return rest();
    }
    draw();
    frame = view.requestAnimationFrame(tick);
  };

  const stopObserving = observeResize(surface, draw);
  return {
    setOut(out: boolean) {
      const first = target === null;
      target = out ? 1 : 0;
      if (first || reducedMotion.matches) {
        view.cancelAnimationFrame(frame);
        frame = 0;
        rest();
        return;
      }
      draw();
      if (frame === 0) {
        previous = view.performance.now();
        frame = view.requestAnimationFrame(tick);
      }
    },
    dispose() {
      view.cancelAnimationFrame(frame);
      stopObserving();
    },
  };
}
