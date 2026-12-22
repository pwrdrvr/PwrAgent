import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { installTestOwnerHost } from "../shell/testing/owner-host-fixture";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildFederatedThreadRef, type FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type { NavigationSnapshot, NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  NAVIGATION_LIVE_INDEX_RECONCILED_METHOD,
  navigationInvalidationMayChangeMembership,
} from "@pwragent/shared/navigation-query-events";
import type { MessagingBindingRecord } from "@pwragent/messaging-interface";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { FederationBackendOperations } from "../federation/federation-backend-bridge";
import { isolateProcessGitEnvironment, runIsolatedGitSync } from "./helpers/isolated-git";
import { createVirtualTimers } from "./helpers/virtual-timers";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";

const mocks = vi.hoisted(() => ({
  profileStore: undefined as SqliteOverlayStore | undefined,
  registry: undefined as DesktopBackendRegistry | undefined,
  messaging: {
    findActiveBindings: vi.fn(async (): Promise<MessagingBindingRecord[]> => []),
    findActiveBindingsForThread: vi.fn(async (): Promise<MessagingBindingRecord[]> => []),
  },
}));

vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => mocks.profileStore,
}));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => {
    if (!mocks.registry) throw new Error("No test registry configured");
    return mocks.registry;
  },
}));
vi.mock("../messaging/desktop-messaging-store", () => ({
  getDesktopMessagingStore: () => mocks.messaging,
}));
vi.mock("../app-server/scratch-projects", () => ({
  resolveScratchProjectsRoots: () => [],
}));

import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { readFederationPinnedSnapshot } from "../federation/federation-collection-client";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import {
  loadLocalNavigationQueryIndex,
  loadSidebarNavigationQueryIndex,
  stackIndexEventInvalidates,
  subscribedThreadsMayReferencePullRequest,
} from "../app-server/navigation-query-source";
import { gitSubprocessDiagnostics } from "../diagnostics/git-subprocess-diagnostics";
import { StackReader, StackReadObservation } from "../stacks/stack-reader";
import { safeNavigationDiagnosticTrigger } from "../../shared/navigation-diagnostic-cause";

const FEDERATION_CAPABILITIES = [
  "thread_navigation",
  "event_subscriptions",
  "navigation_group_invalidations",
  "navigation_snapshot_deltas",
] as const;

function makeThread(id: string, extra: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    source: "codex",
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    updatedAt: 100,
    linkedDirectories: [{ id: "/repo", label: "repo", path: "/repo", kind: "local" }],
    inbox: { inInbox: false },
    ...extra,
  } as NavigationThreadSummary;
}

function makePr(number: number, state: PrSummary["state"] = "pending", repo = "pwrdrvr/PwrAgnt"): PrSummary {
  const [org, name] = repo.split("/");
  return {
    provider: "github.com",
    org: org!,
    repo: name!,
    number,
    state,
    url: `https://github.com/${repo}/pull/${number}`,
  };
}

function createTestRegistry(
  rows: readonly NavigationThreadSummary[],
  options?: { onList?: () => void },
): { registry: DesktopBackendRegistry; listeners: Set<(event: AgentEvent) => void> } {
  const listeners = new Set<(event: AgentEvent) => void>();
  const registry = {
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publishLocalEvent: async (event: AgentEvent) => {
      for (const listener of listeners) listener(event);
    },
    listThreads: async () => {
      options?.onList?.();
      return rows.map((row) => ({ ...row }));
    },
    getCachedThread: (_backend: unknown, id: string) => rows.find((row) => row.id === id),
    getStartupProviderRefreshStatus: () => ({ state: "idle" as const }),
    isIncompleteThreadList: () => false,
    getNavigationInputRequestThreadKeys: () => new Set<string>(),
    withNavigationSubAgentActivity: <T>(items: T) => items,
    hydrateThreadGitWorkingStates: <T>(items: T) => items,
    withNavigationPrimaryGitRepositories: <T>(items: T) => items,
    reconcileSqliteNavigationThreads: async <T>(items: T) => items,
    canonicalizeNavigationPullRequests: async (prs: PrSummary[]) => prs,
  } as unknown as DesktopBackendRegistry;
  return { registry, listeners };
}

async function settleMicrotasks(turns = 80): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function git(cwd: string, ...args: string[]): string {
  return runIsolatedGitSync(cwd, args).trim();
}

function initGitRepo(cwd: string): void {
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-q", "-m", "trunk");
}

async function writeStackCatalog(cwd: string, name: string): Promise<void> {
  const trunk = git(cwd, "rev-parse", "HEAD");
  git(cwd, "checkout", "-q", "-b", "topic");
  git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-q", "-m", "topic");
  const head = git(cwd, "rev-parse", "HEAD");
  await writeFile(path.join(cwd, ".git", "gh-stack"), JSON.stringify({
    schemaVersion: 1,
    repository: `github.com:fixture/${name}`,
    stacks: [{
      trunk: { branch: "main", head: trunk },
      branches: [{ branch: "topic", head, base: trunk }],
    }],
  }));
}

function gitRow(cwd: string, id: string, branch = "main"): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: id,
    titleSource: "explicit",
    gitBranch: branch,
    inbox: { inInbox: false },
    linkedDirectories: [{ id: cwd, path: cwd, kind: "local", label: id }],
  };
}

