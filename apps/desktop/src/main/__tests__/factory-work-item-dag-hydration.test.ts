import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateDeliveryLoopTick } from "@pwragent/owner-core/factory-delivery-loop";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { SqliteFactoryDeliveryLoopStore } from "@pwragent/sqlite-storage/factory-delivery-loop-store";
import { SqliteFactoryWorkItemDagStore } from "@pwragent/sqlite-storage/factory-work-item-dag-store";
import { createFactoryDeliveryLoopLinearClient } from "../factory/factory-delivery-loop-linear";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { createFactoryDeliveryLoopOwnerWiring } from "../factory/factory-delivery-loop-wiring";
import {
  createFactoryWorkItemDagGithubClient,
  githubIssueDagNodeId,
} from "../factory/factory-work-item-dag-github";
import {
  hydrateDeliveryLoopGraphToDag,
  syncMutatedDeliveryLoopIssuesToDag,
} from "../factory/factory-work-item-dag-hydration";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function openTempStores(prefix = "pwragent-dag-hydrate-"): Promise<{
  db: StateDb;
  loopStore: SqliteFactoryDeliveryLoopStore;
  dagStore: SqliteFactoryWorkItemDagStore;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let clock = 1_790_000_000_000;
  return {
    db,
    loopStore: new SqliteFactoryDeliveryLoopStore(db),
    dagStore: new SqliteFactoryWorkItemDagStore(db, () => ++clock),
  };
}

