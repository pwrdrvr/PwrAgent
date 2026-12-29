import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { GrokExternalUpdatePlan } from "../../../../shared/grok-setup";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { isFederationViewerWindow } from "../../lib/federation-window";
import { XAI_GROK_UPDATE_URL } from "../../lib/grok-build-channel";
import { openExternalUrl } from "../../lib/open-external-url";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../lib/useBackendSummaries";
import {
  grokRuntimeView,
  grokUpdateNoticeVersion,
  type GrokRuntimeView,
} from "../settings/grok-runtime-view";
import { failedStrip, THREADS_KEEP_VERSION, updatedStrip } from "./update-strips";
import type { UpdateItem, UpdateItemAction, UpdatesStore } from "./updates-store";
import { useManagedRuntimeUpdate, type ManagedInstallResult } from "./useManagedRuntimeUpdate";
import { usePublishedUpdate } from "./usePublishedUpdate";

const XAI_PRODUCT = "xAI Grok";
const XAI_RUNNING_LINE = "Running grok update…";

/**
 * Grok's row in the Updates tray: PwrAgent's managed Grok Build, or the
 * operator's own xAI CLI. Never both, because only one is active.
 */
export function GrokUpdateSource(props: {
  desktopApi?: DesktopApi;
  now?: () => number;
  store: UpdatesStore;
  onOpenSettings: () => void;
}) {
  const { desktopApi, onOpenSettings, store } = props;
  // Grok updates act on this local machine's Grok install only — never the
  // peer a federation viewer window fronts.
  const isViewerWindow = isFederationViewerWindow();
  const now = props.now ?? Date.now;
  const [entry, setEntry] = useState<AcpAgentSettingsEntry>();
  const [clock, setClock] = useState(() => props.now?.() ?? Date.now());
  const [managedView, setManagedView] = useState<GrokRuntimeView>({ kind: "loading" });
  // The operator's own xAI install: how `grok update` would update it, and a
  // run of it from this row.
  const [externalPlan, setExternalPlan] = useState<GrokExternalUpdatePlan>();
  const [externalUpdating, setExternalUpdating] = useState(false);
  const [externalInstalled, setExternalInstalled] = useState<string>();
  // Keyed by the offered version: a failure belongs under the offer it was
  // for, not under a newer one no run has tried.
  const [externalError, setExternalError] = useState<{ latestVersion: string; message: string }>();
  // Set before the first await, so a second click before the row re-renders
  // does not send a second request whose refusal would end the progress.
  const externalInFlight = useRef(false);
  // Dismissed or put off here, before main's answer arrives. A refusal clears
  // it, and the offer comes back.
  const [acknowledging, setAcknowledging] = useState<string>();

  // Evaluations overlap (launch, discovery refreshes, a finished install), and
  // an npm check can be in flight. Only the newest evaluation may set state.
  const generationRef = useRef(0);
  const refresh = useCallback(async (): Promise<void> => {
    if (isViewerWindow) return;
    const generation = ++generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    const response = await desktopApi?.listAcpAgents?.({ refresh: false });
    if (!isCurrent()) return;
    const grokEntry = response?.entries.find((candidate) => candidate.registryId === "grok");

    const request = desktopApi?.grokSetup;
    if (!request || !grokEntry || grokEntry.enabled === false) {
      setEntry(grokEntry);
      setManagedView({ kind: "loading" });
      setExternalPlan(undefined);
      return;
    }
    // Only an offer for the xAI install needs to know how it updates.
    if (grokEntry.update?.status === "available" && grokEntry.pwrAgentManagedRuntime !== true) {
      const planned = await request({ action: "read-external-update" }).catch(() => undefined);
      if (!isCurrent()) return;
      setExternalPlan(planned?.ok ? planned.externalUpdate : undefined);
    } else {
      setExternalPlan(undefined);
    }
    // Publish the cached offer and its on-disk observation together.
    setEntry(grokEntry);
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
  }, [desktopApi, isViewerWindow]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (isViewerWindow) return;
    void refresh().catch(() => undefined);
    return desktopApi?.onAgentEvent?.((event) => {
      if (
        event.backend === "acp:grok"
        && event.notification.method === "backend/acpUpdateStatus/updated"
      ) {
        void refreshRef.current().catch(() => undefined);
      }
    });
  }, [desktopApi, isViewerWindow, refresh]);

  useEffect(() => {
    if (isViewerWindow) return;
    const onRefreshed = () => {
      void refreshRef.current().catch(() => undefined);
    };
    window.addEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshed);
    return () => {
      window.removeEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshed);
    };
  }, [isViewerWindow]);

  const snoozedUntil = entry?.update?.snoozedUntil;
  useEffect(() => {
    if (!snoozedUntil || snoozedUntil <= clock) return;
    const timeout = window.setTimeout(
      () => setClock(now()),
      Math.min(snoozedUntil - clock, 2_147_483_647),
    );
    return () => window.clearTimeout(timeout);
  }, [clock, now, snoozedUntil]);

  const installManaged = useCallback(async (): Promise<ManagedInstallResult> => {
    const failed = {
      ok: false as const,
      message: "Could not finish setting up Grok Build. Try again or install it manually.",
    };
    const result = await desktopApi?.grokSetup?.({ action: "install" }).catch(() => failed) ?? failed;
    if (!result.ok) return { ok: false, message: result.message };
    return {
      ok: true,
      version: result.runtime?.status === "installed" ? result.runtime.runtime.version : undefined,
    };
  }, [desktopApi]);
  const onReady = useCallback(() => {
    void refreshRef.current().catch(() => undefined);
  }, []);
  const managed = useManagedRuntimeUpdate({
    desktopApi: isViewerWindow ? undefined : desktopApi,
    itemKey: "grok",
    runtime: "grok",
    product: "Grok Build",
    view: {
      currentVersion: managedView.kind === "installed" ? managedView.version : undefined,
      latestVersion: grokUpdateNoticeVersion(managedView),
      inUse: managedView.kind === "installed" && managedView.inUse,
    },
    install: installManaged,
    onOpenSettings,
    onReady,
  });

  const updateExternal = useCallback(async (latestVersion: string) => {
    const request = desktopApi?.grokSetup;
    if (!request || externalInFlight.current) return;
    externalInFlight.current = true;
    setExternalUpdating(true);
    setExternalError(undefined);
    const result = await request({ action: "update-external" }).catch(() => ({
      ok: false as const,
      message: "Could not run grok update. Try again or update it from x.ai/build.",
    }));
    externalInFlight.current = false;
    setExternalUpdating(false);
    if (!result.ok) {
      setExternalError({ latestVersion, message: result.message });
      return;
    }
    if (result.runtime?.status === "installed") setExternalInstalled(result.runtime.runtime.version);
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
  }, [desktopApi]);

  const acknowledge = useCallback(
    async (action: "dismiss" | "snooze", latestVersion: string) => {
      setAcknowledging(latestVersion);
      const response = await desktopApi?.acknowledgeAcpAgentUpdate?.({
        action,
        backendId: "acp:grok",
        latestVersion,
      }).catch(() => undefined);
      if (response?.applied && response.update) {
        setEntry((current) =>
          current?.update?.status === "available" && current.update.latestVersion === latestVersion
            ? { ...current, update: response.update }
            : current,
        );
        setClock(now());
        // Start a new generation from the committed acknowledgement. A plan
        // read already in flight may still hold the pre-click offer.
        void refreshRef.current().catch(() => undefined);
      }
      setAcknowledging(undefined);
    },
    [desktopApi, now],
  );

  const external = useMemo((): UpdateItem | undefined => {
    if (externalInstalled && !externalUpdating) {
      return {
        key: "grok",
        product: XAI_PRODUCT,
        title: XAI_PRODUCT,
        state: "succeeded",
        strip: updatedStrip({
          product: XAI_PRODUCT,
          version: externalInstalled,
          line: THREADS_KEEP_VERSION,
        }),
        dismiss: () => setExternalInstalled(undefined),
        announcement: `${XAI_PRODUCT} updated to ${externalInstalled}`,
      };
    }
    const latestVersion = entry?.update?.latestVersion;
    return buildXaiGrokUpdateItem({
      entry,
      now: clock,
      acknowledging,
      plan: externalPlan,
      running: externalUpdating,
      error: externalError?.latestVersion === latestVersion ? externalError?.message : undefined,
      onUpdate: (version) => {
        setExternalInstalled(undefined);
        void updateExternal(version);
      },
      onCopyCommand: (command) => {
        void copyText(command, desktopApi);
      },
      onOpenUpdatePage: () => openExternalUrl(XAI_GROK_UPDATE_URL),
      onAcknowledge: (action, version) => {
        setExternalError(undefined);
        void acknowledge(action, version);
      },
    });
  }, [
    acknowledge, acknowledging, clock, desktopApi, entry, externalError, externalInstalled,
    externalPlan, externalUpdating, updateExternal,
  ]);

  usePublishedUpdate(store, "grok", isViewerWindow ? undefined : managed ?? external);
  return null;
}

