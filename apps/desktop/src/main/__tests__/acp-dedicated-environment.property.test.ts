import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpBackendAdapter, type AcpSessionMetadata } from "../app-server/acp-backend-adapter";
import { createAcpAgentStoreMock, createKimiAgentRecord } from "./helpers/backend-registry-fixture";

const backend = "acp:kimi";
const sessionId = "environment-thread";
const setup = { FIXTURE_TOOLCHAIN: "node" };

function fixture(deleteSupport: "unsupported" | "refused" = "unsupported") {
  const session: AcpSessionMetadata = {
    backendId: backend, sessionId, cwd: "/fixture", title: "Fixture thread",
    createdAt: 1, updatedAt: 1, status: "idle", executionMode: "default",
  };
  const records = new Map([[sessionId, session]]);
  const fronts: FakeAcpAgentTransport[] = [];
  const adapter = new AcpBackendAdapter({
    acpAgentStore: createAcpAgentStoreMock([createKimiAgentRecord()]),
    acpSessionStore: {
      listSessions: () => [...records.values()],
      getSession: (_backend, id) => records.get(id),
      upsertSession: (metadata) => { records.set(metadata.sessionId, metadata); },
      deleteSession: (_backend, id) => { records.delete(id); },
    },
    acpRolloutStore: {
      appendUpdate: () => {},
      readReplay: () => new AcpSessionReplayNormalizer().replay(),
      readUpdates: () => [],
      deleteSession: () => {},
    },
    captureStores: [],
    createAcpTransport: () => {
      const front = new class extends FakeAcpAgentTransport {
        override async request(method: string, params?: Record<string, unknown>, timeoutMs?: number) {
          const result = await super.request(method, params, timeoutMs);
          if (method === "session/delete") throw new Error("Fixture refused remote deletion");
          return result;
        }
      }({
        initialize: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { close: {}, ...(deleteSupport === "refused" ? { delete: {} } : {}) },
          },
        },
      });
      fronts.push(front);
      return front;
    },
    discoverLocalAcpAgents: async () => [],
    emit: async () => {},
    handleServerRequest: async () => ({}),
  });
  const sweep = () => adapter.closeIdleSessions({ idleMs: 0, isSessionBusy: () => false });
  return { adapter, fronts, session, sweep };
}

// A saved environment route can reopen after its process exits, even while
// the shared process is busy. An earlier shared load can leave a local claim.
async function reopenReapedEnvironment(sharedPreviouslyLoaded: boolean, settled: boolean): Promise<void> {
  const { adapter, fronts, session, sweep } = fixture();
  try {
    const shared = await adapter.getClient(backend);
    if (sharedPreviouslyLoaded) await shared.ensureSession(session);
    await adapter.prepareSessionEnvironment(backend, sessionId, setup);
    for (let pass = 0; pass < 2; pass++) {
      if (settled) await adapter.closeSettledSession(backend, sessionId, () => false, async () => true);
      else await sweep();
    }
    expect(fronts[1]?.closeCount).toBe(1);

    let busyChecks = 0;
    using sharedBusy = vi.spyOn(shared, "hasActiveTurns").mockImplementation(() => {
      // Fail on a second pass so the regression cannot starve the test runner.
      if (++busyChecks > 1) throw new Error("Environment reacquisition polled the busy shared process");
      return true;
    });
    await adapter.resumeSession(backend, sessionId);
    expect(sharedBusy).not.toHaveBeenCalled();
    expect(fronts).toHaveLength(3);
    expect(fronts[2]?.requests.filter(({ method }) => method === "session/load")).toHaveLength(1);
    expect(fronts[0]?.closeCount).toBe(0);
  } finally {
    await adapter.close();
  }
}

it("reopens a settled environment while the shared Kimi process is busy", () => reopenReapedEnvironment(true, true));

it("reopens a swept environment without a shared claim on the session", () => reopenReapedEnvironment(false, false));

it("reopens reaped environment routes after either kind of idle close", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), reopenReapedEnvironment), { numRuns: 5 });
});

// Local deletion removes the route. Both unsupported and refused remote
// deletion leave a worker that the next idle sweep must close and reap.
it.each(["unsupported", "refused"] as const)("reaps a deleted session's environment after %s remote deletion", async (deleteSupport) => {
  const { adapter, fronts, sweep } = fixture(deleteSupport);
  try {
    await adapter.prepareSessionEnvironment(backend, sessionId, setup);
    const dedicated = fronts[1]!;
    await adapter.deleteSession(backend, sessionId);
    expect(adapter.getSession(backend, sessionId)).toBeUndefined();
    expect(dedicated.requests.filter(({ method }) => method === "session/delete"))
      .toHaveLength(deleteSupport === "refused" ? 1 : 0);
    expect(dedicated.closeCount).toBe(0);

    await sweep();
    await sweep();
    expect(dedicated.requests.filter(({ method }) => method === "session/close")).toHaveLength(1);
    expect(dedicated.closeCount).toBe(1);
    expect(fronts[0]?.closeCount).toBe(0);
  } finally {
    await adapter.close();
  }
});
