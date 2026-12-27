import { icon } from "./images";

const shownMs = 5000;
let watching = false;
let node: HTMLElement | undefined, timer: ReturnType<typeof setTimeout> | undefined;

export type Said = {
  action?: { label: string; run(): void };
  /** Something did not happen. A check mark would say that it did. */
  warn?: boolean;
};

/**
 * Say what an action did after its own control is gone. It sits above the
 * controls of whatever screen is up, and takes no tap but its own.
 */
export function toast(text: string, { action, warn = false }: Said = {}) {
  hideToast();
  if (!watching) {
    watching = true;
    const moved = window.ResizeObserver && new window.ResizeObserver(place);
    for (const part of document.querySelectorAll("#receipt, #detail > footer, #dock")) moved?.observe(part);
    window.addEventListener("resize", place);
  }
  const line = document.createElement("div");
  line.id = "toast";
  const words = document.createElement("span");
  words.textContent = text;
  line.classList.toggle("warn", warn);
  line.append(icon("0 0 16 16", warn ? "M8 3.5v5.2M8 12v.2" : "m3 8.5 3.4 3.4L13 4.8"), words);
  if (action) {
    const press = document.createElement("button");
    press.type = "button";
    press.textContent = action.label;
    press.onclick = () => {
      hideToast();
      action.run();
    };
    line.append(press);
  }
  node = line;
  // VoiceOver reads what is added to a region that is already there.
  (document.getElementById("said") ?? document.body).append(line);
  place();
  // Words and a button to reach need longer than words alone.
  timer = setTimeout(hideToast, action ? shownMs * 2 : shownMs);
}

/** Above the controls of the screen that is up, which can still be on its way in. */
function place() {
  if (!node) return;
  // A screen that slides away is still drawn, but it is no longer the screen.
  const above = document.body.classList.contains("has-detail") ? ["#receipt", "#detail > footer"] : ["#dock"];
  const tops = above.map(part => document.querySelector(part)?.getBoundingClientRect()).filter(box => !!box?.height).map(box => box!.top);
  node.style.bottom = tops.length ? Math.max(0, window.innerHeight - Math.min(...tops)) + 10 + "px" : "";
}
export function hideToast() {
  clearTimeout(timer);
  node?.remove();
  node = undefined;
}
