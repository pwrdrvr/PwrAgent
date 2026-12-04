import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  BACKEND_SUMMARIES_REFRESH_EVENT,
  readBackendSummariesRefreshDetail,
  useBackendSummaries,
} from "../../lib/useBackendSummaries";
import type { FactoryRow } from "./factory-board";
import type { FactoryBackendReviewCatalogs } from "./factory-pr-next-action";
import {
  factoryThreadTargetUrl,
  isFactoryThreadOffline,
  parseFactoryThreadTarget,
  type FactoryThreadTarget,
} from "./prepare-for-merge";

const EMPTY_REMOTE_CATALOGS: ReadonlyMap<string, readonly BackendSummary[]> = new Map();

function addRemoteTargetOwner(
  owners: Set<string>,
  target: FactoryThreadTarget,
  localInstanceId?: string,
): void {
  if (target.backend === "codex" || target.federationTarget?.scope !== "remote") return;
  const instanceId = target.federationTarget.instanceId;
  if (instanceId && instanceId !== localInstanceId) {
    owners.add(instanceId);
  }
}

/**
 * Distinct remote Federation peer IDs that own at least one online non-Codex
 * thread on the Factory board. Codex supports reviews unconditionally, and
 * offline peers cannot be queried.
 */
export function collectFactoryRemoteBackendOwners(
  rows: readonly FactoryRow[],
  localInstanceId?: string,
): string[] {
  const owners = new Set<string>();
  for (const row of rows) {
    const threads = row.pr?.localState?.threads ?? [];
    const offlineUrls = new Set<string>();
    for (const thread of threads) {
      const parsed = parseFactoryThreadTarget(thread.threadRef);
      if (!parsed) continue;
      if (isFactoryThreadOffline(thread)) {
        offlineUrls.add(factoryThreadTargetUrl(parsed));
        continue;
      }
      addRemoteTargetOwner(owners, parsed, localInstanceId);
    }
    const linked = parseFactoryThreadTarget(row.linkedThread?.threadRef);
    if (linked && !offlineUrls.has(factoryThreadTargetUrl(linked))) {
      addRemoteTargetOwner(owners, linked, localInstanceId);
    }
  }
  return [...owners].sort();
}

/**
 * Reads backend review capabilities once per Factory window for the local
 * instance and once per distinct remote peer owning a non-Codex thread, then
 * shares them with the Decision Drawer and Prepare panel.
 */
