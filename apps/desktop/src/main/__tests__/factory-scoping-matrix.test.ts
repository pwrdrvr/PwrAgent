import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { FACTORY_PROJECT_PAGE_LIMIT, type FactoryLocalPullRequestState } from "@pwragent/shared/factory-projection";
import {
  FACTORY_PEER_LOCAL_ITEMS_LIMIT,
  type FactoryAdvanceLocalStepOverrideKind,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";
import {
  FACTORY_ADMISSION_CHANNEL,
  FACTORY_ADVANCE_LOCAL_STEP_CHANNEL,
  FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL,
  FACTORY_AUTOPILOT_CHANNEL,
  FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL,
  FACTORY_CONTROL_THREAD_CONTINUATION_CHANNEL,
  FACTORY_DELIVERY_LOOP_CHANNEL,
  FACTORY_FLEET_CHANNEL,
  FACTORY_LANDING_CHANNEL,
  FACTORY_LAUNCH_UX_ACTION_CHANNEL,
  FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL,
  FACTORY_LIST_PROJECT_SKILLS_CHANNEL,
  FACTORY_LIST_SNOOZES_CHANNEL,
  FACTORY_MERGE_PR_CHANNEL,
  FACTORY_OPEN_LOCAL_PR_CHANNEL,
  FACTORY_OPEN_THREAD_CHANNEL,
  FACTORY_PUBLICATION_HANDBACK_CHANNEL,
  FACTORY_READ_STAGE_HISTORY_CHANNEL,
  FACTORY_OPEN_SETTINGS_CHANNEL,
  FACTORY_OPEN_WINDOW_CHANNEL,
  FACTORY_PROJECT_READ_CHANNEL,
  FACTORY_PROJECTS_BATCH_CHANNEL,
  FACTORY_PROJECTS_CHANNEL,
  FACTORY_READ_FEDERATION_POLICIES_CHANNEL,
  FACTORY_READ_LOCAL_ITEMS_CHANNEL,
  FACTORY_READ_SETTINGS_RETURN_CHANNEL,
  FACTORY_PROJECT_SETUP_CHANNEL,
  FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL,
  FACTORY_READ_PORTFOLIOS_CHANNEL,
  FACTORY_READY_PR_CHANNEL,
  FACTORY_REMOTE_PR_SEARCH_CHANNEL,
  FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL,
  FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL,
  FACTORY_SET_REFINERY_HOST_CHANNEL,
  FACTORY_SNOOZE_PR_CHANNEL,
  FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL,
  FACTORY_UI_COMMAND_RESULT_CHANNEL,
  FACTORY_UNSNOOZE_PR_CHANNEL,
} from "../../shared/ipc";
import {
  matchOwnerProjectsByRepositoryKeys,
  remapPeerLocalItemsForViewer,
  stampPeerPrStateForViewer,
  validateFactoryPeerLocalItemsRequest,
  validateFactoryPeerPrStatesRequest,
  validateFactoryRemoteAdvanceStepRequest,
  validateFactoryRemoteOpenPrRequest,
} from "../factory/factory-federation-peer";
import { createFactoryLinkedThreadReader } from "../factory/factory-linked-threads";
import { resetFactoryCommandBus, sendFactoryUiCommand } from "../shell/factory-command-bus";
import { registerFederationWindowWebContents } from "../shell/federation-window-registry";
import { disposeFactoryIpcHandlers, registerFactoryIpcHandlers } from "../shell/ipc/factory-ipc";
import {
  registerWindowChannels,
  WINDOW_KIND_FACTORY,
  WINDOW_KIND_MAIN,
  WINDOW_KIND_RESEARCH,
} from "../shell/window-channels";

type InvokeEvent = { sender: { id: number; mainFrame: object }; senderFrame: object | undefined };

const ipcMocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: InvokeEvent, request?: unknown) => unknown>(),
  primary: vi.fn(),
  route: vi.fn(),
  showFactory: vi.fn(),
  openSettings: vi.fn(),
  settingsReturn: {
    begin: vi.fn(),
    pending: vi.fn(),
    complete: vi.fn(),
    takeRestore: vi.fn(),
    dismiss: vi.fn(),
  },
  localInstanceId: vi.fn<() => string | undefined>(() => undefined),
}));

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: {
    handle: (name: string, handler: (event: InvokeEvent, request?: unknown) => unknown) => {
      ipcMocks.handlers.set(name, handler);
    },
    removeHandler: (name: string) => {
      ipcMocks.handlers.delete(name);
    },
  },
}));
vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({ localFederationInstanceId: ipcMocks.localInstanceId }),
}));
vi.mock("../shell/factory-window", () => ({ showFactoryWindow: ipcMocks.showFactory }));
vi.mock("../shell/primary-main-window", () => ({ primaryMainWindowWebContents: ipcMocks.primary }));
vi.mock("../shell/window-show-thread", () => ({ requestShowThread: ipcMocks.route }));
vi.mock("../shell/window-open-settings", () => ({ requestOpenSettings: ipcMocks.openSettings }));
vi.mock("../shell/factory-settings-return", () => ({
  createFactorySettingsReturnStore: () => ipcMocks.settingsReturn,
}));

const REMOTE_TARGET = { scope: "remote" as const, instanceId: "pwr_00000000-0000-4000-a000-000000000099" };

function makePr(
  repo: string,
  number: number,
  lifecycleState?: "open" | "closed" | "merged",
  urlOverride?: string,
): PrSummary {
  const [org, name] = repo.split("/");
  return {
    provider: "github.com",
    org: org!,
    repo: name!,
    number,
    url: urlOverride ?? `https://github.com/${repo}/pull/${number}`,
    state: "passing",
    ...(lifecycleState ? { lifecycleState } : {}),
  };
}

function makeLocalItem(overrides: Partial<FactoryLocalItem> = {}): FactoryLocalItem {
  return {
    key: "thread:codex:thr-1",
    projectKey: "directory:/owner/repos/PwrAgnt",
    projectLabel: "PwrAgnt",
    repositoryKey: "github.com/pwrdrvr/pwragent",
    ownerProjectKey: "directory:/owner/repos/PwrAgnt",
    backend: "codex",
    threadId: "thr-1",
    threadRef: "pwragent://thread/thr-1?backend=codex",
    title: "PR work",
    detached: false,
    branch: "feat/audit",
    baseBranch: "main",
    headOid: "a".repeat(40),
    agentRunning: true,
    lastActivityAt: 1_790_000_000_000,
    git: {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
    },
    review: { status: "clean", open: 0, rounds: 1, headOid: "a".repeat(40) },
    workflowId: "pr-late",
    workflowName: "PR Late",
    prMode: "late",
    plan: [],
    disposition: {
      lane: "needs_you",
      reasonRank: 2,
      pill: "Open PR",
      pillKind: "decision",
      reasonLine: "Ready",
      auto: false,
    },
    badges: [],
    ...overrides,
  };
}

