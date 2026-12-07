import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "./desktop-api";
import { createTranscriptReadCache } from "./transcript-prefetch";

const cache = createTranscriptReadCache<AppServerThreadActivityEntry["details"]>();

export function useTranscriptActivityDetails(params: {
  entry: AppServerThreadActivityEntry;
  expanded: boolean;
  desktopApi?: Pick<DesktopApi, "readThread">;
  instanceId?: string;
}) {
  const { entry, instanceId } = params;
  const ref = entry.detailsRef;
  const readThread = params.desktopApi?.readThread;
  const key = JSON.stringify([instanceId, entry.id, ref]);
  const current = useRef(params);
  current.current = params;
  const read = useMemo(() => {
    const { entry, instanceId } = current.current;
    const ref = entry.detailsRef;
    if (!ref || !readThread) return undefined;
    return () => cache.read(readThread, key, async () => {
      const response = await readThread({
        backend: ref.backend, threadId: ref.threadId,
        ...(instanceId ? { federationTarget: { scope: "remote", instanceId } as const } : {}),
        display: { resource: "activity", activity: { turnId: ref.turnId, entryId: entry.id,
          ...(ref.itemIds ? { itemIds: ref.itemIds } : {}),
        } },
        viewOnly: true,
      });
      const full = response.replay.entries.find((item) => item.type === "activity" && item.id === entry.id);
      if (full?.type !== "activity" || full.detailsRef) throw new Error("Activity details are no longer available. Reload the thread.");
      const expected = entry.details.filter((detail) => detail.command?.outputDeferred);
      if (expected.length) {
        const resolved = new Set(full.details.filter((detail) => detail.command?.output && !detail.command.outputDeferred)
          .map((detail) => detail.id));
        if (expected.some((detail) => !resolved.has(detail.id))) {
          throw new Error("Saved command output is unavailable. Reload the thread.");
        }
      }
      return full.details;
    });
    // The serialized ref includes the complete payload identity.
  }, [key, readThread]);
  const mounted = useRef(read);
  useEffect(() => {
    mounted.current = read;
    return () => { mounted.current = undefined; };
  }, [read]);
  const [state, setState] = useState<{ key: string; details?: typeof entry.details; error?: string }>();
  const load = useCallback(async () => {
    const base = current.current.entry;
    if (!base.detailsRef) return base;
    try {
      if (!read) throw new Error("Activity details are unavailable.");
      const details = await read();
      if (mounted.current === read) setState({ key, details });
      return { ...base, details, detailsRef: undefined };
    } catch (error) {
      if (mounted.current === read) setState({ key, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }, [key, read]);
  const needsRead = Boolean(params.expanded && ref && !(state?.key === key && state.details));
  useEffect(() => {
    if (needsRead) void load().catch(() => undefined);
  }, [needsRead, load]);
  const details = (state?.key === key ? state.details : undefined)
    ?? (params.expanded ? cache.peek(readThread, key) : undefined);
  return {
    entry: details ? { ...entry, details, detailsRef: undefined } : entry,
    error: !details && state?.key === key ? state.error : undefined,
    load,
    // Native references can point to megabytes of command output. Focus alone
    // should not resolve them while the activity stays collapsed.
    prefetch: ref && entry.details.some((detail) => detail.command?.outputDeferred) ? undefined : read,
  };
}
