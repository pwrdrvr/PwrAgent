// @vitest-environment jsdom
import { useRef, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryProjectOption, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryReviewTriageSnapshot } from "@pwragent/shared/factory-review-triage";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FactoryProjectSkill } from "@pwragent/shared/factory-workflow";
import { FactoryBacklogView } from "../../features/factory/FactoryBacklogView";
import { FactoryDecisionCard } from "../../features/factory/FactoryDecisionCard";
import { FactoryMergeAllSheet } from "../../features/factory/FactoryMergeAllSheet";
import { FactoryQueueRail } from "../../features/factory/FactoryQueueView";
import { FactoryRemotePrsSheet } from "../../features/factory/FactoryRemotePrs";
import { FactoryReviewTriageSection } from "../../features/factory/FactoryReviewTriageSection";
import { FactorySkillPromptComposer } from "../../features/factory/FactorySkillPromptComposer";
import { FactoryViewBar } from "../../features/factory/FactoryViewBar";
import {
  buildFactoryQueueItem,
  groupFactoryRailNeeds,
  partitionFactoryQueue,
  type FactoryQueueItem,
} from "../../features/factory/factory-queue-model";
import { factoryRows } from "../../features/factory/factory-board";
import {
  checkLabelContentNameMatch,
  checkNoNestedInteractive,
  checkPopoverDismissalContract,
} from "../ui-interaction-invariants";

const NOW = 1_790_000_000_000;
const BASE_OID = "a".repeat(40);
const HEAD_OID = (n: number) => `${n}`.padStart(40, "c");

const TRACKED_PROJECTS: readonly FactoryProjectOption[] = [
  {
    key: "directory:/Users/operator/work/pwragent",
    label: "PwrAgent",
    path: "/Users/operator/work/pwragent",
    origin: { owner: "pwrdrvr", repository: "PwrAgnt" },
    tracked: true,
  },
  {
    key: "directory:/Users/operator/work/docs",
    label: "docs.pwragent.ai",
    path: "/Users/operator/work/docs",
    origin: { owner: "pwrdrvr", repository: "docs.pwragent.ai" },
    tracked: true,
  },
];

const UNTRACKED_PROJECT: FactoryProjectOption = {
  key: "directory:/Users/operator/work/site",
  label: "pwragent-site",
  path: "/Users/operator/work/site",
  origin: { owner: "pwrdrvr", repository: "pwragent-site" },
  tracked: false,
};

const UNTRACKABLE_PROJECT: FactoryProjectOption = {
  key: "directory:/Users/operator/notes/scratch",
  label: "scratch-notes",
  path: "/Users/operator/notes/scratch",
  tracked: false,
};

const ALL_PROJECTS: readonly FactoryProjectOption[] = [
  ...TRACKED_PROJECTS,
  UNTRACKED_PROJECT,
  UNTRACKABLE_PROJECT,
];

function makeProjection(
  pullRequests: FactoryProjectProjection["pullRequests"],
): FactoryProjectProjection {
  return {
    projectKey: TRACKED_PROJECTS[0]!.key,
    repository: { host: "github.com", owner: "pwrdrvr", name: "PwrAgnt" },
    authority: { source: "local_owner_github", observedAt: NOW },
    inventory: "observed",
    truncated: false,
    pullRequests,
  };
}