describe("Factory linked-thread read scoping matrix (#5109)", () => {
  const TARGET_PR = "https://github.com/northwind/aster/pull/10";
  const OTHER_REPO_PR = "https://github.com/northwind/other/pull/20";
  const NON_GITHUB_PR = "https://gitlab.com/northwind/aster/pull/30";

  it("short-circuits empty/whitespace repository and invalid PR URLs without reading attachments", () => {
    const readAttachments = vi.fn(() => []);
    const reader = createFactoryLinkedThreadReader({
      readAttachments,
      isThreadRunning: () => false,
    });

    expect(reader.readSnapshot(undefined, [])).toEqual({});
    expect(reader.readSnapshot("   ", [undefined, "", "   ", "///", "?tab=files", "#top"])).toEqual({});
    expect(reader.readRefs([]).size).toBe(0);
    expect(reader.readRefs([undefined, "", "   ", "///"]).size).toBe(0);
    expect(readAttachments).not.toHaveBeenCalled();
  });

  it("scopes repository snapshot reads strictly to github.com/<repo> and never probes unrelated repos", () => {
    const isThreadRunning = vi.fn((_thread: { backend: string; threadId: string }) => false);
    const isThreadArchived = vi.fn((_thread: { backend: string; threadId: string }) => false);
    const readThreadActivity = vi.fn(({ threadId }: { threadId: string }) => ({
      title: `Title ${threadId}`,
      updatedAt: 500,
    }));

    const reader = createFactoryLinkedThreadReader({
      readAttachments: () => [
        {
          backend: "codex",
          threadId: "aster-thread",
          prs: [
            makePr("northwind/aster", 10, "open", "HTTPS://GITHUB.COM/Northwind/Aster/pull/10/?tab=checks#top"),
            makePr("northwind/aster", 10, "open", TARGET_PR),
          ],
        },
        {
          backend: "codex",
          threadId: "other-repo-thread",
          prs: [makePr("northwind/other", 20, "open", OTHER_REPO_PR)],
        },
        {
          backend: "codex",
          threadId: "gitlab-thread",
          prs: [makePr("northwind/aster", 30, "open", NON_GITHUB_PR)],
        },
        {
          backend: "codex",
          threadId: "invalid-url-thread",
          prs: [{ ...makePr("northwind/aster", 40), url: "not-a-valid-pr" }],
        },
      ],
      isThreadRunning,
      isThreadArchived,
      readThreadActivity,
    });

    const snapshot = reader.readSnapshot("  Northwind/Aster  ", []);
    expect(Object.getPrototypeOf(snapshot)).toBeNull();
    expect(Object.keys(snapshot)).toEqual([TARGET_PR]);
    expect(snapshot[TARGET_PR]).toMatchObject({
      backend: "codex",
      threadId: "aster-thread",
      threadRef: "pwragent://thread/aster-thread?backend=codex",
      title: "Title aster-thread",
      updatedAt: 500,
      openPrCount: 1,
      canCloseAndSettle: true,
    });

    // Unknown repository returns empty snapshot cleanly without throwing.
    expect(reader.readSnapshot("unknown/repo", [])).toEqual({});

    // Snoozed winner preserves snoozedUntil in snapshot, while unsnoozed omits it.
    const snoozedReader = createFactoryLinkedThreadReader({
      readAttachments: () => [
        { backend: "codex", threadId: "snoozed-only", snoozedUntil: 50_000, prs: [makePr("northwind/aster", 10)] },
      ],
      isThreadRunning: () => false,
      now: () => 10_000,
    });
    expect(snoozedReader.readSnapshot("northwind/aster", [TARGET_PR])[TARGET_PR]?.snoozedUntil).toBe(50_000);
    expect("snoozedUntil" in snapshot[TARGET_PR]!).toBe(false);

    expect(isThreadRunning.mock.calls.map(([t]) => t.threadId)).toEqual(["aster-thread"]);
    expect(isThreadArchived.mock.calls.map(([t]) => t.threadId)).toEqual(["aster-thread"]);
    expect(readThreadActivity.mock.calls.map(([t]) => t.threadId)).toEqual(["aster-thread"]);
  });

  it("enforces exact tier ranking, snooze boundary, locked-vs-running, archived, and tie-breakers", () => {
    const now = 10_000;
    const pr = makePr("northwind/aster", 10);

    // Exhaustive snooze boundary: snoozed iff Number.isFinite(snoozedUntil) && now < snoozedUntil.
    const snoozeBoundaryCases: Array<{ snoozedUntil: number | undefined; expectedSnoozed: boolean }> = [
      { snoozedUntil: undefined, expectedSnoozed: false },
      { snoozedUntil: now - 1, expectedSnoozed: false },
      { snoozedUntil: now, expectedSnoozed: false },
      { snoozedUntil: now + 1, expectedSnoozed: true },
      { snoozedUntil: Number.NaN, expectedSnoozed: false },
      { snoozedUntil: Number.POSITIVE_INFINITY, expectedSnoozed: false },
      { snoozedUntil: Number.NEGATIVE_INFINITY, expectedSnoozed: false },
    ];

    for (const { snoozedUntil, expectedSnoozed } of snoozeBoundaryCases) {
      const reader = createFactoryLinkedThreadReader({
        readAttachments: () => [
          {
            backend: "codex",
            threadId: "candidate",
            updatedAt: 9_000,
            ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
            prs: [pr],
          },
          {
            backend: "codex",
            threadId: "active-baseline",
            updatedAt: 1_000,
            prs: [pr],
          },
        ],
        isThreadRunning: () => false,
        now: () => now,
      });

      const winner = reader.readSnapshot("northwind/aster", [TARGET_PR])[TARGET_PR];
      expect(winner?.threadId, `snoozedUntil=${String(snoozedUntil)}`).toBe(
        expectedSnoozed ? "active-baseline" : "candidate",
      );
    }

    // Tier precedence: running (0) > active (1) > snoozed (2) > settled (3).
    // Locked idle (including lockedAt: 0) is excluded, while locked running is included and beats active.
    // Archived is always excluded even when running.
    const tierPairs: Array<{
      name: string;
      rows: Parameters<typeof createFactoryLinkedThreadReader>[0]["readAttachments"];
      runningIds?: Set<string>;
      archivedIds?: Set<string>;
      expectedId: string | undefined;
      expectedBackend?: string;
    }> = [
      {
        name: "running beats active even with older updatedAt",
        rows: () => [
          { backend: "codex", threadId: "running-old", updatedAt: 100, prs: [pr] },
          { backend: "codex", threadId: "active-new", updatedAt: 9_000, prs: [pr] },
        ],
        runningIds: new Set(["running-old"]),
        expectedId: "running-old",
      },
      {
        name: "locked running thread stays eligible and beats unlocked idle thread",
        rows: () => [
          { backend: "codex", threadId: "locked-running", lockedAt: 5_000, updatedAt: 100, prs: [pr] },
          { backend: "codex", threadId: "idle-unlocked", updatedAt: 9_000, prs: [pr] },
        ],
        runningIds: new Set(["locked-running"]),
        expectedId: "locked-running",
      },
      {
        name: "lockedAt: 0 idle thread is still excluded",
        rows: () => [{ backend: "codex", threadId: "locked-zero", lockedAt: 0, prs: [pr] }],
        expectedId: undefined,
      },
      {
        name: "archived running thread is excluded",
        rows: () => [{ backend: "codex", threadId: "archived-running", prs: [pr] }],
        runningIds: new Set(["archived-running"]),
        archivedIds: new Set(["archived-running"]),
        expectedId: undefined,
      },
      {
        name: "snoozed beats settled even when settled is newer",
        rows: () => [
          { backend: "codex", threadId: "snoozed-old", snoozedUntil: now + 5_000, updatedAt: 100, prs: [pr] },
          { backend: "codex", threadId: "settled-new", settledAt: 8_000, updatedAt: 9_000, prs: [pr] },
        ],
        expectedId: "snoozed-old",
      },
      {
        name: "settled running thread stays tier 3 (settledAt checked before running)",
        rows: () => [
          { backend: "codex", threadId: "settled-running", settledAt: 8_000, prs: [pr] },
          { backend: "codex", threadId: "snoozed", snoozedUntil: now + 5_000, prs: [pr] },
        ],
        runningIds: new Set(["settled-running"]),
        expectedId: "snoozed",
      },
      {
        name: "same tier and same updatedAt breaks tie by higher threadId",
        rows: () => [
          { backend: "codex", threadId: "thread-a", updatedAt: 500, prs: [pr] },
          { backend: "codex", threadId: "thread-b", updatedAt: 500, prs: [pr] },
        ],
        expectedId: "thread-b",
      },
      {
        name: "same tier, updatedAt, and threadId breaks tie by lower backend lexicographically",
        rows: () => [
          { backend: "codex", threadId: "same-id", updatedAt: 500, prs: [pr] },
          { backend: "claude", threadId: "same-id", updatedAt: 500, prs: [pr] },
        ],
        expectedId: "same-id",
        expectedBackend: "claude",
      },
    ];

    for (const tc of tierPairs) {
      for (const reversed of [false, true]) {
        const orderedRows = reversed ? [...tc.rows()].reverse() : [...tc.rows()];
        const reader = createFactoryLinkedThreadReader({
          readAttachments: () => orderedRows,
          isThreadRunning: ({ threadId }) => tc.runningIds?.has(threadId) === true,
          isThreadArchived: ({ threadId }) => tc.archivedIds?.has(threadId) === true,
          now: () => now,
        });
        const winner = reader.readSnapshot("northwind/aster", [TARGET_PR])[TARGET_PR];
        expect(winner?.threadId, `${tc.name} (reversed=${reversed})`).toBe(tc.expectedId);
        if (tc.expectedBackend) {
          expect(winner?.backend, `${tc.name} (reversed=${reversed})`).toBe(tc.expectedBackend);
        }
      }
    }
  });

  it("evaluates canCloseAndSettle across the full (openPrs x targetOpen x settled x running) matrix", () => {
    const secondPr = "https://github.com/northwind/aster/pull/11";
    const lifecycles: Array<"open" | "closed" | "merged" | undefined> = [undefined, "open", "closed", "merged"];

    // 1) Lifecycle precedence: readPrLifecycle overrides stored pr.lifecycleState.
    for (const stored of lifecycles) {
      for (const live of lifecycles) {
        const effective = live ?? stored;
        const expectedOpen = effective !== "merged" && effective !== "closed";
        const reader = createFactoryLinkedThreadReader({
          readAttachments: () => [
            { backend: "codex", threadId: "t1", prs: [makePr("northwind/aster", 10, stored)] },
          ],
          isThreadRunning: () => false,
          readPrLifecycle: () => live,
        });
        const snap = reader.readSnapshot("northwind/aster", [TARGET_PR])[TARGET_PR]!;
        expect(snap.openPrCount, `stored=${String(stored)} live=${String(live)}`).toBe(expectedOpen ? 1 : 0);
        expect(snap.canCloseAndSettle, `stored=${String(stored)} live=${String(live)}`).toBe(expectedOpen);
        expect(reader.readOpenPrUrls({ backend: "codex", threadId: "t1" })).toEqual(
          expectedOpen ? [TARGET_PR] : [],
        );
      }
    }

    // 2) Full 3 x 2 x 2 x 2 Cartesian matrix for canCloseAndSettle.
    for (const extraOpenPr of [false, true]) {
      for (const targetOpen of [false, true]) {
        for (const settled of [false, true]) {
          for (const running of [false, true]) {
            const prs: PrSummary[] = [
              makePr("northwind/aster", 10, targetOpen ? "open" : "closed"),
              ...(extraOpenPr ? [makePr("northwind/aster", 11, "open")] : []),
            ];
            const reader = createFactoryLinkedThreadReader({
              readAttachments: () => [
                {
                  backend: "codex",
                  threadId: "t1",
                  ...(settled ? { settledAt: 100 } : {}),
                  prs,
                },
              ],
              isThreadRunning: () => running,
            });
            const snap = reader.readSnapshot("northwind/aster", [TARGET_PR, secondPr])[TARGET_PR]!;
            const expectedOpenCount = (targetOpen ? 1 : 0) + (extraOpenPr ? 1 : 0);
            const expectedCanClose = targetOpen && !extraOpenPr && !settled && !running;
            expect(
              snap.openPrCount,
              `extra=${extraOpenPr} target=${targetOpen} settled=${settled} running=${running}`,
            ).toBe(expectedOpenCount);
            expect(
              snap.canCloseAndSettle,
              `extra=${extraOpenPr} target=${targetOpen} settled=${settled} running=${running}`,
            ).toBe(expectedCanClose);
          }
        }
      }
    }
  });

  it("caches index by rows reference, invalidates on new reference, and deduplicates evidence hydration", () => {
    const pr1 = makePr("northwind/aster", 10);
    const pr2 = makePr("northwind/aster", 11);
    let rows: Array<{ backend: "codex"; threadId: string; title?: string; prs: PrSummary[] }> = [
      { backend: "codex", threadId: "t1", title: "Row title", prs: [pr1, pr2] },
    ];
    let running = false;
    const isThreadRunning = vi.fn(() => running);
    const isThreadArchived = vi.fn(() => false);
    const readThreadActivity = vi.fn(() => ({ title: "Activity title", updatedAt: 777 }));

    const reader = createFactoryLinkedThreadReader({
      readAttachments: () => rows,
      isThreadRunning,
      isThreadArchived,
      readThreadActivity,
    });

    // Two PRs won by the same thread memoize running/archived/activity per thread in one snapshot,
    // and row.title wins over activity.title.
    const first = reader.readSnapshot("northwind/aster", []);
    expect(Object.keys(first).sort()).toEqual([pr1.url, pr2.url]);
    expect(first[pr1.url]?.title).toBe("Row title");
    expect(first[pr1.url]?.updatedAt).toBe(777);
    expect(first[pr1.url]?.canCloseAndSettle).toBe(false);
    expect(isThreadRunning).toHaveBeenCalledTimes(1);
    expect(isThreadArchived).toHaveBeenCalledTimes(1);
    expect(readThreadActivity).toHaveBeenCalledTimes(1);

    // Live running state updates even when rows array reference is unchanged.
    running = true;
    const second = reader.readSnapshot("northwind/aster", []);
    expect(second[pr1.url]?.running).toBe(true);

    // Replacing rows reference invalidates the cached index immediately.
    rows = [{ backend: "codex" as const, threadId: "t2", prs: [pr1] }];
    const third = reader.readSnapshot("northwind/aster", []);
    expect(Object.keys(third)).toEqual([pr1.url]);
    expect(third[pr1.url]?.threadId).toBe("t2");
    expect(third[pr1.url]?.title).toBe("Activity title");

    // readRefs passes includeRunning=false and never queries running/activity for a sole non-locked winner.
    isThreadRunning.mockClear();
    readThreadActivity.mockClear();
    const refs = reader.readRefs([pr1.url.toUpperCase()]);
    expect(refs.get(pr1.url)).toEqual({
      backend: "codex",
      threadId: "t2",
      threadRef: "pwragent://thread/t2?backend=codex",
    });
    expect(isThreadRunning).not.toHaveBeenCalled();
    expect(readThreadActivity).not.toHaveBeenCalled();
    expect(reader.readOpenPrUrls({ backend: "codex", threadId: "missing" })).toEqual([]);
  });
});

