import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { FederationPeerSummary, FederationTarget } from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "../../lib/desktop-api";
import { EMPTY_INBOX_FLEET, InboxFleetStore, type InboxFleetSnapshot } from "./inbox-fleet";

const NO_PEERS: readonly FederationPeerSummary[] = [];
const noChange = () => () => {};
const empty = () => EMPTY_INBOX_FLEET;

/**
 * The other computers' queues, for the panel's All list. A window that shows
 * one remote computer lists only that computer's items, so it has no fleet.
 */
export function useInboxFleet(
  desktopApi: DesktopApi | undefined,
  windowTarget: FederationTarget | undefined,
  health: { peers: readonly FederationPeerSummary[] } | undefined,
  machines: readonly { instanceId: string; label: string }[],
): InboxFleetStore | undefined {
  const store = useMemo(
    () => desktopApi && windowTarget?.scope !== "remote" ? new InboxFleetStore(desktopApi) : undefined,
    [desktopApi, windowTarget?.scope],
  );
  const peers = health?.peers ?? NO_PEERS;
  useEffect(() => {
    const labels = new Map(machines.map(({ instanceId, label }) => [instanceId, label]));
    store?.setPeers(peers.map(({ id, label, shortLabel, status, capabilities }) => ({
      instanceId: id, label: labels.get(id) ?? shortLabel ?? label, status, capabilities,
    })));
  }, [store, peers, machines]);
  return store;
}

/** Reads the other computers while `shown`. */
export function useInboxFleetSnapshot(store: InboxFleetStore | undefined, shown: boolean): InboxFleetSnapshot {
  const active = shown ? store : undefined;
  useEffect(() => active?.watch(), [active]);
  return useSyncExternalStore(active?.subscribe ?? noChange, active?.snapshot ?? empty);
}
