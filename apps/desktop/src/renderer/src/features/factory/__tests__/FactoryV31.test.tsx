import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
} from "@pwragent/shared/factory-projection";

type FactoryPullRequestProjection = FactoryProjectProjection["pullRequests"][number];
import { FactoryBacklogView } from "../FactoryBacklogView";
import type { DesktopApi } from "../../../lib/desktop-api";
import { FactoryWindow } from "../FactoryWindow";
import { formatFactoryProjectMarkdownExport } from "../FactoryPolicyPanel";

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
    repoPolicyFound: false,
    policy: {
      source: { ref: "refs/remotes/origin/main", commitOid: BASE_OID, path: ".pwragent/FACTORY.md", found: false },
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
      // Needs you 3: Quiet human PR (14d ago, >80 lines so it requires review instead of low-risk fast path)
      makePr({
        number: 3910,
        title: "chore: clean up legacy migration fallback",
        activity: {
          checks: "passed",
          updatedAt: NOW - 14 * DAY,
          author: "huntharo",
          files: [{ path: "packages/shared/src/legacy.ts", additions: 55, deletions: 49 }],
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

    const publishFocus = vi.fn(async (_snapshot: OperatorFocusSnapshot) => {});
    vi.stubGlobal("pwragent", {
      publishOperatorFocus: publishFocus,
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

    // Open Drafts popover reveals #3800 and matches the 48h classifier threshold.
    await act(async () => { fireEvent.click(screen.getByTestId("factory-drafts")); });
    const draftsPopover = await screen.findByTestId("factory-drafts-popover");
    expect(within(draftsPopover).getByText(/exploratory caching prototype/)).toBeVisible();
    expect(within(draftsPopover).getByText(/last 48h/i)).toBeVisible();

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

    await waitFor(() => {
      const focus = publishFocus.mock.lastCall?.[0].factory;
      expect(focus?.queuePrNumbers).toContain(3910); // expanded quiet section
      expect(focus?.queuePrNumbers).not.toContain(4255); // hidden bot
    });
    await act(async () => { fireEvent.click(screen.getByTestId("factory-quiet-toggle")); });
    await waitFor(() => expect(publishFocus.mock.lastCall?.[0].factory?.queuePrNumbers).not.toContain(3910));

    // Honest scope picker shows "+1 untracked" and lets user track pwragent-site in 1 click.
    const scopeBtn = screen.getByTestId("factory-scope");
    expect(scopeBtn).toHaveTextContent("All tracked · 1");
    expect(scopeBtn).toHaveTextContent("+1 untracked");
    await act(async () => { fireEvent.click(scopeBtn); });
    const scopeDialog = await screen.findByTestId("factory-scope-menu");
    expect(within(scopeDialog).getByText("In sidebar · not tracked · 1")).toBeVisible();
    expect(within(scopeDialog).getByText("Can't track · 1")).toBeVisible();
    const untrackedRow = within(scopeDialog).getByRole("button", { name: /^pwragent-site\b.*Click to track it\./ });
    await act(async () => { fireEvent.click(untrackedRow); });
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
      if (req.projectKey !== pwrAgntProject.key) {
        return {
          projectKey: req.projectKey,
          linearConnected: false,
          liveExecutionAvailable: true,
          config: defaultFactoryDeliveryLoopConfig(req.projectKey),
          issues: [],
        };
      }
      const baseCfg = defaultFactoryDeliveryLoopConfig(req.projectKey, { linearTeamKey: "PWR" });
      return {
        projectKey: req.projectKey,
        linearConnected: true,
        liveExecutionAvailable: true,
        config: {
          ...baseCfg,
          enrolled: true,
          mode: "live" as const,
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
            attempts: createEmptyDeliveryLoopAttempts(),
            pr: { number: 5083, state: "open" as const },
          },
          {
            id: "iss-2",
            key: "PWR-102",
            title: "Add project scope popover",
            state: "in_progress" as const,
            url: "https://linear.app/pwr/issue/PWR-102",
            blockedBy: [],
            attempts: createEmptyDeliveryLoopAttempts(),
          },
          {
            id: "iss-3",
            key: "PWR-103",
            title: "Next queued Linear item when WIP is full",
            state: "todo" as const,
            url: "https://linear.app/pwr/issue/PWR-103",
            blockedBy: [],
            attempts: createEmptyDeliveryLoopAttempts(),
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

    autopilot.mockResolvedValueOnce(makeSnapshot(pwrAgntProject.key, "off"));
    await act(async () => { fireEvent.click(within(drawer).getByRole("radio", { name: "Off" })); });
    expect(await within(drawer).findByRole("alert")).toHaveTextContent("Could not confirm the saved mode");
    expect(within(drawer).getByRole("radio", { name: "Semi-auto" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/Saved to profile/)).toBeNull();

    // Open Backlog -> unified Delivery loop card is at the top with the running count, and WIP-full Linear item shows Dispatch now.
    await act(async () => {
      fireEvent.click(within(drawer).getByRole("button", { name: "Backlog" }));
    });
    const loopCard = await screen.findByTestId("factory-delivery-loop");
    expect(within(loopCard).getByText(/0 of 2 running/)).toBeVisible();
    expect(screen.getByText("Loop picks this up when a WIP slot opens")).toBeVisible();
    expect(screen.getByRole("button", { name: "Dispatch now" })).toBeVisible();
  });

  it("handles review findings: mixed logic+docs review requirement, GitHub-approval-only preset, no hardcoded PWR/LAB or 'this Mac', TOML preferred_backend, scoped Backlog/failures, and background PR jump", async () => {
    const mixedSourcePr = makePr({
      number: 601,
      title: "chore: tiny helper and doc note",
      activity: {
        checks: "passed",
        updatedAt: NOW - 10 * 60_000,
        author: "huntharo",
        files: [
          { path: "packages/shared/src/tiny.ts", additions: 4, deletions: 2 },
          { path: "docs/note.md", additions: 3, deletions: 0 },
        ],
        changedFiles: ["packages/shared/src/tiny.ts", "docs/note.md"],
      },
    });
    const bgPipelinePr = makePr({
      number: 777,
      title: "feat: active background pipeline PR",
      activity: {
        checks: "pending",
        updatedAt: NOW - 2 * 60_000,
        author: "huntharo",
        files: [{ path: "src/pipeline.ts", additions: 20, deletions: 5 }],
        changedFiles: ["src/pipeline.ts"],
      },
      localState: {
        threads: [{ threadRef: "pwragent://thread/t-777?backend=codex", running: true, snoozed: false, settled: false }],
        agentRunning: true,
        snoozed: false,
        settled: false,
        mergeable: "mergeable",
      },
    });
    const docsSameNumberPr = makePr({
      number: 777,
      title: "docs: same PR number in second repo",
      url: "https://github.com/pwrdrvr/docs.pwragent.ai/pull/777",
      activity: {
        checks: "failed",
        updatedAt: NOW - 3 * 60_000,
        author: "huntharo",
        files: [{ path: "docs/index.md", additions: 5, deletions: 1 }],
        changedFiles: ["docs/index.md"],
      },
    });

    let pwrSnap = makeSnapshot(pwrAgntProject.key, "off");
    const autopilot = vi.fn(async (req: { action: string; projectKey?: string; patch?: { autopilotMode?: "off" | "observe" | "semi_auto"; riskRouting?: { allowLowRiskFastPath?: boolean; allowGithubApprovedReady?: boolean }; reviewPolicy?: { maxRounds?: number }; preferredBackend?: string } }) => {
      if (req.action === "update_local_policy" && req.patch) {
        pwrSnap = {
          ...pwrSnap,
          policy: {
            ...pwrSnap.policy,
            autopilot: {
              ...pwrSnap.policy.autopilot,
              mode: req.patch.autopilotMode ?? pwrSnap.policy.autopilot.mode,
            },
            riskRouting: {
              ...pwrSnap.policy.riskRouting,
              ...req.patch.riskRouting,
            },
            review: {
              ...pwrSnap.policy.review,
              ...(req.patch.reviewPolicy?.maxRounds !== undefined ? { maxRounds: req.patch.reviewPolicy.maxRounds } : {}),
            },
            preferredBackend: req.patch.preferredBackend ?? pwrSnap.policy.preferredBackend,
          },
        };
      }
      return { ...pwrSnap, projectKey: req.projectKey ?? pwrSnap.projectKey };
    });

    const deliveryLoopCommands: unknown[] = [];
    let loopEnrolledState = false;
    const factoryDeliveryLoop = vi.fn(async (req: { action: string; projectKey: string }) => {
      deliveryLoopCommands.push(req);
      if (req.action === "enroll") loopEnrolledState = true;
      const baseCfg = defaultFactoryDeliveryLoopConfig(req.projectKey);
      return {
        projectKey: req.projectKey,
        linearConnected: true,
        liveExecutionAvailable: true,
        config: { ...baseCfg, enrolled: loopEnrolledState, linearTeamKey: undefined },
        issues: [
          {
            id: "iss-bg",
            key: "ENG-99",
            title: "Active background pipeline issue",
            state: "in_progress" as const,
            url: "https://linear.app/eng/issue/ENG-99",
            blockedBy: [],
            attempts: createEmptyDeliveryLoopAttempts(),
            pr: { number: 777, state: "open" as const },
          },
        ],
      };
    });

    const thirdProject: FactoryProjectOption = {
      key: "directory:/work/third",
      label: "ThirdRepo",
      path: "/work/third",
      origin: { owner: "pwrdrvr", repository: "third" },
      tracked: true,
    };

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject, docsProject, thirdProject]),
      readFactoryProjectsBatch: vi.fn(async (req: { projects: Array<{ projectKey: string }> }) => (
        req.projects.map((p) => {
          if (p.projectKey === thirdProject.key) {
            return { projectKey: p.projectKey, ok: false as const, message: "ThirdRepo network failed" };
          }
          return {
            projectKey: p.projectKey,
            ok: true as const,
            projection: makeProjection(p.projectKey, p.projectKey === docsProject.key ? [docsSameNumberPr] : [mixedSourcePr, bgPipelinePr]),
          };
        })
      )),
      readFactoryProject: vi.fn(async (req: { projectKey: string }) => makeProjection(req.projectKey, req.projectKey === docsProject.key ? [docsSameNumberPr] : [mixedSourcePr, bgPipelinePr])),
      openFactoryThread: vi.fn(async () => {}),
      factoryAutopilot: autopilot,
      factoryDeliveryLoop,
      listThreadTodos: vi.fn(async () => ({
        todos: [
          {
            id: "todo-pwr",
            backend: "codex" as const,
            threadId: "t-1",
            kind: "reminder" as const,
            status: "open" as const,
            title: "PwrAgnt backlog item",
            sourceProject: { key: pwrAgntProject.key, label: pwrAgntProject.label, path: pwrAgntProject.path },
            createdAt: NOW,
            updatedAt: NOW,
          },
          {
            id: "todo-third",
            backend: "codex" as const,
            threadId: "t-3",
            kind: "reminder" as const,
            status: "open" as const,
            title: "ThirdRepo hidden backlog item",
            sourceProject: { key: thirdProject.key, label: thirdProject.label, path: thirdProject.path },
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        mergeMethods: { defaultMethod: "squash" as const, byProject: {} },
      })),
    });

    render(<FactoryWindow />);

    // A source edit alongside documentation still needs review, even at nine changed lines.
    await screen.findByText(/No managed review covers/);
    expect(screen.queryByText(/Low-risk diff · review not required/)).toBeNull();
    expect(screen.queryByText(/Docs only/i)).toBeNull();

    // Finding #9: hiding ThirdRepo hides its failure banner AND its Backlog to-do.
    // The first click shows only ThirdRepo, the second hides it.
    expect(screen.getByText(/ThirdRepo: could not read/)).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    const scopeMenu = await screen.findByTestId("factory-scope-menu");
    await act(async () => { fireEvent.click(within(scopeMenu).getByRole("button", { name: /^ThirdRepo/ })); });
    expect(screen.getByText(/ThirdRepo: could not read/)).toBeVisible();
    await act(async () => { fireEvent.click(within(scopeMenu).getByRole("button", { name: /^ThirdRepo/ })); });
    expect(screen.queryByText(/ThirdRepo: could not read/)).toBeNull();

    // Finding #1 & #7: Autopilot panel uses platform-neutral backend label, switching every -> github persists maxRounds: 0 and displays "GitHub approval only", and TOML export includes preferred_backend + max_rounds.
    await act(async () => { fireEvent.click(screen.getByTestId("factory-autopilot-pill")); });
    const apPanel = await screen.findByTestId("factory-local-autopilot");
    expect(within(apPanel).queryByText(/this Mac/)).toBeNull();
    await act(async () => { fireEvent.click(within(apPanel).getByRole("combobox", { name: "Review policy" })); });
    await act(async () => { fireEvent.click(await screen.findByRole("option", { name: "Managed review on every PR" })); });
    await act(async () => { fireEvent.click(within(apPanel).getByRole("combobox", { name: "Review policy" })); });
    await act(async () => { fireEvent.click(await screen.findByRole("option", { name: "GitHub approval only" })); });
    expect(within(apPanel).getByRole("combobox", { name: "Review policy" })).toHaveTextContent("GitHub approval only");
    expect(autopilot).toHaveBeenCalledWith(expect.objectContaining({
      action: "update_local_policy",
      patch: expect.objectContaining({ reviewPolicy: { maxRounds: 0 } }),
    }));
    const exportedMarkdown = formatFactoryProjectMarkdownExport({
      ...pwrSnap,
      policy: {
        ...pwrSnap.policy, preferredBackend: "claude", review: { ...pwrSnap.policy.review, maxRounds: 0 },
        verify: { environment: "ci", availableEnvironments: ["ci", "private"], commands: [], uiPaths: ["src/**"] },
      },
    });
    expect(exportedMarkdown).toContain('preferred_backend: "claude"');
    expect(exportedMarkdown).toContain("max_rounds: 0");
    expect(exportedMarkdown).toContain('verify:\n  environment: "ci"\n  ui_paths:\n    - "src/**"');
    expect(exportedMarkdown).not.toContain("private");

    // Finding #2 & #9: Backlog Delivery loop has NO hardcoded PWR/LAB and hides unchecked ThirdRepo to-do; enrolling without team key omits linearTeamKey.
    await act(async () => { fireEvent.click(within(apPanel).getByRole("button", { name: "Backlog" })); });
    const loopCard = await screen.findByTestId("factory-delivery-loop");
    expect(within(loopCard).queryByText(/PwrAgent|PwrSuiteLab|PWR|LAB/)).toBeNull();
    expect(screen.getByText("PwrAgnt backlog item")).toBeVisible();
    expect(screen.queryByText("ThirdRepo hidden backlog item")).toBeNull();
    await act(async () => { fireEvent.click(within(loopCard).getByRole("switch", { name: "Enrolled" })); });
    expect(deliveryLoopCommands).toContainEqual({ action: "enroll", projectKey: pwrAgntProject.key });

    // Finding #8: Clicking #777 in Delivery loop jumps to PwrAgnt's background PR #777 on Board (NOT docs.pwragent.ai's PR #777!).
    const jumpBtn = await within(loopCard).findByRole("button", { name: "#777" });
    await act(async () => { fireEvent.click(jumpBtn); });
    expect(screen.getByRole("tab", { name: /^Board/ })).toHaveAttribute("aria-selected", "true");
    const boardDrawer = await screen.findByRole("complementary");
    expect(within(boardDrawer).getByRole("heading", { name: /active background pipeline PR/i })).toBeVisible();
  });

  it("treats done, canceled, and duplicate Linear blockers as ready in FactoryBacklogView while holding open blockers", () => {
    render(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={{
          projectKey: pwrAgntProject.key,
          linearConnected: true,
          liveExecutionAvailable: true,
          config: { ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key, { linearTeamKey: "PWR" }), enrolled: true },
          issues: [
            {
              id: "iss-ready",
              key: "PWR-299",
              title: "Unblocked after prerequisite completed",
              state: "todo",
              labels: [],
              updatedAt: NOW,
              blockedBy: [
                { id: "iss-done", key: "PWR-281", state: "done" },
                { id: "iss-canceled", key: "PWR-282", state: "canceled" },
              ],
              preflightStatus: "posted",
              attempts: createEmptyDeliveryLoopAttempts(),
            },
            {
              id: "iss-blocked",
              key: "PWR-300",
              title: "Still waiting on open prerequisite",
              state: "todo",
              labels: [],
              updatedAt: NOW - 10_000,
              blockedBy: [
                { id: "iss-done", key: "PWR-281", state: "done" },
                { id: "iss-open", key: "PWR-285", state: "in_progress" },
              ],
              preflightStatus: "posted",
              attempts: createEmptyDeliveryLoopAttempts(),
            },
          ],
        }}
        onOpenThread={() => undefined}
      />,
    );

    const rows = within(screen.getByRole("list", { name: "Intake" })).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    // Unblocked item sorts ahead of blocked item and shows Ready (not Waiting on PWR-281).
    expect(within(rows[0]!).getByText("Unblocked after prerequisite completed")).toBeVisible();
    expect(within(rows[0]!).getByText("Ready")).toBeVisible();
    expect(within(rows[0]!).queryByText(/Waiting on/)).toBeNull();
    // Blocked item skips done PWR-281 and shows Waiting on open PWR-285.
    expect(within(rows[1]!).getByText("Still waiting on open prerequisite")).toBeVisible();
    expect(within(rows[1]!).getByText("Waiting on PWR-285")).toBeVisible();
  });

  it("resolves blocker effective state from sibling snapshot issues and deduplicates stale local_todo rows in FactoryBacklogView", () => {
    const staleCreatedAt = Date.now() - 30 * 60_000;
    render(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[
          {
            id: "stale-todo-1",
            backend: "codex",
            threadId: "t-stale",
            kind: "handoff",
            title: "Stale local handoff",
            status: "open",
            createdAt: staleCreatedAt,
            updatedAt: staleCreatedAt,
            sourceProject: { key: pwrAgntProject.key, label: pwrAgntProject.label, path: pwrAgntProject.path },
            items: [{ id: "step-1", text: "All steps done", checked: true }],
            action: { type: "start_thread", prompt: "Do stale work", workMode: "worktree" },
          },
        ]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={{
          projectKey: pwrAgntProject.key,
          linearConnected: false,
          liveExecutionAvailable: true,
          config: { ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key), enrolled: true },
          issues: [
            {
              id: "brief-blocker",
              key: "LOCAL-1",
              title: "Completed local prerequisite",
              source: "local_brief",
              state: "done",
              labels: [],
              updatedAt: NOW,
              blockedBy: [],
              preflightStatus: "skipped",
              attempts: createEmptyDeliveryLoopAttempts(),
            },
            {
              id: "brief-child",
              key: "LOCAL-2",
              title: "Unblocked via sibling done state",
              source: "local_brief",
              state: "todo",
              labels: [],
              updatedAt: NOW,
              // Stale blocker ref still says "todo", while sibling issue brief-blocker is "done".
              blockedBy: [{ id: "brief-blocker", key: "LOCAL-1", state: "todo" }],
              preflightStatus: "skipped",
              attempts: createEmptyDeliveryLoopAttempts(),
            },
            {
              id: "local-todo:stale-todo-1",
              key: "TODO-STALE001",
              title: "Stale local handoff",
              source: "local_todo",
              sourceTodoId: "stale-todo-1",
              state: "backlog",
              labels: [],
              updatedAt: staleCreatedAt,
              blockedBy: [],
              preflightStatus: "skipped",
              attempts: createEmptyDeliveryLoopAttempts(),
            },
          ],
        }}
        onOpenThread={() => undefined}
      />,
    );

    const rows = within(screen.getByRole("list", { name: "Intake" })).getAllByRole("listitem");
    // Only brief-child renders as an active row; stale-todo-1 is NOT duplicated as a Local TODO row.
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText("Unblocked via sibling done state")).toBeVisible();
    expect(within(rows[0]!).getByText("Ready")).toBeVisible();
    expect(within(rows[0]!).queryByText(/Waiting on/)).toBeNull();
  });

  it("renders unified All | To-dos | Linear | GitHub tabs with live GitHub Issues, red-main CI, blocker badges, stop conditions, and non-Linear enrollment", async () => {
    const onCommand = vi.fn(async (cmd) => ({
      ok: true as const,
      snapshot: {
        projectKey: pwrAgntProject.key,
        linearConnected: false,
        githubConnected: true,
        availableTrackers: { local: true, github: true, linear: false, atlassian: false },
        liveExecutionAvailable: true,
        config: {
          ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key),
          enrolled: cmd.action === "enroll",
          mode: "live" as const,
          redMainEnabled: true,
        },
        issues: [
          {
            id: "github:issue:org/repo#42",
            key: "#42",
            title: "Fix GitHub webhook timeout",
            source: "github" as const,
            kind: "issue" as const,
            externalUrl: "https://github.com/org/repo/issues/42",
            state: "in_progress" as const,
            labels: ["factory"],
            updatedAt: NOW,
            blockedBy: [],
            preflightStatus: "skipped" as const,
            attempts: createEmptyDeliveryLoopAttempts(),
          },
        ],
      },
    }));

    const githubSnapshot: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: false,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: false, atlassian: false },
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key),
        enrolled: false,
        mode: "live",
        redMainEnabled: true,
      },
      issues: [
        {
          id: "github:issue:org/repo#42",
          key: "#42",
          title: "Fix GitHub webhook timeout",
          source: "github",
          kind: "issue",
          externalUrl: "https://github.com/org/repo/issues/42",
          state: "todo",
          labels: ["factory"],
          updatedAt: NOW - 5_000,
          blockedBy: [],
          preflightStatus: "skipped",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
        {
          id: "github:red-main:org/repo:desktop-ci",
          key: "CI-99",
          title: "Red main: desktop-ci on main",
          source: "github",
          kind: "red_main",
          externalUrl: "https://github.com/org/repo/actions/runs/99",
          redMain: {
            repository: "org/repo",
            workflowName: "desktop-ci",
            branch: "main",
            runId: "99",
            headSha: "deadbeef1234",
            url: "https://github.com/org/repo/actions/runs/99",
          },
          state: "todo",
          labels: ["red-main"],
          updatedAt: NOW - 4_000,
          blockedBy: [],
          preflightStatus: "skipped",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
        {
          id: "github:issue:org/repo#43",
          key: "#43",
          title: "Blocked GitHub issue needing input",
          source: "github",
          kind: "issue",
          externalUrl: "https://github.com/org/repo/issues/43",
          state: "input_required",
          labels: ["factory"],
          updatedAt: NOW - 3_000,
          blockedBy: [],
          preflightStatus: "skipped",
          attempts: createEmptyDeliveryLoopAttempts(),
          lastDisposition: {
            disposition: "blocked_needs_input",
            summary: "Needs API schema",
            question: "Which schema version should we target?",
            recordedAt: NOW - 2_000,
          },
        },
      ],
    };
    const renderBacklog = (snapshot: FactoryDeliveryLoopSnapshot) => (
    <FactoryBacklogView
      scope={pwrAgntProject.key}
      projects={[pwrAgntProject]}
      todos={[
        {
          id: "todo-local-1",
          backend: "codex",
          threadId: "t-1",
          kind: "handoff",
          title: "Local to-do refactor",
          status: "open",
          createdAt: NOW - 10_000,
          updatedAt: NOW - 10_000,
          sourceProject: { key: pwrAgntProject.key, label: pwrAgntProject.label, path: pwrAgntProject.path },
          items: [],
          action: { type: "start_thread", prompt: "Refactor module", workMode: "worktree" },
        },
      ]}
      startHostOptions={[]}
      deliveryLoopProject={pwrAgntProject}
      deliveryLoopSnapshot={snapshot}
      onDeliveryLoopCommand={onCommand}
      onOpenThread={() => undefined}
    />
    );

    const view = render(renderBacklog(githubSnapshot));

    const loopCard = screen.getByTestId("factory-delivery-loop");
    // Non-Linear project can enroll cleanly without Linear team selector.
    expect(within(loopCard).queryByLabelText("Linear team")).not.toBeInTheDocument();
    // Trackers switches only connected sources; red main sits with GitHub Issues.
    const sources = screen.getByTestId("factory-trackers");
    expect(within(sources).getByRole("switch", { name: "Watch To-dos" })).toHaveAttribute("aria-checked", "true");
    expect(within(sources).getByRole("switch", { name: "Watch GitHub Issues" })).toHaveAttribute("aria-checked", "true");
    expect(within(sources).getByRole("switch", { name: "Red main CI" })).toHaveAttribute("aria-checked", "true");
    expect(within(sources).queryByRole("switch", { name: "Watch Linear" })).toBeNull();
    // Tracking exposes the Paused control before enrollment.
    const mode = within(loopCard).getByRole("group", { name: "Loop mode" });
    expect(within(mode).getByRole("button", { name: "Paused" })).toHaveAttribute("aria-pressed", "true");
    const notEnrolledRow = screen.getByText("Fix GitHub webhook timeout").closest('[role="listitem"]') as HTMLElement;
    expect(within(notEnrolledRow).getByText("Enroll the loop to dispatch")).toBeVisible();
    expect(within(notEnrolledRow).queryByRole("button", { name: "Dispatch" })).toBeNull();
    const enrollSwitch = within(loopCard).getByRole("switch", { name: "Enrolled" });
    await act(async () => { fireEvent.click(enrollSwitch); });
    expect(onCommand).toHaveBeenCalledWith({
      action: "enroll",
      projectKey: pwrAgntProject.key,
    });

    // Turning red main off writes only redMainEnabled, so the tracker selection keeps its source.
    await act(async () => { fireEvent.click(within(sources).getByRole("switch", { name: "Red main CI" })); });
    expect(onCommand).toHaveBeenCalledWith({
      action: "set_trackers",
      projectKey: pwrAgntProject.key,
      redMainEnabled: false,
    });
    // Turning GitHub Issues off keeps the other sources in canonical order.
    await act(async () => { fireEvent.click(within(sources).getByRole("switch", { name: "Watch GitHub Issues" })); });
    expect(onCommand).toHaveBeenCalledWith({
      action: "set_trackers",
      projectKey: pwrAgntProject.key,
      enabledTrackers: ["local", "linear"],
    });

    view.rerender(renderBacklog({
      ...githubSnapshot,
      config: { ...githubSnapshot.config, enrolled: true, mode: "live" },
    }));
    expect(within(loopCard).getByRole("button", { name: "Live" })).toHaveAttribute("aria-pressed", "true");

    // All tab shows 4 rows (1 local to-do + 3 GitHub items).
    expect(within(screen.getByRole("list", { name: "Intake" })).getAllByRole("listitem")).toHaveLength(4);

    // Filter to GitHub tab -> shows 3 GitHub rows (2 ready + 1 input_required).
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "GitHub" })); });
    const ghRows = within(screen.getByRole("list", { name: "Intake" })).getAllByRole("listitem");
    expect(ghRows).toHaveLength(3);
    expect(within(ghRows[0]!).getByText("Issue #42")).toBeVisible();
    expect(within(ghRows[0]!).getByText("Ready")).toBeVisible();
    expect(within(ghRows[1]!).getByText("GitHub CI · desktop-ci")).toBeVisible();
    expect(within(ghRows[1]!).getByText(/Red main \(main\)/)).toBeVisible();
    expect(within(ghRows[2]!).getByText("Input required")).toBeVisible();
    expect(within(ghRows[2]!).getByText(/Which schema version should we target\?/)).toBeVisible();
    expect(within(ghRows[2]!).getByRole("button", { name: "Waiting" })).toBeDisabled();

    // Dispatch ready GitHub issue through unified delivery loop command.
    await act(async () => {
      fireEvent.click(within(ghRows[0]!).getByRole("button", { name: "Dispatch" }));
    });
    expect(onCommand).toHaveBeenCalledWith(expect.objectContaining({
      action: "evaluate_tick",
      projectKey: pwrAgntProject.key,
    }));

    // Filter to To-dos tab -> shows only local to-do.
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "To-dos" })); });
    expect(within(screen.getByRole("list", { name: "Intake" })).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Local to-do refactor")).toBeVisible();
  });

  it("shows where watched sources come from, explains dry-run-only hosts, and gives each empty source tab its own reason", async () => {
    const snapshot: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: false,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: false, atlassian: false },
      configSources: { trackers: "repo", redMain: "repo" },
      liveExecutionAvailable: false,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key),
        enrolled: true,
        enabledTrackers: ["local"],
        redMainEnabled: false,
      },
      issues: [],
    };
    const view = render(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={snapshot}
        onDeliveryLoopCommand={vi.fn(async () => true)}
        onOpenThread={() => undefined}
      />,
    );

    const loopCard = screen.getByTestId("factory-delivery-loop");
    const sources = screen.getByTestId("factory-trackers");
    const provenance = within(sources).getByText("From .pwragent/FACTORY.md");
    expect(provenance).toHaveAttribute("title", expect.stringContaining("Sources: .pwragent/FACTORY.md"));
    // The only watched source can't be turned off; red main hides while GitHub Issues is off.
    expect(within(sources).getByRole("switch", { name: "Watch To-dos" })).toBeDisabled();
    expect(within(sources).getByRole("switch", { name: "Watch GitHub Issues" })).toHaveAttribute("aria-checked", "false");
    expect(within(sources).queryByRole("switch", { name: "Red main CI" })).toBeNull();
    // A host without live dispatch shows a plain Dry run badge instead of a Live control.
    expect(within(loopCard).queryByRole("group", { name: "Loop mode" })).toBeNull();
    expect(within(loopCard).getByText("Paused")).toBeVisible();
    expect(within(loopCard).getByText(/plans each tick from these sources and dispatches nothing/)).toBeVisible();

    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "Linear" })); });
    expect(screen.getByRole("heading", { name: "Linear intake is disabled" })).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "GitHub" })); });
    expect(screen.getByRole("heading", { name: "The loop isn't watching GitHub Issues" })).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "To-dos" })); });
    expect(screen.getByRole("heading", { name: "No to-dos waiting" })).toBeVisible();

    // A profile choice reads as saved to this profile.
    view.rerender(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={{ ...snapshot, configSources: { trackers: "profile", redMain: "repo" } }}
        onDeliveryLoopCommand={vi.fn(async () => true)}
        onOpenThread={() => undefined}
      />,
    );
    expect(within(sources).getByText("Saved to this profile")).toBeVisible();
  });

  it("summarizes the enrolled loop's safeguards in one line and edits them in a slideover", async () => {
    const onCommand = vi.fn(async () => true);
    const snapshot: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: false,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: false, atlassian: false },
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key),
        enrolled: true,
        enabledTrackers: ["local"],
        ownerLogins: [],
      },
      issues: [],
    };
    const view = render(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={snapshot}
        onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined}
      />,
    );

    // One line in the aside; the full controls never render inline.
    const summary = screen.getByTestId("factory-safeguards-summary");
    expect(within(summary).getByText(/^Pre-flight (on|off) · WIP \d+ · \d+ attempts? per issue$/)).toBeVisible();
    expect(screen.queryByTestId("factory-delivery-loop-safeguards")).toBeNull();

    fireEvent.click(within(summary).getByRole("button", { name: "Edit safeguards" }));
    const slideover = screen.getByTestId("factory-safeguards-slideover");
    const safeguards = within(slideover).getByTestId("factory-delivery-loop-safeguards");
    expect(within(safeguards).getByText(/Default reviewer trust/)).toBeVisible();
    expect(within(safeguards).getByRole("region", { name: "Budgets" })).toBeVisible();
    fireEvent.click(within(safeguards).getByRole("button", { name: "Add login" }));
    fireEvent.change(within(safeguards).getByLabelText("GitHub login"), { target: { value: "ops-lead" } });
    await act(async () => {
      fireEvent.click(within(safeguards).getByRole("button", { name: "Add" }));
    });
    expect(onCommand).toHaveBeenCalledWith({
      action: "add_owner_login",
      projectKey: pwrAgntProject.key,
      login: "ops-lead",
    });

    // A project that is not enrolled has no safeguards to show.
    view.rerender(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={{ ...snapshot, config: { ...snapshot.config, enrolled: false } }}
        onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined}
      />,
    );
    expect(screen.queryByTestId("factory-safeguards-summary")).toBeNull();
    expect(screen.queryByTestId("factory-delivery-loop-safeguards")).toBeNull();
  });

  it("enrolling does not re-send an unchanged repo linearTeamKey as a profile override", async () => {
    const onCommand = vi.fn(async () => true);
    const snapshot: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: true,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: true, atlassian: false },
      configSources: { trackers: "repo", redMain: "repo" },
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key, { linearTeamKey: "PWR" }),
        enrolled: false,
      },
      issues: [],
    };
    render(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={snapshot}
        onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined}
      />,
    );

    const loopCard = screen.getByTestId("factory-delivery-loop");
    await act(async () => {
      fireEvent.click(within(loopCard).getByRole("switch", { name: "Enrolled" }));
    });
    expect(onCommand).toHaveBeenCalledWith({
      action: "enroll",
      projectKey: pwrAgntProject.key,
    });
  });

  it("offers Reset to repo defaults only while a profile choice overrides FACTORY.md, and clears just those settings", async () => {
    const onCommand = vi.fn(async () => true);
    const snapshot: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: false,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: false, atlassian: false },
      configSources: {
        trackers: "profile",
        redMain: "repo",
        overridesRepo: { trackers: true, redMain: false },
      },
      liveExecutionAvailable: false,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key),
        enrolled: true,
        enabledTrackers: ["local", "github"],
        redMainEnabled: true,
      },
      issues: [],
    };
    const renderWith = (next: FactoryDeliveryLoopSnapshot) => (
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={next}
        onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined}
      />
    );
    const view = render(renderWith(snapshot));

    const loopCard = screen.getByTestId("factory-trackers");
    expect(within(loopCard).getByText("Saved to this profile")).toBeVisible();
    await act(async () => {
      fireEvent.click(within(loopCard).getByRole("button", { name: "Reset to repo defaults" }));
    });
    expect(onCommand).toHaveBeenCalledWith({
      action: "set_trackers",
      projectKey: pwrAgntProject.key,
      enabledTrackers: null,
    });

    // Saved to this profile, but FACTORY.md declares nothing to go back to: no reset.
    view.rerender(renderWith({ ...snapshot, configSources: { trackers: "profile", redMain: "profile" } }));
    expect(within(loopCard).getByText("Saved to this profile")).toBeVisible();
    expect(within(loopCard).queryByRole("button", { name: "Reset to repo defaults" })).toBeNull();

    // Already following FACTORY.md: no reset.
    view.rerender(renderWith({ ...snapshot, configSources: { trackers: "repo", redMain: "repo" } }));
    expect(within(loopCard).queryByRole("button", { name: "Reset to repo defaults" })).toBeNull();
  });

  it("shows the multi-project warning and exact Linear counts, then saves a project without re-enrolling", async () => {
    const projectKey = pwrAgntProject.key;
    const onCommand = vi.fn(async () => true);
    const desktopApi = {
      readFactoryLinearScopeOptions: async (teamKey?: string) => teamKey
        ? { projects: [{ id: "rgit-id", name: "rgit" }, { id: "dormer-id", name: "Dormer" }] }
        : { teams: [{ key: "PWR", name: "PwrDrvr" }] },
    } as DesktopApi;
    const snapshot: FactoryDeliveryLoopSnapshot = {
      projectKey,
      linearConnected: true,
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(projectKey, { linearTeamKey: "PWR" }),
        enrolled: true, mode: "live", enabledTrackers: ["linear"],
      },
      linearIssueCounts: {
        todo: 0,
        otherStatuses: [{ name: "Backlog", count: 3 }, { name: "In Progress", count: 7 }],
        truncated: false,
      },
      issues: [],
    };
    const view = (config = snapshot.config, linearReadFailed = false) => (
      <FactoryBacklogView scope={projectKey} projects={[pwrAgntProject]} todos={[]}
        startHostOptions={[]} deliveryLoopSnapshot={{ ...snapshot, config, linearReadFailed }}
        deliveryLoopProject={pwrAgntProject} desktopApi={desktopApi} onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined} />
    );
    const rendered = render(view());
    await screen.findByText("Scoped to whole team PWR");
    fireEvent.click(screen.getByRole("tab", { name: "Linear" }));
    expect(screen.getByRole("list", { name: "Linear issue counts" })).toHaveTextContent("0 issues in Todo3 in Backlog7 in In Progress");
    fireEvent.click(screen.getByRole("button", { name: "Choose project" }));
    fireEvent.click(screen.getByRole("option", { name: "Enter project manually" }));
    const manualProject = screen.getByRole("textbox", { name: "Linear project" });
    expect(manualProject).toHaveFocus();
    fireEvent.change(manualProject, { target: { value: "P-PWR-900" } });
    fireEvent.keyDown(manualProject, { key: "Enter" });
    expect(onCommand).toHaveBeenCalledWith({ action: "set_linear_scope", projectKey, linearProjectId: "P-PWR-900" });
    fireEvent.click(screen.getByRole("button", { name: "Choose project" }));
    fireEvent.click(screen.getByRole("option", { name: "rgit" }));
    expect(onCommand).toHaveBeenCalledWith({ action: "set_linear_scope", projectKey, linearProjectId: "rgit-id" });
    rendered.rerender(view({ ...snapshot.config, linearProjectId: "rgit-id" }));
    expect(screen.queryByText("Scoped to whole team PWR")).toBeNull();
    expect(screen.getByRole("heading", { name: "Connected to PWR / rgit" })).toBeVisible();
    rendered.rerender(view({ ...snapshot.config, linearProjectId: "rgit-id" }, true));
    expect(screen.queryByRole("list", { name: "Linear issue counts" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Couldn’t read PWR / rgit" })).toBeVisible();
    rendered.rerender(view({ ...snapshot.config, linearTeamKey: null }));
    expect(screen.getByRole("heading", { name: "Linear enabled, but no Team/Project configured" })).toBeVisible();
  });

  it("opens the project search with focus in its field from Choose project on a team past the threshold", async () => {
    const projectKey = pwrAgntProject.key;
    const onCommand = vi.fn(async () => true);
    const projects = Array.from({ length: 31 }, (_, index) => ({
      id: `project-${index}`,
      name: `Project ${String(index).padStart(2, "0")}`,
      identifier: `P-PWR-${index}`,
    }));
    const desktopApi = {
      readFactoryLinearScopeOptions: async (teamKey?: string) => teamKey
        ? { projects }
        : { teams: [{ key: "PWR", name: "PwrDrvr" }] },
    } as DesktopApi;
    const snapshot: FactoryDeliveryLoopSnapshot = {
      projectKey,
      linearConnected: true,
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(projectKey, { linearTeamKey: "PWR" }),
        enrolled: true, mode: "live", enabledTrackers: ["linear"],
      },
      issues: [],
    };
    render(
      <FactoryBacklogView scope={projectKey} projects={[pwrAgntProject]} todos={[]}
        startHostOptions={[]} deliveryLoopSnapshot={snapshot}
        deliveryLoopProject={pwrAgntProject} desktopApi={desktopApi} onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined} />,
    );
    await screen.findByText("Scoped to whole team PWR");
    fireEvent.click(screen.getByRole("button", { name: "Choose project" }));
    const dialog = screen.getByRole("dialog", { name: "Linear project" });
    const search = within(dialog).getByRole("combobox", { name: "Find a Linear project" });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "p-pwr-17" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onCommand).toHaveBeenCalledWith({ action: "set_linear_scope", projectKey, linearProjectId: "project-17" });
  });

  it("stages the new Linear team on a Live loop until the operator commits a project", async () => {
    const onCommand = vi.fn(async () => true);
    const snapshot: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: true,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: true, atlassian: false },
      configSources: { trackers: "default", redMain: "default" },
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key, { linearTeamKey: "PWR", linearProjectId: "old-project" }),
        enrolled: true,
        mode: "live",
      },
      issues: [],
    };
    render(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject}
        deliveryLoopSnapshot={snapshot}
        onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined}
      />,
    );

    const loopCard = screen.getByTestId("factory-trackers");
    const teamInput = within(loopCard).getByRole("textbox", { name: "Linear team" });
    await act(async () => {
      fireEvent.change(teamInput, { target: { value: "LAB" } });
      fireEvent.keyDown(teamInput, { key: "Enter" });
    });
    expect(onCommand).not.toHaveBeenCalled();
    const projectInput = within(loopCard).getByRole("textbox", { name: "Linear project" });
    fireEvent.change(projectInput, { target: { value: "P-LAB-9" } });
    fireEvent.keyDown(projectInput, { key: "Enter" });
    expect(onCommand).toHaveBeenCalledWith({
      action: "set_linear_scope",
      projectKey: pwrAgntProject.key,
      linearTeamKey: "LAB",
      linearProjectId: "P-LAB-9",
    });
    expect(onCommand).not.toHaveBeenCalledWith(expect.objectContaining({ action: "enroll" }));
  });

  it("can turn off disconnected Linear while keeping the one available source", () => {
    const projectKey = pwrAgntProject.key;
    const onCommand = vi.fn(async () => true);
    render(
      <FactoryBacklogView scope={projectKey} projects={[pwrAgntProject]} todos={[]} startHostOptions={[]}
        deliveryLoopProject={pwrAgntProject} onDeliveryLoopCommand={onCommand} onOpenThread={() => undefined}
        deliveryLoopSnapshot={{
          projectKey, linearConnected: false, liveExecutionAvailable: true, issues: [],
          availableTrackers: { local: true, github: false, linear: false, atlassian: false },
          config: { ...defaultFactoryDeliveryLoopConfig(projectKey), enabledTrackers: ["local", "linear"] },
        }} />,
    );
    const sources = screen.getByTestId("factory-trackers");
    expect(within(sources).getByRole("switch", { name: "Watch To-dos" })).toBeDisabled();
    const linear = within(sources).getByRole("switch", { name: "Watch Linear" });
    expect(linear).toBeEnabled();
    fireEvent.click(linear);
    expect(onCommand).toHaveBeenCalledWith({ action: "set_trackers", projectKey, enabledTrackers: ["local"] });
  });

  it("asks for an explicit project, imports only thread-linked PRs, and imports remote PRs on request", async () => {
    const remote = (number: number, title: string, author: string, category: "viewer_authored" | "bot" | "other_author") => ({
      number,
      title,
      url: `https://github.com/pwrdrvr/PwrAgnt/pull/${number}`,
      author,
      draft: false,
      category,
      ...(category === "bot" ? { isBot: true } : {}),
      updatedAt: NOW - 5 * 60_000,
    });
    const federatedPr = makePr({
      number: 6004,
      title: "feat: teammate PR owned by federated thread",
      activity: { author: "teammate", isBot: false, checks: "failed", updatedAt: NOW - 2 * 60_000 },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/peer-6004?backend=codex&instanceId=peer-mac",
          running: false,
          snoozed: false,
          settled: false,
          instanceId: "peer-mac",
          instanceLabel: "Mac Studio",
          peerStatus: "connected",
        }],
        agentRunning: false,
        snoozed: false,
        settled: false,
      },
    });
    const ownPr = makePr({
      number: 6001,
      title: "feat: operator PR",
      activity: { author: "huntharo", isBot: false, checks: "failed", updatedAt: NOW - 3 * 60_000 },
    });
    let imported = false;
    const read = vi.fn(async (_req: { projectKey: string }) => ({
      ...makeProjection(pwrAgntProject.key, imported ? [ownPr, federatedPr] : [federatedPr]),
      repository: { host: "github.com" as const, id: "R_pwragnt", owner: "pwrdrvr", name: "PwrAgnt" },
      viewerLogin: "huntharo",
      prImport: "linked" as const,
      remotePullRequests: [
        ...(imported ? [] : [remote(6001, "feat: operator PR", "huntharo", "viewer_authored")]),
        remote(6002, "chore(deps): bump eslint", "dependabot[bot]", "bot"),
        remote(6003, "feat: teammate unrelated PR", "teammate", "other_author"),
      ],
    }));

    let projects: FactoryProjectOption[] = [{ ...pwrAgntProject, tracked: false }];
    const autopilot = vi.fn(async (req: { action: string; projectKey?: string; tracked?: boolean; prNumber?: number }) => {
      if (req.action === "set_project_tracking" && req.projectKey) {
        projects = projects.map((p) => (p.key === req.projectKey ? { ...p, tracked: Boolean(req.tracked) } : p));
        return { tracked: Boolean(req.tracked) };
      }
      if (req.action === "attach_pr") {
        imported = true;
        return { id: `run-${req.prNumber}` };
      }
      return makeSnapshot(req.projectKey ?? pwrAgntProject.key, "off");
    });
    const search = vi.fn(async () => ({
      projectKey: pwrAgntProject.key,
      repository: { id: "R_pwragnt", owner: "pwrdrvr", name: "PwrAgnt", repositoryKey: "github.com/pwrdrvr/pwragnt" },
      viewerLogin: "huntharo",
      pullRequests: [{ ...remote(4000, "feat: old contributor PR", "contributor", "other_author") }],
      truncated: false,
    }));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => projects),
      readFactoryProject: read,
      searchFactoryRemotePullRequests: search,
      openFactoryThread: vi.fn(async () => undefined),
      factoryAutopilot: autopilot,
    });

    render(<FactoryWindow />);

    // 1. An untracked sidebar repository is offered, never read.
    expect(await screen.findByText("Track a repository to start")).toBeVisible();
    expect(read).not.toHaveBeenCalled();

    // 2. Track reads it; only the thread-linked PR is a Factory item.
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("factory-track-list")).getByRole("button", { name: "Track this project, PwrAgnt" }));
    });
    const rail = await screen.findByTestId("factory-queue-rail");
    await waitFor(() => expect(within(rail).getByText(/teammate PR owned by federated thread/)).toBeVisible());
    expect(within(rail).queryByText(/feat: operator PR/)).toBeNull();
    expect(within(rail).queryByText(/bump eslint/)).toBeNull();
    expect(within(rail).queryByRole("checkbox")).toBeNull();
    const browse = screen.getByTestId("factory-remote-prs-open");
    expect(browse).toHaveTextContent("3open PRs aren't in FactoryBrowse…");

    // 3. The remote list opens on the operator's own PRs; Import marks it explicitly.
    await act(async () => { fireEvent.click(browse); });
    const sheet = await screen.findByTestId("factory-remote-prs");
    expect(within(sheet).getAllByTestId("factory-remote-pr").map((row) => row.textContent)).toEqual([
      expect.stringContaining("#6001"),
    ]);
    await act(async () => {
      fireEvent.click(within(sheet).getByRole("button", { name: "Import #6001 feat: operator PR" }));
    });
    await waitFor(() => expect(autopilot).toHaveBeenCalledWith(expect.objectContaining({
      action: "attach_pr",
      projectKey: pwrAgntProject.key,
      repository: "pwrdrvr/PwrAgnt",
      prNumber: 6001,
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/6001",
      imported: true,
    })));
    await waitFor(() => expect(within(rail).getByText(/feat: operator PR/)).toBeVisible());

    // 4. Lookup by number goes through the explicit search, never a passive read.
    fireEvent.change(within(sheet).getByTestId("factory-remote-prs-query"), { target: { value: "#4000" } });
    await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Find" })); });
    await waitFor(() => expect(within(sheet).getByText("feat: old contributor PR")).toBeVisible());
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ projectKey: pwrAgntProject.key, query: "#4000" }));

    // 5. The per-project import policy is one choice in the same place.
    const policy = within(sheet).getByRole("radiogroup", { name: "Import pull requests" });
    expect(within(policy).getByRole("radio", { name: "Thread-linked" })).toHaveAttribute("aria-checked", "true");
    await act(async () => { fireEvent.click(within(policy).getByRole("radio", { name: "Mine" })); });
    expect(autopilot).toHaveBeenCalledWith({
      action: "update_local_policy",
      projectKey: pwrAgntProject.key,
      patch: { prImport: "mine" },
    });
    await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Close" })); });

    // 6. The scope menu can stop tracking the project.
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    const scopeDialog = await screen.findByTestId("factory-scope-menu");
    await act(async () => {
      fireEvent.click(within(scopeDialog).getByRole("button", { name: "Stop tracking PwrAgnt" }));
    });
    await waitFor(() => {
      expect(autopilot).toHaveBeenCalledWith({ action: "set_project_tracking", projectKey: pwrAgntProject.key, tracked: false });
    });
  });
});
