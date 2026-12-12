import os from "node:os";
import {
  RuntimeLeaseManager as OwnerRuntimeLeaseManager,
  type RuntimeLeaseManagerOptions as OwnerRuntimeLeaseManagerOptions,
} from "@pwragent/owner-core/runtime-lease-manager";
import {
  getProcessRuntimeIdentity,
  isProfileRuntimeIdentityLive,
  resolveActiveProfileName,
} from "./profile";
import { getDesktopRuntimeLeaseStorage } from "./storage/desktop-runtime-storage";

export type {
  RuntimeLeaseKind,
  RuntimeLeaseHolder,
  RuntimeLeaseAcquireResult,
  RuntimeLeaseSnapshot,
} from "@pwragent/owner-core/runtime-lease-manager";
export const PWRAGENT_INSTANCE_ROOT_ENV = "PWRAGENT_INSTANCE_ROOT";

export type RuntimeLeaseManagerOptions = Partial<OwnerRuntimeLeaseManagerOptions> & {
  env?: NodeJS.ProcessEnv;
  processIsAlive?: (processId: number) => boolean;
};

/** Desktop supplies the original profile, identity, storage and OS defaults. */
export class RuntimeLeaseManager extends OwnerRuntimeLeaseManager {
  constructor(options: RuntimeLeaseManagerOptions = {}) {
    const now = options.now ?? Date.now;
    const processIdentity = getProcessRuntimeIdentity();
    super({
      instanceId: options.instanceId ?? processIdentity.instanceId,
      profileName: options.profileName ?? resolveActiveProfileName(),
      processId: options.processId ?? process.pid,
      startedAt: options.startedAt ?? (options.instanceId ? now() : processIdentity.startedAt),
      cwd: options.cwd ?? options.env?.[PWRAGENT_INSTANCE_ROOT_ENV]
        ?? process.env[PWRAGENT_INSTANCE_ROOT_ENV] ?? process.cwd(),
      deviceName: options.deviceName ?? os.hostname(),
      now,
      store: options.store ?? getDesktopRuntimeLeaseStorage(),
      systemBootedAt: options.systemBootedAt ?? systemBootedAt(now),
      exitedInstanceIds: options.exitedInstanceIds,
      runtimeIdentityIsAlive: options.runtimeIdentityIsAlive
        ?? (options.processIsAlive
          ? owner => options.processIsAlive!(owner.processId)
          : owner => isProfileRuntimeIdentityLive(owner.profileName, owner, {
            env: options.env,
            now: now(),
          })),
    });
  }
}

function systemBootedAt(now: () => number): number {
  try {
    return now() - os.uptime() * 1_000;
  } catch {
    // Sandboxed macOS can deny uv_uptime. Without boot-time evidence, no
    // owner is conclusively pre-boot; identity checks and the dead-owner
    // grace still apply. Zero would misclassify negative wall-clock starts.
    return Number.NEGATIVE_INFINITY;
  }
}

let manager: RuntimeLeaseManager | null = null;

export function initializeRuntimeLeaseManager(
  options?: Pick<RuntimeLeaseManagerOptions, "exitedInstanceIds"> & { recordInstance?: boolean },
): RuntimeLeaseManager {
  if (!manager) {
    manager = new RuntimeLeaseManager(options);
  }
  if (options?.recordInstance) manager.ensureInstanceRecorded();
  return manager;
}

export function getExistingRuntimeLeaseManager(): RuntimeLeaseManager | null {
  return manager;
}

export function disposeRuntimeLeaseManager(): void {
  manager = null;
}

export function setRuntimeLeaseManagerForTests(
  next: RuntimeLeaseManager | null,
): void {
  manager = next;
}

/** Only startOwnerServices constructs the process owner. */
export function getRuntimeLeaseManager(): RuntimeLeaseManager {
  if (!manager) throw new Error("getRuntimeLeaseManager is unavailable before startOwnerServices().");
  return manager;
}
