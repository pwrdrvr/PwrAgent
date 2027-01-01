import {
  buildPullRequestStatusKey,
  normalizePullRequestProvider,
  type NavigationThreadSummary,
  type PrSummary,
  type PullRequestHostOutage,
  type PullRequestPollingHealthSnapshot,
} from "@pwragent/shared/contracts/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { type DesktopApi, useDesktopApi } from "../../lib/desktop-api";
import { usePullRequestLinks } from "../../lib/pull-request-links";

export const EMPTY_PULL_REQUEST_POLLING_HEALTH: PullRequestPollingHealthSnapshot = Object.freeze({
  outagesByHost: Object.freeze({}),
  checkedAtByPrKey: Object.freeze({}),
});

function samePollingHealthSnapshot(
  left: PullRequestPollingHealthSnapshot,
  right: PullRequestPollingHealthSnapshot,
): boolean {
  if (left === right) return true;
  const leftHosts = Object.keys(left.outagesByHost);
  const rightHosts = Object.keys(right.outagesByHost);
  if (leftHosts.length !== rightHosts.length) return false;
  for (const host of leftHosts) {
    const a = left.outagesByHost[host];
    const b = right.outagesByHost[host];
    if (!a || !b || a.host !== b.host || a.reason !== b.reason || a.startedAt !== b.startedAt) {
      return false;
    }
  }
  const leftKeys = Object.keys(left.checkedAtByPrKey);
  const rightKeys = Object.keys(right.checkedAtByPrKey);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left.checkedAtByPrKey[key] !== right.checkedAtByPrKey[key]) return false;
  }
  return true;
}

/** One polling-health subscription per renderer `DesktopApi`. */
export class PullRequestPollingHealthStore {
  private snapshot: PullRequestPollingHealthSnapshot = EMPTY_PULL_REQUEST_POLLING_HEALTH;
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | undefined;
  private hasLivePush = false;
  private fetchGeneration = 0;

  constructor(private readonly api: DesktopApi) {}

  getSnapshot(): PullRequestPollingHealthSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    const wasEmpty = this.listeners.size === 0;
    this.listeners.add(listener);
    if (wasEmpty) {
      this.hasLivePush = false;
      const generation = ++this.fetchGeneration;
      this.unsubscribe = this.api.onPullRequestPollingHealth?.((next) => {
        this.hasLivePush = true;
        this.apply(next);
      });
      void this.api.getPullRequestPollingHealth?.()
        .then((initial) => {
          // A live push that arrived while the initial read was in flight wins.
          if (this.listeners.size === 0 || this.fetchGeneration !== generation || this.hasLivePush) {
            return;
          }
          this.apply(initial);
        })
        .catch(() => {
          // Unavailable IPC leaves the store at healthy defaults.
        });
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.fetchGeneration += 1;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
    };
  }

  private apply(next: PullRequestPollingHealthSnapshot | undefined): void {
    const normalized = next ?? EMPTY_PULL_REQUEST_POLLING_HEALTH;
    if (samePollingHealthSnapshot(this.snapshot, normalized)) return;
    this.snapshot = normalized;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

const stores = new WeakMap<DesktopApi, PullRequestPollingHealthStore>();

const PullRequestPollingHealthContext = createContext<PullRequestPollingHealthSnapshot | undefined>(
  undefined,
);

/** Override polling health for tests, layout fixtures, and screenshots. */
export function PullRequestPollingHealthProvider(props: {
  snapshot: PullRequestPollingHealthSnapshot;
  children: ReactNode;
}) {
  return (
    <PullRequestPollingHealthContext.Provider value={props.snapshot}>
      {props.children}
    </PullRequestPollingHealthContext.Provider>
  );
}

export type ResolvedPrPollingHealth = {
  outage?: PullRequestHostOutage;
  checkedAt?: number;
  remote: boolean;
};

/**
 * Resolve the owning instance's outage and in-memory check timestamp for one PR.
 * Never applies the local machine's outage to a peer-owned PR.
 */
export function usePullRequestPollingHealth(
  pr: PrSummary,
  options?: {
    stackThread?: NavigationThreadSummary;
    remote?: boolean;
  },
): ResolvedPrPollingHealth {
  const override = useContext(PullRequestPollingHealthContext);
  const links = usePullRequestLinks();
  const subscribeAuthority = useCallback(
    (listener: () => void) => links?.subscribe(pr, listener) ?? (() => {}),
    [links, pr],
  );
  const readPeerAuthority = useCallback(
    () => links?.hasPeerStatusAuthority(pr) ?? false,
    [links, pr],
  );
  const peerAuthorized = useSyncExternalStore(subscribeAuthority, readPeerAuthority, () => false);
  const remote = options?.remote ?? (links
    ? peerAuthorized
    : options?.stackThread?.federation?.ref.target.scope === "remote");

  const api = useDesktopApi();
  const store = useMemo(() => {
    if (override !== undefined || remote || !api?.onPullRequestPollingHealth) {
      return undefined;
    }
    let existing = stores.get(api);
    if (!existing) {
      existing = new PullRequestPollingHealthStore(api);
      stores.set(api, existing);
    }
    return existing;
  }, [api, override, remote]);

  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? (() => {}),
    [store],
  );
  const getSnapshot = useCallback(
    () => store?.getSnapshot() ?? EMPTY_PULL_REQUEST_POLLING_HEALTH,
    [store],
  );
  const storeSnapshot = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => EMPTY_PULL_REQUEST_POLLING_HEALTH,
  );
  const snapshot = override ?? storeSnapshot;
  const host = normalizePullRequestProvider(pr.provider);
  const prKey = buildPullRequestStatusKey(pr);
  const outage = remote ? undefined : snapshot.outagesByHost[host];
  const checkedAt = remote ? undefined : snapshot.checkedAtByPrKey[prKey];

  return useMemo(
    () => ({ outage, checkedAt, remote }),
    [outage, checkedAt, remote],
  );
}
