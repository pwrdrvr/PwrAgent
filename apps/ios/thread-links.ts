const HOLD_MS = 500;
const SLOP = 10;

/**
 * A tap on a thread link opens its card. Holding it opens the thread. One set
 * of listeners serves every link, because a transcript replaces its messages.
 */
export function bindThreadLinks(surface: HTMLElement, signal: AbortSignal,
  tapped: (chip: HTMLElement) => void, held: (chip: HTMLElement) => void) {
  let press: { x: number; y: number; timer: ReturnType<typeof setTimeout> } | undefined;
  // Lifting the finger after a hold still sends a click.
  let spent: HTMLElement | undefined;
  // A listener takes only a signal of its own window, as in list-controls.
  const local = new window.AbortController();
  const options = { signal: local.signal };
  const linkAt = (event: Event) => (event.target as Element).closest<HTMLElement>("button[data-thread]") ?? undefined;
  const release = () => {
    clearTimeout(press?.timer);
    press = undefined;
  };
  surface.addEventListener("pointerdown", event => {
    release();
    spent = undefined;
    const chip = linkAt(event);
    if (!chip || event.isPrimary === false || event.button) return;
    press = { x: event.clientX, y: event.clientY, timer: setTimeout(() => {
      press = undefined;
      spent = chip;
      held(chip);
    }, HOLD_MS) };
  }, options);
  surface.addEventListener("pointermove", event => {
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > SLOP) release();
  }, options);
  // A finger that scrolls sends pointercancel. The transcript's own scrolling,
  // as an answer streams in, must not end a hold.
  for (const name of ["pointerup", "pointercancel"]) surface.addEventListener(name, release, options);
  signal.addEventListener("abort", () => { release(); local.abort(); }, { once: true });
  surface.addEventListener("click", event => {
    const chip = linkAt(event);
    if (!chip) return;
    const after = spent;
    spent = undefined;
    if (chip !== after) tapped(chip);
  }, options);
}
