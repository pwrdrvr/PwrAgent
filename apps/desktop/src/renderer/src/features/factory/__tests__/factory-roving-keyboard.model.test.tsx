import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { useState, type ReactElement } from "react";
import { afterEach, expect, it } from "vitest";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryViewMode } from "../factory-view-preferences";
import { FactoryBoardBar } from "../FactoryBoardBar";
import { FactoryLocalAutopilotPanel } from "../FactoryPolicyPanel";
import { FactoryViewBar } from "../FactoryViewBar";

/*
 * Rule (WAI-ARIA tabs and radio group, PWR-549 P1-09): a composite widget
 * holds exactly one tab stop, on its selected member. Arrow keys move
 * selection and focus together and wrap at either end; Home and End go to
 * the first and last member. Tabs answer Left/Right only; a radio group
 * answers all four arrows. Any other key leaves both alone.
 *
 * The oracle is a reference roving model, replayed against the real
 * components one key per act(), with each key delivered to whatever element
 * holds DOM focus, the way a browser delivers it. The assertions read
 * document.activeElement, not :focus-visible.
 *
 * Generated key sequences run on the pure core, nextRovingIndex, in
 * lib/__tests__/roving-index.property.test.ts; mounting a tree per generated
 * run is too slow for CI. These fixed sequences check that each component
 * wires that core to focus, tab stops and selection.
 */

afterEach(cleanup);

type Orientation = "horizontal" | "both";

interface Widget {
  name: string;
  orientation: Orientation;
  count: number;
  initial: number;
  render: () => ReactElement;
  /** The composite's members, in order, and the attribute that marks selection. */
  members: (container: HTMLElement) => HTMLElement[];
  selectedAttribute: "aria-selected" | "aria-checked";
}

type Command = { kind: "key"; key: string } | { kind: "click"; index: number };

/** The reference model: where selection and focus go for one key. */
function modelKey(orientation: Orientation, count: number, current: number, key: string): number {
  const vertical = orientation === "both";
  if (key === "ArrowRight" || (vertical && key === "ArrowDown")) return (current + 1) % count;
  if (key === "ArrowLeft" || (vertical && key === "ArrowUp")) return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return current;
}

function replay(widget: Widget, commands: readonly Command[]) {
  const view = render(widget.render());
  let selected = widget.initial;
  const check = (step: string) => {
    const members = widget.members(view.container);
    expect({ step, count: members.length }).toEqual({ step, count: widget.count });
    expect({ step, focused: members.indexOf(document.activeElement as HTMLElement) })
      .toEqual({ step, focused: selected });
    expect({ step, tabStops: members.map((member) => member.tabIndex === 0) })
      .toEqual({ step, tabStops: members.map((_, index) => index === selected) });
    expect({ step, selection: members.map((member) => member.getAttribute(widget.selectedAttribute)) })
      .toEqual({ step, selection: members.map((_, index) => String(index === selected)) });
  };

  // Tab into the widget: the browser lands on its one tab stop.
  const start = widget.members(view.container).find((member) => member.tabIndex === 0);
  expect(start, `${widget.name} has a tab stop`).toBeDefined();
  act(() => {
    start!.focus();
  });
  check("tab in");

  commands.forEach((command, index) => {
    const step = `${widget.name} #${index} ${JSON.stringify(command)}`;
    if (command.kind === "key") {
      act(() => {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: command.key });
      });
      selected = modelKey(widget.orientation, widget.count, selected, command.key);
    } else {
      const target = widget.members(view.container)[command.index % widget.count]!;
      act(() => {
        target.focus();
        fireEvent.click(target);
      });
      selected = command.index % widget.count;
    }
    check(step);
  });
  view.unmount();
}

function ViewBarHarness() {
  const [homeView, setHomeView] = useState<"queue" | "board" | "backlog" | "dreaming">("queue");
  return (
    <FactoryViewBar
      scope="all"
      projects={[]}
      projectItemCounts={new Map()}
      totalItemCount={0}
      scopeOpen={false}
      onToggleScopeMenu={() => {}}
      onSelectScope={() => {}}
      homeView={homeView}
      onSelectHomeView={setHomeView}
      queueCount={3}
      backlogCount={2}
      busy={false}
      online
      onRefresh={() => {}}
      onOpenShortcuts={() => {}}
    />
  );
}

