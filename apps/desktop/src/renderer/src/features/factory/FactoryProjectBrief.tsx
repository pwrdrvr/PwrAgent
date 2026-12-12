import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { MaterializeDirectoryLaunchpadResponse } from "@pwragent/shared/contracts/agent";
import type {
  LaunchpadWorkMode,
  NavigationLaunchpadDefaults,
  NavigationLaunchpadFileAttachment,
  NavigationLaunchpadImageAttachment,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FolderIcon, WorktreeIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { buildDirectoryReferenceMarkdown } from "../../lib/directory-references";
import { CompactComposer, type CompactComposerDraftRestore } from "../composer/CompactComposer";
import { ProjectPicker } from "../composer/ProjectPicker";

import {
  applyFactoryBriefSettingsPatch,
  factoryBriefImagesSupported,
  factoryBriefModelOption,
  factoryBriefModelSettings,
} from "./factory-brief-model";
import { rememberFactoryBriefHandoff } from "./factory-handoffs";
import { createFactoryTaskStart, readFactoryTaskSettings, type FactoryTaskSettings } from "./factory-start-task";
import { formatFactoryError } from "./prepare-for-merge";

const NO_BACKENDS: readonly BackendSummary[] = [];

export function projectBriefMessage(projectLabel: string, brief: string): string {
  return [
    `Draft a project specification for ${projectLabel} from this brief:`,
    brief.trim(),
    "Keep this pass planning-only: do not edit files or start implementation yet. Include the intended outcome, acceptance criteria, constraints, risks and open decisions in this thread. Raise one to-do card with a stable key summarizing the open decisions for me to review before implementation (omit unchecked items unless there are concrete decisions I must settle).",
  ].join("\n\n");
}

/** The turn's attachments: pasted screenshots as images, dropped files as local files. */
export function projectBriefAttachments(
  images: readonly NavigationLaunchpadImageAttachment[] = [],
  files: readonly NavigationLaunchpadFileAttachment[] = [],
): AppServerTurnInputItem[] {
  return [
    ...images.map((image) => ({ type: "image" as const, name: image.name, url: image.url })),
    ...files.map((file) => ({ type: "localFile" as const, name: file.label, path: file.path })),
  ];
}

export function FactoryProjectBrief({
  project,
  projects,
  projectActivity,
  onSelectProject,
  api,
  backends,
  initialBrief,
  initialBriefNonce,
  onOpenDecisions,
  onOpenBoard,
}: {
  project: FactoryProjectOption;
  /** Every project a brief can start in. Without it the project is fixed. */
  projects?: readonly FactoryProjectOption[];
  /** Last activity per project key, which orders the picker's recents. */
  projectActivity?: ReadonlyMap<string, number>;
  onSelectProject?: (projectKey: string) => void;
  api: DesktopApi;
  /** This machine's provider catalog, once read. */
  backends?: readonly BackendSummary[];
  initialBrief?: string;
  initialBriefNonce?: number;
  onOpenDecisions?: () => void;
  /** Shows the Board, where a delivered brief's specification lands. */
  onOpenBoard?: () => void;
}) {
  const [prevProjectKey, setPrevProjectKey] = useState(project.key);
  const [prevInitialNonce, setPrevInitialNonce] = useState(initialBriefNonce);
  // The editor owns the draft; a remount (new key) starts it empty, and a
  // restore loads a promoted backlog card into it once.
  const [composerKey, setComposerKey] = useState(0);
  const [draftRestore, setDraftRestore] = useState<CompactComposerDraftRestore | undefined>(() =>
    initialBrief ? emptyRestore(initialBriefNonce ?? 0, initialBrief) : undefined,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Paste and drop problems, kept apart from send failures so one never
  // clears the other.
  const [attachmentError, setAttachmentError] = useState<string>();
  const [thread, setThread] = useState<MaterializeDirectoryLaunchpadResponse>();
  const [sent, setSent] = useState(false);
  const [loaded, setLoaded] = useState<{ projectKey: string; value: FactoryTaskSettings }>();
  const [loadError, setLoadError] = useState<string>();
  const [settings, setSettings] = useState<NavigationLaunchpadDefaults>();
  const [workMode, setWorkMode] = useState<LaunchpadWorkMode>();
  const submitting = useRef(false);
  const requestSeqRef = useRef(0);
  const activeProjectKeyRef = useRef(project.key);
  activeProjectKeyRef.current = project.key;
  const projectRef = useRef(project);
  projectRef.current = project;
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  function resetDelivery() {
    setBusy(false);
    setError("");
    setThread(undefined);
    setSent(false);
    submitting.current = false;
    requestSeqRef.current += 1;
  }

  // Switching project keeps what the operator typed and pasted, but its
  // start settings are that project's own. A new promoted brief replaces
  // the draft, including when it arrives with a project change.
  const projectChanged = prevProjectKey !== project.key;
  const nonceChanged = initialBriefNonce !== undefined && initialBriefNonce !== prevInitialNonce;
  if (projectChanged || nonceChanged) {
    setPrevProjectKey(project.key);
    setPrevInitialNonce(initialBriefNonce);
    if (projectChanged) {
      setSettings(undefined);
      setWorkMode(undefined);
    }
    if (nonceChanged) {
      setComposerKey((key) => key + 1);
      setDraftRestore(initialBrief ? emptyRestore(initialBriefNonce, initialBrief) : undefined);
      setAttachmentError(undefined);
    }
    resetDelivery();
  }

  const canStart = Boolean(api.materializeDirectoryLaunchpad && api.submitThreadReply && api.getNavigationLaunchpadConfig);

  useEffect(() => {
    if (!canStart) return undefined;
    let cancelled = false;
    const projectKey = project.key;
    setLoadError(undefined);
    readFactoryTaskSettings(api, projectRef.current).then(
      (value) => { if (!cancelled) setLoaded({ projectKey, value }); },
      (cause: unknown) => {
        if (!cancelled) setLoadError(formatFactoryError(cause, "Could not read this project's thread defaults."));
      },
    );
    return () => { cancelled = true; };
  }, [api, canStart, project.key]);

  const projectDefaults = loaded?.projectKey === project.key ? loaded.value : undefined;
  const effectiveSettings = settings ?? projectDefaults?.settings;
  // Nothing is shown as chosen until the project's own work mode is known,
  // so the toggle never claims a mode the start will not use.
  const effectiveWorkMode: LaunchpadWorkMode | undefined = workMode
    ?? (projectDefaults ? projectDefaults.settings.workMode ?? "local" : undefined);
  // Once a thread exists, a retry delivers to it; its settings are fixed.
  const locked = busy || sent || Boolean(thread);
  // No catalog API at all: the pill still shows the project's own settings.
  const catalog = backends ?? (api.listBackends ? undefined : NO_BACKENDS);

  const patchSettings = useCallback((patch: Partial<NavigationLaunchpadDefaults>) => {
    if (!effectiveSettings) return;
    setSettings(applyFactoryBriefSettingsPatch(effectiveSettings, patch, catalog ?? []));
  }, [catalog, effectiveSettings]);

  const modelSettings = useMemo(() => factoryBriefModelSettings({
    settings: effectiveSettings,
    backends: catalog,
    disabled: locked,
    onPatch: patchSettings,
  }), [catalog, effectiveSettings, locked, patchSettings]);

  const imagesSupported = effectiveSettings && catalog
    ? factoryBriefImagesSupported(effectiveSettings, catalog)
    : undefined;
  useEffect(() => {
    if (imagesSupported !== false) setAttachmentError(undefined);
  }, [imagesSupported]);
  const imagesUnsupportedLabel = effectiveSettings && catalog
    ? factoryBriefModelOption(effectiveSettings, catalog)?.label ?? effectiveSettings.model
    : undefined;

  const pickerDirectories = useMemo(
    () => (projects ?? [project]).map((candidate) => ({
      key: candidate.key,
      kind: "directory" as const,
      label: candidate.label,
      path: candidate.path,
      latestUpdatedAt: projectActivity?.get(candidate.key),
    })),
    [project, projectActivity, projects],
  );
  const pickerValue = pickerDirectories.find((directory) => directory.key === project.key);

  if (!canStart) return null;

  const envFailure = Boolean(
    thread?.codexEnvironmentStartupFailure || thread?.codexSkillProfilePersistenceFailure,
  );

  async function submit(
    text: string,
    images: NavigationLaunchpadImageAttachment[] = [],
    files: NavigationLaunchpadFileAttachment[] = [],
  ): Promise<boolean> {
    if (submitting.current || envFailure) return false;
    const trimmed = text.trim();
    if (!trimmed) {
      setError(`Describe what ${project.label} should deliver.`);
      return false;
    }
    submitting.current = true;
    const requestedProjectKey = project.key;
    const seq = ++requestSeqRef.current;
    const isCurrent = () => mountedRef.current
      && activeProjectKeyRef.current === requestedProjectKey
      && requestSeqRef.current === seq;
    setBusy(true);
    setError("");
    try {
      const references = files
        .map((file) => buildDirectoryReferenceMarkdown({ label: file.label, path: file.path }))
        .join("\n");
      const message = projectBriefMessage(project.label, references ? `${trimmed}\n\n${references}` : trimmed);
      const attachments = projectBriefAttachments(images, files);
      let activeThread = thread;
      if (activeThread) {
        await api.submitThreadReply!({
          backend: activeThread.backend,
          threadId: activeThread.threadId,
          input: [{ type: "text", text: message }, ...attachments],
        });
      } else {
        // A send that beats the settings read waits for it rather than failing.
        const defaults = projectDefaults ?? await readFactoryTaskSettings(api, project);
        if (!isCurrent()) return false;
        if (!projectDefaults) {
          setLoaded({ projectKey: requestedProjectKey, value: defaults });
          setLoadError(undefined);
        }
        const start = createFactoryTaskStart(api, project, {
          ...defaults,
          settings: {
            ...(effectiveSettings ?? defaults.settings),
            workMode: workMode ?? defaults.settings.workMode ?? "local",
          },
        });
        const isolated = (workMode ?? defaults.settings.workMode) === "worktree";
        const result = await start(message, isolated, attachments);
        activeThread = result;
        if (isCurrent()) setThread(result);
        const failure = result.turnStartFailure ?? result.codexEnvironmentStartupFailure ?? result.codexSkillProfilePersistenceFailure;
        if (failure) {
          void rememberFactoryBriefHandoff(project.key, trimmed, buildThreadUrl(result), "attention");
          throw new Error(failure.message);
        }
      }
      void rememberFactoryBriefHandoff(project.key, trimmed, buildThreadUrl(activeThread), "started");
      if (isCurrent()) {
        setSent(true);
        setAttachmentError(undefined);
      }
      return true;
    } catch (cause) {
      if (isCurrent()) {
        setError(formatFactoryError(cause, "Could not send the project brief."));
      }
      return false;
    } finally {
      if (isCurrent()) {
        submitting.current = false;
        setBusy(false);
      }
    }
  }

  const openThread = () => {
    if (!thread || !api.openFactoryThread) return;
    const requestedProjectKey = project.key;
    void api.openFactoryThread(buildThreadUrl(thread)).catch((cause: unknown) => {
      if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
        setError(formatFactoryError(cause, "Could not open planning thread."));
      }
    });
  };

  return (
    <section className="factory-preparation factory-brief" aria-label="New project brief">
      <p className="factory-preparation-intro">
        Starts a planning thread in <strong>{project.label}</strong> without editing code. The agent drafts the intended outcome, acceptance criteria, constraints, risks, and open decisions, then raises a review card in Project to-dos before implementation begins.
      </p>
      <h3 className="factory-brief-heading">What should {project.label} deliver?</h3>
      {sent ? null : (
        <div className="factory-brief-composer" data-testid="factory-brief-composer">
          <div aria-label="Planning thread workspace" className="composer__launchpad-bar" role="group">
            <ProjectPicker
              value={pickerValue}
              directories={pickerDirectories}
              portal
              disabled={locked || !onSelectProject || pickerDirectories.length < 2}
              onSelect={(directory) => onSelectProject?.(directory.key)}
            />
            <div aria-label="Workspace mode" className="composer__checkout-toggle" data-value={effectiveWorkMode} role="group">
              <button
                type="button"
                aria-pressed={effectiveWorkMode === "local"}
                className={`composer__checkout-option${effectiveWorkMode === "local" ? " is-active" : ""}`}
                data-work-mode="local"
                disabled={locked || !effectiveWorkMode}
                onClick={() => setWorkMode("local")}
              >
                <FolderIcon size={12} aria-hidden="true" />
                <span>Local</span>
              </button>
              <button
                type="button"
                aria-pressed={effectiveWorkMode === "worktree"}
                className={`composer__checkout-option${effectiveWorkMode === "worktree" ? " is-active" : ""}`}
                data-work-mode="worktree"
                disabled={locked || !effectiveWorkMode}
                onClick={() => setWorkMode("worktree")}
              >
                <WorktreeIcon size={12} aria-hidden="true" />
                <span>New worktree</span>
              </button>
            </div>
          </div>
          <CompactComposer
            key={composerKey}
            className="factory-brief-compact"
            threadTitle={project.label}
            label={`What should ${project.label} deliver?`}
            placeholder={`Describe the outcome, constraints, and acceptance evidence for ${project.label}. Paste or drop screenshots to include them.`}
            sendLabel="Draft specification"
            disabled={busy || envFailure}
            draftRestore={draftRestore}
            onDraftRestoreApplied={() => setDraftRestore(undefined)}
            executionMode={effectiveSettings?.executionMode}
            modelSettings={modelSettings}
            imagesSupported={imagesSupported}
            codexAudioSupported={effectiveSettings?.backend === "codex"
              ? Boolean(catalog && factoryBriefModelOption(effectiveSettings, catalog)?.supportsAudio) : undefined}
            imagesUnsupportedLabel={imagesUnsupportedLabel}
            fetchLinearPastedImages={api.fetchLinearPastedImages}
            getPathForFile={api.getPathForFile}
            normalizeImageForUpload={api.normalizeImageForUpload}
            onAttachmentError={setAttachmentError}
            onSend={submit}
          />
        </div>
      )}
      <div className="factory-actions">
        {sent ? (
          <span className="factory-card-pill" data-tone="success" role="status">
            Brief delivered to the planning thread.
          </span>
        ) : null}
        {thread && api.openFactoryThread ? (
          <button
            type="button"
            className={sent ? "button button--primary" : "button button--secondary"}
            onClick={openThread}
          >
            Open planning thread
          </button>
        ) : null}
        {/* After delivery the planning thread is the one next step; the rest are links. */}
        {sent && onOpenBoard ? (
          <button type="button" className="factory-link-btn" onClick={onOpenBoard}>
            View on Board
          </button>
        ) : null}
        {sent && onOpenDecisions ? (
          <button type="button" className="factory-link-btn" onClick={onOpenDecisions}>
            View Project to-dos
          </button>
        ) : null}
        {thread && !busy ? (
          <button
            className={sent ? "factory-link-btn" : "button button--secondary"}
            type="button"
            onClick={() => {
              setComposerKey((key) => key + 1);
              setDraftRestore(undefined);
              resetDelivery();
            }}
          >
            Another brief
          </button>
        ) : null}
      </div>
      {attachmentError ? <p role="alert" className="factory-warning">{attachmentError}</p> : null}
      {error || loadError ? <p role="alert" className="factory-warning">{error || loadError}</p> : null}
    </section>
  );
}

function emptyRestore(id: number, draft: string): CompactComposerDraftRestore {
  return { id, draft, imageAttachments: [], fileAttachments: [] };
}
