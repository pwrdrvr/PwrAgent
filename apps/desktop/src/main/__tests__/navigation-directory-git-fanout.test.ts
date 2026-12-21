import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationDirectoryGitStatus, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } from "@pwragent/shared/navigation-query-events";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import { NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";
import { navigationListingDiagnostics } from "../../renderer/src/lib/navigation-listing-diagnostics";
import { DesktopDirectoryGitStatus } from "../app-server/desktop-directory-git-status";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { appendViewerNavigationPins } from "../app-server/navigation-viewer-pins";
import { navigationInvalidationForLocalEvent, projectLocalEventForFederation } from "../federation/federation-runtime";
import { FederationAccountingStream } from "../federation/federation-event-stream";
import { ListingDiagnostics } from "../diagnostics/listing-diagnostics";

const peerCount = 2;
const projectLink = (i: number) => ({ id: String(i), label: `Project ${i}`, kind: "local" as const, path: `/fixture/${i}` });
const root = (i: number): NavigationThreadSummary => ({ id: String(i), source: "codex", title: `Thread ${i}`,
  titleSource: "explicit", updatedAt: 2, inbox: { inInbox: false }, linkedDirectories: [projectLink(i)] });

it.each([
  "local", "federated", "filtered", "mounted", "off-page secondary", "concurrent row change",
  "long local key", "long federated key", "overlong reconciliation key",
  "coalesced writes", "large inventory", "mounted name fallback", "mounted remote fallback", "legacy pin fallback",
] as const)("settles directory Git reconciliation (%s)", async (mode) => {
  const legacy = mode === "legacy pin fallback";
  const fallback = mode === "mounted name fallback" || mode === "mounted remote fallback" || legacy;
  const directoryCount = mode === "coalesced writes" || fallback ? 3 : 2;
  const mounted = mode === "mounted" || fallback;
  const threads = Array.from({ length: mode === "large inventory" ? 513 : directoryCount }, (_, i) => root(i));
  const keyLength = mode === "long local key" ? 257 : mode === "long federated key" ? 1_024
    : mode === "overlong reconciliation key" ? 1_025 : undefined;
  if (keyLength) {
    const prefix = "/fixture/0/";
    const tailLength = keyLength - "directory:".length - prefix.length;
    const path = prefix + "segment/".repeat(Math.ceil(tailLength / 8)).slice(0, tailLength - 1) + "x";
    threads[0] = { ...root(0), linkedDirectories: [{ ...projectLink(0), path }] };
  }
  if (mode === "off-page secondary") {
    threads.push({ ...root(1), id: "visible", parentThreadId: "1", createdAt: 3, updatedAt: 3 },
      { ...root(1), id: "off-page", parentThreadId: "1", createdAt: 1, updatedAt: 1,
        linkedDirectories: [projectLink(1), projectLink(0)] });
  }
  const directories = buildDirectorySummaries({ threads });
  if (mode === "mounted remote fallback") {
    directories[1]!.gitStatus = { originRepository: "github.com/fork/other", remoteRepositories: ["github.com/fixture/first"] };
  }
  const changedKey = directories.find((directory) => directory.path === threads[0]!.linkedDirectories[0]!.path)!.key;
  if (keyLength) expect(changedKey).toHaveLength(keyLength);
  const store = new NavigationQueryStore();
  const target = mode === "federated" || mode === "long federated key" ? { scope: "remote" as const, instanceId: "tested-owner" } : undefined;
  const record = mode === "federated" || mode === "filtered" || mode === "overlong reconciliation key";
  const publisher = new ListingDiagnostics();
  const receiver = new ListingDiagnostics();
  const encoder = new FederationAccountingStream();
  const decoder = new FederationAccountingStream();
  let sequence = 0;
  if (record) {
    publisher.setEnabled(true);
    receiver.setEnabled(true);
    navigationListingDiagnostics.setEnabled(true);
  }
  const owners = [target ?? { scope: "local" as const }];
  const coverage = { state: "complete" as const };
  const reads: NavigationQueryRequest[] = [];
  let reconciliations = 0;
  let providerReads = 0;
  let reconciled: Promise<void> | undefined;
  let version = 0;
  const status = new DesktopDirectoryGitStatus({
    publishLocalEvent: async (event) => {
      live.event(event);
      if (!target) window.invalidate(undefined, owners, event);
      else {
        const compact = navigationInvalidationForLocalEvent(event);
        if (!compact) throw new Error("Expected a compact Git status notice");
        window.invalidate(undefined, owners, { ...compact, federationTarget: target });
      }
    },
    getOverlayStore: () => ({ readDirectoryGitStatusCache: async () => ({}), writeDirectoryGitStatusCacheEntry: async () => { version++; } }),
    getNavigationQueryPage: async () => { throw new Error("Unexpected Git target lookup"); },
    releaseNavigationPage: () => {}, findDirectory: () => undefined,
    readDirectoryStatusEntries: async function* () {}, logDebug: () => {},
  });
  const live = new LiveNavigationIndex({ backend: "all", version: () => `1:${version}`,
    changedKeys: () => undefined, list: async () => { providerReads++; return { rows: threads, coverage }; },
    sqlite: async (rows) => rows, cached: () => undefined, inputKeys: () => new Set(),
    join: async () => {
      reconciliations++;
      return { threads, coverage, directories: directories.map((directory) => status.applyCachedStatus(directory)) };
    },
    projectRows: async () => threads, directories: async () => ({ directories }),
    notify: (_, options) => {
      const diagnostic = options?.reconciliation && publisher.publishReconciliation({ ...options.reconciliation, provider: "all" });
      const event: AgentEvent = { backend: "codex", notification: { method: "navigation/invalidated",
        params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD, ...options?.directoryGit,
          ...(diagnostic ? { reconciliationDiagnostic: diagnostic } : {}) } } };
      let delivered = event;
      if (target) {
        const projected = projectLocalEventForFederation(event, target.instanceId);
        const frame = encoder.encode(projected, { epoch: "synthetic", sequence: ++sequence });
        const decoded = decoder.decode(JSON.parse(JSON.stringify(frame)));
        if (!decoded) throw new Error("The synthetic peer could not decode the reconciliation");
        delivered = receiver.receiveReconciliation({ ...decoded, federationTarget: target });
      }
      window.invalidate(undefined, owners, delivered);
      reconciled = window.refresh(undefined, owners, true);
    },
    failed: (error) => { throw error; },
  });
  const remoteLink = { id: "remote", kind: "local" as const, path: "/other/machine",
    label: mode === "mounted name fallback" ? "Project 1" : "Remote checkout", repositoryKey: "github.com/fixture/first" };
  const mount = (id: string, pinnedRank: string): NavigationThreadSummary => ({ ...root(1), id, pinnedRank,
    federation: { ref: buildFederatedThreadRef({ backend: "codex", threadId: id, instanceId: "mounted-owner" }), instanceLabel: "Mounted" } });
  const pinnedRows: NavigationThreadSummary[] = [{ ...mount("mount", "100"), linkedDirectories: [remoteLink],
    checkoutProject: { key: "directory:/other/machine", label: remoteLink.label, repositoryKey: remoteLink.repositoryKey } }];
  // The first pin creates a placeholder that wins ahead of the legacy pin's second link.
  if (legacy) pinnedRows.push({
    ...mount("legacy", "200"),
    linkedDirectories: [{ ...remoteLink, repositoryKey: undefined }, projectLink(1)],
  });
  const pins = { source: {}, appendsPins: true as const, prepare: async () => (index: Awaited<ReturnType<typeof live.read>>) =>
    appendViewerNavigationPins({ ...index, localInstanceId: "viewer" }, pinnedRows) };
  const window = new NavigationWindowQueries({ getNavigationQueryPage: (request) => {
    reads.push(request);
    const instanceId = request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : undefined;
    return store.readPage({ scopeKey: instanceId ?? "viewer", loadIndex: async () => {
      const index = await live.read(undefined, { federated: Boolean(instanceId) });
      return mounted && !instanceId ? live.viewer(index, pins, "viewer") : index;
    }, request });
  } });
  try {
    await live.read();
    const demand = new Map<string, NavigationQueryRequest>(directories.slice(0, directoryCount).map(({ key }) => [key, { protocol: 2, consumer: "main-sidebar",
      inventory: target ? "owner" : "viewer", federationTarget: target, query: { kind: "directory", directoryKey: key } }]));
    for (let peer = 0; peer < peerCount; peer++) demand.set(`peer-${peer}`, { protocol: 2, consumer: "main-sidebar", inventory: "owner",
      federationTarget: { scope: "remote", instanceId: `peer-${peer}` }, query: { kind: "directory", directoryKey: changedKey } });
    if (mode === "filtered") demand.set("filtered", { ...demand.get(directories[1]!.key)!, backend: "codex" });
    if (mode === "off-page secondary") {
      demand.set("children", { protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 1,
        query: { kind: "children", directoryKey: directories[1]!.key, parent: { backend: "codex", threadId: "1" } } });
      demand.set("selection", { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
        query: { kind: "exact", identities: [{ backend: "codex", threadId: "off-page" }] } });
    }
    window.setDemand(demand);
    await window.refresh();
    expect([...window.getSnapshot().resources.values()].every(({ state }) => state.page)).toBe(true);
    if (mode === "off-page secondary") {
      expect(window.getSnapshot().resources.get("children")?.state.page?.entries.map(({ row }) => row.id)).toEqual(["visible"]);
    }
    expect(providerReads).toBe(1);
    const states: NavigationDirectoryGitStatus[] = [
      { currentBranch: "topic", originRepository: "github.com/fixture/first" },
      { currentBranch: "main", originRepository: "github.com/fixture/second" },
      { currentBranch: "main", originRepository: "github.com/fixture/second", branches: ["main", "topic"] },
    ];
    for (const [i, gitStatus] of states.entries()) {
      reads.length = 0;
      reconciled = undefined;
      const before = new Map([...window.getSnapshot().resources].map(([id, { state }]) => [id, state.page?.countsRevision]));
      if (mode === "concurrent row change" && i === 1) threads[1] = { ...threads[1]!, title: "Renamed during reconciliation" };
      const keys = mode === "coalesced writes" ? [changedKey, directories[1]!.key] : [changedKey];
      await Promise.all(keys.map((directoryKey) => status.writeDirectoryGitStatusEntry({ directoryKey, fetchedAt: i + 1, gitStatus })));
      expect(reads).toEqual([]);
      for (let turn = 0; turn < 8 && !reconciled; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reconciled).toBeDefined();
      await reconciled;
      const selection = window.getSnapshot().resources.get(changedKey)?.state.page?.selectionDirectory;
      expect(selection?.gitStatus?.currentBranch).toBe(gitStatus.currentBranch);
      if (mounted) expect(selection?.counts.total).toBe(i === 0 ? 2 : 1);
      if (legacy) {
        const secondary = window.getSnapshot().resources.get(directories[1]!.key)?.state.page;
        expect(secondary?.entries.some(({ row }) => row.id === "legacy")).toBe(i === 0);
        expect(secondary?.selectionDirectory?.counts.total).toBe(i === 0 ? 2 : 1);
      } else if (fallback) {
        // An origin match overrides the old name or fetch-remote match, then releases it.
        expect(window.getSnapshot().resources.get(directories[1]!.key)?.state.page?.selectionDirectory?.counts.total).toBe(i === 0 ? 1 : 2);
      }
      const changed = [...window.getSnapshot().resources].filter(([id, { state }]) => before.get(id) !== state.page?.countsRevision).map(([id]) => id);
      const published = i === 2 ? [] : mode === "off-page secondary" ? [changedKey, "children", "selection"]
        : (mode === "concurrent row change" && i === 1) || fallback ? [changedKey, directories[1]!.key] : keys;
      expect(changed).toEqual(published);
      expect(reads.filter(({ federationTarget }) => federationTarget?.scope === "remote" && federationTarget.instanceId.startsWith("peer-"))).toEqual([]);
      const expectedReads = fallback ? (i === 2 ? 1 : 2) : mode === "overlong reconciliation key" ? directoryCount
        : keyLength ? 1 : published.length + Number(mode === "filtered");
      expect(reads).toHaveLength(expectedReads);
      if (record && i === 0) {
        const overflow = mode === "overlong reconciliation key";
        const publishedDiagnostic = publisher.snapshot().events.at(-1)?.reconciliation;
        const invalidation = navigationListingDiagnostics.snapshot().events.findLast(({ phase }) => phase === "invalidate");
        expect(publishedDiagnostic).toMatchObject({ producer: "owner-reconcile", reason: "git-delta", gap: true, provider: "all",
          proof: overflow ? "overflow" : "directory-git", proofKeys: 1 });
        if (target) expect(receiver.snapshot().events.at(-1)).toMatchObject({ stage: "reconciliation", phase: "receive", reconciliation: publishedDiagnostic });
        // The raw Git notice fenced the changed project before the reconciled
        // notice. Only the filtered or overflow fallback adds a new fence.
        expect(invalidation).toMatchObject({ reconciliation: publishedDiagnostic, count: expectedReads, proofAdmitted: !overflow,
          reconciliationProofs: overflow ? 0 : 1, reconciliationFallbacks: expectedReads,
          reconciliationDeferred: 0, reconciliationFenced: expectedReads - 1 });
        const dispatches = navigationListingDiagnostics.snapshot().events.filter(({ phase, batch }) => phase === "dispatch" && batch === invalidation?.batch);
        expect(dispatches).toHaveLength(expectedReads - 1);
      }
    }
    reads.length = 0;
    await status.writeDirectoryGitStatusEntry({ directoryKey: changedKey, fetchedAt: 4, gitStatus: states[2] });
    expect(reads).toEqual([]);
    expect(reconciliations).toBe(4);
    expect(providerReads).toBe(1);
  } finally {
    window.dispose();
    live.close();
    if (record) navigationListingDiagnostics.setEnabled(false);
  }
});
