import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ListThreadArtifactsResponse,
  ThreadArtifactDocument,
} from "@pwragent/shared/artifact-review";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { createLatestListLoader } from "./latest-list-loader";

export type ThreadArtifactsState = {
  artifacts: ThreadArtifactDocument[];
  /** The thread's first listing is still running. Later ones run silently. */
  loading: boolean;
  /** The newest listing failed. `artifacts` keeps the last good one. */
  error?: string;
  unavailableReason?: string;
  hasFeedbackRequest: boolean;
  /** Lists again, and returns the refresh's sequence number. */
  refresh: () => number;
  /** The newest `refresh` whose listing has settled. */
  settledRefresh: number;
};

type ListingState = {
  scopeKey?: string;
  artifacts: ThreadArtifactDocument[];
  loading: boolean;
  error?: string;
  unavailableReason?: string;
  settledRefresh: number;
};

const NO_ARTIFACTS: ThreadArtifactDocument[] = [];

/**
 * Loads discoverable artifacts for a thread (currently Antigravity brain
 * artifacts) and refreshes whenever the thread updates or the operator asks.
 */
export function useThreadArtifacts(params: {
  thread?: Pick<NavigationThreadSummary, "id" | "source" | "updatedAt" | "federation">;
  desktopApi?: Pick<DesktopApi, "listThreadArtifacts">;
  enabled?: boolean;
}): ThreadArtifactsState {
  const { thread, desktopApi } = params;
  const listThreadArtifacts = desktopApi?.listThreadArtifacts;
  const threadId = thread?.id;
  const backend = thread?.source;
  const updatedAt = thread?.updatedAt;
  const enabled = params.enabled ?? backend === "acp:antigravity";

  // Navigation rebuilds a thread's owner reference with its row, so the
  // request depends on the owner's value rather than on the object.
  const target = thread?.federation?.ref.target ?? readRendererFederationTarget();
  const targetScope = target?.scope;
  const targetInstanceId = target?.scope === "remote" ? target.instanceId : undefined;
  const scopeKey = enabled && backend && threadId
    ? `${targetInstanceId ?? "local"}:${backend}:${threadId}`
    : undefined;

  const refreshSequenceRef = useRef(0);
  const [refreshSequence, setRefreshSequence] = useState(0);
  const [state, setState] = useState<ListingState>({
    artifacts: NO_ARTIFACTS,
    loading: false,
    settledRefresh: 0,
  });

  const refresh = useCallback(() => {
    refreshSequenceRef.current += 1;
    setRefreshSequence(refreshSequenceRef.current);
    return refreshSequenceRef.current;
  }, []);

  const loader = useRef<ReturnType<typeof createLatestListLoader>>(undefined);
  useEffect(() => {
    if (!scopeKey || !backend || !threadId || !listThreadArtifacts) {
      setState((current) => ({
        artifacts: NO_ARTIFACTS,
        loading: false,
        settledRefresh: current.settledRefresh,
      }));
      return;
    }
    setState((current) => current.scopeKey === scopeKey ? current : {
      scopeKey,
      artifacts: NO_ARTIFACTS,
      loading: true,
      settledRefresh: current.settledRefresh,
    });
    const active = createLatestListLoader({
      list: async () => {
        // Read as the listing starts: it answers every refresh before it.
        const settledRefresh = refreshSequenceRef.current;
        let response: ListThreadArtifactsResponse;
        try {
          response = await listThreadArtifacts({
            thread: { backend, threadId },
            ...(targetScope === "remote" && targetInstanceId !== undefined
              ? { federationTarget: { scope: targetScope, instanceId: targetInstanceId } }
              : targetScope === "local" ? { federationTarget: { scope: targetScope } } : {}),
          });
        } catch (error) {
          response = {
            artifacts: [],
            error: error instanceof Error ? error.message : "Could not load thread artifacts.",
          };
        }
        return { response, settledRefresh };
      },
      onListed: (listing) => setState((current) => settleListing(current, scopeKey, listing)),
    });
    loader.current = active;
    return () => active.dispose();
  }, [backend, listThreadArtifacts, scopeKey, targetInstanceId, targetScope, threadId]);

  // After the loader's own effect, so a new scope's first request reaches its
  // new loader. It names every dependency of that effect for the same reason.
  useEffect(() => {
    if (scopeKey) {
      loader.current?.request();
    }
  }, [backend, listThreadArtifacts, refreshSequence, scopeKey, targetInstanceId, targetScope, threadId, updatedAt]);

  const shown = scopeKey !== undefined && state.scopeKey === scopeKey ? state : undefined;
  const artifacts = shown?.artifacts ?? NO_ARTIFACTS;
  const hasFeedbackRequest = useMemo(
    () => artifacts.some((artifact) => artifact.requestFeedback === true),
    [artifacts],
  );

  return {
    artifacts,
    loading: shown?.loading ?? false,
    error: shown?.error,
    unavailableReason: shown?.unavailableReason,
    hasFeedbackRequest,
    refresh,
    settledRefresh: state.settledRefresh,
  };
}

/** Folds one listing in, keeping identities so an unchanged one renders nothing. */
function settleListing(
  current: ListingState,
  scopeKey: string,
  { response, settledRefresh }: { response: ListThreadArtifactsResponse; settledRefresh: number },
): ListingState {
  const known = current.scopeKey === scopeKey ? current.artifacts : NO_ARTIFACTS;
  const listed = response.artifacts ?? NO_ARTIFACTS;
  // A failed listing says nothing about which artifacts exist.
  const artifacts = response.error !== undefined || JSON.stringify(known) === JSON.stringify(listed)
    ? known
    : listed;
  if (
    current.scopeKey === scopeKey
    && !current.loading
    && current.artifacts === artifacts
    && current.error === response.error
    && current.unavailableReason === response.unavailableReason
    && current.settledRefresh === settledRefresh
  ) {
    return current;
  }
  return {
    scopeKey,
    artifacts,
    loading: false,
    error: response.error,
    unavailableReason: response.unavailableReason,
    settledRefresh,
  };
}
