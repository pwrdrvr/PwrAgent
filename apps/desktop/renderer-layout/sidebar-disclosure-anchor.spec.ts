import { expect, test, type Page } from "@playwright/test";
import fc from "fast-check";
import type {
  DisclosureAction,
  DisclosureModelCase,
  DisclosureModelProject,
} from "./sidebar-disclosure-anchor-model";

/**
 * A disclosure the operator presses stays where it was pressed. Folding or
 * opening a project, a section or a sub-thread tray changes what is below
 * it, never where it is: the control the pointer pressed is still under the
 * pointer afterwards, and in any case still on screen.
 *
 * Moves by design, each of which must still leave the control on screen:
 * opening a section from where its divider sticks to the bottom of the list
 * scrolls to the section's start, so its rows show; a control stuck to the
 * top or bottom moves by the dock's reserve when the press hides or shows
 * the selected row and the dock stays or stays away (a dock that arrives
 * and leaves again moves nothing); a control the dock comes to cover moves
 * just clear of it, and of the header stuck under it at the top; and a lane
 * already at its top or bottom cannot scroll any further.
 */

const project = (overrides: Partial<DisclosureModelProject> = {}): DisclosureModelProject => ({
  pins: 0, unpinned: 4, children: 0, childrenOpen: false, settled: 0, snoozed: 0,
  unpinnedOpen: true, settledOpen: false, snoozedOpen: false, ...overrides,
});

async function open(page: Page, spec: DisclosureModelCase): Promise<void> {
  await page.setViewportSize({ width: 900, height: 640 });
  await page.goto("/sidebar-disclosure-anchor.html");
  await page.evaluate((value) => window.mountDisclosureCase(value), spec);
}

/**
 * Smooth scrolls run on the real clock, and the selected-thread dock arrives
 * or leaves a frame or more after a scroll; wait until both hold still.
 */
async function settle(page: Page): Promise<void> {
  let previous = "";
  let still = 0;
  for (let attempt = 0; attempt < 60 && still < 4; attempt++) {
    await page.waitForTimeout(50);
    const state = await page.evaluate(() => JSON.stringify([
      window.disclosureProbe.laneScrollTop(),
      window.disclosureProbe.dockEdges(),
    ]));
    still = state === previous ? still + 1 : 0;
    previous = state;
  }
}

async function openProject(page: Page, name: string): Promise<void> {
  const header = page.getByRole("button", { name, exact: true });
  if (await header.getAttribute("aria-expanded") !== "true") await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
}

/** How a step presses: the owner's answer, the input, and a wheel scroll made while a late fold is pending. */
type PressOptions = { owner?: "now" | "late" | "never"; via?: "pointer" | "keyboard"; wheel?: number };

const LATE_OWNER_MS = 700;

/**
 * Press a control at a point and return what the oracle needs, or undefined
 * when the press landed on something else: the selected-thread dock can
 * arrive over the point with a late render after it was chosen.
 */
async function press(page: Page, id: string, x: number, y: number, options: PressOptions = {}) {
  const owner = options.owner ?? "now";
  const via = options.via ?? "pointer";
  const snapshot = await page.evaluate(([control, px, py]) => ({
    before: window.disclosureProbe.controls().find((candidate) => candidate.id === control),
    hit: window.disclosureProbe.hits(control, px, py),
    pressed: window.disclosureProbe.describeAt(px, py),
    edges: window.disclosureProbe.dockEdges(),
    stacks: { top: window.disclosureProbe.topStackEdge(control), bottom: window.disclosureProbe.bottomStackEdge(control) },
  }), [id, x, y] as const);
  const before = snapshot.before;
  if (!before?.visible || !snapshot.hit) return undefined;
  await page.evaluate((answer) => window.disclosureProbe.setOwnerAnswer(answer), owner === "late"
    ? { kind: "late" as const, delayMs: LATE_OWNER_MS }
    : { kind: owner });
  // Every way out after the press waits for a late answer and restores the
  // owner, so no fold lands in the middle of a later step.
  let skipped = false;
  let baseline = before;
  // The dock's edges where the press is judged from: at the press, or where
  // the operator's scroll left the control.
  let edgesBefore = snapshot.edges;
  let stacksBefore = snapshot.stacks;
  try {
    if (via === "keyboard") {
      if (!await page.evaluate((control) => window.disclosureProbe.focusControl(control), id)) return undefined;
      await page.keyboard.press("Enter");
    } else {
      await page.mouse.click(x, y);
    }
    // The operator scrolls on while the owner has not answered yet; the
    // control must end where that scroll left it, not where it was pressed.
    if (owner === "late" && options.wheel) {
      await page.mouse.wheel(0, options.wheel);
      await settle(page);
      const scrolled = await page.evaluate((control) => ({
        control: window.disclosureProbe.controls().find((candidate) => candidate.id === control),
        edges: window.disclosureProbe.dockEdges(),
        stacks: { top: window.disclosureProbe.topStackEdge(control), bottom: window.disclosureProbe.bottomStackEdge(control) },
      }), id);
      const moved = scrolled.control;
      if (!moved?.visible || moved.expanded !== before.expanded) skipped = true;
      else {
        baseline = moved;
        edgesBefore = scrolled.edges;
        stacksBefore = scrolled.stacks;
      }
    }
    const flipped = (): Promise<boolean> => page.evaluate(([control, expanded]) => window.disclosureProbe.controls()
      .find((candidate) => candidate.id === control)?.expanded !== expanded, [id, before.expanded] as const);
    if (owner === "late") {
      for (let attempt = 0; attempt < 40 && !await flipped(); attempt++) await page.waitForTimeout(50);
    }
    if (owner === "never") await page.waitForTimeout(150);
    await settle(page);
  } finally {
    await page.evaluate(() => window.disclosureProbe.setOwnerAnswer({ kind: "now" }));
  }
  if (skipped) return undefined;
  const after = await page.evaluate((control) => ({
    landed: window.disclosureProbe.lastPressedControl() === control,
    control: window.disclosureProbe.controls().find((candidate) => candidate.id === control),
    limits: window.disclosureProbe.laneLimits(),
    dock: window.disclosureProbe.dockReserve(),
    edges: window.disclosureProbe.dockEdges(),
    stackEdge: window.disclosureProbe.topStackEdge(control),
  }), id);
  if (via === "pointer" && !after.landed) return undefined;
  return {
    before: before,
    baseline,
    pressed: `${via}${owner === "now" ? "" : `, owner ${owner}`}${baseline === before ? "" : `, wheel ${options.wheel}`}: ${snapshot.pressed}`,
    after: after.control,
    // Drawn where it was pressed, or where the operator's scroll left it.
    // Whether it can still be seen there is the on-screen check's question.
    inPlace: Math.abs((after.control?.box.top ?? Number.NaN) - baseline.box.top) <= 1,
    // A rejected section or tray fold leaves it as it was.
    toggles: !(owner === "never" && before.kind !== "project"),
    limits: after.limits,
    dock: after.dock,
    edgesBefore,
    stacksBefore,
    edges: after.edges,
    stackEdge: after.stackEdge,
  };
}

