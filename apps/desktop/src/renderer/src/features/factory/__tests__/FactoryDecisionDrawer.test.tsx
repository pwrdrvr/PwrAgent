// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactoryPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryEvidenceSnapshot } from "@pwragent/shared/factory-projection";
import type { FactoryRow } from "../factory-board";
import * as drawerModel from "../factory-drawer-model";
import { FactoryDecisionDrawer } from "../FactoryDecisionDrawer";
import {
  FactoryChip,
  FactoryHarnessLabel,
  FactoryHostBadge,
  FactoryScanner,
  FactoryStatusGlyph,
} from "../FactoryPrimitives";

afterEach(cleanup);

const HEAD = "7c1e2b0a9f8d7e6c5b4a39281706f5e4d3c2b1a0";
const BASE = "1f9a0c3b8e7d6c5a4b3c2d1e0f9a8b7c6d5e4f3a";
const UUID_OWNER = "123e4567-e89b-12d3-a456-426614174000";
const UUID_REVIEWER = "987e6543-e21b-12d3-a456-426614174999";

function makePolicy(mode: FactoryPolicy["autopilot"]["mode"]): FactoryPolicy {
  return {
    source: { ref: "main", commitOid: BASE, path: ".pwragent/factory.toml", found: true },
    autopilot: { mode, dailySpendUsd: 30, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: false },
    triage: { specNeededThreshold: 0.7, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" },
    seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
  };
}

function makeFixtureRow(overrides: {
  run?: FactoryRun;
  ownerOffline?: boolean;
  ownerTitle?: string;
} = {}): FactoryRow {
  const ownerRef = overrides.ownerOffline
    ? `pwragent://thread/${UUID_OWNER}?backend=codex&instanceId=peer-studio`
    : `pwragent://thread/${UUID_OWNER}?backend=codex`;
  const reviewerRef = `pwragent://thread/${UUID_REVIEWER}?backend=claude&instanceId=peer-linux`;
  return {
    key: "github:R_aster:42",
    title: "Refactor streaming queue backpressure",
    context: "#42 · Pull request",
    lane: "Needs you",
    reason: "2 required checks failed on head 7c1e2b0",
    pr: {
      number: 42,
      title: "Refactor streaming queue backpressure",
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: HEAD, baseOid: BASE },
      activity: { author: "alex", updatedAt: Date.now() - 3_600_000, checks: "failed" },
      localState: {
        threads: [
          {
            threadRef: ownerRef,
            running: !overrides.ownerOffline,
            snoozed: false,
            settled: false,
            ...(overrides.ownerOffline
              ? { instanceId: "peer-studio", instanceLabel: "Mac Studio", peerStatus: "disconnected" }
              : {}),
            ...(overrides.ownerTitle !== undefined ? { title: overrides.ownerTitle } : { title: "Fix streaming queue deadlock" }),
            harnessLabel: "Codex · gpt-5.5-codex",
          },
          {
            threadRef: reviewerRef,
            running: true,
            snoozed: false,
            settled: false,
            instanceId: "peer-linux",
            instanceLabel: "Linux Outpost",
            peerStatus: "connected",
            title: "Independent review on backpressure PR",
            harnessLabel: "Claude · sonnet-4.6",
          },
        ],
        agentRunning: true,
        snoozed: false,
        settled: false,
        managedReview: "running",
      },
    },
    linkedThread: {
      backend: "codex",
      threadId: UUID_OWNER,
      threadRef: ownerRef,
      title: overrides.ownerTitle ?? "Fix streaming queue deadlock",
      running: !overrides.ownerOffline,
      openPrCount: 1,
      canCloseAndSettle: true,
    },
    ...(overrides.run ? { run: overrides.run } : {}),
  };
}

function makeEvidence(): FactoryEvidenceSnapshot {
  return {
    pullRequest: makeFixtureRow().pr!,
    revision: { headOid: HEAD, baseOid: BASE },
    revisionState: "current",
    ci: "failed",
    review: "absent",
    reviewCoverage: "complete",
    candidate: { kind: "none" },
    digest: "ev-42",
    receipts: [
      { kind: "test", name: "linux / unit-tests", source: "github", status: "failed", required: true },
      { kind: "test", name: "macos / desktop-e2e", source: "github", status: "failed", required: true },
      { kind: "integration", name: "typecheck", source: "github", status: "current", required: true },
      { kind: "test", name: "lint", source: "github", status: "current", required: false },
    ],
  };
}

