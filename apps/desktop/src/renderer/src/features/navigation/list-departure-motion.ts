import { departureDelayMs, type ListChoreographyTiming } from "./list-choreography";

/**
 * The DOM side of list choreography (`list-choreography.ts`): rows that
 * leave a filtered list fold into an envelope, are sealed, fly to the readout
 * of where they went and puff out; rows that move slide from where they were.
 * Everything here is a one-shot Web Animation: nothing loops, so nothing keeps
 * the compositor awake once it ends.
 */

export type ListDepartureReason = "progress" | "read" | "moved";

const ROW_SELECTOR = "[data-thread-row-key]";
const DEPARTING_ATTRIBUTE = "data-list-departing";
const SLIDE_MS = 340;
const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
const LETTER = { width: 58, height: 38 };

function canAnimate(element: Element): boolean {
  return typeof (element as HTMLElement).animate === "function";
}

export function listMotion(): "full" | "calm" | "reduced" {
  if (typeof window === "undefined") return "reduced";
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true) return "reduced";
  return document.documentElement.dataset.motion === "calm" ? "calm" : "full";
}

function rowElements(container: ParentNode): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(ROW_SELECTOR)];
}

/** Each row's top before a structural commit. */
export function measureListRows(container: HTMLElement | null): Map<string, number> | undefined {
  if (!container) return undefined;
  const tops = new Map<string, number>();
  for (const row of rowElements(container)) {
    const key = row.dataset.threadRowKey;
    if (key && !tops.has(key)) tops.set(key, row.getBoundingClientRect().top);
  }
  return tops;
}

/** Slide every row that moved from where it was before the commit. */
export function slideListRows(container: HTMLElement | null, before: unknown): void {
  if (!container || !(before instanceof Map) || listMotion() === "reduced") return;
  // A drag positions rows itself.
  if (container.closest(".is-pointer-dragging") || container.querySelector(".is-pointer-dragging")) return;
  for (const row of rowElements(container)) {
    const key = row.dataset.threadRowKey;
    const top = key === undefined ? undefined : (before as Map<string, number>).get(key);
    if (top === undefined || !canAnimate(row)) continue;
    const dy = top - row.getBoundingClientRect().top;
    if (Math.abs(dy) < 0.5) continue;
    row.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
      { duration: SLIDE_MS, easing: EASE_OUT },
    );
  }
}

/** Departed rows that matched again are shown again. */
export function settleListDepartures(container: HTMLElement | null): void {
  for (const row of container?.querySelectorAll(`[${DEPARTING_ATTRIBUTE}]`) ?? []) {
    row.removeAttribute(DEPARTING_ATTRIBUTE);
  }
}

function center(element: Element): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

/**
 * Envelopes draw inside the sidebar, so the copied row keeps its sidebar-scoped
 * styles; they are fixed-position, so the scroll region never clips them.
 */
function motionHost(row: Element): HTMLElement {
  return row.closest<HTMLElement>(".sidebar") ?? document.body;
}

function buildEnvelope(row: HTMLElement): HTMLElement {
  const rect = row.getBoundingClientRect();
  const envelope = document.createElement("div");
  envelope.className = "list-envelope";
  envelope.setAttribute("aria-hidden", "true");
  envelope.inert = true;
  Object.assign(envelope.style, {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  });
  const paper = document.createElement("div");
  paper.className = "list-envelope__paper";
  const copy = row.cloneNode(true) as HTMLElement;
  // A picture of the row, not a second row: nothing that finds, names or
  // focuses rows may find this one.
  for (const element of [copy, ...copy.querySelectorAll("*")]) {
    for (const name of element.getAttributeNames()) {
      if (name === "id" || name === "role" || name === "tabindex" || name.startsWith("data-") || name.startsWith("aria-")) {
        element.removeAttribute(name);
      }
    }
  }
  paper.append(copy);
  const flap = document.createElement("div");
  flap.className = "list-envelope__flap";
  const seal = document.createElement("div");
  seal.className = "list-envelope__seal";
  envelope.append(paper, flap, seal);
  motionHost(row).append(envelope);
  return envelope;
}

