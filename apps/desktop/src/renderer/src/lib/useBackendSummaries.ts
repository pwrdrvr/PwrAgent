import { useCallback, useEffect, useRef, useState } from "react";
import type { BackendSummary, StartupProviderRefreshStatus } from "@pwragent/shared/contracts/backend";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "./desktop-api";
import { federationTargetsEqual } from "./federated-thread-events";

type BackendSummaryData = {
  backends: BackendSummary[];
  startupProviderRefreshState?: StartupProviderRefreshStatus["state"];
  error?: string;
  loaded: boolean;
};

type BackendSummarySnapshot = BackendSummaryData & {
  source?: FederationTarget;
  backendsJson?: string;
};

type BackendSummaryState = BackendSummaryData & {
  refreshRateLimits: () => Promise<BackendSummary[]>;
  requestAntigravityQuota: () => void;
  refreshAcpAgents: () => Promise<BackendSummary[]>;
};

const PENDING_SUMMARIES: BackendSummaryData = { backends: [], loaded: false };

export const BACKEND_SUMMARIES_REFRESH_EVENT =
  "pwragent:backend-summaries-refresh";

export type BackendSummariesRefreshDetail = {
  /** Present when only one provider's summary changed so unrelated catalogs can skip re-reading. */
  provider?: "codex";
  /**
   * `"active"` refreshes only the active window/thread summaries (e.g. when
   * opening the AI providers panel) without fanning out `O(P)` remote RPCs
   * across every unrelated peer in `useSidebarOwnerBackends`.
   */
  scope?: "active";
};

export function createBackendSummariesRefreshEvent(
  detail?: BackendSummariesRefreshDetail,
): Event {
  return detail
    ? new CustomEvent<BackendSummariesRefreshDetail>(
        BACKEND_SUMMARIES_REFRESH_EVENT,
        { detail },
      )
    : new Event(BACKEND_SUMMARIES_REFRESH_EVENT);
}

export function readBackendSummariesRefreshDetail(
  event: Event,
): BackendSummariesRefreshDetail | undefined {
  if (
    !(event instanceof CustomEvent)
    || typeof event.detail !== "object"
    || event.detail === null
  ) {
    return undefined;
  }
  return event.detail as BackendSummariesRefreshDetail;
}

