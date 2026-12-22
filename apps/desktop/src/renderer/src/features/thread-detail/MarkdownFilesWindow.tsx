import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import {
  formatArtifactApprovalReply,
  formatArtifactReviewReply,
  type ArtifactReviewComment,
  type ThreadArtifactDocument,
} from "@pwragent/shared/artifact-review";
import { fileViewerKind, type FilePreviewKind } from "@pwragent/shared/file-preview";
import { formatThreadFilePath } from "@pwragent/shared/path-display";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import { scopeDesktopApiToFederationTarget } from "../../lib/federation-desktop-api";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerFile,
  MarkdownFileViewerSnapshot,
} from "@pwragent/shared/contracts/settings";
import { AppIcon } from "../../components/AppIcon";
import { CloseIcon, PopoutIcon } from "../../icons";
import { useDesktopApi } from "../../lib/desktop-api";
import { getHomeDir, tildifyPath } from "../../lib/tildify-path";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { BrandLockup } from "../chrome/BrandLockup";
import { WindowControls } from "../chrome/WindowControls";
import { useMarkdownFileSource } from "./useMarkdownFileSource";
import { FileLinkContextMenu, type FileLinkMenuRequest } from "./FileLinkContextMenu";
import { SaveMarkdownCopy } from "./SaveMarkdownCopy";
import { useFilePreviewRead } from "./useFilePreviewRead";
import { FilePreviewBody, FilePreviewCopyButton } from "./FilePreview";
import { FileViewerHeader, splitFilePath } from "./FileViewerHeader";
import { HtmlFilePreview } from "./HtmlFilePreview";
import { PdfFilePreview } from "./PdfFilePreview";
import { ArtifactReviewerBody } from "./ArtifactReviewerBody";

