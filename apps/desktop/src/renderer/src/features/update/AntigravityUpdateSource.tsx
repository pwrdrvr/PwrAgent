import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import { isFederationViewerWindow } from "../../lib/federation-window";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../lib/useBackendSummaries";
import {
  antigravityRuntimeView,
  antigravityUpdateNoticeVersion,
  type AntigravityRuntimeView,
} from "../settings/antigravity-runtime-view";
import type { UpdatesStore } from "./updates-store";
import { useManagedRuntimeUpdate, type ManagedInstallResult } from "./useManagedRuntimeUpdate";
import { usePublishedUpdate } from "./usePublishedUpdate";

type SourceApi = Pick<
  DesktopApi,
  "antigravitySetup" | "listAcpAgents" | "onManagedRuntimeProgress" | "readManagedRuntimeProgress"
>;

/**
 * Antigravity's row in the Updates tray: a newer release, found at startup.
 * PwrAgent runs its managed `agy` with the CLI's own updater off, so without
 * this the managed copy only moves when someone happens to open Settings. It
 * asks Google only when the managed install is what new threads run: anyone on
 * their own `agy`, or not using Antigravity, causes no request at all.
 */
export function AntigravityUpdateSource(props: {
  desktopApi?: SourceApi;
  store: UpdatesStore;
  onOpenSettings: () => void;
}) {
  const { desktopApi, store, onOpenSettings } = props;
  // Antigravity updates act on this local machine's install only — never the
  // peer a federation viewer window fronts.
  const isViewerWindow = isFederationViewerWindow();
  const [view, setView] = useState<AntigravityRuntimeView>({ kind: "loading" });

  // Evaluations overlap (launch, discovery refreshes, a finished install), and
  // a release check can wait on Google. Only the newest one may set the view,
  // or a check begun before an install would restore the old runtime.
  const generationRef = useRef(0);
  const evaluate = useCallback(async (): Promise<void> => {
    if (isViewerWindow) return;
    const request = desktopApi?.antigravitySetup;
    if (!request) return;
    const generation = ++generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    // A cache-only read: no discovery, no CLI spawn.
    const listed = await desktopApi?.listAcpAgents?.({ refresh: false });
    if (!isCurrent()) return;
    const entry = listed?.entries.find((candidate) => candidate.registryId === "antigravity");
    if (!entry || entry.enabled === false) {
      setView({ kind: "loading" });
      return;
    }
    const read = await request({ action: "read" });
    if (!read.ok || !isCurrent()) return;
    const local = antigravityRuntimeView({ runtime: read.runtime, entry });
    if (local.kind !== "installed" || !local.inUse) {
      setView(local);
      return;
    }
    const checked = await request({ action: "check-update" });
    if (!isCurrent()) return;
    setView(checked.ok
      ? antigravityRuntimeView({ runtime: checked.runtime ?? read.runtime, release: checked.release, entry })
      : local);
  }, [desktopApi, isViewerWindow]);
  const evaluateRef = useRef(evaluate);
  evaluateRef.current = evaluate;

  useEffect(() => {
    if (isViewerWindow) return;
    void evaluate().catch(() => undefined);
    // Discovery may not have named the active Antigravity yet at launch. The
    // Settings pane and Get started raise this after every discovery refresh;
    // main reuses a recent release check, so this costs no extra request.
    const onRefreshed = () => {
      void evaluateRef.current().catch(() => undefined);
    };
    window.addEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshed);
    return () => window.removeEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshed);
  }, [evaluate, isViewerWindow]);

  const install = useCallback(async (): Promise<ManagedInstallResult> => {
    const failed = {
      ok: false as const,
      message: "Could not finish setting up Antigravity. Try again or install it manually.",
    };
    const result = await desktopApi?.antigravitySetup?.({ action: "install" }).catch(() => failed)
      ?? failed;
    if (!result.ok) return { ok: false, message: result.message };
    return {
      ok: true,
      version: result.runtime?.status === "installed" ? result.runtime.runtime.version : undefined,
    };
  }, [desktopApi]);
  const onReady = useCallback(() => {
    void evaluateRef.current().catch(() => undefined);
  }, []);
  const item = useManagedRuntimeUpdate({
    desktopApi: isViewerWindow ? undefined : desktopApi,
    itemKey: "antigravity",
    runtime: "antigravity",
    product: "Antigravity",
    view: {
      currentVersion: view.kind === "installed" ? view.version : undefined,
      latestVersion: antigravityUpdateNoticeVersion(view),
      inUse: view.kind === "installed" && view.inUse,
    },
    install,
    onOpenSettings,
    onReady,
  });

  usePublishedUpdate(store, "antigravity", isViewerWindow ? undefined : item);
  return null;
}
