// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FactoryAutopilotProjectSnapshot,
  FactoryPolicy,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryReviewTriageSnapshot } from "@pwragent/shared/factory-review-triage";
import { useUnsavedSettingsGuard } from "../../settings/UnsavedSettingsChanges";
import { FactoryPolicyPanel } from "../FactoryPolicyPanel";
import { FactoryReviewTriageSection } from "../FactoryReviewTriageSection";

afterEach(cleanup);

const HEAD_A = "7c1e2b0a9f8d7e6c5b4a39281706f5e4d3c2b1a0";
const HEAD_B = "9e2b4d1a0c8f7e6d5c4b3a291807f6e5d4c3b2a1";
const HEAD_C = "3a9f1c2b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3b";
const BASE_OID = "1f9a0c3b8e7d6c5a4b3c2d1e0f9a8b7c6d5e4f3a";

function makeTriageSnapshot(overrides: Partial<FactoryReviewTriageSnapshot> = {}): FactoryReviewTriageSnapshot {
  return {
    headOid: HEAD_B,
    baseOid: BASE_OID,
    lastReviewedHeadOid: HEAD_A,
    scope: "delta",
    commitCount: 2,
    unitMode: "hunks",
    totalUnits: 14,
    threshold: 0.5,
    protectedPaths: [],
    tier2SkippedClean: false,
    claims: {
      intent: "Add exponential backoff with jitter to webhook retries",
      statedRisk: "Low — bounded retry window only",
      touchedAreas: ["API", "logic", "tests"],
    },
    tier1: {
      provider: "typesafe_jev",
      modelLabel: "Jev",
      calls: 4,
      estimatedUsd: 0.004,
      durationMs: 2_000,
    },
    tier2: {
      batchesDispatched: 2,
      maxAgentBatches: 2,
      estimatedUsd: 0.14,
      statusLabel: "running on peer",
      runningOnPeer: { hostLabel: "Linux Outpost", remote: true },
    },
    batches: [
      {
        category: "API",
        hunks: 6,
        files: ["webhooks/retry-policy.ts"],
        score: 0.82,
        note: "Retry cap widened from 3 to 12 without circuit-breaker guard.",
        route: "agent",
        alwaysHumanMatches: [],
      },
      {
        category: "logic",
        hunks: 4,
        files: ["webhooks/backoff.ts"],
        score: 0.64,
        note: "Jitter multiplier could overflow timer bounds.",
        route: "agent",
        alwaysHumanMatches: [],
      },
      {
        category: "tests",
        hunks: 4,
        files: ["webhooks/__tests__/retry-policy.test.ts"],
        score: 0.12,
        note: "Unit coverage matches stated behavior.",
        route: "clear",
        alwaysHumanMatches: [],
      },
    ],
    findings: [
      {
        id: "f-1",
        batchCategory: "API",
        severity: "block",
        title: "Unbounded retry amplification under 503 burst",
        location: "webhooks/retry-policy.ts:58",
        body: "Retrying 12 times without a shared circuit breaker multiplies outage traffic.",
        status: "running",
        hostLabel: "Linux Outpost",
        remote: true,
      },
    ],
    verdict: "running",
    commitsTable: [
      {
        oid: HEAD_A,
        message: "Initial webhook retry policy",
        scope: "full",
        tier1Usd: 0.008,
        tier2Usd: 0.21,
        verdict: "superseded",
        isHead: false,
        superseded: true,
        reviewedAt: 1_790_000_000_000,
      },
      {
        oid: HEAD_B,
        message: "Tune jitter and retry cap",
        scope: "delta",
        tier1Usd: 0.004,
        tier2Usd: 0.14,
        verdict: "running",
        isHead: true,
        superseded: false,
        reviewedAt: 1_790_000_060_000,
      },
    ],
    triagedAt: 1_790_000_060_000,
    ...overrides,
  };
}

