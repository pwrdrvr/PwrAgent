import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { appStyleRules } from "../../../styles/__tests__/css-style-rules";
import { FixtureDirectoriesList as DirectoriesList } from "../../../test/navigation-presentation-fixture";
import { buildLargeDirectoryFixture } from "./fixtures/directory-performance";

/*
 * Tab to a row control scrolled out above the Directories lane and Chromium
 * scrolls it only as far as the lane's top edge, where the project header is
 * stuck, and, for a row past a section divider, that divider stuck under the
 * header. The control must clear the whole stack: its `scroll-margin-top`
 * is the header, plus a divider when one precedes the row in its list, plus
 * the focus ring's reach.
 *
 * jsdom has no layout, so the oracle is the stack each control would sit
 * under, read from the DOM order of the real list. The margin is resolved
 * from the real `app.css` rules matched against the rendered controls. A
 * headless Chromium sweep of the real sidebar (focus after random scrolls,
 * every folded state) found controls under the header in about 1 case in 7
 * before the rules, and none in 900 after.
 */

afterEach(cleanup);

const FOCUSABLE = "button, a[href], [tabindex]:not([tabindex=\"-1\"])";
const RING_REACH = 5;
const HEADER = 24;

/** The rules that set or feed the focus margin, with their selectors rejoined. */
const rules = appStyleRules
  .filter((rule) => rule.atRules.length === 0 && /--directory-focus-stuck|scroll-margin-top/.test(rule.body)
    && rule.selectors.join(", ").includes("directory-row__threads"))
  .map((rule) => ({ selector: rule.selectors.join(", "), body: rule.body }));

const dividerHeight = Number(/\bmin-height:\s*(\d+)px;/.exec(appStyleRules
  .find((rule) => rule.selectors.length === 1 && rule.selectors[0] === ".directory-row__thread-divider")!.body)?.[1]);

/** Resolves the control's `scroll-margin-top` from the matched rules, without a selected-thread dock. */
function scrollMarginTop(control: HTMLElement): number | undefined {
  const value = (name: string): number | undefined => {
    for (let node: HTMLElement | null = control; node; node = node.parentElement) {
      const owner = rules.filter((rule) => !rule.selector.includes("has-selected-thread-dock-top") && node!.matches(rule.selector))
        .map((rule) => new RegExp(`${name}:\\s*(\\d+)px;`).exec(rule.body)?.[1]).find((match) => match !== undefined);
      if (owner !== undefined) return Number(owner);
    }
    return undefined;
  };
  const rule = rules.find((candidate) => /scroll-margin-top/.test(candidate.body) && control.matches(candidate.selector));
  const expression = rule && /scroll-margin-top:\s*([^;]+);/.exec(rule.body)?.[1];
  if (!expression) return undefined;
  const resolved = expression
    .replace(/var\(--directory-row-header-height\)/g, String(HEADER))
    .replace(/var\((--directory-focus-stuck-[\w-]+), 0px\)/g, (_, name: string) => String(value(name) ?? 0))
    .replace(/calc\(/g, "(")
    .replace(/px/g, "");
  expect(resolved).toMatch(/^[\d\s+().]+$/);
  return Number(new Function(`return (${resolved});`)());
}

function renderProject(options: { pinned: number; settledCollapsed: boolean; directoryThreadsCollapsed?: boolean }) {
  const fixture = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: options.pinned,
    unpinnedThreadsPerDirectory: 4,
    directoryThreadsCollapsed: options.directoryThreadsCollapsed ?? false,
  });
  fixture.threads.slice(-2).forEach((thread, index) => {
    thread.settledAt = 1_000 + index;
  });
  const first = fixture.threads[0]!;
  render(
    <DirectoriesList
      directories={fixture.directories.map((directory) => ({ ...directory, settledCollapsed: options.settledCollapsed }))}
      selectedItemKey={buildThreadIdentityKey(first.source, first.id)}
      threads={fixture.threads}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onReorderThreadPins={async () => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={async () => undefined}
      onSetDirectorySettledCollapsed={async () => undefined}
      onSetSubthreadsCollapsed={async () => undefined}
      onUpdateSubthreadOrder={async () => undefined}
    />,
  );
  return screen.getByRole("list", { name: "Threads in Project 1" });
}

function expectControlsClearTheStack(list: HTMLElement) {
  const dividers = [...list.querySelectorAll<HTMLElement>(".directory-row__thread-divider")];
  const controls = [...list.querySelectorAll<HTMLElement>(".thread-row-shell *")]
    .filter((node) => node.matches(FOCUSABLE));
  expect(controls.length).toBeGreaterThan(0);
  const seen = controls.map((control) => {
    // Oracle: a divider earlier in the list sticks under the header above this row.
    const pastDivider = dividers.some((divider) =>
      Boolean(divider.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING));
    const pinned = control.closest(".thread-row-shell")?.getAttribute("data-thread-pin-state") === "pinned";
    const stack = HEADER + (pastDivider ? dividerHeight : 0) + RING_REACH;
    const margin = scrollMarginTop(control) ?? 0;
    return {
      row: control.closest(".thread-row-shell")?.textContent?.match(/thread \d+/)?.[0],
      control: control.className,
      // Pins and rows past a divider clear exactly their stack. Other rows
      // above a divider may clear one band more (the rule is per list, not
      // per row, so an insertion never restyles the rows after it), never less.
      clears: pinned || pastDivider ? margin === stack : margin >= stack && margin <= stack + dividerHeight,
      margin,
      stack,
    };
  });
  expect(seen.filter((entry) => !entry.clears)).toEqual([]);
}

it("clears the header above pins and the header plus Unpinned past it", () => {
  expectControlsClearTheStack(renderProject({ pinned: 2, settledCollapsed: false }));
});

it("clears the header plus Settled in a project with no pins", () => {
  // No pins, no Unpinned divider: only the settled rows sit under one.
  expectControlsClearTheStack(renderProject({ pinned: 0, settledCollapsed: false }));
});

it("clears the stack while Unpinned is folded and Settled open", () => {
  expectControlsClearTheStack(renderProject({ pinned: 1, settledCollapsed: false, directoryThreadsCollapsed: true }));
});

it("leaves the section dividers out of the row margin", () => {
  // A divider stuck under the header is already in view. With the row
  // margin, Chromium read it as hidden and scrolled the list 29px when it
  // took focus, with the divider staying put.
  const list = renderProject({ pinned: 2, settledCollapsed: false });
  const dividers = [...list.querySelectorAll<HTMLElement>(".directory-row__thread-divider")];
  expect(dividers.map((divider) => divider.dataset.section)).toEqual(["unpinned", "settled"]);
  expect(dividers.map((divider) => scrollMarginTop(divider))).toEqual([undefined, undefined]);
});

it("adds the selected thread's top dock to the stack", () => {
  // The dock floats over the lane's top and the header and dividers stick
  // below it, so the margin carries the dock's reserve too.
  const dock = rules.find((rule) => rule.selector.includes("has-selected-thread-dock-top"));
  expect(dock?.body).toMatch(/--directory-focus-stuck-dock:\s*var\(--selected-thread-dock-reserve, 0px\);/);
  const margin = rules.find((rule) => /scroll-margin-top/.test(rule.body))?.body;
  expect(margin).toMatch(/var\(--directory-focus-stuck-dock, 0px\)/);
});
