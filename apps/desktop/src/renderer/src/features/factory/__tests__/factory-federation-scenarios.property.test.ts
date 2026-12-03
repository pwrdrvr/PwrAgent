import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  normalizeCanonicalRepositoryKey,
  todoCardCanonicalRepositoryKeys,
} from "@pwragent/shared/factory-federation";
import type { FactoryRow } from "../factory-board";
import { boardPreparationItems } from "../FactoryPreparation";
import {
  buildHandoffStatusIndex,
  createEmptyFederatedTodoSnapshotState,
  deriveCrossHostMorningHandoffs,
  filterProjectDecisionTodos,
  reconcileFederatedTodoSnapshot,
} from "../factory-federation-todos";
import type { FactoryHandoff } from "../factory-handoffs";
import { sidebarPreparationItems } from "../SidebarPreparationDialog";

describe("Factory Federation multi-scenario MBT & 2D scaling audit", () => {
  // Pinned counterexample (Bug 5): SSH, ssh://, and credentialed HTTPS URLs must normalize identically.
  it("pinned: normalizes SSH, ssh://, and HTTPS Git remote forms to the same canonical repository key", () => {
    const forms = [
      "github.com/PwrDrvr/PwrAgent",
      "https://github.com/PwrDrvr/PwrAgent.git",
      "https://user@github.com/PwrDrvr/PwrAgent.git/",
      "ssh://git@github.com/PwrDrvr/PwrAgent.git",
      "git@github.com:PwrDrvr/PwrAgent.git",
    ];
    for (const form of forms) {
      expect(normalizeCanonicalRepositoryKey(form)).toBe("github.com/pwrdrvr/pwragent");
    }
  });

  // Pinned counterexample: dot-containing owner/repo names in ciApprovals and add_forge_hands_off_rule
  // must still normalize under github.com while preserving explicit host prefixes.
  it("pinned: normalizes dot-containing owner/repo names in ciApprovals and hands-off rule fallbacks", () => {
    const ciCard: ThreadTodo = {
      id: "remote-todo:peer-a:ci-docs",
      backend: "codex",
      threadId: "t-docs",
      kind: "reminder",
      status: "open",
      title: "Approve docs deployment",
      ciApprovals: [
        {
          url: "https://github.com/pwrdrvr/docs.pwragent.ai/actions/runs/10",
          repository: "pwrdrvr/docs.pwragent.ai",
          runId: 10,
          attempt: 1,
          headSha: "a".repeat(40),
          environments: ["production"],
        },
        {
          url: "https://gitlab.example.com/team/docs.site/-/pipelines/5",
          repository: "gitlab.example.com/team/docs.site",
          runId: 5,
          attempt: 1,
          headSha: "b".repeat(40),
          environments: ["prod"],
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    };
    expect(todoCardCanonicalRepositoryKeys(ciCard)).toEqual([
      "github.com/pwrdrvr/docs.pwragent.ai",
      "gitlab.example.com/team/docs.site",
    ]);

    const ruleCard: ThreadTodo = {
      id: "remote-todo:peer-a:rule-docs",
      backend: "codex",
      threadId: "t-rule",
      kind: "handoff",
      status: "open",
      title: "Add hands-off rule",
      action: { type: "add_forge_hands_off_rule", repository: "pwrdrvr/docs.pwragent.ai" },
      createdAt: 2,
      updatedAt: 2,
    };
    expect(todoCardCanonicalRepositoryKeys(ruleCard)).toEqual(["github.com/pwrdrvr/docs.pwragent.ai"]);
  });

  // Pinned counterexample: when boardPreparationItems falls back from an offline first thread (Host A)
  // to an online thread (Host B or local), hostLabel and targetLabel must reflect the chosen target.
  it("pinned: boardPreparationItems labels and attributes fallback online thread instead of skipped offline host", () => {
    const row: FactoryRow = {
      key: "pr:r:7",
      lane: "Waiting",
      title: "PR #7",
      context: "#7",
      reason: "Checks passing",
      pr: {
        number: 7,
        url: "https://github.com/northwind/aster/pull/7",
        title: "PR #7",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        localState: {
          threads: [
            {
              threadRef: "pwragent://thread/t-offline?backend=codex&instanceId=peer-a",
              running: false,
              snoozed: false,
              settled: false,
              instanceId: "peer-a",
              instanceLabel: "Host A",
              peerStatus: "disconnected",
            },
            {
              threadRef: "pwragent://thread/t-online?backend=codex&instanceId=peer-b",
              running: false,
              snoozed: false,
              settled: true,
              instanceId: "peer-b",
              instanceLabel: "Host B",
              peerStatus: "connected",
            },
          ],
          agentRunning: false,
          snoozed: false,
          settled: false,
        },
      },
    };
    const [item] = boardPreparationItems([row], true, "directory:/aster");
    expect(item).toBeDefined();
    expect(item!.target).toEqual({
      backend: "codex",
      threadId: "t-online",
      federationTarget: { scope: "remote", instanceId: "peer-b" },
    });
    expect(item!.hostLabel).toBe("Host B");
    expect(item!.targetLabel).toBe("Messages its thread · Host B");
  });

  // Pinned counterexample: a reconnected peer with 0 open to-dos must clear stale cards and
  // disconnected status even when cached peerStatuses from readFederationHealth is still stale.
  it("pinned: reconnected zero-card peer clears stale cards and disconnected status despite stale health", () => {
    const staleCard: ThreadTodo = {
      id: "remote-todo:peer-a:done-while-offline",
      backend: "codex",
      threadId: "t-1",
      kind: "reminder",
      status: "open",
      title: "Completed while offline",
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      createdAt: 10,
      updatedAt: 10,
    };
    const connected = reconcileFederatedTodoSnapshot(createEmptyFederatedTodoSnapshotState(), {
      seq: 1,
      response: { todos: [staleCard] },
      peerStatuses: new Map([["peer-a", { label: "Mac Studio", connected: true }]]),
    });
    const disconnected = reconcileFederatedTodoSnapshot(connected, {
      seq: 2,
      response: {
        todos: [],
        unavailableInstances: [{ instanceId: "peer-a", label: "Mac Studio", reason: "disconnected" }],
      },
      peerStatuses: new Map([["peer-a", { label: "Mac Studio", connected: false }]]),
    });
    expect(disconnected.disconnectedInstanceIds.has("peer-a")).toBe(true);
    expect(disconnected.todos.map((c) => c.id)).toEqual([staleCard.id]);

    // Peer reconnects and now has 0 open to-dos (omitted from unavailableInstances),
    // while readFederationHealth still lags with connected: false.
    const reconnectedEmpty = reconcileFederatedTodoSnapshot(disconnected, {
      seq: 3,
      response: { todos: [] },
      peerStatuses: new Map([["peer-a", { label: "Mac Studio", connected: false }]]),
    });
    expect(reconnectedEmpty.disconnectedInstanceIds.has("peer-a")).toBe(false);
    expect(reconnectedEmpty.todos).toEqual([]);
  });

  // Pinned counterexample (Bug 4): a federated card with an explicit targetProject lacking repositoryKey
  // must NOT leak into the raising thread's project via boardThreadRefs fallback.
  it("pinned: federated card explicitly targeted at a remote project without repositoryKey does not leak via raising thread", () => {
    const card: ThreadTodo = {
      id: "remote-todo:peer-a:cross-target",
      backend: "codex",
      threadId: "t-aster",
      kind: "handoff",
      status: "open",
      title: "Work in legacy local-only project",
      sourceProject: {
        key: "directory:/workspace/Aster",
        label: "Aster",
        path: "/workspace/Aster",
        repositoryKey: "github.com/northwind/aster",
      },
      targetProject: {
        key: "directory:/workspace/LegacyLocalOnly",
        label: "LegacyLocalOnly",
        path: "/workspace/LegacyLocalOnly",
      },
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      createdAt: 10,
      updatedAt: 10,
    };
    const row: FactoryRow = {
      key: "pr:r:1",
      lane: "Waiting",
      title: "PR #1",
      context: "#1",
      reason: "Checks passing",
      pr: {
        number: 1,
        url: "https://github.com/northwind/aster/pull/1",
        title: "PR #1",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        localState: {
          threads: [{
            threadRef: "pwragent://thread/t-aster?backend=codex&instanceId=peer-a",
            running: false,
            snoozed: false,
            settled: false,
            instanceId: "peer-a",
            instanceLabel: "Mac Studio",
            peerStatus: "connected",
          }],
          agentRunning: false,
          snoozed: false,
          settled: false,
        },
      },
    };
    const matched = filterProjectDecisionTodos([card], {
      projectKey: "directory:/Users/me/Aster",
      projectRepositoryKeys: ["github.com/northwind/aster"],
      rows: [row],
    });
    expect(matched).toEqual([]);
  });

  // Pinned counterexample (Bug 2): when listThreadTodos returns live cards from a reconnected peer
  // BEFORE readFederationHealth refreshes, stale peerStatuses must NOT keep that peer marked disconnected.
  it("pinned: live federated cards from a reconnected peer clear stale disconnected status even before health refreshes", () => {
    const initial = reconcileFederatedTodoSnapshot(createEmptyFederatedTodoSnapshotState(), {
      seq: 1,
      response: {
        todos: [],
        unavailableInstances: [{ instanceId: "peer-a", label: "Mac Studio", reason: "disconnected" }],
      },
      peerStatuses: new Map([["peer-a", { label: "Mac Studio", connected: false }]]),
    });
    expect(initial.disconnectedInstanceIds.has("peer-a")).toBe(true);

    const liveCard: ThreadTodo = {
      id: "remote-todo:peer-a:live-1",
      backend: "codex",
      threadId: "t-1",
      kind: "reminder",
      status: "open",
      title: "Fresh card after reconnect",
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      createdAt: 20,
      updatedAt: 20,
    };
    // listThreadTodos returned live cards from peer-a (not in unavailableInstances),
    // while cached peerStatuses from readFederationHealth is still stale (connected: false).
    const afterReconnect = reconcileFederatedTodoSnapshot(initial, {
      seq: 2,
      response: { todos: [liveCard] },
      peerStatuses: new Map([["peer-a", { label: "Mac Studio", connected: false }]]),
    });
    expect(afterReconnect.disconnectedInstanceIds.has("peer-a")).toBe(false);
    expect(afterReconnect.todos.map((c) => c.id)).toEqual([liveCard.id]);
  });

  // Pinned counterexample (Bug 3): adding a second offline thread in sidebarPreparationItems
  // must NOT overwrite an online active thread's running "<host>" target label, and preferring an online
  // thread over an earlier offline thread must update projectKey to the online thread's project.
  it("pinned: sidebarPreparationItems keeps the running online host target across offline siblings and adopts online thread projectKey", () => {
    const pr = {
      provider: "github.com",
      org: "northwind",
      repo: "aster",
      number: 5,
      url: "https://github.com/northwind/aster/pull/5",
      title: "Cache refactor",
      state: "passing" as const,
      lifecycleState: "open" as const,
    };
    const runningRemote = {
      id: "t-run",
      source: "codex" as const,
      title: "Active remote",
      titleSource: "explicit" as const,
      threadStatus: "active" as const,
      linkedDirectories: [{ id: "d1", kind: "local" as const, label: "Aster", path: "/workspace/aster" }],
      prs: [pr],
      federation: {
        ref: { target: { scope: "remote" as const, instanceId: "peer-a" }, backend: "codex" as const, threadId: "t-run" },
        instanceLabel: "Mac Studio",
        peerStatus: "connected" as const,
      },
    } as unknown as NavigationThreadSummary;
    const offlineRemote = {
      id: "t-off",
      source: "codex" as const,
      title: "Offline remote",
      titleSource: "explicit" as const,
      threadStatus: "idle" as const,
      linkedDirectories: [{ id: "d2", kind: "local" as const, label: "Aster", path: "/offline/aster" }],
      prs: [pr],
      federation: {
        ref: { target: { scope: "remote" as const, instanceId: "peer-b" }, backend: "codex" as const, threadId: "t-off" },
        instanceLabel: "Linux Outpost",
        peerStatus: "disconnected" as const,
      },
    } as unknown as NavigationThreadSummary;
    const idleLocal = {
      id: "t-local",
      source: "codex" as const,
      title: "Local idle",
      titleSource: "explicit" as const,
      threadStatus: "idle" as const,
      linkedDirectories: [{ id: "d3", kind: "local" as const, label: "Aster", path: "/Users/me/aster" }],
      prs: [pr],
    } as unknown as NavigationThreadSummary;

    const activePlusOffline = sidebarPreparationItems([runningRemote, offlineRemote]);
    expect(activePlusOffline).toHaveLength(1);
    expect(activePlusOffline[0]!.targetLabel).toBe("Messages its thread · Mac Studio · running");

    const offlineThenLocal = sidebarPreparationItems([offlineRemote, idleLocal]);
    expect(offlineThenLocal).toHaveLength(1);
    expect(offlineThenLocal[0]!.reason).toBeUndefined();
    expect(offlineThenLocal[0]!.projectKey).toBe("directory:/Users/me/aster");
    expect(offlineThenLocal[0]!.target).toEqual({ backend: "codex", threadId: "t-local" });
  });

  it("Scenario 5 (stale health vs live reconnect/busy MBT): reconciles arbitrary sequences across 3 peers with stale health lag", () => {
    const peerArb = fc.constantFrom("peer-a", "peer-b", "peer-c");
    const stepArb = fc.oneof(
      fc.record({
        kind: fc.constant("live_todos" as const),
        peer: peerArb,
        ids: fc.uniqueArray(fc.integer({ min: 1, max: 4 }), { minLength: 0, maxLength: 3 }),
        healthLags: fc.boolean(),
      }),
      fc.record({ kind: fc.constant("disconnect" as const), peer: peerArb }),
      fc.record({ kind: fc.constant("busy" as const), peer: peerArb }),
      fc.record({ kind: fc.constant("stale_old_seq" as const), peer: peerArb }),
    );

    const card = (peer: string, n: number): ThreadTodo => ({
      id: `remote-todo:${peer}:c-${n}`,
      backend: "codex",
      threadId: `t-${n}`,
      kind: "reminder",
      status: "open",
      title: `${peer}-${n}`,
      federationTarget: { scope: "remote", instanceId: peer },
      createdAt: n,
      updatedAt: n,
    });

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 2, maxLength: 18 }), (steps) => {
        let state = createEmptyFederatedTodoSnapshotState();
        let seq = 0;
        const knownCards = new Map<string, ThreadTodo[]>();
        const isOffline = new Set<string>();
        const healthConnected = new Map<string, boolean>([
          ["peer-a", true],
          ["peer-b", true],
          ["peer-c", true],
        ]);

        for (const step of steps) {
          if (step.kind === "stale_old_seq") {
            if (seq > 1) {
              const prev = state;
              state = reconcileFederatedTodoSnapshot(state, {
                seq: seq - 1,
                response: { todos: [card(step.peer, 999)] },
              });
              expect(state).toBe(prev);
            }
            continue;
          }
          seq += 1;
          const busyThreads: Array<{ federationTarget: { scope: "remote"; instanceId: string }; backend: "codex"; threadId: string }> = [];
          if (step.kind === "live_todos") {
            knownCards.set(step.peer, step.ids.map((n) => card(step.peer, n)));
            isOffline.delete(step.peer);
            if (!step.healthLags) healthConnected.set(step.peer, true);
          } else if (step.kind === "disconnect") {
            isOffline.add(step.peer);
            healthConnected.set(step.peer, false);
          } else if (step.kind === "busy") {
            busyThreads.push({
              federationTarget: { scope: "remote", instanceId: step.peer },
              backend: "codex",
              threadId: "*",
            });
          }

          const liveTodos: ThreadTodo[] = [];
          const unavailable: Array<{ instanceId: string; label: string; reason: "disconnected" }> = [];
          for (const p of ["peer-a", "peer-b", "peer-c"]) {
            if (isOffline.has(p)) {
              unavailable.push({ instanceId: p, label: p, reason: "disconnected" });
            } else if (!busyThreads.some((b) => b.federationTarget.instanceId === p)) {
              liveTodos.push(...(knownCards.get(p) ?? []));
            }
          }
          const peerStatuses = new Map(
            (["peer-a", "peer-b", "peer-c"] as const).map((p) => [p, { label: p, connected: healthConnected.get(p) ?? true }]),
          );
          state = reconcileFederatedTodoSnapshot(state, {
            seq,
            response: { todos: liveTodos, unavailableInstances: unavailable, busyThreads },
            peerStatuses,
          });

          // Live cards returned in this snapshot are NEVER marked disconnected even when healthLags is true.
          if (step.kind === "live_todos") {
            expect(state.disconnectedInstanceIds.has(step.peer)).toBe(false);
          }
          // Busy peers retain their previously observed cards.
          if (step.kind === "busy" && !isOffline.has(step.peer)) {
            const expected = (knownCards.get(step.peer) ?? []).map((c) => c.id).sort();
            const actual = state.todos
              .filter((c) => c.federationTarget?.instanceId === step.peer)
              .map((c) => c.id)
              .sort();
            expect(actual).toEqual(expected);
          }
          // Disconnected peers stay flagged disconnected and retain last observed cards.
          for (const p of isOffline) {
            expect(state.disconnectedInstanceIds.has(p)).toBe(true);
          }
          expect(new Set(state.todos.map((c) => c.id)).size).toBe(state.todos.length);
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) },
    );
  });

  it("Scenario 6 (multi-thread sidebarPreparationItems MBT): prefers idle online over running/offline regardless of arrival order", () => {
    const threadKindArb = fc.constantFrom(
      "local_idle" as const,
      "local_running" as const,
      "remote_idle" as const,
      "remote_running" as const,
      "remote_offline" as const,
    );
    const pr = {
      provider: "github.com",
      org: "northwind",
      repo: "aster",
      number: 9,
      url: "https://github.com/northwind/aster/pull/9",
      title: "Shared PR",
      state: "passing" as const,
      lifecycleState: "open" as const,
    };

    fc.assert(
      fc.property(fc.array(threadKindArb, { minLength: 1, maxLength: 6 }), (kinds) => {
        const threads = kinds.map((kind, i) => {
          const isRemote = kind.startsWith("remote_");
          const isOffline = kind === "remote_offline";
          const isRunning = kind.endsWith("_running");
          return {
            id: `t-${i}`,
            source: "codex" as const,
            title: `T ${i}`,
            titleSource: "explicit" as const,
            threadStatus: isRunning ? "active" as const : "idle" as const,
            linkedDirectories: [{ id: `d-${i}`, kind: "local" as const, label: "Aster", path: `/p/${kind}/${i}` }],
            prs: [pr],
            ...(isRemote
              ? {
                  federation: {
                    ref: { target: { scope: "remote" as const, instanceId: `peer-${i}` }, backend: "codex" as const, threadId: `t-${i}` },
                    instanceLabel: `Host ${i}`,
                    peerStatus: isOffline ? "disconnected" as const : "connected" as const,
                  },
                }
              : {}),
          } as unknown as NavigationThreadSummary;
        });

        const items = sidebarPreparationItems(threads);
        expect(items).toHaveLength(1);
        const item = items[0]!;
        const hasOnline = kinds.some((k) => k !== "remote_offline");
        const hasIdleOnline = kinds.some((k) => k === "local_idle" || k === "remote_idle");
        if (!hasOnline) {
          expect(item.target).toBeUndefined();
          expect(item.reason).toContain("offline");
        } else {
          expect(item.reason).toBeUndefined();
          expect(item.target).toBeDefined();
          if (hasIdleOnline) {
            // Chosen default target must be an idle online thread, never an offline or running one.
            const chosenIdx = Number(item.target!.threadId.slice(2));
            expect(kinds[chosenIdx]).toMatch(/_idle$/);
            expect(item.projectKey).toBe(`directory:/p/${kinds[chosenIdx]}/${chosenIdx}`);
          } else {
            // Only running online threads exist.
            const chosenIdx = Number(item.target!.threadId.slice(2));
            expect(kinds[chosenIdx]).toMatch(/_running$/);
          }
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) },
    );
  });

  it("Scenario 7 (2D/3D scaling audit): filterProjectDecisionTodos + deriveCrossHostMorningHandoffs grow linearly O(H + T + R)", () => {
    const measurePipeline = (H: number, T: number, R: number) => {
      let reads = 0;
      const handoffs: FactoryHandoff[] = Array.from({ length: H }, (_, i) => new Proxy({
        kind: "pr" as const,
        projectKey: "directory:/aster",
        repositoryKey: "github.com/northwind/aster",
        prUrl: `https://github.com/northwind/aster/pull/${i + 1}`,
        number: i + 1,
        title: `PR #${i + 1}`,
        threadRef: `pwragent://thread/h-${i}?backend=codex`,
        acceptedAt: 1_790_000_000_000 - i,
      }, {
        get(target, prop, receiver) {
          if (prop === "prUrl") reads += 1;
          return Reflect.get(target, prop, receiver);
        },
      }));
      const todos: ThreadTodo[] = Array.from({ length: T }, (_, i) => new Proxy({
        id: `remote-todo:peer-a:t-${i}`,
        backend: "codex" as const,
        threadId: `rt-${i}`,
        kind: i % 3 === 0 ? "merge" as const : "handoff" as const,
        status: "open" as const,
        title: `Todo ${i}`,
        sourceProject: {
          key: "directory:/workspace/Aster",
          label: "Aster",
          path: "/workspace/Aster",
          repositoryKey: "github.com/northwind/aster",
        },
        action: i % 3 === 0
          ? { type: "merge_pull_request" as const, pullRequest: `https://github.com/northwind/aster/pull/${i + 1}` }
          : { type: "start_thread" as const, prompt: "Do work" },
        federationTarget: { scope: "remote" as const, instanceId: "peer-a" },
        createdAt: i + 1,
        updatedAt: i + 1,
      }, {
        get(target, prop, receiver) {
          if (prop === "threadId") reads += 1;
          return Reflect.get(target, prop, receiver);
        },
      }));
      const rows: FactoryRow[] = Array.from({ length: R }, (_, i) => new Proxy({
        key: `pr:r:${i + 1}`,
        lane: "Agents working" as const,
        title: `PR #${i + 1}`,
        context: `#${i + 1}`,
        reason: "Running on Mac Studio",
        pr: {
          number: i + 1,
          url: `https://github.com/northwind/aster/pull/${i + 1}`,
          title: `PR #${i + 1}`,
          lifecycle: "open" as const,
          draft: false,
          firstParty: true,
          localState: {
            threads: [{
              threadRef: `pwragent://thread/row-${i}?backend=codex&instanceId=peer-a`,
              running: true,
              snoozed: false,
              settled: false,
              instanceId: "peer-a",
              instanceLabel: "Mac Studio",
              peerStatus: "connected" as const,
            }],
            agentRunning: true,
            snoozed: false,
            settled: false,
          },
        },
      }, {
        get(target, prop, receiver) {
          if (prop === "pr") reads += 1;
          return Reflect.get(target, prop, receiver);
        },
      }));

      const matched = filterProjectDecisionTodos(todos, {
        projectKey: "directory:/aster",
        projectRepositoryKeys: ["github.com/northwind/aster"],
        recent: handoffs,
        rows,
      });
      const index = buildHandoffStatusIndex(matched, rows);
      const derived = deriveCrossHostMorningHandoffs({
        rows,
        cards: matched,
        optimisticHandoffs: handoffs,
        statusIndex: index,
        peerLabels: new Map([["peer-a", "Mac Studio"]]),
        disconnectedInstanceIds: new Set(),
      });
      expect(derived.length).toBeGreaterThan(0);
      return reads;
    };

    const s1 = measurePipeline(40, 40, 40);
    const s2 = measurePipeline(80, 80, 80);
    const s3 = measurePipeline(160, 160, 160);
    // Doubling ALL THREE dimensions simultaneously must stay ~2x (never 4x quadratic!).
    expect(s2 / s1).toBeLessThanOrEqual(2.2);
    expect(s3 / s2).toBeLessThanOrEqual(2.2);
  });
});
