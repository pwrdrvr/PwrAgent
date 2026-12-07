import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLED_AUTO_FOLD_MS, SETTLED_AUTO_FOLD_SAMPLE_MS } from "../settled-auto-fold";
import { useSettledAutoFold } from "../useSettledAutoFold";

/**
 * An open Settled section folds once it has been out of view and untouched
 * for two minutes, and a fold above the viewport leaves the rows on screen
 * where they were.
 */

const ROW = 20;

/** Where the harness lays its rows out, before scrolling. */
interface Layout {
  listTop: number;
  listBottom: number;
  /** Top of the Settled rows in list content coordinates. */
  settledTop: number;
}

let layout: Layout;
/** When set, the divider is drawn stuck at this screen top instead of in flow. */
let stuckDividerTop: number | undefined;
let scrollTop = 0;

beforeEach(() => {
  vi.useFakeTimers();
  scrollTop = 0;
  stuckDividerTop = undefined;
  layout = { listTop: 0, listBottom: 400, settledTop: 1_000 };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return rectOf(this);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function box(top: number, height: number): DOMRect {
  return { top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

/** Content flows down: project A's Settled rows, then project B. */
function rectOf(element: Element): DOMRect {
  if (element.classList.contains("list")) return box(layout.listTop, layout.listBottom - layout.listTop);
  const rows = element.ownerDocument.querySelectorAll("[data-settled-row]").length;
  const at = (offset: number): number => layout.listTop + layout.settledTop + offset - scrollTop;
  const row = (element as HTMLElement).dataset.settledRow;
  if (row !== undefined) return box(at(Number(row) * ROW), ROW);
  if (element.classList.contains("divider")) return box(stuckDividerTop ?? at(-ROW), ROW);
  if (element.classList.contains("project-b")) return box(at(rows * ROW), 200);
  return box(at(-ROW), 0);
}

function Harness(props: { engaged?: boolean; rows?: number }) {
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(true);
  useSettledAutoFold({
    listRef,
    openKeys: open ? ["a"] : [],
    settledSection: () => {
      const divider = listRef.current?.querySelector<HTMLElement>(".divider");
      if (!divider || !open) return null;
      return { divider, first: divider.nextElementSibling, last: divider.parentElement?.lastElementChild ?? null };
    },
    ...(props.engaged ? { engagedKey: "a" } : {}),
    fold: () => setOpen(false),
  });
  return (
    <div
      className="list"
      ref={(element) => {
        listRef.current = element;
        if (element && !Object.hasOwn(element, "scrollTop")) {
          Object.defineProperty(element, "scrollTop", { get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
        }
      }}
    >
      <div className="directory-row">
        <div className="threads">
          <button className="divider" type="button" aria-expanded={open}>Settled</button>
          {open ? Array.from({ length: props.rows ?? 3 }, (_, index) => (
            <div key={index} data-settled-row={index}>row {index}</div>
          )) : null}
        </div>
      </div>
      <div className="directory-row project-b">project b</div>
    </div>
  );
}

function folded(): boolean {
  return screen.getByRole("button", { name: "Settled" }).getAttribute("aria-expanded") === "false";
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

it("folds an open section below the viewport after two minutes alone", () => {
  render(<Harness />);
  advance(SETTLED_AUTO_FOLD_MS);
  expect(folded()).toBe(false);
  advance(SETTLED_AUTO_FOLD_SAMPLE_MS);
  expect(folded()).toBe(true);
  // Below the viewport nothing on screen moved.
  expect(scrollTop).toBe(0);
});

it("stays open while any of its rows is in view", () => {
  layout.settledTop = 390;
  render(<Harness />);
  advance(SETTLED_AUTO_FOLD_MS * 3);
  expect(folded()).toBe(false);
});

it("stays open while its menu is open or focus is inside it", () => {
  const { rerender } = render(<Harness engaged />);
  advance(SETTLED_AUTO_FOLD_MS * 3);
  expect(folded()).toBe(false);
  rerender(<Harness />);
  act(() => screen.getByText("row 1").setAttribute("tabindex", "-1"));
  act(() => screen.getByText("row 1").focus());
  advance(SETTLED_AUTO_FOLD_MS * 3);
  expect(folded()).toBe(false);
});

it("restarts the clock when its rows scroll back into view", () => {
  render(<Harness />);
  advance(SETTLED_AUTO_FOLD_MS - SETTLED_AUTO_FOLD_SAMPLE_MS);
  layout.settledTop = 390;
  advance(SETTLED_AUTO_FOLD_SAMPLE_MS);
  layout.settledTop = 1_000;
  advance(SETTLED_AUTO_FOLD_MS);
  expect(folded()).toBe(false);
  advance(SETTLED_AUTO_FOLD_SAMPLE_MS);
  expect(folded()).toBe(true);
});

it("folds a section above the viewport without moving the rows on screen", () => {
  layout.listTop = 100;
  render(<Harness rows={10} />);
  // Scrolled just past project A's 10 Settled rows: project B starts at the
  // list's top edge, 100 on screen.
  scrollTop = 1_000 + 10 * ROW;
  const projectB = document.querySelector(".project-b")!;
  const before = projectB.getBoundingClientRect().top;
  expect(before).toBe(100);
  advance(SETTLED_AUTO_FOLD_MS + SETTLED_AUTO_FOLD_SAMPLE_MS);
  expect(folded()).toBe(true);
  expect(projectB.getBoundingClientRect().top).toBe(before);
  expect(scrollTop).toBe(1_000);
  // Anchoring is handed back to the list on the next frame.
  advance(SETTLED_AUTO_FOLD_SAMPLE_MS);
  expect((document.querySelector(".list") as HTMLElement).style.overflowAnchor).toBe("");
});

it("counts rows scrolled under the stuck divider as out of view, and holds the rows below on fold", () => {
  layout.listTop = 100;
  render(<Harness rows={10} />);
  // The last two Settled rows sit under the divider stuck at the list's top.
  stuckDividerTop = 100;
  scrollTop = 1_000 + 8 * ROW + ROW;
  const projectB = document.querySelector(".project-b")!;
  const before = projectB.getBoundingClientRect().top;
  expect(before).toBe(120);
  advance(SETTLED_AUTO_FOLD_MS + SETTLED_AUTO_FOLD_SAMPLE_MS);
  expect(folded()).toBe(true);
  expect(projectB.getBoundingClientRect().top).toBe(before);
});
