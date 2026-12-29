import { useEffect, useRef, type RefObject } from "react";

/** What the stack clears: the Updates tray at the sidebar's foot. */
export type ToastStackFloor = {
  trayRef: { readonly current: HTMLElement | null };
  subscribe: (listener: () => void) => () => void;
  /**
   * The operator's pointer or keyboard is on the tray, or the notification
   * being sent is about something they did there.
   */
  inUse: () => boolean;
};

const GAP_PX = 8;

/**
 * How far up the stack starts, so its lowest card ends above the tray.
 * `trayTop` is undefined when no tray is on screen.
 */
export function toastStackLift(input: {
  trayTop: number | undefined;
  viewportHeight: number;
  edge: number;
}): number {
  if (input.trayTop === undefined) return 0;
  return Math.max(0, input.viewportHeight - input.trayTop + GAP_PX - input.edge);
}

/**
 * Keeps the stack above the Updates tray without ever moving a card the
 * operator might be reaching for (see `toast-stack-placement.ts`). The lift
 * changes only while the stack is empty, or while the operator is using the
 * tray itself, as when they open it. An offer that arrives beside an approval
 * may sit under the approval until it closes: the blocking card wins.
 */
export function useToastStackLift(
  stackRef: RefObject<HTMLElement | null>,
  floor: ToastStackFloor | undefined,
  /** Settings or another layer covers the sidebar, so there is no tray to clear. */
  covered: boolean,
): void {
  const coveredRef = useRef(covered);
  const applyRef = useRef<() => void>(undefined);
  useEffect(() => {
    coveredRef.current = covered;
    applyRef.current?.();
  }, [covered]);

  useEffect(() => {
    const stack = stackRef.current;
    if (!stack || !floor) return undefined;
    let applied = 0;
    let observed: HTMLElement | null = null;
    // Read when the store speaks: by the frame that measures, a quick pointer
    // may have left and a tap always has.
    let operatorActed = false;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => apply());

    const apply = () => {
      const tray = floor.trayRef.current;
      if (tray !== observed) {
        if (observed) observer?.unobserve(observed);
        if (tray) observer?.observe(tray);
        observed = tray;
      }
      const empty = stack.getBoundingClientRect().height <= 0;
      if (!empty && !operatorActed && !floor.inUse()) return;
      // A hidden sidebar leaves the tray mounted with no box.
      const box = coveredRef.current ? undefined : tray?.getBoundingClientRect();
      const edge = Number.parseFloat(getComputedStyle(stack).getPropertyValue("--app-toast-stack-edge"));
      const lift = toastStackLift({
        trayTop: box && box.height > 0 ? box.top : undefined,
        viewportHeight: window.innerHeight,
        edge: Number.isFinite(edge) ? edge : 0,
      });
      if (lift === applied) return;
      applied = lift;
      stack.style.setProperty("--app-toast-stack-lift", `${lift}px`);
    };

    applyRef.current = apply;
    observer?.observe(stack);
    // The store publishes before React commits the tray, so measure after.
    let frame: number | undefined;
    const schedule = () => {
      operatorActed ||= floor.inUse();
      frame ??= window.requestAnimationFrame(() => {
        frame = undefined;
        apply();
        operatorActed = false;
      });
    };
    const unsubscribe = floor.subscribe(schedule);
    window.addEventListener("resize", apply);
    apply();
    return () => {
      applyRef.current = undefined;
      unsubscribe();
      window.removeEventListener("resize", apply);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [floor, stackRef]);
}