function makeQueueItems(): FactoryQueueItem[] {
  const projection = makeProjection([
    {
      number: 5084,
      title: "docs(factory): clarify local policy precedence",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/5084",
      lifecycle: "open",
      firstParty: true,
      draft: false,
      revision: { headOid: HEAD_OID(5084), baseOid: BASE_OID },
      activity: {
        checks: "passed",
        updatedAt: NOW - 10 * 60_000,
        author: "huntharo",
        files: [{ path: "docs/factory-autopilot.md", additions: 24, deletions: 4 }],
        changedFiles: ["docs/factory-autopilot.md"],
      },
      localState: {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        mergeable: "mergeable",
      },
    },
    {
      number: 5083,
      title: "feat(factory): tighten queue rail layout",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/5083",
      lifecycle: "open",
      firstParty: true,
      draft: false,
      revision: { headOid: HEAD_OID(5083), baseOid: BASE_OID },
      activity: {
        checks: "failed",
        updatedAt: NOW - 5 * 60_000,
        author: "huntharo",
        files: [{ path: "apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx", additions: 42, deletions: 12 }],
        changedFiles: ["apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx"],
      },
      localState: {
        threads: [{ threadRef: "pwragent://thread/t-5083?backend=codex", running: false, snoozed: false, settled: false }],
        agentRunning: false,
        snoozed: false,
        settled: false,
        mergeable: "mergeable",
      },
    },
    {
      number: 3801,
      title: "WIP: exploratory SQLite WAL checkpoint scheduler",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/3801",
      lifecycle: "open",
      firstParty: true,
      draft: true,
      revision: { headOid: HEAD_OID(3801), baseOid: BASE_OID },
      activity: {
        checks: "pending",
        updatedAt: NOW - 12 * 86_400_000,
        author: "huntharo",
        files: [{ path: "packages/sqlite-storage/src/checkpoint.ts", additions: 30, deletions: 0 }],
        changedFiles: ["packages/sqlite-storage/src/checkpoint.ts"],
      },
      localState: {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        mergeable: "mergeable",
      },
    },
  ]);

  return factoryRows(projection, undefined, new Map()).map((row) =>
    buildFactoryQueueItem({
      row,
      projectKey: TRACKED_PROJECTS[0]!.key,
      projectLabel: TRACKED_PROJECTS[0]!.label,
      repositorySlug: "pwrdrvr/PwrAgnt",
    }),
  );
}

const SAMPLE_TODOS: readonly ThreadTodo[] = [
  {
    id: "todo-backlog-1",
    backend: "codex",
    threadId: "t-5083",
    kind: "reminder",
    title: "Add keyboard shortcut to collapse Quiet 10d+ rows",
    detail: "Allow pressing Q in the Queue rail to toggle quiet PRs.",
    status: "open",
    action: { type: "start_thread", prompt: "Add keyboard shortcut Q for Quiet 10d+ toggle." },
    sourceProject: {
      key: TRACKED_PROJECTS[0]!.key,
      label: TRACKED_PROJECTS[0]!.label,
      path: TRACKED_PROJECTS[0]!.path,
      repositoryKey: "github.com/pwrdrvr/pwragnt",
    },
    createdAt: NOW - 2 * 86_400_000,
    updatedAt: NOW - 2 * 86_400_000,
  },
];

const SAMPLE_SKILLS: readonly FactoryProjectSkill[] = [
  {
    name: "ui-geometric-invariant-audit",
    description: "Audit desktop UI geometric and interaction invariants.",
    origin: "repo",
    sources: 2,
    path: ".agents/skills/ui-geometric-invariant-audit/SKILL.md",
    harnesses: ["codex", "claude"],
    missingHarnesses: [],
    allHarnesses: ["codex", "claude"],
  },
  {
    name: "model-based-bug-hunt",
    description: "Hunt bugs with model-based testing.",
    origin: "repo",
    sources: 1,
    path: ".agents/skills/model-based-bug-hunt/SKILL.md",
    harnesses: ["codex"],
    missingHarnesses: ["claude"],
    allHarnesses: ["codex", "claude"],
  },
];

