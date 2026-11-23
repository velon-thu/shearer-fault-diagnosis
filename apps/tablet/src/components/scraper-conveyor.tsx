import { useLayoutEffect, useRef } from "react";
import type { MachineMotion } from "@shearer/contracts";

const pitch = 176; // One pan of conveyor-pan.svg, in drawing pixels.

export function ScraperConveyor({ pose }: { pose: MachineMotion | null }) {
  const strip = useRef<HTMLDivElement>(null);
  const phase = useRef(0);
  const direction = pose?.direction;
  const speed = pose?.speedMmin;

  useLayoutEffect(() => {
    const el = strip.current;
    if (!el || speed == null || speed <= 0 || (direction !== "right" && direction !== "left")) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    // In the machine's frame the pans pass the shoes opposite to the measured travel.
    const step = direction === "right" ? -pitch : pitch;
    const duration = 4000 / Math.min(8, Math.max(.5, speed));
    let slide: Animation | undefined;
    const stop = () => {
      if (!slide) return;
      const progress = slide.effect?.getComputedTiming().progress ?? 0;
      phase.current = (phase.current + step * progress) % pitch;
      el.style.transform = `translateX(${phase.current}px)`;
      slide.cancel();
      slide = undefined;
    };
    const sync = () => {
      stop();
      if (motion.matches) return;
      slide = el.animate([
        { transform: `translateX(${phase.current}px)` },
        { transform: `translateX(${phase.current + step}px)` },
      ], { duration, iterations: Infinity, easing: "linear" });
    };
    sync();
    motion.addEventListener("change", sync);
    return () => {
      motion.removeEventListener("change", sync);
      stop();
    };
  }, [direction, speed]);

  return (
    <div className="model-conveyor" role="img" aria-label="导向滑靴下方的刮板运输机">
      <div className="model-conveyor-strip" ref={strip} />
    </div>
  );
}
