import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DesktopCodexVersionAdvisory,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import {
  CODEX_USER_UPDATE_ACTIVE_PHASES,
  type CodexUserUpdateState,
} from "../../../../shared/codex-user-update";
import type { ManagedRuntimeProgress } from "../../../../shared/managed-runtime-progress";
import { OPENAI_CODEX_RELEASES_URL } from "../../lib/codex-release-channel";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { isFederationViewerWindow } from "../../lib/federation-window";
import { openExternalUrl } from "../../lib/open-external-url";
import { codexInstallOffer } from "../onboarding/get-started-agents";
import { useManagedRuntimeProgress } from "../settings/ManagedRuntimeProgress";
import { useOpenAiCodexInstall } from "../settings/useOpenAiCodexInstall";
import { codexUpdateAction } from "./codex-update-action";
import {
  buildCodexUpdateItem,
  codexUpdateAdvisoryDismissKey,
  codexUpdateOfferDismissKey,
  codexUpdateRunDismissKey,
  type CodexRequest,
} from "./codex-update-item";
import type { UpdatesStore } from "./updates-store";
import { usePublishedUpdate } from "./usePublishedUpdate";

/**
 * Codex's row in the Updates tray. Two things can be said about one Codex:
 * a newer stock release exists, and this one is too old for the newest
 * models. They are one row, with one action.
 *
 * The version advisory comes from the settings snapshot the window already
 * holds, so it adds no probe: discovery has already run the version check.
 */
export function CodexUpdateSource(props: {
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "onManagedRuntimeProgress"
    | "readManagedRuntimeProgress"
    | "refreshCodexDiscovery"
    | "readCodexUserUpdate"
    | "startCodexUserUpdate"
    | "onCodexUserUpdate"
  >;
  snapshot?: DesktopSettingsSnapshot;
  store: UpdatesStore;
  onOpenSettings: () => void;
  onCheckManagedBuildUpdates?: () => Promise<void>;
  /** Re-read settings and models once OpenAI's Codex is installed. */
  onOpenAiCodexInstalled?: () => Promise<void>;
}) {
  const { onCheckManagedBuildUpdates, onOpenSettings, store } = props;
  // Codex version advisories and installers act on this local machine only —
  // never the peer a federation viewer window fronts.
  const isViewerWindow = isFederationViewerWindow();
  const desktopApi = isViewerWindow ? undefined : props.desktopApi;
  const snapshot = isViewerWindow ? undefined : props.snapshot;
  const latestAdvisory = snapshot?.models?.codex?.versionAdvisory;
  // Every settings write hands back a new snapshot, so the advisory is a new
  // object each time even when nothing in it changed. Keep the first one for
  // as long as its content holds, or every unrelated save would publish.
  const advisoryKey = latestAdvisory ? JSON.stringify(latestAdvisory) : undefined;
  const stableAdvisory = useRef<{
    key: string | undefined;
    value: DesktopCodexVersionAdvisory | undefined;
  }>({ key: undefined, value: undefined });
  if (stableAdvisory.current.key !== advisoryKey) {
    stableAdvisory.current = { key: advisoryKey, value: latestAdvisory };
  }
  const advisory = stableAdvisory.current.value;

  const userUpdate = useCodexUserUpdate(
    desktopApi,
    `${codexIdentity(snapshot) ?? ""}|${advisoryKey ?? ""}`,
  );
  const openAi = useOpenAiCodexInstall({
    desktopApi,
    discoveryIntent: "settings-user-action",
    onInstalled: props.onOpenAiCodexInstalled,
  });
  // The install or build check this row last asked for. Its result stays here
  // after the new Codex clears the advisory that offered it.
  const [request, setRequest] = useState<CodexRequest>();
  const requestInFlight = useRef(false);
  const customProgress = useManagedRuntimeProgress(desktopApi, "codex", {
    installing: request?.kind === "custom" && !request.done,
  });
  const requestProgress = request?.kind === "openai"
    ? openAi.progress
    : request?.kind === "custom" ? customProgress : undefined;
  const settled = useSettledProgress(requestProgress, request?.startedAt);
  // Held in memory: closing the row silences it for this launch, and a Codex
  // that is still old asks again at the next one. It is about models the
  // operator cannot see, so it should not quietly stay gone.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const retire = useCallback((keys: readonly string[]) => {
    setDismissed((previous) => new Set([...previous, ...keys]));
  }, []);

  const { state, start, clearError } = userUpdate;
  const runId = state?.run?.id;
  const offeredVersion = state?.offer?.latestVersion;
  const targetVersion = state?.run?.targetVersion;
  const advisedVersion = advisory?.version;
  const onDismiss = useCallback(() => {
    // Everything this row was saying, or the next of it would take its place.
    retire([
      ...(runId === undefined ? [] : [codexUpdateRunDismissKey(runId)]),
      ...[offeredVersion, targetVersion].flatMap((version) =>
        version ? [codexUpdateOfferDismissKey(version)] : []),
      ...(advisedVersion ? [codexUpdateAdvisoryDismissKey(advisedVersion)] : []),
    ]);
    setRequest(undefined);
    clearError();
  }, [advisedVersion, clearError, offeredVersion, retire, runId, targetVersion]);
  const onUpdate = useCallback(() => {
    setRequest(undefined);
    void start();
  }, [start]);
  const { install: installOpenAi } = openAi;
  const ask = useCallback(async (kind: CodexRequest["kind"], run: () => Promise<void>) => {
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    if (runId !== undefined) retire([codexUpdateRunDismissKey(runId)]);
    clearError();
    setRequest({ kind, startedAt: Date.now(), done: false });
    let error: string | undefined;
    try {
      await run();
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    requestInFlight.current = false;
    setRequest((current) => current && { ...current, done: true, ...(error ? { error } : {}) });
  }, [clearError, retire, runId]);
  const onInstall = useCallback(() => void ask("openai", installOpenAi), [ask, installOpenAi]);
  const onCheck = useMemo(
    () => onCheckManagedBuildUpdates
      ? () => void ask("custom", onCheckManagedBuildUpdates)
      : undefined,
    [ask, onCheckManagedBuildUpdates],
  );
  const onCopyCommand = useCallback((command: string) => {
    void copyText(command, desktopApi);
  }, [desktopApi]);

  const run = state?.run;
  const userUpdateRunning = userUpdate.starting
    || (run !== undefined && CODEX_USER_UPDATE_ACTIVE_PHASES.has(run.phase));
  // One way out: the Codex's own installer when PwrAgent can run it;
  // otherwise the same OpenAI install Get started offers, never over a path
  // the operator chose. PwrAgent's own installs keep their own guidance.
  const action = codexUpdateAction({
    installer: advisory?.installer,
    installOffer: codexInstallOffer({ snapshot, discovering: false })?.reason,
    canInstallOpenAi: desktopApi?.refreshCodexDiscovery !== undefined,
    canStartUserUpdate: desktopApi?.startCodexUserUpdate !== undefined,
    userUpdate: {
      loaded: userUpdate.loaded,
      canRunUpdate: state?.offer?.canRunUpdate === true,
      running: userUpdateRunning,
    },
  });
  const waitingForIdle = snapshot?.runtime?.tokenMiser?.managedCodex?.state === "pending-switch";
  const item = useMemo(() => buildCodexUpdateItem({
    advisory,
    action,
    user: {
      state,
      loaded: userUpdate.loaded,
      starting: userUpdate.starting,
      error: userUpdate.error,
    },
    request: request && openAi.error && request.kind === "openai"
      ? { ...request, error: openAi.error }
      : request,
    settled,
    openAiProgress: openAi.progress,
    customProgress,
    waitingForIdle,
    dismissed,
    onUpdate,
    onInstall,
    onCheck,
    onCopyCommand,
    onOpenReleases: () => openExternalUrl(OPENAI_CODEX_RELEASES_URL),
    onOpenSettings,
    onDismiss,
  }), [
    action, advisory, customProgress, dismissed, onCheck, onCopyCommand, onDismiss, onInstall,
    onOpenSettings, onUpdate, openAi.error, openAi.progress, request, settled, state,
    userUpdate.error, userUpdate.loaded, userUpdate.starting, waitingForIdle,
  ]);

  usePublishedUpdate(store, "codex", isViewerWindow ? undefined : item);
  return null;
}

