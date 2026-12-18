import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { acpSessionToThreadSummary } from "../app-server/acp-backend-adapter";
import { ThreadInfoStore } from "../app-server/thread-info-store";
import { DesktopMessagingBackendBridge, type DesktopMessagingFederationBridge } from "../messaging/desktop-backend-bridge";

const { readOverlay } = vi.hoisted(() => ({ readOverlay: vi.fn() }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({ getThreadOverlayState: readOverlay }) }));

type Access = "default" | "full-access";
type Action =
  | { type: "select"; mode: Access }
  | { type: "overlay"; mode: Access }
  | { type: "observe" }
  | { type: "invalidate" }
  | { type: "read"; remote: boolean; during?: Access };

function fixture(backend: "acp:antigravity" | "acp:grok", rows = 1, peers = 1) {
  const counts = { overlay: 0, cache: 0, session: 0, fallback: 0, remote: 0, peerVisits: 0 };
  const info = new ThreadInfoStore();
  const sessions = new Map<string, AcpSessionMetadata>();
  for (let index = 0; index < rows; index += 1) {
    const session: AcpSessionMetadata = { backendId: backend, sessionId: `fixture-${index}`, cwd: "/fixture",
      title: "Fixture", executionMode: "full-access", antigravityFullAccessConfirmed: true,
      createdAt: 1000, updatedAt: 1000, status: "idle" };
    sessions.set(session.sessionId, session);
    info.observeSummary({ enriched: false, identity: { backend, threadId: session.sessionId },
      observationSequence: info.reserveObservationSequence(), summary: acpSessionToThreadSummary(session) });
  }
  const session = sessions.get("fixture-0")!;
  let overlay: Access = "default";
  let duringRead: Access | undefined;
  readOverlay.mockImplementation(async () => {
    counts.overlay += 1;
    await Promise.resolve();
    if (duringRead) session.executionMode = duringRead;
    duringRead = undefined;
    return { backend, threadId: session.sessionId, executionMode: overlay, extraLinkedDirectories: [] };
  });
  // Exercise the real registry lookup and information index with provider
  // storage ports replaced by an indexed synthetic session store. Full
  // constructor/ACP transport examples live in antigravity-access and
  // backend-registry-thread-titles.
  const registry: DesktopBackendRegistry = Object.assign(Object.create(DesktopBackendRegistry.prototype), {
    threadInfoStore: info,
    acpBackend: {
      getSession: (_backend: string, id: string) => { counts.session += 1; return sessions.get(id); },
      sessionToThreadSummary: acpSessionToThreadSummary,
    },
    findThreadListCachedSummary: () => { counts.fallback += 1; throw new Error("Admission scanned cached inventories"); },
    getActiveTurnForThread: () => undefined,
    getPendingRequestForThread: () => undefined,
    isThreadTurnOccupied: () => false,
    getQueuedExecutionModeForThread: () => undefined,
    getQueuedTurnsForThread: () => [],
  });
  const cached = registry.getCachedThreadSummary.bind(registry);
  registry.getCachedThreadSummary = (request) => { counts.cache += 1; return cached(request); };
  const owner = new DesktopMessagingBackendBridge(registry);
  const target = { scope: "remote" as const, instanceId: "fixture-owner" };
  const peerRows = Array.from({ length: peers }, (_, index) => ({
    get target() { counts.peerVisits += 1; return index === peers - 1 ? target : { ...target, instanceId: `other-${index}` }; },
    label: "Fixture owner", capabilities: ["messaging_route"],
  }));
  const federation = {
    connectedPeerTargets: () => peerRows,
    remoteBackend: () => ({ resolveThreadAdmissionState: async (request: { backend: typeof backend; threadId: string }) => {
      counts.remote += 1;
      return await owner.getThreadAdmissionState(request);
    } }),
  } as unknown as DesktopMessagingFederationBridge;
  const viewer = new DesktopMessagingBackendBridge(registry, federation);
  return {
    counts, info, session,
    setOverlay: (mode: Access) => { overlay = mode; },
    read: async (remote: boolean, during?: Access) => {
      duringRead = during;
      return await (remote ? viewer : owner).getThreadAdmissionState({ backend, threadId: session.sessionId,
        ...(remote ? { federationTarget: target } : {}) });
    },
  };
}

async function replay(backend: "acp:antigravity" | "acp:grok", actions: Action[]) {
  const f = fixture(backend);
  for (const action of actions) {
    if (action.type === "select") f.session.executionMode = action.mode;
    else if (action.type === "overlay") f.setOverlay(action.mode);
    else if (action.type === "invalidate") f.info.clear();
    else if (action.type === "observe") f.info.observeSummary({ enriched: false,
      identity: { backend, threadId: f.session.sessionId }, observationSequence: f.info.reserveObservationSequence(),
      summary: acpSessionToThreadSummary(f.session) });
    else {
      const before = { ...f.counts };
      const admitted = await f.read(action.remote, action.during);
      expect(admitted.thread?.executionMode).toBe(f.session.executionMode);
      expect(f.counts.overlay - before.overlay).toBe(1);
      expect(f.counts.cache - before.cache).toBe(1);
      expect(f.counts.session - before.session).toBe(1);
      expect(f.counts.fallback).toBe(0);
      expect(f.counts.remote - before.remote).toBe(action.remote ? 1 : 0);
    }
  }
}

it("keeps local and federated admission aligned across stale observations, cold caches and in-flight mode changes", async () => {
  const access = fc.constantFrom<Access>("default", "full-access");
  const action: fc.Arbitrary<Action> = fc.oneof(
    fc.record({ type: fc.constant("select" as const), mode: access }),
    fc.record({ type: fc.constant("overlay" as const), mode: access }),
    fc.constant({ type: "observe" as const }),
    fc.constant({ type: "invalidate" as const }),
    fc.record({ type: fc.constant("read" as const), remote: fc.boolean(), during: fc.option(access, { nil: undefined }) }),
  );
  await fc.assert(fc.asyncProperty(fc.constantFrom("acp:antigravity" as const, "acp:grok" as const),
    fc.array(action, { minLength: 8, maxLength: 32, size: "max" }), replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it.each([false, true])("bounds exact admission work independently of unrelated thread population (remote=%s)", async (remote) => {
  const f = fixture("acp:antigravity", 64, 4);
  for (const cold of [false, true]) {
    if (cold) f.info.clear();
    const before = { ...f.counts };
    for (let index = 0; index < 8; index += 1) await f.read(remote);
    expect(f.counts.overlay - before.overlay).toBe(8);
    expect(f.counts.cache - before.cache).toBe(8);
    expect(f.counts.session - before.session).toBe(8);
    expect(f.counts.fallback).toBe(0);
    expect(f.counts.remote - before.remote).toBe(remote ? 8 : 0);
    expect(f.counts.peerVisits - before.peerVisits).toBe(remote ? 64 : 0);
  }
});
