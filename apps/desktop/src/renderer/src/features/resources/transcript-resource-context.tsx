import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ResourceAllocation, ResourceAuthority, ResourceDomain } from "@pwragent/shared/contracts/resource-checkouts";
import { useResourceCheckoutsSnapshot, type ResourceCheckoutsRead, type ResourceSnapshotState } from "./ResourceWaitCard";

const Membership = createContext<{
  mountChip: () => () => void;
  openPopover: () => () => void;
} | undefined>(undefined);

// One pass per catalog revision, shared by all the messages that refer to a
// resource. A long transcript can refer to the same CPU pool in every row.
function indexResource(resource: ResourceDomain, viewerInstanceId: string) {
  const byId = new Map<string, ResourceAllocation>();
  const byLocalThread = new Map<string, ResourceAllocation>();
  for (const grant of resource.allocations) {
    byId.set(grant.allocationId, grant);
    const { holder } = grant;
    if (holder.kind !== "thread" || holder.thread.instanceId && holder.thread.instanceId !== viewerInstanceId) continue;
    const key = JSON.stringify([holder.thread.backend, holder.thread.threadId]);
    if (!byLocalThread.has(key)) byLocalThread.set(key, grant);
  }
  return {
    resource, byId,
    forThread: (backend: AppServerBackendKind | undefined, threadId: string) => byLocalThread.get(JSON.stringify([backend, threadId])),
  };
}

const Snapshot = createContext<{
  state: ResourceSnapshotState;
  resources?: Map<string, ReturnType<typeof indexResource>>;
  authorities?: Map<string, ResourceAuthority>;
}>({ state: { status: "idle" } });

/** All mounted checkout chips in one transcript share one catalog and refresh timer. */
export function TranscriptResourceProvider({ children, read }: { children: ReactNode; read?: ResourceCheckoutsRead }) {
  const [chips, setChips] = useState(0);
  const [popovers, setPopovers] = useState(0);
  const membership = useMemo(() => ({
    mountChip() {
      setChips((count) => count + 1);
      return () => setChips((count) => count - 1);
    },
    openPopover() {
      setPopovers((count) => count + 1);
      return () => setPopovers((count) => count - 1);
    },
  }), []);
  const state = useResourceCheckoutsSnapshot(read, chips > 0, popovers > 0);
  const value = useMemo(() => state.status === "ready" ? {
    state,
    resources: new Map(state.snapshot.resources.map((resource) => [resource.resourceId, indexResource(resource, state.snapshot.viewer.instanceId)])),
    authorities: new Map(state.snapshot.authorities.map((authority) => [authority.authorityId, authority])),
  } : { state }, [state]);
  return <Membership.Provider value={membership}><Snapshot.Provider value={value}>{children}</Snapshot.Provider></Membership.Provider>;
}

export function useTranscriptResourceSnapshot(resourceId: string | undefined, open: boolean, remote: boolean) {
  const membership = useContext(Membership);
  const { state, resources, authorities } = useContext(Snapshot);
  const enabled = Boolean(resourceId) && !remote;
  useEffect(() => enabled ? membership?.mountChip() : undefined, [enabled, membership]);
  useEffect(() => enabled && open ? membership?.openPopover() : undefined, [enabled, membership, open]);
  const grants = enabled && resourceId ? resources?.get(resourceId) : undefined;
  const resource = grants?.resource;
  const authority = resource?.authorityId ? authorities?.get(resource.authorityId) : undefined;
  return { ...state, resource, authority, grants };
}