export function MarkdownFilesWindow() {
  const desktopApi = useDesktopApi();
  const contextKey = useMemo(() => markdownFilesContextKeyFromHash(), []);
  const [snapshot, setSnapshot] = useState<MarkdownFileViewerSnapshot | undefined>();
  const { thread, federationTarget } = useMarkdownFileSource(snapshot?.context);
  const viewerApi = useMemo(() => scopeDesktopApiToFederationTarget(
    desktopApi,
    federationTarget && isRemoteFederationTarget(federationTarget)
      ? federationTarget : undefined,
  ), [desktopApi, federationTarget]);
  const selectedFile = useMemo(() => snapshot?.files.find(
    (file) => file.path === snapshot.selectedPath,
  ) ?? snapshot?.files[0], [snapshot]);
  const selectedPath = selectedFile?.path;
  const [menuState, setSidebarMenu] = useState<{
    source: MarkdownFileViewerSnapshot | undefined;
    menu: FileLinkMenuRequest;
  }>();
  // Only an action from this exact snapshot can use its owner and loaded content.
  const sidebarMenu = menuState?.source === snapshot ? menuState?.menu : undefined;
  const closeSidebarMenu = useCallback(() => setSidebarMenu(undefined), []);
  const menuFile = sidebarMenu?.target;
  const viewerKind = selectedFile?.viewerKind ?? fileViewerKind(selectedPath ?? "") ?? "markdown";
  // A PDF has its own owner-side read; it never goes through the text read.
  const pdfSelected = viewerKind === "pdf";
  const previewKind: FilePreviewKind = pdfSelected ? "markdown" : viewerKind;
  const activeReviewArtifact = useMemo<ThreadArtifactDocument | undefined>(() => {
    if (!selectedFile || previewKind !== "markdown" || pdfSelected) {
      return undefined;
    }
    if (selectedFile.artifact) {
      return selectedFile.artifact;
    }
    if (!snapshot?.artifactReview) {
      return undefined;
    }
    return {
      id: selectedFile.path,
      name: selectedFile.label,
      title: selectedFile.label.replace(/\.(?:md|markdown)$/i, ""),
      path: selectedFile.path,
      provider: "antigravity",
      updatedAtMs: 0,
    };
  }, [pdfSelected, previewKind, selectedFile, snapshot?.artifactReview]);
  // The HTML preview renders its permissions into the header row.
  const [headerControls, setHeaderControls] = useState<HTMLDivElement | null>(null);
  const markdownApplications = useMemo(
    () => applicationsSnapshotForEditor(snapshot),
    [snapshot],
  );
  const breadcrumbParts = useMemo(
    () => markdownFilesBreadcrumbParts(snapshot?.context),
    [snapshot?.context],
  );
  const readMarkdownFile = viewerApi?.readMarkdownFile;
  const loadState = useFilePreviewRead(
    readMarkdownFile,
    pdfSelected ? undefined : selectedPath,
    thread,
    federationTarget,
    snapshot?.openSequence,
  );
  const remoteSource = Boolean(federationTarget && isRemoteFederationTarget(federationTarget));

  useEffect(() => {
    if (!snapshot?.context.title) {
      return;
    }
    document.title = snapshot.context.title;
  }, [snapshot?.context.title]);

  useEffect(() => {
    if (!contextKey || !desktopApi?.readMarkdownFileViewerSnapshot) {
      return;
    }

    let cancelled = false;
    void desktopApi
      .readMarkdownFileViewerSnapshot({ contextKey })
      .then((response) => {
        if (!cancelled) {
          // An open notification can arrive before this initial read resolves.
          const next = response.snapshot;
          // Equal sequences describe the same open. The viewer may have
          // selected a different row since receiving the notification.
          setSnapshot((current) => current && (current.openSequence ?? 0) >= (next?.openSequence ?? 0)
            ? current
            : next);
        }
      })
      .catch((error: unknown) => {
        console.error("Failed to read markdown files snapshot", error);
      });

    return () => {
      cancelled = true;
    };
  }, [contextKey, desktopApi]);

  useEffect(() => {
    if (!desktopApi?.onMarkdownFileViewerSnapshotChanged) {
      return undefined;
    }

    return desktopApi.onMarkdownFileViewerSnapshotChanged((response) => {
      if (!contextKey || response.snapshot?.context.key !== contextKey) {
        return;
      }
      const next = response.snapshot;
      setSnapshot((current) => current?.openSequence !== undefined && next.openSequence !== undefined
        && current.openSequence >= next.openSequence ? current : next);
    });
  }, [contextKey, desktopApi]);

  const selectFile = useCallback(
    (file: MarkdownFileViewerFile) => {
      if (!snapshot) {
        return;
      }
      setSnapshot({
        ...snapshot,
        selectedPath: file.path,
      });
    },
    [snapshot],
  );

  const openLinkedFile = useCallback((path: string) => {
    if (!snapshot || !desktopApi?.openMarkdownFileViewer) {
      return;
    }
    void desktopApi
      .openMarkdownFileViewer({
        context: snapshot.context,
        editorApplication: snapshot.editorApplication,
        file: { path, label: path.split(/[\\/]/).filter(Boolean).pop() ?? path },
      })
      .catch((error: unknown) => {
        console.error("Failed to open linked file", error);
      });
  }, [desktopApi, snapshot]);

  const openFileInEditor = useCallback((file: MarkdownFileViewerFile) => {
    if (!viewerApi?.openApplication || !snapshot?.editorApplication) {
      return false;
    }
    void viewerApi
      .openApplication({
        applicationId: snapshot.editorApplication.id,
        kind: "editor",
        targetPath: file.path,
        targetLine: file.line,
        targetColumn: file.column,
      })
      .catch((error: unknown) => {
        console.error("Failed to open markdown file in editor", error);
      });
    return true;
  }, [viewerApi, snapshot?.editorApplication]);

  const sendArtifactReviewReply = useCallback(async (text: string): Promise<boolean> => {
    if (!thread || !viewerApi?.submitThreadReply) {
      return false;
    }
    const response = await viewerApi.submitThreadReply({
      backend: thread.backend,
      threadId: thread.threadId,
      input: [{ type: "text", text }],
    });
    return Boolean(response.queueEntryId);
  }, [thread, viewerApi]);

  const handleApproveArtifact = useCallback(
    async (note?: string): Promise<boolean> => {
      if (!activeReviewArtifact) {
        return false;
      }
      return await sendArtifactReviewReply(
        formatArtifactApprovalReply(activeReviewArtifact, note),
      );
    },
    [activeReviewArtifact, sendArtifactReviewReply],
  );

  const handleSendArtifactFeedback = useCallback(
    async (params: {
      comments: ArtifactReviewComment[];
      generalFeedback: string;
    }): Promise<boolean> => {
      if (!activeReviewArtifact) {
        return false;
      }
      const reply = formatArtifactReviewReply(activeReviewArtifact, params);
      return reply ? await sendArtifactReviewReply(reply) : false;
    },
    [activeReviewArtifact, sendArtifactReviewReply],
  );

  // A PDF here is a thread's retained copy: open only that, through the
  // owner's check, never an arbitrary path through the default handler.
  const openTranscriptPdf = viewerApi?.openTranscriptPdf;
  const openSelectedPdfWithOsDefault = useCallback(() => {
    if (!openTranscriptPdf || !selectedFile) {
      return;
    }
    void openTranscriptPdf({ path: selectedFile.path }).then(
      (response) => {
        if (!response.opened) {
          console.error("Failed to open the PDF in its default app", response.error);
        }
      },
      (error: unknown) => {
        console.error("Failed to open the PDF in its default app", error);
      },
    );
  }, [openTranscriptPdf, selectedFile]);

  const viewerDirectoryPaths = useMemo(() => {
    const context = snapshot?.context;
    if (!context) {
      return undefined;
    }
    const paths = [
      ...(context.directoryPaths ?? []),
      ...(context.projectPath ? [context.projectPath] : []),
    ]
      .map((directory) => directory.trim())
      .filter(Boolean);
    return paths.length > 0 ? [...new Set(paths)] : undefined;
  }, [snapshot?.context]);

  useEffect(() => {
    if (menuState && !sidebarMenu) closeSidebarMenu();
  }, [menuState, sidebarMenu, closeSidebarMenu]);

  const sidebar = useMemo(() => (
    <aside className="markdown-files-window__sidebar" aria-label={snapshot?.artifactReview ? "Thread artifacts" : "Open files"}>
      <p className="markdown-files-window__sidebar-label">
        {snapshot?.artifactReview ? "Artifacts" : "Files"}
      </p>
      <div className="markdown-files-window__file-list">
        {(snapshot?.files ?? []).map((file) => (
          <button
            key={file.path}
            type="button"
            className={[
              "markdown-files-window__file-button",
              "tooltip-target",
              file.path === selectedPath
                ? "markdown-files-window__file-button--active"
                : undefined,
            ]
              .filter(Boolean)
              .join(" ")}
            data-tooltip={tildifyPath(file.path)}
            onClick={() => selectFile(file)}
            onContextMenu={(event) => {
              if (file.viewerKind === "pdf" || fileViewerKind(file.path) !== "markdown") return;
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              setSidebarMenu({
                source: snapshot,
                menu: {
                  target: file,
                  canPreview: true,
                  trigger: event.currentTarget,
                  x: event.clientX || rect.left,
                  y: event.clientY || rect.bottom,
                },
              });
            }}
          >
            <span>{file.label}</span>
            <span>
              {formatThreadFilePath(
                file.path,
                viewerDirectoryPaths,
                remoteSource ? undefined : getHomeDir(),
              )}
            </span>
          </button>
        ))}
      </div>
    </aside>
  ), [snapshot, selectedPath, selectFile, viewerDirectoryPaths, remoteSource]);

  return (
    <div className="document-window markdown-files-window">
      {/* Not a landmark: the window is the Files view, and a named section
          would hold <main> inside another landmark. */}
      <div className="activity-screen">
        <header className="activity-titlebar">
          <BrandLockup variant="activity-titlebar" />
          <div
            className="activity-titlebar__breadcrumb"
            aria-label={breadcrumbParts.join(" > ")}
          >
            {breadcrumbParts.map((part, index) => (
              <Fragment key={`${part}:${index}`}>
                {index > 0 ? (
                  <span aria-hidden="true" className="activity-titlebar__separator">
                    ›
                  </span>
                ) : null}
                <span
                  className={
                    index === breadcrumbParts.length - 1
                      ? "activity-titlebar__current"
                      : "activity-titlebar__crumb"
                  }
                >
                  {part}
                </span>
              </Fragment>
            ))}
          </div>
          <div className="activity-titlebar__spacer" />
          <WindowControls />
        </header>

        <main className="markdown-files-window__shell">
          {sidebar}
          <FileLinkContextMenu
            desktopApi={viewerApi}
            editorApplication={snapshot?.editorApplication}
            context={snapshot?.context}
            menu={menuFile ? sidebarMenu : undefined}
            sidebar={{
              selected: menuFile === selectedFile,
              content: menuFile === selectedFile && loadState.status === "loaded" ? loadState.content : undefined,
            }}
            onClose={closeSidebarMenu}
            onOpenInEditor={openFileInEditor}
            onPreview={selectFile}
          />

          <article className="markdown-files-window__content">
            {activeReviewArtifact ? (
              <ArtifactReviewerBody
                artifact={activeReviewArtifact}
                loadState={loadState}
                applications={markdownApplications}
                desktopApi={viewerApi}
                directoryPaths={viewerDirectoryPaths}
                fileViewerContext={snapshot?.context}
                editorApplication={snapshot?.editorApplication}
                onApprove={thread && viewerApi?.submitThreadReply ? handleApproveArtifact : undefined}
                onSendFeedback={thread && viewerApi?.submitThreadReply ? handleSendArtifactFeedback : undefined}
                onOpenInEditor={
                  snapshot?.editorApplication && selectedFile
                    ? () => openFileInEditor(selectedFile)
                    : undefined
                }
              />
            ) : (
              <>
                <FileViewerHeader
              actions={(
                <>
                  {loadState.status === "loaded" ? (
                    <FilePreviewCopyButton
                      content={loadState.content}
                      desktopApi={viewerApi}
                      kind={previewKind}
                    />
                  ) : null}
                  {loadState.status === "loaded" && previewKind === "markdown" && selectedPath && viewerApi?.saveMarkdownCopy ? (
                    <SaveMarkdownCopy
                      key={selectedPath}
                      surface="window"
                      path={selectedPath}
                      content={loadState.content}
                      save={viewerApi.saveMarkdownCopy}
                      reveal={viewerApi.revealSavedMarkdownCopy}
                      platform={viewerApi.platform}
                    />
                  ) : null}
                  {/* The default app opens only a file named .pdf. */}
                  {pdfSelected && selectedFile && openTranscriptPdf && /\.pdf$/i.test(selectedFile.path) ? (
                    <button
                      type="button"
                      className="markdown-files-window__icon-button tooltip-target"
                      aria-label={`Open in default app: ${selectedFile.label}`}
                      data-tooltip="Open in default app"
                      onClick={openSelectedPdfWithOsDefault}
                    >
                      <PopoutIcon size={16} aria-hidden="true" />
                    </button>
                  ) : null}
                  {snapshot?.editorApplication && selectedFile && !pdfSelected ? (
                    <button
                      type="button"
                      className="markdown-files-window__icon-button"
                      aria-label={`Open file in ${snapshot.editorApplication.name}: ${selectedFile.label}`}
                      title={`Open file in ${snapshot.editorApplication.name}`}
                      onClick={() => openFileInEditor(selectedFile)}
                    >
                      <AppIcon
                        application={snapshot.editorApplication}
                        className="markdown-files-window__app-icon"
                        size={16}
                      />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="markdown-files-window__icon-button"
                    aria-label="Close window"
                    title="Close"
                    onClick={() => window.close()}
                  >
                    <CloseIcon size={18} aria-hidden="true" />
                  </button>
                </>
              )}
              controlsRef={setHeaderControls}
              desktopApi={viewerApi}
              headingLevel={1}
              kind={selectedFile ? viewerKind : undefined}
              path={selectedFile?.path}
              placeholder="No file selected"
            />

            <div
              className={[
                "markdown-files-window__markdown-scroll",
                previewKind === "markdown" ? undefined : "markdown-files-window__markdown-scroll--file",
                previewKind === "html" ? "markdown-files-window__markdown-scroll--html" : undefined,
                pdfSelected ? "markdown-files-window__markdown-scroll--pdf" : undefined,
              ].filter(Boolean).join(" ")}
            >
              {pdfSelected && selectedFile ? (
                <PdfFilePreview
                  key={selectedFile.path}
                  desktopApi={viewerApi}
                  label={selectedFile.label}
                  openSequence={snapshot?.openSequence}
                  path={selectedFile.path}
                />
              ) : null}
              {loadState.status === "loading" ? (
                <p className="markdown-files-window__status">Loading file…</p>
              ) : null}
              {loadState.status === "error" ? (
                <p className="markdown-files-window__status markdown-files-window__status--error">
                  {loadState.error}
                </p>
              ) : null}
              {loadState.status === "loaded" ? (previewKind === "html" && selectedFile ? (
                <HtmlFilePreview
                  key={selectedFile.path}
                  content={loadState.content}
                  desktopApi={viewerApi}
                  federationTarget={federationTarget}
                  label={selectedFile.label}
                  path={selectedFile.path}
                  thread={thread}
                  threadWorkspace={loadState.threadWorkspace}
                  controlsContainer={headerControls}
                  onOpenLocalFile={remoteSource ? undefined : openLinkedFile}
                />
              ) : previewKind !== "markdown" && previewKind !== "html" ? (
                <FilePreviewBody
                  content={loadState.content}
                  filePath={selectedFile?.path}
                  kind={previewKind}
                  targetEndLine={selectedFile?.endLine}
                  targetLine={selectedFile?.line}
                />
              ) : (
                <ThreadMarkdown
                  applications={markdownApplications}
                  className="markdown-files-window__markdown"
                  desktopApi={viewerApi}
                  directoryPaths={viewerDirectoryPaths}
                  fileViewerContext={snapshot?.context}
                  relativeLinkBase={selectedPath ? splitFilePath(selectedPath).folder || undefined : undefined}
                  text={loadState.content}
                />
              )) : null}
            </div>
              </>
            )}
          </article>
        </main>
      </div>
    </div>
  );
}

function markdownFilesContextKeyFromHash(): string | undefined {
  const hash = window.location.hash.replace(/^#/, "");
  if (!hash.startsWith("files/")) {
    return undefined;
  }

  return decodeURIComponent(hash.slice("files/".length));
}

function markdownFilesBreadcrumbParts(
  context: MarkdownFileViewerSnapshot["context"] | undefined,
): string[] {
  const projectLabel = projectLabelFromPath(context?.projectPath);
  const threadTitle = context?.threadTitle?.trim();

  const parts = [projectLabel, threadTitle, "Files"].filter(
    (part): part is string => Boolean(part),
  );
  return parts.length > 0 ? parts : ["Files"];
}

function projectLabelFromPath(projectPath: string | undefined): string | undefined {
  const label = projectPath?.split(/[\\/]/).filter(Boolean).at(-1)?.trim();
  return label || undefined;
}

function applicationsSnapshotForEditor(
  snapshot: MarkdownFileViewerSnapshot | undefined,
): DesktopApplicationsSnapshot | undefined {
  if (!snapshot?.editorApplication) {
    return undefined;
  }

  return {
    editors: [snapshot.editorApplication],
    terminals: [],
    preferredEditorId: {
      value: snapshot.editorApplication.id,
      source: "config",
    },
    preferredTerminalId: {
      value: "",
      source: "default",
    },
    gh: {
      enabled: { value: false, source: "default" },
      path: { value: "", source: "default" },
      discovery: { candidates: [] },
    },
    git: {
      path: { value: "", source: "default" },
      discovery: { candidates: [] },
    },
  };
}
