import { act, cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { SelectedThreadDock } from "../SelectedThreadDock";

/*
 * A model of the Directories lane as Chromium lays it out, driven through the
 * dock's real scroll and animation-frame path.
 *
 * Each project is a section: a sticky header, its pinned rows, then up to
 * three section dividers (Unpinned, Snoozed, Settled), each followed by its
 * rows. Headers stick to the lane's top. Dividers stick under the header and
 * to the lane's bottom, stacked in section order, inside their thread list.
 * Chromium keeps a sticky box above the lane's end pad, which the dividers'
 * bottom insets cancel. While the dock is at the top, headers and dividers
 * stick lower by its reserve; while it is at the bottom, dividers stick
 * higher by it (app.css). The selected-thread dock reads all of it back.
 *
 * The oracle does not use the dock's rules. It lays the lane out without the
 * dock, removes what the view clips and what any stuck box covers, and says
 * the row speaks for itself when 39px or more of it remain on screen (the
 * cover is in screen pixels, like the card that hides the rest). Otherwise
 * the dock is up at the edge the row is nearer.
 */

const VIEW_TOP = 100;
const VIEW_HEIGHT = 400;
const HEADER = 28;
const ROW = 60;
const DIVIDER = 24;
const SECTIONS = ["unpinned", "snoozed", "settled"] as const;

type Project = { pins: number; sections: (number | undefined)[] };
type Scenario = {
  zoom: number;
  /** The card's height in CSS pixels; the reserve adds its 6px plates. */
  card: number;
  endPad: number;
  projects: Project[];
  /** The selected row: a project, and its index among that project's rows. */
  selected: [number, number];
  /**
   * Scroll offsets: a fraction of the scrollable range, or a distance from
   * where the selected row meets the bottom or top edge, where the dock's
   * decision changes.
   */
  scrolls: Scroll[];
};

type Scroll = { fraction: number } | { edge: "top" | "bottom"; delta: number };
type Box = { top: number; height: number };
type Sticky = Box & { kind: "header" | "divider"; cbStart: number; cbEnd: number; after: number };
type Layout = {
  sticky: Sticky[];
  rows: Box[][];
  sections: Box[];
  height: number;
};

function layout(projects: Project[]): Layout {
  const sticky: Sticky[] = [];
  const rows: Box[][] = [];
  const sections: Box[] = [];
  let y = 0;
  for (const project of projects) {
    const start = y;
    const header: Sticky = { kind: "header", top: y, height: HEADER, cbStart: start, cbEnd: 0, after: 0 };
    sticky.push(header);
    y += HEADER;
    const listStart = y;
    const own: Box[] = [];
    for (let pin = 0; pin < project.pins; pin += 1) {
      own.push({ top: y, height: ROW });
      y += ROW;
    }
    const dividers: Sticky[] = [];
    const present = SECTIONS.flatMap((_, index) => project.sections[index] === undefined ? [] : [index]);
    for (const [order, index] of present.entries()) {
      const divider: Sticky = {
        kind: "divider", top: y, height: DIVIDER, cbStart: listStart, cbEnd: 0, after: present.length - order - 1,
      };
      dividers.push(divider);
      sticky.push(divider);
      y += DIVIDER;
      for (let row = 0; row < project.sections[index]!; row += 1) {
        own.push({ top: y, height: ROW });
        y += ROW;
      }
    }
    header.cbEnd = y;
    for (const divider of dividers) divider.cbEnd = y;
    rows.push(own);
    sections.push({ top: start, height: y - start });
  }
  return { sticky, rows, sections, height: y };
}

/** Where a sticky box is drawn, in content coordinates, for scroll offset `scroll`. */
function stuckTop(
  box: Sticky, scroll: number, endPad: number, reserve: { top: number; lift: number },
): number {
  let top = box.top;
  if (box.kind === "divider") {
    // The bottom inset is `24px × dividers below + lift − end pad`, measured
    // from above the end pad: the box ends `24px × below + lift` above the
    // lane's edge. It never rises above the start of its thread list.
    const limit = scroll + VIEW_HEIGHT - DIVIDER * box.after - reserve.lift;
    top = Math.max(Math.min(top, limit - box.height), box.cbStart);
    void endPad;
  }
  // Top wins over bottom, and the box never leaves its containing block.
  const inset = (box.kind === "header" ? 0 : HEADER) + reserve.top;
  return Math.max(top, Math.min(scroll + inset, box.cbEnd - box.height));
}

/** How much of the selected row the operator can see, with no dock. */
function shownWithoutDock(model: Layout, row: Box, scroll: number, endPad: number): number {
  const top = Math.max(row.top, scroll);
  const bottom = Math.min(row.top + row.height, scroll + VIEW_HEIGHT);
  if (bottom <= top) return 0;
  // Visible = in view and under no stuck box.
  const covered = model.sticky
    .map((box) => {
      const drawn = stuckTop(box, scroll, endPad, { top: 0, lift: 0 });
      return drawn === box.top ? undefined : { top: drawn, bottom: drawn + box.height };
    })
    .filter((box): box is { top: number; bottom: number } => box !== undefined)
    .sort((a, b) => a.top - b.top);
  let shown = 0;
  let cursor = top;
  for (const box of covered) {
    if (box.bottom <= cursor) continue;
    if (box.top >= bottom) break;
    shown += Math.max(0, Math.min(box.top, bottom) - cursor);
    cursor = Math.max(cursor, box.bottom);
  }
  shown += Math.max(0, bottom - cursor);
  return shown;
}

function expectedEdge(
  model: Layout, row: Box, scroll: number, endPad: number, zoom: number,
): "top" | "bottom" | undefined {
  if (shownWithoutDock(model, row, scroll, endPad) * zoom >= ROW_SHOWN) return undefined;
  return row.top + row.height / 2 < scroll + VIEW_HEIGHT / 2 ? "top" : "bottom";
}
// DOCK_COVER_PX less the 1px edge tolerance.
const ROW_SHOWN = 39;

const THREAD = {
  id: "open",
  title: "Open thread",
  updatedAt: Date.now(),
  linkedDirectories: [],
} as unknown as NavigationThreadSummary;

type Work = { dividerRects: number; originRects: number; dividerStyles: number };

function mount(scenario: Scenario) {
  const model = layout(scenario.projects);
  const { zoom, endPad, card } = scenario;
  const region = document.createElement("div");
  region.className = "sidebar__scroll-region";
  const lane = document.createElement("div");
  lane.className = "directory-list sidebar-list sidebar-list--dense";
  region.append(lane);
  const boxes = new Map<Element, () => Box>();
  const stickies = new Map<Element, Sticky>();
  let scroll = 0;
  const reserve = () => {
    const value = Number.parseFloat(region.style.getPropertyValue("--selected-thread-dock-reserve")) || 0;
    return {
      top: region.classList.contains("has-selected-thread-dock-top") ? value : 0,
      lift: region.classList.contains("has-selected-thread-dock-bottom") ? value : 0,
    };
  };
  let selectedRow: HTMLElement | undefined;
  for (const [projectIndex, project] of scenario.projects.entries()) {
    const section = document.createElement("section");
    section.className = "directory-row";
    section.dataset.directoryKey = `p${projectIndex}`;
    const sectionBox = model.sections[projectIndex]!;
    boxes.set(section, () => sectionBox);
    const header = document.createElement("div");
    header.className = "directory-row__header";
    section.append(header);
    const threads = document.createElement("div");
    threads.className = "directory-row__threads";
    section.append(threads);
    const projectSticky = model.sticky.filter((box) => box.cbStart >= sectionBox.top
      && box.cbStart < sectionBox.top + sectionBox.height);
    stickies.set(header, projectSticky[0]!);
    let dividerIndex = 1;
    let rowIndex = 0;
    const addRow = () => {
      const shell = document.createElement("div");
      shell.className = "thread-row-shell";
      shell.dataset.threadDirectoryKey = `p${projectIndex}`;
      const isSelected = scenario.selected[0] === projectIndex && scenario.selected[1] === rowIndex;
      shell.dataset.threadKey = isSelected ? "open" : `p${projectIndex}-r${rowIndex}`;
      const row = document.createElement("div");
      row.className = "thread-row";
      row.innerHTML = `<button class="thread-row__open"></button>`;
      shell.append(row);
      threads.append(shell);
      const rowBox = model.rows[projectIndex]![rowIndex]!;
      boxes.set(row, () => rowBox);
      if (isSelected) selectedRow = row;
      rowIndex += 1;
    };
    for (let pin = 0; pin < project.pins; pin += 1) addRow();
    for (const [index, name] of SECTIONS.entries()) {
      const count = project.sections[index];
      if (count === undefined) continue;
      const slot = document.createElement("div");
      slot.className = "directory-row__threads-slot";
      const origin = document.createElement("span");
      origin.className = "directory-row__thread-divider-origin";
      const divider = document.createElement("button");
      divider.className = "recents-pinned-divider directory-row__thread-divider";
      divider.dataset.section = name;
      slot.append(origin, divider);
      threads.append(slot);
      const sticky = projectSticky[dividerIndex]!;
      dividerIndex += 1;
      stickies.set(divider, sticky);
      boxes.set(origin, () => ({ top: sticky.top, height: 0 }));
      for (let row = 0; row < count; row += 1) addRow();
    }
    lane.append(section);
  }
  document.body.append(region);
  Object.defineProperty(lane, "currentCSSZoom", { value: zoom });
  // CSS pixels: a lane with no border and no horizontal scrollbar.
  Object.defineProperty(lane, "offsetHeight", { value: VIEW_HEIGHT });
  Object.defineProperty(lane, "clientHeight", { value: VIEW_HEIGHT });
  Object.defineProperty(lane, "clientTop", { value: 0 });

  const work: Work = { dividerRects: 0, originRects: 0, dividerStyles: 0 };
  const rect = (top: number, height: number) =>
    new DOMRect(0, (VIEW_TOP + top - scroll) * zoom, 300 * zoom, height * zoom);
  const native = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === region || this === lane) return new DOMRect(0, VIEW_TOP * zoom, 300 * zoom, VIEW_HEIGHT * zoom);
    const sticky = stickies.get(this);
    if (sticky) {
      if (sticky.kind === "divider") work.dividerRects += 1;
      return rect(stuckTop(sticky, scroll, endPad, reserve()), sticky.height);
    }
    const box = boxes.get(this);
    if (box) {
      if (this.classList.contains("directory-row__thread-divider-origin")) work.originRects += 1;
      const { top, height } = box();
      return rect(top, height);
    }
    return native.call(this);
  });
  const nativeStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    if (element === lane) {
      return { paddingBottom: `${endPad}px`, overflowY: "auto", getPropertyValue: () => "" } as unknown as CSSStyleDeclaration;
    }
    const sticky = stickies.get(element);
    if (sticky?.kind === "divider") {
      work.dividerStyles += 1;
      return {
        bottom: `${DIVIDER * sticky.after + reserve().lift - endPad}px`,
        getPropertyValue: (name: string) => name === "--directory-row-header-height" ? `${HEADER}px` : "",
      } as unknown as CSSStyleDeclaration;
    }
    if (element.classList.contains("directory-row")) {
      return { paddingTop: "0px", getPropertyValue: () => "" } as unknown as CSSStyleDeclaration;
    }
    return nativeStyle(element, pseudo);
  });
  // jsdom lays nothing out: the card reports the generated height.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("selected-thread-dock") ? card : 0;
  });
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

  const regionRef = createRef<HTMLDivElement>();
  regionRef.current = region as HTMLDivElement;
  const host = document.createElement("div");
  region.append(host);
  render(
    <SelectedThreadDock
      regionRef={regionRef}
      thread={THREAD}
      threadKey="open"
      status={undefined}
      remoteWork={false}
      projectLabel={(key) => key}
      ancestorThreadKeys={[]}
      directoryKeys={[]}
      onRevealHiddenThread={() => {}}
    />,
    { container: host },
  );

  const maxScroll = Math.max(0, model.height + endPad - VIEW_HEIGHT);
  return {
    model,
    row: model.rows[scenario.selected[0]]![scenario.selected[1]]!,
    selectedRow: selectedRow!,
    work,
    maxScroll,
    scrollTo(target: Scroll) {
      const offset = "fraction" in target
        ? target.fraction * maxScroll
        : target.edge === "bottom"
          ? this.row.top + this.row.height - VIEW_HEIGHT + target.delta
          : this.row.top - target.delta;
      scroll = Math.min(Math.max(offset, 0), maxScroll);
      lane.scrollTop = scroll;
      lane.dispatchEvent(new Event("scroll"));
      act(() => frames.splice(0).forEach((frame) => frame(0)));
      return scroll;
    },
    edge: () => region.querySelector<HTMLElement>(".selected-thread-dock")?.dataset.edge,
    dockBottom: () => region.querySelector<HTMLElement>(".selected-thread-dock")
      ?.style.getPropertyValue("--selected-thread-dock-bottom"),
    classes: () => ({
      top: region.classList.contains("has-selected-thread-dock-top"),
      bottom: region.classList.contains("has-selected-thread-dock-bottom"),
    }),
    done() {
      cleanup();
      region.remove();
      vi.restoreAllMocks();
    },
  };
}

