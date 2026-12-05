import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryRow } from "../factory-board";
import {
  readFactoryViewPreferences,
  writeFactoryViewPreferences,
} from "../factory-view-preferences";
import { FactoryTimelineView } from "../FactoryTimelineView";
import { FactoryWindow } from "../FactoryWindow";

const ANCHOR_MS = 1_790_000_000_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

function makeRow(index: number, overrides: Partial<FactoryRow> = {}): FactoryRow {
  const number = 400 + index;
  return {
    key: `github:R_aster:${number}`,
    title: `Fixture PR #${number}`,
    context: `#${number} · Pull request`,
    lane: "Waiting",
    reason: "Observed",
    pr: {
      number,
      title: `Fixture PR #${number}`,
      url: `https://github.com/northwind-labs/Aster-Factory-Fixture/pull/${number}`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
      activity: {
        author: "mira",
        updatedAt: ANCHOR_MS - 90 * MINUTE_MS,
        checks: "passed",
        review: "approved",
      },
      localState: {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        mergeable: "mergeable",
      },
    },
    ...overrides,
  };
}

function makeRichBoardRows(): FactoryRow[] {
  return [
    makeRow(31, {
      title: "Cache resolved feature flags per request",
      lane: "Waiting",
      reason: "Checks passed · Approved on GitHub",
      pr: {
        number: 431,
        title: "Cache resolved feature flags per request",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/431",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: {
          author: "mira",
          updatedAt: ANCHOR_MS - 4.2 * HOUR_MS,
          checks: "passed",
          review: "approved",
        },
        localState: {
          threads: [{
            threadRef: "pwragent://thread/t-431?backend=codex&instanceId=peer-studio",
            running: false,
            snoozed: false,
            settled: false,
            instanceId: "peer-studio",
            instanceLabel: "Mac Studio",
            peerStatus: "connected",
            title: "Cache resolved feature flags per request",
            harnessLabel: "Codex · gpt-5.5-codex",
          }],
          agentRunning: false,
          snoozed: false,
          settled: false,
          managedReview: "settled",
          mergeable: "mergeable",
        },
      },
    }),
    makeRow(28, {
      title: "Retry webhook deliveries with jittered backoff",
      lane: "Agents working",
      reason: "Checks in progress",
      pr: {
        number: 428,
        title: "Retry webhook deliveries with jittered backoff",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/428",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "c".repeat(40), baseOid: "b".repeat(40) },
        activity: {
          author: "devon",
          updatedAt: ANCHOR_MS - 14 * MINUTE_MS,
          checks: "pending",
          review: "review_required",
        },
        localState: {
          threads: [{
            threadRef: "pwragent://thread/t-428?backend=claude&instanceId=peer-outpost",
            running: true,
            snoozed: false,
            settled: false,
            instanceId: "peer-outpost",
            instanceLabel: "Linux Outpost",
            peerStatus: "connected",
            title: "Review: Retry webhook deliveries",
            harnessLabel: "Claude · sonnet-5.5",
          }],
          agentRunning: true,
          snoozed: false,
          settled: false,
        },
      },
      evidence: {
        pullRequest: {
          number: 428,
          title: "Retry webhook deliveries with jittered backoff",
          url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/428",
          lifecycle: "open",
          draft: false,
          firstParty: true,
        },
        revision: { headOid: "c".repeat(40), baseOid: "b".repeat(40) },
        revisionState: "current",
        ci: "pending",
        review: "inconclusive",
        reviewCoverage: "complete",
        candidate: { kind: "none" },
        digest: "d-428",
        receipts: [
          { kind: "test", name: "desktop-e2e (macos-26)", source: "github", status: "pending", required: true },
          { kind: "test", name: "unit (linux)", source: "github", status: "current", required: true },
        ],
      },
    }),
    makeRow(25, {
      title: "Move session tokens to the encrypted store",
      lane: "Needs you",
      reason: "Checks failed",
      pr: {
        number: 425,
        title: "Move session tokens to the encrypted store",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/425",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "d".repeat(40), baseOid: "b".repeat(40) },
        activity: {
          author: "alex",
          updatedAt: ANCHOR_MS - 5.6 * HOUR_MS,
          checks: "failed",
          review: "review_required",
        },
        localState: {
          threads: [{
            threadRef: "pwragent://thread/t-425?backend=codex",
            running: false,
            snoozed: false,
            settled: false,
            title: "Move session tokens to the encrypted store",
            harnessLabel: "Codex · gpt-5.5-codex",
          }],
          agentRunning: false,
          snoozed: false,
          settled: false,
        },
      },
    }),
    makeRow(35, {
      title: "Index orders by customer and created date",
      lane: "Agents working",
      reason: "Agent thread running",
      pr: {
        number: 435,
        title: "Index orders by customer and created date",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/435",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "e".repeat(40), baseOid: "b".repeat(40) },
        activity: {
          author: "casey",
          updatedAt: ANCHOR_MS - 12 * MINUTE_MS,
        },
        localState: {
          threads: [{
            threadRef: "pwragent://thread/t-435?backend=codex",
            running: true,
            snoozed: false,
            settled: false,
            title: "Index orders by customer and created date",
            harnessLabel: "Codex · gpt-5.5-codex",
          }],
          agentRunning: true,
          snoozed: false,
          settled: false,
        },
      },
    }),
    makeRow(36, {
      title: "Spike: stream CSV export",
      lane: "Waiting",
      reason: "Draft pull request",
      pr: {
        number: 436,
        title: "Spike: stream CSV export",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/436",
        lifecycle: "open",
        draft: true,
        firstParty: true,
        activity: {
          author: "sasha",
          updatedAt: ANCHOR_MS - 24 * HOUR_MS,
        },
      },
    }),
    {
      key: "run:preflight-241",
      title: "Pre-flight: AST-241 rate-limit SSO callbacks",
      context: "AST-241 · Linear issue",
      lane: "Agents working",
      reason: "Builder working",
      role: "Builder",
      linkedThread: {
        backend: "claude",
        threadId: "t-preflight",
        threadRef: "pwragent://thread/t-preflight?backend=claude&instanceId=peer-studio",
        title: "Pre-flight: AST-241 rate-limit SSO callbacks",
        running: true,
        openPrCount: 0,
        canCloseAndSettle: false,
      },
      run: {
        id: "preflight-241",
        projectKey: "directory:/example/aster",
        repository: "northwind-labs/Aster-Factory-Fixture",
        sourceKey: "linear:AST-241",
        source: {
          kind: "issue",
          workItem: { provider: "linear", id: "AST-241" },
          referenceLabel: "AST-241",
        },
        title: "Pre-flight: AST-241 rate-limit SSO callbacks",
        referenceLabel: "AST-241",
        policy: {
          source: { ref: "main", commitOid: "b".repeat(40), path: ".pwragent/factory.toml", found: false },
          autopilot: { mode: "semi_auto", dailySpendUsd: 20, maxConcurrentRuns: 3 },
          intake: { linearTeam: "AST", label: "factory", redMain: false },
          triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
          verify: { commands: [], uiPaths: [] },
          review: { maxRounds: 3, laterRounds: "new_diff" },
          seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
        },
        stage: "build",
        status: "active",
        activeRole: "Builder",
        changedFiles: [],
        spec: { required: false, approved: true },
        review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: { builder: "pwragent://thread/t-preflight?backend=claude&instanceId=peer-studio" },
        steps: [],
        spendUsd: 0.12,
        revision: 1,
        createdAt: ANCHOR_MS - 5 * MINUTE_MS,
        updatedAt: ANCHOR_MS - 2 * MINUTE_MS,
      },
    },
  ];
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("factory-view-preferences timeline persistence", () => {
  it("persists and restores timeline mode", () => {
    writeFactoryViewPreferences({ viewMode: "timeline" });
    expect(readFactoryViewPreferences().viewMode).toBe("timeline");
  });
});

