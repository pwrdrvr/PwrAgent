import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_BACKEND_CONTAINED_DECISIONS, FEDERATION_BACKEND_METHODS, FEDERATION_BACKEND_METHOD_CAPABILITIES,
} from "@pwragent/federation/federation-backend-methods";
import { FederationRouter } from "@pwragent/federation/federation-router";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import type { FactoryPeerDispatchStartRequest } from "@pwragent/shared/factory-dispatch";
import {
  FACTORY_FEDERATION_V3_CAPABILITY, factoryFleetGrants, type FactoryFleetWorkflow, type FactoryPeerStatusResponse,
} from "@pwragent/shared/factory-fleet";
import {
  parseFactoryPeerConfigureResponse, parseFactoryPeerStatusResponse, validateFactoryFleetWorkflow,
} from "../factory/factory-federation-peer";
import { validateFactoryFleetCommand } from "../factory/factory-fleet-command";
import {
  FederationRemoteBackendClient, registerFederationBackendHandlers, type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { hasFederationErrorCode, FederationRpcEndpoint } from "../federation/federation-rpc";

const REPO = "github.com/pwrdrvr/pwragent";
const M2 = "pwr_00000000-0000-4000-8000-000000000002";
const workflow: FactoryFleetWorkflow = {
  repositoryKey: REPO, revision: 3, updatedAt: 1_790_000_000_000, updatedByInstanceId: "m4",
  members: ["m2", "m4"], grants: ["track_project", "pr_late"], dailyBudgetUsd: 20,
};
const share = { repositoryKey: REPO, usd: 10, ceilingUsd: 20, refineryEpoch: 4, sequence: 1, coordinatorId: "m4" };
const holder = {
  repositoryKey: REPO, workItemKey: "linear:PWR-1", holderInstanceId: "m5", coordinatorId: "m4", refineryEpoch: 1, updatedAt: 1,
};
const status: FactoryPeerStatusResponse = {
  instanceId: M2, instanceLabel: "M2 Max", sampledAt: 1_790_000_000_000,
  availability: { plan: defaultFactoryAvailabilityPlan() },
  enrollment: { grants: ["track_project"], dailySpendUsd: 30, costsConfirmed: true },
  projects: [{
    repositoryKey: REPO, ownerProjectKey: "directory:/Users/m2/code/PwrAgnt", desired: workflow, share,
    settings: { applied: ["track_project"], remaining: [{ grant: "pr_late", reason: "Not enrolled for it." }] },
    spend: { day: "2026-12-22", usedUsd: 21.5, limitUsd: 10 },
  }],
};
const start: FactoryPeerDispatchStartRequest = {
  operation: "start", dispatchKey: "k1", repositoryKey: REPO, workItemKey: "linear:1", action: "implement",
  refineryEpoch: 4, backend: "codex", workMode: "worktree", prompt: "Do it",
};

/** One owner, and one caller with exactly these grants. */
function connect(capabilities: FederationCapability[], role: "peer" | "contained" = "peer") {
  const router = new FederationRouter({
    localInstanceId: M2,
    methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    ...(role === "contained" ? { peerRole: () => "contained" as const } : {}),
  });
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "caller", remoteInstanceId: M2,
    sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "caller" }); },
  });
  router.registerConnection({
    peerId: "caller", capabilities, sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
  });
  const backend = {
    readFactoryPeerStatus: vi.fn(async () => status),
    configureFactoryPeer: vi.fn(async () => ({ ok: true })),
    dispatchFactoryPeerThread: vi.fn(async () => ({ status: "in_progress" })),
  };
  registerFederationBackendHandlers({ router, backend: backend as unknown as FederationBackendOperations });
  return { client: new FederationRemoteBackendClient(rpc), backend };
}

const writes = (client: FederationRemoteBackendClient) => [
  () => client.configureFactoryPeer({ operation: "workflow", workflow }),
  () => client.dispatchFactoryPeerThread(start),
];

