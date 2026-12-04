import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  NavigationCounts,
  NavigationDirectoryRow,
  NavigationIdentity,
  NavigationQueryRequest,
  NavigationReactionFilter,
  NavigationRow,
  NavigationStarMapFacetCounts,
  NavigationStarMapFilterSelection,
} from "@pwragent/shared/contracts/navigation";
import { normalizeNavigationReactionFilter } from "@pwragent/shared/navigation-reaction-filter";
import type { DesktopApi } from "../../lib/desktop-api";
import { navigationGeometryBudget, navigationExactRowsBudget } from "../../lib/navigation-metadata-budget";
import { navigationQueryEventRequiresRefresh } from "../../lib/navigation-query-events";
import { navigationIdentityKey } from "../../lib/navigation-query-state";
import { readNavigationQueryRange } from "../../lib/read-navigation-query-range";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";

const METADATA_MAX_BYTES = 8 * 1024 * 1024;

/** Local map demand uses the same main-process query pool as remote windows. */
export function useLocalStarMapThreads(params: {
  desktopApi?: DesktopApi;
  enabled: boolean;
  active?: boolean;
  filters: NavigationStarMapFilterSelection;
  reactions?: NavigationReactionFilter;
  demandedIdentities: readonly NavigationIdentity[];
  promoteOnTurnEnd?: boolean;
}) {
  const active = params.active !== false && params.enabled;
  const id = useId();
  const api = params.desktopApi;
  const reactionsKey = JSON.stringify(normalizeNavigationReactionFilter(params.reactions) ?? null);
  const request = useMemo<NavigationQueryRequest | undefined>(() => {
    if (!params.enabled) return undefined;
    const reactions = JSON.parse(reactionsKey) as NavigationReactionFilter | null;
    return {
      protocol: 2,
      consumer: "star-map",
      query: { kind: "star-map", filters: params.filters, ...(reactions ? { reactions } : {}) },
      attentionView: { id, promoteOnTurnEnd: params.promoteOnTurnEnd ?? true },
      pageSize: 10,
    };
  }, [id, params.enabled, params.filters, params.promoteOnTurnEnd, reactionsKey]);
  const rows = useNavigationQueryResource({ desktopApi: api, request, active });
  useEffect(() => () => {
    void api?.releaseNavigationAttentionView?.({ viewId: id }).catch(() => undefined);
  }, [api, id]);
  const [directories, setDirectories] = useState<NavigationDirectoryRow[]>([]);
  const [geometryReady, setGeometryReady] = useState(false);
  const [metadataError, setMetadataError] = useState<string>();
  const [exactRows, setExactRows] = useState<NavigationRow[]>([]);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const geometrySequence = useRef(0);
  const exactSequence = useRef(0);
  const identitiesKey = JSON.stringify(params.demandedIdentities);
  const identitiesRef = useRef(params.demandedIdentities);
  identitiesRef.current = params.demandedIdentities;

  useEffect(() => {
    if (!active || !api?.getNavigationQueryPage) return;
    const sequence = ++geometrySequence.current;
    const consumerId = `${id}:geometry:${sequence}`;
    setGeometryReady(false);
    void (async () => {
      const lease = navigationGeometryBudget.begin(`${id}:geometry`);
      try {
        const page = await readNavigationQueryRange({
          request: { protocol: 2, consumer: "star-map", query: { kind: "star-map-geometry" }, pageSize: 100 },
          read: (query) => api.getNavigationQueryPage!(query, consumerId),
          isCancelled: () => geometrySequence.current !== sequence,
          maxBytes: METADATA_MAX_BYTES,
          reserveBytes: lease.reserve,
          releaseBytes: lease.unreserve,
        });
        if (geometrySequence.current !== sequence) return;
        lease.commit();
        setDirectories(page.directories ?? []);
        setGeometryReady(true);
        setMetadataError(undefined);
      } finally { lease.dispose(); }
    })().catch((error: unknown) => {
      if (geometrySequence.current === sequence) setMetadataError(error instanceof Error ? error.message : String(error));
    });
    return () => {
      geometrySequence.current += 1;
      void api.releaseNavigationQuery?.(consumerId);
    };
  }, [api, id, active, refreshNonce]);

  useEffect(() => {
    if (!active || !api?.getNavigationQueryPage) return;
    const sequence = ++exactSequence.current;
    const consumerId = `${id}:exact:${sequence}`;
    const identities = identitiesRef.current;
    void (async () => {
      const lease = navigationExactRowsBudget.begin(`${id}:exact`);
      try {
        const deadlineAt = Date.now() + 10_000;
        const selected = new Map<string, NavigationRow>();
        let remainingBytes = METADATA_MAX_BYTES;
        const encoder = new TextEncoder();
        for (let offset = 0; offset < identities.length; offset += 100) {
          const page = await readNavigationQueryRange({
            request: { protocol: 2, consumer: "star-map", deadlineAt,
              query: { kind: "exact", identities: identities.slice(offset, offset + 100), includeAncestry: true }, pageSize: 100 },
            read: (query) => api.getNavigationQueryPage!(query, consumerId),
            isCancelled: () => exactSequence.current !== sequence,
            maxBytes: remainingBytes,
            reserveBytes: lease.reserve,
            releaseBytes: lease.unreserve,
          });
          remainingBytes -= encoder.encode(JSON.stringify(page)).byteLength;
          for (const entry of page.entries) selected.set(navigationIdentityKey(entry.row.ref), entry.row);
        }
        if (exactSequence.current === sequence) {
          lease.commit();
          setExactRows([...selected.values()]);
        }
      } finally { lease.dispose(); }
    })().catch((error: unknown) => {
      if (exactSequence.current === sequence) setMetadataError(error instanceof Error ? error.message : String(error));
    });
    return () => {
      exactSequence.current += 1;
      void api.releaseNavigationQuery?.(consumerId);
    };
  }, [api, id, identitiesKey, active, refreshNonce]);

  useEffect(() => () => {
    navigationGeometryBudget.release(`${id}:geometry`);
    navigationExactRowsBudget.release(`${id}:exact`);
  }, [id]);

  const refreshRows = rows.refresh;
  const refresh = useCallback(async () => {
    if (!active) return;
    setRefreshNonce((value) => value + 1);
    await refreshRows();
  }, [active, refreshRows]);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = api?.onAgentEvent?.((event) => {
      if (event.federationTarget?.scope === "remote") return;
      const method = event.notification.method;
      if (!navigationQueryEventRequiresRefresh(method, event.notification.params)) return;
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; void refresh(); }, 250);
    });
    return () => { unsubscribe?.(); if (timer) clearTimeout(timer); };
  }, [active, api, refresh]);

  const threads = useMemo(() => {
    const result = new Map((rows.state?.page?.entries ?? []).map((entry) => [navigationIdentityKey(entry.row.ref), entry.row]));
    for (const row of exactRows) result.set(navigationIdentityKey(row.ref), row);
    return [...result.values()];
  }, [rows.state?.page, exactRows]);
  // `useNavigationQueryResource` resets `page` to `undefined` synchronously
  // whenever `request` changes (e.g. clicking an emoji chip inside the open
  // Attention hover card). Retain the last complete counts and facets while
  // the replacement page is in flight so the open card neither flashes
  // "Unavailable" nor drops its emoji chips mid-click; clear immediately on
  // disable, error, or a live non-complete (`checking`) response.
  const retainedCompleteRef = useRef<{
    counts?: NavigationCounts;
    facets?: NavigationStarMapFacetCounts;
  }>({});
  if (!params.enabled) {
    retainedCompleteRef.current = {};
  } else if (rows.state?.page) {
    retainedCompleteRef.current = rows.state.page.coverage.state === "complete"
      ? { counts: rows.state.page.counts, facets: rows.state.page.facets }
      : {};
  } else if (rows.state?.error) {
    retainedCompleteRef.current = {};
  }
  const counts = rows.state?.page
    ? (rows.state.page.coverage.state === "complete" ? rows.state.page.counts : undefined)
    : retainedCompleteRef.current.counts;
  const facets = rows.state?.page
    ? (rows.state.page.coverage.state === "complete" ? rows.state.page.facets : undefined)
    : retainedCompleteRef.current.facets;
  return { threads, directories, geometryReady, refresh, loadMore: rows.loadMore,
    hasMore: Boolean(rows.state?.page?.nextCursor),
    counts,
    facets,
    stale: rows.state?.stale ?? false, error: rows.state?.error ?? metadataError };
}