function puff(at: { x: number; y: number }, bump: Element | null, host: HTMLElement): void {
  const pieces: HTMLElement[] = [];
  for (let index = 0; index < 7; index += 1) {
    const piece = document.createElement("div");
    piece.className = "list-envelope-puff";
    piece.setAttribute("aria-hidden", "true");
    Object.assign(piece.style, { left: `${at.x}px`, top: `${at.y}px` });
    host.append(piece);
    pieces.push(piece);
    const angle = (index / 7) * Math.PI * 2 + 0.4;
    const distance = 14 + (index % 3) * 4;
    if (!canAnimate(piece)) {
      piece.remove();
      continue;
    }
    const animation = piece.animate([
      { transform: "translate(0, 0) scale(1)", opacity: 0.9 },
      { transform: `translate(${Math.cos(angle) * distance}px, ${Math.sin(angle) * distance}px) scale(0.3)`, opacity: 0 },
    ], { duration: 420, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)" });
    animation.onfinish = () => piece.remove();
    animation.oncancel = () => piece.remove();
  }
  const ring = document.createElement("div");
  ring.className = "list-envelope-ring";
  ring.setAttribute("aria-hidden", "true");
  Object.assign(ring.style, { left: `${at.x}px`, top: `${at.y}px` });
  host.append(ring);
  if (canAnimate(ring)) {
    const animation = ring.animate(
      [{ transform: "scale(0.4)", opacity: 0.9 }, { transform: "scale(2.6)", opacity: 0 }],
      { duration: 460, easing: "ease-out" },
    );
    animation.onfinish = () => ring.remove();
    animation.oncancel = () => ring.remove();
  } else {
    ring.remove();
  }
  if (bump && canAnimate(bump)) {
    bump.animate(
      [{ transform: "scale(1)" }, { transform: "scale(1.3)" }, { transform: "scale(1)" }],
      { duration: 300, easing: EASE_OUT },
    );
  }
}

/**
 * Fold `row` into an envelope, seal it and send it to `target` (or off to the
 * side when there is none), in `durationMs`. Calm motion folds and fades in
 * place.
 */
function sendEnvelope(
  row: HTMLElement,
  options: { durationMs: number; delayMs: number; target: Element | null; calm: boolean },
): void {
  const envelope = buildEnvelope(row);
  if (!canAnimate(envelope)) {
    envelope.remove();
    return;
  }
  const rect = row.getBoundingClientRect();
  const foldLeft = rect.left + 20;
  const foldTop = rect.top + (rect.height - LETTER.height) / 2;
  const timing = { duration: options.durationMs, delay: options.delayMs, fill: "forwards" as const };
  const folded = { left: `${foldLeft}px`, top: `${foldTop}px`, width: `${LETTER.width}px`, height: `${LETTER.height}px`, borderRadius: "4px" };
  const fold = envelope.animate([
    { offset: 0, left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, borderRadius: "7px", easing: EASE_OUT },
    { offset: 0.22, ...folded },
    // Without an end frame the size eases back to the inline one.
    { offset: 1, ...folded },
  ], timing);
  envelope.querySelector<HTMLElement>(".list-envelope__paper")?.animate(
    [{ offset: 0, opacity: 1 }, { offset: 0.16, opacity: 0 }, { offset: 1, opacity: 0 }], timing);
  envelope.querySelector<HTMLElement>(".list-envelope__flap")?.animate([
    { offset: 0, transform: "perspective(120px) rotateX(-178deg)", opacity: 0 },
    { offset: 0.2, transform: "perspective(120px) rotateX(-178deg)", opacity: 1 },
    { offset: 0.34, transform: "perspective(120px) rotateX(0deg)", opacity: 1, easing: "ease-in" },
    { offset: 1, transform: "perspective(120px) rotateX(0deg)", opacity: 1 },
  ], timing);
  envelope.querySelector<HTMLElement>(".list-envelope__seal")?.animate([
    { offset: 0, transform: "scale(0)" },
    { offset: 0.34, transform: "scale(0)" },
    { offset: 0.42, transform: "scale(1.35)" },
    { offset: 0.47, transform: "scale(1)" },
    { offset: 1, transform: "scale(1)" },
  ], timing);

  const start = { x: foldLeft + LETTER.width / 2, y: foldTop + LETTER.height / 2 };
  if (options.calm) {
    envelope.animate([{ offset: 0, opacity: 1 }, { offset: 0.6, opacity: 1 }, { offset: 1, opacity: 0 }], { ...timing, composite: "add" });
  } else {
    const end = options.target
      ? center(options.target)
      : { x: rect.right + 40, y: rect.top - 24 };
    // A lob toward the destination: the control point sits above the midpoint.
    const control = { x: (start.x + end.x) / 2, y: Math.min(start.y, end.y) - 36 };
    const along = (u: number) => ({
      x: (1 - u) ** 2 * start.x + 2 * (1 - u) * u * control.x + u * u * end.x,
      y: (1 - u) ** 2 * start.y + 2 * (1 - u) * u * control.y + u * u * end.y,
    });
    const flight: Keyframe[] = [
      { offset: 0, transform: "translate(0, 0) scale(1) rotate(0deg)" },
      { offset: 0.5, transform: "translate(0, 0) scale(1) rotate(0deg)", easing: "ease-in-out" },
    ];
    for (const u of [0.25, 0.5, 0.75, 1]) {
      const point = along(u);
      flight.push({
        offset: 0.5 + 0.36 * u,
        transform: `translate(${point.x - start.x}px, ${point.y - start.y}px) scale(${1 - 0.62 * u}) rotate(${-14 * Math.sin(u * Math.PI)}deg)`,
      });
    }
    flight.push({ offset: 0.9, transform: `translate(${end.x - start.x}px, ${end.y - start.y}px) scale(0)` });
    flight.push({ offset: 1, transform: `translate(${end.x - start.x}px, ${end.y - start.y}px) scale(0)` });
    envelope.animate(flight, { ...timing, composite: "add" });
    envelope.animate(
      [{ offset: 0, opacity: 1 }, { offset: 0.86, opacity: 1 }, { offset: 0.9, opacity: 0 }, { offset: 1, opacity: 0 }],
      { ...timing, composite: "add" },
    );
    const host = motionHost(row);
    window.setTimeout(() => puff(end, options.target, host), options.delayMs + options.durationMs * 0.87);
  }
  fold.onfinish = () => envelope.remove();
  fold.oncancel = () => envelope.remove();
}

/**
 * Start the departures of the rows showing these threads. Each row's slot
 * stays (hidden) until the list commits; its envelope flies independently.
 */
export function departListRows(
  container: HTMLElement | null,
  threadKeys: readonly string[],
  options: {
    timing: ListChoreographyTiming;
    reasons: ReadonlyMap<string, ListDepartureReason>;
    /** Where a thread that started a turn goes: the Attention tab's readouts. */
    progressTarget: Element | null;
  },
): void {
  if (!container) return;
  const motion = listMotion();
  const keys = new Set(threadKeys);
  // Only a row the operator can see is sent off; one scrolled out of view
  // just leaves, rather than flying in from outside the list.
  const visible = container.getBoundingClientRect();
  let index = 0;
  for (const row of rowElements(container)) {
    const key = row.dataset.threadKey;
    if (!key || !keys.has(key) || row.hasAttribute(DEPARTING_ATTRIBUTE)) continue;
    const rect = row.getBoundingClientRect();
    const onScreen = rect.height > 0 && rect.bottom > visible.top && rect.top < visible.bottom;
    if (motion !== "reduced" && onScreen) {
      sendEnvelope(row, {
        durationMs: options.timing.departMs,
        // Only envelopes take turns; a row that just leaves waits for none.
        delayMs: departureDelayMs(index, options.timing),
        target: options.reasons.get(key) === "progress" ? options.progressTarget : null,
        calm: motion === "calm",
      });
      index += 1;
    }
    row.setAttribute(DEPARTING_ATTRIBUTE, "true");
  }
}