function violations(result: NonNullable<Awaited<ReturnType<typeof press>>>): string[] {
  const { before, baseline, after, inPlace, toggles, limits, pressed, dock, edgesBefore, stacksBefore, edges, stackEdge } = result;
  const found: string[] = [];
  if (!after) return [`${before.id} is gone after the press`];
  if ((after.expanded !== before.expanded) !== toggles) {
    found.push(`${before.id} ${toggles ? "did not toggle" : "toggled though the owner refused"}`);
  }
  if (!after.visible) found.push(`${before.id} is off screen after the press`);
  // Where the control is drawn, not its visible part: a dock or stuck
  // divider that leaves uncovers more of it without moving it.
  const moved = after.box.top - baseline.box.top;
  // Opening a section from the bottom of the list scrolls to its start. A
  // divider stuck to the bottom afterwards rides the bottom stack, which
  // rises when the press pushes the selected row out of view and its dock
  // appears; no scroll position draws it lower than the stack.
  const movesByDesign = (before.kind === "section" && !before.expanded && before.stuckToBottom)
    || (after.stuckToBottom && moved < 0 && -moved <= dock + 1);
  // A lane already at its top cannot scroll further up to hold a control
  // whose content above shrank (or at its bottom, down); there the control
  // only has to stay on screen.
  const clamped = (moved < 0 && limits.atTop) || (moved > 0 && limits.atBottom);
  // A control pressed where it stuck to the top keeps its place in that
  // band, which the selected-thread dock lowers by its reserve: one reserve
  // lower when the press brings the dock to the top and it stays, one
  // higher when the press sends it away. A dock that arrives and leaves
  // again moves nothing. At the top of the list the band can only be
  // followed as far as the list scrolls.
  const dockCame = edgesBefore.top === null && edges.top !== null;
  const dockLeft = edgesBefore.top !== null && edges.top === null;
  const inBand = dock > 0 && before.stuckToTop && (
    (dockCame && Math.abs(moved - dock) <= 1)
    || (dockLeft && Math.abs(moved + dock) <= 1)
    || (dockCame && limits.atTop && moved > 0 && moved < dock));
  // A control pressed while partly hidden at its top (scrolled off, or
  // under its project's stuck header) may move down by up to its own height
  // to show all of itself: a header or divider the press gives rows to stick
  // over sticks below that edge, and a row moved clear of a dock the press
  // brought keeps showing whole once the dock leaves again.
  const cutOff = (baseline.visible?.top ?? baseline.box.top) - baseline.box.top > 1;
  const showsWhole = cutOff && moved > 0
    && moved <= baseline.box.bottom - baseline.box.top
    && after.visible !== null && Math.abs(after.visible.top - after.box.top) <= 1;
  // The mirror at the bottom: a divider pressed where only a sliver of it
  // shows above the list's bottom edge, its section's start holding it below
  // where it would stick, sticks whole above that edge once the fold frees
  // it, up by at most its own height. No scroll draws a stuck divider lower.
  const cutOffBelow = baseline.visible !== null && baseline.box.bottom - baseline.visible.bottom > 1;
  const showsWholeAbove = cutOffBelow && moved < 0
    && -moved <= baseline.box.bottom - baseline.box.top + 1
    && after.visible !== null && Math.abs(after.visible.bottom - after.box.bottom) <= 1;
  // A press that brings the selected row's dock over the control moves it
  // just clear of the dock. At the top that is clear of what sticks under
  // the dock too: the control's project header, and any divider stuck with
  // it, which would otherwise cover it.
  const clearOfDock = after.visible !== null && (
    (edges.bottom !== null && moved < 0 && Math.abs(after.box.bottom - edges.bottom) <= 1)
    || (edges.top !== null && moved > 0 && (Math.abs(after.box.top - edges.top) <= 1
      || (stackEdge !== null && Math.abs(after.box.top - stackEdge) <= 1))));
  // A control whose disclosure was partly under what sticks to an edge of
  // the list (a stuck header, the dock, a divider stuck to the bottom)
  // settles just clear of that stack once the press lets it stick, or the
  // stack shifts: no scroll draws a stuck control inside the stack. It moves
  // by at most the part that was under the stack, and ends in full view.
  const underTop = stacksBefore.top === null ? 0 : stacksBefore.top - baseline.box.top;
  const underBottom = stacksBefore.bottom === null ? 0 : baseline.box.bottom - stacksBefore.bottom;
  const inFullView = after.visible !== null && Math.abs(after.visible.top - after.box.top) <= 1
    && Math.abs(after.visible.bottom - after.box.bottom) <= 1;
  const clearOfStack = inFullView && (
    (underTop > 0.5 && moved > 0 && moved <= underTop + 1)
    || (underBottom > 0.5 && moved < 0 && -moved <= underBottom + 1));
  if (!movesByDesign && !clamped && !inBand && !showsWhole && !showsWholeAbove && !clearOfDock && !clearOfStack && !inPlace) {
    found.push(`${before.id} moved from where it was pressed`);
  }
  return found.map((message) => `${message} (${before.expanded ? "folding" : "opening"}${
    before.stuckToBottom ? " from the bottom" : before.stuckToTop ? " from the top" : ""}; drawn at ${baseline.box.top.toFixed(1)} -> ${
    after.box.top.toFixed(1)}${after.visible ? "" : " (hidden)"}; dock ${
    edges.top !== null ? `top edge ${edges.top.toFixed(1)}, top stack to ${stackEdge?.toFixed(1)}`
      : edges.bottom !== null ? `bottom edge ${edges.bottom.toFixed(1)}` : "none"}; stacks at the press ${
    stacksBefore.top?.toFixed(1)} / ${stacksBefore.bottom?.toFixed(1)}; ${pressed})`);
}