function makeRun(mode: FactoryPolicy["autopilot"]["mode"], status: FactoryRun["status"]): FactoryRun {
  const ownerRef = `pwragent://thread/${UUID_OWNER}?backend=codex`;
  const reviewerRef = `pwragent://thread/${UUID_REVIEWER}?backend=claude&instanceId=peer-linux`;
  return {
    id: "run-42",
    projectKey: "directory:/workspace/aster",
    repository: "northwind-labs/Aster-Factory-Fixture",
    sourceKey: "issue:AST-123",
    source: {
      kind: "issue",
      workItem: { provider: "linear", id: "AST-123" },
      referenceLabel: "AST-123",
    },
    title: "Refactor streaming queue backpressure",
    referenceLabel: "AST-123",
    policy: makePolicy(mode),
    stage: "review",
    status,
    activeRole: "Reviewer",
    prNumber: 42,
    prUrl: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
    headOid: HEAD,
    baseOid: BASE,
    changedFiles: ["src/queue.ts"],
    spec: { required: false, approved: false },
    review: { round: 2, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 1, roundCapHit: false, stewardPushes: 1 },
    threads: { builder: ownerRef, reviewer: reviewerRef },
    steps: [
      {
        id: "s1",
        stage: "build",
        kind: "builder_opened_pr",
        status: "done",
        title: "Opened PR #42",
        detail: "Implemented bounded ring buffer.",
        startedAt: Date.now() - 1_800_000,
        completedAt: Date.now() - 1_500_000,
        threadRef: ownerRef,
      },
      {
        id: "s2",
        stage: "review",
        kind: "review_started",
        status: "running",
        title: "Review round 2",
        detail: "Inspecting backpressure edge cases.",
        startedAt: Date.now() - 600_000,
        threadRef: reviewerRef,
      },
    ],
    spendUsd: 1.84,
    revision: 3,
    createdAt: Date.now() - 7_200_000,
    updatedAt: Date.now() - 120_000,
  };
}

describe("Factory v2 shared primitives", () => {
  it("renders local, peer, and offline host badges with accessible local marker", () => {
    const { container } = render(
      <div>
        <FactoryHostBadge instanceLabel="MacBook Pro" />
        <FactoryHostBadge instanceId="peer-linux" instanceLabel="Linux Outpost" peerStatus="connected" />
        <FactoryHostBadge instanceId="peer-studio" instanceLabel="Mac Studio" peerStatus="disconnected" />
      </div>,
    );
    const hosts = container.querySelectorAll(".factory-host");
    expect(hosts[0]).toHaveAttribute("data-local", "true");
    expect(hosts[0]).toHaveAttribute("data-online", "true");
    expect(hosts[0]).toHaveTextContent("MacBook Pro (this machine)");
    expect(hosts[1]).toHaveAttribute("data-local", "false");
    expect(hosts[1]).toHaveAttribute("data-online", "true");
    expect(hosts[2]).toHaveAttribute("data-local", "false");
    expect(hosts[2]).toHaveAttribute("data-online", "false");
    expect(hosts[2]).toHaveTextContent("Mac Studio· offline");
  });

  it("falls back to Peer when a remote host badge receives a raw UUID as instanceLabel", () => {
    const rawPeerUuid = "550e8400-e29b-41d4-a716-446655440000";
    const { container } = render(
      <FactoryHostBadge instanceId={rawPeerUuid} instanceLabel={rawPeerUuid} peerStatus="disconnected" />,
    );
    const host = container.querySelector(".factory-host");
    expect(host).toHaveTextContent("Peer· offline");
    expect(host).not.toHaveTextContent(rawPeerUuid);
  });

  it("omits unknown or raw-UUID harness labels and exposes accessible scanner & status glyphs", () => {
    const { container } = render(
      <div>
        <FactoryHarnessLabel label="Codex · gpt-5.5-codex" />
        <FactoryHarnessLabel label={UUID_OWNER} />
        <FactoryHarnessLabel label={undefined} />
        <FactoryScanner remote={false} />
        <FactoryScanner remote={true} />
        <FactoryStatusGlyph status="pass" />
        <FactoryStatusGlyph status="fail" />
        <FactoryStatusGlyph status="run" />
        <FactoryStatusGlyph status="wait" />
        <FactoryStatusGlyph status="skip" />
        <FactoryChip tone="warning" mono>head 7c1e2b0</FactoryChip>
      </div>,
    );
    expect(container.querySelectorAll(".factory-harness")).toHaveLength(1);
    expect(screen.getByText("Codex · gpt-5.5-codex")).toBeVisible();
    expect(screen.queryByText(UUID_OWNER)).toBeNull();
    expect(screen.getByRole("img", { name: "Running here" })).toHaveAttribute("data-remote", "false");
    expect(screen.getByRole("img", { name: "Running on a peer" })).toHaveAttribute("data-remote", "true");
    expect(screen.getByRole("img", { name: "Passed" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Failed" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Running" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Waiting" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Skipped" })).toBeVisible();
    expect(screen.getByText("head 7c1e2b0")).toBeVisible();
  });
});

