export type RemotePeerOfflineState = {
  ownerLabel?: string;
  federationStopped: boolean;
};

export type RemotePeerOfflineSurface = "thread" | "launchpad" | "window";

export type RemotePeerOfflineNotice = {
  label: string;
  message: string;
};

/**
 * Distinguishes an intentionally stopped local Federation runtime from a
 * transient remote peer outage so disconnected thread notices never claim to
 * be reconnecting while Federation is turned off on this app instance.
 */
export function isFederationRuntimeStopped(params: {
  healthEnabled?: boolean;
  peerUnavailableReason?: string;
}): boolean {
  if (params.healthEnabled !== undefined) {
    return params.healthEnabled === false;
  }
  return params.peerUnavailableReason === "Federation runtime stopped.";
}

/**
 * Resolves the shell's remote-peer offline state from connectivity and live
 * federation health, returning undefined while connected.
 */
export function resolveRemotePeerOfflineState(params: {
  connected: boolean;
  healthEnabled?: boolean;
  ownerLabel?: string;
  peerUnavailableReason?: string;
}): RemotePeerOfflineState | undefined {
  if (params.connected) return undefined;
  return {
    ownerLabel: params.ownerLabel,
    federationStopped: isFederationRuntimeStopped({
      healthEnabled: params.healthEnabled,
      peerUnavailableReason: params.peerUnavailableReason,
    }),
  };
}

/**
 * Formats the composer/in-body notice shown when the focused remote thread,
 * remote launchpad, or remote viewer window cannot reach its owning instance.
 */
export function describeRemotePeerOffline(
  params: RemotePeerOfflineState & { surface: RemotePeerOfflineSurface },
): RemotePeerOfflineNotice {
  const owner = params.ownerLabel?.trim() || "Remote instance";
  if (params.federationStopped) {
    if (params.surface === "launchpad") {
      return {
        label: "Federation stopped",
        message: "Federation is stopped for this app instance. Your draft stays here until Federation is turned back on.",
      };
    }
    if (params.surface === "window") {
      return {
        label: "Federation stopped",
        message: `Federation is stopped for this app instance. ${owner} is disconnected and threads shown may be stale.`,
      };
    }
    return {
      label: "Federation stopped",
      message: `Federation is stopped for this app instance. ${owner} threads shown may be stale. Your draft stays here until Federation is turned back on.`,
    };
  }
  if (params.surface === "launchpad") {
    return {
      label: "Disconnected",
      message: `${owner} is unreachable — reconnecting. Your draft stays here until it reconnects.`,
    };
  }
  if (params.surface === "window") {
    return {
      label: "Disconnected",
      message: `${owner} is unreachable — reconnecting. Threads shown may be stale.`,
    };
  }
  return {
    label: "Disconnected",
    message: `${owner} is unreachable — reconnecting. Threads shown may be stale. Your draft stays here until it reconnects.`,
  };
}

/**
 * Resolves composer disabled/unavailable props and non-composer (empty/recovery)
 * offline notice for `ThreadView` in one place, keeping the component body compact.
 */
export function resolveThreadViewOfflineNotices(
  source: {
    remotePeerOffline?: RemotePeerOfflineState;
    launchpadConfigurationReady?: boolean;
    composerDisabled: boolean;
  },
  isLaunchpad: boolean,
  launchpadBackend: { available?: boolean; unavailableReason?: string } | undefined,
  selectedThreadBackend: { unavailableReason?: string } | undefined,
  launchpadMachineOffline: string | undefined,
): {
  composerProps: {
    disabled: boolean;
    unavailableLabel?: string;
    unavailableReason?: string;
    unavailableTone?: "warning";
  };
  windowNotice?: RemotePeerOfflineNotice;
} {
  const { remotePeerOffline } = source;
  const remoteComposerOffline = remotePeerOffline
    ? isLaunchpad
      ? remotePeerOffline.federationStopped
        ? describeRemotePeerOffline({ ...remotePeerOffline, surface: "launchpad" })
        : launchpadMachineOffline
          ? { label: "Disconnected", message: launchpadMachineOffline }
          : describeRemotePeerOffline({ ...remotePeerOffline, surface: "launchpad" })
      : describeRemotePeerOffline({ ...remotePeerOffline, surface: "thread" })
    : undefined;
  const disabled = isLaunchpad
    ? source.launchpadConfigurationReady === false
      || !launchpadBackend?.available
      || launchpadMachineOffline !== undefined
      || Boolean(remotePeerOffline)
    : source.composerDisabled;
  const unavailableReason = remoteComposerOffline?.message
    ?? (isLaunchpad
      ? launchpadMachineOffline ?? launchpadBackend?.unavailableReason
      : selectedThreadBackend?.unavailableReason);
  return {
    composerProps: {
      disabled,
      unavailableLabel: remoteComposerOffline?.label,
      unavailableReason,
      unavailableTone: remoteComposerOffline ? "warning" : undefined,
    },
    windowNotice: remotePeerOffline
      ? describeRemotePeerOffline({ ...remotePeerOffline, surface: "window" })
      : undefined,
  };
}
