import { useCallback, useEffect, useMemo, useState } from "react";
import type { ThreadArtifactDocument } from "@pwragent/shared/artifact-review";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";

export type ThreadArtifactsState = {
  artifacts: ThreadArtifactDocument[];
  loading: boolean;
  error?: string;
  unavailableReason?: string;
  hasFeedbackRequest: boolean;
  refresh: () => void;
};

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

  const federationTarget: FederationTarget | undefined = useMemo(
    () => thread?.federation?.ref.target ?? readRendererFederationTarget(),
    [thread?.federation?.ref.target],
  );

  const [refreshTick, setRefreshTick] = useState(0);
  const [state, setState] = useState<{
    scopeKey?: string;
    artifacts: ThreadArtifactDocument[];
    loading: boolean;
    error?: string;
    unavailableReason?: string;
  }>({
    artifacts: [],
    loading: false,
  });

  const scopeKey = enabled && backend && threadId ? `${backend}:${threadId}` : undefined;

  const refresh = useCallback(() => {
    setRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    if (!scopeKey || !backend || !threadId || !listThreadArtifacts) {
      setState({ artifacts: [], loading: false });
      return;
    }

    let cancelled = false;
    setState((current) => ({
      scopeKey,
      artifacts: current.scopeKey === scopeKey ? current.artifacts : [],
      loading: true,
      error: undefined,
      unavailableReason: current.scopeKey === scopeKey ? current.unavailableReason : undefined,
    }));

    void listThreadArtifacts({
      thread: { backend, threadId },
      ...(federationTarget ? { federationTarget } : {}),
    }).then(
      (response) => {
        if (cancelled) {
          return;
        }
        setState({
          scopeKey,
          artifacts: response.artifacts ?? [],
          loading: false,
          error: response.error,
          unavailableReason: response.unavailableReason,
        });
      },
      (error: unknown) => {
        if (cancelled) {
          return;
        }
        setState((current) => ({
          scopeKey,
          artifacts: current.scopeKey === scopeKey ? current.artifacts : [],
          loading: false,
          error: error instanceof Error ? error.message : "Could not load thread artifacts.",
        }));
      },
    );

    return () => {
      cancelled = true;
    };
  }, [backend, federationTarget, listThreadArtifacts, refreshTick, scopeKey, threadId, updatedAt]);

  const artifacts = state.scopeKey === scopeKey ? state.artifacts : [];
  const hasFeedbackRequest = useMemo(
    () => artifacts.some((artifact) => artifact.requestFeedback === true),
    [artifacts],
  );

  return {
    artifacts,
    loading: state.scopeKey === scopeKey ? state.loading : false,
    error: state.scopeKey === scopeKey ? state.error : undefined,
    unavailableReason: state.scopeKey === scopeKey ? state.unavailableReason : undefined,
    hasFeedbackRequest,
    refresh,
  };
}
