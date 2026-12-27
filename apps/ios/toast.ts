import { icon } from "./images";

const shownMs = 5000;
/** How long one that waited under another stays, once it is on top. */
export const revealMs = 4000;

export type Said = {
  action?: { label: string; run(): void };
  /** Something did not happen. A check mark would say that it did. */
  warn?: boolean;
  /** Why, in a sentence of its own. It is never cut. */
  why?: string;
};

export type Kept = Said & {
  /** What this is about. A newer line about the same thing replaces it. */
  key: string;
  /** How long to offer the action, with a bar that shows what is left. Without it, the line stays until it says something else. */
  ms?: number;
  /** The control that was used is gone, and it had the focus. */
  focus?: boolean;
};

type Line = Said & { text: string; key?: string; ms?: number; total?: number };

// Newest first, and only the first is on screen. A line that is only words
// gives way to the next one. A line with something to take back never does: it
// waits under the others with its time stopped, and the one on top says so.
const lines: Line[] = [];
let node: HTMLElement | undefined, shown: Line | undefined;
let timer: ReturnType<typeof setTimeout> | undefined, since = 0;
let pressed = false, watching = false;
let sheets: MutationObserver | undefined;

/**
 * Say what an action did after its own control is gone. It sits above the
 * controls of whatever screen is up, and takes no tap but its own.
 */
export function toast(text: string, { action, warn, why }: Said = {}) {
  const line: Line = { text, warn, why, ms: action ? shownMs * 2 : shownMs };
  if (action) line.action = { label: action.label, run: () => { drop(line); action.run(); } };
  put(line);
}

/** Say something that must not be lost to the next line. The answer changes what it says, or takes it away. */
export function keepToast(text: string, { focus, ...said }: Kept) {
  const line: Line = { text, ...said, total: said.ms };
  for (const other of lines.filter(({ key }) => key === line.key)) lines.splice(lines.indexOf(other), 1);
  put(line, focus && (!document.activeElement || document.activeElement === document.body));
  return {
    /** Say something else in its place, on top. Nothing, when a newer line about the same thing took over. */
    say(text: string, { ms, action, warn, why }: Omit<Kept, "key" | "focus"> = {}) {
      if (!lines.includes(line)) return;
      lines.splice(lines.indexOf(line), 1);
      pause();
      Object.assign(line, { text, ms, total: ms, action, warn, why });
      put(line);
    },
    /** The rest is only news. */
    end(text: string, said?: Said) {
      if (!lines.includes(line)) return;
      const held = shown === line && focused();
      lines.splice(lines.indexOf(line), 1);
      toast(text, said);
      if (held) node?.focus({ preventScroll: true });
    },
  };
}

/** Take away what is only news. */
export function hideToast() {
  const news = lines.find(({ key }) => key === undefined);
  if (news) drop(news);
}

/** Take away what is about something that is gone. */
export function dropToasts(about: (key: string) => boolean) {
  for (const line of lines.filter(({ key }) => key !== undefined && about(key))) drop(line);
}

function put(line: Line, focus = false) {
  pause();
  const news = lines.findIndex(({ key }) => key === undefined);
  if (news >= 0) lines.splice(news, 1);
  lines.unshift(line);
  draw();
  if (focus) (node?.querySelector("button") ?? node)?.focus({ preventScroll: true });
}

function drop(line: Line) {
  const at = lines.indexOf(line);
  if (at < 0) return;
  if (line === shown) pause();
  lines.splice(at, 1);
  // Its time stopped when it was covered. Give it at least enough to be seen again.
  const next = lines[0];
  if (next && next !== shown && next.ms !== undefined && next.ms < revealMs) next.ms = next.total = revealMs;
  draw();
}

const focused = () => !!node?.contains(document.activeElement);

/** Whether the person is with it now, or cannot get to it. */
function held() {
  if (pressed || focused()) return true;
  // Only words lose nothing behind a sheet.
  return shown?.key !== undefined && (document.hidden || !!document.querySelector("dialog[open]"));
}

