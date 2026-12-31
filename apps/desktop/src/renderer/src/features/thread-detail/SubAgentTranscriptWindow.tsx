import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadMessage,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationInstanceId, FederationTarget } from "@pwragent/shared/contracts/federation";
import { CloseIcon } from "../../icons";
import { formatBackendLabel } from "../../lib/backend-label";
import { useDesktopApi } from "../../lib/desktop-api";
import { THREAD_HISTORY_PAGE_LIMIT } from "../../lib/thread-history-limits";
import { failedTranscriptRead, type FailedTranscriptRead } from "../../lib/transcript-read-failure";
import { TranscriptList } from "./TranscriptList";
import { BrandLockup } from "../chrome/BrandLockup";
import { WindowControls } from "../chrome/WindowControls";

const LIVE_TRANSCRIPT_REFRESH_MS = 2_000;

type SubAgentTranscriptTarget = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: string;
  title: string;
};

type LoadState = {
  error?: string | FailedTranscriptRead;
  loading: boolean;
  loadingMore: boolean;
  response?: AppServerReadThreadResponse;
};

/**
 * An inspection-only transcript window for delegated agents.
 *
 * It intentionally owns no composer, normal thread navigation, or mutation
 * controls. Native Codex child ids are readable via `thread/read`, even when
 * they do not appear in PwrAgent's durable thread navigation snapshot.
 */
export function SubAgentTranscriptWindow() {
  const desktopApi = useDesktopApi();
  const target = useMemo(() => subAgentTranscriptTargetFromHash(), []);
  const targetKey = target
    ? `${target.federationTarget?.scope === "remote"
      ? target.federationTarget.instanceId
      : "local"}:${target.backend}:${target.threadId}`
    : undefined;
  const [state, setState] = useState<LoadState>({
    loading: Boolean(target),
    loadingMore: false,
  });
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const refreshQueuedActivityRef = useRef(false);
  const loadedOlderRef = useRef(false);

  const refresh = useCallback(async (countsAsActivity = true): Promise<void> => {
    const reader = desktopApi?.readThread;
    if (!target || !reader) {
      setState((current) => ({
        ...current,
        error: target
          ? "The desktop bridge is unavailable."
          : "This sub-agent transcript address is invalid.",
        loading: false,
      }));
      return;
    }
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      refreshQueuedActivityRef.current ||= countsAsActivity;
      return;
    }

    refreshInFlightRef.current = true;
    do {
      refreshQueuedRef.current = false;
      refreshQueuedActivityRef.current = false;
      try {
        const response = await reader({
          backend: target.backend,
          ...(target.federationTarget
            ? { federationTarget: target.federationTarget }
            : {}),
          threadId: target.threadId,
          limit: THREAD_HISTORY_PAGE_LIMIT,
          viewOnly: true,
          ...(countsAsActivity ? {} : { countsAsActivity: false }),
        });
        setState((current) => ({
          error: undefined,
          loading: false,
          loadingMore: current.loadingMore,
          response: mergeLatestTranscriptResponse({
            current: current.response,
            fresh: response,
            preserveOlderPages: loadedOlderRef.current,
          }),
        }));
      } catch (error) {
        setState((current) => ({
          ...current,
          error: failedTranscriptRead(error, "latest", target.federationTarget?.scope === "remote"),
          loading: false,
        }));
      }
      countsAsActivity = refreshQueuedActivityRef.current;
    } while (refreshQueuedRef.current);
    refreshInFlightRef.current = false;
  }, [desktopApi?.readThread, target]);

  useEffect(() => {
    loadedOlderRef.current = false;
    setState({ loading: Boolean(target), loadingMore: false });
    void refresh();
  }, [refresh, target]);

  const loadOlder = useCallback(async (): Promise<void> => {
    const reader = desktopApi?.readThread;
    const cursor = state.response?.replay.pagination.previousCursor;
    if (!target || !reader || !cursor || state.loadingMore) {
      return;
    }

    setState((current) => ({ ...current, error: undefined, loadingMore: true }));
    try {
      const olderResponse = await reader({
        backend: target.backend,
        ...(target.federationTarget
          ? { federationTarget: target.federationTarget }
          : {}),
        threadId: target.threadId,
        before: cursor,
        limit: THREAD_HISTORY_PAGE_LIMIT,
        viewOnly: true,
      });
      loadedOlderRef.current = true;
      setState((current) => ({
        error: undefined,
        loading: false,
        loadingMore: false,
        response: mergeOlderTranscriptResponse({
          current: current.response,
          older: olderResponse,
        }),
      }));
    } catch (error) {
      setState((current) => ({
        ...current,
        error: failedTranscriptRead(error, "older", target.federationTarget?.scope === "remote"),
        loadingMore: false,
      }));
    }
  }, [desktopApi?.readThread, state.loadingMore, state.response?.replay.pagination.previousCursor, target]);

  const threadStatus = state.response?.threadStatus ?? state.response?.replay.threadStatus;
  const failure = typeof state.error === "object" ? state.error : undefined;
  // An Antigravity snapshot starts a separate provider process. Only refresh on demand.
  const snapshot = target?.backend === "acp:antigravity";
  const isLive = !snapshot && threadStatus === "active" && (!failure || failure.action === "latest");
  const retry = failure?.action && !state.loadingMore ? async () => {
    if (failure.action === "older") return loadOlder();
    if (failure.action === "restart") loadedOlderRef.current = false;
    setState(current => ({ ...current, error: undefined, loading: true }));
    await refresh();
  } : undefined;

  useEffect(() => {
    if (!isLive) {
      return undefined;
    }
    const interval = window.setInterval(() => {
      void refresh(false);
    }, LIVE_TRANSCRIPT_REFRESH_MS);
    return () => {
      window.clearInterval(interval);
    };
  }, [isLive, refresh]);

  useEffect(() => {
    if (target) {
      document.title = `Sub-agent transcript — ${target.title}`;
    }
  }, [target]);

  const entries = state.response?.replay.entries ?? [];

  return (
    <div className="subagent-transcript-window">
      <div className="activity-screen">
        <header className="activity-titlebar">
          <BrandLockup variant="activity-titlebar" />
          <div className="activity-titlebar__breadcrumb" aria-label="Sub-agents > Transcript">
            <span className="activity-titlebar__eyebrow">Sub-agents</span>
            <span aria-hidden="true" className="activity-titlebar__separator">›</span>
            <span className="activity-titlebar__current">Transcript</span>
          </div>
          <div className="activity-titlebar__spacer" />
          <WindowControls />
        </header>

        <main className="subagent-transcript-window__content">
          <header className="subagent-transcript-window__header">
            <div className="subagent-transcript-window__identity">
              <h1>{target?.title ?? "Sub-agent transcript"}</h1>
              {target ? (
                <p>
                  <span>{formatBackendLabel(target.backend)}</span>
                  <code>{target.threadId}</code>
                </p>
              ) : null}
            </div>
            <div className="subagent-transcript-window__actions">
              {isLive ? <span className="subagent-transcript-window__live">Live</span> : null}
              {snapshot && threadStatus === "active" ? <span>Snapshot · still running</span> : null}
              {snapshot && state.response && !failure ? (
                <button
                  className="button button--ghost"
                  type="button"
                  disabled={state.loading || state.loadingMore}
                  onClick={() => {
                    loadedOlderRef.current = false;
                    setState(current => ({ ...current, loading: true }));
                    void refresh();
                  }}
                >
                  Refresh
                </button>
              ) : null}
              <button
                type="button"
                className="subagent-transcript-window__close"
                aria-label="Close window"
                title="Close"
                onClick={() => window.close()}
              >
                <CloseIcon size={18} aria-hidden="true" />
              </button>
            </div>
          </header>

          <TranscriptList
            inspectionOnly
            desktopApi={desktopApi}
            entries={entries}
            error={failure ? { ...failure, retry } : state.error}
            loading={state.loading}
            loadingMore={state.loadingMore}
            pagination={state.response?.replay.pagination}
            parentThreadId={target?.threadId}
            parentThreadBackend={target?.backend}
            threadId={targetKey}
            threadLinkSource={
              target?.federationTarget?.scope === "remote"
                ? {
                    backend: target.backend,
                    instanceId: target.federationTarget.instanceId,
                  }
                : undefined
            }
            onLoadOlder={loadOlder}
          />
        </main>
      </div>
    </div>
  );
}