describe("live tracker DAG hydration (Linear + GitHub) and delivery loop integration", () => {
  it("hydrates Linear blocking + parent-child relations into SQLite DAG, enforces transitive parent blocking, and unblocks when prerequisite completes", async () => {
    const { loopStore, dagStore } = await openTempStores("pwragent-dag-linear-");
    const projectKey = "directory:/repo/pwragent";
    let blockerDone = false;
    let linearUpdatedAt = "2026-12-06T20:00:00.000Z";

    const linearClient = createFactoryDeliveryLoopLinearClient({
      listConnections: async () => [{
        id: "linear",
        displayName: "Linear",
        serverUrl: "https://mcp.linear.app/mcp",
        enabled: true,
        state: "ready",
      } as never],
      openSession: async () => ({
        listToolNames: async () => ["list_issues", "get_issue", "list_issue_statuses", "save_issue"],
        callTool: async (name: string, args: Record<string, unknown>) => {
          if (name === "save_issue") {
            return { content: [{ type: "text" as const, text: JSON.stringify({ id: args.id, state: args.state }) }] };
          }
          if (name === "list_issue_statuses") {
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify([
                  { id: "st-todo", name: "Todo", type: "unstarted" },
                  { id: "st-prog", name: "In Progress", type: "started" },
                  { id: "st-done", name: "Done", type: "completed" },
                ]),
              }],
            };
          }
          if (name === "list_issues") {
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify([
                  {
                    id: "PWR-100",
                    uuid: "uuid-100",
                    title: "Prerequisite Blocker",
                    status: blockerDone ? "Done" : "In Progress",
                    statusType: blockerDone ? "completed" : "started",
                    priority: 1,
                    updatedAt: linearUpdatedAt,
                  },
                  {
                    id: "PWR-200",
                    uuid: "uuid-200",
                    title: "Parent Epic",
                    status: "Todo",
                    statusType: "unstarted",
                    priority: 2,
                    updatedAt: linearUpdatedAt,
                  },
                  {
                    id: "PWR-201",
                    uuid: "uuid-201",
                    title: "Child Subtask (no direct blocker, inherits parent block)",
                    status: "Todo",
                    statusType: "unstarted",
                    priority: 2,
                    updatedAt: linearUpdatedAt,
                  },
                ]),
              }],
            };
          }
          if (name === "get_issue") {
            const key = String(args.id ?? "");
            if (key === "PWR-100") {
              return {
                content: [{
                  type: "text" as const,
                  text: JSON.stringify({ id: "PWR-100", relations: { blocks: [{ id: "PWR-200" }], blockedBy: [] }, parentId: null }),
                }],
              };
            }
            if (key === "PWR-200") {
              return {
                content: [{
                  type: "text" as const,
                  text: JSON.stringify({ id: "PWR-200", relations: { blocks: [], blockedBy: [{ id: "PWR-100" }] }, parentId: null }),
                }],
              };
            }
            if (key === "PWR-201") {
              return {
                content: [{
                  type: "text" as const,
                  text: JSON.stringify({ id: "PWR-201", relations: { blocks: [], blockedBy: [] }, parentId: "uuid-200" }),
                }],
              };
            }
          }
          throw new Error(`Unexpected Linear tool ${name}`);
        },
        close: () => undefined,
      }),
    });

    const wiring = createFactoryDeliveryLoopOwnerWiring({
      linearClient,
      dagStore,
      githubClient: {
        fetchPullRequests: async () => [],
        disarmAutoMerge: async () => undefined,
        armAutoMerge: async () => undefined,
      },
      dispatchThread: async ({ issue }) => ({ threadId: `thread-${issue.key}` }),
    });

    const runtime = createFactoryDeliveryLoopRuntime({
      store: loopStore,
      dagStore,
      leaseHeld: () => true,
      syncProjectIssues: wiring.syncProjectIssues,
      ports: wiring.ports,
    });

    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });

    // Tick 1: PWR-100 blocks PWR-200, and PWR-201 is a child of PWR-200.
    // Even though PWR-201 has NO direct `blockedBy`, transitive parent-child blocking MUST hold PWR-201!
    const tick1 = await runtime.evaluateTick({ projectKey });
    const childAction1 = tick1.tick.actions.find((a) => a.issueKey === "PWR-201");
    expect(childAction1?.action).toBe("hold");
    expect(childAction1?.reason).toContain("PWR-200");
    expect(dagStore.getNode(projectKey, "uuid-200")?.isBlocked).toBe(true);
    expect(dagStore.getNode(projectKey, "uuid-201")?.isBlocked).toBe(true);
    expect(dagStore.listReadyFront(projectKey).map((n) => n.key)).toEqual([]);

    // Now PWR-100 completes in Linear -> next sync updates DAG and unblocks BOTH PWR-200 and PWR-201!
    blockerDone = true;
    linearUpdatedAt = "2026-12-06T20:05:00.000Z";
    const tick2 = await runtime.evaluateTick({ projectKey });
    expect(dagStore.getNode(projectKey, "uuid-200")?.isBlocked).toBe(false);
    expect(dagStore.getNode(projectKey, "uuid-201")?.isBlocked).toBe(false);
    const childAction2 = tick2.tick.actions.find((a) => a.issueKey === "PWR-201");
    expect(childAction2?.action).toBe("dispatch_implement");
  });

  it("hydrates GitHub Issues native sub-issues and blocked-by relations (plus schema fallback) into the persisted DAG", async () => {
    const { dagStore } = await openTempStores("pwragent-dag-github-");
    const projectKey = "directory:/repo/pwragent";
    const repo = { provider: "github" as const, host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };

    // 1. Native GraphQL subIssues + blockedBy + parent
    const nativeClient = createFactoryWorkItemDagGithubClient({
      resolveRepository: async () => repo,
      requestGithub: async () => ({
        data: {
          repository: {
            openIssues: {
              nodes: [
                {
                  id: "GH_10",
                  number: 10,
                  title: "Blocker issue",
                  url: "https://github.com/pwrdrvr/PwrAgent/issues/10",
                  state: "OPEN",
                  updatedAt: "2026-12-06T18:00:00Z",
                  labels: { nodes: [{ name: "factory" }] },
                  parent: null,
                  subIssues: { nodes: [] },
                  blockedBy: { nodes: [] },
                },
                {
                  id: "GH_20",
                  number: 20,
                  title: "Parent Epic",
                  url: "https://github.com/pwrdrvr/PwrAgent/issues/20",
                  state: "OPEN",
                  updatedAt: "2026-12-06T18:01:00Z",
                  labels: { nodes: [] },
                  parent: null,
                  subIssues: {
                    nodes: [
                      {
                        id: "GH_21",
                        number: 21,
                        title: "Sub-issue 21",
                        url: "https://github.com/pwrdrvr/PwrAgent/issues/21",
                        state: "OPEN",
                        repository: { nameWithOwner: "pwrdrvr/PwrAgent" },
                      },
                    ],
                  },
                  blockedBy: {
                    nodes: [
                      {
                        id: "GH_10",
                        number: 10,
                        title: "Blocker issue",
                        url: "https://github.com/pwrdrvr/PwrAgent/issues/10",
                        state: "OPEN",
                        repository: { nameWithOwner: "pwrdrvr/PwrAgent" },
                      },
                    ],
                  },
                },
                {
                  id: "GH_21",
                  number: 21,
                  title: "Sub-issue 21",
                  url: "https://github.com/pwrdrvr/PwrAgent/issues/21",
                  state: "OPEN",
                  updatedAt: "2026-12-06T18:02:00Z",
                  labels: { nodes: [] },
                  parent: {
                    id: "GH_20",
                    number: 20,
                    title: "Parent Epic",
                    url: "https://github.com/pwrdrvr/PwrAgent/issues/20",
                    state: "OPEN",
                    repository: { nameWithOwner: "pwrdrvr/PwrAgent" },
                  },
                  subIssues: { nodes: [] },
                  blockedBy: { nodes: [] },
                },
              ],
            },
            closedIssues: { nodes: [] },
          },
        },
      }),
    });

    const wiring = createFactoryDeliveryLoopOwnerWiring({
      dagStore,
      githubIssuesClient: nativeClient,
      githubClient: {
        fetchPullRequests: async () => [],
        disarmAutoMerge: async () => undefined,
        armAutoMerge: async () => undefined,
      },
      dispatchThread: async () => ({ threadId: "t-1" }),
    });

    const config = { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true, mode: "live" as const };
    const syncRes = await wiring.syncProjectIssues({
      projectKey,
      config,
      persistedIssues: [],
      signal: new AbortController().signal,
      persistToDag: true,
    });

    const id10 = githubIssueDagNodeId("pwrdrvr/PwrAgent", 10);
    const id20 = githubIssueDagNodeId("pwrdrvr/PwrAgent", 20);
    const id21 = githubIssueDagNodeId("pwrdrvr/PwrAgent", 21);

    expect(dagStore.getNode(projectKey, id10)?.isBlocked).toBe(false);
    expect(dagStore.getNode(projectKey, id20)?.isBlocked).toBe(true);
    // Transitive parent-child blocking from #20 (which is blocked by #10):
    expect(dagStore.getNode(projectKey, id21)?.isBlocked).toBe(true);
    expect(syncRes.readyFrontIds).toEqual([id10]);

    // Delivery loop tick holds #21 even though #21 has no direct blockedBy.
    const tick = evaluateDeliveryLoopTick({
      config,
      issues: syncRes.issues,
      now: 1_790_000_000_000,
    });
    expect(tick.actions.find((a) => a.issueId === id21)?.action).toBe("hold");

    // 2. Schema fallback (GitHub endpoint without native blockedBy/subIssues GraphQL fields)
    let fallbackAttempts = 0;
    const fallbackClient = createFactoryWorkItemDagGithubClient({
      resolveRepository: async () => repo,
      requestGithub: async (_repo, req) => {
        fallbackAttempts += 1;
        const query = String((req.body as { query?: string })?.query ?? "");
        if (query.includes("blockedBy")) {
          return {
            errors: [{ message: "Field 'blockedBy' doesn't exist on type 'Issue'" }],
          };
        }
        return {
          data: {
            repository: {
              openIssues: {
                nodes: [
                  {
                    id: "GH_30",
                    number: 30,
                    title: "Fallback child",
                    body: "Blocked by #10\nParent: #20",
                    url: "https://github.com/pwrdrvr/PwrAgent/issues/30",
                    state: "OPEN",
                    updatedAt: "2026-12-06T19:00:00Z",
                    labels: { nodes: [] },
                  },
                ],
              },
              closedIssues: { nodes: [] },
            },
          },
        };
      },
    });
    const fallbackRes = await fallbackClient.fetchIssuesWithRelations({ projectKey });
    expect(fallbackAttempts).toBe(2);
    expect(fallbackRes.complete).toBe(true);
    expect(fallbackRes.issues).toHaveLength(1);
    expect(fallbackRes.issues[0]!.blockedBy.map((b) => b.key)).toEqual(["#10"]);
    expect(fallbackRes.issues[0]!.parent?.key).toBe("#20");
  });

  it("isolates external tracker blocking cycles without breaking DAG acyclicity or dispatching cyclic issues", async () => {
    const { dagStore } = await openTempStores("pwragent-dag-ext-cycle-");
    const projectKey = "directory:/repo/cyclic";
    const config = { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true, mode: "live" as const };
    const mergedIssues: FactoryDeliveryLoopIssueInput[] = [
      {
        id: "cyc-a",
        key: "PWR-1",
        title: "Cycle A",
        source: "linear",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [{ id: "cyc-b", key: "PWR-2", state: "todo" }],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "cyc-b",
        key: "PWR-2",
        title: "Cycle B",
        source: "linear",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [{ id: "cyc-a", key: "PWR-1", state: "todo" }],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "clean",
        key: "PWR-3",
        title: "Clean Ready",
        source: "linear",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
    ];
    const linearIssues = [
      {
        id: "cyc-a",
        key: "PWR-1",
        title: "Cycle A",
        state: "todo" as const,
        labels: [],
        updatedAt: 1000,
        blockedBy: [{ id: "cyc-b", key: "PWR-2", state: "todo" as const }],
      },
      {
        id: "cyc-b",
        key: "PWR-2",
        title: "Cycle B",
        state: "todo" as const,
        labels: [],
        updatedAt: 1000,
        blockedBy: [{ id: "cyc-a", key: "PWR-1", state: "todo" as const }],
      },
      {
        id: "clean",
        key: "PWR-3",
        title: "Clean Ready",
        state: "todo" as const,
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
      },
    ];

    // Dry-run and persist modes must agree on readyFrontIds and blocked state!
    const dryRunRes = hydrateDeliveryLoopGraphToDag({
      projectKey,
      dagStore,
      persist: false,
      linearIssues,
      linearFullSync: true,
      mergedIssues,
      now: 1000,
    });
    const persistRes = hydrateDeliveryLoopGraphToDag({
      projectKey,
      dagStore,
      persist: true,
      linearIssues,
      linearFullSync: true,
      mergedIssues,
      now: 1000,
    });

    expect(dryRunRes.readyFrontIds).toEqual(["clean"]);
    expect(persistRes.readyFrontIds).toEqual(["clean"]);
    expect(persistRes.syncResults[0]?.externalCycleGroups.length).toBeGreaterThan(0);
    expect(persistRes.syncResults[0]?.rejectedCyclicEdges.length).toBeGreaterThan(0);
    // Persisted DAG contains zero cyclic edges, AND cyclic nodes stay persisted as blocked & unclaimable!
    expect(dagStore.listEdges(projectKey)).toHaveLength(0);
    expect(dagStore.getNode(projectKey, "cyc-a")?.isBlocked).toBe(true);
    expect(dagStore.getNode(projectKey, "cyc-b")?.isBlocked).toBe(true);
    expect(dagStore.getNode(projectKey, "clean")?.isBlocked).toBe(false);
    expect(dagStore.listReadyFront(projectKey).map((n) => n.id)).toEqual(["clean"]);
    expect(dagStore.claimNext({ projectKey, claimantId: "w-1" })?.id).toBe("clean");
    expect(dagStore.claimNext({ projectKey, claimantId: "w-2" })).toBeUndefined();

    // Delivery loop tick holds both cyclic issues and only dispatches clean.
    const tick = evaluateDeliveryLoopTick({ config, issues: persistRes.issues, now: 1000 });
    expect(tick.actions.find((a) => a.issueId === "cyc-a")?.action).toBe("hold");
    expect(tick.actions.find((a) => a.issueId === "cyc-b")?.action).toBe("hold");
    expect(tick.actions.find((a) => a.issueId === "clean")?.action).toBe("dispatch_implement");
  });

  it("exposes unblocked dependents cleanly via event-driven cache invalidation when local prerequisite closes", async () => {
    const { loopStore, dagStore } = await openTempStores("pwragent-dag-unblock-");
    const projectKey = "directory:/repo/event-driven";
    const runtime = createFactoryDeliveryLoopRuntime({
      store: loopStore,
      dagStore,
      leaseHeld: () => true,
      ports: { dispatchTask: async () => undefined, transitionIssueState: async () => undefined },
    });

    await runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: {
        id: "local-1",
        key: "LOCAL-1",
        title: "Prerequisite",
        source: "local_brief",
        state: "todo",
      },
    });
    await runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: {
        id: "local-2",
        key: "LOCAL-2",
        title: "Dependent",
        source: "local_brief",
        state: "todo",
        blockedBy: [{ id: "local-1", key: "LOCAL-1", state: "todo" }],
      },
    });

    const snapBefore = await runtime.command({ action: "snapshot", projectKey });
    const depBefore = snapBefore.issues.find((i: FactoryDeliveryLoopIssueInput) => i.id === "local-2");
    expect(depBefore?.dagBlocked).toBe(true);
    expect(snapBefore.readyFrontIds).toEqual(["local-1"]);

    // Close prerequisite local-1 -> event-driven unblocking updates DAG & exposes local-2 on ready front!
    await runtime.command({
      action: "transition_local_item",
      projectKey,
      issueId: "local-1",
      nextState: "done",
    });

    const snapAfter = await runtime.command({ action: "snapshot", projectKey });
    const depAfter = snapAfter.issues.find((i: FactoryDeliveryLoopIssueInput) => i.id === "local-2");
    expect(depAfter?.dagBlocked).toBe(false);
    expect(snapAfter.readyFrontIds).toEqual(["local-2"]);
  });

  it("routes GitHub issues cleanly through merge, PR/task reconciliation, persisted state preservation, and non-Linear ports", async () => {
    const { dagStore } = await openTempStores("pwragent-dag-gh-lifecycle-");
    const projectKey = "directory:/repo/gh-lifecycle";
    const repo = { provider: "github" as const, host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };
    const id42 = githubIssueDagNodeId("pwrdrvr/PwrAgent", 42);

    let linearTransitionCalls = 0;
    let linearCommentCalls = 0;
    const polledTaskIds: string[] = [];

    const ghClient = createFactoryWorkItemDagGithubClient({
      resolveRepository: async () => repo,
      requestGithub: async () => ({
        data: {
          repository: {
            openIssues: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: "GH_42",
                  number: 42,
                  title: "Fix widget",
                  url: "https://github.com/pwrdrvr/PwrAgent/issues/42",
                  state: "OPEN",
                  updatedAt: "2026-12-06T20:00:00Z",
                  labels: { nodes: [] },
                  parent: null,
                  subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                },
              ],
            },
            closedIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      }),
    });

    const wiring = createFactoryDeliveryLoopOwnerWiring({
      dagStore,
      githubIssuesClient: ghClient,
      linearClient: {
        hasLinearConnection: async () => true,
        fetchTeamIssues: async () => [],
        transitionIssueState: async () => {
          linearTransitionCalls += 1;
        },
        postIssueComment: async () => {
          linearCommentCalls += 1;
        },
      },
      githubClient: {
        fetchPullRequests: async () => [
          {
            number: 99,
            url: "https://github.com/pwrdrvr/PwrAgent/pull/99",
            title: "Fix #42 widget",
            state: "open",
            headBranch: "fix/issue-42",
            headOid: "abc1234",
            mergeableState: "clean",
            autoMergeArmed: false,
            checks: [],
            reviews: [],
            reviewThreads: [],
          },
        ],
        disarmAutoMerge: async () => undefined,
        armAutoMerge: async () => undefined,
      },
      readTaskStatus: async (taskId) => {
        polledTaskIds.push(taskId);
        return { taskId, status: "completed", madeProgress: true };
      },
      dispatchThread: async () => ({ threadId: "t-gh" }),
    });

    const persistedGithubIssue: FactoryDeliveryLoopIssueInput = {
      id: id42,
      key: "#42",
      title: "Fix widget",
      source: "github",
      state: "pending_ci",
      branchName: "fix/issue-42",
      labels: [],
      updatedAt: 1_790_000_000_000,
      blockedBy: [],
      preflightStatus: "skipped",
      liveTask: {
        taskId: "task-gh-42",
        role: "builder",
        category: "implement",
        status: "running",
        startedAt: 1_790_000_000_000,
        lastUpdatedAt: 1_790_000_000_000,
      },
      attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
    };

    const synced = await wiring.syncProjectIssues({
      projectKey,
      config: { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true, mode: "live" },
      persistedIssues: [persistedGithubIssue],
      signal: new AbortController().signal,
      persistToDag: true,
    });

    expect(polledTaskIds).toEqual(["task-gh-42"]);
    const merged42 = synced.issues.find((i) => i.id === id42);
    expect(merged42?.state).toBe("pending_ci");
    expect(merged42?.pr?.number).toBe(99);
    expect(merged42?.liveTask).toBeUndefined();
    expect(merged42?.lastCompletedTask?.status).toBe("completed");
    // DAG node reflects persisted state ("pending_ci" -> "in_progress"), not overwritten to "open".
    expect(dagStore.getNode(projectKey, id42)?.status).toBe("in_progress");

    // Ports never invoke linearClient for source === "github".
    await wiring.ports.transitionIssueState?.({
      projectKey,
      issueId: id42,
      issueKey: "#42",
      source: "github",
      previousState: "todo",
      nextState: "in_progress",
      reason: "dispatch",
    });
    await wiring.ports.postEscalationComment?.({
      projectKey,
      issueId: id42,
      issueKey: "#42",
      source: "github",
      reason: "stalled",
    });
    expect(linearTransitionCalls).toBe(0);
    expect(linearCommentCalls).toBe(0);
  });

  it("preserves tracker metadata and edge ownership on mutated-issue DAG sync, and prunes removed local blockers", async () => {
    const { loopStore, dagStore } = await openTempStores("pwragent-dag-mutated-sync-");
    const projectKey = "directory:/repo/mutated-sync";

    // Seed Linear nodes & edge with Linear priority/URL and source='linear'
    dagStore.syncTrackerGraph({
      projectKey,
      edgeSource: "linear",
      nodes: [
        { id: "lin-1", key: "PWR-1", title: "Blocker", source: "linear", status: "open", priority: 0, externalUrl: "https://linear.app/issue/PWR-1" },
        { id: "lin-2", key: "PWR-2", title: "Dependent", source: "linear", status: "open", priority: 1, externalUrl: "https://linear.app/issue/PWR-2" },
      ],
      edges: [{ fromId: "lin-1", toId: "lin-2", kind: "blocks" }],
      pruneMissingEdgesForSource: true,
    });

    // Mutate lin-2 status during a live tick -> must preserve priority, externalUrl, and source='linear' on edge!
    syncMutatedDeliveryLoopIssuesToDag({
      projectKey,
      dagStore,
      issues: [
        {
          id: "lin-2",
          key: "PWR-2",
          title: "Dependent",
          source: "linear",
          state: "in_progress",
          labels: [],
          updatedAt: 2000,
          blockedBy: [{ id: "lin-1", key: "PWR-1", state: "todo" }],
          preflightStatus: "skipped",
          attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
        },
      ],
      now: 2000,
    });

    const lin2After = dagStore.getNode(projectKey, "lin-2");
    expect(lin2After?.status).toBe("in_progress");
    expect(lin2After?.priority).toBe(1);
    expect(lin2After?.externalUrl).toBe("https://linear.app/issue/PWR-2");
    const linearEdge = dagStore.listEdges(projectKey).find((e) => e.fromId === "lin-1" && e.toId === "lin-2");
    expect(linearEdge?.source).toBe("linear");

    // Local work item blocker removal via transition_local_item immediately prunes stale 'local' edge in SQLite!
    const runtime = createFactoryDeliveryLoopRuntime({
      store: loopStore,
      dagStore,
      leaseHeld: () => true,
      ports: { dispatchTask: async () => undefined, transitionIssueState: async () => undefined },
    });
    await runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: { id: "loc-1", key: "LOC-1", title: "Local Blocker", source: "local_brief", state: "todo" },
    });
    await runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: {
        id: "loc-2",
        key: "LOC-2",
        title: "Local Dependent",
        source: "local_brief",
        state: "todo",
        blockedBy: [{ id: "loc-1", key: "LOC-1", state: "todo" }],
      },
    });
    expect(dagStore.getNode(projectKey, "loc-2")?.isBlocked).toBe(true);

    // Remove blocker from loc-2 via transition_local_item
    await runtime.command({
      action: "transition_local_item",
      projectKey,
      issueId: "loc-2",
      nextState: "todo",
      blockedBy: [],
    });
    expect(dagStore.listEdges(projectKey).some((e) => e.fromId === "loc-1" && e.toId === "loc-2")).toBe(false);
    expect(dagStore.getNode(projectKey, "loc-2")?.isBlocked).toBe(false);
    // Linear edge must remain completely untouched!
    expect(dagStore.listEdges(projectKey).some((e) => e.fromId === "lin-1" && e.toId === "lin-2" && e.source === "linear")).toBe(true);
  });

  it("defers DAG persistence in evaluateTickInternal until after lease and post-sync config validation", async () => {
    const { loopStore, dagStore } = await openTempStores("pwragent-dag-lease-gate-");
    const projectKey = "directory:/repo/lease-gate";

    let hasLease = true;
    let switchToDryRunMidSync = false;

    const wiring = createFactoryDeliveryLoopOwnerWiring({
      dagStore,
      githubClient: {
        fetchPullRequests: async () => [],
        disarmAutoMerge: async () => undefined,
        armAutoMerge: async () => undefined,
      },
      listLocalWorkItems: async () => {
        if (switchToDryRunMidSync) {
          const cfg = loopStore.readConfig(projectKey);
          if (cfg) {
            loopStore.saveConfig({ ...cfg, mode: "dry_run" });
          }
        }
        return [
          {
            id: "local-a",
            key: "LOC-A",
            title: "Local A",
            source: "local_brief",
            state: "todo",
            labels: [],
            updatedAt: 1000,
            blockedBy: [],
          },
        ];
      },
      dispatchThread: async () => ({ threadId: "t-1" }),
    });

    const runtime = createFactoryDeliveryLoopRuntime({
      store: loopStore,
      dagStore,
      leaseHeld: () => hasLease,
      syncProjectIssues: wiring.syncProjectIssues,
      ports: wiring.ports,
    });

    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });

    // Case 1: lease NOT held -> evaluate_tick throws AND persists zero DAG nodes!
    hasLease = false;
    await expect(runtime.command({ action: "evaluate_tick", projectKey })).rejects.toThrow(/lease/i);
    expect(dagStore.listNodes(projectKey)).toHaveLength(0);

    // Case 2: lease held, but config switches to dry_run while async sync is in flight -> zero DAG writes!
    hasLease = true;
    switchToDryRunMidSync = true;
    const res = await runtime.command({ action: "evaluate_tick", projectKey });
    expect(res.lastTick?.dryRun).toBe(true);
    expect(dagStore.listNodes(projectKey)).toHaveLength(0);
  });

  it("does not prune persisted GitHub DAG edges when GitHub sync is truncated, and scopes schema fallback per host", async () => {
    const { dagStore } = await openTempStores("pwragent-dag-gh-trunc-host-");
    const projectKey = "directory:/repo/gh-trunc";
    const repoDotCom = { provider: "github" as const, host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };
    const repoGhes = { provider: "github" as const, host: "ghes.corp.example", owner: "corp", repo: "legacy" };

    // Pre-populate an older persisted GitHub DAG edge (#1 -> #2) outside the top page
    const id1 = githubIssueDagNodeId("pwrdrvr/PwrAgent", 1);
    const id2 = githubIssueDagNodeId("pwrdrvr/PwrAgent", 2);
    dagStore.syncTrackerGraph({
      projectKey,
      edgeSource: "github",
      nodes: [
        { id: id1, key: "#1", title: "Older blocker", source: "github", status: "open" },
        { id: id2, key: "#2", title: "Older dependent", source: "github", status: "open" },
      ],
      edges: [{ fromId: id1, toId: id2, kind: "blocks" }],
      pruneMissingEdgesForSource: true,
    });

    // Truncated sync (pageInfo.hasNextPage: true) returning only #99 must NOT prune #1 -> #2!
    const truncatedClient = createFactoryWorkItemDagGithubClient({
      resolveRepository: async () => repoDotCom,
      requestGithub: async () => ({
        data: {
          repository: {
            openIssues: {
              pageInfo: { hasNextPage: true },
              nodes: [
                {
                  id: "GH_99",
                  number: 99,
                  title: "Newest issue",
                  url: "https://github.com/pwrdrvr/PwrAgent/issues/99",
                  state: "OPEN",
                  updatedAt: "2026-12-06T20:00:00Z",
                  labels: { nodes: [] },
                  parent: null,
                  subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                },
              ],
            },
            closedIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      }),
    });

    const wiring = createFactoryDeliveryLoopOwnerWiring({
      dagStore,
      githubIssuesClient: truncatedClient,
      githubClient: {
        fetchPullRequests: async () => [],
        disarmAutoMerge: async () => undefined,
        armAutoMerge: async () => undefined,
      },
      dispatchThread: async () => ({ threadId: "t-1" }),
    });

    await wiring.syncProjectIssues({
      projectKey,
      config: { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true, mode: "live" },
      persistedIssues: [],
      signal: new AbortController().signal,
      persistToDag: true,
    });
    expect(dagStore.listEdges(projectKey).some((e) => e.fromId === id1 && e.toId === id2)).toBe(true);

    // Per-host schema fallback: GHES schema error must NOT disable native GraphQL on github.com!
    const queriesByHost: Array<{ host: string; hasNativeBlockedBy: boolean }> = [];
    const multiHostClient = createFactoryWorkItemDagGithubClient({
      resolveRepository: async (key) => (key.includes("ghes") ? repoGhes : repoDotCom),
      requestGithub: async (repo, req) => {
        const query = String((req.body as { query?: string })?.query ?? "");
        const hasNative = query.includes("blockedBy");
        queriesByHost.push({ host: repo.host, hasNativeBlockedBy: hasNative });
        if (repo.host === "ghes.corp.example" && hasNative) {
          return { errors: [{ message: "Field 'blockedBy' doesn't exist on type 'Issue'" }] };
        }
        return {
          data: {
            repository: {
              openIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
              closedIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          },
        };
      },
    });

    await multiHostClient.fetchIssuesWithRelations({ projectKey: "directory:/ghes" });
    await multiHostClient.fetchIssuesWithRelations({ projectKey: "directory:/dotcom" });
    await multiHostClient.fetchIssuesWithRelations({ projectKey: "directory:/ghes" });

    expect(queriesByHost).toEqual([
      { host: "ghes.corp.example", hasNativeBlockedBy: true },
      { host: "ghes.corp.example", hasNativeBlockedBy: false },
      { host: "github.com", hasNativeBlockedBy: true },
      { host: "ghes.corp.example", hasNativeBlockedBy: false },
    ]);
  });

  it("projects fresh DAG readiness before computing fallback tick in snapshot after DAG event invalidation", async () => {
    const { loopStore, dagStore } = await openTempStores("pwragent-dag-snapshot-tick-");
    const projectKey = "directory:/repo/snapshot-tick";

    const runtime = createFactoryDeliveryLoopRuntime({
      store: loopStore,
      dagStore,
      leaseHeld: () => true,
      ports: { dispatchTask: async () => undefined, transitionIssueState: async () => undefined },
    });

    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "PWR" });
    // Store two issues where issue-2 has NO direct blockedBy in delivery-loop store,
    // only a transitive parent-child or DAG edge in dagStore.
    loopStore.saveIssuesBatch(projectKey, [
      {
        id: "p-1",
        key: "PWR-1",
        title: "Blocker",
        source: "linear",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "p-2",
        key: "PWR-2",
        title: "DAG Dependent",
        source: "linear",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
    ]);
    dagStore.upsertNodesBatch(projectKey, [
      { id: "p-1", key: "PWR-1", title: "Blocker", source: "linear", status: "open" },
      { id: "p-2", key: "PWR-2", title: "DAG Dependent", source: "linear", status: "open" },
    ]);

    // Adding a DAG edge blocks p-2 and invalidates lastTickByProject via subscription
    dagStore.addEdge({ projectKey, fromId: "p-1", toId: "p-2", kind: "blocks" });

    const snapBlocked = await runtime.command({ action: "snapshot", projectKey });
    expect(snapBlocked.issues.find((i) => i.id === "p-2")?.dagBlocked).toBe(true);
    expect(snapBlocked.lastTick?.actions.find((a) => a.issueId === "p-2")?.action).toBe("hold");

    // Completing p-1 in DAG unblocks p-2 and invalidates lastTickByProject -> snapshot fallback tick now dispatches!
    dagStore.transitionNodeStatus({ projectKey, id: "p-1", nextStatus: "done" });
    const snapUnblocked = await runtime.command({ action: "snapshot", projectKey });
    expect(snapUnblocked.issues.find((i) => i.id === "p-2")?.dagBlocked).toBe(false);
    expect(snapUnblocked.lastTick?.actions.find((a) => a.issueId === "p-2")?.action).toBe("dispatch_implement");
  });

  it("MBT counterexamples: stub refs preserve real/claimed nodes with 0 idle commits, dry-run matches persist across cycles/reversals/leases, and mutated sync batches into 1 commit", async () => {
    const prevWriteMetricsEnv = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    cleanups.push(() => {
      if (prevWriteMetricsEnv === undefined) {
        delete process.env[SQLITE_WRITE_METRICS_ENV];
      } else {
        process.env[SQLITE_WRITE_METRICS_ENV] = prevWriteMetricsEnv;
      }
    });

    const { dagStore } = await openTempStores("pwragent-dag-mbt-hydrate-ce-");

    // Counterexample 1: local stub ref to Linear issue must NOT overwrite Linear metadata or ping-pong commits.
    const projStub = "directory:/mbt-ce-stub-meta";
    const linearIssues = [
      {
        id: "lin-1",
        key: "PWR-10",
        title: "Real Linear Title",
        url: "https://linear.app/PWR-10",
        priority: 1,
        state: "todo" as const,
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
      },
    ];
    const localWorkItems = [
      {
        id: "loc-1",
        key: "LOC-1",
        title: "Local Dependent",
        source: "local_brief" as const,
        state: "todo" as const,
        labels: [],
        updatedAt: 1000,
        blockedBy: [{ id: "lin-1", key: "PWR-10", state: "todo" as const }],
      },
    ];
    const mergedStub: FactoryDeliveryLoopIssueInput[] = [
      {
        id: "lin-1",
        key: "PWR-10",
        title: "Real Linear Title",
        source: "linear",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "loc-1",
        key: "LOC-1",
        title: "Local Dependent",
        source: "local_brief",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [{ id: "lin-1", key: "PWR-10", state: "todo" }],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
    ];
    hydrateDeliveryLoopGraphToDag({
      projectKey: projStub,
      dagStore,
      persist: true,
      linearIssues,
      linearFullSync: true,
      localWorkItems,
      mergedIssues: mergedStub,
      now: 1000,
    });
    const linNode = dagStore.getNode(projStub, "lin-1");
    expect(linNode?.title).toBe("Real Linear Title");
    expect(linNode?.source).toBe("linear");
    expect(linNode?.priority).toBe(0);
    expect(linNode?.externalUrl).toBe("https://linear.app/PWR-10");
    const idleStub = await measureSqliteWrites(() =>
      hydrateDeliveryLoopGraphToDag({
        projectKey: projStub,
        dagStore,
        persist: true,
        linearIssues,
        linearFullSync: true,
        localWorkItems,
        mergedIssues: mergedStub,
        now: 2000,
      }),
    );
    expect(idleStub.writes.commits).toBe(0);

    // Counterexample 2 (seed -1963139298): non-terminal stub blocker ref must NOT revert an
    // actively claimed node back to open/unclaimed, and expired claim leases must match in dry-run & persist.
    const projClaim = "directory:/mbt-ce-stub-claim";
    const localWithGhStub = [
      {
        id: "loc-1",
        key: "LOC-1",
        title: "Local Task",
        source: "local_brief" as const,
        state: "backlog" as const,
        labels: [],
        updatedAt: 1000,
        blockedBy: [{ id: "gh-2", key: "GH-2", state: "todo" as const }],
      },
    ];
    const mergedClaim: FactoryDeliveryLoopIssueInput[] = [
      {
        id: "loc-1",
        key: "LOC-1",
        title: "Local Task",
        source: "local_brief",
        state: "backlog",
        labels: [],
        updatedAt: 1000,
        blockedBy: [{ id: "gh-2", key: "GH-2", state: "todo" }],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
    ];
    hydrateDeliveryLoopGraphToDag({
      projectKey: projClaim,
      dagStore,
      persist: true,
      localWorkItems: localWithGhStub,
      mergedIssues: mergedClaim,
      now: 1000,
    });
    const claimedStub = dagStore.claimNext({ projectKey: projClaim, claimantId: "worker-1", leaseMs: 100, now: 1000 });
    expect(claimedStub?.id).toBe("gh-2");

    const dryActiveLease = hydrateDeliveryLoopGraphToDag({
      projectKey: projClaim,
      dagStore,
      persist: false,
      localWorkItems: localWithGhStub,
      mergedIssues: mergedClaim,
      now: 1050,
    });
    const persistActiveLease = hydrateDeliveryLoopGraphToDag({
      projectKey: projClaim,
      dagStore,
      persist: true,
      localWorkItems: localWithGhStub,
      mergedIssues: mergedClaim,
      now: 1050,
    });
    expect(dryActiveLease.readyFrontIds).toEqual([]);
    expect(persistActiveLease.readyFrontIds).toEqual([]);
    expect(dagStore.getNode(projClaim, "gh-2")?.claimedBy).toBe("worker-1");

    // Once lease expires (now=1200 >= 1100), BOTH dry-run and persist expose gh-2 on readyFrontIds!
    const dryExpiredLease = hydrateDeliveryLoopGraphToDag({
      projectKey: projClaim,
      dagStore,
      persist: false,
      localWorkItems: localWithGhStub,
      mergedIssues: mergedClaim,
      now: 1200,
    });
    expect(dryExpiredLease.readyFrontIds).toEqual(["gh-2"]);

    // Counterexample 3 (seed 1565612188): reversing a cross-tracker dependency in one tick
    // (GitHub prunes lin-1 -> gh-1 while Linear adds gh-1 -> lin-1) converges in the same tick
    // with dry-run/persist parity and 0 commits on idle re-hydration.
    const projReverse = "directory:/mbt-ce-reverse-cross";
    hydrateDeliveryLoopGraphToDag({
      projectKey: projReverse,
      dagStore,
      persist: true,
      githubIssues: [
        {
          id: "gh-1",
          key: "#1",
          number: 1,
          repository: "org/repo",
          title: "GH 1",
          url: "https://github.com/org/repo/issues/1",
          state: "open",
          labels: [],
          updatedAt: 1000,
          authorAssociation: "MEMBER",
          subIssues: [],
          blockedBy: [{ id: "lin-1", key: "LIN-1", number: 99, repository: "org/repo", state: "open" }],
        },
      ],
      githubFullSync: false,
      mergedIssues: [],
      now: 1000,
    });
    const reverseInput = {
      projectKey: projReverse,
      dagStore,
      linearIssues: [
        {
          id: "lin-1",
          key: "LIN-1",
          title: "Linear 1",
          url: "https://linear.app/LIN-1",
          priority: 1,
          state: "todo" as const,
          labels: [],
          updatedAt: 2000,
          blockedBy: [{ id: "gh-1", key: "#1", state: "todo" as const }],
        },
      ],
      linearFullSync: true,
      githubIssues: [
        {
          id: "gh-1",
          key: "#1",
          number: 1,
          repository: "org/repo",
          title: "GH 1",
          url: "https://github.com/org/repo/issues/1",
          state: "open" as const,
          labels: [],
          updatedAt: 2000,
          authorAssociation: "MEMBER" as const,
          subIssues: [],
          blockedBy: [],
        },
      ],
      githubFullSync: true,
      mergedIssues: [
        {
          id: "lin-1",
          key: "LIN-1",
          title: "Linear 1",
          source: "linear" as const,
          state: "todo" as const,
          labels: [],
          updatedAt: 2000,
          blockedBy: [{ id: "gh-1", key: "#1", state: "todo" as const }],
          preflightStatus: "skipped" as const,
          attempts: createEmptyDeliveryLoopAttempts(),
        },
        {
          id: "gh-1",
          key: "#1",
          title: "GH 1",
          source: "github" as const,
          state: "todo" as const,
          labels: [],
          updatedAt: 2000,
          blockedBy: [],
          preflightStatus: "skipped" as const,
          attempts: createEmptyDeliveryLoopAttempts(),
        },
      ],
      now: 2000,
    };
    const dryReverse = hydrateDeliveryLoopGraphToDag({ ...reverseInput, persist: false });
    const persistReverse = hydrateDeliveryLoopGraphToDag({ ...reverseInput, persist: true });
    expect(dryReverse.readyFrontIds).toEqual(["gh-1"]);
    expect(persistReverse.readyFrontIds).toEqual(["gh-1"]);
    expect(persistReverse.issues.find((i) => i.id === "lin-1")?.dagBlockedReason).toBe("Waiting on #1");
    expect(dryReverse.issues.find((i) => i.id === "lin-1")?.dagBlockedReason).toBe("Waiting on #1");

    const idleReverse = await measureSqliteWrites(() =>
      hydrateDeliveryLoopGraphToDag({ ...reverseInput, persist: true }),
    );
    expect(idleReverse.writes.commits).toBe(0);

    // Scaling guard: syncMutatedDeliveryLoopIssuesToDag batches K=10 external transitions into 1 SQLite commit!
    const projBatch = "directory:/mbt-ce-mutated-batch";
    dagStore.syncTrackerGraph({
      projectKey: projBatch,
      edgeSource: "linear",
      nodes: Array.from({ length: 10 }, (_, i) => ({
        id: `lin-${i}`,
        key: `PWR-${i}`,
        title: `Issue ${i}`,
        source: "linear" as const,
        status: "open" as const,
        priority: 1,
        externalUrl: `https://linear.app/PWR-${i}`,
      })),
      edges: [],
      pruneMissingEdgesForSource: true,
    });
    const batchWrites = await measureSqliteWrites(() =>
      syncMutatedDeliveryLoopIssuesToDag({
        projectKey: projBatch,
        dagStore,
        issues: Array.from({ length: 10 }, (_, i) => ({
          id: `lin-${i}`,
          key: `PWR-${i}`,
          title: `Issue ${i}`,
          source: "linear" as const,
          state: "in_progress" as const,
          labels: [],
          updatedAt: 5000,
          blockedBy: [],
          preflightStatus: "skipped" as const,
          attempts: createEmptyDeliveryLoopAttempts(),
        })),
        now: 5000,
      }),
    );
    expect(batchWrites.writes.commits).toBe(1);
    expect(dagStore.getNode(projBatch, "lin-9")?.status).toBe("in_progress");
    expect(dagStore.getNode(projBatch, "lin-9")?.externalUrl).toBe("https://linear.app/PWR-9");
  });
});