test("folding a project whose header is stuck over its scrolled-off rows keeps the header under the pointer", async ({ page }) => {
  // The reported case: the project's own top is scrolled off and its header
  // is stuck to the top of the list over its rows. Folding it ends the
  // project above the list's top edge. Projects below it fill the list, as
  // in the operator's sidebar, so the list does not run out of rows to
  // scroll and absorb the fold.
  await open(page, {
    projects: [project({ unpinned: 6 }), project({ unpinned: 14 }), ...Array.from({ length: 5 }, () => project({ unpinned: 6 }))],
  });
  for (let index = 1; index <= 7; index++) await openProject(page, `Project ${index}`);
  await page.evaluate(() => window.disclosureProbe.scrollProjectPast("directory:/fixture/project-2", 200));
  await settle(page);
  const controls = await page.evaluate(() => window.disclosureProbe.controls());
  const target = controls.find((control) => control.id === "project directory:/fixture/project-2")!;
  expect(target.visible, "the header is stuck on screen before the press").not.toBeNull();
  const x = (target.visible!.left + target.visible!.right) / 2;
  const y = (target.visible!.top + target.visible!.bottom) / 2;
  const result = await press(page, target.id, x, y);
  expect(result, "the press lands on the header").toBeDefined();
  expect(violations(result!)).toEqual([]);
});

const projectArbitrary = fc.record<DisclosureModelProject>({
  pins: fc.integer({ min: 0, max: 3 }),
  unpinned: fc.integer({ min: 0, max: 14 }),
  children: fc.integer({ min: 0, max: 4 }),
  childrenOpen: fc.boolean(),
  settled: fc.integer({ min: 0, max: 6 }),
  snoozed: fc.integer({ min: 0, max: 3 }),
  unpinnedOpen: fc.boolean(),
  settledOpen: fc.boolean(),
  snoozedOpen: fc.boolean(),
});

const actionArbitrary: fc.Arbitrary<DisclosureAction> = fc.oneof(
  // Integer percent: sampled 0..1 doubles pile onto subnormals near zero.
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("scroll" as const),
    fraction: fc.integer({ min: 0, max: 100 }).map((percent) => percent / 100),
  }) },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("press" as const),
    pick: fc.nat(),
    x: fc.integer({ min: 0, max: 100 }),
    y: fc.integer({ min: 0, max: 100 }),
    owner: fc.constantFrom("now", "now", "late", "never"),
    via: fc.constantFrom("pointer", "pointer", "keyboard"),
    wheel: fc.option(fc.integer({ min: -120, max: 120 }).filter((dy) => Math.abs(dy) >= 20), { nil: undefined }),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("jump" as const), pick: fc.nat() }) },
);

/**
 * A step by control name: a scroll to a fraction of the lane, or a press at
 * a point given in percent across and down the control's visible part.
 */
type Step = { scroll: number } | { jump: string } | ({ press: string; x: number; y: number } & PressOptions);

async function openCase(page: Page, spec: DisclosureModelCase, openProjects: readonly number[]) {
  await open(page, spec);
  for (const index of openProjects) {
    if (index < spec.projects.length) await openProject(page, `Project ${index + 1}`);
  }
}

/**
 * Run one step and return what the oracle found. A press that cannot be
 * made (the control is gone or covered) returns undefined; a named example
 * treats that as a failure, the generated model as nothing to check.
 */
/**
 * A Project Index jump lands the project at the top of the list: its section
 * starts at the top band (under the dock when the dock is there), its header
 * in full view, and the project's first row or divider shows below the
 * header, not under it. Returns what broke, or undefined when the index
 * offers no jump.
 */
