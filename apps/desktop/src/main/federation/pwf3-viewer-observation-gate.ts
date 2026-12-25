import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode } from "@pwragent/shared/contracts/pwf3";

export const VIEWER_OBSERVATION_DENIAL_TTL_MS = 30_000;
const MAX_DENIED_ENTRIES = 256;

export function isPwf3ObservationDeniedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === WireErrorCode.ERR_SCOPE_DENIED || code === WireErrorCode.ERR_PROFILE_UNSUPPORTED;
}

export interface RemoteObservationRoute {
  readonly capabilities: readonly FederationCapability[] | undefined;
  readonly isNativeRoute: boolean;
  readonly native?: {
    readonly threadsVersion: number;
    readonly sessionSignal?: AbortSignal;
    hasScope(scope: bigint): boolean;
  };
}

type DeniedEntry = {
  readonly recordedAt: number;
  readonly sessionSignal?: AbortSignal;
};

/**
 * Pure scope/capability decision and bounded negative cache for remote viewer
 * observations (`applications`, `pwrsnap`, `load`).
 *
 * - Never falls back to legacy on a `wireVersion === 3` route when the native
 *   client handle is absent.
 * - Remembers routed `ERR_SCOPE_DENIED` replies for at most
 *   `VIEWER_OBSERVATION_DENIAL_TTL_MS` within the same live session signal so
 *   repeated UI hovers/focuses stay O(1) instead of emitting O(N) doomed RPCs.
 * - Clears an entry immediately if the session signal aborts or the clock
 *   moves backwards (NTP / wake rollback).
 */
export class Pwf3ViewerObservationGate {
  private readonly denied = new Map<string, DeniedEntry>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  canAccessRemoteApplications(instanceId: string, route: RemoteObservationRoute): boolean {
    if (route.native) {
      if (this.isDenied("applications", instanceId, route.native.sessionSignal)) return false;
      if (route.native.threadsVersion >= 11) {
        return route.capabilities?.includes("remote_window") === true
          && route.native.hasScope(Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ);
      }
      return route.native.threadsVersion >= 5
        && route.capabilities?.includes("peer_roles_v1") === true
        && route.native.hasScope(Pwf3GrantScope.SCOPE_PEER_ADMIN);
    }
    if (route.isNativeRoute) return false;
    return route.capabilities?.includes("remote_window") === true;
  }

  canObserveRemotePwrSnapStatus(instanceId: string, route: RemoteObservationRoute): boolean {
    if (!route.capabilities?.includes("pwrsnap_connection")) return false;
    if (route.native) {
      if (this.isDenied("pwrsnap", instanceId, route.native.sessionSignal)) return false;
      if (route.native.threadsVersion >= 6) {
        return route.native.hasScope(Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ);
      }
      return route.native.threadsVersion >= 5
        && route.capabilities?.includes("peer_roles_v1") === true
        && route.native.hasScope(Pwf3GrantScope.SCOPE_PEER_ADMIN);
    }
    if (route.isNativeRoute) return false;
    return true;
  }

  canObserveRemoteLoadStatus(instanceId: string, route: RemoteObservationRoute): boolean {
    if (!route.capabilities?.includes("thread_navigation")) return false;
    if (route.native) {
      if (this.isDenied("load", instanceId, route.native.sessionSignal)) return false;
      if (route.native.threadsVersion >= 6) {
        return route.native.hasScope(Pwf3GrantScope.SCOPE_NAV_READ);
      }
      return route.native.threadsVersion >= 5
        && route.capabilities?.includes("peer_roles_v1") === true
        && route.native.hasScope(Pwf3GrantScope.SCOPE_PEER_ADMIN);
    }
    if (route.isNativeRoute) return false;
    return true;
  }

  noteScopeDenied(kind: "applications" | "pwrsnap" | "load", instanceId: string, sessionSignal?: AbortSignal): void {
    if (sessionSignal?.aborted) return;
    const key = `${kind}:${instanceId}`;
    this.denied.delete(key);
    if (this.denied.size >= MAX_DENIED_ENTRIES) {
      const oldest = this.denied.keys().next().value;
      if (oldest !== undefined) this.denied.delete(oldest);
    }
    this.denied.set(key, { recordedAt: this.now(), sessionSignal });
  }

  clearPeer(instanceId: string): void {
    this.denied.delete(`applications:${instanceId}`);
    this.denied.delete(`pwrsnap:${instanceId}`);
    this.denied.delete(`load:${instanceId}`);
  }

  clear(): void {
    this.denied.clear();
  }

  private isDenied(kind: "applications" | "pwrsnap" | "load", instanceId: string, sessionSignal?: AbortSignal): boolean {
    const key = `${kind}:${instanceId}`;
    const entry = this.denied.get(key);
    if (!entry) return false;
    const elapsed = this.now() - entry.recordedAt;
    if (
      elapsed < 0
      || elapsed >= VIEWER_OBSERVATION_DENIAL_TTL_MS
      || entry.sessionSignal?.aborted
      || entry.sessionSignal !== sessionSignal
    ) {
      this.denied.delete(key);
      return false;
    }
    return true;
  }
}