function mergeById<T extends { id: string }>(
  first: T[],
  second: T[],
): T[] {
  const merged = new Map<string, T>();
  for (const item of [...first, ...second]) {
    merged.set(item.id, item);
  }
  return [...merged.values()];
}

function mergeLatestTranscriptResponse(params: {
  current?: AppServerReadThreadResponse;
  fresh: AppServerReadThreadResponse;
  preserveOlderPages: boolean;
}): AppServerReadThreadResponse {
  if (!params.current || !params.preserveOlderPages) {
    return params.fresh;
  }

  return {
    ...params.fresh,
    replay: {
      ...params.fresh.replay,
      entries: mergeById<AppServerThreadEntry>(
        params.current.replay.entries,
        params.fresh.replay.entries,
      ),
      messages: mergeById<AppServerThreadMessage>(
        params.current.replay.messages,
        params.fresh.replay.messages,
      ),
      pagination: params.current.replay.pagination,
    },
  };
}

function mergeOlderTranscriptResponse(params: {
  current?: AppServerReadThreadResponse;
  older: AppServerReadThreadResponse;
}): AppServerReadThreadResponse {
  if (!params.current) {
    return params.older;
  }

  return {
    ...params.current,
    fetchedAt: params.older.fetchedAt,
    ...(params.older.threadStatus ? { threadStatus: params.older.threadStatus } : {}),
    replay: {
      ...params.current.replay,
      entries: mergeById<AppServerThreadEntry>(
        params.older.replay.entries,
        params.current.replay.entries,
      ),
      messages: mergeById<AppServerThreadMessage>(
        params.older.replay.messages,
        params.current.replay.messages,
      ),
      pagination: params.older.replay.pagination,
    },
  };
}

function subAgentTranscriptTargetFromHash(): SubAgentTranscriptTarget | undefined {
  const hash = window.location.hash.replace(/^#/, "");
  const [kind, backendPart, threadIdPart, titlePart, instanceIdPart] =
    hash.split("/");
  if (
    kind !== "sub-agent" ||
    !backendPart ||
    !threadIdPart ||
    !titlePart
  ) {
    return undefined;
  }

  try {
    const backend = decodeURIComponent(backendPart);
    const threadId = decodeURIComponent(threadIdPart).trim();
    const title = decodeURIComponent(titlePart).trim();
    const instanceId = instanceIdPart
      ? decodeURIComponent(instanceIdPart).trim()
      : "";
    if (!isAppServerBackendKind(backend) || !threadId || !title) {
      return undefined;
    }
    return {
      backend,
      ...(instanceId
        ? {
            federationTarget: {
              scope: "remote" as const,
              instanceId: instanceId as FederationInstanceId,
            },
          }
        : {}),
      threadId,
      title,
    };
  } catch {
    return undefined;
  }
}
