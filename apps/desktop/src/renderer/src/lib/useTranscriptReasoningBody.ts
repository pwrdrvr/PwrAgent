import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hasInlineReasoningBodyText } from "@pwragent/shared/codex-protocol-items";
import type { AppServerThreadReasoningEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "./desktop-api";
import { createTranscriptReadCache } from "./transcript-prefetch";

type HydratedReasoningBody = {
  summary: string[];
  content: string[];
};

const bodies = createTranscriptReadCache<HydratedReasoningBody>();

type ReasoningBodyState = {
  key?: string;
  body?: HydratedReasoningBody;
  loading?: boolean;
  error?: string;
};

function mergeHydratedReasoningBody(
  entry: AppServerThreadReasoningEntry,
  body: HydratedReasoningBody,
): AppServerThreadReasoningEntry {
  const merged: AppServerThreadReasoningEntry = {
    ...entry,
    summary: body.summary,
    content: body.content,
  };
  delete merged.bodyDeferred;
  delete merged.bodyRef;
  return merged;
}

/**
 * A collapsed deferred reasoning row owns no body read. Expanding it fetches
 * its full `summary` and `content` arrays once per `(instanceId, bodyRef)` and
 * caches the hydrated body across re-renders and collapse/re-expand cycles.
 */
export function useTranscriptReasoningBody(params: {
  entry: AppServerThreadReasoningEntry;
  expanded: boolean;
  desktopApi?: Pick<DesktopApi, "readThread">;
  instanceId?: string;
}) {
  const ref = params.entry.bodyDeferred ? params.entry.bodyRef : undefined;
  const hasDeferredBody = Boolean(ref);
  const key = hasDeferredBody ? JSON.stringify([params.instanceId, ref]) : "";
  const current = useRef(params);
  current.current = params;
  const [state, setState] = useState<ReasoningBodyState>({ key });
  const nextToken = useRef(0);
  const pendingByKey = useRef(
    new Map<string, { token: number; promise: Promise<AppServerThreadReasoningEntry> }>(),
  );
  const loadedByKey = useRef(new Map<string, HydratedReasoningBody>());
  const latestTokenByKey = useRef(new Map<string, number>());
  const mountedKey = useRef<string | undefined>(key);
  mountedKey.current = key;

  useEffect(() => {
    mountedKey.current = key;
    return () => {
      mountedKey.current = undefined;
    };
  }, [key]);

  const readThread = params.desktopApi?.readThread;
  const prefetch = useMemo(() => {
    const { entry, instanceId } = current.current;
    const bodyRef = entry.bodyDeferred ? entry.bodyRef : undefined;
    if (!bodyRef || !readThread) return undefined;
    return () => bodies.read(readThread, key, async () => {
      const response = await readThread({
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
          item.type === "reasoning"
          && item.id === bodyRef.entryId
          && (!bodyRef.turnId || !item.turn?.id || item.turn.id === bodyRef.turnId),
      );
      if (!full || full.bodyDeferred || !hasInlineReasoningBodyText(full)) {
        throw new Error("Reasoning details are no longer available. Reload the thread.");
      }
      return {
        summary: full.summary,
        content: full.content,
      };
    });
  }, [key, readThread]);

  const load = useCallback(async (): Promise<AppServerThreadReasoningEntry> => {
    const { entry } = current.current;
    const bodyRef = entry.bodyDeferred ? entry.bodyRef : undefined;
    if (!bodyRef || !key) {
      return entry;
    }
    const cachedBody = loadedByKey.current.get(key);
    if (cachedBody) {
      if (mountedKey.current === key) {
        setState({ key, body: cachedBody });
      }
      return mergeHydratedReasoningBody(
        mountedKey.current === key ? current.current.entry : entry,
        cachedBody,
      );
    }
    const inFlight = pendingByKey.current.get(key);
    if (inFlight) {
      if (mountedKey.current === key) {
        setState({ key, loading: true });
      }
      return inFlight.promise;
    }
    const token = ++nextToken.current;
    latestTokenByKey.current.set(key, token);
    const promise = (async () => {
      await Promise.resolve();
      try {
        if (!prefetch) throw new Error("Reasoning details are unavailable.");
        const body = await prefetch();
        loadedByKey.current.set(key, body);
        if (mountedKey.current === key && latestTokenByKey.current.get(key) === token) {
          setState({ key, body });
        }
        // The base row owns status/timestamps/preview. The targeted read
        // supplies only summary/content bodies.
        return mergeHydratedReasoningBody(
          mountedKey.current === key ? current.current.entry : entry,
          body,
        );
      } catch (error) {
        if (mountedKey.current === key && latestTokenByKey.current.get(key) === token) {
          setState({
            key,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      } finally {
        if (pendingByKey.current.get(key)?.token === token) {
          pendingByKey.current.delete(key);
        }
      }
    })();
    pendingByKey.current.set(key, { token, promise });
    if (mountedKey.current === key) {
      setState({ key, loading: true });
    }
    return promise;
  }, [key, prefetch]);

  useEffect(() => {
    if (params.expanded && hasDeferredBody) {
      void load().catch(() => undefined);
    }
  }, [params.expanded, hasDeferredBody, load]);

  const activeState: ReasoningBodyState =
    hasDeferredBody && state.key === key ? state : {};
  const cachedBody = hasDeferredBody ? (activeState.body ?? loadedByKey.current.get(key) ?? (params.expanded ? bodies.peek(readThread, key) : undefined)) : undefined;
  const hasPending = hasDeferredBody && pendingByKey.current.has(key);
  const resolvedEntry = useMemo(
    () => (cachedBody ? mergeHydratedReasoningBody(params.entry, cachedBody) : params.entry),
    [cachedBody, params.entry],
  );

  return {
    loading: hasDeferredBody ? Boolean(hasPending && !cachedBody) : undefined,
    error: hasDeferredBody && !cachedBody && !hasPending ? activeState.error : undefined,
    entry: resolvedEntry,
    load,
    prefetch,
  };
}