async function jump(page: Page, key: string): Promise<string[] | undefined> {
  const label = `Project ${key.split("-").pop()}`;
  const button = page.getByRole("button", { name: new RegExp(`^Jump to ${label}(,|$)`) });
  if (await button.count() !== 1) return undefined;
  await button.click();
  await settle(page);
  // The dock can arrive once the list rests, and the list lands again.
  await page.waitForTimeout(150);
  await settle(page);
  const landed = await page.evaluate((directoryKey) => {
    const section = document.querySelector(`.directory-row[data-directory-key="${CSS.escape(directoryKey)}"]`);
    const lane = section?.closest<HTMLElement>(".directory-list");
    const header = section?.querySelector<HTMLElement>(".directory-row__summary");
    if (!section || !lane || !header) return null;
    const bounds = lane.getBoundingClientRect();
    const reach = (element: Element): number => {
      const box = element.getBoundingClientRect();
      const x = (Math.max(box.left, bounds.left) + Math.min(box.right, bounds.right)) / 2;
      let hits = 0;
      for (let y = box.top + 0.5; y < box.bottom; y += 1) {
        const hit = y >= bounds.top && y < bounds.bottom ? document.elementFromPoint(x, y) : null;
        if (hit && element.contains(hit)) hits++;
      }
      return hits / Math.max(1, Math.round(box.height));
    };
    const first = section.querySelector(".thread-row-shell, .directory-row__thread-divider");
    const dockTop = window.disclosureProbe.dockEdges().top;
    return {
      sectionTop: section.getBoundingClientRect().top,
      bandTop: dockTop ?? bounds.top,
      headerReach: reach(header),
      firstReach: first ? reach(first) : null,
    };
  }, key);
  if (!landed) return [`${label} is gone after the jump`];
  const found: string[] = [];
  if (landed.headerReach < 1) found.push(`${label}'s header is not in full view after the jump (${landed.headerReach.toFixed(2)})`);
  if (Math.abs(landed.sectionTop - landed.bandTop) > 1) {
    found.push(`the jump left ${label} at ${landed.sectionTop.toFixed(1)}, not at the top band ${landed.bandTop.toFixed(1)}`);
  }
  if (landed.firstReach === 0) found.push(`${label}'s first row is covered after the jump`);
  return found;
}

async function runStep(page: Page, step: Step): Promise<string[] | undefined> {
  if ("scroll" in step) {
    await page.evaluate((fraction) => window.disclosureProbe.scrollLane(fraction), step.scroll);
    await settle(page);
    return [];
  }
  if ("jump" in step) return jump(page, step.jump);
  const control = (await page.evaluate(() => window.disclosureProbe.controls()))
    .find((candidate) => candidate.id === step.press && candidate.visible !== null);
  if (!control) return undefined;
  const box = control.visible!;
  // Inset so the point is inside the control, not on its edge.
  const x = box.left + 1 + (box.right - box.left - 2) * step.x / 100;
  const y = box.top + 1 + (box.bottom - box.top - 2) * step.y / 100;
  const result = await press(page, control.id, x, y, step);
  return result ? violations(result) : undefined;
}

/**
 * Shrunk counterexamples from the generated model, each failing before its
 * fix. `selected` docks a thread; `open` projects are opened by their headers.
 */
