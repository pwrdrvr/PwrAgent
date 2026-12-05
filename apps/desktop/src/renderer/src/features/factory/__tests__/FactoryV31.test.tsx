import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
} from "@pwragent/shared/factory-projection";

type FactoryPullRequestProjection = FactoryProjectProjection["pullRequests"][number];
import { FactoryWindow } from "../FactoryWindow";

const NOW = 1_790_000_000_000;
const DAY = 86_400_000;
const BASE_OID = "a".repeat(40);
const HEAD_OID = (n: number) => `${n}`.padStart(40, "b");

const pwrAgntProject: FactoryProjectOption = {
  key: "directory:/work/PwrAgnt",
  label: "PwrAgnt",
  path: "/work/PwrAgnt",
  origin: { owner: "pwrdrvr", repository: "PwrAgnt" },
  tracked: true,
};

const docsProject: FactoryProjectOption = {
  key: "directory:/work/docs",
  label: "docs.pwragent.ai",
  path: "/work/docs",
  origin: { owner: "pwrdrvr", repository: "docs.pwragent.ai" },
  tracked: true,
};

const untrackedRepo: FactoryProjectOption = {
  key: "directory:/work/pwragent-site",
  label: "pwragent-site",
  path: "/work/pwragent-site",
  origin: { owner: "pwrdrvr", repository: "pwragent-site" },
  tracked: false,
};

const localOnlyDir: FactoryProjectOption = {
  key: "directory:/work/scratch",
  label: "scratch-notes",
  path: "/work/scratch",
  tracked: false,
};

function makePr(overrides: Partial<FactoryPullRequestProjection> & { number: number; title: string }): FactoryPullRequestProjection {
  const { number, title, ...rest } = overrides;
  return {
    number,
    title,
    url: `https://github.com/pwrdrvr/PwrAgnt/pull/${number}`,
    lifecycle: "open",
    firstParty: true,
    draft: false,
    revision: { headOid: HEAD_OID(number), baseOid: BASE_OID },
    activity: {
      checks: "passed",
      updatedAt: NOW - 5 * 60_000,
      author: "huntharo",
      isBot: false,
      files: [{ path: "src/app.ts", additions: 12, deletions: 4 }],
      changedFiles: ["src/app.ts"],
    },
    localState: {
      threads: [],
      agentRunning: false,
      snoozed: false,
      settled: false,
      mergeable: "mergeable",
    },
    ...rest,
  };
}

function makeSnapshot(projectKey: string, mode: "off" | "observe" | "semi_auto"): FactoryAutopilotProjectSnapshot {
  return {
    projectKey,
    repository: projectKey === docsProject.key ? "pwrdrvr/docs.pwragent.ai" : "pwrdrvr/PwrAgnt",
    policySource: "local",
    repoTomlFound: false,
    policy: {
      source: { ref: "refs/remotes/origin/main", commitOid: BASE_OID, path: ".pwragent/factory.toml", found: false },
      autopilot: { mode, dailySpendUsd: 60, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: true },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" },
      seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
      riskRouting: { allowLowRiskFastPath: true, allowGithubApprovedReady: true },
    },
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: 60,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs: [],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
    observeEntries: [],
    observedAt: NOW,
  };
}