/**
 * The external install channel: a separate xAI Grok install on PATH or via a
 * manual path. When `grok update` owns the install, PwrAgent runs it from the
 * row, as it runs a user-installed Codex's own updater; an install a package
 * manager owns offers that manager's command; with no plan, the operator
 * updates it from x.ai/build. Never offered when PwrAgent's managed install is
 * active.
 */
export function buildXaiGrokUpdateItem(params: {
  entry?: AcpAgentSettingsEntry;
  now: number;
  /** The version a click here has already put away. */
  acknowledging?: string;
  plan?: GrokExternalUpdatePlan;
  running: boolean;
  error?: string;
  onUpdate: (latestVersion: string) => void;
  onCopyCommand: (command: string) => void;
  onOpenUpdatePage: () => void;
  onAcknowledge: (action: "dismiss" | "snooze", latestVersion: string) => void;
}): UpdateItem | undefined {
  const { entry, plan } = params;
  const update = entry?.update;
  const latestVersion = update?.latestVersion;
  const base = { key: "grok" as const, product: XAI_PRODUCT, title: XAI_PRODUCT };
  if (params.running) {
    // `grok update` reports no phases, so there is no step rail to draw.
    return {
      ...base,
      state: "running",
      strip: {
        tone: "busy",
        eyebrow: `Updating ${XAI_PRODUCT}`,
        tag: latestVersion,
        line: XAI_RUNNING_LINE,
        reservedLines: [THREADS_KEEP_VERSION],
        track: { label: `Updating ${XAI_PRODUCT}` },
      },
    };
  }
  if (
    entry?.registryId !== "grok"
    || entry.enabled !== true
    || update?.status !== "available"
    || (plan?.installedVersion !== undefined && plan.installedVersion !== update.currentVersion)
    || !latestVersion
    || latestVersion === params.acknowledging
    || update.dismissedAt !== undefined
    || (update.snoozedUntil ?? 0) > params.now
    || entry.pwrAgentManagedRuntime === true
    || (entry.version !== undefined && entry.version !== update.currentVersion)
  ) {
    return undefined;
  }
  const dismiss = () => params.onAcknowledge("dismiss", latestVersion);
  if (params.error) {
    return {
      ...base,
      state: "failed",
      strip: failedStrip({ product: XAI_PRODUCT, version: latestVersion, line: params.error }),
      action: {
        kind: "retry",
        label: "Try again",
        name: `Try again to update ${XAI_PRODUCT}`,
        run: () => params.onUpdate(latestVersion),
      },
      dismiss,
      announcement: `${XAI_PRODUCT} update failed`,
    };
  }
  return {
    ...base,
    state: "offer",
    title: `${XAI_PRODUCT} ${latestVersion}`,
    fact: `You have ${update.currentVersion}`,
    link: {
      kind: "snooze",
      label: "Tomorrow",
      name: `Tomorrow, remind me about ${XAI_PRODUCT} ${latestVersion}`,
      run: () => params.onAcknowledge("snooze", latestVersion),
    },
    action: xaiAction(params, latestVersion),
    dismiss,
    announcement: `${XAI_PRODUCT} ${latestVersion} is available`,
  };
}

function xaiAction(
  params: Pick<
    Parameters<typeof buildXaiGrokUpdateItem>[0],
    "plan" | "onUpdate" | "onCopyCommand" | "onOpenUpdatePage"
  >,
  latestVersion: string,
): UpdateItemAction {
  if (params.plan?.canRunUpdate) {
    return {
      kind: "update",
      label: "Update",
      name: `Update ${XAI_PRODUCT} to ${latestVersion}`,
      detail: `Runs grok update. ${THREADS_KEEP_VERSION}`,
      run: () => params.onUpdate(latestVersion),
    };
  }
  const command = params.plan?.upgradeCommand;
  if (command) {
    return {
      kind: "copy",
      label: "Copy",
      name: `Copy command to update ${XAI_PRODUCT}`,
      detail: `${command}\nRun it in a terminal, then restart active Grok sessions.`,
      run: () => params.onCopyCommand(command),
    };
  }
  return {
    kind: "releases",
    label: "x.ai",
    name: `x.ai, open the ${XAI_PRODUCT} download page`,
    detail: "Update it from x.ai/build, then restart active Grok sessions.",
    run: params.onOpenUpdatePage,
  };
}
