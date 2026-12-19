import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { applyThreadReactionMutation, MAX_THREAD_REACTIONS } from "@pwragent/shared/thread-reactions";
import { PwrAgentFederatedThreadInspectionError } from "../agent-tools/pwragent-thread-agent-tools";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { getDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { detailReadKey } from "../app-server/detail-admission";
import { getDesktopNavigationQueryPool, resetDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { createFederatedThreadReactionsHandler } from "../federation/federated-thread-reactions-service";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { CountingBackendClient } from "./fixtures/thread-read-harness";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const serviceBindings = vi.hoisted(() => ({
  registry: undefined as DesktopBackendRegistry | undefined,
  overlayStore: undefined as SqliteOverlayStore | undefined,
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => serviceBindings.registry,
  getExistingDesktopBackendRegistry: () => serviceBindings.registry,
}));
vi.mock("../storage/desktop-overlay-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage/desktop-overlay-store")>()),
  getDesktopOverlayStore: () => serviceBindings.overlayStore,
}));

const openRegistries: DesktopBackendRegistry[] = [];
const openDbs: Array<{ db: StateDb; tempDir: string }> = [];

afterEach(async () => {
  await Promise.all(openRegistries.splice(0).map((registry) => registry.close()));
  for (const { db, tempDir } of openDbs.splice(0)) {
    db.close();
    removeTempStateDbDir(tempDir);
  }
  serviceBindings.registry = undefined;
  serviceBindings.overlayStore = undefined;
  resetAppServerServiceForTests();
  resetDesktopNavigationQueryPool();
});

function makeThreadSummary(id: string): AppServerThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    updatedAt: 5_000,
    linkedDirectories: [],
  };
}

function setupLocalFixture(threadIds: readonly string[]) {
  const temp = createTempStateDb("pwragent-reactions-mbt-");
  const db = StateDb.open(temp.dbPath);
  openDbs.push({ db, tempDir: temp.tempDir });
  const overlayStore = new SqliteOverlayStore(db);
  const codexClient = new CountingBackendClient(threadIds.map((id) => makeThreadSummary(id)));
  const registry = createDesktopBackendRegistry({
    codexClient: codexClient as never,
    overlayStore,
  });
  openRegistries.push(registry);
  serviceBindings.registry = registry;
  serviceBindings.overlayStore = overlayStore;
  resetAppServerServiceForTests();
  const appServer = getDesktopAppServerService();
  registry.setAgentThreadActions({
    archiveThread: vi.fn(),
    setThreadPin: vi.fn(),
    markThreadSeen: vi.fn(),
    mutateThreadReactions: (request) => appServer.mutateThreadReactions(request),
  });
  const events: AgentEvent[] = [];
  const unsubscribe = registry.onEvent((event) => {
    events.push(event);
  });
  const listThreadsSpy = vi.spyOn(registry, "listThreads");
  const handleInspection = (request: Parameters<ReturnType<typeof registryModules>["threadInspectionTools"]["handleThreadInspectionRequest"]>[0]) =>
    registryModules(registry).threadInspectionTools.handleThreadInspectionRequest(request);
  return { dbPath: temp.dbPath, overlayStore, codexClient, registry, appServer, events, unsubscribe, handleInspection, listThreadsSpy };
}

const EMOJI_POOL = ["👀", "🚀", "🔥", "❤", "❤️", "✅"] as const;
const emojiArb = fc.constantFrom(...EMOJI_POOL);

type LocalCommand =
  | { kind: "tool_get"; target: "caller" | "sibling" }
  | { kind: "tool_add"; target: "caller" | "sibling"; emojis: string[]; dryRun: boolean }
  | { kind: "tool_remove"; target: "caller" | "sibling"; emojis: string[]; dryRun: boolean }
  | { kind: "tool_set"; target: "caller" | "sibling"; emojis: string[]; dryRun: boolean }
  | { kind: "tool_clear"; target: "caller" | "sibling"; dryRun: boolean }
  | { kind: "ui_toggle"; target: "caller" | "sibling"; emoji: string; present: boolean };

