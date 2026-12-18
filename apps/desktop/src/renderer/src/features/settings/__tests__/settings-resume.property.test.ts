// Where Settings opens, across a window's open/move/close cycles. The promise:
// a plain open (gear, ⌘,, the app menu) comes back to the page, scroll and nav
// groups the operator left; a caller that names a page gets that page, at the
// top. The model below tracks only what the operator saw when they closed, not
// the memory's own bookkeeping, so a stale or mis-tagged memory shows up as a
// wrong page or scroll.
import fc from "fast-check";
import { expect, it } from "vitest";
import {
  createSettingsResumeMemory,
  settingsOpeningState,
  type SettingsRoute,
} from "../settings-resume";
import type { SettingsSection } from "../settings-nav";

const ROUTES: SettingsRoute[] = [
  { section: "general" },
  { section: "keyboard" },
  { section: "federation" },
  // A section of the Federation page, not a page of its own.
  { section: "federation", sub: "configuration" },
  { section: "models", sub: "codex" },
  { section: "models", sub: "claude" },
];
const GROUPS: SettingsSection[] = ["federation", "models", "git"];

// Mirrors `settingsPageKey` for the routes above: a Models agent is its own
// page; a Federation sub scrolls the page already showing.
const pageKey = (route: SettingsRoute) =>
  route.section === "models" ? `models:${route.sub ?? ""}` : route.section;

type Op =
  | { kind: "open"; target?: SettingsRoute }
  | { kind: "navigate"; route: SettingsRoute }
  | { kind: "scroll"; top: number }
  | { kind: "toggle"; group: SettingsSection }
  | { kind: "close" };

const route = fc.constantFrom(...ROUTES);
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("open" as const), target: fc.option(route, { nil: undefined }) }),
  fc.record({ kind: fc.constant("navigate" as const), route }),
  fc.record({ kind: fc.constant("scroll" as const), top: fc.constantFrom(0, 120, 480) }),
  fc.record({ kind: fc.constant("toggle" as const), group: fc.constantFrom(...GROUPS) }),
  fc.constant({ kind: "close" as const }),
);

function replay(ops: Op[]) {
  const memory = createSettingsResumeMemory();
  // What the operator last saw, as of their last close.
  let left: { route: SettingsRoute; top: number; groups: Partial<Record<SettingsSection, boolean>> } | undefined;
  // The open screen, as SettingsScreen keeps it.
  let screen: { route: SettingsRoute; top: number; groups: Partial<Record<SettingsSection, boolean>> } | undefined;
  for (const [step, cmd] of ops.entries()) {
    const label = `${step}: ${JSON.stringify(cmd)}`;
    if (cmd.kind === "open") {
      if (screen) continue;
      const opening = settingsOpeningState(memory, cmd.target, pageKey);
      const expectedRoute = cmd.target ?? left?.route ?? { section: "general" };
      const expectedTop = cmd.target === undefined && left && left.top > 0 ? left.top : undefined;
      const expectedGroups = { ...left?.groups };
      if (GROUPS.includes(expectedRoute.section)) expectedGroups[expectedRoute.section] = true;
      expect({ label, route: opening.route }).toEqual({ label, route: expectedRoute });
      expect({ label, top: opening.scrollTop }).toEqual({ label, top: expectedTop });
      expect({ label, groups: opening.openGroups }).toEqual({ label, groups: expectedGroups });
      screen = { route: opening.route, top: opening.scrollTop ?? 0, groups: opening.openGroups };
      memory.route = screen.route;
      memory.openGroups = screen.groups;
      // An open that resumes no scroll is at the top until something scrolls.
      if (opening.scrollTop === undefined) memory.scroll = undefined;
    } else if (!screen) {
      continue;
    } else if (cmd.kind === "navigate") {
      // A different page starts at the top and drops the remembered scroll,
      // and so does a bare route, which opens the head of its page. Only a
      // section of the page already showing keeps it.
      const moved = cmd.route.section !== screen.route.section || cmd.route.sub !== screen.route.sub;
      if (pageKey(cmd.route) !== pageKey(screen.route) || (moved && cmd.route.sub === undefined)) {
        screen.top = 0;
        memory.scroll = undefined;
      }
      screen.route = cmd.route;
      memory.route = cmd.route;
    } else if (cmd.kind === "scroll") {
      screen.top = cmd.top;
      memory.scroll = { pageKey: pageKey(screen.route), top: cmd.top };
    } else if (cmd.kind === "toggle") {
      screen.groups = { ...screen.groups, [cmd.group]: !screen.groups[cmd.group] };
      memory.openGroups = screen.groups;
    } else {
      left = { route: screen.route, top: screen.top, groups: screen.groups };
      screen = undefined;
    }
  }
}

it("reopens where the operator left Settings, unless the caller names a page", () => {
  fc.assert(fc.property(fc.array(op, { maxLength: 24 }), (ops) => replay(ops)), {
    examples: [
      // A named open left at the top, then a plain open: the scroll from
      // the visit before the named one must not come back.
      [[
        { kind: "open", target: { section: "federation" } },
        { kind: "scroll", top: 480 },
        { kind: "close" },
        { kind: "open", target: { section: "federation" } },
        { kind: "close" },
        { kind: "open" },
      ]],
    ],
  });
});