describe("FactoryTimelineView", () => {
  it("renders multi-host active agents strip, filters Active vs On a PR, and routes clicks to PR drawer or thread", () => {
    const onSelect = vi.fn();
    const onOpenThread = vi.fn();
    render(
      <FactoryTimelineView
        rows={makeRichBoardRows()}
        observedAt={ANCHOR_MS}
        localMachineLabel="MacBook Pro"
        onSelect={onSelect}
        onOpenThread={onOpenThread}
      />,
    );

    const agentsRegion = screen.getByRole("region", { name: "Active agents" });
    expect(within(agentsRegion).getByText("2 on peers")).toBeInTheDocument();
    expect(within(agentsRegion).getAllByRole("listitem")).toHaveLength(3);

    // Local vs remote scanner distinction
    const scanners = agentsRegion.querySelectorAll(".factory-scanner");
    expect(Array.from(scanners).map((el) => el.getAttribute("data-remote"))).toEqual([
      "true",
      "false",
      "true",
    ]);

    // Filter to "On a PR" hides the non-PR preflight thread
    fireEvent.click(within(agentsRegion).getByRole("button", { name: /^On a PR\b/ }));
    expect(within(agentsRegion).getAllByRole("listitem")).toHaveLength(2);

    // Clicking a PR agent opens that PR in the drawer
    fireEvent.click(within(agentsRegion).getByRole("button", { name: /Review: Retry webhook deliveries/ }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0].pr?.number).toBe(428);

    // Switching back to Active and clicking the non-PR agent opens its thread directly
    fireEvent.click(within(agentsRegion).getByRole("button", { name: /^Active\b/ }));
    fireEvent.click(within(agentsRegion).getByRole("button", { name: /Pre-flight: AST-241/ }));
    expect(onOpenThread).toHaveBeenCalledWith("pwragent://thread/t-preflight?backend=claude&instanceId=peer-studio");
  });

  it("shows CI ETA box only when >=5 past runs exist and hides it below 5 runs", () => {
    const rows = makeRichBoardRows();
    const { rerender } = render(
      <FactoryTimelineView
        rows={rows}
        observedAt={ANCHOR_MS}
        ciDurationsByJob={{
          "desktop-e2e (macos-26)": [20 * MINUTE_MS, 22 * MINUTE_MS, 24 * MINUTE_MS, 21 * MINUTE_MS],
        }}
        onSelect={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );

    expect(screen.queryByText(/left · est\./)).toBeNull();
    expect(screen.getAllByText(/running 14m/).length).toBeGreaterThan(0);

    rerender(
      <FactoryTimelineView
        rows={rows}
        observedAt={ANCHOR_MS}
        ciDurationsByJob={{
          "desktop-e2e (macos-26)": [
            20 * MINUTE_MS,
            22 * MINUTE_MS,
            24 * MINUTE_MS,
            21 * MINUTE_MS,
            23 * MINUTE_MS,
          ],
        }}
        onSelect={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );

    expect(screen.getByText("~8m left · est.")).toBeInTheDocument();
  });

  it("zooms 55+ rows strictly via CSS custom properties with zero React re-renders", () => {
    const rows = Array.from({ length: 55 }, (_, i) => makeRow(i));
    let commitCount = 0;
    render(
      <Profiler
        id="timeline"
        onRender={() => {
          commitCount += 1;
        }}
      >
        <FactoryTimelineView
          rows={rows}
          observedAt={ANCHOR_MS}
          onSelect={vi.fn()}
          onOpenThread={vi.fn()}
        />
      </Profiler>,
    );

    const commitsAfterMount = commitCount;
    // Mount should not trigger a redundant snapshot-replacement effect commit.
    expect(commitsAfterMount).toBe(1);
    const canvas = screen.getByTestId("factory-timeline-canvas");
    expect(canvas.style.getPropertyValue("--pph")).toBe("40px");
    expect(canvas.dataset.zoom).toBe("narrow");

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(canvas.style.getPropertyValue("--pph")).toBe("64px");
    expect(canvas.dataset.zoom).toBe("wide");

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(canvas.style.getPropertyValue("--pph")).toBe("110px");
    expect(canvas.dataset.zoom).toBe("wide");

    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(canvas.style.getPropertyValue("--pph")).toBe("64px");
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(canvas.style.getPropertyValue("--pph")).toBe("40px");
    expect(canvas.dataset.zoom).toBe("narrow");

    fireEvent.click(screen.getByRole("button", { name: "Now" }));
    expect(commitCount).toBe(commitsAfterMount);
  });

  it("keeps Drafts collapsed by default, portals the hover/focus card on document.body, and defers group reordering while hovered", () => {
    const onSelect = vi.fn();
    const initialRows = makeRichBoardRows();
    const { rerender } = render(
      <FactoryTimelineView
        rows={initialRows}
        observedAt={ANCHOR_MS}
        onSelect={onSelect}
        onOpenThread={vi.fn()}
      />,
    );

    // Drafts starts collapsed
    const draftsHeader = screen.getByRole("button", { name: /^Drafts\b/ });
    expect(draftsHeader).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /Spike: stream CSV export/ })).toBeNull();
    fireEvent.click(draftsHeader);
    expect(draftsHeader).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /Spike: stream CSV export/ })).toBeInTheDocument();

    // Hover/focus portals hovercard onto document.body and links aria-describedby
    const readyRow = screen.getByRole("button", { name: /Cache resolved feature flags per request/ });
    fireEvent.mouseEnter(readyRow);
    const hoverCard = document.body.querySelector(".factory-timeline__hovercard");
    expect(hoverCard).not.toBeNull();
    expect(hoverCard!.parentElement).toBe(document.body);
    expect(readyRow.getAttribute("aria-describedby")).toBe(hoverCard!.id);
    expect(hoverCard).toHaveTextContent("#431 · Cache resolved feature flags per request");

    // A background refresh moving #431 to Failing must NOT jump mid-hover
    const updatedRows = initialRows.map((r) =>
      r.pr?.number === 431
        ? {
            ...r,
            lane: "Needs you" as const,
            reason: "Checks failed",
            pr: { ...r.pr, activity: { ...r.pr.activity, checks: "failed" as const } },
          }
        : r,
    );
    rerender(
      <FactoryTimelineView
        rows={updatedRows}
        observedAt={ANCHOR_MS + 30_000}
        onSelect={onSelect}
        onOpenThread={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /^Ready, not queued\b/ })).toBeInTheDocument();

    // Leaving hover flushes the pending group change
    fireEvent.mouseLeave(readyRow);
    expect(screen.queryByRole("button", { name: /^Ready, not queued\b/ })).toBeNull();
  });

  // Clicking a row focuses it, and closing the Decision Drawer after a click
  // puts focus back on it, so click focus must not hold refreshes. Keyboard
  // focus does: see factory-pr-chip-interactions.property.test.tsx.
  it("does not freeze background board updates while click focus rests on a row", async () => {
    const initialRows = makeRichBoardRows();
    const { rerender } = render(
      <FactoryTimelineView
        rows={initialRows}
        observedAt={ANCHOR_MS}
        onSelect={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );

    const readyRow = screen.getByRole("button", { name: /Cache resolved feature flags per request/ });
    fireEvent.keyDown(document.body, { key: "Tab" });
    fireEvent.pointerDown(readyRow);
    act(() => { readyRow.focus(); });
    expect(readyRow).toHaveFocus();
    expect(document.body.querySelector(".factory-timeline__hovercard")).not.toBeNull();

    // Background refresh moving #431 out of Ready must apply immediately even while #431 remains click-focused.
    const updatedRows = initialRows.map((r) =>
      r.pr?.number === 431
        ? {
            ...r,
            lane: "Needs you" as const,
            reason: "Checks failed",
            pr: { ...r.pr, activity: { ...r.pr.activity, checks: "failed" as const } },
          }
        : r,
    );
    await act(async () => {
      rerender(
        <FactoryTimelineView
          rows={updatedRows}
          observedAt={ANCHOR_MS + 30_000}
          onSelect={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: /^Ready, not queued\b/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Failing \/ Conflicts\b/ })).toBeInTheDocument();
  });

  // #431 moving from Ready to Failing: a refresh the Timeline holds while the
  // pointer or keyboard focus rests on the rows.
  const regroup431 = (rows: FactoryRow[]): FactoryRow[] => rows.map((r) =>
    r.pr?.number === 431
      ? {
          ...r,
          lane: "Needs you" as const,
          reason: "Checks failed",
          pr: { ...r.pr, activity: { ...r.pr.activity, checks: "failed" as const } },
        }
      : r,
  );
  const timelineAt = (rows: FactoryRow[], observedAt: number) => (
    <FactoryTimelineView rows={rows} observedAt={observedAt} onSelect={vi.fn()} onOpenThread={vi.fn()} />
  );

  // Switching apps blurs the focused row but leaves focus on it, so the held
  // refresh must wait: applying it would remount the row and drop focus.
  it("keeps a refresh held under keyboard focus while the window is in the background", () => {
    const initialRows = makeRichBoardRows();
    const { rerender } = render(timelineAt(initialRows, ANCHOR_MS));
    const readyRow = screen.getByRole("button", { name: /Cache resolved feature flags per request/ });
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => { readyRow.focus(); });
    act(() => { rerender(timelineAt(regroup431(initialRows), ANCHOR_MS + 30_000)); });
    expect(screen.getByRole("button", { name: /^Ready, not queued\b/ })).toBeInTheDocument();

    // The window's blur: no next target, and focus stays on the row.
    fireEvent.focusOut(readyRow, { relatedTarget: null });
    expect(screen.getByRole("button", { name: /^Ready, not queued\b/ })).toBeInTheDocument();
    expect(readyRow).toHaveFocus();
  });

  // A PR chip's context menu is a portal outside the grid: keyboard focus
  // moving into it must not apply the held refresh, which would remount the
  // chip's row and close the menu.
  it("keeps a refresh held while keyboard focus is in a PR chip's menu", () => {
    const initialRows = makeRichBoardRows();
    const { rerender } = render(timelineAt(initialRows, ANCHOR_MS));
    const chip = screen.getByRole("button", { name: /Cache resolved feature flags per request/ })
      .closest(".factory-timeline__row")!
      .querySelector<HTMLElement>(".pr-chip")!;
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => { chip.focus(); });
    act(() => { rerender(timelineAt(regroup431(initialRows), ANCHOR_MS + 30_000)); });

    fireEvent.keyDown(chip, { key: "ContextMenu" });
    fireEvent.contextMenu(chip);
    const menu = screen.getByRole("menu");
    act(() => { within(menu).getAllByRole("menuitem")[0]!.focus(); });
    expect(menu).toContainElement(document.activeElement as HTMLElement);
    expect(screen.getByRole("button", { name: /^Ready, not queued\b/ })).toBeInTheDocument();

    // A later refresh holds too, and the menu stays open.
    act(() => { rerender(timelineAt(regroup431(initialRows), ANCHOR_MS + 60_000)); });
    expect(screen.getByRole("button", { name: /^Ready, not queued\b/ })).toBeInTheDocument();
    expect(screen.getByRole("menu")).toBe(menu);
  });

  // A refresh that keeps a row in place still updates what its card shows when
  // the card comes back after the pointer leaves the PR chip.
  it("shows the latest row data when the pointer comes back off a PR chip", () => {
    const initialRows = makeRichBoardRows();
    const { rerender } = render(timelineAt(initialRows, ANCHOR_MS));
    const readyRow = screen.getByRole("button", { name: /Cache resolved feature flags per request/ });
    const chipWrap = readyRow.closest(".factory-timeline__row")!.querySelector<HTMLElement>("[data-factory-pr-chip]")!;
    fireEvent.mouseEnter(chipWrap);
    expect(document.body.querySelector(".factory-timeline__hovercard")).toBeNull();

    const renamed = initialRows.map((r) =>
      r.pr?.number === 431
        ? { ...r, title: "Cache resolved flags per tenant", pr: { ...r.pr, title: "Cache resolved flags per tenant" } }
        : r,
    );
    act(() => { rerender(timelineAt(renamed, ANCHOR_MS + 30_000)); });
    const title = screen.getByRole("button", { name: /Cache resolved flags per tenant/ });
    fireEvent.mouseOut(chipWrap, { relatedTarget: title });
    expect(document.body.querySelector(".factory-timeline__hovercard")).toHaveTextContent("Cache resolved flags per tenant");
  });

  // Keyboard focus is a fallback for the hover card; focus a click leaves on
  // a row is not, so the card does not linger once the pointer moves away.
  it("hides the hover card when the pointer leaves a row it clicked", () => {
    render(
      <FactoryTimelineView
        rows={makeRichBoardRows()}
        observedAt={ANCHOR_MS}
        onSelect={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );
    const readyRow = screen.getByRole("button", { name: /Cache resolved feature flags per request/ });
    const row = readyRow.closest<HTMLElement>(".factory-timeline__row")!;
    fireEvent.mouseEnter(row);
    fireEvent.pointerDown(readyRow);
    act(() => { readyRow.focus(); });
    expect(document.body.querySelector(".factory-timeline__hovercard")).not.toBeNull();

    fireEvent.mouseLeave(row);
    expect(readyRow).toHaveFocus();
    expect(document.body.querySelector(".factory-timeline__hovercard")).toBeNull();
  });

  it("displays the active estimate CI bar in the hover card when an earlier running check lacks 5 runs", () => {
    const row = makeRow(428, {
      title: "Multi-check PR",
      lane: "Waiting",
      pr: {
        number: 428,
        title: "Multi-check PR",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/428",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: { author: "devon", updatedAt: ANCHOR_MS - 14 * MINUTE_MS, checks: "pending" },
      },
      evidence: {
        pullRequest: {
          number: 428,
          title: "Multi-check PR",
          url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/428",
          lifecycle: "open",
          draft: false,
          firstParty: true,
        },
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        revisionState: "current",
        ci: "pending",
        review: "inconclusive",
        reviewCoverage: "complete",
        candidate: { kind: "none" },
        digest: "d-428-multi",
        receipts: [
          { kind: "test", name: "new-smoke-job", source: "github", status: "pending" },
          { kind: "integration", name: "desktop-e2e (macos-26)", source: "github", status: "pending" },
        ],
      },
    });

    render(
      <FactoryTimelineView
        rows={[row]}
        observedAt={ANCHOR_MS}
        ciDurationsByJob={{
          "new-smoke-job": [5 * MINUTE_MS, 6 * MINUTE_MS],
          "desktop-e2e (macos-26)": [
            20 * MINUTE_MS,
            22 * MINUTE_MS,
            24 * MINUTE_MS,
            21 * MINUTE_MS,
            23 * MINUTE_MS,
          ],
        }}
        onSelect={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );

    const prRow = screen.getByRole("button", { name: /Multi-check PR/ });
    fireEvent.mouseEnter(prRow);
    const hoverCard = document.body.querySelector(".factory-timeline__hovercard");
    expect(hoverCard).not.toBeNull();
    expect(hoverCard).toHaveTextContent("~8m left · est.");
    expect(hoverCard).toHaveTextContent("median 22m of last 5 runs");
  });

  it("keeps hover, focus, and row-selection render work O(1) instead of O(P) across 25 vs 100 rows", () => {
    const measureInteractionRowReads = (rowCount: number): number => {
      let titleReads = 0;
      const rows = Array.from({ length: rowCount }, (_, i) => {
        const base = makeRow(i, {
          pr: {
            number: 1000 + i,
            title: `Scale PR ${i}`,
            url: `https://github.com/northwind-labs/Aster-Factory-Fixture/pull/${1000 + i}`,
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
            activity: { author: "mira", updatedAt: ANCHOR_MS - 2 * HOUR_MS, checks: "passed", review: "approved" },
            localState: {
              threads: [],
              agentRunning: false,
              snoozed: false,
              settled: false,
              managedReview: "settled",
              mergeable: "mergeable",
            },
          },
        });
        return new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === "title") titleReads += 1;
            return Reflect.get(target, prop, receiver);
          },
        });
      });

      const { rerender, unmount } = render(
        <FactoryTimelineView
          rows={rows}
          observedAt={ANCHOR_MS}
          onSelect={() => {}}
          onOpenThread={() => {}}
        />,
      );

      // Reset counter after initial mount so we measure strictly interaction fanout.
      titleReads = 0;
      // The row (not its title-band button) carries the hover card.
      const timelineRows = Array.from(document.querySelectorAll<HTMLElement>(".factory-timeline__row"));
      for (let i = 0; i < 6; i += 1) {
        fireEvent.mouseEnter(timelineRows[i]!);
        fireEvent.mouseLeave(timelineRows[i]!);
      }
      for (let i = 0; i < 4; i += 1) {
        rerender(
          <FactoryTimelineView
            rows={rows}
            observedAt={ANCHOR_MS}
            selectedKey={rows[i]!.key}
            // Fresh inline callbacks like FactoryWindow must not trigger O(P) row re-renders.
            onSelect={() => {}}
            onOpenThread={() => {}}
          />,
        );
      }
      unmount();
      return titleReads;
    };

    const reads25 = measureInteractionRowReads(25);
    const reads100 = measureInteractionRowReads(100);

    // Interaction work must be O(1) per hover/selection, completely independent of total row count P.
    expect(reads100).toBe(reads25);
  });

  it("integrates Timeline into FactoryWindow view switch and opens the Decision Drawer on row activation", async () => {
    const projectKey = "directory:/example/aster";
    const repo = { host: "github.com", owner: "northwind-labs", name: "Aster-Factory-Fixture", id: "repo-T" } as const;
    const projection: FactoryProjectProjection = {
      projectKey,
      repository: repo,
      authority: { source: "local_owner_github", observedAt: ANCHOR_MS },
      inventory: "observed",
      truncated: false,
      pullRequests: [
        {
          number: 431,
          title: "Cache resolved feature flags per request",
          url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/431",
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
          activity: { author: "mira", updatedAt: ANCHOR_MS - 2 * HOUR_MS, checks: "passed", review: "approved" },
        },
      ],
    };
    const read = vi.fn(async () => projection);
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [
        { key: projectKey, label: "Aster", path: "/example/aster", origin: { owner: repo.owner, repository: repo.name } },
      ],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject: read,
    });

    render(<FactoryWindow />);
    await screen.findAllByText(/Cache resolved feature flags per request/);

    const boardTab = screen.getByRole("tab", { name: /^Board/ });
    await act(async () => {
      fireEvent.click(boardTab);
    });
    const callsBeforeTimeline = read.mock.calls.length;
    const timelineTab = await screen.findByRole("tab", { name: "Timeline" });
    await act(async () => {
      fireEvent.click(timelineTab);
    });
    expect(timelineTab).toHaveAttribute("aria-selected", "true");
    expect(readFactoryViewPreferences().viewMode).toBe("timeline");
    expect(screen.getByTestId("factory-timeline-view")).toBeInTheDocument();
    // Switching to Timeline issues zero extra RPCs
    expect(read).toHaveBeenCalledTimes(callsBeforeTimeline);

    // Clicking the Timeline row opens the Decision Drawer
    const rowButton = screen.getByRole("button", { name: /Cache resolved feature flags per request/ });
    await act(async () => {
      fireEvent.click(rowButton);
    });
    expect(await screen.findByRole("complementary")).toBeInTheDocument();
  });
});