export function useFactoryBackendCatalogs(params: {
  api: DesktopApi | undefined;
  enabled: boolean;
  rows: readonly FactoryRow[];
  localInstanceId?: string;
}): FactoryBackendReviewCatalogs {
  const { api, enabled, rows, localInstanceId } = params;
  const localSummaries = useBackendSummaries(api, { enabled });
  const remoteOwnersKey = useMemo(
    () => JSON.stringify(enabled ? collectFactoryRemoteBackendOwners(rows, localInstanceId) : []),
    [enabled, localInstanceId, rows],
  );

  const [remoteCatalogs, setRemoteCatalogs] = useState<ReadonlyMap<string, readonly BackendSummary[]>>(
    EMPTY_REMOTE_CATALOGS,
  );
  const activeOwnersRef = useRef<Set<string>>(new Set());
  const fetchedOwnersRef = useRef<Set<string>>(new Set());
  const requestSeqRef = useRef(0);
  const latestSeqRef = useRef<Map<string, number>>(new Map());
  const appliedFetchedAtRef = useRef<Map<string, number>>(new Map());
  const remoteBackendsJsonRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const listBackends = api?.listBackends;
  const refreshRemoteOwner = useCallback(async (instanceId: string): Promise<void> => {
    if (!enabled || !listBackends || !activeOwnersRef.current.has(instanceId)) return;
    const seq = ++requestSeqRef.current;
    latestSeqRef.current.set(instanceId, seq);
    try {
      const response = await listBackends({
        includeUnavailable: true,
        federationTarget: { scope: "remote", instanceId },
      });
      if (
        !mountedRef.current
        || !activeOwnersRef.current.has(instanceId)
        || latestSeqRef.current.get(instanceId) !== seq
      ) {
        return;
      }
      const previousFetchedAt = appliedFetchedAtRef.current.get(instanceId);
      if (
        typeof response.fetchedAt === "number"
        && previousFetchedAt !== undefined
        && response.fetchedAt < previousFetchedAt
      ) {
        return;
      }
      if (typeof response.fetchedAt === "number") {
        appliedFetchedAtRef.current.set(instanceId, response.fetchedAt);
      }
      const backendsJson = JSON.stringify(response.backends);
      if (remoteBackendsJsonRef.current.get(instanceId) === backendsJson) {
        return;
      }
      remoteBackendsJsonRef.current.set(instanceId, backendsJson);
      setRemoteCatalogs((current) => {
        const next = new Map(current);
        next.set(instanceId, response.backends);
        return next;
      });
    } catch {
      if (
        !mountedRef.current
        || !activeOwnersRef.current.has(instanceId)
        || latestSeqRef.current.get(instanceId) !== seq
      ) {
        return;
      }
      // A failed owner read must never fall back to the viewer's catalog.
      remoteBackendsJsonRef.current.delete(instanceId);
      setRemoteCatalogs((current) => {
        if (!current.has(instanceId)) return current;
        const next = new Map(current);
        next.delete(instanceId);
        return next;
      });
    }
  }, [enabled, listBackends]);

  useEffect(() => {
    fetchedOwnersRef.current.clear();
    latestSeqRef.current.clear();
    appliedFetchedAtRef.current.clear();
    remoteBackendsJsonRef.current.clear();
    setRemoteCatalogs(EMPTY_REMOTE_CATALOGS);
  }, [enabled, listBackends]);

  useEffect(() => {
    const owners: string[] = JSON.parse(remoteOwnersKey);
    const nextActive = new Set(owners);
    activeOwnersRef.current = nextActive;

    for (const previous of [...fetchedOwnersRef.current]) {
      if (!nextActive.has(previous)) {
        fetchedOwnersRef.current.delete(previous);
        latestSeqRef.current.delete(previous);
        appliedFetchedAtRef.current.delete(previous);
        remoteBackendsJsonRef.current.delete(previous);
      }
    }
    setRemoteCatalogs((current) => {
      let changed = false;
      for (const key of current.keys()) {
        if (!nextActive.has(key)) {
          changed = true;
          break;
        }
      }
      if (!changed) return current;
      const next = new Map<string, readonly BackendSummary[]>();
      for (const [key, value] of current) {
        if (nextActive.has(key)) next.set(key, value);
      }
      return next;
    });

    if (!enabled || !listBackends || owners.length === 0) return;
    for (const instanceId of owners) {
      if (!fetchedOwnersRef.current.has(instanceId)) {
        fetchedOwnersRef.current.add(instanceId);
        void refreshRemoteOwner(instanceId);
      }
    }
  }, [enabled, listBackends, refreshRemoteOwner, remoteOwnersKey]);

  useEffect(() => {
    if (!enabled || !listBackends || remoteOwnersKey === "[]") return;
    const refreshAll = (): void => {
      for (const instanceId of activeOwnersRef.current) {
        void refreshRemoteOwner(instanceId);
      }
    };
    const onRefreshEvent = (event: Event): void => {
      if (readBackendSummariesRefreshDetail(event)?.scope === "active") return;
      refreshAll();
    };
    window.addEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshEvent);
    const unsubscribeFocus = api?.onWindowFocus?.(refreshAll);
    const unsubscribeEvents = api?.onAgentEvent?.((event) => {
      const target = event.federationTarget;
      if (target?.scope !== "remote" || !activeOwnersRef.current.has(target.instanceId)) return;
      if (
        event.notification.method === "backend/acpRuntimeCapabilities/updated"
        || event.notification.method === "backend/providerStatus/updated"
        || event.notification.method === "navigation/providerThreads/refreshed"
      ) {
        void refreshRemoteOwner(target.instanceId);
      }
    });
    return () => {
      window.removeEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshEvent);
      unsubscribeFocus?.();
      unsubscribeEvents?.();
    };
  }, [api, enabled, listBackends, refreshRemoteOwner, remoteOwnersKey]);

  return useMemo<FactoryBackendReviewCatalogs>(() => ({
    ...(localSummaries.loaded ? { local: localSummaries.backends } : {}),
    remote: remoteCatalogs,
    ...(localInstanceId ? { localInstanceId } : {}),
  }), [localInstanceId, localSummaries.backends, localSummaries.loaded, remoteCatalogs]);
}
