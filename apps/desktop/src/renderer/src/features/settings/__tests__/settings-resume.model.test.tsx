// Where Settings reopens, checked through the real SettingsScreen. The pure
// property in settings-resume.property.test.ts drives a hand-written mirror of
// the screen; this one mounts the screen, clicks its nav, scrolls its pane and
// unmounts it, so a mirror that drifts from the component cannot hide a bug.
// CI runs only the named counterexamples below; the generated search over
// whole visits is for local runs.
//
// The oracle is what the operator saw at their last close, read from the DOM:
// the page the nav marks, the pane's scroll, and which groups were expanded.
// A plain open must show exactly that; a named open shows the named page at
// the top with the groups as they were, plus the named page's group.
import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsScreen } from "../SettingsScreen";
import { createSettingsResumeMemory } from "../settings-resume";
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_SECTION_LABELS,
  type SettingsSection,
} from "../settings-nav";
import type { DesktopSettingsState } from "../useDesktopSettings";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";

const SECTIONS: SettingsSection[] = ["general", "keyboard", "federation", "git", "models"];
const GROUPS: SettingsSection[] = ["federation", "git", "models"];

/** A nav route: a section, or the n-th child of a group's sublist. */
type Route = { section: SettingsSection; child?: number };

// Federation and Git children are sections of the page already showing; a
// Models child is a page of its own (mirrors `settingsPageKey`).
const pageOf = (route: Route) =>
  route.section === "models" ? `models:${route.child ?? ""}` : route.section;

type Op =
  | { kind: "open"; target?: SettingsSection }
  | { kind: "navigate"; route: Route }
  | { kind: "scroll"; top: number }
  | { kind: "toggle"; group: SettingsSection }
  | { kind: "close" };

const route: fc.Arbitrary<Route> = fc.oneof(
  fc.record({ section: fc.constantFrom(...SECTIONS) }),
  fc.record({ section: fc.constantFrom(...GROUPS), child: fc.integer({ min: 0, max: 1 }) }),
);
const step: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("navigate" as const), route }),
  fc.record({ kind: fc.constant("scroll" as const), top: fc.constantFrom(0, 120, 480) }),
  fc.record({ kind: fc.constant("toggle" as const), group: fc.constantFrom(...GROUPS) }),
);
// Whole visits (open, steps, close), so no generated step lands while
// Settings is closed and gets skipped.
const visits: fc.Arbitrary<Op[]> = fc
  .array(
    fc.record({
      target: fc.option(fc.constantFrom(...SECTIONS), { nil: undefined }),
      steps: fc.array(step, { maxLength: 6 }),
    }),
    { minLength: 2, maxLength: 4 },
  )
  .map((list) => list.flatMap(({ target, steps }): Op[] => [
    { kind: "open", target },
    ...steps,
    { kind: "close" },
  ]));

function settingsState(): DesktopSettingsState {
  const snapshot = createSettingsSnapshot();
  return {
    clearSecret: vi.fn(async () => true), composerImplementation: snapshot.experimental.chatReplyComposer.value,
    loading: false, refresh: vi.fn(async () => undefined), replaceSecret: vi.fn(async () => true), saving: false,
    snapshot, writeConfig: vi.fn(async () => true), writeConfigWithSnapshot: vi.fn(async () => snapshot),
  };
}

const nav = () => document.querySelector<HTMLElement>(".settings-nav")!;
const content = () => document.querySelector<HTMLElement>(".settings-content")!;
const sublist = (section: SettingsSection) =>
  document.getElementById(`settings-nav-sublist-${section}`);
const children = (section: SettingsSection) =>
  Array.from(sublist(section)?.querySelectorAll<HTMLElement>(".settings-nav__subbutton") ?? []);

/** The groups the nav shows expanded, in GROUPS order. */
function shownGroups(): SettingsSection[] {
  return GROUPS.filter((group) => {
    const label = SETTINGS_SECTION_LABELS.get(group)!;
    return within(nav()).queryByRole("button", { name: `Collapse ${label}` }) !== null;
  });
}

/** The route the nav marks as the current page. */
function shownRoute(): Route {
  // A collapsed group's child keeps its marker inside the hidden sublist;
  // the parent row shows it.
  const marked = Array.from(nav().querySelectorAll<HTMLElement>("[aria-current='page']"))
    .filter((mark) => mark.closest("[aria-hidden='true']") === null);
  expect(marked).toHaveLength(1);
  const mark = marked[0]!;
  const list = mark.closest<HTMLElement>(".settings-nav__sublist");
  if (list) {
    const section = list.id.replace("settings-nav-sublist-", "") as SettingsSection;
    return { section, child: children(section).indexOf(mark) };
  }
  const section = SECTIONS.find((id) => SETTINGS_SECTION_LABELS.get(id) === mark.textContent);
  return { section: section! };
}

type Seen = { route: Route; top: number; groups: SettingsSection[] };

/** How the nav should mark `route` with `groups` expanded. */
function marked(route: Route, groups: SettingsSection[]): Route {
  // A collapsed group hands its child's marker to the parent row.
  return route.child !== undefined && groups.includes(route.section)
    ? route
    : { section: route.section };
}