const EXAMPLES: Array<{ name: string; spec: DisclosureModelCase; open: number[]; steps: Step[] }> = [
  {
    // Folding keeps the selected row above the folded section. It remounts
    // there and reveals itself in a passive effect, after the list's layout
    // effect had held the divider; the bottom dock also leaves, which moves
    // where the stuck divider is drawn without moving where it rests.
    name: "folding Settled over the selected row keeps its divider under the pointer",
    spec: {
      projects: [
        project({ pins: 3, unpinned: 14, children: 2, childrenOpen: true, settled: 2, snoozed: 2, settledOpen: true }),
        project({ pins: 1, unpinned: 2, children: 1, childrenOpen: true, settled: 2, snoozed: 1 }),
      ],
      selected: "p1-t21",
    },
    open: [0],
    steps: [{ scroll: 0 }, { press: "section directory:/fixture/project-1 settled", x: 13, y: 1 }],
  },
  {
    // The kept selected row moves the Unpinned divider into a new element,
    // so the press is held by what it pressed, not by its node. The kept
    // row lands under the stuck project header, so the dock arrives and the
    // divider follows the band down. Judged as if the dock were not there,
    // the row then looked uncovered and the dock left again, leaving the
    // divider a reserve from where it was pressed: the dock now stays while
    // the list rests where the press held it.
    name: "folding Unpinned above the kept selected row keeps its divider under the pointer",
    spec: {
      projects: [
        project({ pins: 1, unpinned: 14, children: 3, childrenOpen: true, settledOpen: true, snoozedOpen: true }),
        project({ pins: 2, unpinned: 13, children: 3, settled: 6, snoozed: 3, unpinnedOpen: false, settledOpen: true }),
        project({ pins: 2, unpinned: 4, children: 3, settled: 2, snoozed: 1, unpinnedOpen: false, settledOpen: true }),
        project({ unpinned: 0, children: 3, childrenOpen: true, settled: 2, snoozed: 3, settledOpen: true, snoozedOpen: true }),
        project({ unpinned: 7, children: 1, childrenOpen: true, snoozed: 3, snoozedOpen: true }),
      ],
      selected: "p1-t9",
    },
    open: [2, 1, 0],
    steps: [{ press: "section directory:/fixture/project-1 unpinned", x: 77, y: 52 }],
  },
  {
    // The same press after the list first rendered empty, as while the
    // directory index loads: following the dock needs listeners on the list
    // element that arrives later, not the one present at mount.
    name: "folding Unpinned above the kept selected row follows the dock after the list first rendered empty",
    spec: {
      projects: [
        project({ pins: 1, unpinned: 14, children: 3, childrenOpen: true, settledOpen: true, snoozedOpen: true }),
        project({ pins: 2, unpinned: 13, children: 3, settled: 6, snoozed: 3, unpinnedOpen: false, settledOpen: true }),
        project({ pins: 2, unpinned: 4, children: 3, settled: 2, snoozed: 1, unpinnedOpen: false, settledOpen: true }),
        project({ unpinned: 0, children: 3, childrenOpen: true, settled: 2, snoozed: 3, settledOpen: true, snoozedOpen: true }),
        project({ unpinned: 7, children: 1, childrenOpen: true, snoozed: 3, snoozedOpen: true }),
      ],
      selected: "p1-t9",
      startEmpty: true,
    },
    open: [2, 1, 0],
    steps: [{ press: "section directory:/fixture/project-1 unpinned", x: 77, y: 52 }],
  },
  {
    // Folding the project that holds the selected thread, from where its
    // header sticks over the project's rows near the top of the list. The
    // fold drops the header to where it rests, above the list's top, and
    // the dock judged that layout before the list held the header: it
    // arrived, the header followed it down as far as the list could
    // scroll, and the dock left again once the closed header (which stands
    // for the thread) showed.
    name: "folding the project that holds the selected row keeps its stuck header where it was pressed",
    spec: {
      projects: [
        project({ unpinned: 9 }),
        project({ pins: 3, unpinned: 13, children: 4, childrenOpen: true, settled: 4 }),
      ],
      selected: "p1-t6",
    },
    open: [1],
    steps: [{ scroll: 0.04 }, { press: "project directory:/fixture/project-1", x: 28, y: 66 }],
  },
  {
    // Folding Unpinned keeps the selected row above the folded section,
    // where the stuck project header covers it, so the dock arrives. The
    // divider then sticks under that header, below the dock, and the next
    // section's divider sticks at the same place and draws over it: clear of
    // the dock alone is not on screen. It rests under the stuck header.
    name: "folding Unpinned under the arriving dock leaves its divider clear of the header stuck below it",
    spec: {
      projects: [
        project({ pins: 3, unpinned: 8, settled: 3, snoozed: 2, settledOpen: true, snoozedOpen: true }),
        project({ pins: 2, unpinned: 5, settled: 5, snoozed: 2, settledOpen: true, snoozedOpen: true }),
        project({ pins: 3, children: 1, childrenOpen: true, unpinned: 0, snoozed: 1, unpinnedOpen: false, settledOpen: true, snoozedOpen: true }),
        project({ pins: 3, unpinned: 5, children: 4, childrenOpen: true, settled: 3, snoozed: 1, unpinnedOpen: false, snoozedOpen: true }),
        project({ pins: 3, unpinned: 1, children: 1, childrenOpen: true, settled: 6, settledOpen: true, snoozedOpen: true }),
      ],
      selected: "p1-t5",
    },
    open: [0, 1, 3, 4],
    steps: [{ scroll: 0.05 }, { press: "section directory:/fixture/project-1 unpinned", x: 97, y: 2 }],
  },
  {
    // The operator scrolls on while the owner has not answered a fold of a
    // divider stuck to the bottom. The scroll brings the bottom dock a frame
    // later, which raises the stuck divider without another scroll; the
    // fold then landed where the divider was before the dock came, and the
    // dock left with it one reserve lower than the operator's scroll left it.
    name: "a late fold keeps a bottom-stuck divider where the operator's scroll and the dock left it",
    spec: {
      projects: [
        project({ pins: 2, unpinned: 6, children: 3, snoozed: 2, snoozedOpen: true }),
        project({ pins: 1, unpinned: 11, children: 3, childrenOpen: true, snoozed: 3, unpinnedOpen: false, settledOpen: true, snoozedOpen: true }),
        project({ pins: 1, unpinned: 13, children: 1, snoozed: 2, unpinnedOpen: false, settledOpen: true }),
        project({ pins: 3, unpinned: 12, children: 1, childrenOpen: true, settled: 1, snoozed: 3, snoozedOpen: true }),
        project({ unpinned: 3, childrenOpen: true, settled: 2, unpinnedOpen: false }),
      ],
      selected: "p4-t3",
    },
    open: [2, 1, 3, 4, 0],
    steps: [
      { scroll: 0.35 },
      { press: "project directory:/fixture/project-3", x: 85, y: 50, via: "keyboard" },
      { press: "section directory:/fixture/project-4 snoozed", x: 97, y: 26, owner: "late", wheel: -41 },
    ],
  },
  {
    // A divider stuck to the bottom, pressed where only a sliver of it
    // shows: its section's start holds it below where it would stick. The
    // fold frees it, and it sticks whole just above the edge.
    name: "folding a divider pressed as a sliver at the bottom shows all of it",
    spec: {
      projects: [
        project({ pins: 1, children: 4, childrenOpen: true, settled: 4, snoozed: 1, settledOpen: true, snoozedOpen: true }),
        project({ pins: 2, children: 1, childrenOpen: true, settledOpen: true }),
      ],
      selected: "p1-t9",
    },
    open: [1],
    steps: [{ press: "section directory:/fixture/project-2 unpinned", x: 54, y: 90 }],
  },
  {
    // Pressed where it stuck under the top dock; the operator's scroll then
    // sent the dock away and left the divider resting, no longer stuck. The
    // late fold brings the dock back, and the divider moves clear of it and
    // the header under it, not down with a band it is no longer in.
    name: "a late fold clears a divider the operator's scroll unstuck of the dock that returns",
    spec: {
      projects: [
        project({ pins: 1, unpinned: 2, children: 3, childrenOpen: true }),
        project({ pins: 2, unpinned: 9, children: 3, childrenOpen: true, snoozed: 1, snoozedOpen: true }),
        project({ pins: 2, children: 4, childrenOpen: true, snoozed: 3, settledOpen: true, snoozedOpen: true }),
      ],
      selected: "p1-t2",
    },
    open: [0, 1],
    steps: [
      { scroll: 0.17 },
      { press: "section directory:/fixture/project-1 unpinned", x: 75, y: 91, owner: "late", wheel: -37 },
    ],
  },
  {
    // Opening from the bottom scrolls to the section's start. The selected
    // row scrolls out on the way and its dock arrives at the top, which
    // lowered the stuck header over the whole one-row section.
    name: "opening Settled from the bottom of the list leaves its divider on screen when the dock arrives",
    spec: {
      projects: [
        project({ pins: 3, unpinned: 1, settled: 2, snoozed: 3, settledOpen: true, snoozedOpen: true }),
        project({ pins: 3, unpinned: 5, children: 4, settled: 2, snoozed: 2, unpinnedOpen: false, settledOpen: true }),
        project({ pins: 2, unpinned: 7, children: 3, childrenOpen: true, settled: 1, snoozed: 3, snoozedOpen: true }),
        project({ pins: 3, unpinned: 5, children: 3, settled: 5, snoozed: 3, unpinnedOpen: false, settledOpen: true, snoozedOpen: true }),
      ],
      selected: "p1-t6",
    },
    open: [2, 3, 0],
    steps: [{ scroll: 0 }, { press: "section directory:/fixture/project-3 settled", x: 94, y: 21 }],
  },
  {
    // The owner answers late, and the operator scrolls on in the meantime.
    // The press was held at the position recorded on click, so the fold
    // landing scrolled the list back by however far the operator had moved.
    name: "a fold the owner answers late keeps the divider where the operator scrolled it",
    spec: {
      projects: [
        project({ unpinned: 3, settled: 3, settledOpen: true }),
        ...Array.from({ length: 5 }, () => project({ unpinned: 6 })),
      ],
    },
    open: [0, 1, 2, 3, 4, 5],
    steps: [{ scroll: 0 }, { press: "section directory:/fixture/project-1 settled", x: 50, y: 50, owner: "late", wheel: 60 }],
  },
  {
    // The selected row is below the list, so its dock sits at the bottom,
    // partly over the header. Folding the project hides the row and the dock
    // leaves a frame later; the hold still saw the dock in the render that
    // folded and nudged the header 6px up to clear a dock that was going away.
    name: "folding a project from the keyboard does not clear a dock that was already over its header",
    spec: {
      projects: [
        project({ pins: 1, unpinned: 3, children: 3, settled: 6, snoozed: 2, unpinnedOpen: false, snoozedOpen: true }),
        project({ pins: 3, unpinned: 2, children: 3, settled: 4, snoozedOpen: true }),
        project({ pins: 2, unpinned: 9, children: 4, childrenOpen: true, settled: 4 }),
        project({ pins: 3, unpinned: 9, children: 1, childrenOpen: true, unpinnedOpen: false, settledOpen: true, snoozedOpen: true }),
      ],
      selected: "p3-t15",
    },
    open: [1, 2, 0],
    steps: [
      { press: "section directory:/fixture/project-1 unpinned", x: 71, y: 71, owner: "never" },
      { press: "project directory:/fixture/project-3", x: 39, y: 29, via: "keyboard" },
    ],
  },
];

