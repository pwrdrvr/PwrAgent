import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FactoryDeliveryLoopCommand,
  FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";

export type FactoryDeliveryLoopCommandOutcome =
  | { ok: true; snapshot: FactoryDeliveryLoopSnapshot }
  | { ok: false; error: string };

const DELIVERY_LOOP_IPC_CONCURRENCY = 2;

export function useFactoryDeliveryLoops(options: {
  command?: (request: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopSnapshot>;
  projectKeys: readonly string[];
  linearTeamByProject?: Readonly<Record<string, string | undefined>>;
  refreshNonce: number;
  refreshOnSync?: boolean;
  watchProjectKey?: string;
  onReadSuccess?: (projectKey: string, observedAt: number) => void;
  onReadFailure?: (projectKey: string, error: string) => void;
}): {
  snapshotsByProject: Readonly<Record<string, FactoryDeliveryLoopSnapshot | undefined>>;
  snapshots: FactoryDeliveryLoopSnapshot[];
  busy: boolean;
  error?: string;
  runCommand: (cmd: FactoryDeliveryLoopCommand) => Promise<boolean>;
  runCommandResult: (cmd: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopCommandOutcome>;
} {
  const {
    command,
    projectKeys,
    linearTeamByProject,
    refreshNonce,
    refreshOnSync,
    onReadSuccess,
    onReadFailure,
  } = options;
  const [snapshotsByProject, setSnapshotsByProject] = useState<
    Record<string, FactoryDeliveryLoopSnapshot | undefined>
  >({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const fetchedSignatureByKeyRef = useRef<Map<string, string>>(new Map());
  const projectSeqRef = useRef<Map<string, number>>(new Map());
  const inFlightCommandsRef = useRef(0);
  const sessionRef = useRef(0);
  const linearTeamByProjectRef = useRef(linearTeamByProject);
  linearTeamByProjectRef.current = linearTeamByProject;
  const onReadSuccessRef = useRef(onReadSuccess);
  onReadSuccessRef.current = onReadSuccess;
  const onReadFailureRef = useRef(onReadFailure);
  onReadFailureRef.current = onReadFailure;

  const nextProjectSeq = useCallback((projectKey: string): number => {
    const next = (projectSeqRef.current.get(projectKey) ?? 0) + 1;
    projectSeqRef.current.set(projectKey, next);
    return next;
  }, []);

  const projectKeysSignature = projectKeys.join("\0");
  const stableProjectKeys = useMemo(
    () => (projectKeysSignature ? projectKeysSignature.split("\0") : []),
    [projectKeysSignature],
  );
  const teamSignature = useMemo(
    () => stableProjectKeys.map((key) => `${key}=${linearTeamByProject?.[key] ?? ""}`).join("\0"),
    [linearTeamByProject, stableProjectKeys],
  );

  useEffect(() => {
    fetchedSignatureByKeyRef.current.clear();
  }, [command]);

  useEffect(() => {
    if (!command || stableProjectKeys.length === 0) {
      fetchedSignatureByKeyRef.current.clear();
      for (const key of projectSeqRef.current.keys()) {
        nextProjectSeq(key);
      }
      setSnapshotsByProject({});
      setError(undefined);
      return;
    }
    const activeSet = new Set(stableProjectKeys);
    for (const cachedKey of fetchedSignatureByKeyRef.current.keys()) {
      if (!activeSet.has(cachedKey)) {
        fetchedSignatureByKeyRef.current.delete(cachedKey);
        nextProjectSeq(cachedKey);
      }
    }
    setSnapshotsByProject((prev) => {
      let pruned = false;
      for (const key of Object.keys(prev)) {
        if (!activeSet.has(key)) {
          pruned = true;
          break;
        }
      }
      if (!pruned) return prev;
      const next: Record<string, FactoryDeliveryLoopSnapshot | undefined> = {};
      for (const key of stableProjectKeys) {
        if (prev[key] !== undefined) next[key] = prev[key];
      }
      return next;
    });
    const pending: Array<{ projectKey: string; linearTeamKey?: string; signature: string; seq: number }> = [];
    for (const projectKey of stableProjectKeys) {
      const linearTeamKey = linearTeamByProjectRef.current?.[projectKey];
      const signature = `${refreshNonce}:${refreshOnSync ? "sync" : "cache"}:${linearTeamKey ?? ""}`;
      if (fetchedSignatureByKeyRef.current.get(projectKey) === signature) continue;
      fetchedSignatureByKeyRef.current.set(projectKey, signature);
      pending.push({ projectKey, linearTeamKey, signature, seq: nextProjectSeq(projectKey) });
    }
    if (pending.length === 0) return;

    const session = ++sessionRef.current;
    let active = true;
    let cursor = 0;
    const committedKeys = new Set<string>();
    const concurrency = Math.min(DELIVERY_LOOP_IPC_CONCURRENCY, pending.length);

    const worker = async () => {
      while (active && cursor < pending.length) {
        const entry = pending[cursor++]!;
        try {
          const result = await command({
            action: "snapshot",
            projectKey: entry.projectKey,
            ...(entry.linearTeamKey ? { linearTeamKey: entry.linearTeamKey } : {}),
            ...(refreshOnSync ? { refresh: true } : {}),
          });
          if (!active || sessionRef.current !== session) return;
          if (projectSeqRef.current.get(entry.projectKey) !== entry.seq) {
            committedKeys.add(entry.projectKey);
            continue;
          }
          committedKeys.add(entry.projectKey);
          setSnapshotsByProject((prev) => ({ ...prev, [entry.projectKey]: result }));
          setError(undefined);
          onReadSuccessRef.current?.(entry.projectKey, result.lastTick?.evaluatedAt ?? Date.now());
        } catch (cause) {
          if (fetchedSignatureByKeyRef.current.get(entry.projectKey) === entry.signature) {
            fetchedSignatureByKeyRef.current.delete(entry.projectKey);
          }
          if (active && sessionRef.current === session && projectSeqRef.current.get(entry.projectKey) === entry.seq) {
            const message = cause instanceof Error ? cause.message : "Could not read delivery loop.";
            onReadFailureRef.current?.(entry.projectKey, message);
          }
        }
      }
    };

    void Promise.all(Array.from({ length: concurrency }, worker));
    // The ref holds one Map for the hook's lifetime; the cleanup edits that same Map.
    const fetchedSignatures = fetchedSignatureByKeyRef.current;
    return () => {
      active = false;
      for (const entry of pending) {
        if (
          !committedKeys.has(entry.projectKey)
          && fetchedSignatures.get(entry.projectKey) === entry.signature
        ) {
          fetchedSignatures.delete(entry.projectKey);
        }
      }
    };
  }, [command, nextProjectSeq, refreshNonce, refreshOnSync, stableProjectKeys, teamSignature]);

  const runCommandResult = useCallback(async (cmd: FactoryDeliveryLoopCommand): Promise<FactoryDeliveryLoopCommandOutcome> => {
    if (!command || !cmd.projectKey) {
      return { ok: false, error: "Delivery loop is not available for this project." };
    }
    const requestedKey = cmd.projectKey;
    const seq = nextProjectSeq(requestedKey);
    inFlightCommandsRef.current += 1;
    setBusy(true);
    setError(undefined);
    try {
      let next = await command(cmd);
      if (
        refreshOnSync
        && (cmd.action === "set_trackers" || cmd.action === "set_linear_team" || cmd.action === "set_linear_scope")
      ) {
        const refreshTeamKey = cmd.action === "set_linear_team"
          ? cmd.linearTeamKey
          : linearTeamByProjectRef.current?.[requestedKey];
        try {
          next = await command({
            action: "snapshot",
            projectKey: requestedKey,
            ...(refreshTeamKey ? { linearTeamKey: refreshTeamKey } : {}),
            refresh: true,
          });
        } catch {
          // Keep the saved tracker configuration snapshot if read-only refresh fails.
        }
      }
      if (projectSeqRef.current.get(requestedKey) === seq) {
        setSnapshotsByProject((prev) => ({ ...prev, [requestedKey]: next }));
      }
      return { ok: true, snapshot: next };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not update delivery loop.";
      if (projectSeqRef.current.get(requestedKey) === seq) {
        setError(message);
      }
      return { ok: false, error: message };
    } finally {
      inFlightCommandsRef.current = Math.max(0, inFlightCommandsRef.current - 1);
      if (inFlightCommandsRef.current === 0) {
        setBusy(false);
      }
    }
  }, [command, nextProjectSeq, refreshOnSync]);

  const watchProjectKey = options.watchProjectKey;
  const watchLive = Boolean(
    watchProjectKey && snapshotsByProject[watchProjectKey]?.config.enrolled
    && snapshotsByProject[watchProjectKey]?.config.mode === "live",
  );
  useEffect(() => {
    if (!command || !watchProjectKey || !watchLive) return;
    let active = true;
    let refreshing = false;
    const timer = window.setInterval(() => {
      if (document.hidden || refreshing || inFlightCommandsRef.current > 0) return;
      const seq = projectSeqRef.current.get(watchProjectKey);
      refreshing = true;
      void command({ action: "snapshot", projectKey: watchProjectKey, cached: true })
        .then((snapshot) => {
          if (!active || projectSeqRef.current.get(watchProjectKey) !== seq) return;
          setSnapshotsByProject((previous) => {
            const last = previous[watchProjectKey];
            if (last?.lastTick?.evaluatedAt === snapshot.lastTick?.evaluatedAt
              && last?.lastTick?.blockedBy?.check === snapshot.lastTick?.blockedBy?.check
              && last?.config.updatedAt === snapshot.config.updatedAt) return previous;
            return { ...previous, [watchProjectKey]: { ...last, ...snapshot } };
          });
        }, () => undefined)
        .finally(() => { refreshing = false; });
    }, 4_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [command, watchLive, watchProjectKey]);

  const runCommand = useCallback(async (cmd: FactoryDeliveryLoopCommand): Promise<boolean> => {
    const result = await runCommandResult(cmd);
    return result.ok;
  }, [runCommandResult]);

  const snapshots = useMemo(() => {
    const list: FactoryDeliveryLoopSnapshot[] = [];
    for (const projectKey of stableProjectKeys) {
      const snap = snapshotsByProject[projectKey];
      if (snap && snap.projectKey === projectKey) list.push(snap);
    }
    return list;
  }, [snapshotsByProject, stableProjectKeys]);

  return { snapshotsByProject, snapshots, busy, error, runCommand, runCommandResult };
}
