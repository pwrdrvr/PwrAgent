import { createContext, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TranscriptResourceCheckout } from "@pwragent/shared/contracts/thread-system-messages";
import type { AppServerBackendKind, AppServerThreadEntry, AppServerThreadMessageEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ResourceAllocation, ResourceAuthority, ResourceDomain } from "@pwragent/shared/contracts/resource-checkouts";
import { useResourceCheckoutsSnapshot, type ResourceCheckoutsRead, type ResourceSnapshotState } from "./ResourceWaitCard";

const Membership = createContext<{
  mountChip: (message?: AppServerThreadMessageEntry) => { revision: number; unmount: () => void };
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
    if (grant.state === "draining" || grant.state === "recovery_required") continue;
    const key = JSON.stringify([holder.thread.backend, holder.thread.threadId]);
    const previous = byLocalThread.get(key);
    if (!previous || grant.authorityEpoch > previous.authorityEpoch
      || grant.authorityEpoch === previous.authorityEpoch && grant.generation > previous.generation) {
      byLocalThread.set(key, grant);
    }
  }
  return {
    resource, byId,
    forThread: (backend: AppServerBackendKind | undefined, threadId: string) => byLocalThread.get(JSON.stringify([backend, threadId])),
  };
}

const Snapshot = createContext<{
  state: ResourceSnapshotState;
  findResource?: (id: string) => ReturnType<typeof indexResource> | undefined;
  authorities?: Map<string, ResourceAuthority>;
}>({ state: { status: "idle" } });

/** All mounted checkout chips in one transcript share one catalog and refresh timer. */
export function TranscriptResourceProvider({ children, read, entries, threadScope }: {
  children: ReactNode;
  read?: ResourceCheckoutsRead;
  entries?: readonly AppServerThreadEntry[];
  threadScope?: string;
}) {
  const [chips, setChips] = useState({ count: 0, revision: 0 });
  const page = useRef<{ entries: readonly AppServerThreadEntry[]; threadScope?: string }>(undefined);
  const prepended = useRef(new WeakSet<AppServerThreadMessageEntry>());
  useLayoutEffect(() => {
    const prior = page.current;
    page.current = entries && { entries, threadScope };
    if (prior?.threadScope !== threadScope) prepended.current = new WeakSet();
    if (!chips.count || !entries || !prior?.entries.length || prior.threadScope !== threadScope) return;
    // Recognize a history prefix by its retained boundary entries. A live
    // notification can have a missing, repeated, or out-of-order timestamp.
    const added = entries.length - prior.entries.length;
    if (added <= 0 || entries[added] !== prior.entries[0] || entries.at(-1) !== prior.entries.at(-1)) return;
    for (let i = 0; i < added; i++) {
      const entry = entries[i]!;
      if (entry.type === "message" && entry.origin?.kind === "pwragent" && entry.origin.dependencyId) {
        prepended.current.add(entry);
      }
    }
  }, [chips.count, entries, threadScope]);
  const [popovers, setPopovers] = useState(0);
  const membership = useMemo(() => {
    let count = 0;
    let revision = 0;
    return {
      mountChip(message?: AppServerThreadMessageEntry) {
        // A previously requested read covers history prepended to that
        // transcript. The first mounted chip always starts a fresh read.
        if (!count || !message || !prepended.current.has(message)) revision++;
        setChips({ count: ++count, revision });
        return {
          revision,
          unmount() { setChips({ count: --count, revision }); },
        };
      },
      openPopover() {
        setPopovers((open) => open + 1);
        return () => setPopovers((open) => open - 1);
      },
    };
  }, []);
  const state = useResourceCheckoutsSnapshot(read, chips.count > 0, popovers > 0, chips.revision);
  const snapshot = state.status === "ready" ? state.snapshot : undefined;
  const indexes = useMemo(() => {
    if (!snapshot) return undefined;
    const resources = new Map(snapshot.resources.map((resource) => [resource.resourceId, resource]));
    const indexed = new Map<string, ReturnType<typeof indexResource>>();
    return {
      findResource(id: string) {
        const resource = resources.get(id);
        if (!resource) return undefined;
        let grants = indexed.get(id);
        if (!grants) {
          grants = indexResource(resource, snapshot.viewer.instanceId);
          indexed.set(id, grants);
        }
        return grants;
      },
      authorities: new Map(snapshot.authorities.map((authority) => [authority.authorityId, authority])),
    };
  }, [snapshot]);
  const value = useMemo(() => ({ state, ...indexes }), [state, indexes]);
  return <Membership.Provider value={membership}><Snapshot.Provider value={value}>{children}</Snapshot.Provider></Membership.Provider>;
}

export function useTranscriptResourceSnapshot(
  { resourceId, requestKey, allocation }: Pick<TranscriptResourceCheckout, "resourceId" | "requestKey" | "allocation">,
  open: boolean,
  skipRead: boolean,
  message?: AppServerThreadMessageEntry,
) {
  const membership = useContext(Membership);
  const { state, findResource, authorities } = useContext(Snapshot);
  const enabled = Boolean(resourceId) && !skipRead;
  // Even a read already in flight at mount can predate this notification.
  const [requiredRevision, setRequiredRevision] = useState(Infinity);
  const register = useEffectEvent(() => membership?.mountChip(message));
  useEffect(() => {
    if (!enabled) return;
    const registration = register();
    if (!registration) return;
    setRequiredRevision(registration.revision);
    return registration.unmount;
  }, [enabled, membership, message?.id, resourceId, requestKey, allocation?.id, allocation?.generation, allocation?.epoch]);
  useEffect(() => enabled && open ? membership?.openPopover() : undefined, [enabled, membership, open]);
  const grants = enabled && resourceId ? findResource?.(resourceId) : undefined;
  const resource = grants?.resource;
  const authority = resource?.authorityId ? authorities?.get(resource.authorityId) : undefined;
  if (!enabled) return { status: "idle", resource, authority, grants } as const;
  if (state.status === "error" && state.failedRevision < requiredRevision) {
    return { status: "loading", resource, authority, grants } as const;
  }
  if (state.status === "ready" && state.readRevision < requiredRevision) {
    const status = state.failedRevision !== undefined && state.failedRevision >= requiredRevision ? "error" : "loading";
    return { status, resource, authority, grants } as const;
  }
  return { ...state, resource, authority, grants };
}