for (const example of EXAMPLES) {
  test(example.name, async ({ page }) => {
    await openCase(page, example.spec, example.open);
    for (const [index, step] of example.steps.entries()) {
      const found = await runStep(page, step);
      expect(found, `step ${index + 1} presses ${"press" in step ? step.press : "nothing"}`).toBeDefined();
      expect(found, `step ${index + 1}`).toEqual([]);
    }
  });
}

/**
 * A generated run's recorded steps, replayed as the model ran them: a press
 * the model could not make (its control gone or covered, or the press landing
 * on something else) is passed over there, and so here. Every press that was
 * made answers to the same oracle.
 */
async function replaySteps(page: Page, spec: DisclosureModelCase, openProjects: readonly number[], steps: readonly Step[]) {
  await openCase(page, spec, openProjects);
  for (const [index, step] of steps.entries()) {
    expect(await runStep(page, step) ?? [], `step ${index + 1}`).toEqual([]);
  }
}

/**
 * Generated runs that failed, pinned by their recorded steps. Each failed
 * before its fix. The jumps' were product fixes; the last two were fixes to
 * the oracle: no scroll draws either control where it was, so each documents
 * the move the stack forces.
 */
const MODEL_REPLAYS: Array<{ name: string; spec: DisclosureModelCase; open: number[]; steps: Step[] }> = [
  // Opening Project 3 left its header press held; the jump's scroll did not
  // move the list (Project 1 was already at the top), and the press then
  // followed the bottom dock the jump brought, scrolling Project 1 away.
  { name: "a Project Index jump ends a press still held from before it", spec: {"projects":[{"pins":2,"unpinned":9,"children":3,"childrenOpen":false,"settled":1,"snoozed":1,"unpinnedOpen":true,"settledOpen":false,"snoozedOpen":false},{"pins":2,"unpinned":4,"children":2,"childrenOpen":true,"settled":0,"snoozed":0,"unpinnedOpen":true,"settledOpen":false,"snoozedOpen":true},{"pins":3,"unpinned":13,"children":0,"childrenOpen":true,"settled":0,"snoozed":0,"unpinnedOpen":false,"settledOpen":false,"snoozedOpen":false},{"pins":1,"unpinned":7,"children":4,"childrenOpen":false,"settled":2,"snoozed":2,"unpinnedOpen":false,"settledOpen":false,"snoozedOpen":false}],"projectIndex":true,"selected":"p2-t5"}, open: [2], steps: [{"jump":"directory:/fixture/project-1"}] },
  // Landing under the dock that arrived brought the open thread's row out
  // from under the stuck headers by the dock's own measure: the dock left,
  // the jump landed again above, the dock came back, until the jump stopped
  // one reserve low with no dock. The dock is now held where it landed.
  { name: "a Project Index jump settles under the dock it brings", spec: {"projects":[{"pins":1,"unpinned":13,"children":0,"childrenOpen":false,"settled":5,"snoozed":0,"unpinnedOpen":false,"settledOpen":true,"snoozedOpen":false},{"pins":1,"unpinned":1,"children":0,"childrenOpen":false,"settled":4,"snoozed":2,"unpinnedOpen":true,"settledOpen":false,"snoozedOpen":false},{"pins":0,"unpinned":5,"children":1,"childrenOpen":true,"settled":0,"snoozed":0,"unpinnedOpen":true,"settledOpen":false,"snoozedOpen":true},{"pins":0,"unpinned":0,"children":3,"childrenOpen":false,"settled":1,"snoozed":1,"unpinnedOpen":true,"settledOpen":false,"snoozedOpen":true},{"pins":1,"unpinned":1,"children":1,"childrenOpen":true,"settled":6,"snoozed":1,"unpinnedOpen":false,"settledOpen":true,"snoozedOpen":false}],"projectIndex":true,"selected":"p3-t4"}, open: [3], steps: [{"press":"subthreads sub-threads for Thread 3.1","x":95,"y":87,"via":"keyboard"},{"press":"project directory:/fixture/project-4","x":67,"y":47},{"press":"subthreads sub-threads for Thread 3.1","x":74,"y":60,"owner":"never","via":"keyboard"},{"press":"project directory:/fixture/project-3","x":8,"y":28,"owner":"late","wheel":87},{"scroll":0.47},{"scroll":0.94},{"press":"project directory:/fixture/project-2","x":11,"y":0,"owner":"late","wheel":28},{"scroll":0.44},{"jump":"directory:/fixture/project-4"}] },
  // The list fits its viewport, so scrollHeight reports the viewport and the
  // jump's tail fell short of the free space below the content: nothing moved.
  { name: "a Project Index jump lands its project at the top of a list shorter than the viewport", spec: {"projects":[{"pins":3,"unpinned":12,"children":1,"childrenOpen":true,"settled":5,"snoozed":2,"unpinnedOpen":false,"settledOpen":true,"snoozedOpen":false},{"pins":0,"unpinned":6,"children":1,"childrenOpen":true,"settled":1,"snoozed":0,"unpinnedOpen":false,"settledOpen":false,"snoozedOpen":false}],"projectIndex":true,"selected":"p2-t7"}, open: [2,4,3,1], steps: [{"jump":"directory:/fixture/project-2"}] },
  // Pressed where it stuck to the bottom with the Settled divider stuck below
  // it drawn over 14.8px of it: the fold frees the stack, and it sticks just
  // above Settled, in full view.
  { name: "folding a divider partly under the divider stuck below it settles it above that divider", spec: {"projects":[{"pins":2,"unpinned":6,"children":0,"childrenOpen":true,"settled":0,"snoozed":3,"unpinnedOpen":true,"settledOpen":true,"snoozedOpen":false},{"pins":1,"unpinned":7,"children":4,"childrenOpen":false,"settled":2,"snoozed":2,"unpinnedOpen":false,"settledOpen":true,"snoozedOpen":true}]}, open: [3,2,4], steps: [{"press":"project directory:/fixture/project-1","x":99,"y":1,"via":"keyboard"},{"press":"section directory:/fixture/project-1 snoozed","x":6,"y":88,"owner":"never"},{"scroll":0.94},{"scroll":0},{"press":"section directory:/fixture/project-1 snoozed","x":11,"y":3},{"scroll":0.15},{"press":"section directory:/fixture/project-1 snoozed","x":5,"y":65,"owner":"late","via":"keyboard","wheel":42},{"press":"section directory:/fixture/project-1 snoozed","x":48,"y":40},{"scroll":0.21},{"press":"project directory:/fixture/project-2","x":64,"y":6},{"press":"section directory:/fixture/project-2 snoozed","x":46,"y":99}] },
  // The operator's scroll left the divider resting 1.7px under its project's
  // stuck header; opening it gives it rows to stick over, so it sticks just
  // below the header.
  { name: "opening a divider resting just under its stuck header lets it stick below the header", spec: {"projects":[{"pins":2,"unpinned":14,"children":4,"childrenOpen":false,"settled":6,"snoozed":2,"unpinnedOpen":false,"settledOpen":false,"snoozedOpen":false},{"pins":1,"unpinned":13,"children":2,"childrenOpen":true,"settled":5,"snoozed":2,"unpinnedOpen":true,"settledOpen":true,"snoozedOpen":false},{"pins":1,"unpinned":1,"children":1,"childrenOpen":false,"settled":3,"snoozed":1,"unpinnedOpen":false,"settledOpen":false,"snoozedOpen":false},{"pins":3,"unpinned":7,"children":2,"childrenOpen":false,"settled":6,"snoozed":2,"unpinnedOpen":true,"settledOpen":true,"snoozedOpen":true}]}, open: [3,1,4,2], steps: [{"scroll":0.44},{"press":"section directory:/fixture/project-2 settled","x":6,"y":40,"via":"keyboard"},{"press":"project directory:/fixture/project-2","x":10,"y":3,"owner":"late","wheel":70},{"scroll":0.32},{"press":"section directory:/fixture/project-3 settled","x":54,"y":34,"owner":"late","wheel":24}] },
];