describe("FactoryDecisionDrawer IA (PWR-279)", () => {
  it("renders human titles, single Open thread in head, deduplicated Timeline & Threads, and roving tablist", () => {
    const openThread = vi.fn(async () => {});
    const onClose = vi.fn();
    const run = makeRun("semi_auto", "active");
    const row = makeFixtureRow({ run, ownerTitle: UUID_OWNER });

    render(
      <FactoryDecisionDrawer
        row={row}
        evidence={makeEvidence()}
        observedAt={Date.now() - 40_000}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={onClose}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        onPauseRun={vi.fn()}
        onResumeRun={vi.fn()}
        onTakeOverRun={vi.fn()}
        openThread={openThread}
      />,
    );

    const drawer = within(screen.getByRole("complementary"));
    // Context bar has repo · #PR · issue key and 3 icon buttons.
    expect(drawer.getByText("northwind-labs/Aster-Factory-Fixture")).toBeVisible();
    expect(drawer.getByText("#42")).toBeVisible();
    expect(drawer.getByText("AST-123")).toBeVisible();
    expect(drawer.getByRole("button", { name: "Copy PR link" })).toBeEnabled();
    expect(drawer.getByRole("link", { name: "Open on GitHub" })).toHaveAttribute("href", row.pr!.url);

    // Owner thread falls back to human `#42 · Codex` instead of rendering the raw UUID.
    expect(drawer.getAllByText("#42 · Codex").length).toBeGreaterThan(0);
    expect(drawer.queryByText(UUID_OWNER)).toBeNull();
    expect(drawer.queryByText(UUID_REVIEWER)).toBeNull();

    // Only one primary `Open thread` button in the drawer head.
    const openButtons = drawer.getAllByRole("button", { name: "Open thread" });
    expect(openButtons).toHaveLength(1);
    fireEvent.click(openButtons[0]!);
    expect(openThread).toHaveBeenCalledWith(`pwragent://thread/${UUID_OWNER}?backend=codex`);

    // Metric strip is a named Summary group with 4 cells and attributes activeRole (Reviewer)
    // to the reviewer thread's host & harness rather than the local builder owner thread.
    const summaryGroup = drawer.getByRole("group", { name: "Summary" });
    expect(within(summaryGroup).getByText("Reviewer")).toBeVisible();
    expect(within(summaryGroup).getByText("Linux Outpost")).toBeVisible();
    expect(within(summaryGroup).getByText("Claude · sonnet-4.6")).toBeVisible();
    expect(within(summaryGroup).getByText("$1.84")).toBeVisible();
    expect(within(summaryGroup).getByText("2 of 4 passed")).toBeVisible();

    // WAI-ARIA tabs with roving tabindex + keyboard navigation.
    const overviewTab = drawer.getByRole("tab", { name: "Overview" });
    const evidenceTab = drawer.getByRole("tab", { name: /^Evidence & CI/ });
    const timelineTab = drawer.getByRole("tab", { name: /^Timeline & Threads/ });
    expect(overviewTab).toHaveAttribute("aria-selected", "true");
    expect(overviewTab).toHaveAttribute("tabindex", "0");
    expect(evidenceTab).toHaveAttribute("tabindex", "-1");
    expect(evidenceTab).toHaveTextContent("2 failing");
    expect(timelineTab).toHaveTextContent("2 threads");

    // ArrowRight moves to Evidence & CI and reveals failing checks first.
    overviewTab.focus();
    fireEvent.keyDown(overviewTab, { key: "ArrowRight" });
    expect(evidenceTab).toHaveAttribute("aria-selected", "true");
    expect(evidenceTab).toHaveFocus();
    expect(drawer.getByText("linux / unit-tests")).toBeVisible();

    // End moves to Timeline & Threads.
    fireEvent.keyDown(evidenceTab, { key: "End" });
    expect(timelineTab).toHaveAttribute("aria-selected", "true");
    expect(timelineTab).toHaveFocus();

    // Owner row says `owner · opened above` (no duplicate Open button); secondary thread gets compact `Open`.
    expect(drawer.getByText("owner · opened above")).toBeVisible();
    const secondaryOpen = drawer.getByRole("button", { name: "Open thread: Independent review on backpressure PR" });
    expect(secondaryOpen).toHaveTextContent("Open");
    fireEvent.click(secondaryOpen);
    expect(openThread).toHaveBeenLastCalledWith(`pwragent://thread/${UUID_REVIEWER}?backend=claude&instanceId=peer-linux`);

    // Timeline steps carry host badge + harness attribution and ZERO Open thread buttons.
    const timelineList = drawer.getByRole("heading", { name: "Run timeline" }).closest("section")!;
    expect(within(timelineList).queryAllByRole("button", { name: /Open/i })).toHaveLength(0);
    expect(within(timelineList).getByText("Linux Outpost")).toBeVisible();
    expect(within(timelineList).getByText("Claude · sonnet-4.6")).toBeVisible();

    // Close icon button triggers onClose.
    fireEvent.click(drawer.getByRole("button", { name: "Close and return to the board" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps offline owner Open thread button in place, disabled, with portal tooltip only (no native title)", () => {
    const row = makeFixtureRow({ ownerOffline: true });
    render(
      <FactoryDecisionDrawer
        row={row}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        openThread={vi.fn(async () => {})}
      />,
    );
    const openBtn = within(screen.getByRole("complementary")).getByRole("button", { name: "Open thread" });
    expect(openBtn).toBeDisabled();
    expect(openBtn).toHaveClass("tooltip-target");
    expect(openBtn).toHaveAttribute("data-tooltip", "Mac Studio is offline");
    expect(openBtn).not.toHaveAttribute("title");
  });

  it("uses portal tooltip (no native title) on empty-state Open thread button", () => {
    const row: FactoryRow = {
      key: "github:R_aster:99",
      title: "Unlinked PR",
      context: "#99 · Pull request",
      lane: "Waiting",
      reason: "Waiting for checks",
      pr: {
        number: 99,
        title: "Unlinked PR",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/99",
        lifecycle: "open",
        draft: false,
        firstParty: true,
      },
    };
    render(
      <FactoryDecisionDrawer
        row={row}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        openThread={vi.fn(async () => {})}
      />,
    );
    const openBtn = within(screen.getByRole("complementary")).getByRole("button", { name: "Open thread" });
    expect(openBtn).toBeDisabled();
    expect(openBtn).toHaveClass("tooltip-target");
    expect(openBtn).toHaveAttribute("data-tooltip", "No linked thread yet");
    expect(openBtn).not.toHaveAttribute("title");
  });

  it("surfaces thread navigation error alert even when Timeline & Threads tab is active", async () => {
    const openThread = vi.fn(async () => {
      throw new Error("boom");
    });
    const run = makeRun("semi_auto", "active");
    const row = makeFixtureRow({ run });

    render(
      <FactoryDecisionDrawer
        row={row}
        evidence={makeEvidence()}
        observedAt={Date.now() - 40_000}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        openThread={openThread}
      />,
    );

    const drawer = within(screen.getByRole("complementary"));
    fireEvent.click(drawer.getByRole("tab", { name: /^Timeline & Threads/ }));
    const secondaryOpen = drawer.getByRole("button", { name: "Open thread: Independent review on backpressure PR" });
    await act(async () => {
      fireEvent.click(secondaryOpen);
      await Promise.resolve();
    });

    const alert = drawer.getByRole("alert");
    expect(alert).toBeVisible();
    expect(alert).toHaveTextContent("Could not open the evidence thread.");
  });

  it("ticks the Elapsed metric live without re-rendering or recomputing drawer threads/gates on idle ticks", () => {
    vi.useFakeTimers();
    const resolveThreadsSpy = vi.spyOn(drawerModel, "resolveDrawerThreads");
    const resolveGatesSpy = vi.spyOn(drawerModel, "resolveDrawerLandingGates");
    try {
      const startTime = 1_700_000_000_000;
      vi.setSystemTime(startTime);
      const run = makeRun("semi_auto", "active");
      run.createdAt = startTime;
      const row = makeFixtureRow({ run });

      render(
        <FactoryDecisionDrawer
          row={row}
          evidence={makeEvidence()}
          observedAt={startTime}
          busy={false}
          online={true}
          canCompare={false}
          drawerRef={createRef()}
          titleRef={createRef()}
          onClose={vi.fn()}
          onRefresh={vi.fn()}
          onCompare={vi.fn()}
          openThread={vi.fn(async () => {})}
        />,
      );

      const summaryGroup = within(screen.getByRole("complementary")).getByRole("group", { name: "Summary" });
      expect(within(summaryGroup).getByText("<1m")).toBeVisible();
      const threadsCallsAfterMount = resolveThreadsSpy.mock.calls.length;
      const gatesCallsAfterMount = resolveGatesSpy.mock.calls.length;

      for (let tick = 0; tick < 8; tick += 1) {
        act(() => {
          vi.advanceTimersByTime(15_000);
        });
      }
      expect(within(summaryGroup).getByText("2m")).toBeVisible();
      expect(resolveThreadsSpy.mock.calls.length).toBe(threadsCallsAfterMount);
      expect(resolveGatesSpy.mock.calls.length).toBe(gatesCallsAfterMount);
    } finally {
      resolveThreadsSpy.mockRestore();
      resolveGatesSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ignores stale openThread rejections when a newer thread navigation succeeds", async () => {
    let rejectFirst: ((error: Error) => void) | undefined;
    const openThread = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      }))
      .mockResolvedValueOnce(undefined);
    const run = makeRun("semi_auto", "active");
    const row = makeFixtureRow({ run });

    render(
      <FactoryDecisionDrawer
        row={row}
        evidence={makeEvidence()}
        observedAt={Date.now() - 40_000}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        openThread={openThread}
      />,
    );

    const drawer = within(screen.getByRole("complementary"));
    const ownerOpen = drawer.getByRole("button", { name: "Open thread" });
    fireEvent.click(ownerOpen);
    fireEvent.click(ownerOpen);
    await act(async () => {
      rejectFirst?.(new Error("stale failure"));
      await Promise.resolve();
    });
    expect(drawer.queryByRole("alert")).toBeNull();
  });

  it.each([
    { label: "no run", run: undefined, expectedText: /Autopilot off/, pause: false, resume: false, takeOver: false },
    { label: "mode off", run: makeRun("off", "active"), expectedText: /Autopilot off/, pause: false, resume: false, takeOver: false },
    { label: "active semi-auto", run: makeRun("semi_auto", "active"), expectedText: /Semi-auto/, pause: true, resume: false, takeOver: true },
    { label: "paused semi-auto", run: makeRun("semi_auto", "paused"), expectedText: /paused/, pause: false, resume: true, takeOver: true },
    { label: "taken over", run: makeRun("semi_auto", "taken_over"), expectedText: /Taken over/, pause: false, resume: false, takeOver: false },
    { label: "completed", run: makeRun("enforce", "completed"), expectedText: /Completed/, pause: false, resume: false, takeOver: false },
    { label: "cancelled", run: makeRun("enforce", "cancelled"), expectedText: /Cancelled/, pause: false, resume: false, takeOver: false },
  ])("renders mode-aware Run bar for $label", ({ run, expectedText, pause, resume, takeOver }) => {
    render(
      <FactoryDecisionDrawer
        row={makeFixtureRow({ run })}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        onPauseRun={vi.fn()}
        onResumeRun={vi.fn()}
        onTakeOverRun={vi.fn()}
        openThread={vi.fn(async () => {})}
      />,
    );
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.getByText(expectedText)).toBeVisible();
    expect(Boolean(drawer.queryByRole("button", { name: "Pause run" }))).toBe(pause);
    expect(Boolean(drawer.queryByRole("button", { name: "Resume run" }))).toBe(resume);
    expect(Boolean(drawer.queryByRole("button", { name: "Take over" }))).toBe(takeOver);
  });
});

