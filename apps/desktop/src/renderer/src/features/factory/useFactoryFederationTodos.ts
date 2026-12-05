import { useEffect, useMemo, useRef, useState } from "react";
import { formatFederationPeerDisplayLabel } from "@pwragent/shared/contracts/federation";
import {
  collectCanonicalRepositoryKeys,
  normalizeCanonicalRepositoryKey,
  sharesCanonicalRepository,
  todoProjectCanonicalRepositoryKeys,
} from "@pwragent/shared/factory-federation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import type { DesktopApi } from "../../lib/desktop-api";
import type { FactoryRow } from "./factory-board";
import {
  createEmptyFederatedTodoSnapshotState,
  filterProjectDecisionTodos,
  reconcileFederatedTodoSnapshot,
  type BacklogStartHostOption,
  type FederatedTodoSnapshotState,
} from "./factory-federation-todos";
import { projectRecentHandoffs, type FactoryHandoff } from "./factory-handoffs";
import type { SharedFactoryTodos } from "./FactoryDecisionInbox";
import { formatFactoryError } from "./prepare-for-merge";

interface PeerHealthEntry {
  id: string;
  label: string;
  connected: boolean;
  canListProjects: boolean;
}

interface FederationPeerDirectory {
  localInstanceId?: string;
  localMachineLabel?: string;
  peers: readonly PeerHealthEntry[];
  statusMap: ReadonlyMap<string, { label: string; connected: boolean }>;
}

const EMPTY_DIRECTORY: FederationPeerDirectory = {
  peers: [],
  statusMap: new Map(),
};

export interface FactoryFederationTodosState {
  projectRepositoryKeys: readonly string[];
  projectTodos: readonly ThreadTodo[];
  sharedTodos: SharedFactoryTodos;
  openDecisionCount: number;
  preparedPrUrls: ReadonlySet<string>;
  localInstanceId?: string;
  localMachineLabel?: string;
  startHostOptions: readonly BacklogStartHostOption[];
}

