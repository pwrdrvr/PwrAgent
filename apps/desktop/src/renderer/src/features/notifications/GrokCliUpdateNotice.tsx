import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import { compareGrokVersions } from "../../../../shared/grok-setup";
import type { DesktopApi } from "../../lib/desktop-api";
import { XAI_GROK_UPDATE_URL } from "../../lib/grok-build-channel";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../lib/useBackendSummaries";
import {
  grokRuntimeView,
  grokUpdateNoticeVersion,
  type GrokRuntimeView,
} from "../settings/grok-runtime-view";
import { ManagedRuntimeProgressStrip, useManagedRuntimeProgress } from "../settings/ManagedRuntimeProgress";
import type { AppNoticeToastNotice } from "./AppNoticeToast";

/**
 * Every durable notice id this producer can emit, as prefixes. The host sweeps
 * these before showing the current notice, so a notice whose condition has
 * cleared leaves the screen. A new id family that is not listed here would
 * never be swept and would outlive the state it describes.
 */
export const GROK_UPDATE_NOTICE_ID_PREFIXES = [
  "acp-update:acp:grok:",
  "grok-update:",
] as const;

export function GrokCliUpdateNotice(props: {
  desktopApi?: DesktopApi;
  now?: () => number;
  onNoticeChanged: (notice: AppNoticeToastNotice | undefined) => void;
  onOpenSettings?: () => void;
}) {
  const { desktopApi, onNoticeChanged, onOpenSettings } = props;
  const now = props.now ?? Date.now;
  const [entry, setEntry] = useState<AcpAgentSettingsEntry>();
  const [clock, setClock] = useState(() => props.now?.() ?? Date.now());
  const [managedView, setManagedView] = useState<GrokRuntimeView>({ kind: "loading" });
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string>();
  const [installedVersion, setInstalledVersion] = useState<string>();
  const [dismissedManagedVersion, setDismissedManagedVersion] = useState<string>();
  const progress = useManagedRuntimeProgress(desktopApi, "grok", { installing });

  // Evaluations overlap (launch, discovery refreshes, a finished install), and
  // an npm check can be in flight. Only the newest evaluation may set state.
  const generationRef = useRef(0);
  const refresh = useCallback(async (): Promise<void> => {
    const generation = ++generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    const response = await desktopApi?.listAcpAgents?.({ refresh: false });
    if (!isCurrent()) return;
    const grokEntry = response?.entries.find((candidate) => candidate.registryId === "grok");
    setEntry(grokEntry);

    const request = desktopApi?.grokSetup;
    if (!request || !grokEntry || grokEntry.enabled === false) {
      setManagedView({ kind: "loading" });
      return;
    }
    const read = await request({ action: "read" });
    if (!read.ok || !isCurrent()) return;
    const local = grokRuntimeView({ runtime: read.runtime, entry: grokEntry });
    if (local.kind !== "installed" || !local.inUse) {
      setManagedView(local);
      return;
    }
    const checked = await request({ action: "check-update" });
    if (!isCurrent()) return;
    setManagedView(checked.ok
      ? grokRuntimeView({ runtime: checked.runtime ?? read.runtime, release: checked.release, entry: grokEntry })
      : local);
  }, [desktopApi]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    void refresh().catch(() => undefined);
    return desktopApi?.onAgentEvent?.((event) => {
      if (
        event.backend === "acp:grok"
        && event.notification.method === "backend/acpUpdateStatus/updated"
      ) {
        void refreshRef.current().catch(() => undefined);
      }
    });
  }, [desktopApi, refresh]);

  useEffect(() => {
    const onRefreshed = () => {
      void refreshRef.current().catch(() => undefined);
    };
    window.addEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshed);
    return () => {
      window.removeEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshed);
    };
  }, []);

  // Settings or another window finished an install: re-read so an offer for a
  // release that is now installed clears cleanly.
  const readyAt = progress?.phase === "ready" ? progress.updatedAt : undefined;
  useEffect(() => {
    if (readyAt !== undefined) void refreshRef.current().catch(() => undefined);
  }, [readyAt]);

  const snoozedUntil = entry?.update?.snoozedUntil;
  useEffect(() => {
    if (!snoozedUntil || snoozedUntil <= clock) return;
    const timeout = window.setTimeout(
      () => setClock(now()),
      Math.min(snoozedUntil - clock, 2_147_483_647),
    );
    return () => window.clearTimeout(timeout);
  }, [clock, now, snoozedUntil]);

  const updateManaged = useCallback(async () => {
    const request = desktopApi?.grokSetup;
    if (!request) return;
    setInstalling(true);
    setInstallError(undefined);
    const result = await request({ action: "install" }).catch(() => ({
      ok: false as const,
      message: "Could not finish setting up Grok Build. Try again or install it manually.",
    }));
    setInstalling(false);
    if (!result.ok) {
      setInstallError(result.message);
      return;
    }
    if (result.runtime?.status === "installed") setInstalledVersion(result.runtime.runtime.version);
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
  }, [desktopApi]);

  const acknowledge = useCallback(
    async (action: "dismiss" | "snooze") => {
      const latestVersion = entry?.update?.latestVersion;
      if (!latestVersion) return;
      const response = await desktopApi?.acknowledgeAcpAgentUpdate?.({
        action,
        backendId: "acp:grok",
        latestVersion,
      });
      if (response?.applied && response.update) {
        setEntry((current) =>
          current ? { ...current, update: response.update } : current,
        );
        setClock(now());
      }
    },
    [desktopApi, entry?.update?.latestVersion, now],
  );

  const openUpdatePage = useCallback((url: string) => {
    window.open(url, "_blank", "noopener,noreferrer");
  }, []);

  const latestManagedVersion = grokUpdateNoticeVersion(managedView, dismissedManagedVersion);
  const currentManagedVersion = managedView.kind === "installed" ? managedView.version : undefined;

  const notice = useMemo(() => {
    if (
      installedVersion
      && (!latestManagedVersion || compareGrokVersions(latestManagedVersion, installedVersion) <= 0)
    ) {
      return {
        id: `grok-update:installed:${installedVersion}`,
        autoDismiss: true,
        tone: "success" as const,
        title: "Grok Build updated",
        message: `New Grok Build threads use ${installedVersion}. Running threads keep their version.`,
        onDismiss: () => setInstalledVersion(undefined),
      };
    }
    if (latestManagedVersion && currentManagedVersion) {
      return buildManagedGrokUpdateNotice({
        latestVersion: latestManagedVersion,
        currentVersion: currentManagedVersion,
        installing,
        body: progress || installError ? (
          <>
            {progress ? <ManagedRuntimeProgressStrip progress={progress} onRetry={installing ? undefined : () => void updateManaged()} /> : null}
            {installError && progress?.phase !== "failed" ? (
              <p className="app-notice-toast__suppression-error">{installError}</p>
            ) : null}
          </>
        ) : undefined,
        onUpdate: () => void updateManaged(),
        onOpenSettings,
        onDismiss: () => setDismissedManagedVersion(latestManagedVersion),
      });
    }
    return buildXaiGrokCliUpdateNotice({
      entry,
      now: clock,
      onOpenUpdatePage: openUpdatePage,
      onDismiss: () => {
        void acknowledge("dismiss");
      },
      onSnooze: () => {
        void acknowledge("snooze");
      },
    });
  }, [
    acknowledge,
    clock,
    currentManagedVersion,
    entry,
    installError,
    installedVersion,
    installing,
    latestManagedVersion,
    onOpenSettings,
    openUpdatePage,
    progress,
    updateManaged,
  ]);

  useEffect(() => {
    onNoticeChanged(notice);
  }, [notice, onNoticeChanged]);

  return null;
}

