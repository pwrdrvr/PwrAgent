import { realpath } from "node:fs/promises";
import { cpus } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { readMachineCheckoutEvidence } from "./checkout-machine-evidence";
import type { ResourceAdvertisement, ResourceOwnershipConflict, ResourceThreadRef } from "@pwragent/shared/contracts/resource-checkouts";
import { getMainLogger } from "../log";
import { readOrCreateFederationMachineId } from "../federation/federation-host-info";
import { defaultInstanceLabel } from "../federation/federation-instance-label";
import type { CheckoutOwner } from "../federation/owner-access";
import { buildDockProfileSnapshot, findLiveProfileRuntimeMarkers, resolveActiveProfileName, resolvePwragentRoot } from "../profile";
import {
  adoptMachineCheckoutStorage,
  CheckoutStoreIdentityError,
  openFederationCheckoutStorage,
  openMachineCheckoutStorage,
} from "../storage/resource-checkout-storage";
import { readExternalCheckoutBindings } from "./checkout-configuration";
import { OWNERSHIP_CONFLICTS } from "./checkout-ownership";
import { createMachineCpuBudgetPublisher } from "./machine-cpu-budget-file";
import type { ApprovedLabCheckout } from "./pwrsuitelab-checkout-adapter";
import { DesktopResourceCheckoutService } from "./resource-checkout-service";

let runtime: DesktopResourceCheckoutService | undefined;
let unsubscribe: (() => void) | undefined;

async function openCheckoutStorage<T>(open: () => T): Promise<T> {
  // The first WAL transition can return SQLITE_BUSY without waiting for
  // SQLite's transaction busy handler. Both profiles retry this same file.
  for (const backoffMs of [10, 25, 50, 100, 200]) {
    try {
      return open();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) throw error;
      await delay(backoffMs);
    }
  }
  return open();
}

export async function checkoutRootCanHostMachine(root: string, primaryRoot: string, isPackaged: boolean): Promise<boolean> {
  if (!isPackaged || root === primaryRoot) return true;
  const [actual, primary] = await Promise.all([root, primaryRoot].map((directory) => realpath(directory).catch(() => undefined)));
  return actual !== undefined && actual === primary;
}