function BoardBarHarness() {
  const [viewMode, setViewMode] = useState<FactoryViewMode>("kanban");
  return (
    <FactoryBoardBar
      viewMode={viewMode}
      onSelectViewMode={setViewMode}
      summary="12 pull requests"
      repositorySlug="pwrdrvr/PwrAgent"
      onOpenBatch={() => {}}
    />
  );
}

const PROJECT: FactoryProjectOption = {
  key: "directory:/repos/pwragent",
  label: "PwrAgnt",
  path: "/repos/pwragent",
  origin: { owner: "pwrdrvr", repository: "PwrAgent" },
};

function autopilotSnapshot(mode: "off" | "observe" | "semi_auto"): FactoryAutopilotProjectSnapshot {
  return {
    projectKey: PROJECT.key,
    policySource: "local",
    repoPolicyFound: false,
    policyWarnings: [],
    activeRunCount: 0,
    maxConcurrentRuns: 4,
    prImport: "linked",
    dailySpendCapUsd: 60,
    todaySpendUsd: 0,
    policy: {
      source: { path: ".pwragent/FACTORY.md", ref: "origin/main", commitOid: "a".repeat(40), found: false },
      autopilot: {
        mode,
        dailySpendUsd: 60,
        maxConcurrentRuns: 4,
        maxConcurrentByState: {
          implement: 2,
          fix: 2,
          review: 2,
          preflight: 1,
          reservedReviewSlots: 1,
          maxTotalConcurrent: 6,
        },
      },
      placement: { executionTarget: "any", requireOutpostForExternalPrs: true },
      triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
      intake: { label: "factory", redMain: false },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 2, laterRounds: "new_diff", coverage: "exact_head" },
      seats: { byBand: { low: 1, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
    },
    runs: [],
    observeSummary: { windowDays: 7, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 60 },
    observeEntries: [],
    observedAt: 1_790_000_000_000,
  };
}

it("a repository budget leaves the operator free to lower local Semi-auto by mouse or keyboard", () => {
  const snapshot = autopilotSnapshot("semi_auto");
  snapshot.localMode = "semi_auto";
  snapshot.repoPolicyFound = true;
  snapshot.policySource = "repo";
  snapshot.policy.source.found = true;
  snapshot.policy.source.rawMarkdown = "---\nautopilot:\n  daily_spend_usd: 500\n---\n";
  snapshot.policy.autopilot.dailySpendUsd = 60;
  snapshot.policyWarnings = ["daily_spend_usd exceeds the local ceiling."];
  snapshot.policy.autopilot.repoMode = null;
  const writes: unknown[] = [];
  const view = render(
    <FactoryLocalAutopilotPanel
      projects={[PROJECT]}
      selectedProject={PROJECT}
      snapshot={snapshot}
      onSelectProject={() => {}}
      onUpdateLocalPolicy={(key, patch) => { writes.push([key, patch]); }}
      onOpenBacklog={() => {}}
    />,
  );
  const modes = within(view.getByRole("radiogroup", { name: "Autopilot mode" }));
  expect(modes.getByRole("radio", { name: "Semi-auto" })).not.toHaveAttribute("aria-disabled", "true");
  fireEvent.click(modes.getByRole("radio", { name: "Observe" }));
  fireEvent.keyDown(modes.getByRole("radio", { name: "Semi-auto" }), { key: "Home" });
  expect(writes).toEqual([
    [PROJECT.key, { autopilotMode: "observe" }],
    [PROJECT.key, { autopilotMode: "off" }],
  ]);
});

it("shows saved authority separately and fences pending, denied and invalid changes", () => {
  const snapshot = autopilotSnapshot("observe");
  snapshot.localMode = "semi_auto";
  snapshot.repoPolicyFound = true;
  snapshot.policy.source.found = true;
  snapshot.policy.source.rawMarkdown = "---\nautopilot:\n  mode: observe\n---\n";
  snapshot.policy.autopilot.repoMode = "observe";
  const writes: unknown[] = [];
  const panel = (busy = false, ownerUnavailable?: string) => (
    <FactoryLocalAutopilotPanel
      projects={[PROJECT]}
      selectedProject={PROJECT}
      snapshot={snapshot}
      localMachineLabel="Studio"
      busy={busy}
      ownerUnavailable={ownerUnavailable}
      workflowLibrary={{ workflows: [], snippets: [], assignments: {
        [PROJECT.key]: { workflowId: "pr-late", automation: {
          mode: "live", paused: false, excludedThreadRefs: [], models: {},
          spendUsd: 50, repairAuthority: "ask", mergeAuthority: "observe",
        } },
      } }}
      onSelectProject={() => {}}
      onUpdateLocalPolicy={(key, patch) => { writes.push([key, patch]); }}
      onOpenBacklog={() => {}}
    />
  );
  const view = render(panel(true));
  const group = within(view.getByRole("radiogroup", { name: "Autopilot mode" }));
  const semi = group.getByRole("radio", { name: "Semi-auto" });
  const observe = group.getByRole("radio", { name: "Observe" });
  expect(semi).toHaveAttribute("aria-checked", "true");
  expect(view.getByText("Effective mode · Observe")).toBeVisible();
  expect(view.getByText("Local profile · Semi-auto")).toBeVisible();
  expect(view.getByText("Owner · Studio")).toBeVisible();
  expect(view.getByText("PR Late · Assigned · Live")).toBeVisible();
  expect(view.getByText(/PR Late still controls publication/)).toBeVisible();
  fireEvent.click(observe);
  view.rerender(panel(false, "Laptop"));
  fireEvent.keyDown(semi, { key: "Home" });
  expect(writes).toEqual([]);
  view.rerender(panel());
  expect(semi).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(observe);
  expect(writes).toEqual([[PROJECT.key, { autopilotMode: "observe" }]]);
  snapshot.localMode = "observe";
  delete snapshot.policy.autopilot.repoMode;
  snapshot.policyWarnings = ["Invalid policy"];
  view.rerender(panel());
  fireEvent.click(semi);
  fireEvent.keyDown(observe, { key: "ArrowRight" });
  expect(writes).toEqual([[PROJECT.key, { autopilotMode: "observe" }], [PROJECT.key, { autopilotMode: "off" }]]);
});

function AutopilotHarness() {
  const [mode, setMode] = useState<"off" | "observe" | "semi_auto">("off");
  return (
    <FactoryLocalAutopilotPanel
      projects={[PROJECT]}
      selectedProject={PROJECT}
      snapshot={autopilotSnapshot(mode)}
      onSelectProject={() => {}}
      onUpdateLocalPolicy={(_, patch) => {
        if (patch.autopilotMode) setMode(patch.autopilotMode);
      }}
      onOpenBacklog={() => {}}
    />
  );
}

const tabsOf = (label: string) => (container: HTMLElement) =>
  within(within(container).getByRole("tablist", { name: label })).getAllByRole("tab");

const WIDGETS: readonly Widget[] = [
  {
    name: "Factory view tabs",
    orientation: "horizontal",
    count: 4,
    initial: 0,
    render: () => <ViewBarHarness />,
    members: tabsOf("View"),
    selectedAttribute: "aria-selected",
  },
  {
    name: "Board layout tabs",
    orientation: "horizontal",
    count: 2,
    initial: 0,
    render: () => <BoardBarHarness />,
    members: tabsOf("Board layout"),
    selectedAttribute: "aria-selected",
  },
  {
    name: "Autopilot mode radios",
    orientation: "both",
    count: 3,
    initial: 0,
    render: () => <AutopilotHarness />,
    members: (container) => within(within(container).getByRole("radiogroup", { name: "Autopilot mode" }))
      .getAllByRole("radio")
      .filter((radio) => radio.getAttribute("aria-disabled") !== "true"),
    selectedAttribute: "aria-checked",
  },
];

for (const widget of WIDGETS) {
  // Committed counterexample: on the pre-fix bar the first Right Arrow left
  // focus and selection on the first member (no arrow handling at all).
  it(`${widget.name} wrap both ends and jump with Home and End`, () => {
    replay(widget, [
      { kind: "key", key: "ArrowRight" },
      { kind: "key", key: "End" },
      { kind: "key", key: "ArrowRight" },
      { kind: "key", key: "ArrowLeft" },
      { kind: "key", key: "Home" },
      { kind: "key", key: "ArrowLeft" },
      { kind: "key", key: "ArrowDown" },
      { kind: "key", key: "a" },
    ]);
  });

  // A pointer pick moves the tab stop too, so the next key roves from the
  // clicked member rather than from the last key's.
  it(`${widget.name} rove from a clicked member`, () => {
    replay(widget, [
      { kind: "click", index: widget.count - 1 },
      { kind: "key", key: "ArrowRight" },
      { kind: "click", index: 1 },
      { kind: "key", key: "ArrowLeft" },
      { kind: "key", key: "Enter" },
      { kind: "key", key: "End" },
      { kind: "key", key: "ArrowUp" },
    ]);
  });
}
