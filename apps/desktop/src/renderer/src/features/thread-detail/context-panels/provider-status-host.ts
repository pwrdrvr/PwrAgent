import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../../../lib/desktop-api";

export type ProviderStatusHostContext = {
  /** Stable identifier for the remote peer (e.g. federation instanceId). */
  remoteId?: string;
  /** Remote peer's display name when the active view belongs to another machine. */
  remoteLabel?: string;
  /** Local machine's provider status, allowing a toggle between the remote peer and this machine. */
  local?: {
    label: string;
    backends: BackendSummary[];
    backendError?: string;
    readUsageActivity?: DesktopApi["readUsageActivity"];
    openUsageActivity?: DesktopApi["openUsageActivity"];
  };
};

export type ProviderHostViewState = {
  /** Stable key of the remote peer that `mode` was chosen for. */
  remoteKey?: string;
  mode: "remote" | "local";
};

export const INITIAL_PROVIDER_HOST_VIEW: ProviderHostViewState = {
  mode: "remote",
};

/**
 * Stable identity for the active remote host. Prefers `remoteId` so display
 * label refreshes never snap a Local override back to Remote, and two peers
 * sharing a display label remain distinct.
 */
export function providerHostRemoteKey(host?: ProviderStatusHostContext): string | undefined {
  if (!host?.remoteLabel && !host?.remoteId) return undefined;
  return host.remoteId ?? host.remoteLabel;
}

/**
 * Reconciles the user's host-toggle state when `host` changes.
 * Switching to a different remote peer (or leaving remote mode) resets to
 * `"remote"`; label-only updates for the same peer preserve `"local"`.
 */
export function reconcileProviderHostView(
  state: ProviderHostViewState,
  host?: ProviderStatusHostContext,
): ProviderHostViewState {
  const remoteKey = providerHostRemoteKey(host);
  if (!remoteKey || !host?.local) {
    if (state.remoteKey === remoteKey && state.mode === "remote") return state;
    return { remoteKey, mode: "remote" };
  }
  if (state.remoteKey !== remoteKey) {
    return { remoteKey, mode: "remote" };
  }
  return state;
}

export type ResolvedProviderStatusView = {
  hasRemoteHost: boolean;
  canToggleLocal: boolean;
  viewingRemote: boolean;
  remoteLabel?: string;
  localLabel?: string;
  displayedBackends: BackendSummary[];
  displayedError?: string;
  readUsageActivity?: DesktopApi["readUsageActivity"];
  openUsageActivity?: DesktopApi["openUsageActivity"];
  allowSettingsJump: boolean;
};

/**
 * Projects the active host's backends, errors, usage readers, and Settings
 * eligibility for `ProviderStatusPanel`.
 */
export function resolveProviderStatusView(input: {
  backends: BackendSummary[];
  backendError?: string;
  desktopApi?: Pick<DesktopApi, "openUsageActivity" | "readUsageActivity">;
  host?: ProviderStatusHostContext;
  viewState: ProviderHostViewState;
}): ResolvedProviderStatusView {
  const remoteLabel = input.host?.remoteLabel;
  const localHost = input.host?.local;
  const hasRemoteHost = Boolean(remoteLabel);
  const canToggleLocal = Boolean(hasRemoteHost && localHost);
  const reconciled = reconcileProviderHostView(input.viewState, input.host);
  const viewingLocalOverride = canToggleLocal && reconciled.mode === "local";
  const viewingRemote = hasRemoteHost && !viewingLocalOverride;

  return {
    hasRemoteHost,
    canToggleLocal,
    viewingRemote,
    remoteLabel,
    localLabel: localHost?.label,
    displayedBackends: viewingLocalOverride ? localHost!.backends : input.backends,
    displayedError: viewingLocalOverride ? localHost!.backendError : input.backendError,
    // When toggled to Local on a remote thread, read usage pace from the local
    // machine's API rather than the remote peer's `threadDesktopApi`.
    readUsageActivity: viewingLocalOverride
      ? localHost?.readUsageActivity
      : input.desktopApi?.readUsageActivity,
    // Opening the Usage Activity window is always a local window action; keep
    // it available even while the selected remote peer is offline.
    openUsageActivity: input.desktopApi?.openUsageActivity ?? localHost?.openUsageActivity,
    allowSettingsJump: !viewingRemote,
  };
}