export async function initializeResourceCheckouts(
  federation: CheckoutOwner,
  approvedLabCheckouts?: ReadonlyMap<string, ApprovedLabCheckout>,
  isPackaged = true,
  localThreadTitle?: (thread: Pick<ResourceThreadRef, "backend" | "threadId">) => string | undefined,
  agentToolsEnabled?: () => boolean,
  localThreadDirectories?: (thread: Pick<ResourceThreadRef, "backend" | "threadId">) => readonly string[] | undefined,
): Promise<DesktopResourceCheckoutService> {
  const root = resolvePwragentRoot();
  const [machineId, evidence] = await Promise.all([
    readOrCreateFederationMachineId({ rootDir: root }), readMachineCheckoutEvidence(),
  ]);
  const profile = resolveActiveProfileName();
  const instanceId = federation.localFederationInstanceId();
  const warn = (error: unknown) => {
    getMainLogger("pwragent:resource-checkouts").warn("Checkout authority unavailable", { error: String(error) });
  };
  let bindings: ReturnType<typeof readExternalCheckoutBindings>["bindings"] = [];
  let factoryCpuBindings: ReturnType<typeof readExternalCheckoutBindings>["factoryCpuBindings"] | undefined;
  let allowAgentDrafts = false;
  let machineStore;
  let machineUnresolved: ResourceOwnershipConflict = OWNERSHIP_CONFLICTS.machineIdMissing;
  let adoptMachineStore: (() => ReturnType<typeof adoptMachineCheckoutStorage>) | undefined;
  let externalStore;
  let openExternalStore: (() => ReturnType<typeof openFederationCheckoutStorage>) | undefined;
  let externalUnresolved: ResourceOwnershipConflict | undefined;
  try {
    const config = readExternalCheckoutBindings(root);
    bindings = config.bindings;
    factoryCpuBindings = config.factoryCpuBindings;
    allowAgentDrafts = config.allowAgentDrafts;
  } catch (error) {
    warn(error);
  }
  const primaryMachinePool = await checkoutRootCanHostMachine(root, resolvePwragentRoot({ env: {} }), true);
  if (machineId && /^mach_[0-9a-f-]{36}$/i.test(machineId)) {
    const identity = JSON.stringify([machineId, evidence.hostBinding ?? null]);
    machineUnresolved = OWNERSHIP_CONFLICTS.alternateRoot;
    if (!isPackaged || primaryMachinePool) {
      try { machineStore = await openCheckoutStorage(() => openMachineCheckoutStorage(root, identity)); }
      catch (error) {
        warn(error);
        if (error instanceof CheckoutStoreIdentityError) {
          machineUnresolved = OWNERSHIP_CONFLICTS.copiedRoot;
          adoptMachineStore = () => adoptMachineCheckoutStorage(root, identity);
        } else {
          machineUnresolved = OWNERSHIP_CONFLICTS.machineStoreUnavailable;
        }
      }
    }
    if (evidence.hostBinding) openExternalStore = () => openFederationCheckoutStorage(root, identity);
    if (openExternalStore && bindings.some((binding) => binding.authorityInstanceId === instanceId && binding.authorityMachineId === machineId)) {
      try { externalStore = await openCheckoutStorage(openExternalStore); }
      catch (error) {
        warn(error);
        if (error instanceof CheckoutStoreIdentityError) externalUnresolved = OWNERSHIP_CONFLICTS.federationCopiedRoot;
      }
    }
  }
  const machineCpuBudgetPublisher = createMachineCpuBudgetPublisher({
    pwragentRoot: root,
    profile,
    instanceId,
    localThreadDirectories,
    warn,
  });
  runtime = new DesktopResourceCheckoutService({
    viewer: { instanceId, profile, machineId, instanceLabel: defaultInstanceLabel() },
    machineStore, machineUnresolved, adoptMachineStore, machineCpuCount: cpus().length, primaryMachinePool, externalStore, externalUnresolved,
    readBindings: () => readExternalCheckoutBindings(root).bindings, openExternalStore,
    bindings, factoryCpuBindings, allowAgentDrafts, approvedLabCheckouts, agentToolsEnabled, machineCpuBudgetPublisher, warn,
    bootId: evidence.hostBinding ? evidence.bootId : undefined,
    readMachineAdvertisements: () => buildDockProfileSnapshot().profiles
      .filter((entry) => entry.name !== profile)
      .flatMap((entry) => findLiveProfileRuntimeMarkers(entry.name).map((marker): ResourceAdvertisement => ({
        instanceId: marker.instanceId, instanceLabel: entry.displayName ?? entry.name, profile: entry.name,
        isViewer: false, onViewerMachine: Boolean(machineId), observedAt: marker.heartbeatAt, freshness: "fresh",
        note: "Live profile on this PwrAgent root",
      }))),
    checkoutPeers: (known) => federation.resourceCheckoutPeers(known),
    peerConnected: (id) => federation.resourceCheckoutPeerConnected(id),
    requestPeer: (id, request) => federation.requestResourceCheckout(id, request),
    requestFactoryCpu: (id, request) => federation.requestFactoryCpu(id, request),
    threadTitle: (thread) => thread.instanceId === undefined || thread.instanceId === instanceId
      ? localThreadTitle?.(thread)
      : federation.remoteThreadSummaries().cachedThreadNameFromPeer({
        target: { scope: "remote", instanceId: thread.instanceId }, backend: thread.backend, threadId: thread.threadId,
      })?.title,
  });
  federation.setResourceCheckoutHandler((source, request) => runtime?.receivePeer(source, request));
  const authority = runtime;
  federation.setFactoryCpuHandler((source, request) => authority.receiveFactoryCpu(source, request));
  const stopRevisions = authority.subscribe(() => federation.resourceCheckoutRevision());
  const stopPeers = federation.onPeerStatusChanged((instanceId, status) => {
    void runtime?.refreshPeers({ instanceId, connected: status === "connected" });
  });
  unsubscribe = () => { stopRevisions(); stopPeers(); };
  void runtime.refreshPeers();
  return runtime;
}

export function getResourceCheckoutService(): DesktopResourceCheckoutService | undefined {
  return runtime;
}

export async function disposeResourceCheckouts(graceMs?: number): Promise<void> {
  unsubscribe?.();
  unsubscribe = undefined;
  // Keep the closing authority installed until the owner exits. Late launch
  // requests must still go through admission while other services drain.
  await runtime?.close(graceMs);
}
