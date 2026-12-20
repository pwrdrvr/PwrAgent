import { useCallback, useEffect, useRef, useState } from "react";
import type { FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import type {
  NavigationAttentionScope,
  NavigationMachineFilter,
  NavigationReactionFilter,
  NavigationThreadFilter,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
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
};

/**
 * React adapter over {@link AllMachinesNavigationEngine} for the consolidated
 * **All Machines** viewer window.
 */
export function useAllMachinesNavigation(params: {
  enabled: boolean;
  desktopApi?: DesktopApi;
  health?: FederationHealthStatus;
  browseMode: AllMachinesBrowseMode;
  directoryFilter?: NavigationThreadFilter;
  attentionScope?: NavigationAttentionScope;
  reactionFilter?: NavigationReactionFilter;
}): AllMachinesNavigationResult {
  const {
    enabled,
    desktopApi,
    health,
    browseMode,
    directoryFilter,
    attentionScope,
    reactionFilter,
  } = params;

  const [machineFilter, setMachineFilter] = useState<NavigationMachineFilter | undefined>(undefined);
  const [, setVersion] = useState(0);
  const engineRef = useRef<AllMachinesNavigationEngine | undefined>(undefined);
  const queryPageRef = useRef(desktopApi?.getNavigationQueryPage);
  queryPageRef.current = desktopApi?.getNavigationQueryPage;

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
    return () => {
      unsub?.();
    };
  }, [enabled, desktopApi]);

  // Push query parameter updates (browseMode, filters, machineFilter).
  useEffect(() => {
    if (!enabled) return;
    engineRef.current?.setQueryParams({
      browseMode,
      directoryFilter,
      attentionScope,
      reactionFilter,
      machineFilter,
    });
  }, [enabled, browseMode, directoryFilter, attentionScope, reactionFilter, machineFilter]);

  const refreshNow = useCallback(() => {
    engineRef.current?.refreshNow();
  }, []);

  const snapshot = engineRef.current.getSnapshot();
  return {
    ...snapshot,
    machineFilter,
    setMachineFilter,
    refreshNow,
  };
}
