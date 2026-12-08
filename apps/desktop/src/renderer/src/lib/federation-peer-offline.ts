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