for (const example of MODEL_REPLAYS) {
  test(example.name, ({ page }) => replaySteps(page, example.spec, example.open, example.steps));
}

/**
 * How much of the element a press could reach, as a fraction of its height:
 * each pixel row of it inside the lane that hit-tests to it, not to the
 * selected-thread dock or a stuck header drawn over it.
 */
async function reachable(page: Page, selector: string): Promise<number> {
  return page.evaluate((query) => {
    const element = document.querySelector<HTMLElement>(query);
    const lane = element?.closest<HTMLElement>(".directory-list");
    if (!element || !lane) return 0;
    const box = element.getBoundingClientRect();
    const bounds = lane.getBoundingClientRect();
    const x = (Math.max(box.left, bounds.left) + Math.min(box.right, bounds.right)) / 2;
    let hits = 0;
    for (let y = box.top + 0.5; y < box.bottom; y += 1) {
      const hit = y >= bounds.top && y < bounds.bottom ? document.elementFromPoint(x, y) : null;
      if (hit && element.contains(hit)) hits++;
    }
    return hits / Math.max(1, Math.round(box.height));
  }, selector);
}

// A Project Index jump lands the project at the top of the list. Leaving
// the selected row above scrolls it out, and its dock arrives at the top
// after the jump: the list lands the project again, below the dock, or the
// stuck header slides down over the project's first rows. The list first
// renders empty, as while the directory index loads, so the dock's
// listeners must reach the list element that arrives later.
test("a Project Index jump re-lands below the dock that arrives after the list first rendered empty", async ({ page }) => {
  const spec: DisclosureModelCase = {
    projects: [project({ unpinned: 3 }), project({ unpinned: 6 }), project({ unpinned: 8 }), project({ unpinned: 8 })],
    selected: "p1-t1",
    startEmpty: true,
    projectIndex: true,
  };
  await openCase(page, spec, [0, 1]);
  await page.evaluate(() => window.disclosureProbe.scrollLane(0));
  await settle(page);
  const selectedRow = '.directory-list .thread-row-shell[data-thread-key="codex:p1-t1"]';
  expect(await reachable(page, selectedRow), "the selected row starts on screen").toBe(1);
  expect(await page.evaluate(() => window.disclosureProbe.dockEdges().top), "no dock before the jump").toBeNull();

  await page.getByRole("button", { name: "Jump to Project 3", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.disclosureProbe.dockEdges().top), {
    message: "the selected row's dock arrives at the top",
  }).not.toBeNull();
  await settle(page);

  const projectRow = '.directory-row[data-directory-key="directory:/fixture/project-3"]';
  expect(await reachable(page, `${projectRow} .directory-row__summary`), "Project 3's header").toBe(1);
  expect(await reachable(page, `${projectRow} .thread-row-shell[data-thread-key="codex:p3-t1"]`), "Project 3's first row").toBe(1);
});

