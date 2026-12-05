import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FactoryMergeRequest,
  FactoryMergeResult,
  FactoryProjectsBatchRequest,
  FactoryProjectsBatchResult,
  FactoryPullRequestAction,
  FactoryReadyResult,
} from "@pwragent/shared/factory-proof";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
  FactoryProjectReadRequest,
} from "@pwragent/shared/factory-projection";
import { FactoryWindow } from "../FactoryWindow";
import { readFactoryViewPreferences } from "../factory-view-preferences";

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const HEAD_3 = "3".repeat(40);
const HEAD_4 = "4".repeat(40);
const HEAD_5 = "5".repeat(40);
const HEAD_MOVED = "f".repeat(40);
const BASE_OID = "9".repeat(40);
const OBSERVED_AT = 1_790_000_000_000;

const pwragentProject: FactoryProjectOption = {
  key: "directory:/example/pwragent",
  label: "PwrAgent",
  path: "/example/pwragent",
  origin: { owner: "pwrdrvr", repository: "PwrAgnt" },
};

const pwrgitProject: FactoryProjectOption = {
  key: "directory:/example/pwrgit",
  label: "PwrGit",
  path: "/example/pwrgit",
  origin: { owner: "pwrdrvr", repository: "PwrGit" },
};

function makeShowcaseProjections(): {
  pwragent: FactoryProjectProjection;
  pwrgit: FactoryProjectProjection;
} {
  const pwragent: FactoryProjectProjection = {
    projectKey: pwragentProject.key,
    repository: { host: "github.com", owner: "pwrdrvr", name: "PwrAgnt", id: "repo-pwragent" },
    authority: { source: "local_owner_github", observedAt: OBSERVED_AT },
    inventory: "observed",
    truncated: false,
    pullRequests: [
      {
        number: 501,
        title: "Stabilize renderer queue keyboard focus",
        url: "https://github.com/pwrdrvr/PwrAgnt/pull/501",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: HEAD_1, baseOid: BASE_OID },
        activity: { checks: "passed", review: "approved", updatedAt: OBSERVED_AT - 120_000, size: { additions: 64, deletions: 18, files: 3 } },
        localState: {
          threads: [{ threadRef: "pwragent://thread/t501?backend=codex", running: false, snoozed: false, settled: false, title: "Stabilize queue focus" }],
          agentRunning: false,
          snoozed: false,
          settled: false,
          mergeable: "mergeable",
          managedReview: "settled",
          reviewCoverage: {
            mode: "substantial",
            verdict: "covered",
            reasonCode: "exact_head",
            reason: "Managed review covers current head.",
            reviewedHead: HEAD_1,
            currentHead: HEAD_1,
            judgedBy: "exact",
          },
        },
      },
      {
        number: 502,
        title: "Add SQLite migration for token accounting",
        url: "https://github.com/pwrdrvr/PwrAgnt/pull/502",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: HEAD_2, baseOid: BASE_OID },
        activity: { checks: "passed", review: "approved", updatedAt: OBSERVED_AT - 90_000, size: { additions: 88, deletions: 6, files: 3 } },
        localState: {
          threads: [{ threadRef: "pwragent://thread/t502?backend=codex", running: false, snoozed: false, settled: false, title: "Add migration 042" }],
          agentRunning: false,
          snoozed: false,
          settled: false,
          mergeable: "mergeable",
          managedReview: "settled",
          reviewCoverage: {
            mode: "substantial",
            verdict: "covered",
            reasonCode: "exact_head",
            reason: "Managed review covers current head.",
            reviewedHead: HEAD_2,
            currentHead: HEAD_2,
            judgedBy: "exact",
          },
        },
      },
      {
        number: 503,
        title: "Draft: prototype compact transcript density",
        url: "https://github.com/pwrdrvr/PwrAgnt/pull/503",
        lifecycle: "open",
        draft: true,
        firstParty: true,
        revision: { headOid: HEAD_3, baseOid: BASE_OID },
        activity: { checks: "passed", updatedAt: OBSERVED_AT - 60_000 },
        localState: {
          threads: [{ threadRef: "pwragent://thread/t503?backend=codex", running: false, snoozed: false, settled: false, title: "Compact density draft" }],
          agentRunning: false,
          snoozed: false,
          settled: false,
          mergeable: "mergeable",
        },
      },
      {
        number: 504,
        title: "Repair streaming backpressure timeout",
        url: "https://github.com/pwrdrvr/PwrAgnt/pull/504",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: HEAD_4, baseOid: BASE_OID },
        activity: { checks: "failed", updatedAt: OBSERVED_AT - 30_000 },
        localState: {
          threads: [{ threadRef: "pwragent://thread/t504?backend=codex", running: false, snoozed: false, settled: false, title: "Backpressure timeout" }],
          agentRunning: false,
          snoozed: false,
          settled: false,
          mergeable: "mergeable",
        },
      },
    ],
  };

  const pwrgit: FactoryProjectProjection = {
    projectKey: pwrgitProject.key,
    repository: { host: "github.com", owner: "pwrdrvr", name: "PwrGit", id: "repo-pwrgit" },
    authority: { source: "local_owner_github", observedAt: OBSERVED_AT - 5000 },
    inventory: "observed",
    truncated: false,
    pullRequests: [
      {
        number: 112,
        title: "Cache packfile index lookups per worktree",
        url: "https://github.com/pwrdrvr/PwrGit/pull/112",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: HEAD_5, baseOid: BASE_OID },
        activity: { checks: "passed", review: "approved", updatedAt: OBSERVED_AT - 100_000, size: { additions: 42, deletions: 11, files: 2 } },
        localState: {
          threads: [{ threadRef: "pwragent://thread/t112?backend=codex", running: false, snoozed: false, settled: false, title: "Cache packfile index" }],
          agentRunning: false,
          snoozed: false,
          settled: false,
          mergeable: "mergeable",
          managedReview: "settled",
          reviewCoverage: {
            mode: "substantial",
            verdict: "covered",
            reasonCode: "exact_head",
            reason: "Managed review covers current head.",
            reviewedHead: HEAD_5,
            currentHead: HEAD_5,
            judgedBy: "exact",
          },
        },
      },
    ],
  };

  return { pwragent, pwrgit };
}