describe("shared Factory peer methods", () => {
  it("carries checked requests to the owner with the caller's identity", async () => {
    const { client, backend } = connect(["thread_navigation", "turn_control", FACTORY_FEDERATION_V3_CAPABILITY]);
    await expect(client.readFactoryPeerStatus({ repositoryKeys: ["https://github.com/PwrDrvr/PwrAgent.git"] })).resolves.toEqual(status);
    expect(backend.readFactoryPeerStatus.mock.calls[0]?.slice(0, 1)).toEqual([{ repositoryKeys: [REPO] }]);
    for (const write of writes(client)) await write();
    // Authority follows the authenticated caller, never a field in the request.
    for (const operation of Object.values(backend)) expect(JSON.stringify(operation.mock.calls[0])).toContain("\"caller\"");
  });

  it("lets a read-only caller look and nothing else", async () => {
    const { client, backend } = connect(["thread_navigation", FACTORY_FEDERATION_V3_CAPABILITY]);
    await expect(client.readFactoryPeerStatus({ repositoryKeys: [REPO] })).resolves.toEqual(status);
    for (const write of writes(client)) {
      await expect(write()).rejects.toSatisfy((error) => hasFederationErrorCode(error, "capability_denied"));
    }
    expect(backend.configureFactoryPeer).not.toHaveBeenCalled();
    expect(backend.dispatchFactoryPeerThread).not.toHaveBeenCalled();
  });

  it("gives a contained caller nothing, whatever it was granted", async () => {
    const { client, backend } = connect(["thread_navigation", "turn_control", FACTORY_FEDERATION_V3_CAPABILITY], "contained");
    for (const call of [() => client.readFactoryPeerStatus({ repositoryKeys: [REPO] }), ...writes(client)]) {
      await expect(call()).rejects.toThrow();
    }
    for (const operation of Object.values(backend)) expect(operation).not.toHaveBeenCalled();
    for (const method of ["readFactoryPeerStatus", "configureFactoryPeer", "dispatchFactoryPeerThread"] as const) {
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS[method]]).toBe("deny");
    }
  });

  it("files every holder under the project that the owner checks", async () => {
    const { client, backend } = connect(["thread_navigation", "turn_control", FACTORY_FEDERATION_V3_CAPABILITY]);
    await client.configureFactoryPeer({
      operation: "holders", repositoryKey: REPO, holders: [{ ...holder, repositoryKey: "github.com/a/b" }],
    });
    expect(backend.configureFactoryPeer.mock.calls[0]?.slice(0, 1)).toEqual([{ operation: "holders", repositoryKey: REPO, holders: [holder] }]);
  });

  it("rejects malformed requests before the owner acts", async () => {
    const { client, backend } = connect(["thread_navigation", "turn_control", FACTORY_FEDERATION_V3_CAPABILITY]);
    const bad: (() => Promise<unknown>)[] = [
      () => client.configureFactoryPeer({ operation: "workflow", workflow: { ...workflow, grants: ["merge_everything" as never] } }),
      () => client.configureFactoryPeer({ operation: "workflow", workflow: { ...workflow, dailyBudgetUsd: Number.MAX_VALUE } }),
      () => client.configureFactoryPeer({ operation: "enrollment", enrollment: { managers: ["caller"] } } as never),
      () => client.configureFactoryPeer({ operation: "holders", repositoryKey: REPO, holders: [{ ...holder, workItemKey: "" }] }),
      () => client.configureFactoryPeer({ operation: "holders", repositoryKey: REPO, holders: [{ ...holder, updatedAt: -1 }] }),
      () => client.configureFactoryPeer({ operation: "holders", repositoryKey: REPO, holders: Array.from({ length: 501 }, () => holder) }),
      () => client.dispatchFactoryPeerThread({ ...start, prompt: "" }),
      () => client.dispatchFactoryPeerThread({ ...start, workMode: "anywhere" as never }),
      () => client.readFactoryPeerStatus({ repositoryKeys: Array.from({ length: 51 }, (_, index) => `github.com/a/b${index}`) }),
    ];
    for (const call of bad) await expect(call()).rejects.toThrow();
    for (const operation of Object.values(backend)) expect(operation).not.toHaveBeenCalled();
  });
});

describe("answers from another machine", () => {
  it("keeps a valid status, including spending over the limit", () => {
    expect(parseFactoryPeerStatusResponse(structuredClone(status), M2)).toEqual(status);
  });

  it.each<[string, (raw: Record<string, any>) => void]>([
    ["another machine's identity", (raw) => { raw.instanceId = "m5"; }],
    ["no availability plan", (raw) => { raw.availability = {}; }],
    ["a share for another project", (raw) => { raw.projects[0].share.repositoryKey = "github.com/a/b"; }],
    ["negative spending", (raw) => { raw.projects[0].spend.usedUsd = -1; }],
    ["spending that is not a number", (raw) => { raw.projects[0].spend.usedUsd = "0"; }],
    ["an unknown authority", (raw) => { raw.projects[0].desired.grants = ["root"]; }],
    ["too many projects", (raw) => { raw.projects = Array.from({ length: 51 }, () => raw.projects[0]); }],
  ])("rejects a status with %s", (_name, change) => {
    const raw = structuredClone(status) as Record<string, any>;
    change(raw);
    expect(() => parseFactoryPeerStatusResponse(raw, M2)).toThrow();
  });

  it("accepts only a refusal it knows", () => {
    expect(parseFactoryPeerConfigureResponse({ ok: false, reason: "not_enrolled", detail: "x".repeat(5_000) }))
      .toEqual({ ok: false, reason: "not_enrolled", detail: "x".repeat(1_000) });
    expect(() => parseFactoryPeerConfigureResponse({ ok: false, reason: "ask_again_with_full_access" })).toThrow();
    expect(() => parseFactoryPeerConfigureResponse("ok")).toThrow();
  });
});

describe("shared project settings", () => {
  const enroll = (grants: readonly string[]) => validateFactoryFleetCommand({
    action: "enroll", enrollment: { managers: [M2], grants, dailySpendUsd: 5 },
  });
  const share = (grants: readonly string[]) => validateFactoryFleetWorkflow({ ...workflow, grants }).grants;

  it.each(["daily_spend", "decision_calls", "auto_merge_low"])("cannot share %s, which no machine would put in force", (grant) => {
    expect(() => enroll(["pr_late", grant])).toThrow("grants must be a list of");
    expect(() => share(["pr_late", grant])).toThrow("grants must be a list of");
  });

  it("shares every other setting", () => {
    expect(share(factoryFleetGrants)).toEqual(factoryFleetGrants);
  });
});