export function buildManagedGrokUpdateNotice(params: {
  latestVersion: string;
  currentVersion: string;
  installing: boolean;
  body?: ReactNode;
  onUpdate: () => void;
  onOpenSettings?: () => void;
  onDismiss: () => void;
}): AppNoticeToastNotice {
  return {
    id: `grok-update:${params.latestVersion}`,
    autoDismiss: false,
    tone: "neutral",
    title: "Grok Build update available",
    message:
      `Grok Build ${params.latestVersion} is available.`
      + ` PwrAgent's install is ${params.currentVersion}.`,
    detail:
      "PwrAgent downloads SpaceXAI's release, verifies it, and uses it for new"
      + " threads. Running threads keep their version.",
    body: params.body,
    onDismiss: params.onDismiss,
    actions: params.installing
      ? []
      : [
          { label: `Update to ${params.latestVersion}`, onClick: params.onUpdate, tone: "primary" },
          ...(params.onOpenSettings
            ? [{ label: "Open Grok settings", onClick: params.onOpenSettings, tone: "secondary" as const }]
            : []),
        ],
  };
}

/**
 * The external install channel: a separate xAI Grok install on PATH or via a
 * manual path that the operator updates themselves from x.ai/build. Never
 * renders when PwrAgent's managed install is active.
 */
export function buildXaiGrokCliUpdateNotice(params: {
  entry?: AcpAgentSettingsEntry;
  now: number;
  onOpenUpdatePage: (url: string) => void;
  onDismiss: () => void;
  onSnooze: () => void;
}): AppNoticeToastNotice | undefined {
  const update = params.entry?.update;
  if (
    params.entry?.registryId !== "grok"
    || params.entry.enabled !== true
    || update?.status !== "available"
    || !update.latestVersion
    || update.dismissedAt !== undefined
    || (update.snoozedUntil ?? 0) > params.now
    || params.entry.pwrAgentManagedRuntime === true
    || (params.entry.version !== undefined
      && params.entry.version !== update.currentVersion)
  ) {
    return undefined;
  }
  return {
    id: `acp-update:acp:grok:${update.latestVersion}`,
    autoDismiss: false,
    tone: "warning",
    title: "xAI Grok CLI update available",
    message:
      `xAI Grok ${update.latestVersion} is available;`
      + ` your xAI install is ${update.currentVersion}.`,
    detail:
      "PwrAgent does not update this install. Update it from x.ai/build, then"
      + " restart active Grok sessions.",
    onDismiss: params.onDismiss,
    actions: [
      {
        label: "Open x.ai/build",
        onClick: () => params.onOpenUpdatePage(XAI_GROK_UPDATE_URL),
        tone: "primary",
      },
      { label: "Tomorrow", onClick: params.onSnooze },
    ],
  };
}