describe("main-process CPU burst MBT and scaling oracles", () => {
  beforeAll(async () => {
    await installTestOwnerHost();
  });
  it("isolates sparse pinned Federation viewers from unrelated PR updates, row-only events, and local reconciliation while preserving real updates", async () => {
    const scheduleArb = fc.array(
      fc.record({
        kind: fc.constantFrom(
          "unrelated-pr",
          "pinned-pr",
          "unrelated-acp-runtime",
          "unrelated-rewound",
          "pinned-acp-runtime",
          "viewer-live-reconciled",
          "noop-owner-reconciled",
          "add-descendant",
          "reconnect-viewer",
        ),
        viewerIndex: fc.integer({ min: 0, max: 1 }),
        prNumber: fc.integer({ min: 5000, max: 5010 }),
        stepTag: fc.integer({ min: 1, max: 999 }),
      }),
      { minLength: 4, maxLength: 14 },
    );

    await fc.assert(fc.asyncProperty(scheduleArb, async (steps) => {
      const timers = createVirtualTimers();
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      mocks.profileStore = overlayStore;
      const store = new NavigationQueryStore();

      const pinnedPr0 = makePr(4001, "pending");
      const pinnedPr1 = makePr(4002, "pending");
      const rows: NavigationThreadSummary[] = [
        makeThread("root-0", { prs: [pinnedPr0] }),
        makeThread("child-0", { parentThreadId: "root-0", parentThreadBackend: "codex" }),
        makeThread("root-1", { prs: [pinnedPr1] }),
        makeThread("unrelated-0", { prs: [makePr(5001, "pending")] }),
        makeThread("unrelated-1"),
      ];

      // Persist raw PR attachments in SQLite so owner-side lookup sees real stored state.
      for (const row of rows) {
        if (!row.prs?.length) continue;
        db.raw.prepare("INSERT OR REPLACE INTO threads(thread_id, payload) VALUES (?, ?)").run(
          buildThreadIdentityKey(row.source, row.id),
          JSON.stringify({ backend: row.source, threadId: row.id, prs: row.prs }),
        );
      }

      const { registry: ownerRegistry } = createTestRegistry(rows);
      mocks.registry = ownerRegistry;
      await loadLocalNavigationQueryIndex({
        backend: "all",
        callerReason: "mbt-seed-stacks",
        includeStacks: true,
        registry: ownerRegistry,
      });

      const owner = new DesktopFederationRuntime() as unknown as {
        localInstanceId: string;
        router: FederationRouter;
        applyEventSubscription: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
        forwardLocalBackendEvent: (event: AgentEvent) => void;
      };
      owner.localInstanceId = "owner_mbt";
      owner.router = new FederationRouter({ localInstanceId: "owner_mbt" });

      const prStates = new Map<string, PrSummary["state"]>([
        ["github.com/pwrdrvr/PwrAgnt#4001", "pending"],
        ["github.com/pwrdrvr/PwrAgnt#4002", "pending"],
      ]);

      const snapshot = (): NavigationSnapshot => ({
        backend: "all",
        fetchedAt: 1,
        unchanged: false,
        threads: rows.map((row) => ({
          ...row,
          ...(row.prs?.length
            ? {
                prs: row.prs.map((pr) => ({
                  ...pr,
                  state: prStates.get(`github.com/${pr.org}/${pr.repo}#${pr.number}`) ?? pr.state,
                })),
              }
            : {}),
        })),
        inboxThreadKeys: [],
        directories: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
      });

      const counters = {
        unrelatedPrNotifications: 0,
        unrelatedPrRequests: 0,
        unrelatedRowNotifications: 0,
        unrelatedRowRequests: 0,
        reconciledNotifications: 0,
        reconciledRequests: 0,
        reconnectRequests: 0,
      };

      let activeBucket: "cold" | "unrelated-pr" | "unrelated-row" | "reconciled" | "reconnect" | "other" = "cold";

      const viewers: Array<{
        id: string;
        runtime: DesktopFederationRuntime;
        cache: RemoteThreadSummaryCache;
        connected: boolean;
        pinId: string;
      }> = [];

      try {
        for (let i = 0; i < 2; i++) {
          const viewerId = `viewer_${i}`;
          const viewerRuntime = new DesktopFederationRuntime();
          const viewerState = viewerRuntime as unknown as { localInstanceId: string; router: FederationRouter };
          viewerState.localInstanceId = viewerId;
          viewerState.router = new FederationRouter({ localInstanceId: viewerId });
          viewerState.router.registerConnection({
            peerId: "owner_mbt",
            capabilities: [...FEDERATION_CAPABILITIES],
            sendEnvelope: (envelope) => {
              owner.applyEventSubscription(envelope, viewerId);
            },
          });

          const backend = {
            getNavigationQueryPage: async (request) => {
              if (activeBucket === "unrelated-pr") counters.unrelatedPrRequests++;
              if (activeBucket === "unrelated-row") counters.unrelatedRowRequests++;
              if (activeBucket === "reconciled") counters.reconciledRequests++;
              if (activeBucket === "reconnect") counters.reconnectRequests++;
              return await store.readPage({
                request,
                scopeKey: viewerId,
                loadIndex: async () => snapshot(),
              });
            },
          } satisfies Partial<FederationBackendOperations>;

          const entry = {
            id: viewerId,
            runtime: viewerRuntime,
            cache: undefined as unknown as RemoteThreadSummaryCache,
            connected: true,
            pinId: `root-${i}`,
          };

          entry.cache = new RemoteThreadSummaryCache({
            now: timers.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
            peers: () => entry.connected
              ? [{ target: { scope: "remote", instanceId: "owner_mbt" }, label: "Owner", capabilities: [...FEDERATION_CAPABILITIES] }]
              : [],
            peerStatus: () => ({ status: entry.connected ? "connected" : "disconnected" }),
            hasNavigationSubscription: () => entry.connected,
            fetchSnapshot: async () => { throw new Error("Full snapshot forbidden"); },
            fetchArchivedThreads: async () => [],
            fetchPinnedSnapshot: async (target, keys, options, state) => {
              const snap = await readFederationPinnedSnapshot(backend as FederationBackendOperations, keys, options, state);
              return {
                ...snap,
                threads: snap.threads.map((thread) => ({
                  ...thread,
                  federation: {
                    ref: buildFederatedThreadRef({ backend: thread.source, instanceId: target.instanceId, threadId: thread.id }),
                    instanceLabel: "Owner",
                    peerStatus: "connected" as const,
                    capabilities: [...FEDERATION_CAPABILITIES],
                  },
                })),
              };
            },
            onPeerInterestChanged: (interests) => {
              viewerRuntime.setEventSubscriptions("pins", interests.map((interest) => ({
                sourceInstanceId: interest.instanceId,
                eventClasses: ["navigation"],
                threadSelection: interest.threadSelection,
              })));
            },
          });

          owner.router.registerConnection({
            peerId: viewerId,
            capabilities: [...FEDERATION_CAPABILITIES],
            sendEnvelope: (envelope) => {
              if (!entry.connected || envelope.kind !== "notification" || envelope.method !== "backend.event") return;
              if (activeBucket === "unrelated-pr") counters.unrelatedPrNotifications++;
              if (activeBucket === "unrelated-row") counters.unrelatedRowNotifications++;
              if (activeBucket === "reconciled") counters.reconciledNotifications++;
              entry.cache.invalidate("owner_mbt", envelope.params as AgentEvent);
            },
          });

          await entry.cache.resolvePinnedThreads([{
            ref: buildFederatedThreadRef({ backend: "codex", instanceId: "owner_mbt", threadId: entry.pinId }),
            addedAt: 1,
            instanceLabel: "Owner",
          }]);
          viewers.push(entry);
        }
        await settleMicrotasks();

        let descendantSeq = 0;
        for (const step of steps) {
          if (step.kind === "unrelated-pr") {
            activeBucket = "unrelated-pr";
            owner.forwardLocalBackendEvent({
              backend: "codex",
              notification: {
                method: "pullRequest/status/updated",
                params: {
                  prKey: `github.com/pwrdrvr/PwrAgnt#${step.prNumber}`,
                  pr: makePr(step.prNumber, "passing"),
                },
              },
            });
            await settleMicrotasks();
          } else if (step.kind === "pinned-pr") {
            activeBucket = "other";
            const prNumber = step.viewerIndex === 0 ? 4001 : 4002;
            const nextState: PrSummary["state"] = step.stepTag % 2 === 0 ? "passing" : "failing";
            const prKey = `github.com/pwrdrvr/PwrAgnt#${prNumber}`;
            prStates.set(prKey, nextState);
            owner.forwardLocalBackendEvent({
              backend: "codex",
              notification: {
                method: "pullRequest/status/updated",
                params: {
                  prKey,
                  pr: makePr(prNumber, nextState),
                },
              },
            });
            await settleMicrotasks();
          } else if (step.kind === "unrelated-acp-runtime" || step.kind === "unrelated-rewound") {
            activeBucket = "unrelated-row";
            owner.forwardLocalBackendEvent({
              backend: "codex",
              notification: step.kind === "unrelated-acp-runtime"
                ? { method: "thread/acpRuntime/updated", params: { threadId: "unrelated-1", acpRuntime: {} } }
                : { method: "thread/rewound", params: { threadId: "unrelated-1", updatedAt: 200 + step.stepTag } },
            } as AgentEvent);
            await settleMicrotasks();
          } else if (step.kind === "pinned-acp-runtime") {
            activeBucket = "other";
            const targetId = `root-${step.viewerIndex}`;
            const targetRow = rows.find((r) => r.id === targetId)!;
            targetRow.title = `Updated ${targetId} ${step.stepTag}`;
            owner.forwardLocalBackendEvent({
              backend: "codex",
              notification: { method: "thread/acpRuntime/updated", params: { threadId: targetId, acpRuntime: {} } },
            } as AgentEvent);
            await settleMicrotasks();
          } else if (step.kind === "viewer-live-reconciled" || step.kind === "noop-owner-reconciled") {
            activeBucket = "reconciled";
            owner.forwardLocalBackendEvent({
              backend: "codex",
              federationLocalOnly: true,
              notification: {
                method: "navigation/invalidated",
                params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD },
              },
            } as AgentEvent);
            await settleMicrotasks();
          } else if (step.kind === "add-descendant") {
            activeBucket = "other";
            const childId = `desc-${++descendantSeq}`;
            rows.push(makeThread(childId, { parentThreadId: `root-${step.viewerIndex}`, parentThreadBackend: "codex" }));
            owner.forwardLocalBackendEvent({
              backend: "codex",
              notification: { method: "thread/parent/set", params: { threadId: childId, parentThreadId: `root-${step.viewerIndex}` } },
            } as AgentEvent);
            await settleMicrotasks();
          } else if (step.kind === "reconnect-viewer") {
            const target = viewers[step.viewerIndex]!;
            activeBucket = "reconnect";
            target.connected = false;
            target.cache.invalidate("owner_mbt");
            await settleMicrotasks(20);
            target.connected = true;
            const beforeReqs = counters.reconnectRequests;
            target.cache.invalidate("owner_mbt");
            await settleMicrotasks();
            // A single reconnect must perform at most 1 revalidation pass (no ping-pong loop).
            expect(counters.reconnectRequests - beforeReqs).toBeLessThanOrEqual(1);
          }
        }

        // Let the owner's trailing refresh reach the viewer before checking
        // eventual state; unrelated events must not cause their own work.
        activeBucket = "other";
        timers.advance(1_000);
        await settleMicrotasks();

        // Scaling oracles: zero spurious fan-out on unrelated PRs, unrelated row-only updates, or local reconciliation.
        expect(counters.unrelatedPrNotifications).toBe(0);
        expect(counters.unrelatedPrRequests).toBe(0);
        expect(counters.unrelatedRowNotifications).toBe(0);
        expect(counters.unrelatedRowRequests).toBe(0);
        expect(counters.reconciledNotifications).toBe(0);
        expect(counters.reconciledRequests).toBe(0);

        // Correctness oracle: every viewer's cached pinned group matches ground truth.
        for (let i = 0; i < viewers.length; i++) {
          const viewer = viewers[i]!;
          const cached = viewer.cache.cachedRemoteThreads();
          const expectedIds = rows
            .filter((r) => r.id === viewer.pinId || r.parentThreadId === viewer.pinId)
            .map((r) => r.id)
            .sort();
          expect(cached.map((t) => t.id).sort()).toEqual(expectedIds);
          const expectedRoot = snapshot().threads.find((t) => t.id === viewer.pinId)!;
          const actualRoot = cached.find((t) => t.id === viewer.pinId)!;
          expect(actualRoot.title).toBe(expectedRoot.title);
          expect(actualRoot.prs?.[0]?.state).toBe(expectedRoot.prs?.[0]?.state);
        }
      } finally {
        for (const viewer of viewers) viewer.cache.dispose();
        mocks.registry = undefined;
        mocks.profileStore = undefined;
        db.close();
      }
    }), { numRuns: 5, seed: 20261205 });
  });

  it("pins shrunk counterexample: unrelated PR burst, row-only thread/acpRuntime/updated, and local reconciliation produce zero sparse pin fan-out", async () => {
    const db = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(db);
    mocks.profileStore = overlayStore;
    const store = new NavigationQueryStore();
    const pinnedPr = makePr(4001, "pending");
    const rows: NavigationThreadSummary[] = [
      makeThread("root-0", { prs: [pinnedPr] }),
      makeThread("child-0", { parentThreadId: "root-0", parentThreadBackend: "codex" }),
      makeThread("unrelated-0", { prs: [makePr(5086, "pending")] }),
    ];
    for (const row of rows) {
      if (!row.prs?.length) continue;
      db.raw.prepare("INSERT OR REPLACE INTO threads(thread_id, payload) VALUES (?, ?)").run(
        buildThreadIdentityKey(row.source, row.id),
        JSON.stringify({ backend: row.source, threadId: row.id, prs: row.prs }),
      );
    }
    const { registry: ownerRegistry } = createTestRegistry(rows);
    mocks.registry = ownerRegistry;
    await loadLocalNavigationQueryIndex({
      backend: "all",
      callerReason: "counterexample-seed-stacks",
      includeStacks: true,
      registry: ownerRegistry,
    });
    const owner = new DesktopFederationRuntime() as unknown as {
      localInstanceId: string;
      router: FederationRouter;
      applyEventSubscription: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
      forwardLocalBackendEvent: (event: AgentEvent) => void;
    };
    owner.localInstanceId = "owner_pin_counterexample";
    owner.router = new FederationRouter({ localInstanceId: "owner_pin_counterexample" });
    const viewerRuntime = new DesktopFederationRuntime();
    const viewerState = viewerRuntime as unknown as { localInstanceId: string; router: FederationRouter };
    viewerState.localInstanceId = "viewer_0";
    viewerState.router = new FederationRouter({ localInstanceId: "viewer_0" });
    viewerState.router.registerConnection({
      peerId: "owner_pin_counterexample",
      capabilities: [...FEDERATION_CAPABILITIES],
      sendEnvelope: (envelope) => { owner.applyEventSubscription(envelope, "viewer_0"); },
    });
    let requests = 0;
    let notifications = 0;
    const backend = {
      getNavigationQueryPage: async (request) => {
        requests++;
        return await store.readPage({
          request,
          scopeKey: "viewer_0",
          loadIndex: async () => ({
            backend: "all",
            fetchedAt: 1,
            unchanged: false,
            threads: rows,
            inboxThreadKeys: [],
            directories: [],
            launchpadDefaults: { backend: "codex", executionMode: "default" },
          }),
        });
      },
    } satisfies Partial<FederationBackendOperations>;
    const cache = new RemoteThreadSummaryCache({
      peers: () => [{ target: { scope: "remote", instanceId: "owner_pin_counterexample" }, label: "Owner", capabilities: [...FEDERATION_CAPABILITIES] }],
      peerStatus: () => ({ status: "connected" }),
      hasNavigationSubscription: () => true,
      fetchSnapshot: async () => { throw new Error("Full snapshot forbidden"); },
      fetchArchivedThreads: async () => [],
      fetchPinnedSnapshot: (target, keys, options, state) =>
        readFederationPinnedSnapshot(backend as FederationBackendOperations, keys, options, state),
      onPeerInterestChanged: (interests) => {
        viewerRuntime.setEventSubscriptions("pins", interests.map((interest) => ({
          sourceInstanceId: interest.instanceId,
          eventClasses: ["navigation"],
          threadSelection: interest.threadSelection,
        })));
      },
    });
    owner.router.registerConnection({
      peerId: "viewer_0",
      capabilities: [...FEDERATION_CAPABILITIES],
      sendEnvelope: (envelope) => {
        if (envelope.kind !== "notification" || envelope.method !== "backend.event") return;
        notifications++;
        cache.invalidate("owner_pin_counterexample", envelope.params as AgentEvent);
      },
    });
    try {
      await cache.resolvePinnedThreads([{
        ref: buildFederatedThreadRef({ backend: "codex", instanceId: "owner_pin_counterexample", threadId: "root-0" }),
        addedAt: 1,
        instanceLabel: "Owner",
      }]);
      await settleMicrotasks();
      expect(requests).toBe(1);
      requests = 0;
      notifications = 0;

      // Exact live-captured burst pattern: 9 unrelated PR #5086 notices + 4 local liveIndex/reconciled + 1 unpinned thread/acpRuntime/updated.
      for (let i = 0; i < 9; i++) {
        owner.forwardLocalBackendEvent({
          backend: "codex",
          notification: {
            method: "pullRequest/status/updated",
            params: { prKey: "github.com/pwrdrvr/PwrAgnt#5086", pr: makePr(5086, "passing") },
          },
        });
      }
      for (let i = 0; i < 4; i++) {
        owner.forwardLocalBackendEvent({
          backend: "codex",
          federationLocalOnly: true,
          notification: {
            method: "navigation/invalidated",
            params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD },
          },
        } as AgentEvent);
      }
      owner.forwardLocalBackendEvent({
        backend: "codex",
        notification: { method: "thread/acpRuntime/updated", params: { threadId: "unrelated-0", acpRuntime: {} } },
      } as AgentEvent);
      await settleMicrotasks();

      expect(notifications).toBe(0);
      expect(requests).toBe(0);
    } finally {
      cache.dispose();
      mocks.registry = undefined;
      mocks.profileStore = undefined;
      db.close();
    }
  });

  it("classifies row-only thread methods and ignores only federationLocalOnly live-index reconciliation in stack invalidation", () => {
    expect(navigationInvalidationMayChangeMembership("thread/acpRuntime/updated")).toBe(false);
    expect(navigationInvalidationMayChangeMembership("thread/rewound")).toBe(false);
    expect(navigationInvalidationMayChangeMembership("thread/codexEnvironment/updated")).toBe(false);
    expect(navigationInvalidationMayChangeMembership("thread/codexInvalidIdRecovery/updated")).toBe(false);
    expect(navigationInvalidationMayChangeMembership("thread/automations/updated")).toBe(false);

    // Non-local liveIndex/reconciled represents a real unannounced provider/geometry change and must invalidate stacks.
    expect(stackIndexEventInvalidates({
      method: "navigation/invalidated",
      params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD },
    })).toBe(true);
    // Viewer-local / no-op federationLocalOnly liveIndex/reconciled must not trigger redundant stack rebuilds.
    expect(stackIndexEventInvalidates({
      method: "navigation/invalidated",
      params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD },
    }, undefined, true)).toBe(false);
    expect(safeNavigationDiagnosticTrigger(NAVIGATION_LIVE_INDEX_RECONCILED_METHOD))
      .toBe(NAVIGATION_LIVE_INDEX_RECONCILED_METHOD);
  });

  it("conservatively forwards PR updates when stack projections are absent or stale and filters once fresh", async () => {
    const db = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(db);
    mocks.profileStore = overlayStore;
    const threads = [
      makeThread("git-thread", {
        gitBranch: "feat-1",
        linkedDirectories: [{ id: "dir-1", path: "/repo/wt", label: "wt", kind: "local", worktreePath: "/repo/wt", gitBranch: "feat-1" }],
      }),
      makeThread("sibling-git-thread", {
        gitBranch: "feat-2",
        linkedDirectories: [{ id: "dir-2", path: "/repo/wt2", label: "wt2", kind: "local", worktreePath: "/repo/wt2", gitBranch: "feat-2" }],
      }),
      makeThread("plain-thread", { linkedDirectories: [] }),
    ];
    // Attach a stored PR to sibling-git-thread so freshStacks.prScope records github.com/pwrdrvr/pwragnt
    // while git-thread itself is NOT yet a member of any stack.
    db.raw.prepare("INSERT OR REPLACE INTO threads(thread_id, payload) VALUES (?, ?)").run(
      buildThreadIdentityKey("codex", "sibling-git-thread"),
      JSON.stringify({ backend: "codex", threadId: "sibling-git-thread", prs: [makePr(4100, "pending", "pwrdrvr/PwrAgnt")] }),
    );
    const { registry, listeners } = createTestRegistry(threads);
    mocks.registry = registry;

    try {
      // 1. Headless Outpost / pre-enrichment: neither live nor latestStackProjections exists.
      expect(subscribedThreadsMayReferencePullRequest({
        registry,
        threads: [{ backend: "codex", threadId: "git-thread" }],
        prKeys: ["github.com/other/unrelated#9999"],
      })).toBe(true);

      // 2. Settled LiveNavigationIndex without stack projection: plain non-Git threads filter out,
      // while Git-bearing stack candidates still conservatively return true.
      for (let attempt = 0; attempt < 20; attempt++) {
        const index = await loadSidebarNavigationQueryIndex({ backend: "all", callerReason: "test-sidebar", registry });
        if (index.coverage?.state === "complete") break;
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      expect(subscribedThreadsMayReferencePullRequest({
        registry,
        threads: [{ backend: "codex", threadId: "plain-thread" }],
        prKeys: ["github.com/pwrdrvr/PwrAgnt#9999"],
      })).toBe(false);
      expect(subscribedThreadsMayReferencePullRequest({
        registry,
        threads: [{ backend: "codex", threadId: "git-thread" }],
        prKeys: ["github.com/other/unrelated#9999"],
      })).toBe(true);

      // 3. Once a fresh stack projection completes:
      //    - Unstacked Git candidate threads still forward PRs in repositories covered by prScope
      //      (e.g. a newly opened PR in the same repo before stackInputEpoch advances).
      //    - PRs in unrelated repositories outside prScope are filtered out.
      await loadLocalNavigationQueryIndex({ backend: "all", callerReason: "test-stacks", includeStacks: true, registry });
      expect(subscribedThreadsMayReferencePullRequest({
        registry,
        threads: [{ backend: "codex", threadId: "git-thread" }],
        prKeys: ["github.com/pwrdrvr/PwrAgnt#9999"],
      })).toBe(true);
      expect(subscribedThreadsMayReferencePullRequest({
        registry,
        threads: [{ backend: "codex", threadId: "git-thread" }],
        prKeys: ["github.com/other/unrelated#9999"],
      })).toBe(false);

      // 4. After a stack-invalidating event makes latestStackProjections stale, Git-bearing threads
      // return to conservative forwarding until the next projection completes.
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: { method: "thread/started", params: { thread: { id: "new-thread" } } },
        } as AgentEvent);
      }
      expect(subscribedThreadsMayReferencePullRequest({
        registry,
        threads: [{ backend: "codex", threadId: "git-thread" }],
        prKeys: ["github.com/other/unrelated#9999"],
      })).toBe(true);

      // 5. If a stack projection finishes with an unavailable/incomplete catalog (prScope: undefined),
      // freshStacks is NOT treated as authoritative and Git candidates stay conservative.
      const incompleteSpy = vi.spyOn(StackReader.prototype, "read").mockResolvedValueOnce({
        stacks: [],
        catalogs: [{ status: "unavailable" }],
      });
      try {
        await loadLocalNavigationQueryIndex({ backend: "all", callerReason: "test-stacks-incomplete", includeStacks: true, registry });
      } finally {
        incompleteSpy.mockRestore();
      }
      expect(subscribedThreadsMayReferencePullRequest({
        registry,
        threads: [{ backend: "codex", threadId: "git-thread" }],
        prKeys: ["github.com/other/unrelated#9999"],
      })).toBe(true);
    } finally {
      mocks.registry = undefined;
      mocks.profileStore = undefined;
      db.close();
    }
  });

  it("still invalidates viewer projections (including includeStacks) on federationLocalOnly liveIndex/reconciled while keeping owner-only reads cached", async () => {
    const db = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(db);
    mocks.profileStore = overlayStore;
    const threads = [makeThread("t1", { linkedDirectories: [] })];
    let listCalls = 0;
    const { registry, listeners } = createTestRegistry(threads, {
      onList: () => { listCalls++; },
    });
    mocks.registry = registry;

    try {
      const viewerSource = {};
      const stackedViewerSource = {};
      let viewerProjects = 0;
      let stackedViewerProjects = 0;
      await loadLocalNavigationQueryIndex({ backend: "all", callerReason: "owner-read", registry });
      await loadLocalNavigationQueryIndex({ backend: "all", callerReason: "owner-stacks", includeStacks: true, registry });
      await loadLocalNavigationQueryIndex({
        backend: "all",
        callerReason: "viewer-read",
        registry,
        viewer: {
          source: viewerSource,
          project: async (index) => {
            viewerProjects++;
            return index;
          },
        },
      });
      await loadLocalNavigationQueryIndex({
        backend: "all",
        callerReason: "viewer-stacks-read",
        includeStacks: true,
        registry,
        viewer: {
          source: stackedViewerSource,
          project: async (index) => {
            stackedViewerProjects++;
            return index;
          },
        },
      });
      const initialListCalls = listCalls;
      expect(viewerProjects).toBe(1);
      expect(stackedViewerProjects).toBe(1);

      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationLocalOnly: true,
          notification: {
            method: "navigation/invalidated",
            params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD },
          },
        } as AgentEvent);
      }

      // Owner-only reads (both stack-free and includeStacks) remain cached.
      await loadLocalNavigationQueryIndex({ backend: "all", callerReason: "owner-read-2", registry });
      await loadLocalNavigationQueryIndex({ backend: "all", callerReason: "owner-stacks-2", includeStacks: true, registry });
      expect(listCalls).toBe(initialListCalls);

      // Both stack-free and includeStacks viewer projections were invalidated and run again.
      await loadLocalNavigationQueryIndex({
        backend: "all",
        callerReason: "viewer-read-2",
        registry,
        viewer: {
          source: viewerSource,
          project: async (index) => {
            viewerProjects++;
            return index;
          },
        },
      });
      await loadLocalNavigationQueryIndex({
        backend: "all",
        callerReason: "viewer-stacks-read-2",
        includeStacks: true,
        registry,
        viewer: {
          source: stackedViewerSource,
          project: async (index) => {
            stackedViewerProjects++;
            return index;
          },
        },
      });
      expect(viewerProjects).toBe(2);
      expect(stackedViewerProjects).toBe(2);
    } finally {
      mocks.registry = undefined;
      mocks.profileStore = undefined;
      db.close();
    }
  });

  it("reuses a settled LiveNavigationIndex snapshot for owner group-members reads without rebuilding SQLite while preserving archive display demand", async () => {
    const db = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(db);
    mocks.profileStore = overlayStore;
    const readIndexSpy = vi.spyOn(overlayStore, "readNavigationQueryIndex");
    const listeners = new Set<(event: AgentEvent) => void>();
    const archiveRequests: string[] = [];
    let listCalls = 0;

    const providerThreads = [
      makeThread("root-a", { linkedDirectories: [] }),
      makeThread("child-a", { parentThreadId: "root-a", parentThreadBackend: "codex", linkedDirectories: [] }),
    ];

    const registry = {
      onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      publishLocalEvent: async (event: AgentEvent) => {
        for (const listener of listeners) listener(event);
      },
      listThreads: async (params: { archiveDisplay?: { bind: (fn: (caller: string) => void) => void } }) => {
        listCalls++;
        params.archiveDisplay?.bind((caller) => archiveRequests.push(caller));
        return providerThreads;
      },
      getStartupProviderRefreshStatus: () => ({ state: "idle" as const }),
      isIncompleteThreadList: () => false,
      getNavigationInputRequestThreadKeys: () => new Set<string>(),
      withNavigationSubAgentActivity: <T>(rows: T) => rows,
      hydrateThreadGitWorkingStates: <T>(rows: T) => rows,
      withNavigationPrimaryGitRepositories: <T>(rows: T) => rows,
      reconcileSqliteNavigationThreads: async <T>(rows: T) => rows,
    } as unknown as DesktopBackendRegistry;

    try {
      // Warm the owner's LiveNavigationIndex through the sidebar path.
      const sidebarIndex = await loadSidebarNavigationQueryIndex({
        registry,
        callerReason: "renderer-navigation-query",
        archiveDisplay: true,
        includeStacks: false,
      });
      expect(sidebarIndex.coverage?.state).toBe("complete");
      expect(sidebarIndex.threads.map((t) => t.id).sort()).toEqual(["child-a", "root-a"]);

      const listsAfterWarm = listCalls;
      const sqliteReadsAfterWarm = readIndexSpy.mock.calls.length;
      archiveRequests.length = 0;

      // Repeated owner group-members (pins) reads while LiveNavigationIndex is settled
      // must reuse the live snapshot in O(1) without rebuilding SQLite or relisting providers.
      for (let i = 0; i < 5; i++) {
        const pinIndex = await loadLocalNavigationQueryIndex({
          registry,
          callerReason: "federation-navigation-query",
          archiveDisplay: true,
          useSavedStartupInventory: true,
          reuseSettledLive: true,
          includeStacks: false,
        });
        expect(pinIndex.threads.map((t) => t.id).sort()).toEqual(["child-a", "root-a"]);
        expect(pinIndex.coverage?.state).toBe("complete");
      }

      expect(listCalls).toBe(listsAfterWarm);
      expect(readIndexSpy.mock.calls.length).toBe(sqliteReadsAfterWarm);
      expect(archiveRequests).toContain("federation-navigation-query");
    } finally {
      readIndexSpy.mockRestore();
      mocks.profileStore = undefined;
      db.close();
    }
  });

  it("bounds StackReader Git launches across worktree fleets when roster admission declines due to includeIf config while agreeing with Git on config and HEAD edits", async () => {
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    const sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-stack-declined-roster-")));
    onTestFinished(async () => await rm(sandbox, { recursive: true, force: true }));

    const primary = path.join(sandbox, "primary");
    const home = path.join(sandbox, "home");
    const xdg = path.join(sandbox, "xdg");
    await Promise.all([mkdir(primary), mkdir(home), mkdir(xdg)]);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("XDG_CONFIG_HOME", xdg);
    onTestFinished(() => { vi.unstubAllEnvs(); });

    // Simulate a user ~/.gitconfig with an includeIf pattern that causes
    // configCanVaryAcrossWorktrees() to decline roster admission, plus a
    // conditional onbranch target file that is FALSE at the `main` seed.
    const topicExtraPath = path.join(home, "topic-extra.gitconfig");
    await writeFile(topicExtraPath, "# valid conditional include target\n");
    await writeFile(
      path.join(home, ".gitconfig"),
      '[includeIf "gitdir:~/other/"]\n\tpath = ~/.gitconfig-other\n[includeIf "onbranch:topic"]\n\tpath = topic-extra.gitconfig\n',
    );
    await writeFile(path.join(home, "invalid-config"), "[broken config\n");

    initGitRepo(primary);
    await writeStackCatalog(primary, "declined-roster");
    git(primary, "checkout", "-q", "main");

    const worktreeCount = 8;
    const worktrees: string[] = [];
    for (let i = 0; i < worktreeCount; i++) {
      const branch = i === 0 ? "topic" : `wt-${i}`;
      const wtPath = path.join(sandbox, `worktree-${i}`);
      if (i === 0) git(primary, "worktree", "add", "-q", wtPath, "topic");
      else git(primary, "worktree", "add", "-q", "-b", branch, wtPath);
      worktrees.push(wtPath);
    }

    const rows = [
      gitRow(primary, "primary", "main"),
      ...worktrees.map((wt, i) => gitRow(wt, `wt-${i}`, i === 0 ? "topic" : `wt-${i}`)),
    ];

    let now = 1_000;
    const reader = new StackReader(() => now, 3);
    const starts = vi.spyOn(gitSubprocessDiagnostics, "startGit");
    onTestFinished(() => starts.mockRestore());

    const readSidebar = async () => {
      const offset = starts.mock.calls.length;
      const result = await reader.read(rows, [], undefined, undefined, new StackReadObservation({}, { source: "sidebar" }));
      const launched = starts.mock.calls
        .slice(offset)
        .filter(([, , purpose]) => purpose === "stack-checkout")
        .map(([, args]) => args[0]);
      return { result, launched };
    };

    // Cold pass: roster declines (config runs, worktree list does not), worktrees are discovered once.
    const cold = await readSidebar();
    expect(cold.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:wt-0");
    expect(cold.launched.filter((verb) => verb === "config")).toHaveLength(1);
    expect(cold.launched.filter((verb) => verb === "worktree")).toHaveLength(0);

    // Warm pass (2s later): must reuse corroborated inventoryCheckouts cache instead of
    // re-spawning rev-parse for all 8 linked worktrees!
    now += 2_000;
    const warm = await readSidebar();
    expect(warm.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:wt-0");
    expect(warm.launched.filter((verb) => verb === "rev-parse").length).toBeLessThanOrEqual(1);

    // After 30s TTL expiry: backgroundTtlRevalidationBudget (3) caps revalidations
    // well below the 8-worktree fleet (1 seed + 3 budgeted revalidations <= 4).
    now += 35_000;
    const postTtl = await readSidebar();
    expect(postTtl.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:wt-0");
    expect(postTtl.launched.filter((verb) => verb === "rev-parse").length).toBeLessThanOrEqual(4);

    // Soundness oracle 1: editing ONLY the conditionally included target file
    // (`topic-extra.gitconfig`, whose `onbranch:topic` condition is FALSE at the
    // `primary` seed on `main`) without touching `~/.gitconfig` must invalidate
    // immediately (within TTL!) and agree with live Git!
    now += 1_000;
    await writeFile(topicExtraPath, "[broken conditional target\n");
    const brokenTarget = await readSidebar();
    expect(brokenTarget.result.stacks[0]?.layers[0]?.thread?.key).toBeUndefined();

    // Restoring the conditionally included target file must restore binding immediately!
    now += 1_000;
    await writeFile(topicExtraPath, "# valid conditional include target\n");
    const restoredTarget = await readSidebar();
    expect(restoredTarget.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:wt-0");

    // Seed-order invariance oracle: visiting worktree-0 (`topic`, where the onbranch
    // include matches) as the seed instead of `primary` (`main`, where it does not)
    // must keep the same seed-independent declined config key and reuse cached checkouts!
    now += 1_000;
    const topicFirstOffset = starts.mock.calls.length;
    const topicFirst = await reader.read(
      [...worktrees.map((wt, i) => gitRow(wt, `wt-${i}`, i === 0 ? "topic" : `wt-${i}`)), gitRow(primary, "primary", "main")],
      [],
      undefined,
      undefined,
      new StackReadObservation({}, { source: "sidebar" }),
    );
    const topicFirstRevParses = starts.mock.calls
      .slice(topicFirstOffset)
      .filter(([, args, purpose]) => purpose === "stack-checkout" && args[0] === "rev-parse");
    expect(topicFirst.stacks[0]?.layers[0]?.thread?.key).toBe("codex:wt-0");
    // Only the new seed (plus primary if uncached as previous seed) runs rev-parse;
    // the remaining 7 linked worktrees stay cached without thrashing!
    expect(topicFirstRevParses.length).toBeLessThanOrEqual(2);

    // Soundness oracle 2: editing ~/.gitconfig to break branch `topic` via onbranch include
    // must invalidate immediately (within TTL!) and agree with live Git!
    now += 1_000;
    await writeFile(
      path.join(home, ".gitconfig"),
      '[includeIf "gitdir:~/other/"]\n\tpath = ~/.gitconfig-other\n[includeIf "onbranch:topic"]\n\tpath = invalid-config\n',
    );
    const broken = await readSidebar();
    expect(broken.result.stacks[0]?.layers[0]?.thread?.key).toBeUndefined();

    // Removing the broken include must restore binding immediately!
    now += 1_000;
    await writeFile(path.join(home, ".gitconfig"), '[includeIf "gitdir:~/other/"]\n\tpath = ~/.gitconfig-other\n');
    const restored = await readSidebar();
    expect(restored.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:wt-0");
  });

  it("keeps viewer-local LiveNavigationIndex reconciliation local while still notifying stale-served remote Federation windows", async () => {
    const providerRows = [makeThread("a", { linkedDirectories: [] })];
    const notifications: Array<{ row: unknown; options: { localOnly?: boolean } | undefined }> = [];
    let listGate = Promise.withResolvers<void>();
    listGate.resolve();
    let version = 0;

    const live = new LiveNavigationIndex({
      backend: "all",
      version: () => `v${version}`,
      changedKeys: () => undefined,
      sqlite: async (rows) => rows,
      list: async () => {
        await listGate.promise;
        return { rows: structuredClone(providerRows), coverage: { state: "complete" } };
      },
      join: async (rows, coverage) => ({
        threads: rows.map((row) => ({ ...row, inbox: { inInbox: false } })),
        directories: [],
        coverage,
      }),
      cached: (_, id) => providerRows.find((r) => r.id === id),
      projectRows: async (rows) => rows.map((row) => ({ ...row, inbox: { inInbox: false } })),
      directories: async () => ({ directories: [] }),
      inputKeys: () => new Set(),
      notify: (row, options) => {
        notifications.push({ row, options });
      },
      failed: (error) => { throw error; },
    });

    try {
      const owner = await live.read();
      expect(owner.threads.map((t) => t.id)).toEqual(["a"]);

      // 1. Viewer-local remote pin merge (serveStale) must notify with localOnly: true
      // so Federation never broadcasts viewer-local pin refreshes to remote peers.
      const viewerSource = {};
      await live.viewer(owner, { source: viewerSource, prepare: async () => (idx) => idx }, "vp:0");
      notifications.length = 0;
      const prepareGate = Promise.withResolvers<void>();
      live.event({
        backend: "codex",
        notification: { method: "federation/eventStream/changed", params: { instanceId: "peer-1", epoch: "e1" } },
      } as AgentEvent);
      await live.viewer(owner, {
        source: viewerSource,
        prepare: async () => {
          await prepareGate.promise;
          return (idx) => ({ ...idx, threads: [...idx.threads, {
            ...idx.threads[0]!, id: "mount", inbox: { inInbox: true },
            federation: { ref: buildFederatedThreadRef({ backend: "codex", threadId: "mount", instanceId: "peer-1" }), instanceLabel: "Peer" },
          }] });
        },
      }, "vp:1");
      prepareGate.resolve();
      await settleMicrotasks(20);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.options?.localOnly).toBe(true);

      // 2. When a federated reader is served a stale snapshot while drain() reconciles
      // an owner gap, completion must broadcast (localOnly: false) so the remote window refetches.
      notifications.length = 0;
      listGate = Promise.withResolvers<void>();
      live.event({
        backend: "codex",
        notification: { method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 0 } },
      } as AgentEvent);
      await live.read(undefined, { federated: true });
      providerRows.push(makeThread("b", { linkedDirectories: [] }));
      listGate.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await settleMicrotasks(40);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.options?.localOnly).toBe(false);

      // 3. An unannounced recheck with identical state has no publication.
      notifications.length = 0;
      version++;
      await live.read();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await settleMicrotasks(40);
      expect(notifications).toHaveLength(0);

      // 4. When an unannounced gap discovers a real owner change after a scoped
      // incomplete-coverage fallback, unannouncedGap is preserved and notifies localOnly: false.
      notifications.length = 0;
      let scopedCall = 0;
      const scopedLive = new LiveNavigationIndex({
        backend: "all",
        version: () => "v0",
        changedKeys: () => undefined,
        sqlite: async (rows) => rows,
        list: async (scope) => {
          scopedCall++;
          if (scope === "codex") {
            return {
              rows: [makeThread("a", { linkedDirectories: [] })],
              coverage: { state: "degraded" as const, failedProviders: 1 },
            };
          }
          return {
            rows: scopedCall >= 3
              ? [makeThread("a", { linkedDirectories: [] }), makeThread("c", { linkedDirectories: [] })]
              : [makeThread("a", { linkedDirectories: [] })],
            coverage: { state: "complete" },
          };
        },
        join: async (rows, coverage) => ({
          threads: rows.map((row) => ({ ...row, inbox: { inInbox: false } })),
          directories: [],
          coverage,
        }),
        cached: () => undefined,
        projectRows: async (rows) => rows.map((row) => ({ ...row, inbox: { inInbox: false } })),
        directories: async () => ({ directories: [] }),
        inputKeys: () => new Set(),
        notify: (row, options) => {
          notifications.push({ row, options });
        },
        failed: (error) => { throw error; },
      });
      try {
        await scopedLive.read();
        notifications.length = 0;
        scopedLive.event({
          backend: "codex",
          notification: { method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 1 } },
        } as AgentEvent);
        await new Promise<void>((resolve) => setImmediate(resolve));
        await settleMicrotasks(40);
        await new Promise<void>((resolve) => setImmediate(resolve));
        await settleMicrotasks(40);
        expect(notifications.some((entry) => entry.options?.localOnly === false)).toBe(true);
      } finally {
        scopedLive.close();
      }
    } finally {
      live.close();
    }
  });

  it("preserves previousNavigationCursor continuity when narrowing a navigation subscription alongside a transcript change", () => {
    const owner = new DesktopFederationRuntime() as unknown as {
      localInstanceId: string;
      router: FederationRouter;
      applyEventSubscription: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
    };
    owner.localInstanceId = "owner_narrow";
    owner.router = new FederationRouter({ localInstanceId: "owner_narrow" });
    const streamNotices: Array<{ epoch?: string; previousNavigationCursor?: { epoch: string; sequence: number } }> = [];
    owner.router.registerConnection({
      peerId: "viewer_narrow",
      capabilities: [...FEDERATION_CAPABILITIES, "thread_detail"],
      sendEnvelope: (envelope) => {
        if (envelope.kind === "notification" && envelope.method === "backend.eventStream") {
          streamNotices.push(envelope.params as { epoch?: string; previousNavigationCursor?: { epoch: string; sequence: number } });
        }
      },
    });

    // Initial broad navigation + transcript subscription.
    owner.applyEventSubscription({
      id: "sub-1",
      kind: "notification",
      method: "federation.eventSubscription",
      protocolVersion: 2,
      sourceInstanceId: "viewer_narrow",
      targetInstanceId: "owner_narrow",
      createdAt: Date.now(),
      params: {
        eventClasses: ["navigation", "transcript"],
        eventClassSelections: {
          navigation: { kind: "all" },
          transcript: { kind: "threads", threads: [{ backend: "codex", threadId: "t1" }] },
        },
        eventStream: { protocol: 1, subscriptionId: "s1" },
      },
    }, "viewer_narrow");

    // Narrow navigation from { kind: "all" } -> { kind: "threads", [t1] } while switching transcript to t2.
    owner.applyEventSubscription({
      id: "sub-2",
      kind: "notification",
      method: "federation.eventSubscription",
      protocolVersion: 2,
      sourceInstanceId: "viewer_narrow",
      targetInstanceId: "owner_narrow",
      createdAt: Date.now(),
      params: {
        eventClasses: ["navigation", "transcript"],
        eventClassSelections: {
          navigation: { kind: "threads", threads: [{ backend: "codex", threadId: "t1" }] },
          transcript: { kind: "threads", threads: [{ backend: "codex", threadId: "t2" }] },
        },
        eventStream: { protocol: 1, subscriptionId: "s2" },
      },
    }, "viewer_narrow");

    expect(streamNotices).toHaveLength(2);
    expect(streamNotices[1]?.previousNavigationCursor).toEqual({
      epoch: streamNotices[0]!.epoch,
      sequence: 0,
    });
  });
});
