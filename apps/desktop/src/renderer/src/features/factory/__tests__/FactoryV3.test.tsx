import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryUiCommand, FactoryUiCommandResult } from "@pwragent/shared/contracts/factory-tools";
import type { FactoryDeliveryLoopCommand, FactoryDeliveryLoopSnapshot } from "@pwragent/shared/factory-delivery-loop";
import type { DesktopApi } from "../../../lib/desktop-api";
import { threadTodoUrl } from "../prepare-for-merge";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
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
        activity: {
          checks: "passed",
          review: "approved",
          updatedAt: OBSERVED_AT - 120_000,
          size: { additions: 64, deletions: 18, files: 3 },
          changedFiles: [
            "apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx",
            "apps/desktop/src/renderer/src/features/factory/__tests__/FactoryV3.test.tsx",
            "docs/design/factory-v3/HANDOFF.md",
          ],
        },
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
        activity: {
          checks: "passed",
          review: "approved",
          updatedAt: OBSERVED_AT - 90_000,
          size: { additions: 88, deletions: 6, files: 3 },
          changedFiles: [
            "packages/sqlite-storage/migrations/042_token_accounting.sql",
            "apps/desktop/src/main/storage/token-accounting.ts",
          ],
          rollbackKind: "careful_migration",
        },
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
          threads: [{ threadRef: "pwragent://thread/t503?backend=codex", running: false, snoozed: false, settled: false, title: "Compact density draft", updatedAt: Date.now() - 60_000 }],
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
        activity: {
          checks: "passed",
          review: "approved",
          updatedAt: OBSERVED_AT - 100_000,
          size: { additions: 42, deletions: 11, files: 2 },
          changedFiles: ["src/packfile-index.ts", "src/__tests__/packfile-index.test.ts"],
        },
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
  voice?: Pick<DesktopApi, "publishOperatorFocus" | "reportFactoryUiCommandResult" | "onFactoryUiCommand">;
  mergePr?: (req: FactoryMergeRequest) => Promise<FactoryMergeResult>;
  markReadyPr?: (req: FactoryPullRequestAction) => Promise<FactoryReadyResult>;
  readBatch?: (req: FactoryProjectsBatchRequest) => Promise<FactoryProjectsBatchResult>;
  readProject?: (req: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
  deliveryLoop?: (req: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopSnapshot>;
  todos?: ThreadTodo[];
  peers?: Array<{ id: string; label: string; status: "connected" | "disconnected"; capabilities: string[] }>;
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

  const factoryDeliveryLoop = overrides?.deliveryLoop ? vi.fn(overrides.deliveryLoop) : undefined;

  vi.stubGlobal("pwragent", {
    ...overrides?.voice,
    listFactoryProjects: async () => [pwragentProject, pwrgitProject],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject,
    readFactoryProjectsBatch,
    mergeFactoryPullRequest,
    markFactoryPullRequestReady,
    submitThreadReply,
    listThreadTodos: vi.fn(async () => ({ todos: overrides?.todos ?? [] })),
    ...(overrides?.peers
      ? {
        readFederationHealth: vi.fn(async () => ({
          health: {
            instanceId: "inst-local",
            localLabel: "MacBook Pro",
            peers: overrides.peers,
          },
        })),
        listThreadTodoProjects: vi.fn(async () => ({
          projects: [
            {
              key: pwragentProject.key,
              label: pwragentProject.label,
              repositoryKey: "github.com/pwrdrvr/pwragnt",
            },
          ],
        })),
      }
      : {}),
    ...(factoryDeliveryLoop ? { factoryDeliveryLoop } : {}),
    getNavigationLaunchpadConfig: vi.fn(async () => ({ backend: "codex" as const, model: "gpt-5" })),
    materializeDirectoryLaunchpad: vi.fn(async () => ({ backend: "codex" as const, threadId: "t-brief" })),
  });

  return {
    readFactoryProject,
    readFactoryProjectsBatch,
    mergeFactoryPullRequest,
    markFactoryPullRequestReady,
    submitThreadReply,
    factoryDeliveryLoop,
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("exposes a thread navigation URL only for reminders owned by a thread", () => {
  const thread = { backend: "codex", threadId: "thread-id" } as const;
  expect(threadTodoUrl(thread)).toBeTruthy();
  expect(threadTodoUrl({ ...thread, ownerKind: "project", threadId: "directory:/projects/fixture" })).toBeUndefined();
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
    // Default 2-row shell: Queue active, All tracked scope, no retired v2 top-level tabs.
    expect(screen.getByTestId("factory-scope")).toHaveTextContent("All tracked · 2");
    expect(screen.getByRole("tab", { name: /^Queue/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: /^Prepare/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /^Walkthrough/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /^List/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /^Kanban/ })).toBeNull();

    // Queue shows both PwrAgent and PwrGit PRs with repo pills and sticky Merge all ready CTA.
    // Migration PR #502 is immediately classified as Can't undo on inventory load, leaving 2 clean Ready PRs (#501, #112).
    expect(await screen.findByTestId("factory-merge-all")).toHaveTextContent(/Merge all ready \(2\)/);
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
    expect(within(proofStrip).getByRole("button", { name: /Deps \/ Config/ })).toBeVisible();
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

  it("publishes the selected drawer row's repository in All projects", async () => {
    const publishOperatorFocus = vi.fn(async (_snapshot: unknown) => {});
    const reportFactoryUiCommandResult = vi.fn(async (_result: FactoryUiCommandResult) => {});
    let command: (request: FactoryUiCommand) => void;
    stubFleetApi({
      voice: {
        publishOperatorFocus,
        reportFactoryUiCommandResult,
        onFactoryUiCommand: (listener) => { command = listener; return () => {}; },
      },
    });
    render(<FactoryWindow />);
    fireEvent.click(await screen.findByRole("button", { name: /PwrGit.*#112/ }));
    const expected = expect.objectContaining({
      factory: expect.objectContaining({
        projectKey: pwrgitProject.key, repository: "pwrdrvr/PwrGit", focusedPr: expect.objectContaining({ number: 112 }),
      }),
    });
    await waitFor(() => expect(publishOperatorFocus).toHaveBeenLastCalledWith(expected));
    // The immediate voice-command receipt and the displayed drawer must agree on the owner.
    await act(async () => command({ requestId: "queue", kind: "focus_item", args: { mode: "queue" } }));
    expect(reportFactoryUiCommandResult).toHaveBeenCalledWith(expect.objectContaining({
      response: { ok: true, data: expect.objectContaining({ focus: expected }) },
    }));
    // Crossing project scope must select a loaded drawer row before confirming the PR.
    await act(async () => command({ requestId: "missing", kind: "focus_item", args: { projectKey: pwrgitProject.key, prNumber: 9999 } }));
    expect(reportFactoryUiCommandResult.mock.lastCall?.[0].response).toMatchObject({ ok: false, error: { code: "not_found" } });
    await act(async () => command({ requestId: "qualified", kind: "focus_item", args: { projectKey: pwrgitProject.key, mode: "queue", prNumber: 112 } }));
    expect(reportFactoryUiCommandResult.mock.lastCall?.[0].response).toMatchObject({ ok: true, data: { focus: expected } });
    await waitFor(() => expect(publishOperatorFocus).toHaveBeenLastCalledWith(expected));
    expect(screen.getByTestId("factory-scope")).toHaveTextContent("PwrGit");
    expect(screen.getByRole("tab", { name: /^Queue/ })).toHaveAttribute("aria-selected", "true");
  });

  it("closes the merge-method menu on a press outside it, and only there", async () => {
    stubFleetApi();
    render(<FactoryWindow />);

    const drawer = within(await screen.findByRole("complementary"));
    const toggle = await drawer.findByRole("button", { name: "Squash" });
    fireEvent.click(toggle);
    const menu = drawer.getByRole("menu", { name: "Merge method" });

    // A press inside the menu or on its trigger is left to their own clicks.
    fireEvent.pointerDown(within(menu).getByRole("menuitemradio", { name: "Merge" }));
    fireEvent.pointerDown(toggle);
    expect(drawer.getByRole("menu", { name: "Merge method" })).toBeInTheDocument();

    // Anywhere else on screen closes it without choosing a method.
    fireEvent.pointerDown(drawer.getByTestId("factory-decision-primary"));
    expect(drawer.queryByRole("menu", { name: "Merge method" })).toBeNull();
    expect(toggle).toHaveTextContent("Squash");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(toggle);
    expect(drawer.getByRole("menu", { name: "Merge method" })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(drawer.queryByRole("menu", { name: "Merge method" })).toBeNull();
  });

  it("narrows projects like the emoji filter: one click shows only it, more add, a second click hides it", async () => {
    stubFleetApi();
    render(<FactoryWindow />);

    const queueTitles = () => screen.queryAllByTestId("factory-queue-row").map((row) => row.textContent ?? "");
    const showsPwrAgent = () => queueTitles().some((text) => text.includes("Stabilize renderer queue keyboard focus"));
    const showsPwrGit = () => queueTitles().some((text) => text.includes("Cache packfile index lookups per worktree"));
    await waitFor(() => {
      expect(showsPwrAgent()).toBe(true);
      expect(showsPwrGit()).toBe(true);
    });

    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    // Found by its visible name, so the same steps drive the old checkbox rows.
    const projectRow = (label: string) => [...screen.getByTestId("factory-scope-list").querySelectorAll(".factory-scope-row")]
      .find((row) => row.querySelector(".factory-scope-row__name")?.textContent === label)!;
    const clickProject = async (label: string) => {
      await act(async () => { fireEvent.click(projectRow(label)); });
    };

    // Nothing selected shows everything; the first click shows only that project.
    await clickProject("PwrGit");
    await waitFor(() => expect(showsPwrGit()).toBe(true));
    expect(showsPwrAgent()).toBe(false);

    // A second project adds to the selection.
    await clickProject("PwrAgent");
    await waitFor(() => expect(showsPwrAgent()).toBe(true));
    expect(showsPwrGit()).toBe(true);

    // Clicking a selected project again hides it.
    await clickProject("PwrGit");
    await waitFor(() => expect(showsPwrGit()).toBe(false));
    expect(showsPwrAgent()).toBe(true);
    expect(projectRow("PwrGit")).toHaveAttribute("data-scope-filter-state", "exclude");

    // Clear shows everything again.
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Clear project selection" })); });
    await waitFor(() => expect(showsPwrGit()).toBe(true));
    expect(showsPwrAgent()).toBe(true);
    expect(screen.queryByRole("button", { name: /Show all tracked projects/i })).toBeNull();

    // A press outside the popover closes it.
    expect(screen.getByTestId("factory-scope-menu")).toBeInTheDocument();
    await act(async () => { fireEvent.pointerDown(document.body); });
    expect(screen.queryByTestId("factory-scope-menu")).toBeNull();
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
    expect(within(sheet).getByRole("heading", { name: /Merge 2 ready pull requests/i })).toBeVisible();
    // Held-back summary explicitly holds migration PR #502 BEFORE it is ever clicked.
    expect(within(sheet).getByTestId("factory-merge-all-held")).toHaveTextContent(/#502 migration/i);
    expect(within(sheet).queryByRole("checkbox", { name: /Include #502/i })).toBeNull();

    // Verify per-PR exclusion toggle works before running both #501 and #112.
    const checkbox112 = within(sheet).getByRole("checkbox", { name: /Include #112/i });
    await act(async () => {
      fireEvent.click(checkbox112);
    });
    expect(within(sheet).getByTestId("factory-merge-all-confirm")).toHaveTextContent(/Squash merge 1 into main/);
    await act(async () => {
      fireEvent.click(checkbox112);
    });

    const runBtn = within(sheet).getByTestId("factory-merge-all-confirm");
    expect(runBtn).toHaveTextContent(/Squash merge 2 ready/);
    await act(async () => {
      fireEvent.click(runBtn);
    });

    await waitFor(() => {
      expect(api.mergeFactoryPullRequest).toHaveBeenCalledTimes(2);
    });
    // Batch merge NEVER passes acknowledgeCantUndo: true.
    for (const call of api.mergeFactoryPullRequest.mock.calls) {
      expect(call[0]?.acknowledgeCantUndo).toBeUndefined();
    }
    // #501 skipped due to head_changed, #112 merged cleanly — never double-merged.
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

    // Open `+ Brief` slide-over and type `m` inside its editor: MUST NOT arm or trigger merge!
    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-new-brief"));
    });
    const briefInput = await screen.findByRole("textbox", { name: /What should .+ deliver\?/ });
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
    await act(async () => {
      const filter = screen.getByTestId("factory-scope-filter");
      fireEvent.change(filter, { target: { value: "PwrAgent" } });
      fireEvent.keyDown(filter, { key: "Enter" });
    });
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    await act(async () => {
      const filter = screen.getByTestId("factory-scope-filter");
      fireEvent.change(filter, { target: { value: "PwrGit" } });
      fireEvent.keyDown(filter, { key: "Enter" });
    });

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

  it("keeps in-flight merge settling cleanly after navigating away (unmounting the drawer) and clears failed phase on Re-check evidence", async () => {
    const firstMerge = Promise.withResolvers<FactoryMergeResult>();
    const api = stubFleetApi({
      mergePr: async (req) => {
        if (req.prNumber === 501) return firstMerge.promise;
        return { ok: false, code: "head_changed", currentHeadOid: HEAD_MOVED, message: "Head moved" };
      },
    });
    render(<FactoryWindow />);
    await screen.findByTestId("factory-merge-all");

    // Start merging PR #501, then immediately press `j` to unmount PR #501's drawer before merge resolves.
    const drawer = within(await screen.findByRole("complementary"));
    await act(async () => {
      fireEvent.click(drawer.getByTestId("factory-decision-primary"));
    });
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "j" });
    });
    expect(await screen.findByRole("heading", { name: /Cache packfile index lookups per worktree/ })).toBeVisible();

    // Now resolve PR #501's merge while its drawer is unmounted!
    await act(async () => {
      firstMerge.resolve({ ok: true, prNumber: 501, headOid: HEAD_1, mergeCommitSha: "e".repeat(40) });
      await Promise.resolve();
    });

    // Navigate back to PR #501: MUST show "Merged into main", NOT stuck in "Merging…"!
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "k" });
    });
    expect(await within(screen.getByRole("complementary")).findByText(/Merged into main/)).toBeVisible();
    // And Merge all ready button is gone because only 1 open ready PR (#112) remains!
    expect(screen.queryByTestId("factory-merge-all")).toBeNull();

    // Now trigger refused merge on #112, then click "Re-check evidence" and verify failed phase clears!
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "j" });
    });
    const drawer112 = within(screen.getByRole("complementary"));
    await act(async () => {
      fireEvent.click(drawer112.getByTestId("factory-decision-primary"));
    });
    expect(await drawer112.findByText(/Not merged/)).toBeVisible();
    await act(async () => {
      fireEvent.click(drawer112.getByRole("button", { name: /Re-check evidence/i }));
    });
    await waitFor(() => {
      expect(within(screen.getByRole("complementary")).queryByText(/^Not merged$/)).toBeNull();
    });
    expect(api.readFactoryProject).toHaveBeenCalled();
  });

  it("handles GitHub merge-queue acceptance (code: 'queued') as queued rather than failed in both single-PR and batch merge", async () => {
    stubFleetApi({
      mergePr: async () => ({ ok: false, code: "queued", message: "Added to GitHub merge queue for main." }),
    });
    render(<FactoryWindow />);

    // 1. Batch Merge all ready with merge-queue acceptance.
    const mergeAllTrigger = await screen.findByTestId("factory-merge-all");
    await act(async () => {
      fireEvent.click(mergeAllTrigger);
    });
    const sheet = await screen.findByTestId("factory-merge-all-sheet");
    await act(async () => {
      fireEvent.click(within(sheet).getByTestId("factory-merge-all-confirm"));
    });
    await waitFor(() => {
      expect(within(sheet).getByRole("heading", { name: /Queued 2 of 2 in merge queue/i })).toBeVisible();
    });
    expect(within(sheet).getAllByText(/Queued in merge queue ✓/)).toHaveLength(2);
    expect(within(sheet).queryByText(/Failed:/i)).toBeNull();
    expect(within(sheet).queryByText(/skipped stay in Needs you/i)).toBeNull();
    await act(async () => {
      fireEvent.click(within(sheet).getByRole("button", { name: "Done" }));
    });

    // 2. Drawer for #501 shows positive "Queued in merge queue" card, NOT "Not merged".
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.getByText(/Queued in merge queue/i)).toBeVisible();
    expect(drawer.queryByText(/^Not merged$/)).toBeNull();
  });

  it("wakes snoozed Ready PRs consistently across Queue tab badge, Merge all ready, and keyboard merge when head advances", async () => {
    const { pwragent, pwrgit } = makeShowcaseProjections();
    let headFor501 = HEAD_1;
    const makeBatch = (): FactoryProjectsBatchResult => {
      const updatedPwrAgent: FactoryProjectProjection = {
        ...pwragent,
        pullRequests: pwragent.pullRequests.map((pr) => (
          pr.number === 501
            ? {
              ...pr,
              revision: { headOid: headFor501, baseOid: BASE_OID },
              localState: {
                ...pr.localState!,
                reviewCoverage: {
                  ...pr.localState!.reviewCoverage!,
                  reviewedHead: headFor501,
                  currentHead: headFor501,
                },
              },
            }
            : pr
        )),
      };
      return [
        { projectKey: pwragentProject.key, ok: true, projection: updatedPwrAgent },
        { projectKey: pwrgitProject.key, ok: true, projection: pwrgit },
      ];
    };
    const api = stubFleetApi({
      readBatch: async () => makeBatch(),
      readProject: async (req) => {
        const entry = makeBatch().find((item) => item.projectKey === req.projectKey);
        return entry?.ok && "projection" in entry ? entry.projection : pwragent;
      },
    });
    render(<FactoryWindow />);
    expect(await screen.findByTestId("factory-merge-all")).toHaveTextContent(/Merge all ready \(2\)/);

    // Snooze #501 at HEAD_1: drops Merge all ready button (only 1 open ready PR left).
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "s" });
    });
    await waitFor(() => expect(screen.queryByTestId("factory-merge-all")).toBeNull());

    // Advance #501 head to HEAD_MOVED and refresh: snooze auto-wakes everywhere!
    headFor501 = HEAD_MOVED;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Refresh pull requests$/ }));
    });
    expect(await screen.findByTestId("factory-merge-all")).toHaveTextContent(/Merge all ready \(2\)/);

    // Open Merge all ready modal: both #501 and #112 appear!
    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-merge-all"));
    });
    const sheet = await screen.findByTestId("factory-merge-all-sheet");
    expect(within(sheet).getByRole("heading", { name: /Merge 2 ready pull requests/i })).toBeVisible();
    await act(async () => {
      fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
    });

    // Select #501 and press `m` `m`: keyboard merge arms & fires pinned to HEAD_MOVED!
    const row501 = screen.getByRole("button", { name: /#501.*Stabilize renderer queue keyboard focus/i });
    await act(async () => {
      fireEvent.click(row501);
    });
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "m" });
    });
    expect(screen.getByTestId("factory-decision-primary")).toHaveTextContent(/Press M again to merge/);
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "m" });
    });
    await waitFor(() => {
      expect(api.mergeFactoryPullRequest).toHaveBeenCalledWith(expect.objectContaining({
        prNumber: 501,
        expectedHeadOid: HEAD_MOVED,
      }));
    });
  });

  it("refuses direct merge on Can't-undo PRs lacking CI/review, surfaces Backlog dispatch errors, uses custom Select, and scopes Backlog badge", async () => {
    const { pwragent, pwrgit } = makeShowcaseProjections();
    // Make migration PR #502 have pending CI so Can't-undo MUST NOT offer direct merge.
    pwragent.pullRequests = pwragent.pullRequests.map((pr) => (
      pr.number === 502 ? { ...pr, activity: { ...pr.activity!, checks: "pending" } } : pr
    ));
    const dryRunSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: pwragentProject.key,
      linearConnected: true,
      liveExecutionAvailable: true,
      config: {
        projectKey: pwragentProject.key,
        enrolled: true,
        mode: "dry_run",
        releaseLabel: "factory-ready",
        preflightEnabled: true,
        ownerLogins: ["alex"],
        requiredChecks: [],
        ignoredChecks: [],
        reviewGateEnabled: true,
        requireExplicitBranchName: false,
        tickIntervalMs: 120_000,
        caps: {
          implement: 5,
          ciFix: 5,
          reviewFix: 5,
          mergeQueueFix: 5,
          noCiTicks: 3,
          totalAttempts: 25,
          reviewerBootRetries: 2,
          infraFailures: 5,
          perTick: { implement: 2, fix: 3, reviewer: 3, preflight: 3, notifications: 5 },
        },
        updatedAt: OBSERVED_AT,
      },
      issues: [
        {
          id: "iss-412",
          key: "PWR-412",
          title: "Add keyboard navigation for federated pins",
          state: "todo",
          labels: [],
          updatedAt: OBSERVED_AT - 3600_000,
          blockedBy: [],
          preflightStatus: "none",
          attempts: {
            implement: 0,
            ciFix: 0,
            reviewFix: 0,
            mergeQueueFix: 0,
            noCiTicks: 0,
            reviewerBootRetries: 0,
            total: 0,
            infra: 0,
            refundedTotal: 0,
            refundedBy: {},
            failureLog: [],
            resetCount: 0,
          },
        },
      ],
      lastTick: {
        dryRun: true,
        evaluatedAt: OBSERVED_AT,
        actions: [],
        controls: { ok: true, issuesRead: 1, errors: [] },
        tickBudgetUsed: { implement: 0, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
        cycleGroups: [],
      },
    };

    const todos: ThreadTodo[] = [
      {
        id: "todo-agent-1",
        threadId: "t1",
        backend: "codex",
        kind: "handoff",
        title: "Add OAuth refresh jitter",
        status: "open",
        createdAt: OBSERVED_AT - 10_000,
        updatedAt: OBSERVED_AT - 10_000,
        targetProject: { key: pwragentProject.key, label: "PwrAgent", path: pwragentProject.path },
        action: { type: "start_thread", prompt: "Add jitter", workMode: "worktree" },
      },
      {
        id: "todo-git-1",
        key: "dream-build-" + "a".repeat(64),
        threadId: "t2",
        backend: "codex",
        kind: "handoff",
        title: "Prune stale packfile refs",
        status: "open",
        createdAt: OBSERVED_AT - 20_000,
        updatedAt: OBSERVED_AT - 20_000,
        targetProject: { key: pwrgitProject.key, label: "PwrGit", path: pwrgitProject.path },
        action: { type: "start_thread", prompt: "Prune refs", workMode: "worktree" },
      },
    ];

    const api = stubFleetApi({
      readBatch: async () => [
        { projectKey: pwragentProject.key, ok: true, projection: pwragent },
        { projectKey: pwrgitProject.key, ok: true, projection: pwrgit },
      ],
      readProject: async (req) => (req.projectKey === pwragentProject.key ? pwragent : pwrgit),
      deliveryLoop: async () => dryRunSnap,
      todos,
      peers: [{ id: "inst-remote", label: "Mac Studio", status: "connected", capabilities: ["thread_detail"] }],
    });

    render(<FactoryWindow />);
    await screen.findByTestId("factory-merge-all");

    // 1. Can't-undo PR #502 with pending CI MUST NOT offer direct merge!
    const row502 = screen.getByRole("button", { name: /#502.*Add SQLite migration/i });
    await act(async () => {
      fireEvent.click(row502);
    });
    expect(within(screen.getByRole("complementary")).queryByRole("button", { name: /Squash merge #502/i })).toBeNull();

    // 2. Backlog badge shows fleet count (2 todos + 1 loop issue = 3) in All tracked,
    //    and narrows to PwrGit's count (1 todo + 0 loop issues = 1) when scoped to PwrGit!
    expect(screen.getByRole("tab", { name: /^Backlog/ })).toHaveTextContent("3");
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    await act(async () => {
      const filter = screen.getByTestId("factory-scope-filter");
      fireEvent.change(filter, { target: { value: "PwrGit" } });
      fireEvent.keyDown(filter, { key: "Enter" });
    });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /^Backlog/ })).toHaveTextContent("1");
    });

    // Switch back to All tracked and open Backlog view.
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Clear project selection" })); });
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: /^Backlog/ }));
    });

    const backlog = await screen.findByTestId("factory-backlog");
    // 3. Multi-host start_thread to-do renders custom <Select> combobox, ZERO native <select> elements!
    expect(backlog.querySelectorAll("select")).toHaveLength(0);
    expect(within(backlog).getAllByRole("combobox", { name: /Start host for/i }).length).toBeGreaterThan(0);

    const builderRow = within(backlog).getByText("Prune stale packfile refs").closest<HTMLElement>('[role="listitem"]')!;
    expect(within(builderRow).queryByRole("combobox", { name: /Start host/ })).toBeNull();
    expect(within(builderRow).queryByRole("button", { name: "Dispatch" })).toBeNull();
    expect(within(builderRow).getByRole("button", { name: "Review in Dreaming" })).toBeEnabled();

    // 4. In dry run, Linear PWR-412 renders a plan decision chip (replacing the old italic
    //    dry-run note) instead of offering a Dispatch button that can only fail, and the loop
    //    card shows the dry-run plan and mode control switching to Live.
    const intakeList = backlog.querySelector(".factory-backlog__list") as HTMLElement;
    const linearRow = within(intakeList).getByText("Add keyboard navigation for federated pins").closest('[role="listitem"]')!;
    expect(within(linearRow as HTMLElement).queryByRole("button", { name: "Dispatch" })).toBeNull();
    expect(within(linearRow as HTMLElement).getByText(/Would start|Would wait|Blocked/)).toBeVisible();
    const loopCard = within(backlog).getByTestId("factory-delivery-loop");
    expect(within(loopCard).getByTestId("factory-dry-run-plan")).toBeVisible();
    const modeGroup = within(loopCard).getByRole("group", { name: "Loop mode" });
    expect(within(modeGroup).getByRole("button", { name: "Paused" })).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      fireEvent.click(within(modeGroup).getByRole("button", { name: "Live" }));
    });
    // Header Live toggle must route through Go-live confirmation rather than bypassing it.
    const goLiveDialog = await screen.findByTestId("factory-go-live-dialog");
    expect(api.factoryDeliveryLoop).not.toHaveBeenCalledWith(expect.objectContaining({
      action: "set_mode",
      mode: "live",
    }));
    await act(async () => {
      fireEvent.click(within(goLiveDialog).getByTestId("factory-go-live-confirm"));
      await Promise.resolve();
    });
    expect(api.factoryDeliveryLoop).toHaveBeenCalledWith(expect.objectContaining({
      action: "set_mode",
      projectKey: pwragentProject.key,
      mode: "live",
    }));
    expect(api.factoryDeliveryLoop).not.toHaveBeenCalledWith(expect.objectContaining({ action: "evaluate_tick" }));
    expect(within(linearRow as HTMLElement).queryByText(/Dispatched · in Board/i)).toBeNull();
  });
});
