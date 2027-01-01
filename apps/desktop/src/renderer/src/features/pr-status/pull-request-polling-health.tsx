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
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { type DesktopApi, getDesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { usePullRequestLinks } from "../../lib/pull-request-links";

export const EMPTY_PULL_REQUEST_POLLING_HEALTH: PullRequestPollingHealthSnapshot = Object.freeze({
  outagesByHost: Object.freeze({}),
  checkedAtByPrKey: Object.freeze({}),
});

function sameOutage(
  left: PullRequestHostOutage | undefined,
  right: PullRequestHostOutage | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.host === right.host
    && left.reason === right.reason
    && left.startedAt === right.startedAt;
}

function samePollingHealthSnapshot(
  left: PullRequestPollingHealthSnapshot,
  right: PullRequestPollingHealthSnapshot,
): boolean {
  if (left === right) return true;
  const leftHosts = Object.keys(left.outagesByHost);
  const rightHosts = Object.keys(right.outagesByHost);
  if (leftHosts.length !== rightHosts.length) return false;
  for (const host of leftHosts) {
    if (!sameOutage(left.outagesByHost[host], right.outagesByHost[host])) {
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
  const readAuthority = useCallback(
    () => links?.resolveStatusAuthority(pr),
    [links, pr],
  );
  const authority = useSyncExternalStore(subscribeAuthority, readAuthority, () => undefined);
  const remoteWindow = readRendererFederationTarget()?.scope === "remote";
  const remote = options?.remote ?? (remoteWindow
    ? true
    : authority === "peer"
      ? true
      : authority === "local"
        ? false
        : options?.stackThread?.federation?.ref.target.scope === "remote");

  const api = getDesktopApi();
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

  const host = normalizePullRequestProvider(pr.provider);
  const prKey = buildPullRequestStatusKey(pr);

  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? (() => {}),
    [store],
  );
  const selectedRef = useRef<{
    outage?: PullRequestHostOutage;
    checkedAt?: number;
  }>({});
  const getSelected = useCallback(() => {
    const snapshot = store?.getSnapshot() ?? EMPTY_PULL_REQUEST_POLLING_HEALTH;
    const nextOutage = remote ? undefined : snapshot.outagesByHost[host];
    const nextCheckedAt = remote ? undefined : snapshot.checkedAtByPrKey[prKey];
    const prev = selectedRef.current;
    if (prev.checkedAt === nextCheckedAt && sameOutage(prev.outage, nextOutage)) {
      return prev;
    }
    const next = { outage: nextOutage, checkedAt: nextCheckedAt };
    selectedRef.current = next;
    return next;
  }, [store, remote, host, prKey]);
  const selected = useSyncExternalStore(
    subscribe,
    getSelected,
    () => EMPTY_SELECTED,
  );
  const outage = override !== undefined
    ? (remote ? undefined : override.outagesByHost[host])
    : selected.outage;
  const checkedAt = override !== undefined
    ? (remote ? undefined : override.checkedAtByPrKey[prKey])
    : selected.checkedAt;

  return useMemo(
    () => ({ outage, checkedAt, remote }),
    [outage, checkedAt, remote],
  );
}

const EMPTY_SELECTED: { outage?: PullRequestHostOutage; checkedAt?: number } = Object.freeze({});
