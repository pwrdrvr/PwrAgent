import { factoryFleetSpendLimit } from "@pwragent/owner-core/factory-fleet";
import {
  createFactoryFleetOwner,
  type FactoryFleetOwner,
  type FactoryFleetOwnerPorts,
  type FactoryFleetPeerRead,
} from "@pwragent/owner-core/factory-fleet-owner";
import { FACTORY_FEDERATION_V3_CAPABILITY } from "@pwragent/shared/factory-fleet";
import { BUILTIN_PR_EARLY_WORKFLOW_ID } from "@pwragent/shared/factory-workflow";
import type { getDesktopAppServerService } from "../app-server/desktop-app-server-service";
import type { FactoryFleetFederation } from "../federation/owner-access";
import type { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import type { DesktopSettingsService } from "../settings/desktop-settings-service";
import { factorySettingsRevision } from "../settings/factory-project-automation";
import {
  FactoryPeerUnsupportedError,
  classifyFactoryPeerFailure,
} from "./factory-federation-placement";
import { parseFactoryPeerConfigureResponse, parseFactoryPeerStatusResponse } from "./factory-federation-peer";
import { createFactoryFleetSettings } from "./factory-fleet-reconcile";
import { readFactoryHostConditions } from "./factory-host-conditions";
import { factoryCoordinatorRefusal } from "./factory-peer-dispatch";
import { createDesktopFactorySetupReconciler } from "./factory-setup-reconciliation";

const CHECKOUT_MEMO_MS = 5_000;

export interface DesktopFactoryFleetDeps {
  service: Pick<
    ReturnType<typeof getDesktopAppServerService>,
    | "evaluateLocalFactoryRefineryAuthority" | "factoryProjectSetup" | "factoryRepositoryHosts"
    | "findFactoryFleetCheckout" | "invalidateFactoryReviewPolicy" | "saveFactorySetupAssignment"
  > & Parameters<typeof createDesktopFactorySetupReconciler>[0];
  federation: FactoryFleetFederation;
  config: Pick<DesktopConfigStore, "read">;
  settings: Pick<DesktopSettingsService, "writeConfigPatchTargeted">;
  spend: { used(projectKey: string, day: number): number };
  workHolders: FactoryFleetOwnerPorts["workHolders"];
  placedWork: FactoryFleetOwnerPorts["placedWork"];
  localLabel(): string;
  leaseHeld(): boolean;
  /** Absent when the host cannot tell. */
  isOnBattery?: () => boolean;
  now(): number;
  onError(message: string, error: unknown): void;
}

export function createDesktopFactoryFleet(deps: DesktopFactoryFleetDeps): FactoryFleetOwner {
  const { service, federation, config } = deps;
  const localInstanceId = () => federation.knownLocalInstanceId();
  const usedUsd = (projectKey: string) => deps.spend.used(projectKey, Math.floor(deps.now() / 86_400_000)) / 1_000_000;

  const settings = createFactoryFleetSettings({
    limitUsd: (projectKey) => factoryFleetSpendLimit(config.read("factory"), { projectKey }, localInstanceId() ?? ""),
    reconciler: createDesktopFactorySetupReconciler(service),
    setup: async (request) => await service.factoryProjectSetup(request, { explainDispatch: false }),
    async lowerAssignment(projectKey, change) {
      const factory = config.read("factory");
      const current = factory.workflowLibrary?.assignments[projectKey] ?? { workflowId: BUILTIN_PR_EARLY_WORKFLOW_ID };
      await service.saveFactorySetupAssignment(projectKey, change(current), factorySettingsRevision(factory, projectKey));
    },
    async lowerAutopilot(projectKey) {
      await deps.settings.writeConfigPatchTargeted({
        factory: { projectPolicy: { projectKey, patch: { autopilotMode: "observe" } } },
      });
      service.invalidateFactoryReviewPolicy(projectKey);
    },
  });

  // One status request can name every shared project, and each lookup lists all checkouts.
  const checkouts = new Map<string, { at: number; found: ReturnType<FactoryFleetOwnerPorts["findCheckout"]> }>();
  const findCheckout: FactoryFleetOwnerPorts["findCheckout"] = (repositoryKey, ownerProjectKey) => {
    const key = JSON.stringify([repositoryKey, ownerProjectKey]);
    const at = deps.now();
    for (const [stale, entry] of checkouts) {
      const age = at - entry.at;
      // The clock can be set back, and an old answer must not last until it catches up.
      if (age < 0 || age >= CHECKOUT_MEMO_MS) checkouts.delete(stale);
    }
    const known = checkouts.get(key);
    if (known) return known.found;
    const found = service.findFactoryFleetCheckout(repositoryKey, ownerProjectKey)
      .then((project) => project && { projectKey: project.key, label: project.label });
    checkouts.set(key, { at, found });
    found.catch(() => {
      if (checkouts.get(key)?.found === found) checkouts.delete(key);
    });
    return found;
  };

  const evaluateAuthority = async (repositoryKey: string) =>
    await service.evaluateLocalFactoryRefineryAuthority(repositoryKey, { leaseHeld: deps.leaseHeld() });

  async function readPeer(
    instanceId: string, request: Parameters<FactoryFleetOwnerPorts["readPeer"]>[1],
  ): Promise<FactoryFleetPeerRead> {
    const peer = federation.listFactoryPlacementPeers().find((entry) => entry.instanceId === instanceId);
    if (peer?.status !== "connected") {
      return { reach: "disconnected", detail: "This machine is not connected." };
    }
    try {
      if (peer.capabilities.length && !peer.capabilities.includes(FACTORY_FEDERATION_V3_CAPABILITY)) {
        throw new FactoryPeerUnsupportedError();
      }
      const backend = federation.remoteBackend({ scope: "remote", instanceId });
      if (!backend.readFactoryPeerStatus) throw new FactoryPeerUnsupportedError();
      const answer = await backend.readFactoryPeerStatus(request);
      try {
        return { reach: "ready", status: parseFactoryPeerStatusResponse(answer, instanceId) };
      } catch {
        // Read as a whole or not at all: a skipped project would look like one without a share.
        return {
          reach: "stale",
          detail: "This machine's answer could not be read. Run the same PwrAgent version on both machines.",
        };
      }
    } catch (error) {
      return classifyFactoryPeerFailure(error);
    }
  }

  return createFactoryFleetOwner({
    local() {
      const instanceId = localInstanceId();
      if (!instanceId) return undefined;
      const host = federation.localPlacementHostInfo();
      return {
        instanceId,
        label: deps.localLabel(),
        ...(host.machineId ? { machineId: host.machineId } : {}),
        isContainedOutpost: host.effectiveRole === "contained",
      };
    },
    readState: () => config.read("factory"),
    async write(patch) {
      await deps.settings.writeConfigPatchTargeted({ factory: patch });
    },
    findCheckout,
    usedUsd,
    ...settings,
    readAuthority: evaluateAuthority,
    coordinatorRefusal: async (repositoryKey, coordinatorId, epoch) => await factoryCoordinatorRefusal({
      localInstanceId: () => localInstanceId() ?? "",
      readAssignment: (key) => config.read("factory").refineryAssignments?.[key],
      evaluateAuthority,
    }, repositoryKey, coordinatorId, epoch),
    conditions: () => readFactoryHostConditions(deps.now(), deps.isOnBattery),
    peers: () => federation.listFactoryPlacementPeers().map((peer) => ({
      instanceId: peer.instanceId,
      label: peer.label,
      ...(peer.machineId ? { machineId: peer.machineId } : {}),
      isContainedOutpost: peer.effectiveRole === "contained",
    })),
    repositoryHosts: (repositoryKey) => service.factoryRepositoryHosts(repositoryKey),
    readPeer,
    async configurePeer(instanceId, request) {
      const backend = federation.remoteBackend({ scope: "remote", instanceId });
      if (!backend.configureFactoryPeer) throw new FactoryPeerUnsupportedError();
      return parseFactoryPeerConfigureResponse(await backend.configureFactoryPeer(request));
    },
    workHolders: deps.workHolders,
    placedWork: async (repositoryKeys) => await deps.placedWork(repositoryKeys),
    now: () => deps.now(),
    onError: (message, error) => deps.onError(message, error),
  });
}
