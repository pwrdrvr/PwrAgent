import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ManagedRuntimeId } from "../../../../shared/managed-runtime-progress";
import type { DesktopApi } from "../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../lib/useBackendSummaries";
import { useManagedRuntimeProgress } from "../settings/ManagedRuntimeProgress";
import type { UpdateItem, UpdateItemKey } from "./updates-store";
import {
  failedStrip,
  managedRunningStrip,
  managedUpdatedStrip,
  THREADS_KEEP_VERSION,
} from "./update-strips";

export type ManagedInstallResult =
  | { ok: true; version?: string }
  | { ok: false; message: string };

/** What a producer's own re-read says about PwrAgent's managed install. */
export type ManagedInstallView = {
  /** The managed install, when there is one. */
  currentVersion?: string;
  /** A newer release than it, when new threads use this install. */
  latestVersion?: string;
  /** New threads run this install, not another one the operator picked. */
  inUse: boolean;
};

/**
 * The tray item for a runtime PwrAgent installs itself (Grok Build,
 * Antigravity): its offer, a run of it from any surface, and the result.
 *
 * Dismissals are held in memory. Closing the row quiets this version for the
 * session, and a still-old install asks again at the next launch.
 */
export function useManagedRuntimeUpdate(params: {
  desktopApi?: Pick<DesktopApi, "onManagedRuntimeProgress" | "readManagedRuntimeProgress">;
  itemKey: UpdateItemKey;
  runtime: ManagedRuntimeId;
  product: string;
  view: ManagedInstallView;
  /** Must not reject. */
  install: () => Promise<ManagedInstallResult>;
  onOpenSettings: () => void;
  /** Settings or another window finished an install, so the view is stale. */
  onReady: () => void;
}): UpdateItem | undefined {
  const { itemKey, runtime, product, install, onOpenSettings, onReady } = params;
  const { currentVersion, inUse, latestVersion } = params.view;
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string>();
  const [installedVersion, setInstalledVersion] = useState<string>();
  const [dismissedVersion, setDismissedVersion] = useState<string>();
  const [dismissedFailureAt, setDismissedFailureAt] = useState<number>();
  const progress = useManagedRuntimeProgress(params.desktopApi, runtime, { installing });

  const readyAt = progress?.phase === "ready" ? progress.updatedAt : undefined;
  useEffect(() => {
    if (readyAt === undefined) return;
    // Installed from anywhere: an earlier failure here is answered too.
    setInstallError(undefined);
    onReady();
  }, [readyAt, onReady]);

  // Set before the first await, so a second click before the row re-renders
  // does not start a second install.
  const inFlight = useRef(false);
  const update = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setInstalling(true);
    setInstallError(undefined);
    setInstalledVersion(undefined);
    const result = await install();
    inFlight.current = false;
    setInstalling(false);
    if (!result.ok) {
      setInstallError(result.message);
      return;
    }
    setInstalledVersion(result.version);
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
  }, [install]);

  // A failed background check left the installed build alone, and says so in
  // Settings. Only a run that stopped is a result here.
  const failure = progress?.phase === "failed" && progress.failedPhase !== "checking"
    && progress.updatedAt !== dismissedFailureAt
    ? progress
    : undefined;
  const retireFailure = useCallback(() => {
    setInstallError(undefined);
    setDismissedFailureAt(failure?.updatedAt);
    // The failure also answers the offer it was for, or the same release
    // would ask again in its place.
    if (latestVersion) setDismissedVersion(latestVersion);
  }, [failure?.updatedAt, latestVersion]);
  const retireSuccess = useCallback(() => setInstalledVersion(undefined), []);

  return useMemo((): UpdateItem | undefined => {
    const base = { key: itemKey, product, title: product };
    const settledLine = THREADS_KEEP_VERSION;
    // A first install from Get started or Settings is not an update.
    const running = progress !== undefined && progress.phase !== "failed" && progress.phase !== "ready"
      && currentVersion !== undefined;
    if (progress && (installing || running)) {
      return {
        ...base,
        state: "running",
        strip: managedRunningStrip({ product, progress, version: latestVersion, settledLine }),
      };
    }
    // Hidden, not cleared, while the operator runs another install: it would
    // stand in front of that install's own offer. It is still true if they
    // switch back.
    if (inUse && (installError !== undefined || (failure && currentVersion !== undefined))) {
      return {
        ...base,
        state: "failed",
        strip: failedStrip({
          product,
          version: failure?.tag ?? latestVersion,
          line: installError ?? failure?.error ?? "Nothing was installed.",
        }),
        action: {
          kind: "retry",
          label: "Try again",
          name: `Try again to update ${product}`,
          run: () => void update(),
        },
        dismiss: retireFailure,
        announcement: `${product} update failed`,
      };
    }
    if (installedVersion) {
      return {
        ...base,
        state: "succeeded",
        strip: managedUpdatedStrip({ product, runtime, version: installedVersion, settledLine }),
        dismiss: retireSuccess,
        announcement: `${product} updated to ${installedVersion}`,
      };
    }
    // Another surface's install finished; the offer it answered is stale until
    // the re-read replaces it.
    if (progress?.phase === "ready") return undefined;
    if (!latestVersion || !currentVersion || latestVersion === dismissedVersion) return undefined;
    return {
      ...base,
      state: "offer",
      title: `${product} ${latestVersion}`,
      fact: `You have ${currentVersion}`,
      link: { kind: "settings", run: onOpenSettings },
      action: {
        kind: "update",
        label: "Update",
        name: `Update ${product} to ${latestVersion}`,
        detail: settledLine,
        run: () => void update(),
      },
      dismiss: () => setDismissedVersion(latestVersion),
      announcement: `${product} ${latestVersion} is available`,
    };
  }, [
    currentVersion, dismissedVersion, failure, installError, installedVersion, installing,
    inUse, itemKey, latestVersion, onOpenSettings, product, progress, retireFailure, retireSuccess,
    runtime, update,
  ]);
}
