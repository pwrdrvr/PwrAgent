import { useCallback, useEffect, useRef, useState } from "react";
import type { AppServerThreadReasoningEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "./desktop-api";

type ReasoningBodyState = {
  key?: string;
  entry?: AppServerThreadReasoningEntry;
  loading?: boolean;
  error?: string;
};

/**
 * A collapsed deferred reasoning row owns no body read. Expanding it fetches
 * its full `summary` and `content` arrays once per `(instanceId, bodyRef)` and
 * caches the hydrated entry across re-renders and collapse/re-expand cycles.
 */
export function useTranscriptReasoningBody(params: {
  entry: AppServerThreadReasoningEntry;
  expanded: boolean;
  desktopApi?: Pick<DesktopApi, "readThread">;
  instanceId?: string;
}) {
  const ref = params.entry.bodyDeferred ? params.entry.bodyRef : undefined;
  const hasDeferredBody = Boolean(ref);
  const key = JSON.stringify([params.instanceId, ref]);
  const current = useRef(params);
  current.current = params;
  const [state, setState] = useState<ReasoningBodyState>({ key });
  const pending = useRef<{ key: string; promise: Promise<AppServerThreadReasoningEntry> } | undefined>(undefined);
  const loaded = useRef<{ key: string; entry: AppServerThreadReasoningEntry } | undefined>(undefined);
  const mountedKey = useRef<string | undefined>(key);
  mountedKey.current = key;
  useEffect(() => {
    mountedKey.current = key;
    return () => {
      mountedKey.current = undefined;
    };
  }, [key]);

  const load = useCallback(async (): Promise<AppServerThreadReasoningEntry> => {
    const { entry, desktopApi, instanceId } = current.current;
    const bodyRef = entry.bodyDeferred ? entry.bodyRef : undefined;
    if (!bodyRef) {
      return entry;
    }
    if (loaded.current?.key === key) {
      return loaded.current.entry;
    }
    if (pending.current?.key === key) {
      return pending.current.promise;
    }
    setState({ key, loading: true });
    const promise = (async () => {
      await Promise.resolve();
      try {
        if (!desktopApi?.readThread) {
          throw new Error("Reasoning details are unavailable.");
        }
        const response = await desktopApi.readThread({
          backend: bodyRef.backend,
          threadId: bodyRef.threadId,
          ...(instanceId ? { federationTarget: { scope: "remote", instanceId } as const } : {}),
          display: {
            resource: "reasoning",
            reasoning: {
              ...(bodyRef.turnId ? { turnId: bodyRef.turnId } : {}),
              entryId: bodyRef.entryId,
            },
          },
          viewOnly: true,
        });
        const full = response.replay.entries.find(
          (item): item is AppServerThreadReasoningEntry =>
            item.type === "reasoning" && item.id === entry.id,
        );
        if (!full || full.bodyDeferred) {
          throw new Error("Reasoning details are no longer available. Reload the thread.");
        }
        // The base row owns presentation status/timestamps. The targeted read
        // supplies only the full reasoning body arrays.
        const resolved: AppServerThreadReasoningEntry = {
          ...entry,
          summary: full.summary,
          content: full.content,
          bodyDeferred: undefined,
          bodyRef: undefined,
        };
        if (mountedKey.current === key) {
          loaded.current = { key, entry: resolved };
          setState({ key, entry: resolved });
        }
        return resolved;
      } catch (error) {
        if (mountedKey.current === key) {
          setState({
            key,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      } finally {
        if (pending.current?.key === key) {
          pending.current = undefined;
        }
      }
    })();
    pending.current = { key, promise };
    return promise;
  }, [key]);

  useEffect(() => {
    if (params.expanded && hasDeferredBody) {
      void load().catch(() => undefined);
    }
  }, [params.expanded, hasDeferredBody, load]);

  const activeState: ReasoningBodyState = state.key === key ? state : {};
  return {
    loading: activeState.loading,
    error: activeState.error,
    entry: activeState.entry ?? params.entry,
    load,
  };
}