/** Changes when the launched Codex does, so the offer is read again. */
function codexIdentity(snapshot: DesktopSettingsSnapshot | undefined): string | undefined {
  const discovery = snapshot?.models?.codex?.discovery;
  if (!discovery?.selectedCommand) return undefined;
  const version = discovery.candidates.find((candidate) => candidate.selected)?.version ?? "";
  return `${discovery.selectedCommand}\0${version}`;
}

/**
 * How a request's download ended. The progress itself stops reporting a
 * finished build a few seconds later, before the operator has to have read it.
 */
function useSettledProgress(
  progress: ManagedRuntimeProgress | undefined,
  startedAt: number | undefined,
): ManagedRuntimeProgress | undefined {
  const [kept, setKept] = useState<ManagedRuntimeProgress>();
  const current = startedAt !== undefined
    && progress !== undefined
    && (progress.phase === "ready" || progress.phase === "failed")
    && progress.updatedAt >= startedAt
    ? progress
    : undefined;
  useEffect(() => {
    if (current) setKept(current);
  }, [current]);
  if (current) return current;
  return startedAt !== undefined && kept && kept.updatedAt >= startedAt ? kept : undefined;
}

/**
 * #4666's update of a user-installed Codex, as main reports
 * it: the offer, the run, and the start action. Read again when the Codex
 * PwrAgent launches changes.
 */
function useCodexUserUpdate(
  desktopApi: Pick<DesktopApi, "readCodexUserUpdate" | "startCodexUserUpdate" | "onCodexUserUpdate"> | undefined,
  launchKey: string | undefined,
) {
  const [state, setState] = useState<CodexUserUpdateState>();
  const [read, setRead] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  // Counts pushed states and start replies, so a read that resolves after one
  // does not replace the newer state with its older answer.
  const newer = useRef(0);
  useEffect(() => desktopApi?.onCodexUserUpdate?.((next) => {
    newer.current += 1;
    setState(next);
    // A start error describes the state it was pressed in; a newer one
    // replaces it.
    setError(undefined);
  }), [desktopApi]);
  useEffect(() => {
    let current = true;
    const newerBefore = newer.current;
    void desktopApi?.readCodexUserUpdate?.()
      .then((next) => {
        if (current && newer.current === newerBefore) setState(next);
      })
      .catch(() => undefined)
      .finally(() => {
        if (current) setRead(true);
      });
    return () => {
      current = false;
    };
  }, [desktopApi, launchKey]);
  const start = useCallback(async () => {
    if (!desktopApi?.startCodexUserUpdate || inFlight.current) return;
    inFlight.current = true;
    setStarting(true);
    setError(undefined);
    try {
      const started = await desktopApi.startCodexUserUpdate(state?.offerId);
      newer.current += 1;
      setState(started);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      inFlight.current = false;
      setStarting(false);
    }
  }, [desktopApi, state?.offerId]);
  // A window that cannot read the state has nothing to wait for.
  const loaded = read || desktopApi?.readCodexUserUpdate === undefined;
  const clearError = useCallback(() => setError(undefined), []);
  return { state, loaded, starting, error, start, clearError };
}