export function useFactoryFederationTodos(params: {
  api: DesktopApi | undefined;
  project: FactoryProjectOption | undefined;
  boardRepositoryKey?: string;
  handoffs: readonly FactoryHandoff[];
  rows: readonly FactoryRow[];
  worktreeFolderRevision: number;
}): FactoryFederationTodosState {
  const { api, boardRepositoryKey, handoffs, project, rows, worktreeFolderRevision } = params;
  const projectKey = project?.key;
  const listThreadTodos = api?.listThreadTodos;
  const onThreadTodosChanged = api?.onThreadTodosChanged;
  const readFederationHealth = api?.readFederationHealth;
  const listThreadTodoProjects = api?.listThreadTodoProjects;

  const projectRepositoryKeys = useMemo(() => {
    const keys = collectCanonicalRepositoryKeys({
      repositoryKey: project?.repositoryKey,
      repositoryKeys: project?.repositoryKeys,
      origin: project?.origin,
    });
    const extra = normalizeCanonicalRepositoryKey(boardRepositoryKey);
    if (extra && !keys.includes(extra)) return [...keys, extra];
    return keys;
  }, [boardRepositoryKey, project?.origin, project?.repositoryKey, project?.repositoryKeys]);

  const projectRepoSignature = projectRepositoryKeys.join("\0");

  const [peerDirectory, setPeerDirectory] = useState<FederationPeerDirectory>(EMPTY_DIRECTORY);
  const peerStatusRef = useRef<ReadonlyMap<string, { label: string; connected: boolean }>>(EMPTY_DIRECTORY.statusMap);
  peerStatusRef.current = peerDirectory.statusMap;

  const [snapshot, setSnapshot] = useState<FederatedTodoSnapshotState>(createEmptyFederatedTodoSnapshotState);
  const [loaded, setLoaded] = useState(false);
  const [fetchError, setFetchError] = useState("");
  const [peerMatchingIds, setPeerMatchingIds] = useState<ReadonlySet<string>>(() => new Set());

  const activeProjectKeyRef = useRef(projectKey);
  activeProjectKeyRef.current = projectKey;
  const todosRequestSeqRef = useRef(0);
  const todosScheduledRef = useRef(false);
  const refreshTodosNowRef = useRef<() => void>(() => {});
  const refreshHealthNowRef = useRef<() => void>(() => {});
  const healthRequestSeqRef = useRef(0);
  const peerProjectsSeqRef = useRef(0);

  // Read enrolled Federation peer health on mount, window focus, and to-do
  // refreshes (never per card).
  useEffect(() => {
    if (!readFederationHealth) {
      setPeerDirectory(EMPTY_DIRECTORY);
      refreshHealthNowRef.current = () => {};
      return undefined;
    }
    let active = true;
    const loadHealth = () => {
      const seq = ++healthRequestSeqRef.current;
      void readFederationHealth({}).then((response) => {
        if (!active || healthRequestSeqRef.current !== seq) return;
        const health = response?.health;
        if (!health) return;
        const statusMap = new Map<string, { label: string; connected: boolean }>();
        const peers: PeerHealthEntry[] = [];
        for (const peer of health.peers ?? []) {
          const label = formatFederationPeerDisplayLabel(peer);
          const connected = peer.status === "connected";
          const canListProjects = peer.capabilities.includes("thread_detail");
          peers.push({ id: peer.id, label, connected, canListProjects });
          statusMap.set(peer.id, { label, connected });
        }
        setPeerDirectory({
          localInstanceId: health.instanceId,
          localMachineLabel: health.localLabel
            ? formatFederationPeerDisplayLabel({
                label: health.localLabel,
                profileName: health.localProfileName,
              })
            : undefined,
          peers,
          statusMap,
        });
      }, () => {});
    };
    refreshHealthNowRef.current = loadHealth;
    loadHealth();
    window.addEventListener("focus", loadHealth);
    return () => {
      active = false;
      refreshHealthNowRef.current = () => {};
      window.removeEventListener("focus", loadHealth);
    };
  }, [readFederationHealth]);

  // Discover connected peers that have a matching canonical repository checkout
  // once per connected peer set / selected repository (O(P), zero per-card RPCs).
  const connectedPeerSignature = useMemo(
    () => peerDirectory.peers
      .filter((peer) => peer.connected && peer.canListProjects)
      .map((peer) => peer.id)
      .sort()
      .join("\0"),
    [peerDirectory.peers],
  );

  useEffect(() => {
    if (!listThreadTodoProjects || !connectedPeerSignature || !projectRepoSignature) {
      setPeerMatchingIds(new Set());
      return undefined;
    }
    let active = true;
    const seq = ++peerProjectsSeqRef.current;
    const peerIds = connectedPeerSignature.split("\0").filter(Boolean);
    const repoSet = new Set(projectRepoSignature.split("\0").filter(Boolean));
    void Promise.all(
      peerIds.map(async (peerId) => {
        try {
          const response = await listThreadTodoProjects({
            federationTarget: { scope: "remote", instanceId: peerId },
          });
          const matches = (response.projects ?? []).some((candidate) =>
            sharesCanonicalRepository(todoProjectCanonicalRepositoryKeys(candidate), repoSet),
          );
          return matches ? peerId : undefined;
        } catch {
          return undefined;
        }
      }),
    ).then((results) => {
      if (!active || peerProjectsSeqRef.current !== seq) return;
      const matched = new Set<string>();
      for (const id of results) {
        if (id) matched.add(id);
      }
      setPeerMatchingIds(matched);
    });
    return () => { active = false; };
  }, [connectedPeerSignature, listThreadTodoProjects, projectRepoSignature]);

  // Single coalesced federated to-do subscription + monotonic sequence guard.
  useEffect(() => {
    if (!listThreadTodos || !projectKey) {
      setSnapshot(createEmptyFederatedTodoSnapshotState());
      setLoaded(false);
      setFetchError("");
      refreshTodosNowRef.current = () => {};
      return undefined;
    }
    let active = true;
    const requestedKey = projectKey;
    const runFetch = () => {
      const seq = ++todosRequestSeqRef.current;
      void listThreadTodos({ status: "open", includeConnectedPeers: true }).then((result) => {
        if (!active || activeProjectKeyRef.current !== requestedKey || todosRequestSeqRef.current !== seq) return;
        setSnapshot((prev) => reconcileFederatedTodoSnapshot(prev, {
          seq,
          response: result,
          peerStatuses: peerStatusRef.current,
        }));
        setLoaded(true);
        setFetchError("");
      }, (cause: unknown) => {
        if (!active || activeProjectKeyRef.current !== requestedKey || todosRequestSeqRef.current !== seq) return;
        setFetchError(formatFactoryError(cause, "Could not load project to-dos."));
      });
    };
    const scheduleRefresh = () => {
      if (todosScheduledRef.current) return;
      todosScheduledRef.current = true;
      queueMicrotask(() => {
        todosScheduledRef.current = false;
        if (active && activeProjectKeyRef.current === requestedKey) {
          refreshHealthNowRef.current();
          runFetch();
        }
      });
    };
    refreshTodosNowRef.current = () => {
      refreshHealthNowRef.current();
      runFetch();
    };
    runFetch();
    const dispose = onThreadTodosChanged?.(scheduleRefresh);
    window.addEventListener("focus", scheduleRefresh);
    return () => {
      active = false;
      todosScheduledRef.current = false;
      refreshTodosNowRef.current = () => {};
      dispose?.();
      window.removeEventListener("focus", scheduleRefresh);
    };
  }, [listThreadTodos, onThreadTodosChanged, projectKey]);

  const mergedPeerLabels = useMemo(() => {
    const map = new Map(snapshot.peerLabels);
    for (const [id, info] of peerDirectory.statusMap) {
      if (info.label) map.set(id, info.label);
    }
    return map;
  }, [peerDirectory.statusMap, snapshot.peerLabels]);

  const mergedDisconnectedIds = useMemo(() => {
    // Once a live `includeConnectedPeers` snapshot has loaded, trust its
    // authoritative `unavailableInstances` set instead of stale health state.
    if (loaded) return snapshot.disconnectedInstanceIds;
    const set = new Set(snapshot.disconnectedInstanceIds);
    for (const [id, info] of peerDirectory.statusMap) {
      if (!info.connected) set.add(id);
    }
    return set;
  }, [loaded, peerDirectory.statusMap, snapshot.disconnectedInstanceIds]);

  const sharedTodos = useMemo<SharedFactoryTodos>(
    () => ({
      todos: loaded ? snapshot.todos : undefined,
      mergeMethods: snapshot.mergeMethods,
      loadError: fetchError || snapshot.loadError,
      disconnectedInstanceIds: mergedDisconnectedIds,
      peerLabels: mergedPeerLabels,
      refresh: () => refreshTodosNowRef.current(),
    }),
    [fetchError, loaded, mergedDisconnectedIds, mergedPeerLabels, snapshot.loadError, snapshot.mergeMethods, snapshot.todos],
  );

  const projectHandoffs = useMemo(
    () => projectRecentHandoffs(handoffs, projectKey, projectRepositoryKeys),
    [handoffs, projectKey, projectRepositoryKeys],
  );

  const matchedCards = useMemo(() => {
    void worktreeFolderRevision;
    if (!projectKey || !loaded) return undefined;
    return filterProjectDecisionTodos(snapshot.todos, {
      projectKey,
      projectRepositoryKeys,
      recent: projectHandoffs,
      rows,
    });
  }, [loaded, projectHandoffs, projectKey, projectRepositoryKeys, rows, snapshot.todos, worktreeFolderRevision]);

  const preparedPrUrls = useMemo(() => {
    const set = new Set<string>();
    for (const item of projectHandoffs) {
      if (item.prUrl) {
        set.add(normalizeFactoryPrUrl(item.prUrl) ?? item.prUrl.toLowerCase());
      }
    }
    for (const card of matchedCards ?? []) {
      if (card.action?.type === "merge_pull_request") {
        set.add(normalizeFactoryPrUrl(card.action.pullRequest) ?? card.action.pullRequest.toLowerCase());
      }
    }
    return set;
  }, [matchedCards, projectHandoffs]);

  const startHostOptions = useMemo<BacklogStartHostOption[]>(() => {
    const options: BacklogStartHostOption[] = [
      {
        key: "local",
        label: peerDirectory.localMachineLabel
          ? `${peerDirectory.localMachineLabel} (this machine)`
          : "This machine",
        ...(peerDirectory.localInstanceId ? { instanceId: peerDirectory.localInstanceId } : {}),
      },
    ];
    for (const peer of peerDirectory.peers) {
      if (!peer.connected || mergedDisconnectedIds.has(peer.id) || !peerMatchingIds.has(peer.id)) continue;
      options.push({
        key: peer.id,
        label: peer.label,
        instanceId: peer.id,
      });
    }
    return options;
  }, [mergedDisconnectedIds, peerDirectory.localInstanceId, peerDirectory.localMachineLabel, peerDirectory.peers, peerMatchingIds]);

  return {
    projectRepositoryKeys,
    projectTodos: matchedCards ?? [],
    sharedTodos,
    openDecisionCount: matchedCards?.length ?? 0,
    preparedPrUrls,
    localInstanceId: peerDirectory.localInstanceId,
    localMachineLabel: peerDirectory.localMachineLabel,
    startHostOptions,
  };
}
