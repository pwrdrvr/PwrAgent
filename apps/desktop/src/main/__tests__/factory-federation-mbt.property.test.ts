import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  FederationConnectionState,
  FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { collectFactoryLocalPrStates } from "../factory/factory-local-pr-state";
import {
  FederatedThreadTodoService,
  type FederatedThreadTodoPeer,
  type ThreadTodoRemoteRequest,
} from "../federation/federation-thread-todos";
import {
  hydrateThreadTodosProjectIdentity,
  type ThreadTodoProjectCandidate,
} from "../thread-todos/thread-todo-projects";

const REPO = { host: "github.com" as const, owner: "northwind-labs", name: "Aster" };
const HEAD = "a".repeat(40);

type PeerBehavior = "ok" | "busy" | "unavailable" | "error";

function makeStubLocalOps(localTodos: ThreadTodo[] = []) {
  return {
    listTodos: vi.fn(async () => ({ todos: localTodos })),
    listReviews: vi.fn(() => ({ reviews: [] })),
    updateReview: vi.fn(() => ({ review: {} as never })),
    readReviewAutoFix: vi.fn(() => ({ status: { armedTurnIds: [], runs: {} } })),
    disarmReviewAutoFix: vi.fn(() => ({ disarmed: true, status: { armedTurnIds: [], runs: {} } })),
    resolveTodo: vi.fn(() => ({ todo: {} as never })),
    resolveTodosBatch: vi.fn(() => ({ todos: [] })),
    viewerStart: vi.fn(async () => ({ todo: {} as never })),
    runAction: vi.fn(async () => ({ todo: {} as never })),
    listProjects: vi.fn(async () => ({ projects: [] })),
    setItemChecked: vi.fn(() => ({ todo: {} as never })),
    setProject: vi.fn(async () => ({ todo: {} as never })),
    setAccess: vi.fn(() => ({ todo: {} as never })),
    raisePlan: vi.fn(async () => ({ todo: {} as never })),
    reviewCiDeployment: vi.fn(async () => ({ todo: {} as never })),
    snapshotFeed: vi.fn(async () => ({ epoch: "local", revision: 0, todos: localTodos })),
    listDispatchEnvironments: vi.fn(async () => ({
      projectFound: true,
      environments: [],
      defaultSource: "none" as const,
    })),
  };
}

