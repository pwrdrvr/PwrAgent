import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateDeliveryLoopTick } from "@pwragent/owner-core/factory-delivery-loop";
import {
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
    const fallbackIssues = await fallbackClient.fetchIssuesWithRelations({ projectKey });
    expect(fallbackAttempts).toBe(2);
    expect(fallbackIssues).toHaveLength(1);
    expect(fallbackIssues[0]!.blockedBy.map((b) => b.key)).toEqual(["#10"]);
    expect(fallbackIssues[0]!.parent?.key).toBe("#20");
  });

  it("isolates external tracker blocking cycles without breaking DAG acyclicity or dispatching cyclic issues", async () => {
    const { dagStore } = await openTempStores("pwragent-dag-ext-cycle-");
    const projectKey = "directory:/repo/cyclic";

    const syncRes = dagStore.syncTrackerGraph({
      projectKey,
      edgeSource: "linear",
      nodes: [
        { id: "cyc-a", key: "PWR-1", title: "Cycle A", source: "linear", status: "open" },
        { id: "cyc-b", key: "PWR-2", title: "Cycle B", source: "linear", status: "open" },
        { id: "clean", key: "PWR-3", title: "Clean Ready", source: "linear", status: "open" },
      ],
      edges: [
        { fromId: "cyc-a", toId: "cyc-b", kind: "blocks" },
        { fromId: "cyc-b", toId: "cyc-a", kind: "blocks" },
      ],
    });

    expect(syncRes.externalCycleGroups.length).toBeGreaterThan(0);
    expect(syncRes.rejectedCyclicEdges.length).toBeGreaterThan(0);
    // Persisted DAG contains zero cycles!
    expect(dagStore.listEdges(projectKey)).toHaveLength(0);
    expect(dagStore.getNode(projectKey, "clean")?.isBlocked).toBe(false);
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
});
