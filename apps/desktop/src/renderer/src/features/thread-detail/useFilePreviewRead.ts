import { useEffect, useMemo, useRef, useState } from "react";
import type { ReadMarkdownFileRequest } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";

export type FilePreviewLoadState =
  | { status: "idle" | "loading" }
  | {
    status: "loaded";
    content: string;
    /** Revision of the displayed content, never a pending or failed reload. */
    loadedRevision?: string;
    threadWorkspace?: boolean;
    visualizationSource?: "saved" | "current";
    /** The newest re-read failed, so this content may be out of date. */
    refreshError?: string;
  }
  | { status: "error"; error: string };

type LoadState = FilePreviewLoadState;

/**
 * Retain pending and successful reads; retry failures after transport changes.
 *
 * A document is its path, thread, owner and open sequence, compared by value:
 * callers may rebuild those objects on every render. A new `revision` of the
 * same document is read behind the loaded content, which stays until the
 * replacement arrives, so the viewer keeps its scroll position.
 */
export function useFilePreviewRead(
  reader: DesktopApi["readMarkdownFile"],
  path: string | undefined,
  thread: ReadMarkdownFileRequest["thread"],
  federationTarget?: ReadMarkdownFileRequest["federationTarget"],
  openSequence?: number,
  revision?: string,
): LoadState {
  const backend = thread?.backend;
  const threadId = thread?.threadId;
  const targetScope = federationTarget?.scope;
  const targetInstanceId = federationTarget?.scope === "remote" ? federationTarget.instanceId : undefined;
  const document = useMemo(() => ({
    openSequence,
    request: path === undefined ? undefined : {
      path,
      ...(backend !== undefined && threadId !== undefined ? { thread: { backend, threadId } } : {}),
      ...(targetScope === "remote" && targetInstanceId !== undefined
        ? { federationTarget: { scope: targetScope, instanceId: targetInstanceId } }
        : targetScope === "local" ? { federationTarget: { scope: targetScope } } : {}),
    } satisfies ReadMarkdownFileRequest,
  }), [path, backend, threadId, targetScope, targetInstanceId, openSequence]);
  const source = useMemo(() => ({ document, revision }), [document, revision]);
  const readRef = useRef<{
    source: typeof source;
    reader: NonNullable<DesktopApi["readMarkdownFile"]>;
    retryOnError: boolean;
    result: Promise<LoadState>;
  } | undefined>(undefined);
  const [result, setResult] = useState<{ document: typeof document; state: LoadState }>();

  useEffect(() => {
    let cancelled = false;
    let read = readRef.current;
    const request = source.document.request;
    if (read?.source === source && read.reader !== reader) {
      read.retryOnError = true;
    }
    if (read?.source !== source) {
      readRef.current = undefined;
      if (!request || !reader) {
        publish(request
          ? { status: "error", error: "File preview is unavailable." }
          : { status: "idle" });
        return;
      }
      // Retain the promise as well as its result: replacing or temporarily
      // removing the API must neither cancel an admitted read nor repeat it.
      read = startRead(reader, request);
    }
    void settleRead(read);
    return () => {
      cancelled = true;
    };

    function publish(state: LoadState) {
      setResult((current) => {
        const shown = current?.document === source.document ? current.state : undefined;
        const next = shown ? nextShownState(shown, state) : state;
        return current && next === shown ? current : { document: source.document, state: next };
      });
    }

    function startRead(
      activeReader: NonNullable<DesktopApi["readMarkdownFile"]>,
      activeRequest: ReadMarkdownFileRequest,
    ) {
      publish({ status: "loading" });
      const nextRead = {
        source,
        reader: activeReader,
        retryOnError: false,
        result: readFile(activeReader, activeRequest, source.revision),
      };
      readRef.current = nextRead;
      return nextRead;
    }

    async function settleRead(currentRead: NonNullable<typeof readRef.current>) {
      let state = await currentRead.result;
      if (cancelled) return;
      // A disconnect can reject the old RPC after the reader has already
      // recovered. Admit one replacement for that transport change, even
      // if the restored reader is the same function. Its own failure waits
      // for another transport change rather than starting a retry loop.
      if (state.status === "error" && currentRead.retryOnError && reader && request) {
        state = await startRead(reader, request).result;
        if (cancelled) return;
      }
      publish(state);
    }
  }, [reader, source]);

  // A new selection renders before its effect. Never expose the old file
  // under the new path, kind, thread or owner, or after an explicit reopen.
  return result?.document === document ? result.state : { status: path ? "loading" : "idle" };
}

/** Loaded content outlives a re-read of its document, and a failed one. */
export function nextShownState(shown: LoadState, next: LoadState): LoadState {
  if (shown.status !== "loaded") {
    return next;
  }
  if (next.status === "error") {
    return shown.refreshError === next.error ? shown : { ...shown, refreshError: next.error };
  }
  if (next.status === "loaded") {
    return shown.content === next.content
      && shown.loadedRevision === next.loadedRevision
      && shown.visualizationSource === next.visualizationSource
      && shown.threadWorkspace === next.threadWorkspace
      && shown.refreshError === undefined
      ? shown
      : next;
  }
  return shown;
}

async function readFile(
  reader: NonNullable<DesktopApi["readMarkdownFile"]>,
  request: ReadMarkdownFileRequest,
  revision?: string,
): Promise<LoadState> {
  try {
    const response = await reader(request);
    return response.error || response.content === undefined
      ? { status: "error", error: response.error ?? "File could not be read." }
      : {
        status: "loaded",
        content: response.content,
        visualizationSource: response.visualizationSource,
        ...(revision !== undefined ? { loadedRevision: revision } : {}),
        ...(response.threadWorkspace ? { threadWorkspace: true } : {}),
      };
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : "File could not be read." };
  }
}
