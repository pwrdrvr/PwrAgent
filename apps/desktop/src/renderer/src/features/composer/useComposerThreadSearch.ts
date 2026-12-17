import { useEffect, useId, useMemo, useState } from "react";
import { buildFederatedThreadRef, type FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import type { ThreadJumpCandidate } from "@pwragent/shared/thread-jump-match";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import {
  FEDERATED_THREAD_SEARCH_DEBOUNCE_MS,
  FEDERATED_THREAD_SEARCH_LIMIT,
  useFederatedThreadSearch,
} from "../../lib/useFederatedThreadSearch";

export type ViewerThreadSearch = {
  desktopApi: DesktopApi;
  identityReadPending: boolean;
  health?: Pick<FederationHealthStatus, "instanceId" | "localLabel" | "localCelestialIcon">;
};

type SearchResult = {
  results: readonly ThreadJumpCandidate[];
  settledQuery: string;
};

const EMPTY: SearchResult = { results: [], settledQuery: "" };

// The primary mentions page belongs to the window's owner. In a remote
// window the only additional owner searched by # is the viewing machine.
export function useComposerThreadSearch(params: {
  query: string;
  viewerSearch?: ViewerThreadSearch;
  search?: DesktopApi["jumpSearchRemoteThreads"];
}) {
  const peers = useFederatedThreadSearch(params);
  const viewer = readRendererFederationTarget();
  const api = viewer ? params.viewerSearch?.desktopApi : undefined;
  const health = params.viewerSearch?.health;
  const query = params.query.trim();
  const consumer = useId();
  const [local, setLocal] = useState(EMPTY);
  const available = Boolean(api?.getNavigationQueryPage && api.readFederationHealth);

  useEffect(() => {
    setLocal(EMPTY);
    if (!query || !api?.getNavigationQueryPage || !api.readFederationHealth) return;
    const { getNavigationQueryPage } = api;
    let cancelled = false;
    let dispatched = false;
    const timer = setTimeout(() => {
      dispatched = true;
      void getNavigationQueryPage({
        protocol: 2,
        consumer: "mentions",
        federationTarget: { scope: "local" },
        query: { kind: "search", text: query },
        pageSize: FEDERATED_THREAD_SEARCH_LIMIT,
      }, consumer).then((page) => {
        if (cancelled) return;
        const results = page.entries.map(({ row }) => row)
          .filter((row) => row.federation?.ref.target.scope !== "remote");
        setLocal({ results, settledQuery: query });
      }).catch(() => {
        if (!cancelled) setLocal({ results: [], settledQuery: query });
      });
    }, FEDERATED_THREAD_SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (dispatched) void api.releaseNavigationQuery?.(consumer);
    };
  }, [api, consumer, query]);

  // Qualify only picker candidates. Keep the page while the shared identity
  // read is pending, and never send an unqualified link to the remote owner.
  const page = local.settledQuery === query ? local : EMPTY;
  const results = useMemo(() => {
    const instanceId = health?.instanceId;
    if (!instanceId) return [];
    return page.results.map((row) => ({
      ...row,
      federation: {
        ref: buildFederatedThreadRef({ backend: row.source, threadId: row.id, instanceId }),
        instanceLabel: health.localLabel ?? instanceId,
        celestialIcon: health.localCelestialIcon,
      },
    }));
  }, [health, page]);

  if (!viewer) return peers;
  const loading = available && (page.settledQuery !== query
    || (page.results.length > 0 && Boolean(params.viewerSearch?.identityReadPending)));
  return { results, available, loading, settledQuery: loading ? "" : page.settledQuery };
}
