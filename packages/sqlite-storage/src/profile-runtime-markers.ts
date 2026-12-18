import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { normalizeProfileName } from "@pwragent/shared/profile-names";

const PROFILE_RUNTIME_HEARTBEAT_INTERVAL_MS = 10_000;
export const PROFILE_RUNTIME_HEARTBEAT_TTL_MS = 45_000;
const PROFILE_RUNTIME_IDENTITY_PREFIX = "runtime-v2-";

export type ProfileRuntimeHeartbeat = {
  markerPath: string;
  /**
   * Record that this instance's main window has shown / painted its renderer
   * and persist the marker immediately so any waiting launcher can hand off
   * without a blind sleep.
   */
  markRendererReady: () => void;
  /**
   * Stop rewriting the marker but leave it on disk. Each refresh is a
   * synchronous main-thread write; once shutdown has released the runtime,
   * a slow disk turns one into a stalled quit.
   */
  stopRefreshing: () => void;
  stop: () => void;
};

export type ProfileRuntimeMarker = {
  instanceId: string;
  processId: number;
  profileName: string;
  startedAt: number;
  heartbeatAt: number;
  /** Set once the instance's main window has shown / loaded its renderer. */
  rendererReadyAt?: number;
  /**
   * The writer will stamp `rendererReadyAt` once its renderer is shown. Hosts
   * without a renderer (the headless Outpost) and builds that predate the
   * stamp leave it unset, so a launcher waiting for readiness knows whether
   * `rendererReadyAt` can still arrive.
   */
  recordsRendererReady?: boolean;
};

export type ProfileRuntimeIdentity = Pick<
  ProfileRuntimeMarker,
  "instanceId" | "processId" | "startedAt"
>;

let processRuntimeIdentity: Omit<ProfileRuntimeIdentity, "processId"> | undefined;

export function getProcessRuntimeIdentity(): Omit<ProfileRuntimeIdentity, "processId"> {
  if (!processRuntimeIdentity) {
    processRuntimeIdentity = {
      instanceId: `${PROFILE_RUNTIME_IDENTITY_PREFIX}${randomUUID()}`,
      startedAt: Date.now(),
    };
  }
  return processRuntimeIdentity;
}

export function startProfileRuntimeHeartbeat(
  profileName: string,
  options: {
    markerDir: string;
    instanceId?: string;
    intervalMs?: number;
    now?: () => number;
    processId?: number;
    startedAt?: number;
    recordsRendererReady?: boolean;
  },
): ProfileRuntimeHeartbeat {
  const normalizedProfileName = normalizeProfileName(profileName);
  if (!normalizedProfileName) {
    throw new Error(`Profile name "${profileName}" must contain at least one letter or number.`);
  }
  const now = options?.now ?? Date.now;
  const processId = options?.processId ?? process.pid;
  const marker: ProfileRuntimeMarker = {
    instanceId: options?.instanceId ?? randomUUID(),
    processId,
    profileName: normalizedProfileName,
    startedAt: options?.startedAt ?? now(),
    heartbeatAt: now(),
    ...(options.recordsRendererReady ? { recordsRendererReady: true } : {}),
  };
  const markerDir = options.markerDir;
  fs.mkdirSync(markerDir, { recursive: true });
  const markerPath = runtimeMarkerPath(markerDir, marker);
  const intervalRef: { current?: ReturnType<typeof setInterval> } = {};
  const writeMarker = (): void => {
    marker.heartbeatAt = now();
    try {
      writeJsonAtomic(markerPath, marker);
    } catch (error) {
      // The marker directory can vanish underneath us if the
      // profile is deleted, the `~/.pwragent` root is rm-rf'd
      // (E2E test cleanup; user moves their data dir; etc).
      // ENOENT here is recoverable: stop the interval rather than
      // throw an uncaught exception that pops a fatal Electron
      // error dialog. Re-creating the dir + retrying would just
      // race the deleter; let the heartbeat die quietly.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EACCES" || code === "EPERM") {
        if (intervalRef.current) clearInterval(intervalRef.current);
        return;
      }
      throw error;
    }
  };
  writeMarker();
  const interval = setInterval(
    writeMarker,
    options?.intervalMs ?? PROFILE_RUNTIME_HEARTBEAT_INTERVAL_MS,
  );
  intervalRef.current = interval;
  if (interval.unref) interval.unref();

  return {
    markerPath,
    markRendererReady: () => {
      if (marker.rendererReadyAt === undefined) {
        marker.rendererReadyAt = now();
      }
      writeMarker();
    },
    stopRefreshing: () => clearInterval(interval),
    stop: () => {
      if (interval) clearInterval(interval);
      try {
        fs.rmSync(markerPath, { force: true });
      } catch {
        // Heartbeat dir already cleaned up — see comment above.
      }
    },
  };
}

