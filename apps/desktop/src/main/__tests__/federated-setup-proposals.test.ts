import { rmSync } from "node:fs";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FederationRouter } from "@pwragent/federation/federation-router";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import type { FederationCapability, FederationPeerRole, FederationProtocolEnvelope, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { SetupProposal, SetupProposalDecision } from "@pwragent/shared/setup-proposal";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { setupTools } from "../agent-tools/pwragent-setup-tools";
import { FederatedSetupProposals } from "../factory/federated-setup-proposals";
import {
  additionalFederationSetupProposalCapabilities,
  FEDERATION_SETUP_PROPOSAL_CAPABILITIES,
  FEDERATION_SETUP_PROPOSAL_METHODS,
  registerFederationSetupProposalHandlers,
} from "../federation/federation-setup-proposals";
import {
  requestNativeSetupProposalDecide,
  requestNativeSetupProposalsList,
} from "../federation/pwf3-desktop-remote-services";
import { StateDb } from "../state/state-db";
import { network } from "./helpers/pwf3-desktop-network";
import { caller, fixture, project } from "./helpers/setup-proposal-fixture";
import { createTempStateDb } from "./sqlite-test-utils";

const M4_MINI_TARGET: FederationRemoteTarget = { scope: "remote", instanceId: "m4-mini" };
const M5_TARGET: FederationRemoteTarget = { scope: "remote", instanceId: "m5" };

// Observed v1: Dec 22, 2026 4:24:40 PM to 4:39:40 PM EST (UTC-5)
const V1_CREATED_AT = Date.UTC(2026, 11, 22, 21, 24, 40);
const V1_EXPIRES_AT = Date.UTC(2026, 11, 22, 21, 39, 40);
// Observed v2 after refresh: Dec 22, 2026 4:48:09 PM to 5:03:09 PM EST (UTC-5)
const V2_CREATED_AT = Date.UTC(2026, 11, 22, 21, 48, 9);
const V2_EXPIRES_AT = Date.UTC(2026, 11, 22, 22, 3, 9);

let db: StateDb;
let tempDir: string;

beforeAll(() => {
  const temp = createTempStateDb("fed-setup-proposals-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
});

afterAll(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

function createIsolatedOwner() {
  db.raw.exec("DELETE FROM setup_reports; DELETE FROM setup_result_history; DELETE FROM setup_proposals;");
  let clock = V1_CREATED_AT;
  let lease = "lease-m4-1";
  const store = new SetupProposalStore(db);
  const f = fixture(store);
  f.plan.instanceId = "m4-mini";
  f.plan.instanceLabel = "M4 Mini";
  f.ports.now = () => clock;
  f.ports.owner = () => ({ machineId: "mach-m4-mini", instanceId: "m4-mini", leaseId: lease });
  let service = createSetupProposalService(f.ports);

  const peerRoles = new Map<string, FederationPeerRole>();
  const replies = new Map<string, FederationProtocolEnvelope[]>();
  const router = new FederationRouter({
    localInstanceId: "m4-mini",
    now: () => clock,
    peerRole: (peerId) => peerRoles.get(peerId) ?? "full",
    methodCapabilities: { ...FEDERATION_SETUP_PROPOSAL_CAPABILITIES },
    additionalRequiredCapabilities: (envelope) =>
      additionalFederationSetupProposalCapabilities(envelope.method) ?? [],
  });
  registerFederationSetupProposalHandlers(router, () => service.operator, () => clock);

  function connectPeer(peerId: string, capabilities: FederationCapability[], role: FederationPeerRole = "full") {
    peerRoles.set(peerId, role);
    replies.set(peerId, []);
    router.registerConnection({
      peerId,
      capabilities,
      sendEnvelope: (envelope) => {
        replies.get(peerId)!.push(envelope);
      },
    });
  }

  let seq = 0;
  async function rpc<T>(peerId: string, method: string, params: unknown = {}): Promise<T> {
    const requestId = `req-${++seq}`;
    const envelope: FederationProtocolEnvelope = {
      id: requestId,
      protocolVersion: 1,
      kind: "request",
      method,
      params,
      sourceInstanceId: peerId,
      targetInstanceId: "m4-mini",
      createdAt: clock,
    };
    const result = await router.routeEnvelope({ envelope, sourcePeerId: peerId });
    const sent = replies.get(peerId)?.pop();
    if (result.status === "rejected") {
      throw new Error(`${result.code}: ${result.message}`);
    }
    if (sent?.kind === "error") {
      throw new Error(sent.error.message);
    }
    if (sent?.kind === "response") {
      return sent.result as T;
    }
    throw new Error("No reply received from owner router.");
  }

  return {
    get clock() { return clock; },
    set clock(value: number) { clock = value; },
    get service() { return service; },
    store,
    f,
    router,
    connectPeer,
    rpc,
    restartOwner() {
      lease = `lease-m4-${++seq}`;
      service = createSetupProposalService(f.ports);
      return service;
    },
  };
}

describe("federated setup proposal approval across isolated peers", () => {
  it("propagates M4 Mini proposals to M2 and M5 viewers, preserves scope/version/origin, and enforces one-use grants", async () => {
    const owner = createIsolatedOwner();
    const fullCaps: FederationCapability[] = [
      "setup_proposals", "thread_detail", "pending_request_control", "turn_control", "event_subscriptions",
    ];
    owner.connectPeer("m2", fullCaps, "full");
    owner.connectPeer("m5", fullCaps, "full");

    // 1. Agent requests v1 on M4 Mini at Dec 22, 2026 4:24:40 PM EST.
    const created = await owner.service.requester.request(caller, project);
    expect(created.version).toBe(1);
    expect(created.createdAt).toBe(V1_CREATED_AT);
    expect(created.expiresAt).toBe(V1_EXPIRES_AT);
    expect(created.plan.instanceId).toBe("m4-mini");

    const m2Changed = vi.fn();
    const m5Changed = vi.fn();
    let m4Connected = true;
    const makeViewer = (peerId: string, onChanged: () => void, viewerClock = () => owner.clock) =>
      new FederatedSetupProposals({
        localList: async () => ({ proposals: [], ownerNow: viewerClock() }),
        localDecide: async () => { throw new Error("No local proposals"); },
        remoteList: (target) => {
          if (!m4Connected || target.instanceId !== "m4-mini") throw new Error("M4 Mini is disconnected.");
          return owner.rpc(peerId, FEDERATION_SETUP_PROPOSAL_METHODS.list, {});
        },
        remoteDecide: (target, decision) => {
          if (!m4Connected || target.instanceId !== "m4-mini") throw new Error("M4 Mini is disconnected.");
          return owner.rpc(peerId, FEDERATION_SETUP_PROPOSAL_METHODS.decide, decision);
        },
        peers: () => m4Connected ? [{ target: M4_MINI_TARGET, label: "M4 Mini", canDecide: true }] : [],
        watch: vi.fn(),
        changed: onChanged,
        now: viewerClock,
      });

    const m2 = makeViewer("m2", m2Changed);
    const m5 = makeViewer("m5", m5Changed);
    m2.syncPeers();
    m5.syncPeers();

    // 2. Both M2 and M5 list M4 Mini's proposal with owner identity, version, origin, and ownerNow.
    const m2Rows = await m2.list(M4_MINI_TARGET);
    const m5Rows = await m5.list(undefined);
    expect(m2Rows).toHaveLength(1);
    expect(m5Rows).toHaveLength(1);
    expect(m2Rows[0]).toMatchObject({
      id: created.id,
      version: 1,
      status: "pending",
      origin: { backend: "codex", threadId: "ordinary" },
      federationTarget: M4_MINI_TARGET,
      ownerLabel: "M4 Mini",
      ownerNow: V1_CREATED_AT,
    });

    // 3. M2 viewer window is strictly scoped to M4 Mini (cannot decide M5 or local).
    await expect(m2.decide({
      id: created.id,
      version: 1,
      action: "approve",
      grants: ["pr_late"],
      federationTarget: M5_TARGET,
    }, M4_MINI_TARGET)).rejects.toThrow("belongs to another machine");

    // 4. M2 operator approves `pr_late` (omitting `route_jev`); M4 Mini applies once and returns readback.
    const decided = await m2.decide({
      id: created.id,
      version: 1,
      action: "approve",
      grants: ["pr_late"],
      federationTarget: M4_MINI_TARGET,
    }, M4_MINI_TARGET);
    expect(decided.status).toBe("partial");
    expect(decided.approvedGrants).toEqual(["pr_late"]);
    expect(decided.outcome?.readback).toEqual([{ setting: "workflow", value: "effective" }]);
    expect(decided.outcome?.remaining).toEqual([{ grant: "route_jev", reason: "Not approved." }]);
    expect(owner.f.effects.applied).toEqual([["pr_late"]]);

    // 5. Replay from M5 on the same (id, version=1) never grants or applies a second time.
    const replayed = await m5.decide({
      id: created.id,
      version: 1,
      action: "approve",
      grants: ["pr_late"],
      federationTarget: M4_MINI_TARGET,
    }, undefined);
    expect(replayed.status).toBe("partial");
    expect(owner.f.effects.applied).toHaveLength(1);

    // 6. Disconnection hides remote proposals and refuses decisions cleanly; reconnect syncs fresh state.
    m4Connected = false;
    m2.syncPeers();
    expect(await m2.list(M4_MINI_TARGET)).toEqual([]);
    await expect(m2.decide({
      id: created.id,
      version: 1,
      action: "refresh",
      federationTarget: M4_MINI_TARGET,
    }, M4_MINI_TARGET)).rejects.toThrow(/disconnected/i);

    m4Connected = true;
    m2.syncPeers();
    await m2.refresh("m4-mini");
    const afterReconnect = await m2.list(M4_MINI_TARGET);
    expect(afterReconnect[0].status).toBe("partial");
    expect(afterReconnect[0].outcome?.readback).toEqual([{ setting: "workflow", value: "effective" }]);
  });

  it("reproduces observed v1 expiry -> v2 refresh timeline and rejects stale v1 decisions", async () => {
    const owner = createIsolatedOwner();
    const fullCaps: FederationCapability[] = [
      "setup_proposals", "thread_detail", "pending_request_control", "turn_control",
    ];
    owner.connectPeer("m2", fullCaps, "full");
    owner.connectPeer("m5", fullCaps, "full");

    const v1 = await owner.service.requester.request(caller, project);
    expect(v1.createdAt).toBe(V1_CREATED_AT);
    expect(v1.expiresAt).toBe(V1_EXPIRES_AT);

    // Advance owner clock to 4:48:09 PM EST (past 4:39:40 PM expiry).
    owner.clock = V2_CREATED_AT;
    const listedAfterExpiry = await owner.rpc<{ proposals: SetupProposal[]; ownerNow: number }>(
      "m2", FEDERATION_SETUP_PROPOSAL_METHODS.list, {},
    );
    expect(listedAfterExpiry.proposals[0].status).toBe("expired");
    expect(listedAfterExpiry.ownerNow).toBe(V2_CREATED_AT);

    // Attempting to approve expired v1 does NOT apply anything.
    const approveExpired = await owner.rpc<{ proposal: SetupProposal }>(
      "m5", FEDERATION_SETUP_PROPOSAL_METHODS.decide,
      { id: v1.id, version: 1, action: "approve", grants: ["pr_late"] },
    );
    expect(approveExpired.proposal.status).toBe("expired");
    expect(owner.f.effects.applied).toHaveLength(0);

    // Refreshing produces v2 at 4:48:09 PM expiring at 5:03:09 PM EST with zero grants applied.
    const refreshed = await owner.rpc<{ proposal: SetupProposal }>(
      "m2", FEDERATION_SETUP_PROPOSAL_METHODS.decide,
      { id: v1.id, version: 1, action: "refresh" },
    );
    expect(refreshed.proposal.version).toBe(2);
    expect(refreshed.proposal.status).toBe("pending");
    expect(refreshed.proposal.createdAt).toBe(V2_CREATED_AT);
    expect(refreshed.proposal.expiresAt).toBe(V2_EXPIRES_AT);
    expect(refreshed.proposal.approvedGrants).toEqual([]);
    expect(owner.f.effects.applied).toHaveLength(0);

    // Stale v1 approve from M5 after v2 exists is rejected cleanly.
    await expect(owner.rpc(
      "m5", FEDERATION_SETUP_PROPOSAL_METHODS.decide,
      { id: v1.id, version: 1, action: "approve", grants: ["pr_late"] },
    )).rejects.toThrow("Proposal version changed.");
    expect(owner.f.effects.applied).toHaveLength(0);
  });

  it("makes approval impossible for an Agent, contained peer, unauthorized peer, or relayed target", async () => {
    const owner = createIsolatedOwner();
    const p = await owner.service.requester.request(caller, project);

    // 1. Agent MCP tools never expose any decision/approval tool.
    const tools = setupTools({
      requester: owner.service.requester,
      readThread: () => ({
        linkedDirectories: [{
          id: "dir-1",
          label: "repo",
          kind: "local",
          path: project.slice("directory:".length),
        }],
      }),
    });
    expect(tools.map((tool) => tool.name).sort()).toEqual(["setup_discover", "setup_request", "setup_status"]);

    // 2. Contained peer is strictly denied both list and decide.
    owner.connectPeer("contained-outpost", [
      "setup_proposals", "thread_detail", "pending_request_control", "turn_control",
    ], "contained");
    await expect(owner.rpc("contained-outpost", FEDERATION_SETUP_PROPOSAL_METHODS.list, {}))
      .rejects.toThrow(/capability_denied|Contained/i);
    await expect(owner.rpc("contained-outpost", FEDERATION_SETUP_PROPOSAL_METHODS.decide, {
      id: p.id, version: p.version, action: "approve", grants: ["pr_late"],
    })).rejects.toThrow(/capability_denied|Contained/i);

    // 3. Peer without `pending_request_control` is denied both list and decide.
    owner.connectPeer("browse-only", ["setup_proposals", "thread_detail", "turn_control"], "full");
    await expect(owner.rpc("browse-only", FEDERATION_SETUP_PROPOSAL_METHODS.list, {}))
      .rejects.toThrow(/capability_denied/i);
    await expect(owner.rpc("browse-only", FEDERATION_SETUP_PROPOSAL_METHODS.decide, {
      id: p.id, version: p.version, action: "approve", grants: ["pr_late"],
    })).rejects.toThrow(/capability_denied/i);

    // 4. Peer with read grants but WITHOUT `turn_control` can list, never decide.
    owner.connectPeer("read-only", ["setup_proposals", "thread_detail", "pending_request_control"], "full");
    const listed = await owner.rpc<{ proposals: SetupProposal[] }>("read-only", FEDERATION_SETUP_PROPOSAL_METHODS.list, {});
    expect(listed.proposals).toHaveLength(1);
    await expect(owner.rpc("read-only", FEDERATION_SETUP_PROPOSAL_METHODS.decide, {
      id: p.id, version: p.version, action: "approve", grants: ["pr_late"],
    })).rejects.toThrow(/capability_denied/i);

    // 5. Full peer passing nested `federationTarget` in params is refused (must terminate at owner).
    owner.connectPeer("m2", ["setup_proposals", "thread_detail", "pending_request_control", "turn_control"], "full");
    await expect(owner.rpc("m2", FEDERATION_SETUP_PROPOSAL_METHODS.decide, {
      id: p.id, version: p.version, action: "approve", grants: ["pr_late"],
      federationTarget: M5_TARGET,
    })).rejects.toThrow("must terminate at their owner");

    expect(owner.f.effects.applied).toHaveLength(0);
  });

  it("handles concurrent remote approvals and owner restart mid-apply without ever granting twice", async () => {
    const owner = createIsolatedOwner();
    const fullCaps: FederationCapability[] = [
      "setup_proposals", "thread_detail", "pending_request_control", "turn_control",
    ];
    owner.connectPeer("m2", fullCaps, "full");
    owner.connectPeer("m5", fullCaps, "full");

    // Part A: Concurrent approvals from M2 and M5 under randomized interleaving apply at most once.
    await fc.assert(fc.asyncProperty(fc.scheduler(), async (s) => {
      db.raw.exec("DELETE FROM setup_reports; DELETE FROM setup_result_history; DELETE FROM setup_proposals;");
      owner.f.effects.applied.length = 0;
      owner.f.effects.created = 0;
      const origPlan = owner.f.ports.plan;
      const origCreate = owner.f.ports.create;
      const origApply = owner.f.ports.apply;
      owner.f.ports.plan = s.scheduleFunction(origPlan);
      owner.f.ports.create = s.scheduleFunction(origCreate);
      owner.f.ports.apply = s.scheduleFunction(origApply);
      try {
        const p = await s.waitFor(owner.service.requester.request(caller, project));
        const decision: SetupProposalDecision = { id: p.id, version: p.version, action: "approve", grants: ["pr_late"] };
        const p1 = owner.rpc("m2", FEDERATION_SETUP_PROPOSAL_METHODS.decide, decision).catch((err) => ({ err }));
        const p2 = owner.rpc("m5", FEDERATION_SETUP_PROPOSAL_METHODS.decide, decision).catch((err) => ({ err }));
        await s.waitFor(Promise.all([p1, p2]));
        expect(owner.f.effects.applied).toHaveLength(1);
      } finally {
        owner.f.ports.plan = origPlan;
        owner.f.ports.create = origCreate;
        owner.f.ports.apply = origApply;
      }
    }), { numRuns: 5 });

    // Part B: Owner crash/restart while status === "applying" reconciles to failed and never grants twice.
    db.raw.exec("DELETE FROM setup_reports; DELETE FROM setup_result_history; DELETE FROM setup_proposals;");
    owner.f.effects.applied.length = 0;
    owner.f.effects.created = 0;
    const p = await owner.service.requester.request(caller, project);
    const inFlight = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const origApply = owner.f.ports.apply;
    owner.f.ports.apply = async (plan, grants, authorize, spending) => {
      inFlight.resolve();
      await release.promise;
      return origApply(plan, grants, authorize, spending);
    };
    const pendingDecision = owner.rpc("m2", FEDERATION_SETUP_PROPOSAL_METHODS.decide, {
      id: p.id, version: p.version, action: "approve", grants: ["pr_late"],
    }).catch(() => undefined);
    await inFlight.promise;

    // Simulate owner restart with a new lease while the old apply was mid-flight.
    owner.f.ports.apply = origApply;
    owner.restartOwner();
    const afterRestart = await owner.rpc<{ proposals: SetupProposal[] }>("m5", FEDERATION_SETUP_PROPOSAL_METHODS.list, {});
    expect(afterRestart.proposals[0].status).toBe("failed");
    expect(afterRestart.proposals[0].reason).toContain("Setup was interrupted");

    // Releasing the orphaned old promise cannot commit or grant after lease change.
    release.resolve();
    await pendingDecision;
    expect(owner.f.effects.applied).toHaveLength(0);
  });

  it("preserves accurate owner clock offset across multi-day viewer clock skew", async () => {
    const owner = createIsolatedOwner();
    owner.connectPeer("m2", ["setup_proposals", "thread_detail", "pending_request_control", "turn_control"], "full");
    await owner.service.requester.request(caller, project);

    // Viewer clock is 4 days BEHIND the owner clock!
    let viewerClock = V1_CREATED_AT - 4 * 86_400_000;
    const viewer = new FederatedSetupProposals({
      localList: async () => ({ proposals: [], ownerNow: viewerClock }),
      localDecide: async () => { throw new Error("No local"); },
      remoteList: () => owner.rpc("m2", FEDERATION_SETUP_PROPOSAL_METHODS.list, {}),
      remoteDecide: (_, decision) => owner.rpc("m2", FEDERATION_SETUP_PROPOSAL_METHODS.decide, decision),
      peers: () => [{ target: M4_MINI_TARGET, label: "M4 Mini", canDecide: true }],
      watch: vi.fn(),
      changed: vi.fn(),
      now: () => viewerClock,
    });
    viewer.syncPeers();
    const first = await viewer.list(M4_MINI_TARGET);
    expect(first[0].ownerNow).toBe(V1_CREATED_AT);

    // 5 minutes pass on the viewer; projected ownerNow advances by 5 minutes too.
    viewerClock += 5 * 60_000;
    const fiveMinLater = await viewer.list(M4_MINI_TARGET);
    expect(fiveMinLater[0].ownerNow).toBe(V1_CREATED_AT + 5 * 60_000);
    expect(fiveMinLater[0].expiresAt - fiveMinLater[0].ownerNow!).toBe(10 * 60_000);
  });

  it("works end-to-end over native PWF3 transport with strict capability enforcement", async () => {
    const graph = await network(false);
    const ownerNode = graph.owner;
    const viewerNode = graph.viewer;
    const store = new SetupProposalStore(db);
    db.raw.exec("DELETE FROM setup_reports; DELETE FROM setup_result_history; DELETE FROM setup_proposals;");
    const f = fixture(store);
    f.plan.instanceId = "owner";
    f.plan.instanceLabel = "M4 Mini";
    f.ports.owner = () => ({ machineId: "mach-owner", instanceId: "owner" });
    const service = createSetupProposalService(f.ports);
    const created = await service.requester.request(caller, project);
    (ownerNode.desktop.registry as unknown as { setupProposalOperator?: typeof service.operator }).setupProposalOperator =
      service.operator;

    // Without `setup_proposals` + `pending_request_control`, PWF3 refuses both read and decide.
    await expect(requestNativeSetupProposalsList(graph.client)).rejects.toThrow();
    await expect(requestNativeSetupProposalDecide(graph.client, {
      id: created.id, version: created.version, action: "approve", grants: ["pr_late"],
    })).rejects.toThrow();

    // Granting `setup_proposals` + `pending_request_control` (viewer already has thread_detail + turn_control).
    ownerNode.caps.push("setup_proposals", "pending_request_control");
    viewerNode.caps.push("setup_proposals", "pending_request_control");
    const listed = await requestNativeSetupProposalsList(graph.client);
    expect(listed.proposals).toHaveLength(1);
    expect(listed.proposals[0].id).toBe(created.id);
    expect(listed.proposals[0].plan.instanceLabel).toBe("M4 Mini");
    expect(typeof listed.ownerNow).toBe("number");

    const decided = await requestNativeSetupProposalDecide(graph.client, {
      id: created.id, version: created.version, action: "approve", grants: ["pr_late"],
    });
    expect(decided.proposal.status).toBe("partial");
    expect(decided.proposal.approvedGrants).toEqual(["pr_late"]);
    expect(decided.proposal.outcome?.readback).toEqual([{ setting: "workflow", value: "effective" }]);
    expect(f.effects.applied).toEqual([["pr_late"]]);

    // Removing `turn_control` leaves reads allowed but blocks decide.
    const turnIdx = ownerNode.caps.indexOf("turn_control");
    if (turnIdx >= 0) ownerNode.caps.splice(turnIdx, 1);
    const readAgain = await requestNativeSetupProposalsList(graph.client);
    expect(readAgain.proposals[0].status).toBe("partial");
    await expect(requestNativeSetupProposalDecide(graph.client, {
      id: created.id, version: created.version, action: "refresh",
    })).rejects.toThrow();
  });
});