const localCommandArb: fc.Arbitrary<LocalCommand> = fc.oneof(
  fc.record({ kind: fc.constant("tool_get" as const), target: fc.constantFrom("caller" as const, "sibling" as const) }),
  fc.record({
    kind: fc.constant("tool_add" as const),
    target: fc.constantFrom("caller" as const, "sibling" as const),
    emojis: fc.array(emojiArb, { minLength: 1, maxLength: 3 }),
    dryRun: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("tool_remove" as const),
    target: fc.constantFrom("caller" as const, "sibling" as const),
    emojis: fc.array(emojiArb, { minLength: 1, maxLength: 3 }),
    dryRun: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("tool_set" as const),
    target: fc.constantFrom("caller" as const, "sibling" as const),
    emojis: fc.array(emojiArb, { minLength: 0, maxLength: 3 }),
    dryRun: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("tool_clear" as const),
    target: fc.constantFrom("caller" as const, "sibling" as const),
    dryRun: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("ui_toggle" as const),
    target: fc.constantFrom("caller" as const, "sibling" as const),
    emoji: emojiArb,
    present: fc.boolean(),
  }),
);

async function replayLocalCommands(commands: readonly LocalCommand[]): Promise<void> {
  const { overlayStore, codexClient, appServer, events, unsubscribe, handleInspection, listThreadsSpy } = setupLocalFixture([
    "thread-caller",
    "thread-sibling",
  ]);
  // Seed an overlay row on the sibling thread (as real threads have from normal activity)
  // so we also verify zero unnecessary listThreads scans during reaction mutations.
  await overlayStore.markThreadSeen({
    backend: "codex",
    threadId: "thread-sibling",
    seenAt: 1_000,
    seenUpdatedAt: 1_000,
  });

  const model: Record<"caller" | "sibling", string[]> = { caller: [], sibling: [] };
  const idFor = (target: "caller" | "sibling") => (target === "caller" ? "thread-caller" : "thread-sibling");
  const context = { backend: "codex" as const, threadId: "thread-caller" };

  try {
    for (const [step, cmd] of commands.entries()) {
      const threadId = idFor(cmd.target);
      const eventsBefore = events.filter((e) => e.notification.method === "thread/reactions/updated").length;
      const listBefore = listThreadsSpy.mock.calls.length;
      const providerListBefore = codexClient.listCalls.length;

      if (cmd.kind === "ui_toggle") {
        const expected = applyThreadReactionMutation(
          model[cmd.target],
          cmd.present
            ? { action: "add", emojis: [cmd.emoji] }
            : { action: "remove", emojis: [cmd.emoji] },
        );
        if (!expected.ok) throw new Error(expected.message);
        const response = await appServer.setThreadReaction({
          backend: "codex",
          threadId,
          emoji: cmd.emoji,
          present: cmd.present,
        });
        model[cmd.target] = expected.reactions;
        expect(response.reactions, `step ${step}: ui_toggle`).toEqual(model[cmd.target]);
      } else if (cmd.kind === "tool_get") {
        const response = await handleInspection({
          operation: "manage_thread_reactions",
          context,
          args: {
            action: "get",
            ...(cmd.target === "sibling" ? { threadId } : {}),
          },
        });
        expect(response.ok, `step ${step}: tool_get`).toBe(true);
        if (response.ok && "threadReactions" in response.data) {
          expect(response.data.threadReactions.reactions).toEqual(model[cmd.target]);
          expect(response.data.threadReactions.changed).toBe(false);
        }
        expect(
          events.filter((e) => e.notification.method === "thread/reactions/updated").length,
          `step ${step}: get must not broadcast`,
        ).toBe(eventsBefore);
        // Existing overlay row or caller fast path must not scan listThreads.
        expect(listThreadsSpy.mock.calls.length, `step ${step}: get listThreads calls`).toBe(listBefore);
        expect(codexClient.listCalls.length, `step ${step}: get provider listCalls`).toBe(providerListBefore);
      } else {
        const mutation = cmd.kind === "tool_clear"
          ? { action: "clear" as const }
          : {
              action: cmd.kind.replace("tool_", "") as "add" | "remove" | "set",
              emojis: cmd.emojis,
            };
        const expected = applyThreadReactionMutation(model[cmd.target], mutation, {
          maxReactions: MAX_THREAD_REACTIONS,
        });
        if (!expected.ok) throw new Error(expected.message);

        const response = await handleInspection({
          operation: "manage_thread_reactions",
          context,
          args: {
            action: mutation.action,
            ...(mutation.action !== "clear" ? { emojis: mutation.emojis } : {}),
            ...(cmd.target === "sibling" ? { threadId } : {}),
            dryRun: cmd.dryRun,
          },
        });
        expect(response.ok, `step ${step}: ${cmd.kind}`).toBe(true);
        if (response.ok && "threadReactions" in response.data) {
          expect(response.data.threadReactions.previousReactions).toEqual(expected.previousReactions);
          expect(response.data.threadReactions.reactions).toEqual(expected.reactions);
          expect(response.data.threadReactions.changed).toBe(expected.changed);
          expect(response.data.threadReactions.dryRun).toBe(cmd.dryRun);
        }
        if (!cmd.dryRun) {
          model[cmd.target] = expected.reactions;
        }
        const eventsAfter = events.filter((e) => e.notification.method === "thread/reactions/updated");
        const expectedDelta = !cmd.dryRun && expected.changed ? 1 : 0;
        expect(eventsAfter.length - eventsBefore, `step ${step}: broadcast delta`).toBe(expectedDelta);
        if (expectedDelta === 1) {
          expect(eventsAfter.at(-1)?.notification.params).toEqual({
            threadId,
            reactions: model[cmd.target],
          });
        }
        // Existing overlay row or caller fast path must not scan listThreads.
        expect(listThreadsSpy.mock.calls.length, `step ${step}: mutation listThreads calls`).toBe(listBefore);
        expect(codexClient.listCalls.length, `step ${step}: mutation provider listCalls`).toBe(providerListBefore);
      }

      const persisted = await overlayStore.getThreadOverlayState({ backend: "codex", threadId });
      expect(persisted?.reactions ?? [], `step ${step}: sqlite agrees with model`).toEqual(model[cmd.target]);
    }

    // Final cross-layer check: get_thread_status and search_threads agree with model for both threads.
    const searched = await handleInspection({
      operation: "search_threads",
      context,
      args: { backend: "codex", query: "Thread", includeRemote: false, limit: 10 },
    });
    expect(searched.ok).toBe(true);
    const searchedById = new Map(
      searched.ok && "threads" in searched.data
        ? searched.data.threads.map((thread) => [thread.threadId, thread.reactions ?? []])
        : [],
    );

    for (const target of ["caller", "sibling"] as const) {
      const targetId = idFor(target);
      const status = await handleInspection({
        operation: "get_thread_status",
        context,
        args: { backend: "codex", threadId: targetId, includeRemote: false },
      });
      expect(status.ok).toBe(true);
      if (status.ok && "thread" in status.data) {
        expect(status.data.thread.reactions ?? [], `get_thread_status ${targetId}`).toEqual(model[target]);
      }
      expect(searchedById.get(targetId), `search_threads ${targetId}`).toEqual(model[target]);
    }
  } finally {
    unsubscribe();
  }
}

