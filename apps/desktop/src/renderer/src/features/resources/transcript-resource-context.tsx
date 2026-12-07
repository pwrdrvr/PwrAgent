import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TranscriptResourceCheckout } from "@pwragent/shared/contracts/thread-system-messages";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ResourceAllocation, ResourceAuthority, ResourceDomain } from "@pwragent/shared/contracts/resource-checkouts";
import { useResourceCheckoutsSnapshot, type ResourceCheckoutsRead, type ResourceSnapshotState } from "./ResourceWaitCard";

const Membership = createContext<{
  mountChip: () => { revision: number; unmount: () => void };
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
  const nextRevision = useRef(0);
  const [chips, setChips] = useState({ count: 0, revision: 0 });
  const [popovers, setPopovers] = useState(0);
  const membership = useMemo(() => ({
    mountChip() {
      const revision = ++nextRevision.current;
      setChips((prior) => ({ count: prior.count + 1, revision }));
      return { revision, unmount: () => setChips((prior) => ({ ...prior, count: prior.count - 1 })) };
    },
    openPopover() {
      setPopovers((count) => count + 1);
      return () => setPopovers((count) => count - 1);
    },
  }), []);
  const state = useResourceCheckoutsSnapshot(read, chips.count > 0, popovers > 0, chips.revision);
  const snapshot = state.status === "ready" ? state.snapshot : undefined;
  const indexes = useMemo(() => snapshot && ({
    resources: new Map(snapshot.resources.map((resource) => [resource.resourceId, indexResource(resource, snapshot.viewer.instanceId)])),
    authorities: new Map(snapshot.authorities.map((authority) => [authority.authorityId, authority])),
  }), [snapshot]);
  const value = useMemo(() => ({ state, ...indexes }), [state, indexes]);
  return <Membership.Provider value={membership}><Snapshot.Provider value={value}>{children}</Snapshot.Provider></Membership.Provider>;
}

export function useTranscriptResourceSnapshot(
  { resourceId, requestKey, allocation }: Pick<TranscriptResourceCheckout, "resourceId" | "requestKey" | "allocation">,
  open: boolean,
  skipRead: boolean,
) {
  const membership = useContext(Membership);
  const { state, resources, authorities } = useContext(Snapshot);
  const enabled = Boolean(resourceId) && !skipRead;
  // Even a read already in flight at mount can predate this notification.
  const requiredRevision = useRef(Infinity);
  useLayoutEffect(() => {
    if (!enabled || !membership) return;
    const registration = membership.mountChip();
    requiredRevision.current = registration.revision;
    return registration.unmount;
  }, [enabled, membership, resourceId, requestKey, allocation?.id, allocation?.generation, allocation?.epoch]);
  useEffect(() => enabled && open ? membership?.openPopover() : undefined, [enabled, membership, open]);
  const grants = enabled && resourceId ? resources?.get(resourceId) : undefined;
  const resource = grants?.resource;
  const authority = resource?.authorityId ? authorities?.get(resource.authorityId) : undefined;
  if (!enabled) return { status: "idle", resource, authority, grants } as const;
  if (state.status === "ready" && state.readRevision < requiredRevision.current) {
    const status = state.failedRevision !== undefined && state.failedRevision >= requiredRevision.current ? "error" : "loading";
    return { status, resource, authority, grants } as const;
  }
  return { ...state, resource, authority, grants };
}