async function replay(page: Page, spec: DisclosureModelCase, openProjects: number[], actions: DisclosureAction[]) {
  await openCase(page, spec, openProjects);
  // The steps by name, so a failure can be committed as a named example.
  const steps: Step[] = [];
  for (const action of actions) {
    let step: Step;
    if (action.kind === "scroll") {
      step = { scroll: action.fraction };
    } else if (action.kind === "jump") {
      if (!spec.projectIndex || spec.projects.length < 2) continue;
      step = { jump: `directory:/fixture/project-${(action.pick % spec.projects.length) + 1}` };
    } else {
      const pressable = (await page.evaluate(() => window.disclosureProbe.controls()))
        .filter((control) => control.visible !== null);
      if (pressable.length === 0) continue;
      step = {
        press: pressable[action.pick % pressable.length]!.id,
        x: action.x,
        y: action.y,
        ...(action.owner === "now" ? {} : { owner: action.owner }),
        ...(action.via === "pointer" ? {} : { via: action.via }),
        ...(action.owner === "late" && action.wheel ? { wheel: action.wheel } : {}),
      };
    }
    steps.push(step);
    const found = await runStep(page, step);
    if (found && found.length > 0) {
      throw new Error(`${found.join("\n")}\nspec: ${JSON.stringify(spec)}\nopen: ${
        JSON.stringify(openProjects)}\nsteps: ${JSON.stringify(steps)}`);
    }
  }
}

function caseOf(
  projects: DisclosureModelProject[],
  selected: [number, number] | undefined,
  projectIndex: boolean,
): DisclosureModelCase {
  const owner = selected ? projects[selected[0] % projects.length]! : undefined;
  const size = owner ? owner.pins + owner.unpinned + owner.children + owner.settled + owner.snoozed : 0;
  return {
    projects,
    ...(projectIndex ? { projectIndex: true } : {}),
    ...(selected && size > 0
      ? { selected: `p${(selected[0] % projects.length) + 1}-t${(selected[1] % size) + 1}` }
      : {}),
  };
}

// Local search: PWRAGENT_SIDEBAR_DISCLOSURE_RUNS=200 (with PWRAGENT_LAYOUT_SEED
// and PWRAGENT_SIDEBAR_DISCLOSURE_PATH to replay a failure). Commit each
// shrunk counterexample as a named test above.
const modelRuns = Number(process.env.PWRAGENT_SIDEBAR_DISCLOSURE_RUNS ?? 0);
if (modelRuns > 0) {
  test("a pressed disclosure stays under the pointer through generated folds and scrolls", async ({ page }) => {
    test.setTimeout(6_000 * modelRuns + 10_000);
    await fc.assert(fc.asyncProperty(
      fc.array(projectArbitrary, { minLength: 1, maxLength: 5 }),
      fc.option(fc.tuple(fc.nat(), fc.nat()), { nil: undefined }),
      fc.uniqueArray(fc.nat({ max: 4 }), { maxLength: 5 }),
      fc.array(actionArbitrary, { minLength: 1, maxLength: 12, size: "max" }),
      fc.boolean(),
      async (projects, selected, openProjects, actions, projectIndex) =>
        replay(page, caseOf(projects, selected, projectIndex), openProjects, actions),
    ), {
      numRuns: modelRuns,
      seed: process.env.PWRAGENT_LAYOUT_SEED === undefined ? undefined : Number(process.env.PWRAGENT_LAYOUT_SEED),
      path: process.env.PWRAGENT_SIDEBAR_DISCLOSURE_PATH,
      endOnFailure: true,
    });
  });
}