const SAMPLE_TRIAGE: FactoryReviewTriageSnapshot = {
  headOid: HEAD_OID(5083),
  baseOid: BASE_OID,
  lastReviewedHeadOid: HEAD_OID(5082),
  scope: "delta",
  commitCount: 2,
  unitMode: "hunks",
  totalUnits: 9,
  threshold: 0.6,
  protectedPaths: ["apps/desktop/src/main/shell/ipc/factory-ipc.ts"],
  tier2SkippedClean: false,
  claims: {
    intent: "Fix Factory narrow viewbar layout and popover dismissal.",
    statedRisk: "Low — CSS and hook wiring only.",
    touchedAreas: ["UI", "tests"],
  },
  tier1: {
    provider: "local_clef",
    modelLabel: "Clef-v1",
    calls: 2,
    estimatedUsd: 0.004,
    durationMs: 1400,
  },
  tier2: {
    batchesDispatched: 1,
    maxAgentBatches: 2,
    estimatedUsd: 0.08,
    statusLabel: "1 batch dispatched",
  },
  batches: [
    {
      category: "UI",
      hunks: 6,
      files: ["apps/desktop/src/renderer/src/features/factory/FactoryViewBar.tsx"],
      score: 0.72,
      concernScore: 0.72,
      note: "Responsive grid and popover hooks updated.",
      route: "agent",
      alwaysHumanMatches: [],
    },
    {
      category: "auth",
      hunks: 1,
      files: ["apps/desktop/src/main/shell/ipc/factory-ipc.ts"],
      score: 0.25,
      concernScore: 0.25,
      note: "Protected IPC boundary path.",
      route: "clear",
      alwaysHumanMatches: ["apps/desktop/src/main/shell/ipc/factory-ipc.ts"],
    },
    {
      category: "docs",
      hunks: 2,
      files: ["docs/factory-autopilot.md"],
      score: null,
      note: "Unchanged since last review.",
      route: "skip",
      alwaysHumanMatches: [],
    },
  ],
  findings: [
    {
      id: "finding-1",
      batchCategory: "UI",
      severity: "comment",
      title: "Verify Backlog menu flips upward near viewport bottom",
      location: "apps/desktop/src/renderer/src/features/factory/FactoryBacklogView.tsx:86",
      body: "Ensure useLayoutEffect flips placement when spaceBelow is tight.",
      status: "final",
    },
  ],
  verdict: "comment",
  commitsTable: [
    {
      oid: HEAD_OID(5083),
      message: "fix(desktop): harden Factory viewbar and popovers",
      scope: "delta",
      tier1Usd: 0.004,
      tier2Usd: 0.08,
      verdict: "comment",
      isHead: true,
      superseded: false,
      reviewedAt: NOW - 60_000,
    },
  ],
  triagedAt: NOW - 60_000,
};

afterEach(() => {
  cleanup();
});