describe("Factory Federation main-process MBT & scaling audit", () => {
  // Pinned counterexample: connected peer returning navigation_busy under includeConnectedPeers
  // must report in busyThreads (preserving last observed cards) instead of failing into errors.
  it("pinned: connected peer returning navigation_busy reports busyThreads without dropping into errors", async () => {
    const local = makeStubLocalOps();
    const onUnavailable = vi.fn();
    const remote = vi.fn(async () => {
      throw Object.assign(
        new Error("handler_failed: [navigation_busy] Navigation read deadline expired."),
        { code: "handler_failed" },
      );
    }) as unknown as ThreadTodoRemoteRequest;
    const service = new FederatedThreadTodoService({
      local,
      remote,
      onUnavailable,
      mountedThreads: async () => [],
      federationPeers: () => [{
        instanceId: "peer-busy",
        label: "Mac Studio",
        status: "connected",
        capabilities: ["thread_detail"],
      }],
    });

    const response = await service.request("listTodos", { status: "open", includeConnectedPeers: true });
    expect(response.errors).toBeUndefined();
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(response.busyThreads?.some((entry) => entry.federationTarget.instanceId === "peer-busy")).toBe(true);
  });

  it("Scenario 1 (multi-peer churn MBT): queries each connected peer once, strips includeConnectedPeers, and classifies busy/unavailable/unsupported accurately", async () => {
    const peerSpecArb = fc.record({
      status: fc.constantFrom("connected", "disconnected", "connecting", "degraded"),
      hasThreadDetail: fc.boolean(),
      behavior: fc.constantFrom<PeerBehavior>("ok", "busy", "unavailable", "error"),
      cardCount: fc.integer({ min: 0, max: 3 }),
      mountCount: fc.integer({ min: 0, max: 3 }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(peerSpecArb, { minLength: 1, maxLength: 5 }),
        async (peerSpecs) => {
          const peers: FederatedThreadTodoPeer[] = peerSpecs.map((spec, idx) => ({
            instanceId: `peer-${idx}`,
            label: `Host ${idx}`,
            status: spec.status,
            capabilities: spec.hasThreadDetail ? ["thread_detail", "turn_control"] : [],
          }));
          const mounts = peerSpecs.flatMap((spec, idx) =>
            Array.from({ length: spec.mountCount }, (_, m) => ({
              target: { scope: "remote" as const, instanceId: `peer-${idx}` },
              backend: "codex" as const,
              threadId: `mounted-${idx}-${m}`,
            })),
          );

          const rpcCallsByPeer = new Map<string, number>();
          const remote = vi.fn(async (target: FederationRemoteTarget, operation: string, req: Record<string, unknown>) => {
            expect(operation).toBe("listTodos");
            expect(req.includeConnectedPeers).toBeUndefined();
            rpcCallsByPeer.set(target.instanceId, (rpcCallsByPeer.get(target.instanceId) ?? 0) + 1);
            const idx = Number(target.instanceId.slice("peer-".length));
            const spec = peerSpecs[idx]!;
            if (spec.behavior === "busy") {
              throw Object.assign(new Error("handler_failed: [navigation_busy] busy"), { code: "handler_failed" });
            }
            if (spec.behavior === "unavailable") {
              throw Object.assign(new Error("FEDERATION_PEER_UNAVAILABLE: offline"), { code: "FEDERATION_PEER_UNAVAILABLE" });
            }
            if (spec.behavior === "error") {
              throw new Error("disk io failed");
            }
            return {
              todos: Array.from({ length: spec.cardCount }, (_, c): ThreadTodo => ({
                id: `card-${c}`,
                backend: "codex",
                threadId: `t-${idx}-${c}`,
                kind: "reminder",
                status: "open",
                title: `Card ${idx}-${c}`,
                createdAt: c + 1,
                updatedAt: c + 1,
              })),
            };
          }) as unknown as ThreadTodoRemoteRequest;

          const service = new FederatedThreadTodoService({
            local: makeStubLocalOps(),
            remote,
            mountedThreads: async () => mounts,
            federationPeers: () => peers,
          });

          const response = await service.request("listTodos", { status: "open", includeConnectedPeers: true });
          const unavailableById = new Map((response.unavailableInstances ?? []).map((u) => [u.instanceId, u.reason]));
          const busyIds = new Set((response.busyThreads ?? []).map((b) => b.federationTarget.instanceId));

          for (let idx = 0; idx < peerSpecs.length; idx += 1) {
            const spec = peerSpecs[idx]!;
            const peerId = `peer-${idx}`;
            const calls = rpcCallsByPeer.get(peerId) ?? 0;
            if (spec.status !== "connected") {
              expect(calls).toBe(0);
              expect(unavailableById.get(peerId)).toBe("disconnected");
            } else if (!spec.hasThreadDetail) {
              expect(calls).toBe(0);
              expect(unavailableById.get(peerId)).toBe("unsupported");
            } else {
              // Strictly 1 RPC per connected peer regardless of mountCount!
              expect(calls).toBe(1);
              if (spec.behavior === "busy") {
                expect(busyIds.has(peerId)).toBe(true);
              } else if (spec.behavior === "unavailable") {
                expect(unavailableById.get(peerId)).toBe("disconnected");
              } else if (spec.behavior === "ok") {
                const peerCards = response.todos.filter((todo) => todo.federationTarget?.instanceId === peerId);
                expect(peerCards).toHaveLength(spec.cardCount);
              }
            }
          }
          expect(new Set(response.todos.map((t) => t.id)).size).toBe(response.todos.length);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  it("Scenario 2 (PR ownership MBT): offline remote threads never claim agentRunning, duplicates deduplicate, and online sorts before offline", async () => {
    const peerStatusArb = fc.constantFrom<FederationConnectionState>(
      "connected",
      "connecting",
      "degraded",
      "disconnected",
      "disabled",
    );
    const threadSpecArb = fc.record({
      peerIdx: fc.integer({ min: 0, max: 3 }),
      threadNum: fc.integer({ min: 1, max: 4 }),
      prNum: fc.integer({ min: 1, max: 3 }),
      status: fc.constantFrom<"active" | "idle">("active", "idle"),
      peerStatus: peerStatusArb,
      archived: fc.boolean(),
      duplicate: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(threadSpecArb, { minLength: 1, maxLength: 14 }),
        async (specs) => {
          const federated: NavigationThreadSummary[] = [];
          for (const spec of specs) {
            const peerId = `peer-${spec.peerIdx}`;
            const threadId = `t-${spec.threadNum}`;
            const entry = {
              id: threadId,
              source: "codex" as const,
              title: `Thread ${threadId}`,
              titleSource: "explicit" as const,
              directoryKey: "directory:/workspace/Aster",
              linkedDirectories: [],
              threadStatus: spec.status,
              ...(spec.archived ? { archivedAt: 100 } : {}),
              federation: {
                ref: { target: { scope: "remote" as const, instanceId: peerId }, backend: "codex" as const, threadId },
                instanceLabel: `Host ${spec.peerIdx}`,
                peerStatus: spec.peerStatus,
              },
              prs: [{
                provider: "github.com",
                org: REPO.owner,
                repo: REPO.name,
                number: spec.prNum,
                url: `https://github.com/${REPO.owner}/${REPO.name}/pull/${spec.prNum}`,
                state: "passing" as const,
                lifecycleState: "open" as const,
              }],
            } as unknown as NavigationThreadSummary;
            federated.push(entry);
            if (spec.duplicate) federated.push({ ...entry });
          }

          const states = await collectFactoryLocalPrStates(
            REPO,
            [{ number: 1, headOid: HEAD }, { number: 2, headOid: HEAD }, { number: 3, headOid: HEAD }],
            10_000,
            {
              linkedThreadKeys: () => undefined,
              readOverlays: async () => ({}),
              isArchived: () => false,
              hasActiveTurn: () => false,
              liveReviews: () => [],
              iterateThreadReviews: () => [],
              federatedThreads: () => federated,
            },
          );

          const nonArchivedRefsByPr = new Map<number, Set<string>>();
          const archivedOnlyRefsByPr = new Map<number, Set<string>>();
          for (const spec of specs) {
            const ref = `pwragent://thread/t-${spec.threadNum}?backend=codex&instanceId=peer-${spec.peerIdx}`;
            if (!spec.archived) {
              let set = nonArchivedRefsByPr.get(spec.prNum);
              if (!set) {
                set = new Set();
                nonArchivedRefsByPr.set(spec.prNum, set);
              }
              set.add(ref);
            }
          }
          for (const spec of specs) {
            const ref = `pwragent://thread/t-${spec.threadNum}?backend=codex&instanceId=peer-${spec.peerIdx}`;
            if (spec.archived && !nonArchivedRefsByPr.get(spec.prNum)?.has(ref)) {
              let set = archivedOnlyRefsByPr.get(spec.prNum);
              if (!set) {
                set = new Set();
                archivedOnlyRefsByPr.set(spec.prNum, set);
              }
              set.add(ref);
            }
          }

          for (const prNum of [1, 2, 3]) {
            const state = states.get(prNum);
            const expectedLive = nonArchivedRefsByPr.get(prNum);
            if (!expectedLive || expectedLive.size === 0) {
              expect(state).toBeUndefined();
              continue;
            }
            expect(state).toBeDefined();
            const resolvedState = state!;
            const refs = resolvedState.threads.map((t) => t.threadRef);
            expect(new Set(refs).size).toBe(refs.length);
            const archivedOnly = archivedOnlyRefsByPr.get(prNum);
            for (const ref of refs) {
              expect(archivedOnly?.has(ref) ?? false).toBe(false);
              expect(expectedLive.has(ref)).toBe(true);
            }
            const statusRank = (entry: (typeof resolvedState.threads)[number]) =>
              entry.running ? 0 : (!entry.snoozed && !entry.settled) ? 1 : entry.snoozed ? 2 : 3;
            const offlineBit = (entry: (typeof resolvedState.threads)[number]) =>
              !entry.instanceId || !entry.peerStatus || entry.peerStatus === "connected" ? 0 : 1;
            for (let index = 0; index < resolvedState.threads.length; index += 1) {
              const thread = resolvedState.threads[index]!;
              if (thread.peerStatus && thread.peerStatus !== "connected") {
                expect(thread.running).toBe(false);
              }
              if (index > 0) {
                const prev = resolvedState.threads[index - 1]!;
                const prevRank = statusRank(prev);
                const currRank = statusRank(thread);
                expect(prevRank).toBeLessThanOrEqual(currRank);
                if (prevRank === currRank) {
                  expect(offlineBit(prev)).toBeLessThanOrEqual(offlineBit(thread));
                }
              }
            }
            const hasRunning = resolvedState.threads.some((t) => t.running);
            expect(resolvedState.agentRunning).toBe(hasRunning);
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  it("Scenario 3 (2D scaling audit): verifies O(P) peer RPCs, O(F + R) federated PR folding, and O(P + T) repository hydration", async () => {
    // 1. Peer RPC count stays O(P), independent of mounts-per-peer M.
    for (const [P, M] of [[4, 4], [8, 8], [16, 16]] as const) {
      let rpcCount = 0;
      const peers: FederatedThreadTodoPeer[] = Array.from({ length: P }, (_, p) => ({
        instanceId: `peer-${p}`,
        label: `Peer ${p}`,
        status: "connected",
        capabilities: ["thread_detail"],
      }));
      const mounts = Array.from({ length: P * M }, (_, i) => ({
        target: { scope: "remote" as const, instanceId: `peer-${i % P}` },
        backend: "codex" as const,
        threadId: `mount-${i}`,
      }));
      const service = new FederatedThreadTodoService({
        local: makeStubLocalOps(),
        remote: (async () => {
          rpcCount += 1;
          return { todos: [] };
        }) as unknown as ThreadTodoRemoteRequest,
        mountedThreads: async () => mounts,
        federationPeers: () => peers,
      });
      await service.request("listTodos", { status: "open", includeConnectedPeers: true });
      expect(rpcCount).toBe(P);
    }

    // 2. Federated PR folding scales linearly O(F + R) when doubling BOTH F and R.
    const measurePrFoldingReads = async (F: number, R: number) => {
      let threadReads = 0;
      const federated = Array.from({ length: F }, (_, i) => new Proxy({
        id: `rt-${i}`,
        source: "codex" as const,
        title: `T ${i}`,
        titleSource: "explicit" as const,
        directoryKey: "directory:/workspace/Aster",
        linkedDirectories: [],
        threadStatus: i % 5 === 0 ? "active" as const : "idle" as const,
        federation: {
          ref: { target: { scope: "remote" as const, instanceId: `peer-${i % 4}` }, backend: "codex" as const, threadId: `rt-${i}` },
          instanceLabel: `Peer ${i % 4}`,
          peerStatus: "connected" as const,
        },
        prs: [{
          provider: "github.com",
          org: REPO.owner,
          repo: REPO.name,
          number: (i % R) + 1,
          url: `https://github.com/${REPO.owner}/${REPO.name}/pull/${(i % R) + 1}`,
          state: "passing" as const,
          lifecycleState: "open" as const,
        }],
      }, {
        get(target, prop, receiver) {
          if (prop === "prs") threadReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      })) as unknown as NavigationThreadSummary[];
      const prs = Array.from({ length: R }, (_, i) => ({ number: i + 1, headOid: HEAD }));
      await collectFactoryLocalPrStates(REPO, prs, 10_000, {
        linkedThreadKeys: () => undefined,
        readOverlays: async () => ({}),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
        federatedThreads: () => federated,
      });
      return threadReads;
    };
    const rSmall = await measurePrFoldingReads(40, 10);
    const rMed = await measurePrFoldingReads(80, 20);
    const rLarge = await measurePrFoldingReads(160, 40);
    // Strict linear growth (2x when both F and R double, never 4x quadratic!).
    expect(rMed / rSmall).toBeLessThanOrEqual(2.2);
    expect(rLarge / rMed).toBeLessThanOrEqual(2.2);

    // 3. Repository hydration scales O(P + T) when doubling both P and T.
    const measureHydrationReads = (P: number, T: number) => {
      let keyReads = 0;
      const candidates: ThreadTodoProjectCandidate[] = Array.from({ length: P }, (_, p) => new Proxy({
        key: `directory:/src/repo-${p}`,
        label: `repo-${p}`,
        kind: "directory" as const,
        path: `/src/repo-${p}`,
        repositoryKey: `github.com/org/repo-${p}`,
      }, {
        get(target, prop, receiver) {
          if (prop === "key") keyReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      }));
      const todos: ThreadTodo[] = Array.from({ length: T }, (_, t) => ({
        id: `todo-${t}`,
        backend: "codex",
        threadId: `th-${t}`,
        kind: "reminder",
        status: "open",
        title: `Card ${t}`,
        sourceProject: { key: `directory:/src/repo-${t % P}`, label: `repo-${t % P}`, path: `/src/repo-${t % P}` },
        createdAt: t + 1,
        updatedAt: t + 1,
      }));
      const hydrated = hydrateThreadTodosProjectIdentity(todos, candidates);
      expect(hydrated[0]?.sourceProject?.repositoryKey).toBe("github.com/org/repo-0");
      return keyReads;
    };
    const hSmall = measureHydrationReads(50, 100);
    const hMed = measureHydrationReads(100, 200);
    const hLarge = measureHydrationReads(200, 400);
    expect(hMed / hSmall).toBeLessThanOrEqual(2.2);
    expect(hLarge / hMed).toBeLessThanOrEqual(2.2);
  });
});