function replay(ops: Op[]) {
  const memory = createSettingsResumeMemory();
  // What the operator saw at their last close.
  let left: Seen | undefined;
  // What the open screen should be showing now.
  let expected: Seen | undefined;
  let unmount: (() => void) | undefined;
  const check = (label: string) => {
    if (!expected) return;
    expect({
      label,
      route: shownRoute(),
      top: content().scrollTop,
      groups: shownGroups(),
    }).toEqual({
      label,
      route: marked(expected.route, expected.groups),
      top: expected.top,
      groups: expected.groups,
    });
  };
  try {
    for (const [step, cmd] of ops.entries()) {
      const label = `${step}: ${JSON.stringify(cmd)}`;
      if (cmd.kind === "open") {
        if (unmount) continue;
        const target: Route | undefined = cmd.target ? { section: cmd.target } : undefined;
        const shown = target ?? left?.route ?? { section: "general" as const };
        const groups = new Set(left?.groups ?? []);
        if (SETTINGS_NAV_GROUPS.has(shown.section)) groups.add(shown.section);
        expected = {
          route: shown,
          top: target === undefined && left ? left.top : 0,
          groups: GROUPS.filter((group) => groups.has(group)),
        };
        unmount = render(
          <SettingsScreen
            initialSection={cmd.target}
            resume={memory}
            settings={settingsState()}
            onClose={() => undefined}
          />,
        ).unmount;
        check(label);
        continue;
      }
      if (!unmount || !expected) continue;
      if (cmd.kind === "navigate") {
        const { section, child } = cmd.route;
        let button: HTMLElement | undefined;
        if (child === undefined) {
          // The parent row, not a child of the same name (Git → Git).
          button = Array.from(nav().querySelectorAll<HTMLElement>(".settings-nav__button"))
            .find((row) => row.textContent === SETTINGS_SECTION_LABELS.get(section));
          if (!button) throw new Error(`${label}: no nav row for ${section}`);
        } else {
          // A collapsed group's children cannot be reached.
          if (!expected.groups.includes(section)) continue;
          button = children(section)[child];
          if (!button) continue;
        }
        fireEvent.click(button);
        // Another page starts at the top, and so does a parent row, which
        // routes to the head of its page. Only a child that jumps to a
        // section of the page already showing keeps the scroll.
        const moved = section !== expected.route.section || child !== expected.route.child;
        if (pageOf(cmd.route) !== pageOf(expected.route) || (moved && child === undefined)) {
          expected.top = 0;
        }
        expected.route = cmd.route;
        if (SETTINGS_NAV_GROUPS.has(section) && !expected.groups.includes(section)) {
          expected.groups = GROUPS.filter((group) => group === section || expected!.groups.includes(group));
        }
      } else if (cmd.kind === "scroll") {
        content().scrollTop = cmd.top;
        fireEvent.scroll(content());
        expected.top = cmd.top;
      } else if (cmd.kind === "toggle") {
        const label = SETTINGS_SECTION_LABELS.get(cmd.group)!;
        const open = expected.groups.includes(cmd.group);
        fireEvent.click(within(nav()).getByRole("button", {
          name: `${open ? "Collapse" : "Expand"} ${label}`,
        }));
        expected.groups = GROUPS.filter((group) =>
          group === cmd.group ? !open : expected!.groups.includes(group));
      } else {
        // What the operator sees as they leave, read from the DOM.
        left = { route: expected.route, top: content().scrollTop, groups: shownGroups() };
        check(label);
        unmount();
        unmount = undefined;
        expected = undefined;
        continue;
      }
      check(label);
    }
  } finally {
    unmount?.();
  }
}

afterEach(cleanup);

// Counterexamples, each confirmed failing with the guard it names removed
// from SettingsScreen.tsx.

// Without the clear on an open that resumes no scroll.
it("pins: a named open left at the top drops the older scroll", () => {
  replay([
    { kind: "open", target: "federation" },
    { kind: "scroll", top: 480 },
    { kind: "close" },
    { kind: "open", target: "federation" },
    { kind: "close" },
    { kind: "open" },
  ]);
});

// Without the clear when the route moves to another page.
it("pins: leaving a page and coming back at the top drops its older scroll", () => {
  replay([
    { kind: "open", target: "federation" },
    { kind: "scroll", top: 480 },
    { kind: "navigate", route: { section: "general" } },
    { kind: "navigate", route: { section: "federation" } },
    { kind: "close" },
    { kind: "open" },
  ]);
});

// Without the memory's copy of the expanded groups.
it("pins: a named open keeps the groups expanded at the last close", () => {
  replay([
    { kind: "open" },
    { kind: "navigate", route: { section: "federation" } },
    { kind: "close" },
    { kind: "open", target: "general" },
  ]);
});

// Each case mounts the whole screen (about 130 ms in jsdom), so the generated
// search runs only locally, with MBT_SEARCH=1 and numRuns raised in the working
// tree (300 runs take about two minutes). The pure property in
// settings-resume.property.test.ts is the one CI runs.
it.runIf(process.env.MBT_SEARCH)("reopens on what the operator saw at close, unless the caller names a page", () => {
  fc.assert(fc.property(visits, (ops) => {
    cleanup();
    replay(ops);
  }), { numRuns: 5 });
});