export function useBackendSummaries(
  desktopApi?: DesktopApi,
  options: {
    enabled?: boolean;
    pollRateLimits?: boolean;
    federationTarget?: FederationTarget;
    suspended?: boolean;
  } = {},
): BackendSummaryState {
  const enabled = options.enabled ?? true;
  const federationTarget = options.federationTarget;
  const suspended = options.suspended ?? false;
  const [state, setState] = useState<BackendSummarySnapshot>(PENDING_SUMMARIES);
  const stateRef = useRef(state);
  // Keep the latest accepted snapshot available to overlapping reads even
  // while React batches their renders.
  const setSnapshot = useCallback((next: BackendSummarySnapshot) => {
    stateRef.current = next;
    setState(next);
  }, []);
  const requestContext = useRef({ enabled, suspended, federationTarget });
  requestContext.current = { enabled, suspended, federationTarget };
  const quotaRequests = useRef(new Set<string | undefined>());
  const inFlightReads = useRef(new Map<string, Promise<BackendSummary[]>>());
  const acpRefreshPromiseRef =
    useRef<Promise<BackendSummary[]> | undefined>(undefined);
  // Reads overlap: an event refresh and a slower rate-limit refresh can
  // resolve in either order. Each response says when main assembled it, and
  // only a newer one replaces what is shown, so a value never steps back.
  const appliedRef = useRef<{ source: FederationTarget | undefined; fetchedAt: number } | undefined>(undefined);

  const readSummaries = useCallback(async (
    refreshRateLimits = false,
    refreshAntigravityQuota = false,
  ): Promise<BackendSummary[]> => {
    if (!enabled) {
      setSnapshot({ ...PENDING_SUMMARIES, source: federationTarget });
      return [];
    }

    const cachedBackends = () => federationTargetsEqual(stateRef.current.source, federationTarget)
      ? stateRef.current.backends : PENDING_SUMMARIES.backends;
    if (suspended) {
      return cachedBackends();
    }

    const listBackends = desktopApi?.listBackends;
    if (!listBackends) {
      setSnapshot({
        backends: [],
        error: undefined,
        loaded: true,
        source: federationTarget,
      });
      return [];
    }

    const readKey = `${federationTarget?.scope === "remote" ? federationTarget.instanceId : "local"}:${refreshRateLimits ? 1 : 0}:${refreshAntigravityQuota ? 1 : 0}`;
    const existing = inFlightReads.current.get(readKey);
    if (existing) {
      return await existing;
    }

    const requestIsCurrent = () => {
      const current = requestContext.current;
      return current.enabled && !current.suspended
        && federationTargetsEqual(current.federationTarget, federationTarget);
    };
    const appliedAtStart = appliedRef.current;
    let promise!: Promise<BackendSummary[]>;
    promise = (async (): Promise<BackendSummary[]> => {
      try {
        const response = await listBackends({
          includeUnavailable: true,
          ...(refreshRateLimits ? { refreshRateLimits: true } : {}),
          ...(refreshAntigravityQuota ? { refreshAntigravityQuota: true } : {}),
          ...(federationTarget ? { federationTarget } : {}),
        });
        if (!requestIsCurrent()) return cachedBackends();
        const applied = appliedRef.current;
        const sameSource = applied !== undefined
          && federationTargetsEqual(applied.source, federationTarget);
        if (
          sameSource
          && typeof response.fetchedAt === "number"
          && response.fetchedAt < applied.fetchedAt
        ) {
          return cachedBackends();
        }
        if (typeof response.fetchedAt === "number") {
          appliedRef.current = { source: federationTarget, fetchedAt: response.fetchedAt };
        }
        // Reuse identical backend rows when only the refresh state changed.
        // The fingerprint and the rows belong to the same accepted snapshot.
        const current = stateRef.current;
        const backendsJson = JSON.stringify(response.backends);
        const sameBackends =
          current.loaded
          && current.error === undefined
          && federationTargetsEqual(current.source, federationTarget)
          && current.backendsJson === backendsJson;
        const startupProviderRefreshState = response.providerRefresh?.state;
        if (sameBackends && current.startupProviderRefreshState === startupProviderRefreshState) {
          return current.backends;
        }
        const backends = sameBackends ? current.backends : response.backends;
        setSnapshot({
          backends,
          backendsJson,
          startupProviderRefreshState,
          error: undefined,
          loaded: true,
          source: federationTarget,
        });
        return backends;
      } catch (error) {
        // Failures have no assembly timestamp. Keep a snapshot from this owner
        // if it was accepted while this read was pending.
        const applied = appliedRef.current;
        if (!requestIsCurrent() || (applied && applied !== appliedAtStart
          && federationTargetsEqual(applied.source, federationTarget))) {
          return cachedBackends();
        }
        setSnapshot({
          backends: refreshRateLimits || refreshAntigravityQuota ? cachedBackends() : [],
          startupProviderRefreshState: federationTargetsEqual(stateRef.current.source, federationTarget)
            ? stateRef.current.startupProviderRefreshState
            : undefined,
          error: error instanceof Error ? error.message : String(error),
          loaded: true,
          source: federationTarget,
        });
        return [];
      } finally {
        if (inFlightReads.current.get(readKey) === promise) {
          inFlightReads.current.delete(readKey);
        }
      }
    })();
    inFlightReads.current.set(readKey, promise);
    return await promise;
  }, [desktopApi, enabled, federationTarget, setSnapshot, suspended]);

  const refresh = useCallback(() => readSummaries(), [readSummaries]);
  const refreshRateLimits = useCallback(
    () => readSummaries(true),
    [readSummaries],
  );
  const requestAntigravityQuota = useCallback((): void => {
    if (!enabled || suspended || document.visibilityState !== "visible" || !document.hasFocus()) return;
    const owner = federationTarget?.scope === "remote" ? federationTarget.instanceId : undefined;
    const pending = quotaRequests.current;
    if (pending.has(owner)) return;
    pending.add(owner);
    void readSummaries(false, true).finally(() => {
      pending.delete(owner);
    });
  }, [enabled, federationTarget, readSummaries, suspended]);

  useEffect(() => {
    if (!enabled || suspended || !options.pollRateLimits) return;
    const refreshVisible = (): void => {
      if (document.visibilityState !== "hidden") void refreshRateLimits();
    };
    refreshVisible();
    const timer = window.setInterval(refreshVisible, 30_000);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [enabled, suspended, options.pollRateLimits, refreshRateLimits]);

  const refreshAcpAgents = useCallback(async (): Promise<BackendSummary[]> => {
    if (federationTarget?.scope === "remote") {
      return await refresh();
    }
    if (!enabled || !desktopApi?.listAcpAgents) {
      return [];
    }
    if (acpRefreshPromiseRef.current) {
      return await acpRefreshPromiseRef.current;
    }

    const refreshPromise = (async () => {
      try {
        return await refresh();
      } catch {
        // Keep the cached backend summaries usable when the main-process
        // projection is temporarily unavailable. Runtime surfaces never
        // launch provider discovery; Settings/setup own explicit probes.
        return [];
      }
    })();
    acpRefreshPromiseRef.current = refreshPromise;
    try {
      return await refreshPromise;
    } finally {
      if (acpRefreshPromiseRef.current === refreshPromise) {
        acpRefreshPromiseRef.current = undefined;
      }
    }
  }, [desktopApi, enabled, federationTarget, refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    window.addEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, refreshRateLimits);
    return () => {
      window.removeEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, refreshRateLimits);
    };
  }, [enabled, refreshRateLimits]);

  // Settings' "Refresh all providers" runs in main and can outlive the pane
  // that started it, so the window-local refresh event is not enough: re-read
  // when main reports the run settled. The run refreshes local providers only.
  useEffect(() => {
    if (
      !enabled
      || federationTarget?.scope === "remote"
      || !desktopApi?.onProviderCatalogRefresh
    ) {
      return;
    }
    return desktopApi.onProviderCatalogRefresh((state) => {
      if (state.status !== "running") {
        void refresh();
      }
    });
  }, [desktopApi, enabled, federationTarget, refresh]);

  useEffect(() => {
    if (!enabled || !desktopApi?.onAgentEvent) {
      return;
    }
    return desktopApi.onAgentEvent((event) => {
      if (!federationTargetsEqual(event.federationTarget, federationTarget)) {
        return;
      }
      if (
        (event.backend === "codex" &&
          (event.notification.method === "account/rateLimits/updated" ||
            event.notification.method === "account/updated")) ||
        event.notification.method === "backend/acpRuntimeCapabilities/updated" ||
        event.notification.method === "backend/providerStatus/updated" ||
        event.notification.method === "navigation/providerThreads/refreshed"
      ) {
        void refresh();
      }
    });
  }, [desktopApi, enabled, federationTarget, refresh]);

  const shown = federationTargetsEqual(state.source, federationTarget) ? state : PENDING_SUMMARIES;
  return {
    backends: shown.backends,
    startupProviderRefreshState: shown.startupProviderRefreshState,
    error: shown.error,
    loaded: shown.loaded,
    refreshRateLimits,
    requestAntigravityQuota,
    refreshAcpAgents,
  };
}
