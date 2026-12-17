import { useCallback, useEffect, useRef, useState } from "react";
import {
  FEDERATION_HEALTH_CHANGED_METHOD,
  type FederationHealthStatus,
} from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "./desktop-api";

/**
 * Live federation health for whole-federation surfaces (the Star Map).
 * Seeds from readFederationHealth and re-reads on every
 * `federation/peerStatus/changed` / `federation/celestialIcons/changed` /
 * `federation/shortNames/changed` / local health-change agent event. A local
 * authentication failure can happen before any peer connects.
 */
export function useFederationHealth(params: {
  desktopApi?: DesktopApi;
  /** Suspend event-driven refreshes while the consumer is hidden. */
  enabled?: boolean;
  /** Also suspend explicit refreshes (for an inactive Star Map). */
  suspended?: boolean;
}): { health?: FederationHealthStatus; identityReadPending: boolean; refresh: () => void } {
  const desktopApi = params.desktopApi;
  const enabled = params.enabled ?? true;
  const lifetime = useRef(0);
  const readSequence = useRef(0);
  const active = useRef(!params.suspended);
  active.current = !params.suspended;
  const [{ health, identityReadPending }, setState] = useState<{
    health?: FederationHealthStatus;
    identityReadPending: boolean;
  }>({ identityReadPending: false });

  const refresh = useCallback(() => {
    const readHealth = desktopApi?.readFederationHealth;
    if (!active.current || !readHealth) return;
    // A page can arrive before identity on any attempt, including a reopen
    // after a failed read. Keep usable identities during background refresh.
    setState((current) => current.health?.instanceId || current.identityReadPending
      ? current
      : { ...current, identityReadPending: true });
    const generation = lifetime.current;
    const sequence = ++readSequence.current;
    void Promise.resolve().then(async () => {
      // Cleanup must be able to revoke a mount read before it reaches IPC.
      if (!active.current || lifetime.current !== generation) return;
      const response = await readHealth({});
      if (active.current && lifetime.current === generation && readSequence.current === sequence) {
        setState({ health: response.health, identityReadPending: false });
      }
    })
      .catch(() => {
        // Only the latest attempt can settle a pending lookup.
        if (active.current && lifetime.current === generation && readSequence.current === sequence) {
          setState((current) => current.identityReadPending
            ? { ...current, identityReadPending: false }
            : current);
        }
      });
  }, [desktopApi]);

  useEffect(() => {
    lifetime.current += 1;
    if (!enabled || params.suspended) return;
    refresh();
    const unsubscribe = desktopApi?.onAgentEvent?.((event) => {
      if (
        event.notification.method === "federation/peerStatus/changed"
        || event.notification.method === "federation/celestialIcons/changed"
        || event.notification.method === "federation/shortNames/changed"
        || (!event.federationTarget && event.notification.method === FEDERATION_HEALTH_CHANGED_METHOD)
      ) {
        refresh();
      }
    });
    return () => {
      lifetime.current += 1;
      unsubscribe?.();
    };
  }, [desktopApi, enabled, refresh, params.suspended]);

  return {
    health,
    identityReadPending,
    refresh,
  };
}
