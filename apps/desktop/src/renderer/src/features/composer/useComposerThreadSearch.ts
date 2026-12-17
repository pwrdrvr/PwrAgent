import { useEffect, useId, useState } from "react";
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
    const { getNavigationQueryPage, readFederationHealth } = api;
    let cancelled = false;
    let dispatched = false;
    const timer = setTimeout(() => {
      dispatched = true;
      void Promise.all([
        getNavigationQueryPage({
          protocol: 2,
          consumer: "mentions",
          federationTarget: { scope: "local" },
          query: { kind: "search", text: query },
          pageSize: FEDERATED_THREAD_SEARCH_LIMIT,
        }, consumer),
        health ?? readFederationHealth({}).then((response) => response.health),
      ]).then(([page, identity]) => {
        if (cancelled) return;
        // An unqualified link would resolve on the peer receiving the turn.
        const { instanceId } = identity;
        const results = instanceId ? page.entries.flatMap(({ row }) =>
          row.federation?.ref.target.scope === "remote" ? [] : [{
            ...row,
            federation: {
              ref: buildFederatedThreadRef({ backend: row.source, threadId: row.id, instanceId }),
              instanceLabel: identity.localLabel ?? instanceId,
              celestialIcon: identity.localCelestialIcon,
            },
          }]) : [];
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
  }, [api, consumer, health, query]);

  if (!viewer) return peers;
  const result = local.settledQuery === query ? local : EMPTY;
  return { ...result, available, loading: available && result.settledQuery !== query };
}