function stubFleetApi(overrides?: {
  mergePr?: (req: FactoryMergeRequest) => Promise<FactoryMergeResult>;
  markReadyPr?: (req: FactoryPullRequestAction) => Promise<FactoryReadyResult>;
  readBatch?: (req: FactoryProjectsBatchRequest) => Promise<FactoryProjectsBatchResult>;
  readProject?: (req: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
}) {
  const { pwragent, pwrgit } = makeShowcaseProjections();
  const byKey = new Map<string, FactoryProjectProjection>([
    [pwragentProject.key, pwragent],
    [pwrgitProject.key, pwrgit],
  ]);

  const readFactoryProjectsBatch = vi.fn(overrides?.readBatch ?? (async (req: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> => (
    req.projects.map((p) => {
      const projection = byKey.get(p.projectKey);
      return projection
        ? { projectKey: p.projectKey, ok: true as const, projection }
        : { projectKey: p.projectKey, ok: false as const, message: "Not found" };
    })
  )));

  const readFactoryProject = vi.fn(overrides?.readProject ?? (async (req: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => {
    const base = byKey.get(req.projectKey)!;
    if (!req.selection) return base;
    const pr = base.pullRequests.find((entry) => entry.number === req.selection!.number)!;
    const isMigration = pr.number === 502;
    const isFailed = pr.number === 504;
    return {
      ...base,
      selected: {
        kind: "observed",
        observedAt: OBSERVED_AT,
        evidence: {
          pullRequest: pr,
          revision: pr.revision!,
          revisionState: "current",
          ci: isFailed ? "failed" : "passed",
          review: "absent",
          reviewCoverage: "complete",
          candidate: { kind: "none" },
          digest: `pr-${pr.number}`,
          receipts: [
            { kind: "test", name: "linux / unit-tests", source: "github", status: isFailed ? "failed" : "current", headOid: pr.revision!.headOid },
            { kind: "test", name: "typecheck", source: "github", status: "current", headOid: pr.revision!.headOid },
          ],
        },
        change: isMigration
          ? {
            changedFiles: 3,
            truncated: false,
            visualProof: false,
            additions: 88,
            deletions: 6,
            files: [
              { path: "packages/sqlite-storage/migrations/042_token_accounting.sql", additions: 54, deletions: 0 },
              { path: "packages/sqlite-storage/src/store.ts", additions: 24, deletions: 6 },
              { path: "packages/sqlite-storage/src/__tests__/store.test.ts", additions: 10, deletions: 0 },
            ],
          }
          : {
            changedFiles: 3,
            truncated: false,
            visualProof: false,
            additions: 64,
            deletions: 18,
            files: [
              { path: "apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx", additions: 40, deletions: 12 },
              { path: "apps/desktop/src/renderer/src/features/factory/__tests__/FactoryV3.test.tsx", additions: 20, deletions: 4 },
              { path: "docs/factory.md", additions: 4, deletions: 2 },
            ],
          },
      },
    };
  }));

  const mergeFactoryPullRequest = vi.fn(overrides?.mergePr ?? (async (req: FactoryMergeRequest): Promise<FactoryMergeResult> => ({
    ok: true,
    prNumber: req.prNumber,
    headOid: req.expectedHeadOid,
    mergeCommitSha: "c0ffee1234567890c0ffee1234567890c0ffee12",
  })));

  const markFactoryPullRequestReady = vi.fn(overrides?.markReadyPr ?? (async (req: FactoryPullRequestAction): Promise<FactoryReadyResult> => ({
    ok: true,
    prNumber: req.prNumber,
    headOid: req.expectedHeadOid,
  })));

  const submitThreadReply = vi.fn(async () => ({ queueStatus: "started" as const }));

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [pwragentProject, pwrgitProject],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject,
    readFactoryProjectsBatch,
    mergeFactoryPullRequest,
    markFactoryPullRequestReady,
    submitThreadReply,
    listThreadTodos: vi.fn(async () => ({ todos: [] })),
    getNavigationLaunchpadConfig: vi.fn(async () => ({ backend: "codex" as const, model: "gpt-5" })),
    materializeDirectoryLaunchpad: vi.fn(async () => ({ backend: "codex" as const, threadId: "t-brief" })),
  });

  return {
    readFactoryProject,
    readFactoryProjectsBatch,
    mergeFactoryPullRequest,
    markFactoryPullRequestReady,
    submitThreadReply,
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Factory v3 — Morning Decision Queue & Direct Merge", () => {
  it("migrates legacy stored 'list' board preference cleanly to 'kanban' and defaults home to Queue + All projects", () => {
    window.localStorage.setItem("pwragent.factory.viewPreferences", JSON.stringify({ viewMode: "list" }));
    expect(readFactoryViewPreferences()).toEqual({
      homeView: "queue",
      viewMode: "kanban",
      scope: "all",
    });
  });

  it("opens on Queue in All projects mode via readFactoryProjectsBatch with RepoPills and Proof Strip, offering zero dead ends", async () => {
    const api = stubFleetApi();
    render(<FactoryWindow />);

    await waitFor(() => expect(api.readFactoryProjectsBatch).toHaveBeenCalledTimes(1));
    // Default 2-row shell: Queue active, All projects scope, no retired v2 top-level tabs.
    expect(screen.getByTestId("factory-scope")).toHaveTextContent("All projects");
    expect(screen.getByRole("tab", { name: /^Queue/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: /^Prepare/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /^Walkthrough/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /^List/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /^Kanban/ })).toBeNull();

    // Queue shows both PwrAgent and PwrGit PRs with repo pills and sticky Merge all ready CTA.
    expect(await screen.findByTestId("factory-merge-all")).toHaveTextContent(/Merge all ready \(3\)/);
    expect(screen.queryByText(/Ready for your final merge decision on GitHub/)).toBeNull();

    // Proof Strip & Direct Squash merge button render for the selected Ready PR.
    const drawer = within(await screen.findByRole("complementary"));
    const proofStrip = drawer.getByTestId("factory-proof-strip");
    expect(proofStrip).toBeVisible();
    await waitFor(() => {
      expect(within(proofStrip).getByRole("button", { name: /Logic/ })).toBeVisible();
    });
    expect(within(proofStrip).getByRole("button", { name: /Tests/ })).toBeVisible();
    expect(within(proofStrip).getByRole("button", { name: /Docs/ })).toBeVisible();
    // Expand Logic file group to inspect exact changed path.
    await act(async () => {
      fireEvent.click(within(proofStrip).getByRole("button", { name: /Logic/ }));
    });
    expect(within(proofStrip).getByText(/FactoryQueueView\.tsx/)).toBeVisible();

    const mergeBtn = drawer.getByTestId("factory-decision-primary");
    expect(mergeBtn).toHaveTextContent(/Squash merge #501 into main/);

    // Direct merge executes pinned to exact headOid and keeps the row struck through in place.
    await act(async () => {
      fireEvent.click(mergeBtn);
    });
    expect(api.mergeFactoryPullRequest).toHaveBeenCalledWith({
      projectKey: pwragentProject.key,
      prNumber: 501,
      prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/501",
      expectedHeadOid: HEAD_1,
      method: "squash",
    });
    expect(await drawer.findByText(/Merged into main/)).toBeVisible();
    const mergedRow = screen.getAllByTestId("factory-queue-row").find((el) => el.textContent?.includes("Stabilize renderer queue keyboard focus"));
    expect(mergedRow).toHaveAttribute("data-tombstone", "true");
  });

  it("isolates per-project errors in All projects mode and allows retrying just the failed project", async () => {
    const { pwragent, pwrgit } = makeShowcaseProjections();
    let failPwrGit = true;
    const api = stubFleetApi({
      readBatch: async (req) => req.projects.map((p) => {
        if (p.projectKey === pwrgitProject.key && failPwrGit) {
          return { projectKey: p.projectKey, ok: false as const, message: "GitHub rate limit" };
        }
        return {
          projectKey: p.projectKey,
          ok: true as const,
          projection: p.projectKey === pwragentProject.key ? pwragent : pwrgit,
        };
      }),
      readProject: async (req) => (req.projectKey === pwragentProject.key ? pwragent : pwrgit),
    });

    render(<FactoryWindow />);
    await screen.findByText(/PwrGit: could not read/);
    // PwrAgent still rendered normally.
    expect(screen.getAllByText(/Stabilize renderer queue keyboard focus/).length).toBeGreaterThan(0);

    failPwrGit = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    await waitFor(() => {
      expect(screen.queryByText(/PwrGit: could not read/)).toBeNull();
    });
    expect(screen.getAllByText(/Cache packfile index lookups per worktree/).length).toBeGreaterThan(0);
    expect(api.readFactoryProject).toHaveBeenCalledWith(expect.objectContaining({ projectKey: pwrgitProject.key }));
  });

  it("gates Can't-undo migration PRs behind explicit acknowledgement checkbox and surfaces head_changed refusals", async () => {
    let refuseNext = true;
    const api = stubFleetApi({
      mergePr: async (req) => {
        if (refuseNext) {
          refuseNext = false;
          return {
            ok: false,
            code: "head_changed",
            currentHeadOid: HEAD_MOVED,
            message: "Head moved",
          };
        }
        return { ok: true, prNumber: req.prNumber, headOid: req.expectedHeadOid, mergeCommitSha: "deadbeef".repeat(5) };
      },
    });
    render(<FactoryWindow />);

    // Select PR #502 (migration) and wait for its changed files detail to classify it as Can't-undo.
    const row502 = await waitFor(() => {
      const el = screen.getAllByTestId("factory-queue-row").find((row) => row.textContent?.includes("Add SQLite migration"));
      expect(el).toBeTruthy();
      return el!;
    });
    await act(async () => {
      fireEvent.click(within(row502).getByRole("button", { name: /Add SQLite migration/ }));
    });

    const drawer = within(screen.getByRole("complementary"));
    const ackCheckbox = await drawer.findByRole("checkbox", { name: /I read .*042_token_accounting\.sql/i });
    const mergeBtn = drawer.getByTestId("factory-decision-primary");
    expect(mergeBtn).toBeDisabled();

    await act(async () => {
      fireEvent.click(ackCheckbox);
    });
    expect(mergeBtn).toBeEnabled();

    // Clicking merge receives head_changed refusal — nothing merged, alert shown.
    await act(async () => {
      fireEvent.click(mergeBtn);
    });
    expect(api.mergeFactoryPullRequest).toHaveBeenCalledTimes(1);
    expect(await drawer.findByRole("alert")).toHaveTextContent(/Head moved to fffffff after review\. Nothing was merged\./);
  });

  it("offers Mark ready for review on idle green draft PRs pinned to headOid", async () => {
    const api = stubFleetApi();
    render(<FactoryWindow />);

    const draftRow = await waitFor(() => {
      const el = screen.getAllByTestId("factory-queue-row").find((row) => row.textContent?.includes("Draft: prototype compact transcript density"));
      expect(el).toBeTruthy();
      return el!;
    });
    await act(async () => {
      fireEvent.click(within(draftRow).getByRole("button", { name: /Draft: prototype compact transcript density/ }));
    });

    const drawer = within(screen.getByRole("complementary"));
    const markReadyBtn = drawer.getByTestId("factory-decision-primary");
    expect(markReadyBtn).toHaveTextContent(/Mark ready for review/);

    await act(async () => {
      fireEvent.click(markReadyBtn);
    });
    expect(api.markFactoryPullRequestReady).toHaveBeenCalledWith({
      projectKey: pwragentProject.key,
      prNumber: 503,
      prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/503",
      expectedHeadOid: HEAD_3,
    });
    expect(await drawer.findByText(/Ready for review on GitHub/)).toBeVisible();
  });

  it("executes batch Merge all ready sequentially with per-PR exclusion and partial head_changed skip without double-merging", async () => {
    const api = stubFleetApi({
      mergePr: async (req) => {
        if (req.prNumber === 501) {
          return {
            ok: false,
            code: "head_changed",
            currentHeadOid: HEAD_MOVED,
            message: "Head moved",
          };
        }
        return { ok: true, prNumber: req.prNumber, headOid: req.expectedHeadOid, mergeCommitSha: "abc12345".repeat(5) };
      },
    });
    render(<FactoryWindow />);

    const trigger = await screen.findByTestId("factory-merge-all");
    await act(async () => {
      fireEvent.click(trigger);
    });

    const sheet = await screen.findByTestId("factory-merge-all-sheet");
    expect(within(sheet).getByRole("heading", { name: /Merge 3 ready pull requests/i })).toBeVisible();
    // Held-back summary explains non-ready PRs.
    expect(within(sheet).getByTestId("factory-merge-all-held")).toHaveTextContent(/held/i);

    // Exclude PR #502 via its checkbox so only #501 and #112 run.
    const checkbox502 = within(sheet).getByRole("checkbox", { name: /Include #502/i });
    await act(async () => {
      fireEvent.click(checkbox502);
    });

    const runBtn = within(sheet).getByTestId("factory-merge-all-confirm");
    expect(runBtn).toHaveTextContent(/Squash merge 2 ready/);
    await act(async () => {
      fireEvent.click(runBtn);
    });

    await waitFor(() => {
      expect(api.mergeFactoryPullRequest).toHaveBeenCalledTimes(2);
    });
    // #502 was excluded, #501 skipped due to head_changed, #112 merged cleanly — never double-merged.
    expect(within(sheet).getByText(/Skipped: head moved to fffffff/)).toBeVisible();
    expect(within(sheet).getByText(/Merged ✓/)).toBeVisible();
    expect(within(sheet).getByRole("heading", { name: "Merged 1 of 2" })).toBeVisible();
    expect(within(sheet).getByText(/1 skipped stay in Needs you/)).toBeVisible();
  });

  it("supports keyboard triage (j/k, m arm+confirm, ?, 1/2/3, Esc) and strictly blocks shortcuts when typing in an input", async () => {
    const api = stubFleetApi();
    render(<FactoryWindow />);
    await screen.findByTestId("factory-merge-all");

    // Open shortcuts sheet with `?` and dismiss with `Escape`.
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "?" });
    });
    expect(await screen.findByTestId("factory-shortcuts-sheet")).toBeVisible();
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "Escape" });
    });
    expect(screen.queryByTestId("factory-shortcuts-sheet")).toBeNull();

    // Open `+ Brief` slide-over and type `m` inside its textarea: MUST NOT arm or trigger merge!
    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-new-brief"));
    });
    const briefInput = await screen.findByPlaceholderText(/Describe the outcome/i);
    briefInput.focus();
    await act(async () => {
      fireEvent.keyDown(briefInput, { key: "m" });
      fireEvent.keyDown(briefInput, { key: "m" });
      fireEvent.keyDown(briefInput, { key: "?" });
    });
    expect(api.mergeFactoryPullRequest).not.toHaveBeenCalled();
    expect(screen.queryByTestId("factory-shortcuts-sheet")).toBeNull();

    // Close Brief slide-over, then arm + confirm merge via `m` `m`.
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "Escape" });
    });
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "m" });
    });
    expect(screen.getByTestId("factory-decision-primary")).toHaveTextContent(/Press M again to merge/);
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "m" });
    });
    await waitFor(() => expect(api.mergeFactoryPullRequest).toHaveBeenCalledTimes(1));

    // Switch views via `2` (Board shows Kanban | Timeline sub-toggle) and `3` (Backlog).
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "2" });
    });
    expect(screen.getByRole("tab", { name: "Kanban" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Timeline" })).toBeVisible();

    await act(async () => {
      fireEvent.keyDown(document.body, { key: "3" });
    });
    expect(screen.getByRole("tab", { name: /^Backlog/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: "Kanban" })).toBeNull();
  });

  it("ignores stale out-of-order scope read responses when switching projects rapidly", async () => {
    const { pwragent, pwrgit } = makeShowcaseProjections();
    const slowPwrAgent = Promise.withResolvers<FactoryProjectProjection>();
    const fastPwrGit = Promise.withResolvers<FactoryProjectProjection>();

    stubFleetApi({
      readBatch: async () => [
        { projectKey: pwragentProject.key, ok: true, projection: pwragent },
        { projectKey: pwrgitProject.key, ok: true, projection: pwrgit },
      ],
      readProject: async (req) => {
        if (req.projectKey === pwragentProject.key && !req.selection) return slowPwrAgent.promise;
        if (req.projectKey === pwrgitProject.key && !req.selection) return fastPwrGit.promise;
        return req.projectKey === pwragentProject.key ? pwragent : pwrgit;
      },
    });

    render(<FactoryWindow />);
    await screen.findByTestId("factory-merge-all");

    // Rapidly switch scope to PwrAgent (slow), then immediately to PwrGit (fast).
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    await act(async () => { fireEvent.click(screen.getByRole("menuitemradio", { name: /^PwrAgent\b/ })); });
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    await act(async () => { fireEvent.click(screen.getByRole("menuitemradio", { name: /^PwrGit\b/ })); });

    // Resolve PwrGit first, then resolve stale PwrAgent AFTER it.
    await act(async () => {
      fastPwrGit.resolve(pwrgit);
      await Promise.resolve();
    });
    await act(async () => {
      slowPwrAgent.resolve(pwragent);
      await Promise.resolve();
    });

    // Active scope MUST stay PwrGit with only PwrGit's PR visible.
    expect(screen.getByTestId("factory-scope")).toHaveTextContent("PwrGit");
    expect(screen.getAllByText(/Cache packfile index lookups per worktree/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Stabilize renderer queue keyboard focus/)).toBeNull();
  });
});
