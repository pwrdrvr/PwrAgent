import type { DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { duration } from "./times";

type Fields = ReadonlyMap<number, DetCbor>;
/** How much a turn did in one stretch, as a history page counts it (CONNECT v14). */
export type StepCount = { count: number; failed: number; start?: number; end?: number };
type Step = { kind: string; label: string; status?: string; start?: number; end?: number; text?: string };

const number = (value: DetCbor | undefined) => value === undefined ? undefined : Number(value);

export function stepCount(value: DetCbor | undefined): StepCount | undefined {
  if (!(value instanceof Map)) return;
  const row = value as Fields;
  return { count: Number(row.get(1)), failed: number(row.get(2)) ?? 0, start: number(row.get(3)), end: number(row.get(4)) };
}

export function stepRows(value: DetCbor | undefined): Step[] {
  return !Array.isArray(value) ? [] : value.map(raw => {
    const row = raw as Fields;
    return { kind: String(row.get(1)), label: String(row.get(2)), status: row.get(3) as string | undefined,
      start: number(row.get(4)), end: number(row.get(5)), text: row.get(6) as string | undefined };
  });
}

export function stepSummary({ count, failed, start, end }: StepCount) {
  const took = start !== undefined && end !== undefined && end - start >= 1000 ? "Worked " + duration(end - start) + " · " : "";
  return took + count + (count === 1 ? " step" : " steps") + (failed ? " · " + failed + " failed" : "");
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function line(step: Step) {
  const failed = step.status === "failed", running = step.status === "in_progress";
  const took = step.start !== undefined && step.end !== undefined && step.end - step.start >= 1000 ? duration(step.end - step.start) : "";
  return [
    // An owner's label already says what the call did.
    step.kind === "thinking" ? make("span", "step-thought", running ? "Thinking" : "Thought") : make("span", "step-label", step.label || "Tool call"),
    make("span", "step-end", failed ? "Failed" : step.status === "cancelled" ? "Stopped" : running ? "Running" : took),
  ];
}

export function stepList(rows: readonly Step[], omitted = 0) {
  const list = make("ol", "steps");
  if (omitted) list.append(make("li", "steps-omitted", omitted + (omitted === 1 ? " earlier step" : " earlier steps")));
  for (const step of rows) {
    const item = make("li", step.status ?? "");
    if (step.text) {
      const details = document.createElement("details"), summary = document.createElement("summary");
      summary.append(...line(step));
      details.append(summary, make("pre", "", step.text));
      item.append(details);
    } else item.append(...line(step));
    list.append(item);
  }
  return list;
}

/** The steps before a message: one line, and the list when a person asks for it. */
export function stepsBefore(count: StepCount, read: () => Promise<Fields>) {
  const box = make("div", "worked"), toggle = make("button", "", stepSummary(count));
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  box.append(toggle);
  let shown: HTMLElement | undefined;
  toggle.onclick = () => {
    if (shown) {
      shown.remove();
      shown = undefined;
      toggle.setAttribute("aria-expanded", "false");
      return;
    }
    const view = shown = make("p", "steps-note", "Loading steps…");
    view.setAttribute("role", "status");
    box.append(view);
    toggle.setAttribute("aria-expanded", "true");
    read().then(reply => stepList(stepRows(reply.get(1)), Number(reply.get(2) ?? 0)),
      () => make("p", "steps-note", "Couldn’t load these steps. Close and open them to try again.")).then(result => {
      // A person can close the list while it loads.
      if (shown !== view) return;
      view.replaceWith(result);
      shown = result;
    });
  };
  return box;
}
