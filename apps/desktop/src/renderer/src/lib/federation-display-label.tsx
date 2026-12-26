import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import type { CelestialIconId } from "@pwragent/shared/contracts/celestial";
import {
  formatFederationPeerDisplayLabel,
  formatFederationPeerShortDisplayLabel,
  type FederationHealthStatus,
} from "@pwragent/shared/contracts/federation";

export function federationLocalDisplayLabel(health: FederationHealthStatus | undefined): string {
  if (!health?.localLabel) return "This machine";
  return formatFederationPeerShortDisplayLabel({
    label: health.localLabel,
    profileName: health.localProfileName,
    shortLabel: health.localShortLabel,
  });
}

type FederationInstanceNames = { label: string; fullLabel: string; icon?: CelestialIconId };

const FederationDisplayLabels = createContext<
  ReadonlyMap<string, FederationInstanceNames> | undefined
>(undefined);

const LocalFederationShortName = createContext<string | undefined>(undefined);

/**
 * Reuses the window's live health read for chips on thread and search rows,
 * and for `@` mentions in a transcript, which can name this instance too.
 */
export function FederationDisplayLabelsProvider(props: {
  health?: FederationHealthStatus;
  children: ReactNode;
}) {
  const labels = useMemo(() => {
    const health = props.health;
    if (!health) return undefined;
    const local = health.localLabel
      ? {
          label: health.localLabel,
          profileName: health.localProfileName,
          shortLabel: health.localShortLabel,
          celestialIcon: health.localCelestialIcon,
        }
      : undefined;
    const names = (peer: Parameters<typeof formatFederationPeerShortDisplayLabel>[0] & {
      celestialIcon?: CelestialIconId;
    }): FederationInstanceNames => ({
      label: formatFederationPeerShortDisplayLabel(peer),
      fullLabel: formatFederationPeerDisplayLabel(peer),
      icon: peer.celestialIcon,
    });
    return new Map([
      ...(local && health.instanceId ? [[health.instanceId, names(local)] as const] : []),
      ...health.peers.map((peer) => [peer.id, names(peer)] as const),
    ]);
  }, [props.health]);
  return (
    <FederationDisplayLabels.Provider value={labels}>
      <LocalFederationShortName.Provider value={props.health?.localShortLabel}>
        {props.children}
      </LocalFederationShortName.Provider>
    </FederationDisplayLabels.Provider>
  );
}

/**
 * This machine's short name and nothing else: no full label, hostname, or
 * profile fallback. For text that leaves the app, where the fallbacks of
 * {@link federationLocalDisplayLabel} would disclose more than was offered.
 */
export function useLocalFederationShortName(): string | undefined {
  return useContext(LocalFederationShortName);
}

/** The short and full names for a chip, falling back to the text it was given. */
export function useFederationInstanceNames(
  instanceId: string,
  fallback: string,
): FederationInstanceNames {
  return useContext(FederationDisplayLabels)?.get(instanceId)
    ?? { label: fallback, fullLabel: fallback };
}

/**
 * The same names as {@link useFederationInstanceNames}, for a render callback
 * that draws many instances and cannot call a hook per row.
 */
export function useFederationInstanceNameLookup(): (
  instanceId: string,
  fallback: string,
) => FederationInstanceNames {
  const labels = useContext(FederationDisplayLabels);
  return useCallback(
    (instanceId: string, fallback: string) =>
      labels?.get(instanceId) ?? { label: fallback, fullLabel: fallback },
    [labels],
  );
}

/** Older peers and nested failures can still send routing IDs in plain
 * text. Resolve them at display time, preserving the original for Copy. */
export function useFederationErrorText() {
  const lookup = useFederationInstanceNameLookup();
  return useCallback((message: string) => message.replace(
    /\bpwr_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi,
    (id) => {
      const name = lookup(id, "Unknown peer").label;
      return name === id ? "Unknown peer" : name;
    },
  ), [lookup]);
}