describe("Factory IPC 30-channel x 9-sender authorization matrix", () => {
  type SenderRole =
    | "localMain"
    | "localFactory"
    | "remoteMainChannel"
    | "remoteFactoryChannel"
    | "remoteMainRegistry"
    | "remoteFactoryRegistry"
    | "subframe"
    | "missingFrame"
    | "auxResearch";

  type ChannelPolicy = "local_main_only" | "local_factory_only" | "local_main_or_factory";

  const windows: EventEmitter[] = [];
  const unregisterFederation: Array<() => void> = [];
  let nextWebContentsId = 9_000;

  function makeSender(
    kind: typeof WINDOW_KIND_MAIN | typeof WINDOW_KIND_FACTORY | typeof WINDOW_KIND_RESEARCH,
    options: { remoteChannel?: boolean; remoteRegistry?: boolean } = {},
  ) {
    const id = nextWebContentsId++;
    const mainFrame = {};
    const webContents = {
      id,
      mainFrame,
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    };
    const win = Object.assign(new EventEmitter(), { webContents });
    windows.push(win);
    registerWindowChannels(
      win as unknown as BrowserWindow,
      kind,
      [],
      options.remoteChannel ? REMOTE_TARGET : undefined,
    );
    if (options.remoteRegistry) {
      unregisterFederation.push(registerFederationWindowWebContents(id, REMOTE_TARGET));
    }
    return { sender: webContents, senderFrame: mainFrame };
  }

  function buildSenders(): Record<SenderRole, InvokeEvent> {
    const localMain = makeSender(WINDOW_KIND_MAIN);
    const localFactory = makeSender(WINDOW_KIND_FACTORY);
    return {
      localMain,
      localFactory,
      remoteMainChannel: makeSender(WINDOW_KIND_MAIN, { remoteChannel: true }),
      remoteFactoryChannel: makeSender(WINDOW_KIND_FACTORY, { remoteChannel: true }),
      remoteMainRegistry: makeSender(WINDOW_KIND_MAIN, { remoteRegistry: true }),
      remoteFactoryRegistry: makeSender(WINDOW_KIND_FACTORY, { remoteRegistry: true }),
      subframe: { sender: localFactory.sender, senderFrame: {} },
      missingFrame: { sender: localMain.sender, senderFrame: undefined },
      auxResearch: makeSender(WINDOW_KIND_RESEARCH),
    };
  }

  function isAllowed(policy: ChannelPolicy, role: SenderRole): boolean {
    if (policy === "local_main_only") return role === "localMain";
    if (policy === "local_factory_only") return role === "localFactory";
    return role === "localMain" || role === "localFactory";
  }

  const ownerMocks = {
    readFactoryProject: vi.fn(async () => ({ ok: "read" })),
    mergeFactoryPullRequest: vi.fn(async () => ({ ok: "merge" })),
    markFactoryPullRequestReady: vi.fn(async () => ({ ok: "ready" })),
    readFactoryProjectsBatch: vi.fn(async () => ({ ok: "batch" })),
    searchFactoryRemotePullRequests: vi.fn(async () => ({ ok: "remoteSearch" })),
    listFactoryQueueSnoozes: vi.fn(async () => [{ prNumber: 1 }]),
    snoozeFactoryPullRequest: vi.fn(async () => ({ ok: "snooze" })),
    unsnoozeFactoryPullRequest: vi.fn(async () => ({ removed: true })),
    listFactoryProjects: vi.fn(async () => [{ key: "directory:/repo" }]),
    readFactoryStageHistory: vi.fn(),
    readFactoryLocalItems: vi.fn(async () => []),
    advanceFactoryLocalStep: vi.fn(async () => ({ ok: "advance" })),
    approveFactoryLaunch: vi.fn(async () => ({ ok: true, action: "opened_pr", prNumber: 88, prUrl: "https://example.com/pull/88" })),
    runFactoryLaunchUxAction: vi.fn(async () => ({ ok: true, action: "restarted_baseline" })),
    factoryPublicationHandback: vi.fn(async () => ({ ok: true, action: "preview" })),
    openFactoryLocalPullRequest: vi.fn(async () => ({ ok: "openPr" })),
    controlFactoryThreadContinuation: vi.fn(async () => ({ ok: "continuation" })),
    listFactoryProjectSkills: vi.fn(async () => ({ skills: [] })),
    readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
    readFactoryPortfolios: vi.fn(async () => ({ groups: [] })),
    factoryProjectSetup: vi.fn(),
    saveFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
    readFactoryFederationPolicies: vi.fn(async () => ({ repositories: {} })),
    setFactoryPeerAutopilotMode: vi.fn(async () => ({ ok: true })),
    setFactoryRefineryHost: vi.fn(async () => ({ ok: true })),
  };
  const admissionCommand = vi.fn(async () => ({ ok: "admission" }));
  const landingCommand = vi.fn(async () => ({ ok: "landing" }));
  const autopilotCommand = vi.fn(async () => ({ ok: "autopilot" }));
  const deliveryLoopCommand = vi.fn(async () => ({ ok: "deliveryLoop" }));
  const fleetCommand = vi.fn(async () => ({ ok: true }));
  const readLinearScopeOptions = vi.fn(async () => ({ projects: [{ id: "aster-web", name: "Aster Web" }] }));
  const readAtlassianScopeOptions = vi.fn(async () => ({ projects: [{ key: "ACME", name: "Acme" }] }));

  const CHANNEL_SPECS: Array<{
    channel: string;
    policy: ChannelPolicy;
    payload?: unknown;
    spy: () => ReturnType<typeof vi.fn>;
  }> = [
    { channel: FACTORY_OPEN_WINDOW_CHANNEL, policy: "local_main_only", spy: () => ipcMocks.showFactory },
    { channel: FACTORY_ADMISSION_CHANNEL, policy: "local_main_only", payload: { action: "status" }, spy: () => admissionCommand },
    {
      channel: FACTORY_OPEN_SETTINGS_CHANNEL,
      policy: "local_factory_only",
      payload: { tracker: "linear", returnState: { projectKey: "directory:/repo", view: "backlog" } },
      spy: () => ipcMocks.openSettings,
    },
    { channel: FACTORY_READ_SETTINGS_RETURN_CHANNEL, policy: "local_main_only", spy: () => ipcMocks.settingsReturn.pending },
    { channel: FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, policy: "local_main_only", payload: false, spy: () => ipcMocks.settingsReturn.dismiss },
    { channel: FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, policy: "local_factory_only", spy: () => ipcMocks.settingsReturn.takeRestore },
    { channel: FACTORY_PROJECTS_CHANNEL, policy: "local_factory_only", spy: () => ownerMocks.listFactoryProjects },
    {
      channel: FACTORY_READ_STAGE_HISTORY_CHANNEL,
      policy: "local_factory_only",
      payload: "pwragent://thread/thr-1?backend=codex",
      spy: () => ownerMocks.readFactoryStageHistory,
    },
    {
      channel: FACTORY_OPEN_THREAD_CHANNEL,
      policy: "local_factory_only",
      payload: "pwragent://thread/thr-1?backend=codex",
      spy: () => ipcMocks.route,
    },
    { channel: FACTORY_AUTOPILOT_CHANNEL, policy: "local_main_or_factory", payload: { action: "snapshot" }, spy: () => autopilotCommand },
    { channel: FACTORY_DELIVERY_LOOP_CHANNEL, policy: "local_main_or_factory", payload: { action: "snapshot" }, spy: () => deliveryLoopCommand },
    { channel: FACTORY_FLEET_CHANNEL, policy: "local_main_or_factory", payload: { action: "read", repositoryKeys: [] }, spy: () => fleetCommand },
    { channel: FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL, policy: "local_main_or_factory", payload: "AST", spy: () => readLinearScopeOptions },
    { channel: FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL, policy: "local_main_or_factory", payload: "acme.atlassian.net", spy: () => readAtlassianScopeOptions },
    { channel: FACTORY_LANDING_CHANNEL, policy: "local_main_or_factory", payload: { action: "enqueue" }, spy: () => landingCommand },
    { channel: FACTORY_MERGE_PR_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.mergeFactoryPullRequest },
    { channel: FACTORY_READY_PR_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.markFactoryPullRequestReady },
    { channel: FACTORY_PROJECTS_BATCH_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.readFactoryProjectsBatch },
    {
      channel: FACTORY_REMOTE_PR_SEARCH_CHANNEL,
      policy: "local_main_or_factory",
      payload: {},
      spy: () => ownerMocks.searchFactoryRemotePullRequests,
    },
    { channel: FACTORY_SNOOZE_PR_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.snoozeFactoryPullRequest },
    { channel: FACTORY_UNSNOOZE_PR_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.unsnoozeFactoryPullRequest },
    { channel: FACTORY_READ_LOCAL_ITEMS_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.readFactoryLocalItems },
    { channel: FACTORY_ADVANCE_LOCAL_STEP_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.advanceFactoryLocalStep },
    { channel: FACTORY_LAUNCH_UX_ACTION_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.runFactoryLaunchUxAction },
    { channel: FACTORY_PUBLICATION_HANDBACK_CHANNEL, policy: "local_factory_only", payload: {}, spy: () => ownerMocks.factoryPublicationHandback },
    { channel: FACTORY_OPEN_LOCAL_PR_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.openFactoryLocalPullRequest },
    { channel: FACTORY_CONTROL_THREAD_CONTINUATION_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.controlFactoryThreadContinuation },
    { channel: FACTORY_LIST_PROJECT_SKILLS_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.listFactoryProjectSkills },
    { channel: FACTORY_PROJECT_SETUP_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.factoryProjectSetup },
    { channel: FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.saveFactoryWorkflowLibrary },
    { channel: FACTORY_READ_FEDERATION_POLICIES_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.readFactoryFederationPolicies },
    { channel: FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.setFactoryPeerAutopilotMode },
    { channel: FACTORY_SET_REFINERY_HOST_CHANNEL, policy: "local_main_or_factory", payload: {}, spy: () => ownerMocks.setFactoryRefineryHost },
    { channel: FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL, policy: "local_main_or_factory", spy: () => ownerMocks.readFactoryWorkflowLibrary },
    { channel: FACTORY_READ_PORTFOLIOS_CHANNEL, policy: "local_main_or_factory", spy: () => ownerMocks.readFactoryPortfolios },
    { channel: FACTORY_LIST_SNOOZES_CHANNEL, policy: "local_main_or_factory", spy: () => ownerMocks.listFactoryQueueSnoozes },
    { channel: FACTORY_PROJECT_READ_CHANNEL, policy: "local_main_or_factory", payload: { repository: "Aster" }, spy: () => ownerMocks.readFactoryProject },
  ];

  beforeEach(() => {
    resetFactoryCommandBus();
    registerFactoryIpcHandlers(
      ownerMocks as never,
      { command: admissionCommand } as never,
      landingCommand,
      autopilotCommand,
      deliveryLoopCommand,
      readLinearScopeOptions,
      readAtlassianScopeOptions,
      fleetCommand,
    );
  });

  afterEach(() => {
    for (const unreg of unregisterFederation.splice(0)) unreg();
    for (const win of windows.splice(0)) win.emit("closed");
    disposeFactoryIpcHandlers();
    resetFactoryCommandBus();
    vi.clearAllMocks();
  });

  it("sends exact publication approval only through the local operator route", async () => {
    const handler = ipcMocks.handlers.get(FACTORY_ADVANCE_LOCAL_STEP_CHANNEL)!;
    const request = {
      backend: "codex", threadId: "ordinary", projectKey: "directory:/repo", stepId: "open_pr",
      approval: { headOid: "head", baseOid: "base", policyKey: "policy" },
    };
    const senders = buildSenders();
    await expect(handler(senders.localFactory, request)).resolves.toEqual({
      ok: true, action: "opened_pr", prNumber: 88, prUrl: "https://example.com/pull/88",
    });
    expect(() => handler(senders.remoteFactoryRegistry, request)).toThrow("local operator");
    expect(() => handler(senders.localFactory, { ...request, instanceId: "peer" })).toThrow("owning machine");
    expect(ownerMocks.approveFactoryLaunch).toHaveBeenCalledExactlyOnceWith(request);
    expect(ownerMocks.advanceFactoryLocalStep).not.toHaveBeenCalled();

    const uxHandler = ipcMocks.handlers.get(FACTORY_LAUNCH_UX_ACTION_CHANNEL)!;
    expect(() => uxHandler(senders.remoteFactoryRegistry, {})).toThrow("local operator");
    expect(() => uxHandler(senders.localFactory, { instanceId: "peer" })).toThrow("owning machine");

    const handbackHandler = ipcMocks.handlers.get(FACTORY_PUBLICATION_HANDBACK_CHANNEL)!;
    expect(() => handbackHandler(senders.localMain, {})).toThrow("Factory window");
    expect(() => handbackHandler(senders.remoteFactoryRegistry, {})).toThrow("Factory window");
    expect(() => handbackHandler(senders.localFactory, { instanceId: "peer" })).toThrow("owning machine");
  });

  it("covers every registered Factory IPC handler with exact allow/deny enforcement across all 9 sender roles", async () => {
    // Every registered channel is audited, including the silent UI command result.
    expect(ipcMocks.handlers.size).toBe(CHANNEL_SPECS.length + 1);
    expect(ipcMocks.handlers.has(FACTORY_UI_COMMAND_RESULT_CHANNEL)).toBe(true);

    const senders = buildSenders();
    ipcMocks.primary.mockReturnValue(senders.localMain.sender);
    ipcMocks.route.mockReturnValue(senders.localMain.sender);

    for (const spec of CHANNEL_SPECS) {
      const handler = ipcMocks.handlers.get(spec.channel)!;
      const spy = spec.spy();
      spy.mockClear();

      let expectedAllowedCalls = 0;
      for (const [role, event] of Object.entries(senders) as Array<[SenderRole, InvokeEvent]>) {
        if (isAllowed(spec.policy, role)) {
          await handler(event, spec.payload);
          expectedAllowedCalls += 1;
          expect(spy, `${spec.channel} allowed ${role}`).toHaveBeenCalledTimes(expectedAllowedCalls);
        } else {
          expect(() => handler(event, spec.payload), `${spec.channel} denied ${role}`).toThrow();
          expect(spy, `${spec.channel} denied ${role} must not invoke handler`).toHaveBeenCalledTimes(expectedAllowedCalls);
        }
      }
      expect(expectedAllowedCalls).toBeGreaterThanOrEqual(1);
    }

    // Verify FACTORY_PROJECTS_CHANNEL passes includePinned=true.
    expect(ownerMocks.listFactoryProjects).toHaveBeenCalledWith(true);

    // Channel 22: FACTORY_UI_COMMAND_RESULT_CHANNEL ignores every sender except top-level localFactory.
    const uiResultHandler = ipcMocks.handlers.get(FACTORY_UI_COMMAND_RESULT_CHANNEL)!;
    const factoryWc = senders.localFactory.sender;
    const validResult = {
      requestId: "req-matrix-1",
      kind: "focus_item" as const,
      response: {
        ok: true as const,
        data: {
          actionSummary: "Focused PR #7",
          focus: { view: "factory" as const, factory: { mode: "board" as const, focusedPr: { number: 7 } } },
        },
      },
    };
    const pending = sendFactoryUiCommand(
      { kind: "focus_item", args: { prNumber: 7 } },
      { webContents: () => factoryWc as never, timeoutMs: 2_000, newRequestId: () => "req-matrix-1" },
    );
    await Promise.resolve();

    let settledEarly = false;
    void pending.then(() => { settledEarly = true; });
    for (const [role, event] of Object.entries(senders) as Array<[SenderRole, InvokeEvent]>) {
      if (role === "localFactory") continue;
      uiResultHandler(event, validResult);
    }
    // Drain microtask queue completely so any wrongful resolution by subframe (same sender.id) is observed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settledEarly).toBe(false);

    // Positive control: localFactory resolves the pending command.
    uiResultHandler(senders.localFactory, validResult);
    await expect(pending).resolves.toEqual(validResult.response);

    // disposeFactoryIpcHandlers removes all 22 channels.
    disposeFactoryIpcHandlers();
    expect(ipcMocks.handlers.size).toBe(0);
  });

  it("handles missing optional owner methods, oversized thread links, and federation-runtime lookup errors", async () => {
    registerFactoryIpcHandlers({
      readFactoryProject: ownerMocks.readFactoryProject as never,
      listFactoryProjects: ownerMocks.listFactoryProjects as never,
    });
    const senders = buildSenders();

    // Missing optional read channels return empty defaults.
    expect(ipcMocks.handlers.get(FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL)!(senders.localMain)).toEqual({
      workflows: [],
      snippets: [],
      assignments: {},
    });
    expect(ipcMocks.handlers.get(FACTORY_LIST_SNOOZES_CHANNEL)!(senders.localMain)).toEqual([]);
    expect(ipcMocks.handlers.get(FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL)!(senders.localMain)).toEqual({});
    expect(ipcMocks.handlers.get(FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL)!(senders.localMain)).toEqual({});

    // Missing optional mutation/service handlers throw active-owner errors.
    for (const channel of [
      FACTORY_ADMISSION_CHANNEL,
      FACTORY_AUTOPILOT_CHANNEL,
      FACTORY_DELIVERY_LOOP_CHANNEL,
      FACTORY_LANDING_CHANNEL,
      FACTORY_MERGE_PR_CHANNEL,
      FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL,
    ]) {
      expect(() => ipcMocks.handlers.get(channel)!(senders.localMain, {}), channel).toThrow("active owner");
    }

    // Oversized thread link (>1024 chars) is rejected; exact 1024-char limit is accepted.
    const prefix = "pwragent://thread/thr-1?backend=codex&pad=";
    const exact1024 = `${prefix}${"a".repeat(1024 - prefix.length)}`;
    expect(exact1024.length).toBe(1024);
    const oversized = `${prefix}${"a".repeat(1025 - prefix.length)}`;
    expect(oversized.length).toBe(1025);
    expect(() => ipcMocks.handlers.get(FACTORY_OPEN_THREAD_CHANNEL)!(senders.localFactory, oversized))
      .toThrow("valid PwrAgent thread link");

    ipcMocks.primary.mockReturnValue(senders.localMain.sender);
    ipcMocks.route.mockReturnValue(senders.localMain.sender);
    ipcMocks.handlers.get(FACTORY_OPEN_THREAD_CHANNEL)!(senders.localFactory, exact1024);
    expect(ipcMocks.route).toHaveBeenCalledTimes(1);

    // If localFederationInstanceId throws, remote instanceId still routes safely.
    ipcMocks.localInstanceId.mockImplementationOnce(() => {
      throw new Error("not initialized");
    });
    ipcMocks.handlers.get(FACTORY_OPEN_THREAD_CHANNEL)!(
      senders.localFactory,
      "pwragent://thread/thr-1?backend=codex&instanceId=peer-x",
    );
    expect(ipcMocks.route).toHaveBeenCalledWith(
      {
        backend: "codex",
        threadId: "thr-1",
        federationTarget: { scope: "remote", instanceId: "peer-x" },
      },
      { preferWebContents: senders.localMain.sender, requirePreferred: true },
    );
  });
});