export function findLiveProfileRuntimeMarkers(
  profileName: string,
  options: { markerDir: string; now?: number },
): ProfileRuntimeMarker[] {
  const normalizedProfileName = normalizeProfileName(profileName);
  if (!normalizedProfileName) {
    return [];
  }
  const markerDir = options.markerDir;
  if (!fs.existsSync(markerDir)) {
    return [];
  }
  const now = options?.now ?? Date.now();
  const markers: ProfileRuntimeMarker[] = [];
  for (const entry of fs.readdirSync(markerDir)) {
    if (!entry.endsWith(".json")) continue;
    const markerPath = path.join(markerDir, entry);
    const marker = readProfileRuntimeMarker(markerPath);
    if (!marker || marker.profileName !== normalizedProfileName) {
      continue;
    }
    if (!isLiveMarker(marker, now)) {
      fs.rmSync(markerPath, { force: true });
      continue;
    }
    markers.push(marker);
  }
  return markers;
}

/** Read-only ownership evidence. A hung live process still owns its work;
 * unlike profile discovery, this must not expire or remove its marker. */
export function readProfileRuntimeIdentities(
  profileName: string,
  options: { markerDir: string },
): ProfileRuntimeIdentity[] | undefined {
  const normalizedProfileName = normalizeProfileName(profileName);
  if (!normalizedProfileName) return undefined;
  try {
    const identities: ProfileRuntimeIdentity[] = [];
    for (const entry of fs.readdirSync(options.markerDir)) {
      if (!entry.endsWith(".json")) continue;
      const marker = readProfileRuntimeMarker(path.join(options.markerDir, entry));
      // An unreadable sibling marker makes the sole-runtime proof incomplete.
      if (!marker || marker.profileName !== normalizedProfileName) return undefined;
      if (isProcessAlive(marker.processId)) identities.push(marker);
    }
    return identities;
  } catch {
    // Missing or inaccessible evidence must not prove an unknown owner dead.
    return undefined;
  }
}

export function isProfileRuntimeIdentityLive(
  profileName: string,
  identity: ProfileRuntimeIdentity,
  options: { markerDir: string; now?: number },
): boolean {
  if (!identity.instanceId.startsWith(PROFILE_RUNTIME_IDENTITY_PREFIX)) {
    // Runtime rows written before identity-aware leases used an unrelated
    // random ID for the profile marker. A fresh PwrAgent marker at the same
    // PID remains a bounded compatibility signal: after a crash it expires
    // even if the OS has already reassigned that PID to another process.
    return findLiveProfileRuntimeMarkers(profileName, options).some((marker) => marker.processId === identity.processId);
  }
  const profile = normalizeProfileName(profileName);
  if (!profile || /[/\\]/.test(identity.instanceId)) return false;
  const marker = readProfileRuntimeMarker(runtimeMarkerPath(options.markerDir, identity));
  return marker !== undefined
    && marker.profileName === profile
    && marker.instanceId === identity.instanceId
    && marker.processId === identity.processId
    && marker.startedAt === identity.startedAt
    && isLiveMarker(marker, options.now ?? Date.now());
}

function runtimeMarkerPath(markerDir: string, identity: ProfileRuntimeIdentity): string {
  return path.join(markerDir, `${identity.processId}-${identity.instanceId}.json`);
}

function isLiveMarker(marker: ProfileRuntimeMarker, now: number): boolean {
  return now - marker.heartbeatAt <= PROFILE_RUNTIME_HEARTBEAT_TTL_MS && isProcessAlive(marker.processId);
}

function readProfileRuntimeMarker(markerPath: string): ProfileRuntimeMarker | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Partial<ProfileRuntimeMarker>;
    if (
      typeof parsed.instanceId === "string"
      && typeof parsed.processId === "number"
      && typeof parsed.profileName === "string"
      && typeof parsed.startedAt === "number"
      && typeof parsed.heartbeatAt === "number"
      && (parsed.rendererReadyAt === undefined || typeof parsed.rendererReadyAt === "number")
      && (parsed.recordsRendererReady === undefined || typeof parsed.recordsRendererReady === "boolean")
    ) {
      return parsed as ProfileRuntimeMarker;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function isProcessAlive(processId: number): boolean {
  if (!Number.isInteger(processId) || processId <= 0) {
    return false;
  }
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

