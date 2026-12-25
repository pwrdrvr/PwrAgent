import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationProtocolEnvelope, FederationRemoteTarget, FederationTarget } from "@pwragent/shared/contracts/federation";
import type { FederationNavigationPageRequest, NavigationQueryPage, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { createNavigationQuerySnapshot, navigationDirectoryGitRevisions, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { readFederationPinnedSnapshot } from "../federation/federation-collection-client";
import { RemoteNavigationPageBaselines } from "../federation/remote-navigation-page-baselines";
import { FederationNavigationPageDeltas } from "../federation/federation-navigation-page-deltas";
import { navigationRequestForOwner } from "../federation/federation-navigation-query";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { NavigationWindowQueries, prepareNavigationDemand } from "../../renderer/src/lib/navigation-window-queries";
import { addVisibleMountedOwnerDemand, buildNavigationWindowDemand } from "../../renderer/src/lib/navigation-window-demand";
import type { FederationBackendOperations } from "../federation/federation-backend-bridge";

// Physical owner RPCs for one steady minute of work on one M4 thread, seen
// from M5 with two mounted M4 pins, the local window, an M4 window and an idle
// M2 window. Each read here returned a changed row or descriptor. These are
// ceilings: lower one with the measurement that removed reads.
const ACTIVE_MINUTE_READS: Record<string, number> = {
  "local:exact:ids1+anc": 40,
  "m4-window:directory-index": 28,
  "m4-window:exact:ids1+anc": 40,
  "m4-window:lens:unpinned": 36,
  "pins:group-members": 49,
};

// The same minute with 106 mounted M4 roots, which the viewer reads as two
// batches, 40 ms from the owner and with work under way before the first read
// returns. Only the first batch holds the active thread.
// The second batch took 51 reads when every row notice read both batches. Most
// of the rest follow Git notices, which name a worktree or directory instead of
// a thread.
const TWO_BATCH_ACTIVE_MINUTE_READS: Record<string, number> = {
  "pins:group-members:from 0-0": 51,
  "pins:group-members:from 0-0:continuation": 36,
  "pins:group-members:from x-098": 28,
};

it("bounds one viewer's remote navigation reads across views during active owner work", async () => {
  const { reads, changedRows } = await measureActiveMinute({ extraRoots: 0, latencyMs: 0, settleFirst: true });
  // The M4 window's Pinned group holds no row this work changes.
  expect(reads["m4-window:lens:pinned"]).toBeUndefined();
  for (const [key, count] of Object.entries(reads)) {
    expect(count, key).toBeLessThanOrEqual(ACTIVE_MINUTE_READS[key] ?? 0);
  }
  // Delta replies carry only changed rows; nearly every read carried one.
  expect(changedRows).toBeLessThanOrEqual(175);
});

it("bounds mounted-pin reads when the viewer mounts more than one batch of roots", async () => {
  const { reads } = await measureActiveMinute({ extraRoots: 104, latencyMs: 40, settleFirst: false });
  const pins = Object.entries(reads).filter(([key]) => key.startsWith("pins:"));
  expect(pins.map(([key]) => key).sort()).toEqual(Object.keys(TWO_BATCH_ACTIVE_MINUTE_READS).sort());
  for (const [key, count] of pins) expect(count, key).toBeLessThanOrEqual(TWO_BATCH_ACTIVE_MINUTE_READS[key]!);
});

async function measureActiveMinute({ extraRoots, latencyMs, settleFirst }: { extraRoots: number; latencyMs: number; settleFirst: boolean }) {
  vi.useFakeTimers();
  const capabilities = ["thread_navigation", "event_subscriptions", "navigation_group_invalidations", "navigation_page_deltas_v1"] as const;
  const owner = new DesktopFederationRuntime() as unknown as {
    localInstanceId: string; router: FederationRouter;
    applyEventSubscription: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
    forwardLocalBackendEvent: (event: AgentEvent) => void;
  };
  owner.localInstanceId = "node-m4";
  owner.router = new FederationRouter({ localInstanceId: "node-m4" });
  let clock = 2_000;
  const rows = Array.from({ length: 4 }, (_, i) => Array.from({ length: 6 }, (_, j) => ({
    source: "codex", id: `${i}-${j}`, title: `Thread ${i}-${j}`, titleSource: "explicit", projectKey: `/fixture/${i}`,
    linkedDirectories: [{ id: `d${i}`, kind: "local", label: `p${i}`, path: `/fixture/${i}` }],
    createdAt: 1_000 + i * 10 + j, updatedAt: 1_000 + i * 10 + j,
    threadStatus: { type: "idle" },
    ...(i === 1 && !j ? { pinnedRank: "a" } : {}),
    inbox: { inInbox: !j }, ...(j ? { parentThreadId: `${i}-0`, parentThreadBackend: "codex" } : {}),
  } as unknown as NavigationThreadSummary & Record<string, unknown>))).flat();
  // Idle mounted roots, after the active thread in root order.
  const extra = Array.from({ length: extraRoots }, (_, i) => `x-${String(i).padStart(3, "0")}`);
  rows.push(...extra.map((id, i) => ({
    source: "codex", id, title: `Thread ${id}`, titleSource: "explicit", projectKey: "/fixture/3",
    linkedDirectories: [{ id: "d3", kind: "local", label: "p3", path: "/fixture/3" }],
    createdAt: 500 + i, updatedAt: 500 + i, threadStatus: { type: "idle" }, inbox: { inInbox: false },
  } as unknown as NavigationThreadSummary & Record<string, unknown>)));
  const active = rows[0]! as Record<string, unknown>;
  const gitStatus = (i: number, ahead = 0) => ({ originRepository: `repo-${i}`, currentBranch: "main", ahead });
  const directories: NavigationQueryIndex["directories"] = Array.from({ length: 4 }, (_, i) => ({
    key: `directory:/fixture/${i}`, label: `Project ${i}`, kind: "directory", path: `/fixture/${i}`, checkoutPaths: [`/fixture/${i}`],
    needsAttentionCount: 0, gitStatus: gitStatus(i),
    threadKeys: rows.filter((row) => row.projectKey === `/fixture/${i}`).map((row) => buildThreadIdentityKey(row.source, row.id)),
  } as NavigationQueryIndex["directories"][number]));
  // Owners serve registered snapshots; only those carry Git and metadata proofs.
  const snapshot = () => createNavigationQuerySnapshot({ threads: rows.map((row) => ({ ...row })),
    directories: directories.map((directory) => ({ ...directory })), coverage: { state: "complete" } } as NavigationQueryIndex);
  let ownerIndex = snapshot();
  const emptyIndex = createNavigationQuerySnapshot({ threads: [], directories: [], coverage: { state: "complete" } } as NavigationQueryIndex);
  const store = new NavigationQueryStore();
  const deltas = new FederationNavigationPageDeltas();
  const connection = {};
  let reads: Record<string, number> = {};
  let changedRows = 0;
  let notifications = 0;
  const settle = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
  const m4: FederationRemoteTarget = { scope: "remote", instanceId: "node-m4" };
  const m2: FederationRemoteTarget = { scope: "remote", instanceId: "node-m2" };
  const resourceKey = (request: FederationNavigationPageRequest) => {
    const query = request.query as Record<string, unknown>;
    return [query.kind, query.roots && !Array.isArray(query.roots) ? query.roots : undefined,
      Array.isArray(query.roots) && extraRoots ? `from ${(query.roots as { threadId: string }[])[0]!.threadId}` : undefined,
      Array.isArray(query.identities) ? `ids${query.identities.length}${query.includeAncestry ? "+anc" : ""}` : undefined,
      request.cursor ? "continuation" : undefined].filter(Boolean).join(":");
  };
  const record = (component: string, request: FederationNavigationPageRequest, result: NavigationQueryPage) => {
    const key = `${component}:${resourceKey(request)}`;
    reads[key] = (reads[key] ?? 0) + 1;
    changedRows += result.entries.length + (result.directories?.length ?? 0);
  };
  // Emulates the owner's legacy handler, including page deltas.
  const ownerRead = async (component: string, target: FederationRemoteTarget, wire: FederationNavigationPageRequest) => {
    if (latencyMs) await new Promise((resolve) => setTimeout(resolve, latencyMs));
    const request = navigationRequestForOwner(wire, target);
    const { ownerPageBase, reuseOwnerMetadata, ...rest } = request;
    const pins = rest.readReason === "pins" && rest.query.kind === "group-members";
    const page = await store.readPage({ request: { ...rest,
      ...(typeof ownerPageBase === "string" && !(pins || ownerPageBase === "") ? { completeBaselineRevision: undefined } : {}) },
    scopeKey: `federation:node-m5:${target.instanceId}`,
    loadIndex: async () => target.instanceId === "node-m4" ? ownerIndex : emptyIndex });
    const result = typeof ownerPageBase === "string" && !page.unchanged
      ? deltas.encode(`node-m5:${target.instanceId}`, connection, { ...rest, ownerPageBase, reuseOwnerMetadata }, page) : page;
    record(component, request, result);
    return result;
  };
  // One process: windows share main's query pool and remote page baselines.
  const pool = new NavigationQueryPool();
  const baselines = new RemoteNavigationPageBaselines();
  const windows: { name: string; target: FederationTarget; window: NavigationWindowQueries; timer?: ReturnType<typeof setTimeout>; owners: Map<string, FederationTarget> }[] = [];
  const makeWindow = (name: string, target: FederationTarget | undefined, localPage?: () => NavigationQueryPage) => {
    const window = new NavigationWindowQueries({ getNavigationQueryPage: async ({ windowPageBase: _base, windowProjectProofView: _view, ...request }, consumerId) => {
      if (request.federationTarget?.scope !== "remote") return localPage!();
      const remote = request.federationTarget;
      const page = await pool.read({ consumerId: JSON.stringify([name, consumerId]), request, load: () =>
        baselines.read(request, (next) => ownerRead(name, remote, next), true) });
      return expandNavigationRemoteOwner({ ...page, remoteOwner: { instanceId: remote.instanceId, instanceLabel: remote.instanceId } });
    } }, undefined, {}, 250);
    windows.push({ name, target: target ?? { scope: "local" }, window, owners: new Map() });
    return window;
  };
  const runtime = new DesktopFederationRuntime();
  const state = runtime as unknown as { localInstanceId: string; router: FederationRouter };
  state.localInstanceId = "node-m5";
  state.router = new FederationRouter({ localInstanceId: "node-m5" });
  state.router.registerConnection({ peerId: "node-m4", capabilities: [...capabilities], sendEnvelope: (envelope) => { owner.applyEventSubscription(envelope, "node-m5"); } });
  const backend = { getNavigationQueryPage: (request: FederationNavigationPageRequest) => ownerRead("pins", m4, request) } as FederationBackendOperations;
  const cache = new RemoteThreadSummaryCache({ peers: () => [{ target: m4, label: "M4", capabilities: [...capabilities] }],
    peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => true,
    fetchSnapshot: async () => { throw new Error("Full snapshot forbidden"); }, fetchArchivedThreads: async () => [],
    fetchPinnedSnapshot: (_target, keys, options, baseline) => readFederationPinnedSnapshot(backend, keys, options, baseline, true),
    onPeerInterestChanged: (interests) => runtime.setEventSubscriptions("pins", interests.map((interest) => ({
      sourceInstanceId: interest.instanceId, eventClasses: ["navigation"], threadSelection: interest.threadSelection,
    }))),
  });
  const deliver = (event: AgentEvent) => {
    const stamped = { ...event, federationTarget: m4 };
    cache.invalidate("node-m4", event);
    for (const entry of windows) {
      const remote = entry.target.scope === "remote";
      if (entry.target.scope === "remote" && entry.target.instanceId !== "node-m4") continue;
      if (!navigationQueryEventRequiresRefresh(stamped.notification.method, stamped.notification.params)) continue;
      // useBoundedNavigationWindow.schedule
      const owners: FederationTarget[] = [m4];
      if (!remote) owners.push({ scope: "local" });
      for (const target of owners) entry.owners.set(JSON.stringify(target), target);
      entry.window.invalidate(undefined, owners, stamped);
      if (entry.timer) continue;
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        const pending = [...entry.owners.values()];
        entry.owners.clear();
        void entry.window.refresh(undefined, pending, true);
      }, 250);
    }
  };
  owner.router.registerConnection({ peerId: "node-m5", capabilities: [...capabilities], sendEnvelope: (envelope) => {
    if (envelope.kind !== "notification" || envelope.method !== "backend.event") return;
    notifications++;
    deliver(envelope.params as AgentEvent);
  } });
  try {
    // A remote window for M4 subscribes to every M4 navigation event.
    runtime.setEventSubscriptions("renderer:2:remote-window", [{ sourceInstanceId: "node-m4", eventClasses: ["navigation"], threadSelection: { kind: "all" } }]);
    const mounted = cache.resolvePinnedThreads(["0-0", "1-0", ...extra].map((threadId) => ({
      ref: buildFederatedThreadRef({ backend: "codex", instanceId: "node-m4", threadId }), addedAt: 1, instanceLabel: "M4",
    })));
    if (settleFirst) await mounted;
    const attentionView = { id: "view", promoteOnTurnEnd: true };
    // M5 local window: viewer inventory with two mounted M4 roots.
    const mountedRows = rows.filter((row) => row.id === "0-0" || row.id === "1-0");
    const localPage = (): NavigationQueryPage => ({ protocol: 2, queryKey: "local", generation: "g", ownerEpoch: "local", countsRevision: String(clock),
      counts: { total: 2, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true,
      entries: mountedRows.map((row) => ({ row: { ...row, ref: { backend: "codex", threadId: row.id, ownerInstanceId: "node-m4" },
        rowRevision: "r", ordinaryChildCount: 5, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" } as never,
      placement: { kind: "root" }, orderKey: row.id })) });
    const local = makeWindow("local", undefined, localPage);
    const localSelected = { backend: "codex" as const, threadId: "0-0", ownerInstanceId: "node-m4" };
    const localDemand = buildNavigationWindowDemand({ browseMode: "inbox", attentionView, directories: [], expandedByKey: {}, unpinnedExpandedByKey: {}, selectedRef: localSelected });
    addVisibleMountedOwnerDemand({ demand: localDemand, pages: new Map([["lens", localPage()]]), selectedRef: localSelected });
    local.setPreparedDemand(prepareNavigationDemand(localDemand));
    // M4 remote window, Inbox with the active thread selected.
    const m4Window = makeWindow("m4-window", m4);
    m4Window.setPreparedDemand(prepareNavigationDemand(buildNavigationWindowDemand({ browseMode: "inbox", target: m4, attentionView,
      directories: [], expandedByKey: {}, unpinnedExpandedByKey: {}, selectedRef: { backend: "codex" as const, threadId: "0-0" } })));
    // M2 remote window, idle owner.
    const m2Window = makeWindow("m2-window", m2);
    m2Window.setPreparedDemand(prepareNavigationDemand(buildNavigationWindowDemand({ browseMode: "inbox", target: m2, attentionView,
      directories: [], expandedByKey: {}, unpinnedExpandedByKey: {} })));
    if (settleFirst) {
      await settle();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(notifications).toBe(0);
      reads = {};
      changedRows = 0;
    }
    const emit = async (method: string, params: Record<string, unknown>, mutate?: () => void) => {
      clock += 1;
      mutate?.();
      ownerIndex = snapshot();
      owner.forwardLocalBackendEvent({ backend: "codex", notification: { method, params } } as AgentEvent);
      await settle();
    };
    let additions = 0;
    // One steady minute of active work on thread 0-0: three turns, file edits,
    // commands, subagent updates and Git status.
    for (let second = 0; second < 60; second++) {
      if (second % 20 === 0) {
        await emit("turn/started", { threadId: "0-0", turn: { id: `t${second}` } }, () => { active.updatedAt = clock; });
        await emit("thread/status/changed", { threadId: "0-0", status: { type: "active", activeFlags: [] } },
          () => { active.threadStatus = { type: "active", activeFlags: [] }; });
      }
      if (second % 3 === 1) await emit("navigation/threadGitWorkingState/updated", { worktreePath: "/fixture/0" }, () => {
        additions += 3;
        active.gitWorkingState = { dirtyFiles: 2, dirtyAdditions: additions, dirtyDeletions: 1, untrackedFiles: 0 };
        active.gitWorkingStateFetchedAt = clock;
      });
      if (second % 6 === 2) {
        const status = gitStatus(0, second);
        await emit("navigation/directoryGitStatus/updated", { directoryKey: "directory:/fixture/0", gitStatus: status, fetchedAt: clock,
          directoryGitRevisions: navigationDirectoryGitRevisions(status) }, () => { directories[0]!.gitStatus = status; });
      }
      if (second % 10 === 3) await emit("thread/backgroundTasks/updated", { threadId: "0-0" }, () => { active.hasBackgroundTasks = true; });
      if (second % 10 === 8) await emit("thread/backgroundTasks/updated", { threadId: "0-0" }, () => { active.hasBackgroundTasks = false; });
      if (second % 4 === 0) await emit("thread/subAgents/updated", { threadId: "0-0" },
        () => { active.hasActiveSubAgent = second % 8 === 0; });
      if (second % 20 === 18) {
        await emit("turn/completed", { threadId: "0-0", turn: { id: `t${second}` } }, () => { active.updatedAt = clock; });
        await emit("thread/status/changed", { threadId: "0-0", status: { type: "idle" } }, () => { active.threadStatus = { type: "idle" }; });
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(notifications).toBe(69);
    // Reading less must not leave a mounted row behind its owner.
    const oracle = new NavigationQueryStore();
    const { threads: owned } = await readFederationPinnedSnapshot({ getNavigationQueryPage: async (request) =>
      await oracle.readPage({ request, scopeKey: "oracle", loadIndex: async () => ownerIndex }) },
    ["0-0", "1-0", ...extra].map((threadId) => buildThreadIdentityKey("codex", threadId)), {});
    expect(owned).toHaveLength(12 + extraRoots);
    expect(cache.cachedRemoteThreads()).toEqual(owned);
    return { reads, changedRows };
  } finally {
    cache.dispose();
    for (const { window } of windows) window.dispose();
    vi.useRealTimers();
  }
}
