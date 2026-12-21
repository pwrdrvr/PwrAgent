import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  sanitizeFederationBuildInfo,
  type FederationBuildInfo,
  type FederationHostInfo,
  type FederationLoadStatus,
} from "@pwragent/shared/contracts/federation";
import type { AppBuildMetadata } from "../../shared/app-metadata";
import { getOptionalOwnerHostServices } from "../owner-host";
import { resolvePwragentRoot } from "../profile";
import { readAvailableMemoryBytes } from "./federation-available-memory";
import { detectVirtualMachine } from "./federation-virtual-machine";
import { detectOutpostInstallEnvironment, type OutpostInstallEnvironment } from "./outpost-self-update";

const MACHINE_ID_FILENAME = "machine-id";

/**
 * Machine-scoped identity for shared-hardware detection. Minted once at
 * `<pwragent root>/machine-id` and read by every profile on the machine, so
 * two enrolled profiles of one box advertise the same id and agents can tell
 * they compete for the same CPUs/RAM. A custom `PWRAGENT_HOME` gets its own
 * id — an isolated E2E root is deliberately not "the same machine" as the
 * operator's real profiles.
 */
export async function readOrCreateFederationMachineId(options?: {
  rootDir?: string;
}): Promise<string | undefined> {
  const rootDir = options?.rootDir ?? resolvePwragentRoot();
  const filePath = path.join(rootDir, MACHINE_ID_FILENAME);
  try {
    const existing = (await fs.readFile(filePath, "utf8")).trim();
    if (existing) {
      return existing;
    }
  } catch {
    // Missing or unreadable — fall through to mint.
  }
  const minted = `mach_${randomUUID()}`;
  const stagedPath = path.join(rootDir, `.machine-id-${randomUUID()}`);
  try {
    await fs.mkdir(rootDir, { recursive: true });
    await fs.writeFile(stagedPath, `${minted}\n`, { flag: "wx", mode: 0o600 });
    // Publish a complete ID without replacing another process’s winner.
    await fs.link(stagedPath, filePath);
    return minted;
  } catch {
    // Lost a mint race or the root is read-only. Re-read; a concurrent
    // writer's id is as good as ours, and no id at all is survivable.
    try {
      const raced = (await fs.readFile(filePath, "utf8")).trim();
      return raced || undefined;
    } catch {
      return undefined;
    }
  } finally {
    await fs.rm(stagedPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Derive bounded, path-free federation build diagnostics from the startup
 * `AppBuildMetadata` captured for local diagnostics. Never exposes `appPath`
 * or `checkoutPath`.
 */
export function federationBuildInfoFromAppBuildMetadata(
  metadata: Partial<AppBuildMetadata> | undefined,
): FederationBuildInfo | undefined {
  return sanitizeFederationBuildInfo(metadata?.buildIdentity);
}

/**
 * Static host facts advertised to enrolled federation peers.
 * `diskFreeBytes` measures the volume holding the PwrAgent root and is a
 * point-in-time snapshot — callers re-collect on reconnect/broadcast rather
 * than treating it as live. Build diagnostics come from startup metadata and
 * are never re-read from a moving checkout.
 */
export async function collectFederationHostInfo(options?: {
  rootDir?: string;
  detectVirtualMachine?: () => Promise<boolean | undefined>;
  appVersion?: string;
  buildMetadata?: Partial<AppBuildMetadata>;
  readBuildMetadata?: () => Promise<Partial<AppBuildMetadata> | undefined>;
  isOutpost?: boolean;
  detectOutpostInstall?: () => OutpostInstallEnvironment;
}): Promise<FederationHostInfo> {
  const rootDir = options?.rootDir ?? resolvePwragentRoot();
  const hostServices = getOptionalOwnerHostServices();
  const buildMetadataPending: Promise<Partial<AppBuildMetadata> | undefined> =
    options?.buildMetadata !== undefined
      ? Promise.resolve(options.buildMetadata)
      : options?.readBuildMetadata
        ? options.readBuildMetadata().catch(() => undefined)
        : hostServices?.application.getBuildMetadata
          ? hostServices.application.getBuildMetadata().catch(() => undefined)
          : hostServices?.application.isPackaged === true
            ? Promise.resolve({ buildIdentity: { kind: "packaged" } })
            : Promise.resolve(undefined);
  const isOutpost = options?.isOutpost ?? Boolean(hostServices?.runtimePolicy);
  const outpostInstall = isOutpost
    ? (options?.detectOutpostInstall ?? detectOutpostInstallEnvironment)()
    : undefined;
  // The probe can spawn a process; let it run beside the file reads.
  const virtualMachinePending = (options?.detectVirtualMachine ?? detectVirtualMachine)()
    .catch(() => undefined);
  const machineId = await readOrCreateFederationMachineId({ rootDir });
  const cpuModel = os.cpus()[0]?.model?.replace(/\s+/g, " ").trim().slice(0, 120);
  let diskFreeBytes: number | undefined;
  try {
    const stats = await fs.statfs(rootDir);
    diskFreeBytes = stats.bavail * stats.bsize;
  } catch {
    diskFreeBytes = undefined;
  }
  const [virtualMachine, buildMetadata] = await Promise.all([
    virtualMachinePending,
    buildMetadataPending,
  ]);
  const appVersion = (
    options?.appVersion
    ?? buildMetadata?.applicationVersion
    ?? hostServices?.application.getVersion()
  )?.trim() || undefined;
  const build = federationBuildInfoFromAppBuildMetadata(buildMetadata);
  return {
    ...(appVersion ? { appVersion } : {}),
    ...(build ? { build } : {}),
    ...(isOutpost
      ? {
          outpost: {
            kind: "outpost" as const,
            role: "remote_agent" as const,
            persistence: "disk_only" as const,
            retainUntil: null,
            threadStorage: "owner" as const,
            ...(outpostInstall ? {
              installKind: outpostInstall.installKind,
              selfUpdateSupported: outpostInstall.selfUpdateSupported,
            } : {}),
          },
        }
      : {}),
    platform: process.platform,
    osVersion: os.release(),
    hostname: os.hostname(),
    arch: os.arch(),
    cpuCount: os.cpus().length,
    ...(cpuModel ? { cpuModel } : {}),
    memoryBytes: os.totalmem(),
    ...(diskFreeBytes !== undefined ? { diskFreeBytes } : {}),
    ...(machineId ? { machineId } : {}),
    ...(virtualMachine !== undefined ? { virtualMachine } : {}),
  };
}

/**
 * Live load reading, sampled at call time — the on-demand counterpart to
 * {@link collectFederationHostInfo}'s static facts. Served by the
 * `backend.getLoadStatus` federation RPC and never gossiped. `loadAvg*`
 * are 0 on Windows (Node's `os.loadavg()` contract); `diskFreeBytes`
 * measures the volume holding the PwrAgent root and is omitted when the
 * read fails.
 */
export async function collectFederationLoadStatus(options?: {
  rootDir?: string;
}): Promise<FederationLoadStatus> {
  const rootDir = options?.rootDir ?? resolvePwragentRoot();
  const [loadAvg1, loadAvg5, loadAvg15] = os.loadavg();
  let diskFreeBytes: number | undefined;
  try {
    const stats = await fs.statfs(rootDir);
    diskFreeBytes = stats.bavail * stats.bsize;
  } catch {
    diskFreeBytes = undefined;
  }
  const cpuCount = os.cpus().length;
  return {
    loadAvg1,
    loadAvg5,
    loadAvg15,
    ...(cpuCount > 0 ? { cpuCount } : {}),
    availableMemoryBytes: await readAvailableMemoryBytes(),
    totalMemoryBytes: os.totalmem(),
    ...(diskFreeBytes !== undefined ? { diskFreeBytes } : {}),
    sampledAt: Date.now(),
  };
}