/** Stop the time, and keep what is left. */
function pause() {
  if (timer === undefined) return;
  clearTimeout(timer);
  timer = undefined;
  if (shown?.ms !== undefined) shown.ms = Math.max(0, shown.ms - (performance.now() - since));
}

function run() {
  if (!node || !shown) return;
  const still = held();
  node.classList.toggle("held", still);
  if (still) return pause();
  if (timer !== undefined || shown.ms === undefined) return;
  const line = shown;
  since = performance.now();
  timer = setTimeout(() => {
    timer = undefined;
    drop(line);
  }, line.ms);
}

function draw() {
  const line = lines[0], had = focused(), onButton = had && document.activeElement?.tagName === "BUTTON", same = line === shown;
  shown = line;
  if (!line) {
    node?.remove();
    node = undefined;
    pressed = false;
    sheets?.disconnect();
    sheets = undefined;
    return;
  }
  watch();
  // A finger on its way down on one line must never answer another.
  const box = same && node ? node : document.createElement("div");
  box.id = "toast";
  box.tabIndex = -1;
  box.classList.toggle("warn", !!line.warn);
  const words = document.createElement("div"), text = document.createElement("span");
  text.textContent = line.text;
  words.append(text);
  if (line.why) {
    const why = document.createElement("p");
    why.textContent = line.why;
    words.append(why);
  }
  const parts: Element[] = [icon("0 0 16 16", line.warn ? "M8 3.5v5.2M8 12v.2" : "m3 8.5 3.4 3.4L13 4.8"), words];
  const under = lines.length - 1;
  if (under) {
    const more = document.createElement("small");
    more.textContent = under + " more after this";
    words.append(more);
  }
  if (line.action) {
    const press = document.createElement("button");
    press.type = "button";
    press.textContent = line.action.label;
    press.onclick = line.action.run;
    parts.push(press);
  }
  if (line.total !== undefined && line.ms !== undefined) {
    const bar = document.createElement("i");
    bar.setAttribute("aria-hidden", "true");
    bar.style.animationDuration = line.total + "ms";
    bar.style.animationDelay = line.ms - line.total + "ms";
    parts.push(bar);
  }
  box.replaceChildren(...parts);
  if (box !== node) {
    pressed = false;
    box.addEventListener("pointerdown", () => { pressed = true; run(); });
    // A finger would leave the focus on the line, which then never went.
    box.addEventListener("mousedown", event => event.preventDefault());
    // VoiceOver moves the focus to the line it reads, and so does a keyboard.
    box.addEventListener("focusin", run);
    box.addEventListener("focusout", () => queueMicrotask(run));
    node?.remove();
    node = box;
    // VoiceOver reads what is added to a region that is already there.
    (document.getElementById("said") ?? document.body).append(box);
  }
  // Whoever was on it stays on it, but not on the button of another line.
  if (had) ((onButton && same && box.querySelector("button")) || box).focus({ preventScroll: true });
  place();
  run();
}

function watch() {
  // A sheet covers it, and everything but the sheet stops answering.
  if (!sheets && window.MutationObserver) {
    sheets = new window.MutationObserver(run);
    sheets.observe(document.body, { subtree: true, attributeFilter: ["open"] });
  }
  if (watching) return;
  watching = true;
  const moved = window.ResizeObserver && new window.ResizeObserver(place);
  for (const part of document.querySelectorAll("#receipt, #detail > footer, #dock")) moved?.observe(part);
  window.addEventListener("resize", place);
  document.addEventListener("visibilitychange", run);
  for (const end of ["pointerup", "pointercancel"]) window.addEventListener(end, () => { pressed = false; run(); });
}

/** Above the controls of the screen that is up, which can still be on its way in. */
function place() {
  if (!node) return;
  // A screen that slides away is still drawn, but it is no longer the screen.
  const above = document.body.classList.contains("has-detail") ? ["#receipt", "#detail > footer"] : ["#dock"];
  const tops = above.map(part => document.querySelector(part)?.getBoundingClientRect()).filter(box => !!box?.height).map(box => box!.top);
  node.style.bottom = tops.length ? Math.max(0, window.innerHeight - Math.min(...tops)) + 10 + "px" : "";
}
