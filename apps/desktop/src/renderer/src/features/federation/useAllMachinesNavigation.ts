import { parseOwnedComposerScopeKey } from "@pwragent/shared/composer-scope";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import type {
  NavigationAttentionScope,
  NavigationIdentity,
  NavigationMachineFilter,
  NavigationReactionFilter,
  NavigationThreadFilter,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ComposerDraftStore } from "../composer/useComposerDraftStore";
import {
  AllMachinesNavigationEngine,
  type AllMachinesBrowseMode,
  type AllMachinesEngineSnapshot,
  type ConsolidatedDirectorySummary,
} from "./all-machines-navigation-engine";

export type { ConsolidatedDirectorySummary };

export type AllMachinesNavigationResult = AllMachinesEngineSnapshot & {
  machineFilter: NavigationMachineFilter | undefined;
  setMachineFilter: (next: NavigationMachineFilter | undefined) => void;
  refreshNow: () => void;
  refreshLocalNow: () => void;
};

/**
 * React adapter over {@link AllMachinesNavigationEngine} for the consolidated
 * **All Machines** viewer window.
 */
export function useAllMachinesNavigation(params: {
  enabled: boolean;
  desktopApi?: DesktopApi;
  health?: FederationHealthStatus;
  composerDraftStore?: ComposerDraftStore;
  browseMode: AllMachinesBrowseMode;
  directoryFilter?: NavigationThreadFilter;
  attentionScope?: NavigationAttentionScope;
  reactionFilter?: NavigationReactionFilter;
  expandedGroupKeys?: readonly string[];
  attentionPromoteOnTurnEnd?: boolean;
}): AllMachinesNavigationResult {
  const {
    enabled,
    desktopApi,
    health,
    composerDraftStore,
    browseMode,
    directoryFilter,
    attentionScope,
    reactionFilter,
    expandedGroupKeys,
    attentionPromoteOnTurnEnd,
  } = params;

  const [machineFilter, setMachineFilter] = useState<NavigationMachineFilter | undefined>(undefined);
  const [, setVersion] = useState(0);
  const engineRef = useRef<AllMachinesNavigationEngine | undefined>(undefined);
  const queryPageRef = useRef(desktopApi?.getNavigationQueryPage);
  queryPageRef.current = desktopApi?.getNavigationQueryPage;

  const draftVersion = useSyncExternalStore(
    useCallback(
      (listener: () => void) => composerDraftStore?.subscribeDraftPresence(listener) ?? (() => undefined),
      [composerDraftStore],
    ),
    useCallback(
      () => composerDraftStore?.getDraftPresenceVersion() ?? 0,
      [composerDraftStore],
    ),
  );

  const draftIdentities = useMemo<NavigationIdentity[]>(() => {
    if (!enabled || !composerDraftStore) return [];
    const keys = composerDraftStore.getDraftScopeKeys();
    const identities: NavigationIdentity[] = [];
    for (const scopeKey of keys) {
      if (!composerDraftStore.hasDraftContent(scopeKey)) continue;
      const parsed = parseOwnedComposerScopeKey(scopeKey);
      if (!parsed) continue;
      identities.push({
        backend: parsed.backend,
        threadId: parsed.threadId,
        ...(parsed.target.scope === "remote" ? { ownerInstanceId: parsed.target.instanceId } : {}),
      });
    }
    return identities;
    // `draftVersion` forces recomputation when draft membership changes in the store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, composerDraftStore, draftVersion]);

  if (!engineRef.current) {
    engineRef.current = new AllMachinesNavigationEngine({
      queryPage: async (req) => {
        const fn = queryPageRef.current;
        if (!fn) {
          throw new Error("Navigation query IPC is unavailable.");
        }
        return await fn(req);
      },
      onChange: () => {
        setVersion((v) => v + 1);
      },
    });
  }

  // Keep engine lifecycle safe across React StrictMode remounts and dispose on unmount.
  useEffect(() => {
    const engine = engineRef.current;
    engine?.reopen();
    return () => {
      engine?.dispose();
    };
  }, []);

  // Push query parameter updates BEFORE topology so initial mount issues a
  // single directory-index per owner with the exact browseMode & expandedGroupKeys.
  useEffect(() => {
    if (!enabled) return;
    engineRef.current?.setQueryParams({
      browseMode,
      directoryFilter,
      attentionScope,
      reactionFilter,
      machineFilter,
      expandedGroupKeys,
      draftIdentities,
      attentionPromoteOnTurnEnd,
    });
  }, [
    enabled,
    browseMode,
    directoryFilter,
    attentionScope,
    reactionFilter,
    machineFilter,
    expandedGroupKeys,
    draftIdentities,
    attentionPromoteOnTurnEnd,
  ]);

  // Push live federation health topology when provided by App.tsx, or fetch once on mount.
  useEffect(() => {
    if (!enabled) return;
    if (health) {
      engineRef.current?.setTopology(
        {
          instanceId: health.instanceId ?? "local",
          label: health.localLabel || "This Mac",
          shortLabel: health.localShortLabel ?? health.localLabel ?? "This Mac",
          celestialIcon: health.localCelestialIcon,
        },
        health.peers ?? [],
      );
      return;
    }
    if (!desktopApi?.readFederationHealth) return;
    let cancelled = false;
    void desktopApi.readFederationHealth().then((response) => {
      if (cancelled || !response?.health) return;
      const h = response.health;
      engineRef.current?.setTopology(
        {
          instanceId: h.instanceId ?? "local",
          label: h.localLabel || "This Mac",
          shortLabel: h.localShortLabel ?? h.localLabel ?? "This Mac",
          celestialIcon: h.localCelestialIcon,
        },
        h.peers ?? [],
      );
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled, health, desktopApi]);

  // Subscribe to agent events ONCE and route each event strictly to its owning instance.
  useEffect(() => {
    if (!enabled || !desktopApi?.onAgentEvent) return;
    const unsub = desktopApi.onAgentEvent((event) => {
      engineRef.current?.onAgentEvent(event);
    });
    // Binding chips change without an agent event, on this machine only.
    const unsubBindings = desktopApi.onMessagingBindingsChanged?.(() => {
      engineRef.current?.onAgentEvent();
    });
    return () => {
      unsub?.();
      unsubBindings?.();
    };
  }, [enabled, desktopApi]);

  const refreshNow = useCallback(() => {
    engineRef.current?.refreshNow();
  }, []);

  const refreshLocalNow = useCallback(() => {
    engineRef.current?.refreshLocalNow();
  }, []);

  const snapshot = engineRef.current.getSnapshot();
  return {
    ...snapshot,
    machineFilter,
    setMachineFilter,
    refreshNow,
    refreshLocalNow,
  };
}
