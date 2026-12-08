import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLED_AUTO_FOLD_MS, SETTLED_AUTO_FOLD_SAMPLE_MS } from "../settled-auto-fold";
import { settledSectionOf, useSettledAutoFold } from "../useSettledAutoFold";

/**
 * An open Settled section folds once it has been out of view and untouched
 * for two minutes, and a fold above the viewport leaves the rows on screen
 * where they were.
 *
 * The DOM copies the sidebar's: the divider sits in a `display: contents`
 * list item, rows follow as siblings of that item, and a "Load more" control
 * can trail them in another such item. A harness that put the divider beside
 * the rows passed while the real sidebar folded sections in plain view.
 * The cases marked "Chromium search" are counterexamples from a fast-check
 * search over the real DirectoriesList and app.css in headless Chromium.
 */

const ROW = 20;
const HEADER = 24;

/** Where the harness lays its rows out, before scrolling. */
interface Layout {
  listTop: number;
  listBottom: number;
  /** Top of the Settled rows in list content coordinates. */
  settledTop: number;
}

let layout: Layout;
/** Screen tops for boxes drawn stuck instead of in flow. */
let stuck: { header?: number; divider?: number };
let scrollTop = 0;

beforeEach(() => {
  vi.useFakeTimers();
  scrollTop = 0;
  stuck = {};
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

/** Content flows down: project A's header, divider, Settled rows, Load more, then project B. */
function rectOf(element: Element): DOMRect {
  if (element.classList.contains("list")) return box(layout.listTop, layout.listBottom - layout.listTop);
  const rows = element.ownerDocument.querySelectorAll("[data-settled-row]").length;
  const loadMore = element.ownerDocument.querySelector("[data-load-more]") ? ROW : 0;
  const at = (offset: number): number => layout.listTop + layout.settledTop + offset - scrollTop;
  const row = (element as HTMLElement).dataset.settledRow;
  if (row !== undefined) return box(at(Number(row) * ROW), ROW);
  if (element.matches("[data-load-more]")) return box(at(rows * ROW), ROW);
  if (element.classList.contains("directory-row__header")) return box(stuck.header ?? at(-ROW - HEADER), HEADER);
  if (element.classList.contains("directory-row__thread-divider")) return box(stuck.divider ?? at(-ROW), ROW);
  if (element.classList.contains("project-b")) return box(at(rows * ROW + loadMore), 200);
  // `display: contents` list items and everything else draw no box.
  return box(0, 0);
}

function Harness(props: { engaged?: boolean; rows?: number; loadMore?: boolean; selectedRow?: number }) {
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(true);
  useSettledAutoFold({
    listRef,
    openKeys: open ? ["a"] : [],
    settledSection: () => {
      const divider = listRef.current?.querySelector<HTMLElement>(".directory-row__thread-divider");
      return divider && open ? settledSectionOf(divider) : null;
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
      <section className="directory-row">
        <div className="directory-row__header">Project A</div>
        <div className="threads" role="list">
          <div className="directory-row__threads-slot" role="listitem" style={{ display: "contents" }}>
            <span aria-hidden="true" />
            <button className="directory-row__thread-divider" type="button" aria-expanded={open}>Settled</button>
          </div>
          {open ? Array.from({ length: props.rows ?? 3 }, (_, index) => (
            <div key={index} role="listitem" data-settled-row={index}>
              <button type="button" aria-current={props.selectedRow === index ? true : undefined}>row {index}</button>
            </div>
          )) : null}
          {open && props.loadMore ? (
            <div className="directory-row__threads-slot" role="listitem" style={{ display: "contents" }}>
              <button type="button" data-load-more>Load more settled threads</button>
            </div>
          ) : null}
        </div>
      </section>
      <section className="directory-row project-b">project b</section>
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

it("finds the rows after the divider's own list item (Chromium search)", () => {
  // Rows fill the middle of the list. Reading the rows as the divider's next
  // sibling found none inside its list item, so every open section folded.
  layout.settledTop = 100;
  render(<Harness />);
  advance(SETTLED_AUTO_FOLD_MS * 3);
  expect(folded()).toBe(false);
});

it("counts a Load more control showing below the stuck divider as in view (Chromium search)", () => {
  // Rows are scrolled under the header and divider stuck at the top, but the
  // trailing Load more control still shows beneath them. Its list item has
  // no box, so the section's end must come from the control inside it.
  layout.listTop = 100;
  stuck = { header: 100, divider: 100 + HEADER };
  scrollTop = 1_000 + 3 * ROW - 2 * ROW - 4;
  render(<Harness loadMore />);
  expect(screen.getByText("Load more settled threads").getBoundingClientRect().bottom).toBeGreaterThan(100 + HEADER + ROW);
  advance(SETTLED_AUTO_FOLD_MS * 3);
  expect(folded()).toBe(false);
});

it("stays open while it holds the selected thread (Chromium search)", () => {
  // Folding moves the selected row into the folded section's slot, where it
  // mounts again and scrolls itself into view: the list jumped 314px.
  render(<Harness selectedRow={1} />);
  advance(SETTLED_AUTO_FOLD_MS * 3);
  expect(folded()).toBe(false);
  expect(scrollTop).toBe(0);
});

it("stays open while its menu is open or focus is inside it", () => {
  const { rerender } = render(<Harness engaged />);
  advance(SETTLED_AUTO_FOLD_MS * 3);
  expect(folded()).toBe(false);
  rerender(<Harness />);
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
  // The last two Settled rows sit under the header and divider stuck at the
  // list's top.
  stuck = { header: 100, divider: 100 + HEADER };
  scrollTop = 1_000 + 10 * ROW - HEADER - ROW + 4;
  const projectB = document.querySelector(".project-b")!;
  const before = projectB.getBoundingClientRect().top;
  expect(before).toBe(100 + HEADER + ROW - 4);
  advance(SETTLED_AUTO_FOLD_MS + SETTLED_AUTO_FOLD_SAMPLE_MS);
  expect(folded()).toBe(true);
  expect(projectB.getBoundingClientRect().top).toBe(before);
});

it("counts rows under the selected thread's bottom dock as out of view", () => {
  // The dock sits at the list's bottom edge and the region reserves its
  // strip there. Rows only in that strip are hidden behind the card, so the
  // section is left alone and folds.
  layout.settledTop = 400 - 30;
  const region = document.createElement("div");
  region.className = "sidebar__scroll-region has-selected-thread-dock-bottom";
  region.style.setProperty("--selected-thread-dock-reserve", "58px");
  document.body.append(region);
  render(<Harness />, { container: region });
  advance(SETTLED_AUTO_FOLD_MS + SETTLED_AUTO_FOLD_SAMPLE_MS);
  expect(folded()).toBe(true);
  region.remove();
});

it("counts rows under a project header at the list's top as out of view (Chromium search)", () => {
  // The section's divider has scrolled away; its last 2px sit under the
  // header stuck at the top. They counted as in view and it never folded.
  layout.listTop = 100;
  render(<Harness rows={10} />);
  stuck = { header: 100 };
  scrollTop = 1_000 + 10 * ROW - 2;
  const projectB = document.querySelector(".project-b")!;
  const before = projectB.getBoundingClientRect().top;
  advance(SETTLED_AUTO_FOLD_MS + SETTLED_AUTO_FOLD_SAMPLE_MS);
  expect(folded()).toBe(true);
  expect(projectB.getBoundingClientRect().top).toBe(before);
});
