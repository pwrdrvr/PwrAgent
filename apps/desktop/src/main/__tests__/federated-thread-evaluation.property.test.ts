import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type {
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createFederatedThreadInspectionHandler } from "../federation/federated-thread-inspection-service";
import { FederationRemoteBackendClient } from "../federation/federation-backend-bridge";
import { readThreadForPeer } from "../federation/federation-owner-thread-reads";
import { projectFederationThreadRead } from "../federation/federation-thread-read";
import type { FederationThreadReadRequest } from "../federation/federation-thread-read";
import type { FederationRpcEndpoint } from "../federation/federation-rpc";
import type { DesktopFederationRuntime } from "../federation/federation-runtime";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

const captureProviders = ["codex", "claude", "acp:antigravity"] as const;
type CaptureProvider = typeof captureProviders[number];
const observed = {
  interceptionCount: 1,
  boundedCaptureCount: 1,
  originalCharacters: 8_000,
  baselineParentTokens: 2_000,
  replacementTokens: 100,
  retrievedTokens: 50,
  estimatedParentTokensSaved: 1_850,
};
const replay = { entries: [], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } };

function ownerRead(request: AppServerReadThreadRequest, historySize = 0): AppServerReadThreadResponse {
  const backend = request.backend ?? "codex";
  // Claude only attaches accounting on an explicit opt-in. Codex and ACP also
  // attach it to their ordinary full snapshots.
  const include = request.includeAccounting ?? (backend !== "claude");
  return {
    backend, threadId: request.threadId, fetchedAt: 1, replay,
    ...(include ? {
      pricing: { lines: [], summaries: [], compactions: Array.from({ length: historySize }, (_, i) => ({
        backend, threadId: request.threadId, compactionId: `compaction-${i}`, observedAt: i, updatedAt: i,
      })) },
      toolAccounting: { alerts: [], invocations: [], summaries: [], tokenMiser: observed },
    } : {}),
  };
}

async function agreeWithOwner(backend: CaptureProvider, peerCount: number, historySize = 64) {
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ initializeResult: { methods: [] } }),
    overlayStore: createOverlayStoreMock(),
    mcpConnectionService: null,
  });
  const owner = vi.spyOn(registry, "readThread").mockImplementation(async (request) => ownerRead(request, historySize));
  const threadId = "capture-history";
  const instanceId = "pwr_owner";
  const resolveThread = vi.fn(async () => ({
    thread: { source: backend, id: threadId, title: "Capture history", linkedDirectories: [] },
  }));
  const request = vi.fn(async ({ params }: { params: FederationThreadReadRequest }) =>
    projectFederationThreadRead(await readThreadForPeer(registry, params)));
  const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
  const remoteBackend = vi.fn((_target: { scope: "remote"; instanceId: string }) =>
    ({ resolveThread, readThread: client.readThread.bind(client) }));
  const selectedDetail = vi.fn<DesktopFederationRuntime["remoteNavigationSelectedDetail"]>(async (_target, query) =>
    ({ protocol: 2, ref: query.ref, revision: "fixture", readiness: "ready", identity: "unresolved" }));
  const runtime = {
    connectedPeerTargets: () => [...Array.from({ length: peerCount - 1 }, (_, i) => `pwr_other_${i}`), instanceId]
      .map((id) => ({ target: { scope: "remote", instanceId: id }, label: id, capabilities: ["thread_navigation", "thread_detail"] })),
    remoteBackend,
    remoteNavigationSelectedDetail: selectedDetail,
  } as unknown as DesktopFederationRuntime;
  registry.setFederatedThreadInspectionHandler(createFederatedThreadInspectionHandler({ runtime: () => runtime }));
  const inspect = (includeEvaluation: boolean, remote: boolean) =>
    registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "read_thread", context: { backend: "codex", threadId: "caller" },
      args: { backend, threadId, includeEvaluation, ...(remote ? { instanceId } : {}) },
    });
  try {
    const local = await inspect(true, false);
    const remote = await inspect(true, true);
    const ordinary = await inspect(false, true);
    const evaluation = {
      pricing: { usageLineCount: 0, compactionCount: historySize },
      tokenMiser: { ...observed, interceptionCount: 0, interceptionDetailCount: 0 },
    };
    // The provider-independent owner totals must survive the bounded projection
    // and the request and response hops.
    expect(local).toMatchObject({ ok: true, data: { read: { evaluation } } });
    expect(remote).toMatchObject({ ok: true, data: { read: { instanceId, evaluation } } });
    expect(ordinary).toMatchObject({ ok: true, data: { read: { instanceId } } });
    if (!ordinary.ok || !("read" in ordinary.data)) throw new Error("Expected a thread read");
    expect(ordinary.data.read.evaluation).toBeUndefined();
    expect(owner.mock.calls.map(([call]) => call.includeAccounting)).toEqual([true, true, false]);
    expect(request).toHaveBeenCalledTimes(2);
    const wire = await request.mock.results[0]!.value;
    expect({ pricingRows: wire.pricing?.compactions?.length ?? 0, toolAccounting: Boolean(wire.toolAccounting) })
      .toEqual({ pricingRows: 0, toolAccounting: false });
    expect(wire).toMatchObject({ evaluation });
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThan(1_024);
    expect(resolveThread).toHaveBeenCalledTimes(2);
    expect(selectedDetail).toHaveBeenCalledTimes(2);
    expect(remoteBackend.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ scope: "remote", instanceId }]));
  } finally {
    await registry.close();
  }
}

