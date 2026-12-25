import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { Pwf3GrantScope, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import { FACTORY_PEER_LOCAL_ITEMS_LIMIT } from "@pwragent/shared/factory-workflow";
import { classifyFactoryPeerFailure, factoryDispatchNeverRan } from "../factory/factory-federation-placement";
import {
  checkedPeerInventory,
  describeFactoryPeerInventoryError,
  IncompleteFactoryPeerInventory,
} from "../factory/factory-setup-inventory";
import { desktopGatewayGrants, DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { gatewayOffer } from "../federation/pwf3-production-policy";
import { network } from "./helpers/pwf3-desktop-network";

const REPO = "github.com/pwrdrvr/pwragnt";
const ALL_SCOPES_MASK = 8191n;
const OPERATIONS_MASK = Pwf3GrantScope.SCOPE_THREAD_MANAGE
  | Pwf3GrantScope.SCOPE_THREAD_OPERATE
  | Pwf3GrantScope.SCOPE_MESSAGING_MANAGE;

function reverseBackend(graph: Awaited<ReturnType<typeof network>>) {
  return new DesktopRemoteBackend(
    () => graph.owner.engine.client("viewer"),
    () => [],
    new FederationRpcEndpoint({
      localInstanceId: "owner",
      remoteInstanceId: "viewer",
      sendEnvelope: graph.legacy,
    }),
    async (response) => response,
  );
}

describe("PWF3 Factory gateway grants and two-peer ownership reads", () => {
  it("property: desktopGatewayGrants carries migrated Factory authority bidirectionally and stays fail-closed otherwise", () => {
    const scopeMask = fc.integer({ min: 0, max: Number(ALL_SCOPES_MASK) }).map((value) => BigInt(value));
    const manageMask = fc.constantFrom(0n, Pwf3GrantScope.SCOPE_THREAD_MANAGE);
    fc.assert(
      fc.property(scopeMask, manageMask, (migrated, manage) => {
        const { pinScopes, requestScopes } = desktopGatewayGrants(migrated, manage);
        const migratedFactory = (migrated & Pwf3GrantScope.SCOPE_FACTORY_OPERATE) !== 0n;
        const migratedGitWrite = (migrated & Pwf3GrantScope.SCOPE_GIT_WRITE) !== 0n;

        // Bidirectional Factory symmetry for migrated full peers; fail-closed when absent.
        expect((pinScopes & Pwf3GrantScope.SCOPE_FACTORY_OPERATE) !== 0n).toBe(migratedFactory);
        expect((requestScopes & Pwf3GrantScope.SCOPE_FACTORY_OPERATE) !== 0n).toBe(migratedFactory);

        // Git write remains outbound-only on the gateway pin; peer admin is never added here.
        expect(pinScopes & Pwf3GrantScope.SCOPE_GIT_WRITE).toBe(0n);
        expect((requestScopes & Pwf3GrantScope.SCOPE_GIT_WRITE) !== 0n).toBe(migratedGitWrite);
        expect(pinScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN).toBe(0n);
        expect(requestScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN).toBe(0n);

        // Exact expected pin ceiling.
        const expectedPin = gatewayOffer | manage | (migrated & (OPERATIONS_MASK | Pwf3GrantScope.SCOPE_FACTORY_OPERATE));
        expect(pinScopes).toBe(expectedPin);
      }),
      { numRuns: 200 },
    );
  });

  it("gateway reads deliveryOwnership, peer policies, and fleet status from a connected full peer over native PWF3", async () => {
    const graph = await network(false, false, true);
    const { viewer, owner, legacy } = graph;
    for (const node of [owner, viewer]) node.caps.push("factory_federation_v3");

    const ownershipRow = {
      threadRef: "pwragent://thread/peer-thread-1?backend=codex",
      title: "Peer feature branch",
      hostLabel: "This machine",
      status: "idle" as const,
      worktreePath: "/worktrees/feature-1",
      adoptionAllowed: true,
      branches: ["feat/ownership"],
      issueReferences: [],
      pullRequests: [{ number: 5721, repositoryKey: REPO, title: "Ownership fix", headBranch: "feat/ownership" }],
    };
    const itemsHandler = vi.fn(async (request: { repositoryKeys: string[]; deliveryOwnership?: true }) => ({
      items: [],
      deliveryOwnership: Object.fromEntries(request.repositoryKeys.map((key) => [key, [ownershipRow]])),
    }));
    const policy = {
      repositoryKey: REPO,
      ownerProjectKey: "directory:/Users/peer/github/PwrAgnt",
      projectLabel: "PwrAgnt",
      effectiveMode: "observe" as const,
      localMode: "observe" as const,
      policySource: "local" as const,
      repoPolicyFound: true,
      tracked: true,
    };
    const policiesHandler = vi.fn(async () => ({
      instanceId: "viewer",
      instanceLabel: "M2 Max",
      refineryEligible: true,
      policies: [policy],
    }));
    const fleetFacts = {
      instanceId: "viewer",
      instanceLabel: "M2 Max",
      sampledAt: 100,
      availability: { plan: defaultFactoryAvailabilityPlan() },
      projects: [{ repositoryKey: REPO, spend: { day: "2026-12-24", usedUsd: 0, limitUsd: 5 } }],
    };
    const statusHandler = vi.fn(async () => fleetFacts);
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerLocalItems: itemsHandler,
      readFactoryPeerPolicies: policiesHandler,
      readFactoryPeerStatus: statusHandler,
    });

    const gatewayToPeer = reverseBackend(graph);
    const response = await gatewayToPeer.readFactoryPeerLocalItems(
      { repositoryKeys: ["github.com/PwrDrvr/PwrAgnt"], deliveryOwnership: true },
      { deadlineAt: Date.now() + 8_000 },
    );
    expect(checkedPeerInventory(response, REPO, "M2 Max")).toEqual([ownershipRow]);

    const peerPolicies = await gatewayToPeer.readFactoryPeerPolicies(
      { repositoryKeys: [REPO] },
      { deadlineAt: Date.now() + 5_000 },
    );
    expect(peerPolicies).toMatchObject({ instanceId: "viewer", policies: [policy] });

    const fleetStatus = await gatewayToPeer.readFactoryPeerStatus(
      { repositoryKeys: [REPO], includeSettings: true },
      { deadlineAt: Date.now() + 8_000 },
    );
    expect(fleetStatus).toEqual(fleetFacts);
    expect(legacy).not.toHaveBeenCalled();
  });

  it("fails closed with ERR_SCOPE_DENIED and classifies reach as denied when the dialing peer lacks a migrated Factory grant", async () => {
    const graph = await network(false, false, false);
    const { viewer, owner } = graph;
    for (const node of [owner, viewer]) node.caps.push("factory_federation_v3");
    const itemsHandler = vi.fn(async () => ({ items: [], deliveryOwnership: { [REPO]: [] } }));
    const policiesHandler = vi.fn(async () => ({ instanceId: "viewer", instanceLabel: "M2 Max", refineryEligible: true, policies: [] }));
    const statusHandler = vi.fn(async () => ({
      instanceId: "viewer", instanceLabel: "M2 Max", sampledAt: 1,
      availability: { plan: defaultFactoryAvailabilityPlan() }, projects: [],
    }));
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerLocalItems: itemsHandler,
      readFactoryPeerPolicies: policiesHandler,
      readFactoryPeerStatus: statusHandler,
    });

    const gatewayToPeer = reverseBackend(graph);
    const itemsError = await gatewayToPeer.readFactoryPeerLocalItems(
      { repositoryKeys: [REPO], deliveryOwnership: true },
      { deadlineAt: Date.now() + 5_000 },
    ).catch((error: unknown) => error);
    expect(itemsError).toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
    expect(itemsHandler).not.toHaveBeenCalled();

    const statusError = await gatewayToPeer.readFactoryPeerStatus(
      { repositoryKeys: [REPO] },
      { deadlineAt: Date.now() + 5_000 },
    ).catch((error: unknown) => error);
    expect(statusError).toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
    expect(classifyFactoryPeerFailure(statusError)).toMatchObject({ reach: "denied" });
    expect(statusHandler).not.toHaveBeenCalled();

    const policiesError = await gatewayToPeer.readFactoryPeerPolicies(
      { repositoryKeys: [REPO] },
      { deadlineAt: Date.now() + 5_000 },
    ).catch((error: unknown) => error);
    expect(policiesError).toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
    expect(policiesHandler).not.toHaveBeenCalled();

    const diagnostic = describeFactoryPeerInventoryError("M2 Max", itemsError);
    expect(diagnostic).toContain("M2 Max");
    expect(diagnostic).toContain("ERR_SCOPE_DENIED");
    expect(diagnostic).toMatch(/denied/i);
  });

  it("enforces deadlines with ERR_DEADLINE_EXCEEDED on both factory.items and factory.policies", async () => {
    const graph = await network(false, false, true);
    const { viewer } = graph;
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerLocalItems: async () => await new Promise(() => {}),
      readFactoryPeerPolicies: async () => await new Promise(() => {}),
    });

    const gatewayToPeer = reverseBackend(graph);
    const itemsError = await gatewayToPeer.readFactoryPeerLocalItems(
      { repositoryKeys: [REPO], deliveryOwnership: true },
      { deadlineAt: Date.now() + 40 },
    ).catch((error: unknown) => error);
    expect(itemsError).toMatchObject({ code: WireErrorCode.ERR_DEADLINE_EXCEEDED });
    expect(describeFactoryPeerInventoryError("M2 Max", itemsError)).toContain("ERR_DEADLINE_EXCEEDED");
    expect(classifyFactoryPeerFailure(itemsError)).toMatchObject({
      reach: "stale",
      detail: expect.stringContaining("ERR_DEADLINE_EXCEEDED"),
    });

    const policiesError = await gatewayToPeer.readFactoryPeerPolicies(
      { repositoryKeys: [REPO] },
      { deadlineAt: Date.now() + 40 },
    ).catch((error: unknown) => error);
    expect(policiesError).toMatchObject({ code: WireErrorCode.ERR_DEADLINE_EXCEEDED });
  });

  it("rejects genuinely incomplete, truncated, oversized, mismatched, or invalid native two-peer replies fail-closed", async () => {
    const graph = await network(false, false, true);
    const { viewer, first } = graph;
    const gatewayToPeer = reverseBackend(graph);

    // 1. Truncated deliveryOwnership reply -> IncompleteFactoryPeerInventory
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerLocalItems: async () => ({
        items: [],
        truncated: true,
        deliveryOwnership: { [REPO]: [] },
      }),
    });
    const truncated = await gatewayToPeer.readFactoryPeerLocalItems(
      { repositoryKeys: [REPO], deliveryOwnership: true },
      { deadlineAt: Date.now() + 5_000 },
    );
    expect(() => checkedPeerInventory(truncated, REPO, "M2 Max")).toThrow(IncompleteFactoryPeerInventory);
    expect(() => checkedPeerInventory(truncated, REPO, "M2 Max")).toThrow(String(FACTORY_PEER_LOCAL_ITEMS_LIMIT));

    // 2. Missing repository key in deliveryOwnership -> IncompleteFactoryPeerInventory
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerLocalItems: async () => ({ items: [], deliveryOwnership: {} }),
    });
    const missing = await gatewayToPeer.readFactoryPeerLocalItems(
      { repositoryKeys: [REPO], deliveryOwnership: true },
      { deadlineAt: Date.now() + 5_000 },
    );
    expect(() => checkedPeerInventory(missing, REPO, "M2 Max")).toThrow(IncompleteFactoryPeerInventory);

    // 3. Mismatched instanceId on factory.policies -> ERR_PROTOCOL_VIOLATION
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerPolicies: async () => ({
        instanceId: "impostor",
        instanceLabel: "M2 Max",
        refineryEligible: true,
        policies: [],
      }),
    });
    await expect(gatewayToPeer.readFactoryPeerPolicies({ repositoryKeys: [REPO] }, { deadlineAt: Date.now() + 5_000 }))
      .rejects.toMatchObject({ code: WireErrorCode.ERR_PROTOCOL_VIOLATION });

    // 4. Unrequested repository leaked by factory.policies -> ERR_SCOPE_DENIED
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerPolicies: async () => ({
        instanceId: "viewer",
        instanceLabel: "M2 Max",
        refineryEligible: true,
        policies: [{
          repositoryKey: "github.com/other/secret-repo",
          ownerProjectKey: "directory:/Users/peer/secret",
          projectLabel: "secret",
          effectiveMode: "observe" as const,
          localMode: "observe" as const,
          policySource: "local" as const,
          repoPolicyFound: false,
          tracked: true,
        }],
      }),
    });
    await expect(gatewayToPeer.readFactoryPeerPolicies({ repositoryKeys: [REPO] }, { deadlineAt: Date.now() + 5_000 }))
      .rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });

    // 5. Oversized repositoryKeys (>100) -> ERR_INVALID_REQUEST (not ERR_INTERNAL)
    const tooMany = Array.from({ length: 101 }, (_, i) => `github.com/org/repo-${i}`);
    await expect(gatewayToPeer.readFactoryPeerLocalItems({ repositoryKeys: tooMany, deliveryOwnership: true }))
      .rejects.toMatchObject({ code: WireErrorCode.ERR_INVALID_REQUEST });
    await expect(gatewayToPeer.readFactoryPeerPolicies({ repositoryKeys: tooMany }))
      .rejects.toMatchObject({ code: WireErrorCode.ERR_INVALID_REQUEST });

    // 6. Peer internal error -> ERR_INTERNAL, never leaks remote message in diagnostics
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerLocalItems: async () => {
        throw new Error("UNTRUSTED_REMOTE_SECRET_MARKER");
      },
    });
    const internalError = await gatewayToPeer.readFactoryPeerLocalItems(
      { repositoryKeys: [REPO], deliveryOwnership: true },
      { deadlineAt: Date.now() + 5_000 },
    ).catch((error: unknown) => error);
    expect(internalError).toMatchObject({ code: WireErrorCode.ERR_INTERNAL });
    const internalDiagnostic = describeFactoryPeerInventoryError("M2 Max", internalError);
    expect(internalDiagnostic).toContain("ERR_INTERNAL");
    expect(internalDiagnostic).not.toContain("UNTRUSTED_REMOTE_SECRET_MARKER");

    // 7. Peer disconnects mid-request -> ERR_PEER_DISCONNECTED
    Object.assign(viewer.desktop.backend, {
      readFactoryPeerLocalItems: async () => {
        first.disconnect();
        return await new Promise(() => {});
      },
    });
    const disconnectedError = await gatewayToPeer.readFactoryPeerLocalItems(
      { repositoryKeys: [REPO], deliveryOwnership: true },
      { deadlineAt: Date.now() + 5_000 },
    ).catch((error: unknown) => error);
    expect(disconnectedError).toMatchObject({ code: WireErrorCode.ERR_PEER_DISCONNECTED });
    expect(describeFactoryPeerInventoryError("M2 Max", disconnectedError)).toContain("ERR_PEER_DISCONNECTED");
    expect(factoryDispatchNeverRan(disconnectedError)).toBe(false);
  });

  it("property: every PWF3 WireErrorCode produces a locally constructed diagnostic without leaking untrusted remote text", () => {
    const wireEntries = Object.entries(WireErrorCode) as [string, WireErrorCode][];
    const denied = new Set<number>([
      WireErrorCode.ERR_SCOPE_DENIED,
      WireErrorCode.ERR_PEER_REVOKED,
      WireErrorCode.ERR_AUTH_FAILED,
      WireErrorCode.ERR_LINK_ORIGIN_FENCED,
    ]);
    const unsupported = new Set<number>([
      WireErrorCode.ERR_PROFILE_UNSUPPORTED,
      WireErrorCode.ERR_UNSUPPORTED_VERSION,
      WireErrorCode.ERR_UPGRADE_REQUIRED,
    ]);
    fc.assert(
      fc.property(
        fc.constantFrom(...wireEntries),
        fc.string({ minLength: 12, maxLength: 40 }).map((token) => `REMOTE_SECRET_${token}`),
        ([wireName, code], remoteSecret) => {
          const error = Object.assign(new Error(remoteSecret), { code });
          const inventoryDiagnostic = describeFactoryPeerInventoryError("M5 Max", error);
          expect(inventoryDiagnostic).toContain("M5 Max");
          expect(inventoryDiagnostic).toContain(wireName);
          expect(inventoryDiagnostic).not.toContain(remoteSecret);

          const classified = classifyFactoryPeerFailure(error);
          expect(classified.detail).toContain(wireName);
          expect(classified.detail).not.toContain(remoteSecret);
          expect(classified.reach).toBe(
            denied.has(code) ? "denied" : unsupported.has(code) ? "unsupported" : "stale",
          );
        },
      ),
      { numRuns: 100 },
    );
  });
});
