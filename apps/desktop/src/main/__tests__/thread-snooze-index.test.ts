import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { createNavigationQuerySnapshot, projectNavigationQuery, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { FEDERATION_BACKEND_METHODS } from "@pwragent/federation/federation-backend-methods";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { registerFederationBackendHandlers } from "../federation/federation-backend-bridge";
import { OperatorRequestService } from "../operator-requests/operator-request-service";
import { OperatorRequestStore } from "../storage/operator-request-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeThread(id: string, extra: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: id,
    titleSource: "explicit",
    updatedAt: 100,
    threadStatus: "idle",
    linkedDirectories: [{ id: "directory:/repo", kind: "local", path: "/repo", label: "repo" }],
    inbox: { inInbox: false },
    ...extra,
  };
}

describe("Snooze main-process index, open questions, and federated steer regressions", () => {
  // Finding #2: Open async operator questions populate openQuestionThreadKeys in LiveNavigationIndex and break through Snooze into Attention.
  it("tracks open operator question thread keys in LiveNavigationIndex for Snooze Attention breakthrough", async () => {
    const db = openInMemoryStateDb();
    try {
      const store = new OperatorRequestStore(db);
      const listeners = new Set<(event: AgentEvent) => void>();
      const service = new OperatorRequestService({
        registry: {
          getThreadInfo: () => ({ title: "Snoozed thread" }),
          listPendingServerRequests: () => [],
          onEvent: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        store,
        broadcast: () => {},
        now: () => 500,
      });
      service.start();

      const futureWake = Date.now() + 60_000;
      const snoozedRow = makeThread("snoozed-q", { snoozedAt: 100, snoozedUntil: futureWake });
      const live = new LiveNavigationIndex({
        backend: "all",
        version: () => "v1",
        sqlite: async (rows) => rows,
        changedKeys: () => [],
        list: async () => ({ rows: [snoozedRow], coverage: { state: "complete" } }),
        cached: () => snoozedRow,
        join: async (rows, coverage) => createNavigationQuerySnapshot({
          threads: rows.map((row) => makeThread(row.id, { snoozedAt: 100, snoozedUntil: futureWake })),
          directories: [{
            key: "directory:/repo",
            kind: "directory",
            label: "repo",
            path: "/repo",
            threadKeys: ["codex:snoozed-q"],
            needsAttentionCount: 0,
          }],
          coverage,
          evaluatedAt: Date.now(),
          inputRequestThreadKeys: new Set(),
          openQuestionThreadKeys: service.getOpenQuestionThreadKeys(),
        }),
        projectRows: async (rows) => rows.map((row) => makeThread(row.id, { snoozedAt: 100, snoozedUntil: futureWake })),
        directories: async () => ({
          directories: [{
            key: "directory:/repo",
            kind: "directory",
            label: "repo",
            path: "/repo",
            threadKeys: ["codex:snoozed-q"],
            needsAttentionCount: 0,
          }],
        }),
        inputKeys: () => new Set(),
        openQuestionKeys: () => service.getOpenQuestionThreadKeys(),
        notify: () => {},
        failed: (error) => { throw error; },
      });

      const before = await live.read();
      const beforeAttention = projectNavigationQuery({
        index: before,
        request: { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "attention" } },
      });
      expect(beforeAttention.entries).toHaveLength(0);

      // An async operator question opens on the snoozed thread -> updates openQuestionThreadKeys -> enters Attention!
      store.insertQuestion({
        backend: "codex",
        threadId: "snoozed-q",
        messageId: "msg-1",
        questions: [{ title: "Ship now?", options: ["Yes", "No"] }],
        now: 500,
      });
      service.start(); // simulates question opened (refreshes cache)
      live.event({
        backend: "codex",
        notification: {
          method: "thread/operatorRequests/changed",
          params: { reason: "questions", backend: "codex", threadId: "snoozed-q" },
        },
      });
      const during = await live.read();
      const duringAttention = projectNavigationQuery({
        index: during,
        request: { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "attention" } },
      });
      expect(duringAttention.entries.map((entry) => entry.row.id)).toEqual(["snoozed-q"]);
      expect(duringAttention.entries[0]!.row.hasOpenQuestion).toBe(true);

      // Dismissing the question removes it from Attention again.
      service.dismissQuestion({ backend: "codex", threadId: "snoozed-q", messageId: "msg-1" });
      live.event({
        backend: "codex",
        notification: {
          method: "thread/operatorRequests/changed",
          params: { reason: "questions", backend: "codex", threadId: "snoozed-q" },
        },
      });
      const after = await live.read();
      const afterAttention = projectNavigationQuery({
        index: after,
        request: { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "attention" } },
      });
      expect(afterAttention.entries).toHaveLength(0);

      live.close();
      service.stop();
    } finally {
      db.close();
    }
  });

  // Finding #4: Federated steerTurn without request.fallback still passes "federation" input source to backend.steerTurn.
  it("passes federation input source on federated steerTurn even without fallback", async () => {
    const handlers = new Map<string, (envelope: { sourceInstanceId: string; params: unknown }) => Promise<unknown>>();
    const steerTurn = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "t1",
      turnId: "turn-1",
      disposition: "steered" as const,
    }));
    registerFederationBackendHandlers({
      router: {
        registerHandler: (method: string, handler: (envelope: { sourceInstanceId: string; params: unknown }) => Promise<unknown>) => {
          handlers.set(method, handler);
        },
      } as never,
      backend: { steerTurn } as never,
    });
    const handler = handlers.get(FEDERATION_BACKEND_METHODS.steerTurn);
    expect(handler).toBeDefined();
    const request = {
      backend: "codex",
      threadId: "t1",
      expectedTurnId: "turn-1",
      requestId: "req-1",
      input: [{ type: "text", text: "steer without fallback" }],
    };
    await handler!({ sourceInstanceId: "peer-1", params: request });
    expect(steerTurn).toHaveBeenCalledExactlyOnceWith(request, "federation");
  });

  // Finding #5: LiveNavigationIndex.viewer() wakes expired snoozes on mounted remote threads even when owner snapshot is unchanged.
  it("wakes expired snoozes on mounted remote threads inside LiveNavigationIndex.viewer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const localThread = makeThread("local-1");
    const remoteRef = { target: { scope: "remote" as const, instanceId: "peer-1" }, backend: "codex" as const, threadId: "remote-snoozed" };
    const remoteThread = makeThread("remote-snoozed", {
      snoozedAt: 500,
      snoozedUntil: 5_000,
      pinnedRank: "a",
      federation: {
        instanceLabel: "Peer",
        ref: remoteRef,
      },
    });
    const live = new LiveNavigationIndex({
      backend: "all",
      version: () => "v1",
      sqlite: async (rows) => rows,
      changedKeys: () => [],
      list: async () => ({ rows: [localThread], coverage: { state: "complete" } }),
      cached: () => localThread,
      join: async (rows, coverage) => createNavigationQuerySnapshot({
        threads: rows.map((row) => makeThread(row.id)),
        directories: [{
          key: "directory:/repo",
          kind: "directory",
          label: "repo",
          path: "/repo",
          threadKeys: ["codex:local-1"],
          needsAttentionCount: 0,
        }],
        coverage,
        evaluatedAt: 1_000,
        inputRequestThreadKeys: new Set(),
      }),
      projectRows: async (rows) => rows.map((row) => makeThread(row.id)),
      directories: async () => ({
        directories: [{
          key: "directory:/repo",
          kind: "directory",
          label: "repo",
          path: "/repo",
          threadKeys: ["codex:local-1"],
          needsAttentionCount: 0,
        }],
      }),
      inputKeys: () => new Set(),
      notify: () => {},
      failed: (error) => { throw error; },
    });

    const viewerSource = {};
    const viewerProjection = {
      source: viewerSource,
      prepare: async () => (owner: NavigationQueryIndex): NavigationQueryIndex => ({
        ...owner,
        threads: [...owner.threads, remoteThread],
        directories: owner.directories.map((dir) => ({
          ...dir,
          threadKeys: [...dir.threadKeys, federatedThreadIdentityKey(remoteRef)],
        })),
      }),
    };

    const owner = await live.read();
    const beforeViewer = await live.viewer(owner, viewerProjection, "m1");
    expect(beforeViewer.evaluatedAt).toBe(1_000);
    const snoozedBefore = projectNavigationQuery({
      index: beforeViewer,
      request: { protocol: 2, consumer: "main-sidebar", query: { kind: "directory", directoryKey: "directory:/repo", snoozed: "only" } },
    });
    expect(snoozedBefore.entries.map((entry) => entry.row.id)).toEqual(["remote-snoozed"]);

    // Time advances past remoteThread.snoozedUntil without any local owner change.
    vi.setSystemTime(6_000);
    const sameOwner = await live.read();
    expect(sameOwner).toBe(owner);
    const afterViewer = await live.viewer(sameOwner, viewerProjection, "m1");
    expect(afterViewer).not.toBe(beforeViewer);
    expect(afterViewer.evaluatedAt).toBe(6_000);
    const snoozedAfter = projectNavigationQuery({
      index: afterViewer,
      request: { protocol: 2, consumer: "main-sidebar", query: { kind: "directory", directoryKey: "directory:/repo", snoozed: "only" } },
    });
    expect(snoozedAfter.entries).toEqual([]);
    const pinsAfter = projectNavigationQuery({
      index: afterViewer,
      request: { protocol: 2, consumer: "main-sidebar", query: { kind: "directory", directoryKey: "directory:/repo", roots: "pinned", snoozed: "exclude" } },
    });
    expect(pinsAfter.entries.map((entry) => entry.row.id)).toEqual(["remote-snoozed"]);

    live.close();
  });
});