async function keepReadModesSeparate(backend: CaptureProvider, firstAccounting: boolean, copies: number) {
  const afterLaunch = Promise.withResolvers<void>();
  const request = vi.fn(async ({ params }: { params: AppServerReadThreadRequest }) => {
    await afterLaunch.promise;
    return ownerRead(params);
  });
  const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
  const flags = Array.from({ length: 2 * copies }, (_, i) => i % 2 === 0 ? firstAccounting : !firstAccounting);
  const pending = flags.map((includeAccounting) => client.readThread({ backend, threadId: "capture-history", includeAccounting }));
  afterLaunch.resolve();
  const replies = await Promise.all(pending);
  // Coalesce identical reads, while each mode gets what it asked the owner for.
  expect(replies.map(({ toolAccounting }) => toolAccounting?.tokenMiser?.estimatedParentTokensSaved))
    .toEqual(flags.map((enabled) => enabled ? observed.estimatedParentTokensSaved : undefined));
  expect(request).toHaveBeenCalledTimes(2);
}

it("returns Claude capture accounting from the selected owner", () => agreeWithOwner("claude", 1));

it.each([64, 128, 256])("bounds evaluated Antigravity RPCs with %i historical rows", (historySize) =>
  agreeWithOwner("acp:antigravity", 1, historySize));

it("keeps Antigravity's evaluated read separate from a pending plain read", () =>
  keepReadModesSeparate("acp:antigravity", false, 1));

it("keeps a plain Codex read separate from a pending evaluated read", () =>
  keepReadModesSeparate("codex", true, 1));

it("keeps compact evaluations separate from full accounting reads", async () => {
  const afterLaunch = Promise.withResolvers<void>();
  const owner = {
    readThread: async (request: AppServerReadThreadRequest) => ownerRead(request, 64),
    getThreadTranscriptImageRoots: vi.fn(async () => []),
    getThreadTranscriptRelativeLinkBase: vi.fn(async () => undefined),
    readThreadTurnReplay: vi.fn(),
  };
  const request = vi.fn(async ({ params }: { params: FederationThreadReadRequest }) => {
    await afterLaunch.promise;
    return projectFederationThreadRead(await readThreadForPeer(owner, params));
  });
  const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
  const demand = { backend: "acp:antigravity", threadId: "capture-history", includeAccounting: true } as const;
  const full = client.readThread(demand);
  const compact = client.readThread({ ...demand, includeEvaluation: true });
  afterLaunch.resolve();
  const [fullRead, evaluationRead] = await Promise.all([full, compact]);
  expect(fullRead.pricing?.compactions).toHaveLength(64);
  expect(evaluationRead.pricing).toBeUndefined();
  expect(evaluationRead.evaluation?.pricing?.compactionCount).toBe(64);
  expect(request).toHaveBeenCalledTimes(2);
});

it("keeps accounting consistent as selected owners and overlapping reads vary", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...captureProviders),
    fc.integer({ min: 1, max: 16 }), fc.boolean(), async (backend, count, firstAccounting) => {
      await agreeWithOwner(backend, count);
      await keepReadModesSeparate(backend, firstAccounting, count);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