describe("FactoryDecisionDrawer actions say what they do", () => {
  function renderDrawer(row: FactoryRow, extra: Partial<Parameters<typeof FactoryDecisionDrawer>[0]> = {}) {
    return render(
      <FactoryDecisionDrawer
        row={row}
        evidence={makeEvidence()}
        observedAt={Date.now() - 40_000}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        openThread={vi.fn(async () => {})}
        {...extra}
      />,
    );
  }

  /** The fixture with nothing running: its owner idle and no managed review in flight. */
  function idleRow(row = makeFixtureRow()): FactoryRow {
    return {
      ...row,
      linkedThread: { ...row.linkedThread!, running: false },
      pr: {
        ...row.pr!,
        localState: {
          ...row.pr!.localState!,
          threads: row.pr!.localState!.threads.map((thread) => ({ ...thread, running: false })),
          agentRunning: false,
          managedReview: undefined,
        },
      },
    };
  }

  function greenEvidence(): FactoryEvidenceSnapshot {
    const evidence = makeEvidence();
    return {
      ...evidence,
      ci: "passed",
      receipts: evidence.receipts.map((receipt) => ({ ...receipt, status: "current" as const })),
    };
  }

  afterEach(() => window.localStorage.clear());

  it("shows the live turn instead of a step while the owning thread is running", () => {
    renderDrawer(makeFixtureRow(), { submitPreparation: vi.fn() as never, startReview: vi.fn() as never });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.getByText("Turn running in thread…", { selector: ".factory-next-step span" })).toBeVisible();
    expect(drawer.queryByRole("button", { name: /merge-ready|Fix |Rebase|Check CI|Start managed review|Start thread/ })).toBeNull();
  });

  it("shows the running managed review instead of a step", () => {
    const row = idleRow();
    renderDrawer({ ...row, pr: { ...row.pr!, localState: { ...row.pr!.localState!, managedReview: "running" } } }, {
      submitPreparation: vi.fn() as never,
    });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.getByText("Managed review running…", { selector: ".factory-next-step span" })).toBeVisible();
    expect(drawer.queryByRole("button", { name: /Fix |Start managed review/ })).toBeNull();
  });

  it("sends an idle thread only its failing checks, and never offers that step again for the head", async () => {
    const submit = vi.fn(async () => ({ queueStatus: "started" as const }));
    const view = renderDrawer(idleRow(), { submitPreparation: submit as never });
    const drawer = within(screen.getByRole("complementary"));

    const fix = drawer.getByRole("button", { name: "Fix failing CI" });
    expect(fix).toHaveAccessibleDescription("Its thread · this machine; May commit & push to the PR branch; Never merges");
    await act(async () => { fireEvent.click(fix); });
    expect(submit).toHaveBeenCalledOnce();
    const text = (submit.mock.calls[0] as unknown as [{ input: [{ text: string }] }])[0].input[0].text;
    expect(text).toContain("linux / unit-tests, macos / desktop-e2e");
    expect(text).not.toMatch(/typecheck|\blint\b|attach_thread_pull_request|decisions_invoke|feedback|merge_pull_request/);

    const sent = `Fix failing CI · Sent for ${HEAD.slice(0, 7)}`;
    expect(await drawer.findByText(sent, { selector: ".factory-next-step span" })).toBeVisible();
    // Closing and reopening the drawer remembers what was sent for this head.
    view.unmount();
    renderDrawer(idleRow(), { submitPreparation: submit as never });
    const reopened = within(screen.getByRole("complementary"));
    expect(reopened.getByText(sent, { selector: ".factory-next-step span" })).toBeVisible();
    expect(reopened.queryByRole("button", { name: "Fix failing CI" })).toBeNull();
  });

  it("sends a step again only with a typed note once it was sent for the head", async () => {
    const submit = vi.fn(async () => ({ queueStatus: "started" as const }));
    renderDrawer(idleRow(), { submitPreparation: submit as never });
    const drawer = within(screen.getByRole("complementary"));
    await act(async () => { fireEvent.click(drawer.getByRole("button", { name: "Fix failing CI" })); });
    expect(await drawer.findByText(`Fix failing CI · Sent for ${HEAD.slice(0, 7)}`)).toBeVisible();
    // No resend without a note.
    expect(drawer.queryByRole("button", { name: /Send again/ })).toBeNull();
    fireEvent.change(drawer.getByLabelText("Note for #42"), { target: { value: "The e2e failure is a real timeout" } });
    await act(async () => { fireEvent.click(drawer.getByRole("button", { name: "Send again with note · Fix failing CI" })); });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      input: [{ type: "text", text: expect.stringContaining("My note: The e2e failure is a real timeout") }],
    }));
  });

  it("never offers the new thread a second step right after starting it, even with no known head", async () => {
    const row = idleRow();
    const unowned: FactoryRow = {
      ...row,
      linkedThread: undefined,
      pr: { ...row.pr!, revision: undefined, localState: { ...row.pr!.localState!, threads: [] } },
    };
    const { revision: _revision, ...headless } = makeEvidence();
    const start = vi.fn(async () => ({ backend: "codex" as const, threadId: "new-thread" }));
    renderDrawer(unowned, {
      evidence: headless as FactoryEvidenceSnapshot,
      submitPreparation: vi.fn() as never,
      taskStarter: (async () => start) as never,
    });
    const drawer = within(screen.getByRole("complementary"));
    await act(async () => { fireEvent.click(drawer.getByRole("button", { name: "Start thread to fix CI" })); });
    expect(start).toHaveBeenCalledOnce();
    expect(await drawer.findByText("Thread started", { selector: ".factory-next-step span" })).toBeVisible();
    expect(drawer.queryByRole("button", { name: /Fix failing CI|Start thread/ })).toBeNull();
  });

  it("starts PwrAgent's own managed review for a green, unreviewed PR instead of a chat message", async () => {
    const submit = vi.fn();
    const startReview = vi.fn(async () => ({ backend: "codex" as const, threadId: UUID_OWNER, reviewThreadId: "r1", turnId: "t1" }));
    renderDrawer(idleRow(), { evidence: greenEvidence(), submitPreparation: submit as never, startReview });
    const drawer = within(screen.getByRole("complementary"));

    const start = drawer.getByRole("button", { name: "Start managed review" });
    expect(start).toHaveAccessibleDescription(/^Its thread · this machine; PwrAgent review · no commits;.*Never merges$/);
    // A native review takes no note for the agent.
    expect(drawer.queryByText(/Add a note for the agent/)).toBeNull();
    await act(async () => { fireEvent.click(start); });
    expect(startReview).toHaveBeenCalledWith({
      backend: "codex",
      threadId: UUID_OWNER,
      target: { type: "pullRequest", url: makeFixtureRow().pr!.url },
      delivery: "inline",
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await drawer.findByText(`Review requested for ${HEAD.slice(0, 7)}`)).toBeVisible();
  });

  it("offers a new thread, and says so, only when no thread owns the PR", () => {
    const row = idleRow();
    const unowned: FactoryRow = {
      ...row,
      linkedThread: undefined,
      pr: { ...row.pr!, localState: { ...row.pr!.localState!, threads: [] } },
    };
    renderDrawer(unowned, { submitPreparation: vi.fn() as never, taskStarter: vi.fn() as never });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.getByRole("button", { name: "Start thread to fix CI" }))
      .toHaveAccessibleDescription(/^Starts a new thread · new worktree · this machine;.*Never merges$/);
  });

  it("names the peer when the owning thread runs on another machine", () => {
    const row = idleRow();
    const peerRef = `pwragent://thread/${UUID_OWNER}?backend=codex&instanceId=peer-studio`;
    const remote: FactoryRow = {
      ...row,
      linkedThread: { ...row.linkedThread!, threadRef: peerRef },
      pr: {
        ...row.pr!,
        localState: {
          ...row.pr!.localState!,
          threads: [{
            threadRef: peerRef, running: false, snoozed: false, settled: false,
            instanceId: "peer-studio", instanceLabel: "Mac Studio", peerStatus: "connected", title: "Fix streaming queue deadlock",
          }],
        },
      },
    };
    renderDrawer(remote, { submitPreparation: vi.fn() as never });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.getByRole("button", { name: "Fix failing CI" }))
      .toHaveAccessibleDescription(/^Its thread · Mac Studio;/);
  });

  it("never puts a raw peer instance id in an action's effect line", () => {
    const row = idleRow();
    const rawPeer = "3f2a9c1e-7b4d-4e8a-9c21-5d6e7f8a9b0c";
    const peerRef = `pwragent://thread/${UUID_OWNER}?backend=codex&instanceId=${rawPeer}`;
    const remote: FactoryRow = {
      ...row,
      linkedThread: { ...row.linkedThread!, threadRef: peerRef },
      pr: {
        ...row.pr!,
        localState: {
          ...row.pr!.localState!,
          threads: [{
            threadRef: peerRef, running: false, snoozed: false, settled: false,
            instanceId: rawPeer, instanceLabel: rawPeer, peerStatus: "connected", title: "Fix streaming queue deadlock",
          }],
        },
      },
    };
    renderDrawer(remote, { submitPreparation: vi.fn() as never });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.getByRole("button", { name: "Fix failing CI" }))
      .toHaveAccessibleDescription(/^Its thread · Peer;/);
    expect(drawer.queryByText(new RegExp(rawPeer))).toBeNull();
  });

  it("puts the PR chip in the context bar: it opens the PR without closing or reselecting anything", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const onClose = vi.fn();
    renderDrawer(makeFixtureRow(), { onClose });
    const drawer = screen.getByRole("complementary");
    const chip = within(drawer).getByRole("button", { name: /^Open northwind-labs\/Aster-Factory-Fixture#42 \(/ });
    expect(chip).toHaveClass("pr-chip--failing");
    fireEvent.click(chip);
    expect(open).toHaveBeenCalledWith(makeFixtureRow().pr!.url, "_blank", "noopener,noreferrer");
    expect(onClose).not.toHaveBeenCalled();
  });

  function makeBackendSummary(kind: AppServerBackendKind, startReview?: boolean): BackendSummary {
    return {
      kind,
      label: kind,
      available: true,
      methods: [],
      executionModes: [],
      capabilities: {
        listThreads: true,
        createThread: true,
        resumeThread: true,
        renameThread: true,
        readThread: true,
        startTurn: true,
        ...(startReview === undefined ? {} : { startReview }),
        interruptTurn: true,
        steerTurn: true,
        transcriptPagination: true,
        toolUse: true,
        approvalRequests: true,
        multiDirectoryThreads: true,
      },
    };
  }

  function rowWithBackend(backend: AppServerBackendKind, instanceId?: string): FactoryRow {
    const row = idleRow();
    const ref = instanceId
      ? `pwragent://thread/${UUID_OWNER}?backend=${backend}&instanceId=${instanceId}`
      : `pwragent://thread/${UUID_OWNER}?backend=${backend}`;
    return {
      ...row,
      linkedThread: { ...row.linkedThread!, threadRef: ref },
      pr: {
        ...row.pr!,
        localState: {
          ...row.pr!.localState!,
          threads: [{
            threadRef: ref,
            running: false,
            snoozed: false,
            settled: false,
            ...(instanceId ? { instanceId, instanceLabel: "Mac Studio", peerStatus: "connected" as const } : {}),
            title: "Fix streaming queue deadlock",
          }],
        },
      },
    };
  }

  it("offers no managed review button for an ACP backend without review support", () => {
    const startReview = vi.fn();
    renderDrawer(rowWithBackend("acp:kimi"), {
      evidence: greenEvidence(),
      submitPreparation: vi.fn() as never,
      startReview: startReview as never,
      backendCatalogs: { local: [makeBackendSummary("acp:kimi", false)] },
    });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.queryByRole("button", { name: "Start managed review" })).toBeNull();
    expect(drawer.getByText("Start managed review from its thread", { selector: ".factory-next-step span" })).toBeVisible();
    expect(startReview).not.toHaveBeenCalled();
  });

  it("offers no managed review button while non-Codex capabilities are loading, then enables it once loaded", () => {
    const startReview = vi.fn(async () => ({ backend: "claude" as const, threadId: UUID_OWNER, reviewThreadId: "r1", turnId: "t1" }));
    const row = rowWithBackend("claude");
    const view = renderDrawer(row, {
      evidence: greenEvidence(),
      submitPreparation: vi.fn() as never,
      startReview,
      backendCatalogs: { local: undefined, remote: new Map() },
    });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.queryByRole("button", { name: "Start managed review" })).toBeNull();
    expect(drawer.getByText("Start managed review from its thread", { selector: ".factory-next-step span" })).toBeVisible();

    view.rerender(
      <FactoryDecisionDrawer
        row={row}
        evidence={greenEvidence()}
        observedAt={Date.now() - 40_000}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        openThread={vi.fn(async () => {})}
        submitPreparation={vi.fn() as never}
        startReview={startReview}
        backendCatalogs={{ local: [makeBackendSummary("claude", true)], remote: new Map() }}
      />,
    );
    expect(drawer.getByRole("button", { name: "Start managed review" })).toBeVisible();
  });

  it("checks the owning remote peer's backend capability rather than the local machine's", () => {
    const row = rowWithBackend("acp:antigravity", "peer-studio");
    renderDrawer(row, {
      evidence: greenEvidence(),
      submitPreparation: vi.fn() as never,
      startReview: vi.fn() as never,
      backendCatalogs: {
        local: [makeBackendSummary("acp:antigravity", true)],
        remote: new Map([["peer-studio", [makeBackendSummary("acp:antigravity", false)]]]),
      },
    });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.queryByRole("button", { name: "Start managed review" })).toBeNull();
    expect(drawer.getByText("Start managed review from its thread", { selector: ".factory-next-step span" })).toBeVisible();
  });
});