function makeProjection(projectKey: string, pullRequests: FactoryPullRequestProjection[]): FactoryProjectProjection {
  const isDocs = projectKey === docsProject.key;
  return {
    projectKey,
    repository: {
      host: "github.com",
      owner: "pwrdrvr",
      name: isDocs ? "docs.pwragent.ai" : "PwrAgnt",
    },
    authority: {
      source: "local_owner_github",
      observedAt: NOW,
    },
    inventory: "observed",
    truncated: false,
    pullRequests,
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Factory v3.1 — Real-World Usability Overhaul", () => {
  it("routes Ready to land with truthful pills, ranks humans above bots, fixes failed CI glyph + Deps/Config + unified Rollback/risk, hides empty Open thread & Off spend meter, and handles bots/quiet/drafts", async () => {
    const pwrPrs: FactoryPullRequestProjection[] = [
      // Ready 1: Low-risk docs PR
      makePr({
        number: 5081,
        title: "docs: clarify Factory v3.1 policy precedence",
        activity: {
          checks: "passed",
          updatedAt: NOW - 15 * 60_000,
          author: "huntharo",
          files: [{ path: "docs/factory.md", additions: 24, deletions: 4 }],
          changedFiles: ["docs/factory.md"],
        },
      }),
      // Ready 2: GitHub Approved PR
      makePr({
        number: 5082,
        title: "fix(desktop): prevent double refresh on focus",
        activity: {
          checks: "passed",
          review: "approved",
          updatedAt: NOW - 20 * 60_000,
          author: "huntharo",
          files: [{ path: "apps/desktop/src/main/focus.ts", additions: 14, deletions: 6 }],
          changedFiles: ["apps/desktop/src/main/focus.ts"],
        },
      }),
      // Needs you 1: Fresh human failure (5m ago)
      makePr({
        number: 5083,
        title: "feat(renderer): add two-line PR titles and unified rollback risk card",
        activity: {
          checks: "failed",
          updatedAt: NOW - 5 * 60_000,
          author: "huntharo",
          files: [{ path: "apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx", additions: 80, deletions: 20 }],
          changedFiles: ["apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx"],
        },
        localState: {
          threads: [{ threadRef: "pwragent://thread/t-5083?backend=codex", running: false, snoozed: false, settled: false }],
          agentRunning: false,
          snoozed: false,
          settled: false,
          mergeable: "mergeable",
        },
      }),
      // Needs you 2: Dependabot failed PR (4d ago) — NO owning thread, deps_config files
      makePr({
        number: 4255,
        title: "build(deps): bump react from 18.3.1 to 19.0.0",
        activity: {
          checks: "failed",
          updatedAt: NOW - 4 * DAY,
          author: "dependabot[bot]",
          isBot: true,
          files: [
            { path: "package.json", additions: 1, deletions: 1 },
            { path: "pnpm-lock.yaml", additions: 184, deletions: 172 },
          ],
          changedFiles: ["package.json", "pnpm-lock.yaml"],
        },
      }),
      // Needs you 3: Quiet human PR (14d ago)
      makePr({
        number: 3910,
        title: "chore: clean up legacy migration fallback",
        activity: {
          checks: "passed",
          updatedAt: NOW - 14 * DAY,
          author: "huntharo",
          files: [{ path: "packages/shared/src/legacy.ts", additions: 5, deletions: 19 }],
          changedFiles: ["packages/shared/src/legacy.ts"],
        },
      }),
      // Stale unowned draft (11d ago) -> Drafts footer popover, NOT Needs you
      makePr({
        number: 3800,
        title: "WIP: exploratory caching prototype",
        draft: true,
        activity: {
          checks: "pending",
          updatedAt: NOW - 11 * DAY,
          author: "huntharo",
          files: [{ path: "packages/shared/src/cache.ts", additions: 30, deletions: 0 }],
          changedFiles: ["packages/shared/src/cache.ts"],
        },
      }),
    ];

    const autopilot = vi.fn(async (req: { action: string; projectKey?: string; patch?: Record<string, unknown>; tracked?: boolean }) => {
      if (req.action === "set_project_tracking") {
        return { ok: true, projectKey: req.projectKey, tracked: req.tracked };
      }
      if (req.action === "update_local_policy") {
        return makeSnapshot(req.projectKey ?? pwrAgntProject.key, "semi_auto");
      }
      return makeSnapshot(req.projectKey ?? pwrAgntProject.key, "off");
    });

    const settlePr = vi.fn(async () => ({ ok: true, action: "close_pr_and_settle" as const }));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject, untrackedRepo, localOnlyDir]),
      readFactoryProjectsBatch: vi.fn(async (req: { projects: Array<{ projectKey: string }> }) => (
        req.projects.map((p) => ({
          projectKey: p.projectKey,
          ok: true as const,
          projection: makeProjection(p.projectKey, p.projectKey === pwrAgntProject.key ? pwrPrs : []),
        }))
      )),
      readFactoryProject: vi.fn(async (req: { projectKey: string }) => makeProjection(req.projectKey, req.projectKey === pwrAgntProject.key ? pwrPrs : [])),
      openFactoryThread: vi.fn(async () => {}),
      factoryAutopilot: autopilot,
      settleFactoryPr: settlePr,
    });

    render(<FactoryWindow />);

    // 1. Ready to land has 2 PRs (#5081 Low-risk + #5082 Approved) and Merge all ready (2) is enabled!
    const mergeAllBtn = await screen.findByTestId("factory-merge-all");
    expect(mergeAllBtn).toHaveTextContent("Merge all ready (2)");
    expect(mergeAllBtn).toBeEnabled();

    // 2. Spend meter is hidden when every tracked project's Autopilot is Off.
    expect(screen.queryByText(/Today \$/)).toBeNull();

    // 3. Single repo has visible PRs -> NO per-row repo pills cluttering the rail.
    const rail = screen.getByTestId("factory-queue-rail");
    expect(within(rail).queryByTestId("factory-repo-pill")).toBeNull();

    // 4. Humans (#5083) sort strictly before Dependabot (#4255) in Needs you; Quiet 10d+ collapses #3910; Draft #3800 is in Drafts footer.
    const needsSection = within(rail).getByRole("region", { name: "Needs you" });
    const needsRows = within(needsSection).getAllByTestId("factory-queue-row");
    expect(needsRows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("#5083"),
      expect.stringContaining("#4255"),
    ]);
    expect(screen.getByTestId("factory-quiet-toggle")).toHaveTextContent("Quiet 10d+ · 1");
    expect(screen.getByTestId("factory-drafts")).toHaveTextContent("Drafts (1)");

    // Expand Quiet 10d+ reveals #3910.
    await act(async () => { fireEvent.click(screen.getByTestId("factory-quiet-toggle")); });
    expect(within(rail).getByText(/clean up legacy migration fallback/)).toBeVisible();

    // Open Drafts popover reveals #3800.
    await act(async () => { fireEvent.click(screen.getByTestId("factory-drafts")); });
    const draftsPopover = await screen.findByTestId("factory-drafts-popover");
    expect(within(draftsPopover).getByText(/exploratory caching prototype/)).toBeVisible();

    // Select Dependabot PR #4255 to verify critical Proof Strip & Decision Card v3.1 fixes!
    await act(async () => {
      fireEvent.click(within(rail).getByRole("button", { name: /bump react from 18\.3\.1 to 19\.0\.0/i }));
    });
    const card = screen.getByTestId("factory-decision-card");
    // Open thread is completely hidden (not disabled) because #4255 has no owning thread.
    expect(within(card).queryByRole("button", { name: "Open thread" })).toBeNull();
    // Bot PR offers Close PR secondary action.
    const closePrBtn = within(card).getByRole("button", { name: "Close PR" });
    expect(closePrBtn).toBeVisible();

    // Proof Strip: CI tile is bad (error X glyph, NEVER checkmark!), Deps / Config chip shows 2 files, Rollback & risk shows Careful · Deps.
    const ciTile = screen.getByTestId("factory-ci-tile");
    expect(ciTile).toHaveAttribute("data-tone", "bad");
    const riskTile = screen.getByTestId("factory-risk-tile");
    expect(riskTile).toHaveTextContent("Careful · Deps");
    expect(screen.getByRole("button", { name: /Deps \/ Config/i })).toBeVisible();

    // Hide bots toggle removes #4255 from the rail and reduces Queue tab count.
    const hideBots = screen.getByTestId("factory-hide-bots");
    await act(async () => { fireEvent.click(hideBots); });
    expect(within(rail).queryByText(/bump react from 18\.3\.1 to 19\.0\.0/i)).toBeNull();

    // Honest scope picker shows "+1 untracked" and lets user track pwragent-site in 1 click.
    const scopeBtn = screen.getByTestId("factory-scope");
    expect(scopeBtn).toHaveTextContent("All tracked · 1");
    expect(scopeBtn).toHaveTextContent("+1 untracked");
    await act(async () => { fireEvent.click(scopeBtn); });
    const scopeDialog = await screen.findByTestId("factory-scope-menu");
    expect(within(scopeDialog).getByText("In sidebar · not tracked · 1")).toBeVisible();
    expect(within(scopeDialog).getByText("Can't track · 1")).toBeVisible();
    const untrackedCheckbox = within(scopeDialog).getByRole("checkbox", { name: /pwragent-site/i });
    await act(async () => { fireEvent.click(untrackedCheckbox); });
    await waitFor(() => {
      expect(autopilot).toHaveBeenCalledWith({
        action: "set_project_tracking",
        projectKey: untrackedRepo.key,
        tracked: true,
      });
    });
  });

  it("binds local-first Autopilot drawer to the selected PR's project across multiple repos and puts Delivery loop at the top of Backlog with WIP-full override", async () => {
    const pwrPr = makePr({ number: 5083, title: "fix: PwrAgnt queue polish" });
    const docsPr = makePr({
      number: 94,
      title: "docs: update Factory guide",
      url: "https://github.com/pwrdrvr/docs.pwragent.ai/pull/94",
      activity: {
        checks: "failed",
        updatedAt: NOW - 2 * 60_000,
        author: "huntharo",
        files: [{ path: "docs/factory.mdx", additions: 18, deletions: 2 }],
        changedFiles: ["docs/factory.mdx"],
      },
    });

    const autopilot = vi.fn(async (req: { action: string; projectKey?: string; patch?: Record<string, unknown> }) => {
      if (req.action === "update_local_policy") {
        return makeSnapshot(req.projectKey ?? docsProject.key, "semi_auto");
      }
      return makeSnapshot(req.projectKey ?? pwrAgntProject.key, "off");
    });

    const factoryDeliveryLoop = vi.fn(async (req: { action: string; projectKey: string }) => {
      const baseCfg = defaultFactoryDeliveryLoopConfig(req.projectKey, { linearTeamKey: "PWR" });
      return {
        projectKey: req.projectKey,
        linearConnected: true,
        liveExecutionAvailable: true,
        config: {
          ...baseCfg,
          enrolled: true,
          caps: { ...baseCfg.caps, perTick: { ...baseCfg.caps.perTick, implement: 2 } },
        },
        issues: [
          {
            id: "iss-1",
            key: "PWR-101",
            title: "Unify rollback & risk model",
            state: "in_progress" as const,
            url: "https://linear.app/pwr/issue/PWR-101",
            blockedBy: [],
            pr: { number: 5083, state: "open" as const },
          },
          {
            id: "iss-2",
            key: "PWR-102",
            title: "Add project scope popover",
            state: "in_progress" as const,
            url: "https://linear.app/pwr/issue/PWR-102",
            blockedBy: [],
          },
          {
            id: "iss-3",
            key: "PWR-103",
            title: "Next queued Linear item when WIP is full",
            state: "todo" as const,
            url: "https://linear.app/pwr/issue/PWR-103",
            blockedBy: [],
          },
        ],
      };
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject, docsProject]),
      readFactoryProjectsBatch: vi.fn(async (req: { projects: Array<{ projectKey: string }> }) => (
        req.projects.map((p) => ({
          projectKey: p.projectKey,
          ok: true as const,
          projection: makeProjection(p.projectKey, p.projectKey === docsProject.key ? [docsPr] : [pwrPr]),
        }))
      )),
      readFactoryProject: vi.fn(async (req: { projectKey: string }) => makeProjection(req.projectKey, req.projectKey === docsProject.key ? [docsPr] : [pwrPr])),
      openFactoryThread: vi.fn(async () => {}),
      factoryAutopilot: autopilot,
      factoryDeliveryLoop,
      listThreadTodos: vi.fn(async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
    });

    render(<FactoryWindow />);

    // 2 repos have visible PRs -> per-row repo pills ARE shown.
    const rail = await screen.findByTestId("factory-queue-rail");
    const pills = await within(rail).findAllByTestId("factory-repo-pill");
    expect(pills.length).toBeGreaterThanOrEqual(2);

    // Select PR #94 from docs.pwragent.ai, then open Autopilot drawer -> defaults to docs.pwragent.ai (fixes primaryProject split-brain!).
    await act(async () => {
      fireEvent.click(within(rail).getByRole("button", { name: /update Factory guide/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-autopilot-pill"));
    });
    const drawer = await screen.findByTestId("factory-local-autopilot");
    expect(within(drawer).getByRole("combobox", { name: "Autopilot project" })).toHaveTextContent("docs.pwragent.ai");

    // Flip Semi-auto -> immediately saves to profile for docs.pwragent.ai without TOML PR ceremony.
    await act(async () => {
      fireEvent.click(within(drawer).getByRole("radio", { name: "Semi-auto" }));
    });
    await waitFor(() => {
      expect(autopilot).toHaveBeenCalledWith(expect.objectContaining({
        action: "update_local_policy",
        projectKey: docsProject.key,
        patch: expect.objectContaining({ autopilotMode: "semi_auto" }),
      }));
    });
    expect(await screen.findByText(/Saved to profile/)).toBeVisible();

    // Open Backlog -> unified Delivery loop card is at the top with 2 of 2 in pipeline, and WIP-full Linear item shows Dispatch now.
    await act(async () => {
      fireEvent.click(within(drawer).getByRole("button", { name: "Backlog" }));
    });
    const loopCard = await screen.findByTestId("factory-delivery-loop");
    expect(within(loopCard).getByText("2 of 2 in pipeline")).toBeVisible();
    expect(screen.getByText("Loop picks this up when a WIP slot opens")).toBeVisible();
    expect(screen.getByRole("button", { name: "Dispatch now" })).toBeVisible();
  });
});
