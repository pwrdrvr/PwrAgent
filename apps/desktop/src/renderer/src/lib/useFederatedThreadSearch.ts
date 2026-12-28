import { useEffect, useRef, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { createThreadJumpMatcher } from "@pwragent/shared/thread-jump-match";
import { getDesktopApi, type DesktopApi } from "./desktop-api";
import { readRendererFederationTarget } from "./federation-window";

export const FEDERATED_THREAD_SEARCH_LIMIT = 8;
export const FEDERATED_THREAD_SEARCH_DEBOUNCE_MS = 200;

type RemoteThreadSearch = NonNullable<DesktopApi["jumpSearchRemoteThreads"]>;

export function useFederatedThreadSearch(params: {
  query: string;
  limit?: number;
  search?: RemoteThreadSearch;
  mentions?: boolean;
}): {
  available: boolean;
  completedPeerCount: number;
  loading: boolean;
  notes: string[];
  results: NavigationThreadSummary[];
  /**
   * The (trimmed) query `results` actually answer.
   *
   * `loading` alone cannot tell a caller "the peers have replied about
   * *this* query": it is set from inside an effect, so for one commit
   * after the query changes it still reads `false` while carrying the
   * previous query's results. A caller that treats that frame as a
   * settled empty answer acts on the wrong query. Compare against this
   * instead.
   */
  settledQuery: string;
  totalPeerCount: number;
} {
  const [results, setResults] = useState<NavigationThreadSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [settledQuery, setSettledQuery] = useState("");
  const [completedPeerCount, setCompletedPeerCount] = useState(0);
  const [totalPeerCount, setTotalPeerCount] = useState(0);
  const generationRef = useRef(0);
  // One fan-out at a time per mounted search surface. New input replaces the
  // pending generation, not the request already on the wire. Peer deadlines
  // still bound that request; stale progress never updates the current query.
  const inFlightRef = useRef<Promise<void> | undefined>(undefined);
  const query = params.query.trim();
  const search = params.search ?? getDesktopApi()?.jumpSearchRemoteThreads;
  // Navigation stays window-scoped. A reference can point to any instance.
  const primaryInstanceId = readRendererFederationTarget()?.instanceId;
  const available = (!primaryInstanceId || Boolean(params.mentions)) && typeof search === "function";

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    if (!query || !available || !search) {
      setResults([]);
      setLoading(false);
      setNotes([]);
      setCompletedPeerCount(0);
      setTotalPeerCount(0);
      // Nothing to ask, so this query is answered the moment it arrives.
      setSettledQuery(query);
      return;
    }

    setResults((current) => {
      if (current.length === 0) return current;
      const matches = createThreadJumpMatcher(query);
      const retained = current.filter(matches);
      return retained.length === current.length ? current : retained;
    });
    setLoading(true);
    // Progress replaces `results` before this query settles. Left in place, the
    // last settled query would claim those rows if the operator typed it again.
    setSettledQuery("");
    setNotes([]);
    setCompletedPeerCount(0);
    setTotalPeerCount(0);
    const timer = setTimeout(() => {
      const dispatch = async (): Promise<void> => {
        await inFlightRef.current;
        if (generationRef.current !== generation) return;
        const pending = search(
          {
            query,
            limit: params.limit ?? FEDERATED_THREAD_SEARCH_LIMIT,
            ...(params.mentions ? { mentions: { primaryInstanceId } } : {}),
          },
          (progress) => {
            if (generationRef.current !== generation) {
              return;
            }
            setResults(progress.results);
            setNotes(progress.notes ?? []);
            setCompletedPeerCount(progress.completedPeerCount);
            setTotalPeerCount(progress.totalPeerCount);
            if (progress.complete) {
              setLoading(false);
              setSettledQuery(query);
            }
          },
        )
          .then((response) => {
            if (generationRef.current !== generation) {
              return;
            }
            setResults(response.results);
            setNotes(response.notes ?? []);
            setLoading(false);
            setSettledQuery(query);
          })
          .catch((error: unknown) => {
            if (generationRef.current !== generation) {
              return;
            }
            setResults([]);
            setNotes([error instanceof Error ? error.message : "Search is unavailable."]);
            setLoading(false);
            setSettledQuery(query);
          });
        inFlightRef.current = pending;
        await pending;
        if (inFlightRef.current === pending) inFlightRef.current = undefined;
      };
      void dispatch();
    }, FEDERATED_THREAD_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      if (generationRef.current === generation) {
        generationRef.current += 1;
      }
    };
  }, [available, params.limit, params.mentions, primaryInstanceId, query, search]);

  return {
    available,
    completedPeerCount,
    loading,
    notes,
    results,
    settledQuery,
    totalPeerCount,
  };
}