describe("Factory Federation peer validator & fail-closed remapping matrix", () => {
  const RECURSIVE_BAD_INPUTS: unknown[] = [
    null,
    undefined,
    "string",
    42,
    [],
    { federationTarget: { scope: "remote", instanceId: "peer-2" } },
    { instanceId: "peer-2" },
  ];

  it("enforces fail-closed validation on validateFactoryPeerLocalItemsRequest", () => {
    for (const bad of RECURSIVE_BAD_INPUTS) {
      expect(() => validateFactoryPeerLocalItemsRequest(bad)).toThrow();
    }
    expect(() => validateFactoryPeerLocalItemsRequest({ repositoryKeys: "not-array" })).toThrow("array");
    expect(() => validateFactoryPeerLocalItemsRequest({ repositoryKeys: [123] })).toThrow("string");
    expect(() => validateFactoryPeerLocalItemsRequest({
      repositoryKeys: Array.from({ length: 101 }, (_, i) => `github.com/org/repo-${i}`),
    })).toThrow("maximum length (100)");

    // Explicit undefined recursive fields are permitted (only defined values are rejected).
    expect(validateFactoryPeerLocalItemsRequest({
      federationTarget: undefined,
      instanceId: undefined,
      repositoryKeys: [],
    })).toEqual({ repositoryKeys: [] });

    // Exact 100 boundary succeeds and normalizes + deduplicates + drops unparseable keys.
    const exactly100 = Array.from({ length: 100 }, (_, i) => `https://github.com/Org/Repo-${i}.git`);
    expect(validateFactoryPeerLocalItemsRequest({ repositoryKeys: exactly100 }).repositoryKeys).toHaveLength(100);
    expect(validateFactoryPeerLocalItemsRequest({
      repositoryKeys: [
        "https://github.com/PwrDrvr/PwrAgent.git",
        "git@github.com:pwrdrvr/pwragent",
        "not-a-repo",
      ],
    })).toEqual({ repositoryKeys: ["github.com/pwrdrvr/pwragent"] });
  });

  it("enforces fail-closed validation on validateFactoryPeerPrStatesRequest", () => {
    const validBase = {
      repository: { host: "github.com", owner: "pwrdrvr", name: "PwrAgent" },
      pullRequests: [{ number: 1, headOid: "abcdef1", baseOid: "0123456789abcdef".repeat(4) }],
    };

    expect(validateFactoryPeerPrStatesRequest(validBase)).toEqual(validBase);

    for (const bad of [
      ...RECURSIVE_BAD_INPUTS,
      { ...validBase, repository: null },
      { ...validBase, repository: [] },
      { ...validBase, repository: { host: "gitlab.com", owner: "a", name: "b" } },
      { ...validBase, repository: { host: "github.com", owner: "", name: "b" } },
      { ...validBase, repository: { host: "github.com", owner: "a", name: "   " } },
      { ...validBase, repository: { host: "github.com", owner: "a/b", name: "c" } },
      { ...validBase, repository: { host: "github.com", owner: "a", name: "b/c" } },
      { ...validBase, repository: { host: "github.com", owner: "a".repeat(121), name: "b" } },
      { ...validBase, repository: { host: "github.com", owner: "a", name: "b".repeat(121) } },
      { ...validBase, pullRequests: "not-array" },
      { ...validBase, pullRequests: Array.from({ length: FACTORY_PROJECT_PAGE_LIMIT + 1 }, (_, i) => ({ number: i + 1 })) },
      { ...validBase, pullRequests: [null] },
      { ...validBase, pullRequests: [[]] },
      { ...validBase, pullRequests: [{ number: 0 }] },
      { ...validBase, pullRequests: [{ number: -5 }] },
      { ...validBase, pullRequests: [{ number: 1.5 }] },
      { ...validBase, pullRequests: [{ number: Number.NaN }] },
      { ...validBase, pullRequests: [{ number: "1" }] },
      { ...validBase, pullRequests: [{ number: 1, headOid: "abc123" }] }, // 6 hex < 7
      { ...validBase, pullRequests: [{ number: 1, headOid: "a".repeat(65) }] }, // > 64
      { ...validBase, pullRequests: [{ number: 1, headOid: "zzzzzzz" }] }, // non-hex
      { ...validBase, pullRequests: [{ number: 1, baseOid: "123456" }] }, // 6 hex < 7
      { ...validBase, pullRequests: [{ number: 1, baseOid: "ggggggg" }] },
      { ...validBase, pullRequests: [{ number: 1, headOid: 123 }] },
    ]) {
      expect(() => validateFactoryPeerPrStatesRequest(bad)).toThrow();
    }

    // Exact FACTORY_PROJECT_PAGE_LIMIT boundary passes; duplicate PR numbers are deduped; blank optional OIDs are omitted.
    const exactLimit = validateFactoryPeerPrStatesRequest({
      repository: { host: "github.com", owner: "pwrdrvr", name: "PwrAgent" },
      pullRequests: Array.from({ length: FACTORY_PROJECT_PAGE_LIMIT }, (_, i) => ({ number: i + 1 })),
    });
    expect(exactLimit.pullRequests).toHaveLength(FACTORY_PROJECT_PAGE_LIMIT);

    const deduped = validateFactoryPeerPrStatesRequest({
      repository: { host: "github.com", owner: " pwrdrvr ", name: " PwrAgent " },
      pullRequests: [
        { number: 42, headOid: "   ", baseOid: undefined },
        { number: 42, headOid: "abcdef1" },
      ],
    });
    expect(deduped).toEqual({
      repository: { host: "github.com", owner: "pwrdrvr", name: "PwrAgent" },
      pullRequests: [{ number: 42 }],
    });
  });

  it("enforces all override kinds, backend kinds, and field length bounds on remote step/PR validators", () => {
    const validOverrides: FactoryAdvanceLocalStepOverrideKind[] = [
      "open_pr_now",
      "skip",
      "continue_gate",
      "continue_without_fixing",
      "abort_rebase",
      "hold",
      "release_hold",
      "commit_only",
    ];
    for (const override of validOverrides) {
      const parsed = validateFactoryRemoteAdvanceStepRequest({
        projectKey: "directory:/repo",
        backend: "codex",
        threadId: "thr-1",
        stepId: "step-1",
        override,
        commitMessage: "feat: msg",
        branchName: "feat/x",
        draft: true,
        ownerProjectKey: "directory:/owner/repo",
      });
      expect(parsed).toEqual({
        projectKey: "directory:/repo",
        backend: "codex",
        threadId: "thr-1",
        stepId: "step-1",
        override,
        commitMessage: "feat: msg",
        branchName: "feat/x",
        draft: true,
        ownerProjectKey: "directory:/owner/repo",
      });
    }
    // Minimal advance request omits optional fields cleanly.
    expect(validateFactoryRemoteAdvanceStepRequest({
      projectKey: "directory:/repo",
      backend: "codex",
      threadId: "thr-1",
      stepId: "step-1",
    })).toEqual({
      projectKey: "directory:/repo",
      backend: "codex",
      threadId: "thr-1",
      stepId: "step-1",
    });

    const baseAdvance = {
      projectKey: "directory:/repo",
      backend: "codex",
      threadId: "thr-1",
      stepId: "step-1",
    };
    for (const bad of [
      ...RECURSIVE_BAD_INPUTS,
      { ...baseAdvance, projectKey: "" },
      { ...baseAdvance, projectKey: "a".repeat(1025) },
      { ...baseAdvance, backend: "unknown-backend" },
      { ...baseAdvance, backend: 123 },
      { ...baseAdvance, threadId: "" },
      { ...baseAdvance, threadId: "a".repeat(257) },
      { ...baseAdvance, stepId: "" },
      { ...baseAdvance, stepId: "a".repeat(129) },
      { ...baseAdvance, override: "force_merge" },
      { ...baseAdvance, override: 42 },
      { ...baseAdvance, commitMessage: "a".repeat(4097) },
      { ...baseAdvance, branchName: "a".repeat(256) },
      { ...baseAdvance, ownerProjectKey: "a".repeat(1025) },
      { ...baseAdvance, draft: "true" },
    ]) {
      expect(() => validateFactoryRemoteAdvanceStepRequest(bad)).toThrow();
    }

    const baseOpen = {
      projectKey: "directory:/repo",
      backend: "claude",
      threadId: "thr-1",
    };
    expect(validateFactoryRemoteOpenPrRequest({
      ...baseOpen,
      draft: false,
      ignoreBehindBase: true,
      title: "Title",
      body: "Body",
      branchName: "feat/open",
      ownerProjectKey: "directory:/owner/repo",
    })).toEqual({
      ...baseOpen,
      draft: false,
      ignoreBehindBase: true,
      title: "Title",
      body: "Body",
      branchName: "feat/open",
      ownerProjectKey: "directory:/owner/repo",
    });

    for (const bad of [
      ...RECURSIVE_BAD_INPUTS,
      { ...baseOpen, projectKey: "a".repeat(1025) },
      { ...baseOpen, backend: "bogus" },
      { ...baseOpen, threadId: "a".repeat(257) },
      { ...baseOpen, draft: 1 },
      { ...baseOpen, ignoreBehindBase: "yes" },
      { ...baseOpen, title: "a".repeat(301) },
      { ...baseOpen, body: "a".repeat(32_769) },
      { ...baseOpen, branchName: "a".repeat(256) },
      { ...baseOpen, ownerProjectKey: "a".repeat(1025) },
    ]) {
      expect(() => validateFactoryRemoteOpenPrRequest(bad)).toThrow();
    }
  });

  it("drops malformed/unmatched/duplicate peer local items, enforces cap, and clears running offline", () => {
    // Non-directory projects and empty requestedRepoKeys never match.
    expect(matchOwnerProjectsByRepositoryKeys(
      [
        { key: "workspace:not-a-directory", repositoryKey: "github.com/pwrdrvr/pwragent" },
        { key: "directory:/a", repositoryKey: "github.com/pwrdrvr/pwragent" },
      ],
      [],
    ).size).toBe(0);
    expect([...matchOwnerProjectsByRepositoryKeys(
      [
        { key: "workspace:not-a-directory", repositoryKey: "github.com/pwrdrvr/pwragent" },
        { key: "directory:/a", repositoryKeys: ["https://github.com/PwrDrvr/PwrAgent.git"] },
      ],
      ["github.com/pwrdrvr/pwragent"],
    ).entries()]).toEqual([["directory:/a", "github.com/pwrdrvr/pwragent"]]);

    const viewerProjectsByRepoKey = new Map([
      ["github.com/pwrdrvr/pwragent", { projectKey: "directory:/viewer/PwrAgnt", projectLabel: "Viewer PwrAgnt" }],
    ]);

    const remapped = remapPeerLocalItemsForViewer({
      items: [
        null as unknown as FactoryLocalItem,
        undefined as unknown as FactoryLocalItem,
        "bad-item" as unknown as FactoryLocalItem,
        42 as unknown as FactoryLocalItem,
        [] as unknown as FactoryLocalItem,
        makeLocalItem({ threadId: "valid-1", ownerProjectKey: undefined, projectKey: "directory:/owner/fallback" }),
        makeLocalItem({ threadId: "valid-1" }), // duplicate key -> dropped
        makeLocalItem({ backend: "invalid-backend" as never, threadId: "bad-backend" }),
        makeLocalItem({ threadId: "   " }),
        makeLocalItem({ threadId: "bad-repo", repositoryKey: "not-a-repo" }),
        makeLocalItem({ threadId: "unmatched-repo", repositoryKey: "github.com/other/repo" }),
      ],
      instanceId: "peer-1",
      instanceLabel: "Peer 1",
      peerStatus: "disconnected",
      viewerProjectsByRepoKey,
    });

    expect(remapped).toHaveLength(1);
    expect(remapped[0]).toMatchObject({
      key: "thread:peer-1:codex:valid-1",
      projectKey: "directory:/viewer/PwrAgnt",
      projectLabel: "Viewer PwrAgnt",
      ownerProjectKey: "directory:/owner/fallback",
      agentRunning: false, // disconnected clears live running state
      threadRef: "pwragent://thread/valid-1?backend=codex&instanceId=peer-1",
      peer: { instanceId: "peer-1", instanceLabel: "Peer 1", status: "disconnected" },
    });

    // Connected peer strictly coerces non-boolean agentRunning values to false.
    const truthyRunning = remapPeerLocalItemsForViewer({
      items: [makeLocalItem({ threadId: "non-bool-running", agentRunning: "yes" as unknown as boolean })],
      instanceId: "peer-1",
      instanceLabel: "Peer 1",
      peerStatus: "connected",
      viewerProjectsByRepoKey,
    });
    expect(truthyRunning).toHaveLength(1);
    expect(truthyRunning[0]?.agentRunning).toBe(false);

    // Cap enforcement at FACTORY_PEER_LOCAL_ITEMS_LIMIT.
    const overCap = Array.from({ length: FACTORY_PEER_LOCAL_ITEMS_LIMIT + 5 }, (_, i) =>
      makeLocalItem({ threadId: `thr-${i}` }),
    );
    const capped = remapPeerLocalItemsForViewer({
      items: overCap,
      instanceId: "peer-1",
      instanceLabel: "Peer 1",
      peerStatus: "connected",
      viewerProjectsByRepoKey,
    });
    expect(capped).toHaveLength(FACTORY_PEER_LOCAL_ITEMS_LIMIT);
    expect(capped[0]?.agentRunning).toBe(true);
  });

  it("recomputes authoritative peer PR state across connected vs offline statuses and earliest snoozedUntil", () => {
    const baseState: FactoryLocalPullRequestState = {
      threads: [
        {
          threadRef: "pwragent://thread/t1?backend=codex&instanceId=spoofed&profile=evil",
          running: false,
          snoozed: true,
          snoozedUntil: 5_000,
          settled: false,
          instanceId: "spoofed",
          instanceLabel: "Spoof",
          peerStatus: "connected",
        },
        {
          threadRef: "pwragent://thread/t2?backend=claude",
          running: false,
          snoozed: true,
          snoozedUntil: 2_000,
          settled: false,
        },
        {
          threadRef: "pwragent://thread/t3?backend=codex",
          running: false,
          snoozed: true,
          snoozedUntil: 1_000,
          settled: true, // settled clears snoozed
        },
      ],
      agentRunning: true, // peer claimed running, but no thread or review is running
      snoozed: false,
      settled: true,
      managedReview: "settled",
    };

    const stampedConnected = stampPeerPrStateForViewer(baseState, {
      instanceId: "peer-real",
      instanceLabel: "Real Peer",
      peerStatus: "connected",
    });
    expect(stampedConnected.agentRunning).toBe(false);
    expect(stampedConnected.settled).toBe(false);
    expect(stampedConnected.snoozed).toBe(true);
    expect(stampedConnected.snoozedUntil).toBe(2_000); // earliest non-settled snoozed thread
    expect(stampedConnected.managedReview).toBe("settled");
    expect(stampedConnected.threads[0]?.threadRef).toBe("pwragent://thread/t1?backend=codex&instanceId=peer-real");
    expect(stampedConnected.threads[2]?.snoozed).toBe(false);
    expect(stampedConnected.threads[2]?.snoozedUntil).toBeUndefined();

    // Offline peer preserves non-running managedReview ("settled" / "open_findings") while clearing "running".
    const offlineSettled = stampPeerPrStateForViewer(
      { ...baseState, managedReview: "settled" },
      { instanceId: "peer-real", instanceLabel: "Real Peer", peerStatus: "disconnected" },
    );
    expect(offlineSettled.managedReview).toBe("settled");

    // Online peer: agentRunning is true when ANY thread is running OR managedReview === "running".
    const oneRunningThread = stampPeerPrStateForViewer(
      {
        threads: [
          { threadRef: "pwragent://thread/t1?backend=codex", running: true, snoozed: false, settled: false },
          { threadRef: "pwragent://thread/t2?backend=codex", running: false, snoozed: true, snoozedUntil: 4_000, settled: false },
        ],
        agentRunning: false,
        snoozed: true,
        settled: false,
      },
      { instanceId: "peer-real", instanceLabel: "Real Peer", peerStatus: "connected" },
    );
    expect(oneRunningThread).toMatchObject({ agentRunning: true, snoozed: false, settled: false, snoozedUntil: undefined });

    const reviewRunningOnly = stampPeerPrStateForViewer(
      {
        threads: [{ threadRef: "pwragent://thread/t1?backend=codex", running: false, snoozed: false, settled: true }],
        agentRunning: false,
        snoozed: false,
        settled: true,
        managedReview: "running",
      },
      { instanceId: "peer-real", instanceLabel: "Real Peer", peerStatus: "connected" },
    );
    expect(reviewRunningOnly).toMatchObject({ agentRunning: true, settled: false, snoozed: false, managedReview: "running" });

    // Empty threads -> settled: false, snoozed: false, agentRunning: false.
    const emptyThreads = stampPeerPrStateForViewer(
      { threads: [], agentRunning: false, snoozed: true, settled: true },
      { instanceId: "peer-real", instanceLabel: "Real Peer", peerStatus: "connected" },
    );
    expect(emptyThreads).toMatchObject({ agentRunning: false, settled: false, snoozed: false, snoozedUntil: undefined });

    // Mixed snoozed + active unsnoozed -> snoozed: false, snoozedUntil: undefined.
    const mixedSnoozedActive = stampPeerPrStateForViewer(
      {
        threads: [
          { threadRef: "pwragent://thread/t1?backend=codex", running: false, snoozed: true, snoozedUntil: 3_000, settled: false },
          { threadRef: "pwragent://thread/t2?backend=codex", running: false, snoozed: false, settled: false },
        ],
        agentRunning: false,
        snoozed: true,
        settled: false,
      },
      { instanceId: "peer-real", instanceLabel: "Real Peer", peerStatus: "connected" },
    );
    expect(mixedSnoozedActive).toMatchObject({ agentRunning: false, settled: false, snoozed: false, snoozedUntil: undefined });

    // Snoozed thread without snoozedUntil + snoozed thread with snoozedUntil picks the defined timestamp.
    const partialSnoozeUntil = stampPeerPrStateForViewer(
      {
        threads: [
          { threadRef: "pwragent://thread/t1?backend=codex", running: false, snoozed: true, settled: false },
          { threadRef: "pwragent://thread/t2?backend=codex", running: false, snoozed: true, snoozedUntil: 7_500, settled: false },
        ],
        agentRunning: false,
        snoozed: false,
        settled: false,
      },
      { instanceId: "peer-real", instanceLabel: "Real Peer", peerStatus: "connected" },
    );
    expect(partialSnoozeUntil).toMatchObject({ snoozed: true, snoozedUntil: 7_500, settled: false });

    // All settled -> settled: true, snoozed: false, snoozedUntil: undefined.
    const allSettled = stampPeerPrStateForViewer(
      {
        threads: [{ threadRef: "pwragent://thread/t1?backend=codex", running: false, snoozed: false, settled: true }],
        agentRunning: false,
        snoozed: true,
        settled: false,
      },
      { instanceId: "peer-real", instanceLabel: "Real Peer" },
    );
    expect(allSettled).toMatchObject({ agentRunning: false, settled: true, snoozed: false, snoozedUntil: undefined });
  });
});