function replay(scenario: Scenario): void {
  const view = mount(scenario);
  try {
    for (const [step, target] of scenario.scrolls.entries()) {
      // Two frames at each offset: the first may move the dock, and with it
      // the stuck boxes; the second must agree, or the dock flickers.
      for (const frame of [0, 1]) {
        const scroll = view.scrollTo(target);
        const expected = expectedEdge(view.model, view.row, scroll, scenario.endPad, scenario.zoom);
        const label = `step ${step} frame ${frame} at ${scroll} (shown ${
          shownWithoutDock(view.model, view.row, scroll, scenario.endPad)})`;
        expect({ label, edge: view.edge() }).toEqual({ label, edge: expected });
        // The dock keeps the list's own edge, and the headers or dividers
        // make room on exactly that edge.
        expect({ label, classes: view.classes() })
          .toEqual({ label, classes: { top: expected === "top", bottom: expected === "bottom" } });
        if (expected === "bottom") expect({ label, bottom: view.dockBottom() }).toEqual({ label, bottom: "0px" });
      }
    }
  } finally {
    view.done();
  }
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const project: fc.Arbitrary<Project> = fc.record({
  pins: fc.integer({ min: 1, max: 7 }),
  sections: fc.tuple(
    fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
    fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
    fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
  ),
});

const scenario: fc.Arbitrary<Scenario> = fc
  .record({
    zoom: fc.constantFrom(1, 1.25),
    card: fc.integer({ min: 30, max: 90 }),
    endPad: fc.constantFrom(0, 16),
    projects: fc.array(project, { minLength: 1, maxLength: 4 }),
    pick: fc.tuple(fc.nat(), fc.nat()),
    scrolls: fc.array(fc.oneof(
      fc.record({ fraction: fc.double({ min: 0, max: 1, noNaN: true }) }),
      fc.record({
        edge: fc.constantFrom("top" as const, "bottom" as const),
        delta: fc.oneof(fc.integer({ min: -40, max: 140 }), fc.double({ min: -40, max: 140, noNaN: true })),
      }),
    ), { minLength: 1, maxLength: 12 }),
  })
  .map(({ zoom, card, endPad, projects, pick, scrolls }) => {
    const projectIndex = pick[0] % projects.length;
    const chosen = projects[projectIndex]!;
    const rows = chosen.pins + chosen.sections.reduce<number>((sum, count) => sum + (count ?? 0), 0);
    return { zoom, card, endPad, projects, selected: [projectIndex, pick[1] % rows] as [number, number], scrolls };
  });

// Each case was a counterexample on an earlier version; each comment names
// what it caught.
it.each<[string, Scenario]>([
  // The bottom dock's placement ignored the lane's 16px end pad, which
  // Chromium keeps sticky boxes above: it read the unlifted Settled divider
  // 16px low and judged a row with 23px showing to be in view.
  ["a row 23px clear of a stacked bottom divider, with the lane's end pad", {
    zoom: 1, card: 46, endPad: 16,
    projects: [{ pins: 1, sections: [undefined, 1, 2] }, { pins: 1, sections: [0, 0, 0] }],
    selected: [1, 0], scrolls: [{ edge: "bottom", delta: 35 }],
  }],
  // Before the bottom mirrored the top, the dock sat above the dividers
  // stuck to the bottom, and they kept their place at the edge.
  ["a row below the fold while another project's dividers stack at the bottom", {
    zoom: 1, card: 46, endPad: 0,
    projects: [{ pins: 1, sections: [undefined, undefined, 1] }, { pins: 3, sections: [undefined, 0, 0] }],
    selected: [1, 2], scrolls: [{ fraction: 0 }, { edge: "top", delta: 0 }],
  }],
])("docks as the oracle says for %s", (_name, input) => replay(input));

// Each frame with the dock at the bottom binary-searches the dividers. Per
// probe, it reads a divider's box, its origin marker and its computed inset:
// log₂ of the divider count, at 8 projects and at 128 alike.
it.each([8, 128])("reads O(log n) dividers per bottom-dock frame over %i projects", (count) => {
  const projects = Array.from({ length: count }, () => ({ pins: 3, sections: [2, 1, 1] }));
  const view = mount({
    zoom: 1, card: 46, endPad: 16, projects, selected: [count >> 1, 1], scrolls: [],
  });
  try {
    view.scrollTo({ edge: "bottom", delta: -10 });
    expect(view.edge()).toBe("bottom");
    Object.assign(view.work, { dividerRects: 0, originRects: 0, dividerStyles: 0 });
    view.scrollTo({ edge: "bottom", delta: -12 });
    const budget = Math.ceil(Math.log2(3 * count)) + 1;
    expect(view.work.dividerRects).toBeLessThanOrEqual(budget);
    expect(view.work.originRects).toBeLessThanOrEqual(budget);
    expect(view.work.dividerStyles).toBeLessThanOrEqual(budget);
  } finally {
    view.done();
  }
});

it("agrees with a sticky-layout oracle at every scroll frame, docked or not", () => {
  // A mounted component, so CI keeps five runs. Raise numRuns locally to
  // search: 2,000 runs were clean on the fix.
  fc.assert(fc.property(scenario, (input) => replay(input)), { numRuns: 5 });
});
