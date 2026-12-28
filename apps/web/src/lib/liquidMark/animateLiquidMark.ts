import { liquidMarkRenderer } from "./renderer";
import { LiquidMarkSimulation, Shapes } from "./simulation";

/** Width of the still logo's viewBox. */
const UNITS_ACROSS = 48;
const SMALL_MARK_PX = 32;

/**
 * Ref callback that brings a still logo to life. `mark` holds the logo as an SVG with a 48-unit
 * viewBox; a canvas covers it while the liquid moves. The SVG is what shows with reduced motion,
 * without WebGL 2, and until the first frame.
 */
export function animateLiquidMark(mark: HTMLElement | null) {
  const view = mark?.ownerDocument.defaultView;
  const still = mark?.querySelector("svg");
  if (!mark || !view || !still || typeof IntersectionObserver === "undefined") return;

  const canvas = mark.ownerDocument.createElement("canvas");
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
  const context = canvas.getContext("2d");
  const reducedMotion = view.matchMedia("(prefers-reduced-motion: reduce)");
  const shapes = new Shapes();
  let simulation = new LiquidMarkSimulation();
  let visible = false;
  let frame = 0;
  let previous = 0;

  const showStill = () => {
    canvas.remove();
    still.style.visibility = "";
    simulation = new LiquidMarkSimulation();
  };

  const tick = (now: number) => {
    // The boot screen is replaced without anyone calling the cleanup.
    if (!mark.isConnected) return stop();
    frame = view.requestAnimationFrame(tick);
    // Half the frames are plenty for a mark this small, and faster displays gain nothing.
    const interval = 1000 / (mark.offsetWidth < SMALL_MARK_PX ? 30 : 60);
    const elapsed = now - previous;
    if (elapsed < interval - 4) return;
    previous = now;

    const renderer = liquidMarkRenderer();
    const pixels = Math.round(mark.offsetWidth * view.devicePixelRatio);
    if (!renderer || !context) return stop();
    if (pixels === 0) return;
    if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
    // A slow frame slows the liquid down instead of making it jump.
    simulation.advance(Math.min(elapsed, 50) / 1000);
    simulation.draw(shapes);
    // Read every frame, so the liquid follows a theme change.
    const { color } = view.getComputedStyle(mark);
    if (!renderer.paint(context, shapes, UNITS_ACROSS, color)) return showStill();
    if (!canvas.isConnected) {
      mark.append(canvas);
      still.style.visibility = "hidden";
    }
  };

  const update = () => {
    view.cancelAnimationFrame(frame);
    if (reducedMotion.matches) return showStill();
    if (!visible) return;
    previous = view.performance.now();
    frame = view.requestAnimationFrame(tick);
  };

  const observer = new IntersectionObserver((entries) => {
    visible = entries.at(-1)?.isIntersecting ?? false;
    update();
  });
  observer.observe(mark);
  reducedMotion.addEventListener("change", update);

  function stop() {
    view?.cancelAnimationFrame(frame);
    observer.disconnect();
    reducedMotion.removeEventListener("change", update);
    showStill();
  }
  return stop;
}