function makePolicy(reviewOverrides: Partial<FactoryPolicy["review"]> = {}): FactoryPolicy {
  return {
    source: { ref: "refs/remotes/origin/main", commitOid: BASE_OID, path: ".pwragent/factory.toml", found: true },
    autopilot: { mode: "semi_auto", dailySpendUsd: 40, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: false },
    triage: { specNeededThreshold: 0.7, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: {
      maxRounds: 3,
      laterRounds: "new_diff",
      twoTierEnabled: true,
      maxAgentBatches: 2,
      threshold: 0.5,
      concernThreshold: 0.6,
      driftThreshold: 0.6,
      tier1Provider: "auto",
      ...reviewOverrides,
    },
    seats: {
      byBand: { low: 0, medium: 1, high: 2 },
      alwaysHuman: ["**/auth/**", "**/migrations/**"],
      agentApprovalCounts: false,
    },
  };
}

function makeProjectSnapshot(policy: FactoryPolicy): FactoryAutopilotProjectSnapshot {
  return {
    projectKey: "directory:/aster",
    policy,
    policyWarnings: [],
    runs: [],
    todaySpendUsd: 1.25,
    dailySpendCapUsd: 40,
    activeRunCount: 1,
    maxConcurrentRuns: 3,
    observeSummary: {
      windowDays: 14,
      rows: [],
      mergedCount: 4,
      revertedCount: 0,
      spendUsd: 1.25,
      capUsd: 40,
    },
    observeEntries: [],
    observedAt: 1_790_000_000_000,
  };
}

describe("FactoryReviewTriageSection", () => {
  it("renders delta re-review with exact-head binding, batch score meters, remote scanner, and cost totals", () => {
    const triage = makeTriageSnapshot();
    render(<FactoryReviewTriageSection triage={triage} currentHeadOid={HEAD_B} hasPr={true} />);

    expect(screen.getByRole("heading", { name: "Review triage" })).toBeInTheDocument();
    expect(screen.getByText(/verdict binds to/i)).toHaveTextContent(`verdict binds to ${HEAD_B.slice(0, 7)} only`);
    expect(screen.getByText(/Delta re-review · 2 commits since/)).toBeInTheDocument();
    expect(screen.getByText("Claims extracted from the PR")).toBeInTheDocument();
    expect(screen.getByText("Add exponential backoff with jitter to webhook retries")).toBeInTheDocument();
    expect(screen.getByText("USD · estimates from provider usage")).toBeInTheDocument();

    // Batch table has meter roles & route labels
    const meters = screen.getAllByRole("meter");
    expect(meters).toHaveLength(3);
    expect(meters[0]).toHaveAttribute("aria-valuenow", "0.82");
    expect(screen.getAllByText("Tier 2 agent")).toHaveLength(2);
    expect(screen.getByText("Cleared at Tier 1")).toBeInTheDocument();

    // Running Tier-2 finding renders neutral remote scanner
    expect(screen.getByText("Unbounded retry amplification under 503 burst")).toBeInTheDocument();
    expect(screen.getByText("draft · review running")).toBeInTheDocument();
    expect(screen.getByLabelText("Review running on Linux Outpost")).toBeInTheDocument();

    // Cost per commit totals row: $0.008 + $0.004 = $0.012, $0.210 + $0.140 = $0.350, total = $0.362
    const commitsTable = screen.getByRole("table", { name: /Estimated Tier 1 and Tier 2 review costs/i });
    expect(within(commitsTable).getByText("$0.012")).toBeInTheDocument();
    expect(within(commitsTable).getByText("$0.350")).toBeInTheDocument();
    expect(within(commitsTable).getAllByText("$0.362").length).toBeGreaterThanOrEqual(1);
  });

  it("renders full_fallback callout when lastReviewedHeadOid is no longer an ancestor", () => {
    const triage = makeTriageSnapshot({
      scope: "full_fallback",
      verdict: "flags_cleared_by_agent",
      findings: [],
    });
    render(<FactoryReviewTriageSection triage={triage} currentHeadOid={HEAD_B} hasPr={true} />);

    expect(screen.getByText(/Full diff ·/)).toHaveTextContent(
      `Full diff · ${HEAD_A.slice(0, 7)} no longer an ancestor`,
    );
    expect(screen.getByText(/Rebased onto/)).toBeInTheDocument();
    expect(screen.getByText(/delta cannot be trusted/i)).toBeInTheDocument();
  });

  it("renders Tier 2 skipped chip only on clean non-protected head commits", () => {
    const triage = makeTriageSnapshot({
      scope: "first_review",
      lastReviewedHeadOid: undefined,
      protectedPaths: [],
      tier2SkippedClean: true,
      verdict: "clean",
      tier2: { batchesDispatched: 0, maxAgentBatches: 2, estimatedUsd: 0, statusLabel: "skipped" },
      batches: [{
        category: "docs",
        hunks: 2,
        files: ["docs/guide.md"],
        score: 0.08,
        note: "Documentation typo fix.",
        route: "clear",
        alwaysHumanMatches: [],
      }],
      findings: [],
    });
    render(<FactoryReviewTriageSection triage={triage} currentHeadOid={HEAD_B} hasPr={true} />);
    expect(screen.getByText("Tier 2 skipped · clean, low-risk")).toBeInTheDocument();
    expect(screen.getByText("Full diff · first review")).toBeInTheDocument();
  });

  it("NEVER displays Cleared at Tier 1 or Tier 2 skipped when alwaysHuman protected paths match", () => {
    const triage = makeTriageSnapshot({
      protectedPaths: ["packages/auth/verify.ts"],
      // Even if a buggy payload tried to pass tier2SkippedClean: true or route: "clear", UI enforces hard invariant!
      tier2SkippedClean: true,
      verdict: "clean",
      batches: [{
        category: "auth",
        hunks: 2,
        files: ["packages/auth/verify.ts"],
        score: 0.05,
        note: "Protected auth path.",
        route: "clear",
        alwaysHumanMatches: ["packages/auth/verify.ts"],
      }],
      findings: [],
    });
    render(<FactoryReviewTriageSection triage={triage} currentHeadOid={HEAD_B} hasPr={true} />);

    expect(screen.getByText("Protected path · full independent review")).toBeInTheDocument();
    expect(screen.getByText("Always human")).toBeInTheDocument();
    expect(screen.queryByText("Tier 2 skipped · clean, low-risk")).not.toBeInTheDocument();
    expect(screen.queryByText("Cleared at Tier 1")).not.toBeInTheDocument();
  });

  it("immediately marks prior clearance superseded when currentHeadOid advances past triage.headOid", () => {
    const triage = makeTriageSnapshot({
      headOid: HEAD_B,
      tier2SkippedClean: true,
      verdict: "clean",
      findings: [],
    });
    render(<FactoryReviewTriageSection triage={triage} currentHeadOid={HEAD_C} hasPr={true} />);

    expect(screen.getByText(/verdict binds to/i)).toHaveTextContent(`verdict binds to ${HEAD_C.slice(0, 7)} only`);
    expect(screen.getByText(/Head moved to/)).toBeInTheDocument();
    expect(screen.queryByText("Tier 2 skipped · clean, low-risk")).not.toBeInTheDocument();
    const commitsTable = screen.getByRole("table", { name: /Estimated Tier 1 and Tier 2 review costs/i });
    const headRows = commitsTable.querySelectorAll('tbody tr[data-head="true"]');
    expect(headRows).toHaveLength(0);
  });
});

describe("FactoryPolicyPanel Review policy explicit-save form", () => {
  it("preserves unsaved Review policy edits across snapshot refreshes, uses Select (no native <select>), and saves explicitly", async () => {
    const onSave = vi.fn();
    const initialSnapshot = makeProjectSnapshot(makePolicy());

    const { container, rerender } = render(
      <FactoryPolicyPanel
        snapshot={initialSnapshot}
        origin={{ owner: "northwind-labs", repository: "Aster-Factory-Fixture" }}
        onSaveReviewPolicy={onSave}
        onBack={() => {}}
      />,
    );

    // Zero native <select> elements
    expect(container.querySelectorAll("select")).toHaveLength(0);

    const card = screen.getByRole("article", { name: "Review policy" });
    const saveBtn = within(card).getByRole("button", { name: "Save review policy" });
    const discardBtn = within(card).getByRole("button", { name: "Discard" });
    expect(saveBtn).toBeDisabled();
    expect(discardBtn).toBeDisabled();

    // Increment max Tier-2 agent batches from 2 -> 3
    fireEvent.click(within(card).getByRole("button", { name: "Increase max Tier-2 agent batches" }));
    expect(within(card).getByText("Unsaved edits")).toBeInTheDocument();
    expect(saveBtn).toBeEnabled();
    expect(within(card).getByText(/max_agent_batches = 3/)).toBeInTheDocument();

    // Unrelated snapshot refresh must NOT clobber unsaved edits (useSettingsDraft invariant)
    const refreshedSnapshot = makeProjectSnapshot(makePolicy());
    refreshedSnapshot.todaySpendUsd = 9.5;
    rerender(
      <FactoryPolicyPanel
        snapshot={refreshedSnapshot}
        origin={{ owner: "northwind-labs", repository: "Aster-Factory-Fixture" }}
        onSaveReviewPolicy={onSave}
        onBack={() => {}}
      />,
    );
    expect(within(card).getByText(/max_agent_batches = 3/)).toBeInTheDocument();
    expect(within(card).getByText("Unsaved edits")).toBeInTheDocument();

    // Change Tier-1 provider via PwrAgent Select combobox
    fireEvent.click(within(card).getByRole("combobox", { name: "Tier-1 provider" }));
    fireEvent.click(screen.getByRole("option", { name: /^Local Clef\b/i }));
    expect(within(card).getByText(/tier1_provider = "local_clef"/)).toBeInTheDocument();

    // Explicit Save invokes callback once even on rapid double-click, and discards draft after write
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        maxAgentBatches: 3,
        tier1Provider: "local_clef",
        twoTierEnabled: true,
      }),
    );

    // Draft is discarded after a successful write per settings-forms.md
    await waitFor(() => {
      expect(within(card).queryByText("Unsaved edits")).not.toBeInTheDocument();
    });
    expect(within(card).getByText(/max_agent_batches = 2/)).toBeInTheDocument();

    // Edit again and verify Discard restores saved snapshot values
    fireEvent.click(within(card).getByRole("button", { name: "Increase max Tier-2 agent batches" }));
    expect(within(card).getByText("Unsaved edits")).toBeInTheDocument();
    fireEvent.click(discardBtn);
    expect(within(card).queryByText("Unsaved edits")).not.toBeInTheDocument();
    expect(within(card).getByText(/max_agent_batches = 2/)).toBeInTheDocument();
  });

  it("prompts via useUnsavedSettingsGuard before leaving dirty Review policy edits", () => {
    const onLeft = vi.fn();
    function GuardedHost() {
      const guard = useUnsavedSettingsGuard();
      return guard.provide(
        <>
          <FactoryPolicyPanel
            snapshot={makeProjectSnapshot(makePolicy())}
            origin={{ owner: "northwind-labs", repository: "Aster-Factory-Fixture" }}
            onSaveReviewPolicy={() => {}}
            onBack={() => guard.confirmLeave(onLeft)}
          />
          {guard.dialog}
        </>,
      );
    }
    render(<GuardedHost />);
    fireEvent.click(screen.getByRole("button", { name: "Increase max Tier-2 agent batches" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to board" }));
    expect(onLeft).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Save changes to Review policy?");
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(onLeft).toHaveBeenCalledTimes(1);
  });
});
