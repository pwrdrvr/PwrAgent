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
 * the selected row; a control the dock comes to cover moves just clear of
 * it; and a lane already at its top or bottom cannot scroll any further.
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

/** Smooth scrolls run on the real clock; wait until the lane stops moving. */
async function settle(page: Page): Promise<void> {
  let previous = Number.NaN;
  let still = 0;
  for (let attempt = 0; attempt < 60 && still < 4; attempt++) {
    await page.waitForTimeout(50);
    const top = await page.evaluate(() => window.disclosureProbe.laneScrollTop());
    still = top === previous ? still + 1 : 0;
    previous = top;
  }
}

async function openProject(page: Page, name: string): Promise<void> {
  const header = page.getByRole("button", { name, exact: true });
  if (await header.getAttribute("aria-expanded") !== "true") await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
}

/**
 * Press a control at a point and return what the oracle needs, or undefined
 * when the press landed on something else: the selected-thread dock can
 * arrive over the point with a late render after it was chosen.
 */
async function press(page: Page, id: string, x: number, y: number) {
  const snapshot = await page.evaluate(([control, px, py]) => ({
    before: window.disclosureProbe.controls().find((candidate) => candidate.id === control),
    hit: window.disclosureProbe.hits(control, px, py),
    pressed: window.disclosureProbe.describeAt(px, py),
  }), [id, x, y] as const);
  if (!snapshot.before?.visible || !snapshot.hit) return undefined;
  await page.mouse.click(x, y);
  await settle(page);
  const after = await page.evaluate(([control, px, py]) => ({
    landed: window.disclosureProbe.lastPressedControl() === control,
    control: window.disclosureProbe.controls().find((candidate) => candidate.id === control),
    underPointer: window.disclosureProbe.hits(control, px, py),
    limits: window.disclosureProbe.laneLimits(),
    dock: window.disclosureProbe.dockReserve(),
    edges: window.disclosureProbe.dockEdges(),
  }), [id, x, y] as const);
  if (!after.landed) return undefined;
  return {
    before: snapshot.before,
    pressed: snapshot.pressed,
    after: after.control,
    underPointer: after.underPointer,
    limits: after.limits,
    dock: after.dock,
    edges: after.edges,
  };
}

function violations(result: NonNullable<Awaited<ReturnType<typeof press>>>): string[] {
  const { before, after, underPointer, limits, pressed, dock, edges } = result;
  const found: string[] = [];
  if (!after) return [`${before.id} is gone after the press`];
  if (after.expanded === before.expanded) found.push(`${before.id} did not toggle`);
  if (!after.visible) found.push(`${before.id} is off screen after the press`);
  const moved = (after.visible?.top ?? 0) - (before.visible?.top ?? 0);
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
  // band, which the selected-thread dock lowers by its reserve. A fold that
  // hides the selected row brings the dock; the band lowers, the selected
  // row shows again under it, and the dock leaves with the control one
  // reserve lower than it was pressed.
  const inBand = before.stuckToTop && dock > 0 && Math.abs(moved - dock) <= 1;
  // A press that brings the selected row's dock over the control moves it
  // just clear of the dock.
  const clearOfDock = after.visible !== null && (
    (edges.bottom !== null && moved < 0 && Math.abs(after.visible.bottom - edges.bottom) <= 1)
    || (edges.top !== null && moved > 0 && Math.abs(after.visible.top - edges.top) <= 1));
  if (!movesByDesign && !clamped && !inBand && !clearOfDock && !underPointer) {
    found.push(`${before.id} moved out from under the pointer`);
  }
  return found.map((message) => `${message} (${before.expanded ? "folding" : "opening"}${
    before.stuckToBottom ? " from the bottom" : before.stuckToTop ? " from the top" : ""}; top ${before.visible?.top.toFixed(1)} -> ${
    after.visible?.top.toFixed(1) ?? "hidden"}; pressed ${pressed})`);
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
  fc.record({
    kind: fc.constant("scroll" as const),
    fraction: fc.integer({ min: 0, max: 100 }).map((percent) => percent / 100),
  }),
  fc.record({
    kind: fc.constant("press" as const),
    pick: fc.nat(),
    x: fc.integer({ min: 0, max: 100 }),
    y: fc.integer({ min: 0, max: 100 }),
  }),
);

/**
 * A step by control name: a scroll to a fraction of the lane, or a press at
 * a point given in percent across and down the control's visible part.
 */
type Step = { scroll: number } | { press: string; x: number; y: number };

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
async function runStep(page: Page, step: Step): Promise<string[] | undefined> {
  if ("scroll" in step) {
    await page.evaluate((fraction) => window.disclosureProbe.scrollLane(fraction), step.scroll);
    await settle(page);
    return [];
  }
  const control = (await page.evaluate(() => window.disclosureProbe.controls()))
    .find((candidate) => candidate.id === step.press && candidate.visible !== null);
  if (!control) return undefined;
  const box = control.visible!;
  // Inset so the point is inside the control, not on its edge.
  const x = box.left + 1 + (box.right - box.left - 2) * step.x / 100;
  const y = box.top + 1 + (box.bottom - box.top - 2) * step.y / 100;
  const result = await press(page, control.id, x, y);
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
    // so the press is held by what it pressed, not by its node.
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

async function replay(page: Page, spec: DisclosureModelCase, openProjects: number[], actions: DisclosureAction[]) {
  await openCase(page, spec, openProjects);
  // The steps by name, so a failure can be committed as a named example.
  const steps: Step[] = [];
  for (const action of actions) {
    let step: Step;
    if (action.kind === "scroll") {
      step = { scroll: action.fraction };
    } else {
      const pressable = (await page.evaluate(() => window.disclosureProbe.controls()))
        .filter((control) => control.visible !== null);
      if (pressable.length === 0) continue;
      step = { press: pressable[action.pick % pressable.length]!.id, x: action.x, y: action.y };
    }
    steps.push(step);
    const found = await runStep(page, step);
    if (found && found.length > 0) {
      throw new Error(`${found.join("\n")}\nspec: ${JSON.stringify(spec)}\nopen: ${
        JSON.stringify(openProjects)}\nsteps: ${JSON.stringify(steps)}`);
    }
  }
}

function caseOf(projects: DisclosureModelProject[], selected: [number, number] | undefined): DisclosureModelCase {
  const owner = selected ? projects[selected[0] % projects.length]! : undefined;
  const size = owner ? owner.pins + owner.unpinned + owner.children + owner.settled + owner.snoozed : 0;
  return {
    projects,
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
      async (projects, selected, openProjects, actions) =>
        replay(page, caseOf(projects, selected), openProjects, actions),
    ), {
      numRuns: modelRuns,
      seed: process.env.PWRAGENT_LAYOUT_SEED === undefined ? undefined : Number(process.env.PWRAGENT_LAYOUT_SEED),
      path: process.env.PWRAGENT_SIDEBAR_DISCLOSURE_PATH,
      endOnFailure: true,
    });
  });
}