describe("Factory dropdown, popover, menu, and surface interaction invariants (jsdom)", () => {
  it("FactoryViewBar scope menu satisfies outside-pointer dismissal, Escape focus restoration, WCAG 2.5.3, and non-nesting laws", () => {
    function ScopeHarness() {
      const [scopeOpen, setScopeOpen] = useState(false);
      const [scope, setScope] = useState<"all" | string>("all");
      return (
        <div>
          <button type="button" data-testid="outside-target">Outside</button>
          <FactoryViewBar
            scope={scope}
            projects={ALL_PROJECTS}
            projectItemCounts={new Map([[TRACKED_PROJECTS[0]!.key, 7], [TRACKED_PROJECTS[1]!.key, 1]])}
            totalItemCount={8}
            scopeOpen={scopeOpen}
            onToggleScopeMenu={setScopeOpen}
            onSelectScope={setScope}
            onTrackProject={vi.fn()}
            onAddProject={vi.fn()}
            homeView="queue"
            onSelectHomeView={vi.fn()}
            queueCount={6}
            backlogCount={2}
            boardViewMode="kanban"
            onSelectBoardViewMode={vi.fn()}
            onOpenBrief={vi.fn()}
            observedAt={NOW}
            busy={false}
            online
            onRefresh={vi.fn()}
            onOpenShortcuts={vi.fn()}
          />
        </div>
      );
    }

    const { container } = render(<ScopeHarness />);
    const trigger = screen.getByTestId("factory-scope");
    const outside = screen.getByTestId("outside-target");

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    expect(
      checkPopoverDismissalContract({
        trigger,
        queryPanel: () => document.querySelector<HTMLElement>("[data-testid=\"factory-scope-menu\"]"),
        outsideTarget: outside,
        expectFocusRestoreOnEscape: true,
      }),
    ).toEqual([]);

    fireEvent.click(trigger);
    const panel = document.querySelector<HTMLElement>("[data-testid=\"factory-scope-menu\"]");
    expect(panel).not.toBeNull();
    expect(checkLabelContentNameMatch(panel!)).toEqual([]);
    expect(checkNoNestedInteractive(panel!)).toEqual([]);
  });

  it("FactoryDecisionCard merge method menu satisfies outside-pointer dismissal, Escape focus restoration, WCAG 2.5.3, and non-nesting laws", () => {
    const items = makeQueueItems();
    const readyItem = items.find((item) => item.row.pr?.number === 5084)!;
    const needsItem = items.find((item) => item.row.pr?.number === 5083)!;

    function DecisionCardHarness() {
      const [method, setMethod] = useState<"squash" | "merge" | "rebase">("squash");
      const [feedbackOpen, setFeedbackOpen] = useState(false);
      const [feedbackText, setFeedbackText] = useState("");
      return (
        <div>
          <button type="button" data-testid="outside-target">Outside</button>
          <FactoryDecisionCard
            item={readyItem}
            runtime={{ phase: "idle", method }}
            canApproveSpec={false}
            canApproveCommit={false}
            canMerge
            canMarkReady={false}
            feedbackOpen={feedbackOpen}
            feedbackText={feedbackText}
            onFeedbackOpenChange={setFeedbackOpen}
            onFeedbackTextChange={setFeedbackText}
            onSendFeedback={vi.fn()}
            onAckChange={vi.fn()}
            onMethodChange={setMethod}
            onMerge={vi.fn()}
            onMarkReady={vi.fn()}
            onDispatchNext={vi.fn()}
            onSnooze={vi.fn()}
            onRecheck={vi.fn()}
          />
          <FactoryDecisionCard
            item={needsItem}
            canApproveSpec={false}
            canApproveCommit={false}
            canMerge
            canMarkReady={false}
            feedbackOpen
            feedbackText="Please add a unit test."
            onFeedbackOpenChange={vi.fn()}
            onFeedbackTextChange={vi.fn()}
            onSendFeedback={vi.fn()}
            onAckChange={vi.fn()}
            onMethodChange={vi.fn()}
            onMerge={vi.fn()}
            onMarkReady={vi.fn()}
            onDispatchNext={vi.fn()}
            onSnooze={vi.fn()}
            onRecheck={vi.fn()}
            ownerThreadRef="pwragent://thread/t-5083?backend=codex"
            onOpenThread={vi.fn()}
          />
        </div>
      );
    }

    const { container } = render(<DecisionCardHarness />);
    const trigger = container.querySelector<HTMLElement>(".factory-method-toggle")!;
    const outside = screen.getByTestId("outside-target");

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    expect(
      checkPopoverDismissalContract({
        trigger,
        queryPanel: () => document.querySelector<HTMLElement>("[role=\"menu\"][aria-label=\"Merge method\"]"),
        outsideTarget: outside,
        expectFocusRestoreOnEscape: true,
      }),
    ).toEqual([]);

    fireEvent.click(trigger);
    const menu = document.querySelector<HTMLElement>("[role=\"menu\"][aria-label=\"Merge method\"]");
    expect(menu).not.toBeNull();
    expect(checkLabelContentNameMatch(menu!)).toEqual([]);
    expect(checkNoNestedInteractive(menu!)).toEqual([]);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape", code: "Escape" });

    // Linux 420px counterexample: trigger near the right viewport edge must
    // align end (`right: 0`) so the 132px menu stays inside the viewport,
    // while a wrapped left-edge trigger keeps start alignment (`left: 0`).
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    let mockTriggerRect = new DOMRect(301, 650, 78, 30);
    const originalProtoRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === trigger) return mockTriggerRect;
      if (this.classList.contains("factory-method-menu")) {
        return new DOMRect(mockTriggerRect.left, mockTriggerRect.bottom + 4, 132, 98);
      }
      return originalProtoRect.call(this);
    });
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 420 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 840 });

      fireEvent.click(trigger);
      let alignedMenu = document.querySelector<HTMLElement>("[role=\"menu\"][aria-label=\"Merge method\"]");
      expect(alignedMenu?.getAttribute("data-align")).toBe("end");
      expect(alignedMenu?.getAttribute("data-placement")).toBe("below");
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape", code: "Escape" });

      mockTriggerRect = new DOMRect(16, 650, 78, 30);
      fireEvent.click(trigger);
      alignedMenu = document.querySelector<HTMLElement>("[role=\"menu\"][aria-label=\"Merge method\"]");
      expect(alignedMenu?.getAttribute("data-align")).toBe("start");
      expect(alignedMenu?.getAttribute("data-placement")).toBe("below");
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalInnerWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
    }
  });

  it("FactoryQueueRail Drafts popover satisfies outside-pointer dismissal, Escape focus restoration, WCAG 2.5.3, and non-nesting laws", () => {
    const items = makeQueueItems();
    const partition = partitionFactoryQueue(items, {}, [], NOW);
    const needsGroups = groupFactoryRailNeeds(partition.needs, {}, false, NOW, NOW);

    function QueueRailHarness() {
      const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
      return (
        <div>
          <button type="button" data-testid="outside-target">Outside</button>
          <FactoryQueueRail
            partition={partition}
            showRepo
            selectedId={items[0]!.id}
            runtime={{}}
            needsGroups={needsGroups}
            showQuiet={false}
            onToggleQuiet={vi.fn()}
            onSelect={vi.fn()}
            onMergeAll={vi.fn()}
            onJumpBoard={vi.fn()}
            onAdoptDraft={vi.fn()}
            rowRefs={rowRefs}
          />
        </div>
      );
    }

    const { container } = render(<QueueRailHarness />);
    const trigger = screen.getByTestId("factory-drafts");
    const outside = screen.getByTestId("outside-target");

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    expect(
      checkPopoverDismissalContract({
        trigger,
        queryPanel: () => document.querySelector<HTMLElement>("[data-testid=\"factory-drafts-popover\"]"),
        outsideTarget: outside,
        expectFocusRestoreOnEscape: true,
      }),
    ).toEqual([]);

    fireEvent.click(trigger);
    const popover = document.querySelector<HTMLElement>("[data-testid=\"factory-drafts-popover\"]");
    expect(popover).not.toBeNull();
    expect(checkLabelContentNameMatch(popover!)).toEqual([]);
    expect(checkNoNestedInteractive(popover!)).toEqual([]);
  });

  it("FactoryBacklogView row menu satisfies dismissal, bottom-edge upward flip, heading hierarchy (h2 under h1), and WCAG 2.5.3 laws", () => {
    const baseCfg = defaultFactoryDeliveryLoopConfig(TRACKED_PROJECTS[0]!.key, { linearTeamKey: "PWR" });
    const { container } = render(
      <main aria-label="Factory">
        <h1>Factory board</h1>
        <button type="button" data-testid="outside-target">Outside</button>
        <FactoryBacklogView
          scope="all"
          projects={TRACKED_PROJECTS}
          todos={SAMPLE_TODOS}
          startHostOptions={[]}
          deliveryLoopProject={TRACKED_PROJECTS[0]}
          deliveryLoopSnapshot={{
            projectKey: TRACKED_PROJECTS[0]!.key,
            linearConnected: true,
            liveExecutionAvailable: true,
            config: { ...baseCfg, enrolled: true, mode: "live" },
            issues: [],
          }}
          onPromoteToBrief={vi.fn()}
          onOpenThread={vi.fn()}
        />
      </main>,
    );

    // Top-level Backlog section headings must be h2 directly under h1 (no h1 -> h3 skip).
    const h2Texts = [...container.querySelectorAll("h2")].map((el) => el.textContent?.trim() ?? "");
    expect(h2Texts.some((t) => t.startsWith("Delivery loop"))).toBe(true);
    expect(h2Texts).toContain("Intake");

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    const trigger = container.querySelector<HTMLElement>(".factory-brow-menu-wrap button[aria-haspopup=\"menu\"]")!;
    const outside = screen.getByTestId("outside-target");

    expect(
      checkPopoverDismissalContract({
        trigger,
        queryPanel: () => document.querySelector<HTMLElement>(".factory-brow-menu"),
        outsideTarget: outside,
        expectFocusRestoreOnEscape: true,
      }),
    ).toEqual([]);

    // Mirror factory.css: `.factory-backlog--v31` owns `overflow: auto` while
    // `.factory-backlog__list` stays `overflow: visible` and hugs its rows.
    const backlogEl = container.querySelector<HTMLElement>(".factory-backlog--v31")!;
    const listEl = container.querySelector<HTMLElement>(".factory-backlog__list")!;
    backlogEl.style.overflowY = "auto";
    listEl.style.overflowY = "visible";

    const originalInnerHeight = window.innerHeight;
    let mockBacklogRect = new DOMRect(0, 80, 420, 680);
    let mockListRect = new DOMRect(0, 140, 420, 56);
    let mockTriggerRect = new DOMRect(300, 152, 28, 28);
    const originalProtoRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === backlogEl) return mockBacklogRect;
      if (this === listEl) return mockListRect;
      if (this === trigger) return mockTriggerRect;
      if (this.classList.contains("factory-brow-menu")) {
        return new DOMRect(180, mockTriggerRect.bottom + 4, 170, 96);
      }
      return originalProtoRect.call(this);
    });
    try {
      // 1. Short backlog where `.factory-backlog__list` hugs the row, but
      // `.factory-backlog--v31` has plenty of room below: must stay "below".
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      fireEvent.click(trigger);
      let menu = document.querySelector<HTMLElement>(".factory-brow-menu");
      expect(menu).not.toBeNull();
      expect(menu!.getAttribute("data-placement")).toBe("below");
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape", code: "Escape" });

      // 2. Row near the top of `.factory-backlog--v31` in a tight scrollpane:
      // `spaceAbove` is bounded by `backlogEl.top` (300), not viewport top (0),
      // so the menu must stay "below" instead of clipping above the pane.
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      mockBacklogRect = new DOMRect(0, 300, 420, 100);
      mockListRect = new DOMRect(0, 304, 420, 44);
      mockTriggerRect = new DOMRect(300, 310, 28, 28);
      fireEvent.click(trigger);
      menu = document.querySelector<HTMLElement>(".factory-brow-menu");
      expect(menu).not.toBeNull();
      expect(menu!.getAttribute("data-placement")).toBe("below");
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape", code: "Escape" });

      // 3. Row near the bottom edge of `.factory-backlog--v31`: menu flips "above".
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      mockBacklogRect = new DOMRect(0, 80, 420, 320);
      mockListRect = new DOMRect(0, 120, 420, 360);
      mockTriggerRect = new DOMRect(300, 360, 28, 28);
      fireEvent.click(trigger);
      menu = document.querySelector<HTMLElement>(".factory-brow-menu");
      expect(menu).not.toBeNull();
      expect(menu!.getAttribute("data-placement")).toBe("above");
      expect(checkLabelContentNameMatch(menu!)).toEqual([]);
      expect(checkNoNestedInteractive(menu!)).toEqual([]);
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
    }
  });

  it("FactorySkillPromptComposer $ popover dismisses on outside pointerdown and Escape while keeping WCAG 2.5.3 and non-nesting laws", () => {
    function SkillComposerHarness() {
      const [value, setValue] = useState("");
      return (
        <div>
          <button type="button" data-testid="outside-target">Outside</button>
          <FactorySkillPromptComposer
            value={value}
            onChange={setValue}
            skills={SAMPLE_SKILLS}
            configuredHarnesses={["codex", "claude"]}
          />
        </div>
      );
    }

    const { container } = render(<SkillComposerHarness />);
    const textarea = screen.getByRole("combobox", { name: "Workflow prompt" }) as HTMLTextAreaElement;
    const outside = screen.getByTestId("outside-target");

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    // Typing "$" opens the portaled skills popover.
    textarea.focus();
    fireEvent.change(textarea, { target: { value: "Run $ui", selectionStart: 7 } });
    expect(document.querySelector(".factory-skill-pop")).not.toBeNull();
    expect(checkLabelContentNameMatch(document.querySelector(".factory-skill-pop")!)).toEqual([]);
    expect(checkNoNestedInteractive(document.querySelector(".factory-skill-pop")!)).toEqual([]);

    // Outside pointerdown must dismiss the portaled skills popover.
    fireEvent.pointerDown(outside);
    fireEvent.mouseDown(outside);
    expect(document.querySelector(".factory-skill-pop")).toBeNull();

    // Re-trigger with a new query and dismiss via Escape; focus stays on the combobox.
    textarea.focus();
    fireEvent.change(textarea, { target: { value: "Run $model", selectionStart: 10 } });
    expect(document.querySelector(".factory-skill-pop")).not.toBeNull();
    fireEvent.keyDown(textarea, { key: "Escape", code: "Escape" });
    expect(document.querySelector(".factory-skill-pop")).toBeNull();
    expect(document.activeElement).toBe(textarea);
  });

  it("FactoryReviewTriageSection and FactoryMergeAllSheet satisfy WCAG 2.5.3 and non-nesting laws", () => {
    const items = makeQueueItems();
    const readyItems = items.filter((item) => item.row.pr?.number === 5084);

    const { container } = render(
      <div>
        <FactoryReviewTriageSection
          triage={SAMPLE_TRIAGE}
          currentHeadOid={HEAD_OID(5083)}
          hasPr
        />
        <FactoryMergeAllSheet
          items={readyItems}
          held={[]}
          mergePullRequest={vi.fn(async (req) => ({
            ok: true as const,
            prNumber: req.prNumber,
            headOid: req.expectedHeadOid,
            mergeCommitSha: HEAD_OID(5084),
          }))}
          onMerged={vi.fn()}
          onRefused={vi.fn()}
          onClose={vi.fn()}
        />
      </div>,
    );

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);
  });

  it("FactoryRemotePrsSheet, untracked Queue empty state, and ViewBar untrack controls satisfy WCAG 2.5.3 and non-nesting laws (including busy Importing state)", () => {
    let resolveImport!: () => void;
    const pendingImport = vi.fn(() => new Promise<void>((resolve) => {
      resolveImport = resolve;
    }));
    const { container, rerender } = render(
      <div>
        <FactoryRemotePrsSheet
          projects={[{
            key: TRACKED_PROJECTS[0]!.key,
            label: TRACKED_PROJECTS[0]!.label,
            repository: "pwrdrvr/PwrAgnt",
            repositoryId: "R_pwragnt",
            prImport: "linked",
            remote: [{
              number: 42,
              title: "Fix PR import scope",
              url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
              draft: false,
              author: "huntharo",
              category: "viewer_authored",
              updatedAt: NOW - 60_000,
            }],
          }]}
          search={vi.fn()}
          onImport={pendingImport}
          onChangePrImport={vi.fn()}
          onClose={vi.fn()}
        />
        <FactoryQueueRail
          partition={partitionFactoryQueue([], {}, [], NOW)}
          showRepo={false}
          selectedId={undefined}
          runtime={{}}
          remotePrCount={3}
          onBrowseRemotePrs={vi.fn()}
          untrackedProjects={[{ key: UNTRACKED_PROJECT.key, label: UNTRACKED_PROJECT.label, slug: "pwrdrvr/pwragent-site" }]}
          onTrackUntrackedProject={vi.fn()}
          onAddProject={vi.fn()}
          needsGroups={groupFactoryRailNeeds([], {}, false, NOW, NOW)}
          showQuiet={false}
          onToggleQuiet={vi.fn()}
          onSelect={vi.fn()}
          onMergeAll={vi.fn()}
          onJumpBoard={vi.fn()}
          rowRefs={{ current: {} }}
        />
      </div>,
    );

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    // Trigger busy Importing… state on the remote PR import button and re-check WCAG 2.5.3!
    fireEvent.click(screen.getByTestId("factory-remote-pr-import"));
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    resolveImport();
    rerender(
      <FactoryViewBar
        scope="all"
        projects={ALL_PROJECTS}
        projectItemCounts={new Map([[TRACKED_PROJECTS[0]!.key, 7], [TRACKED_PROJECTS[1]!.key, 1]])}
        totalItemCount={8}
        scopeOpen={true}
        onToggleScopeMenu={vi.fn()}
        onSelectScope={vi.fn()}
        onCycleScopeProject={vi.fn()}
        onTrackProject={vi.fn()}
        onUntrackProject={vi.fn()}
        onAddProject={vi.fn()}
        homeView="queue"
        onSelectHomeView={vi.fn()}
        queueCount={6}
        backlogCount={2}
        boardViewMode="kanban"
        onSelectBoardViewMode={vi.fn()}
        onOpenBrief={vi.fn()}
        observedAt={NOW}
        busy={false}
        online
        onRefresh={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />,
    );
    expect(screen.getAllByTestId("factory-scope-untrack").length).toBeGreaterThan(0);
    expect(checkLabelContentNameMatch(document.body)).toEqual([]);
    expect(checkNoNestedInteractive(document.body)).toEqual([]);
  });
});