describe("thread reactions model-based and scaling invariants", () => {
  // Pinned counterexample: targeting a sibling local thread that already has an overlay row
  // previously invoked readThreadInspectionSummaryForMutation (scanning listThreads) before
  // checking getThreadOverlayState.
  it("avoids listThreads scans when targeting a local thread with an overlay row", () =>
    replayLocalCommands([
      { kind: "tool_add", target: "sibling", emojis: ["👀"], dryRun: false },
      { kind: "tool_get", target: "sibling" },
    ]));

  it("local owner, SQLite overlay, broadcasts, and get_thread_status agree with the reference model", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(localCommandArb, { minLength: 1, maxLength: 18, size: "max" }),
        replayLocalCommands,
      ),
      { numRuns: 5 },
    );
  });

  // Pinned counterexample: when remote selectedDetail is failed, unresolved, denied, or deleted,
  // federated-thread-reactions-service previously defaulted currentReactions to [] and silently
  // returned [] for get or skipped removals on set/clear.
  it("refuses to fabricate empty reactions when remote selectedDetail is failed, denied, unresolved, or deleted", async () => {
    const peerTarget = { scope: "remote" as const, instanceId: "peer-1" };
    const cases: Array<{
      label: string;
      detail: Partial<NavigationSelectedDetailResponse>;
      expected: "undefined" | "peer_unavailable" | "forbidden";
    }> = [
      {
        label: "readiness failed",
        detail: { readiness: "failed", identity: "present", thread: undefined },
        expected: "peer_unavailable",
      },
      {
        label: "identity unresolved",
        detail: { readiness: "ready", identity: "unresolved", thread: undefined },
        expected: "peer_unavailable",
      },
      {
        label: "identity present but thread omitted",
        detail: { readiness: "ready", identity: "present", thread: undefined },
        expected: "peer_unavailable",
      },
      {
        label: "identity denied",
        detail: { readiness: "ready", identity: "denied", thread: undefined },
        expected: "forbidden",
      },
      {
        label: "identity deleted",
        detail: { readiness: "ready", identity: "deleted", thread: undefined },
        expected: "undefined",
      },
    ];

    for (const testCase of cases) {
      resetDesktopNavigationQueryPool();
      const setThreadReaction = vi.fn();
      const runtime = {
        connectedPeerTargets: () => [{
          target: peerTarget,
          label: "Remote Mac",
          capabilities: ["thread_navigation" as const, "thread_detail" as const],
        }],
        health: vi.fn(async () => ({ peers: [] })),
        remoteBackend: vi.fn(() => ({
          resolveThread: vi.fn(async () => ({
            thread: { id: "remote-1", title: "Remote", titleSource: "explicit", source: "codex", updatedAt: 1, linkedDirectories: [] },
          })),
          setThreadReaction,
        })),
        remoteNavigationSelectedDetail: vi.fn(async () => ({
          protocol: 2 as const,
          ref: { backend: "codex" as const, threadId: "remote-1", ownerInstanceId: "peer-1" },
          revision: "rev-1",
          readiness: "ready" as const,
          identity: "present" as const,
          ...testCase.detail,
        })),
      };
      const handler = createFederatedThreadReactionsHandler({ runtime: () => runtime as never });

      for (const request of [
        { backend: "codex" as const, threadId: "remote-1", instanceId: "peer-1", dryRun: false },
        { backend: "codex" as const, threadId: "remote-1", instanceId: "peer-1", dryRun: false, mutation: { action: "clear" as const } },
        { backend: "codex" as const, threadId: "remote-1", instanceId: "peer-1", dryRun: false, mutation: { action: "set" as const, emojis: ["🚀"] } },
      ]) {
        if (testCase.expected === "undefined") {
          await expect(handler(request), testCase.label).resolves.toBeUndefined();
        } else {
          await expect(handler(request), testCase.label).rejects.toSatisfy(
            (error: unknown) =>
              error instanceof PwrAgentFederatedThreadInspectionError && error.code === testCase.expected,
          );
        }
      }
      expect(setThreadReaction, `${testCase.label} must never mutate peer`).not.toHaveBeenCalled();
    }
  });

  it("requires authoritative reaction state before reading or changing an archived thread", async () => {
    const target = { scope: "remote", instanceId: "peer-1" } as const;
    const thread = makeThreadSummary("archived");
    const request = { backend: "codex", threadId: thread.id, instanceId: target.instanceId, dryRun: false } as const;
    const link = {
      protocol: 2, revision: "link", identity: "archived", readiness: "ready",
      ref: { backend: request.backend, threadId: thread.id, ownerInstanceId: target.instanceId },
      thread: { ...thread, inbox: { inInbox: false } },
    } as const;
    const setThreadReaction = vi.fn(async () => ({ reactions: [] }));
    const runtime = {
      connectedPeerTargets: () => [{ target, label: "Peer", capabilities: ["thread_navigation", "thread_detail"] }],
      remoteBackend: () => ({
        resolveThread: async () => ({}), lookupArchivedThreads: async () => ({ threads: [thread] }), setThreadReaction,
      }),
      remoteNavigationSelectedDetail: vi.fn(async (): Promise<NavigationSelectedDetailResponse> => link),
    };
    const handler = createFederatedThreadReactionsHandler({ runtime: () => runtime as never });
    const remove = { ...request, mutation: { action: "remove" as const, emojis: ["👀"] } };
    await expect(handler(request)).rejects.toMatchObject({ code: "peer_unavailable" });
    await expect(handler(remove)).rejects.toMatchObject({ code: "peer_unavailable" });
    await expect(handler({ ...request, mutation: { action: "add", emojis: ["🚀"] } }))
      .rejects.toMatchObject({ code: "peer_unavailable" });
    expect(setThreadReaction).not.toHaveBeenCalled();
    runtime.remoteNavigationSelectedDetail.mockResolvedValue({
      ...link, revision: "full", collections: [], thread: { ...link.thread, reactions: ["👀"] },
    });
    await expect(handler(request)).resolves.toMatchObject({ reactions: ["👀"] });
    await expect(handler(remove)).resolves.toMatchObject({ changed: true, reactions: [] });
    expect(setThreadReaction).toHaveBeenCalledOnce();
  });

  // Pinned counterexample: an in-flight detail read that started before a remote reaction mutation
  // finished must be invalidated so a follow-up manage_thread_reactions read starts a fresh read
  // instead of coalescing onto the stale in-flight read.
  it("invalidates in-flight NavigationQueryPool detail reads after remote reaction mutations and passes a bounded deadline", async () => {
    resetDesktopNavigationQueryPool();
    const peerTarget = { scope: "remote" as const, instanceId: "peer-1" };
    const ref = { backend: "codex" as const, threadId: "remote-race", ownerInstanceId: "peer-1" };
    let remoteState = ["👀"];
    const deadlines: Array<number | undefined> = [];

    let releaseStaleRead: ((response: NavigationSelectedDetailResponse) => void) | undefined;
    let staleReaderPromise: Promise<NavigationSelectedDetailResponse> | undefined;
    let detailCall = 0;
    const makeDetail = (reactions: string[], revision: string): NavigationSelectedDetailResponse => ({
      protocol: 2,
      ref,
      revision,
      readiness: "ready",
      identity: "present",
      thread: {
        id: "remote-race",
        title: "Remote Race",
        titleSource: "explicit",
        source: "codex",
        updatedAt: 5_000,
        linkedDirectories: [],
        reactions: [...reactions],
      } as unknown as NavigationSelectedDetailResponse["thread"],
    });

    const pool = getDesktopNavigationQueryPool();
    const runtime = {
      connectedPeerTargets: () => [{
        target: peerTarget,
        label: "Remote Mac",
        capabilities: ["thread_navigation" as const, "thread_detail" as const],
      }],
      health: vi.fn(async () => ({ peers: [] })),
      remoteBackend: vi.fn(() => ({
        resolveThread: vi.fn(async () => ({
          thread: { id: "remote-race", title: "Remote Race", titleSource: "explicit", source: "codex", updatedAt: 5_000, linkedDirectories: [] },
        })),
        setThreadReaction: vi.fn(
          async (
            params: { emoji: string; present: boolean },
            rpcOptions?: { deadlineAt?: number },
          ) => {
            deadlines.push(rpcOptions?.deadlineAt);
            // Simulate a concurrent renderer detail read starting right before the write lands.
            if (!staleReaderPromise) {
              staleReaderPromise = pool.readExact({
                kind: "detail",
                consumerId: "renderer-sidebar",
                owner: peerTarget,
                ...detailReadKey({ protocol: 2, ref, federationTarget: peerTarget }),
                load: async () => await runtime.remoteNavigationSelectedDetail(),
              });
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            const applied = applyThreadReactionMutation(
              remoteState,
              params.present
                ? { action: "add", emojis: [params.emoji] }
                : { action: "remove", emojis: [params.emoji] },
            );
            if (!applied.ok) throw new Error(applied.message);
            remoteState = applied.reactions;
            return { backend: "codex" as const, threadId: "remote-race", reactions: [...remoteState] };
          },
        ),
      })),
      remoteNavigationSelectedDetail: vi.fn(async () => {
        detailCall += 1;
        if (detailCall === 2) {
          return await new Promise<NavigationSelectedDetailResponse>((resolve) => {
            releaseStaleRead = resolve;
          });
        }
        return makeDetail(remoteState, `rev-${detailCall}`);
      }),
    };

    const handler = createFederatedThreadReactionsHandler({ runtime: () => runtime as never });

    // 1. Add "🚀" while a concurrent renderer detail read (detailCall === 2) is in flight with stale ["👀"].
    const mutated = await handler({
      backend: "codex",
      threadId: "remote-race",
      instanceId: "peer-1",
      dryRun: false,
      mutation: { action: "add", emojis: ["🚀"] },
    });
    expect(mutated?.reactions).toEqual(["👀", "🚀"]);
    expect(deadlines).toHaveLength(1);
    expect(typeof deadlines[0]).toBe("number");
    expect(releaseStaleRead).toBeTypeOf("function");

    // 2. Start a follow-up get while the stale pre-mutation renderer read is STILL in flight.
    //    Because the mutation invalidated the pool, follow-up get must NOT coalesce onto the stale read.
    const followUpGet = handler({
      backend: "codex",
      threadId: "remote-race",
      instanceId: "peer-1",
      dryRun: false,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Resolve the stale in-flight renderer read with the pre-mutation state ["👀"].
    releaseStaleRead!(makeDetail(["👀"], "rev-stale"));
    const staleResult = await staleReaderPromise;
    expect(staleResult?.thread?.reactions).toEqual(["👀"]);
    pool.release("renderer-sidebar");

    // The follow-up get must run a fresh post-invalidation read and see ["👀", "🚀"], NOT stale ["👀"].
    const fresh = await followUpGet;
    expect(fresh?.reactions).toEqual(["👀", "🚀"]);
  });

  // Scaling probe (pwragent-scaling-audit):
  // Scaling N = 20, 40, 80 local threads and calling manage_thread_reactions across all N
  // non-caller threads must make 0 listThreads calls (O(1) point lookup per call instead of O(N^2)).
  it("scales O(1) per local thread reaction call across N=20, 40, 80 threads with zero listThreads scans", async () => {
    for (const n of [20, 40, 80]) {
      const threadIds = ["caller", ...Array.from({ length: n }, (_, i) => `worker-${i}`)];
      const { overlayStore, codexClient, unsubscribe, handleInspection, listThreadsSpy } = setupLocalFixture(threadIds);
      try {
        for (let i = 0; i < n; i += 1) {
          await overlayStore.markThreadSeen({
            backend: "codex",
            threadId: `worker-${i}`,
            seenAt: 1_000,
            seenUpdatedAt: 1_000,
          });
        }
        const listCallsBefore = listThreadsSpy.mock.calls.length;
        const providerListCallsBefore = codexClient.listCalls.length;
        for (let i = 0; i < n; i += 1) {
          const response = await handleInspection({
            operation: "manage_thread_reactions",
            context: { backend: "codex", threadId: "caller" },
            args: { action: "add", threadId: `worker-${i}`, emoji: "👀" },
          });
          expect(response.ok).toBe(true);
        }
        expect(listThreadsSpy.mock.calls.length - listCallsBefore, `N=${n} listThreads delta`).toBe(0);
        expect(codexClient.listCalls.length - providerListCallsBefore, `N=${n} provider listCalls delta`).toBe(0);
      } finally {
        unsubscribe();
      }
    }
  });

  // Scaling probe: federated sync across P=2, 4, 8 peers with a remembered owner touches only 1 peer
  // and issues zero RPCs to unrelated peers.
  it("scales O(1) in peer count P=2, 4, 8 once a remote owner is remembered", async () => {
    for (const peerCount of [2, 4, 8]) {
      resetDesktopNavigationQueryPool();
      const resolveCounts = new Map<string, number>();
      const detailCounts = new Map<string, number>();
      const reactionCounts = new Map<string, number>();
      const peers = Array.from({ length: peerCount }, (_, idx) => {
        const instanceId = `peer-${idx}`;
        resolveCounts.set(instanceId, 0);
        detailCounts.set(instanceId, 0);
        reactionCounts.set(instanceId, 0);
        return {
          target: { scope: "remote" as const, instanceId },
          label: `Peer ${idx}`,
          capabilities: ["thread_navigation" as const, "thread_detail" as const],
        };
      });
      const ownerId = `peer-${peerCount - 1}`;
      let ownerReactions: string[] = [];
      const remembered = new Map<string, Array<{ instanceId: string; instanceLabel: string; backend: "codex"; threadId: string }>>();
      const targetStore = {
        listRemoteThreadTargets: vi.fn(async ({ threadId }: { threadId: string }) => remembered.get(threadId) ?? []),
        rememberRemoteThreadTarget: vi.fn(async (entry: { instanceId: string; instanceLabel: string; backend: "codex"; threadId: string }) => {
          remembered.set(entry.threadId, [entry]);
        }),
      };
      const runtime = {
        connectedPeerTargets: () => peers,
        health: vi.fn(async () => ({ peers: [] })),
        remoteBackend: vi.fn((target: { instanceId: string }) => ({
          resolveThread: vi.fn(async () => {
            resolveCounts.set(target.instanceId, (resolveCounts.get(target.instanceId) ?? 0) + 1);
            return target.instanceId === ownerId
              ? { thread: makeThreadSummary("remote-owned") }
              : { thread: undefined };
          }),
          listThreads: vi.fn(async () => []),
          setThreadReaction: vi.fn(async ({ emoji, present }: { emoji: string; present: boolean }) => {
            reactionCounts.set(target.instanceId, (reactionCounts.get(target.instanceId) ?? 0) + 1);
            const applied = applyThreadReactionMutation(
              ownerReactions,
              present ? { action: "add", emojis: [emoji] } : { action: "remove", emojis: [emoji] },
            );
            if (!applied.ok) throw new Error(applied.message);
            ownerReactions = applied.reactions;
            return { backend: "codex" as const, threadId: "remote-owned", reactions: [...ownerReactions] };
          }),
        })),
        remoteNavigationSelectedDetail: vi.fn(async (target: { instanceId: string }) => {
          detailCounts.set(target.instanceId, (detailCounts.get(target.instanceId) ?? 0) + 1);
          return {
            protocol: 2 as const,
            ref: { backend: "codex" as const, threadId: "remote-owned", ownerInstanceId: target.instanceId },
            revision: "rev-1",
            readiness: "ready" as const,
            identity: "present" as const,
            thread: { ...makeThreadSummary("remote-owned"), reactions: [...ownerReactions] },
          };
        }),
      };

      const handler = createFederatedThreadReactionsHandler({
        runtime: () => runtime as never,
        targetStore: targetStore as never,
      });

      // First call discovers and remembers ownerId.
      await handler({
        backend: "codex",
        threadId: "remote-owned",
        dryRun: false,
        mutation: { action: "add", emojis: ["👀"] },
      });

      // Reset counters and run 4 subsequent calls: unrelated peers must receive 0 RPCs.
      for (const peer of peers) {
        resolveCounts.set(peer.target.instanceId, 0);
        detailCounts.set(peer.target.instanceId, 0);
        reactionCounts.set(peer.target.instanceId, 0);
      }

      await handler({ backend: "codex", threadId: "remote-owned", dryRun: false, mutation: { action: "add", emojis: ["🚀"] } });
      await handler({ backend: "codex", threadId: "remote-owned", dryRun: false, mutation: { action: "add", emojis: ["🚀"] } }); // no-op
      await handler({ backend: "codex", threadId: "remote-owned", dryRun: false }); // get
      await handler({ backend: "codex", threadId: "remote-owned", dryRun: false, mutation: { action: "remove", emojis: ["👀"] } });

      for (const peer of peers) {
        const id = peer.target.instanceId;
        if (id === ownerId) {
          expect(resolveCounts.get(id), `P=${peerCount} owner resolves`).toBe(4);
          expect(detailCounts.get(id), `P=${peerCount} owner details`).toBe(4);
          expect(reactionCounts.get(id), `P=${peerCount} owner writes`).toBe(2); // add 🚀 + remove 👀; no-op and get write 0
        } else {
          expect(resolveCounts.get(id), `P=${peerCount} unrelated ${id} resolves`).toBe(0);
          expect(detailCounts.get(id), `P=${peerCount} unrelated ${id} details`).toBe(0);
          expect(reactionCounts.get(id), `P=${peerCount} unrelated ${id} writes`).toBe(0);
        }
      }
    }
  });
});
