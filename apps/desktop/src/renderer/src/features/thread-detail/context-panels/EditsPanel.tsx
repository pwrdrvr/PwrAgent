import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  AppServerThreadOutputFile,
  AppServerBackendKind,
  AppServerThreadActivityDetail,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadArtifactRecord } from "@pwragent/shared/thread-artifacts";
import type { DesktopApplicationDiscoveryCandidate } from "@pwragent/shared/contracts/settings";
import type {
  EditGroupCommitState,
  WorktreeOtherChangeEntry,
  WorktreeOtherChangeStatus,
  WorktreeUnpublishedCommit,
  WorktreeUnpublishedCommitFile,
} from "@pwragent/shared/contracts/navigation";
import { ArrowUpIcon, EditorIcon } from "../../../icons";
import type { DesktopApi } from "../../../lib/desktop-api";
import { formatFileSize } from "../../../lib/format-bytes";
import { useViewportTooltip } from "../../../lib/useViewportTooltip";
import { DiffStat } from "../../../lib/DiffStat";
import {
  EditedFileGroupList,
  EditedFileViewToggle,
  type EditedFileGroupView,
} from "../EditedFileGroupList";
import { TranscriptDiff } from "../TranscriptDiff";
import {
  flattenEditedFileGroups,
  type EditedFileGroup,
} from "../edited-file-groups";
import type { EditedFilesDock } from "./context-tab";
import {
  commitFileImageEntry,
  isPreviewableImage,
  otherChangeImageEntry,
  type ImageDiffEntry,
  type ImageDiffStop,
} from "../image-diff/image-diff-model";
import { createImagePreviewStore, type ImagePreviewStore } from "../image-diff/image-preview-store";
import {
  ImageDiffContext,
  ImageDiffPreview,
  useImageDiffController,
  type ImageDiffController,
} from "../image-diff/ImageDiffPreview";
import { ImageDiffLightbox } from "../image-diff/ImageDiffLightbox";
import { ThreadOutputFiles } from "../ThreadOutputFiles";
import { ThreadArtifactsSection } from "./ThreadArtifactsSection";

type EditsPanelProps = {
  backend?: AppServerBackendKind;
  threadId?: string;
  /** Published, updated, read, and deleted artifacts for the open thread (newest first). */
  artifacts?: readonly ThreadArtifactRecord[];
  outputFiles?: readonly AppServerThreadOutputFile[];
  /** Incremented when a turn-card overflow link asks to jump to the Artifacts section. */
  artifactsRevealKey?: number;
  /** Newest-first accumulated edited-file groups for the open thread. */
  groups: EditedFileGroup[];
  /** Git commit lifecycle per group key, from `useEditCommitStates`. */
  commitStatesByKey?: Record<string, EditGroupCommitState>;
  /** Absolute worktree root, for repo-relative paths on expanded file rows. */
  worktreeRoot?: string;
  /** Open an edited file (absolute path) in the editor / OS default. */
  onOpenFile?: (absolutePath: string) => void;
  /** Resolved preferred editor, for the per-row open-in-editor icon. */
  preferredEditor?: DesktopApplicationDiscoveryCandidate;
  /** Scroll the transcript to a group's turn position (timestamp click). */
  onScrollToTurn?: (turnId: string, turnTimeMs?: number) => void;
  dock: EditedFilesDock;
  onDockChange: (dock: EditedFilesDock) => void;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "listWorktreeOtherChanges"
    | "getWorktreeOtherChangeDiff"
    | "listWorktreeUnpublishedCommits"
    | "getWorktreeUnpublishedCommitDiff"
    | "readWorktreeImage"
  >;
  workingStateRefreshKey?: string;
};

const OTHER_CHANGES_MAX_FILES = 50;
const OTHER_CHANGE_DIFF_MAX_BYTES = 200_000;
const UNPUBLISHED_COMMITS_MAX = 20;
const UNPUBLISHED_COMMIT_FILES_MAX = 50;

function isAbsolutePathLike(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/");
}

function toWorktreeAbsolutePath(
  path: string,
  worktreeRoot?: string,
): string | undefined {
  const trimmed = path.trim();
  if (!trimmed) {
    return undefined;
  }
  if (isAbsolutePathLike(trimmed)) {
    return trimmed;
  }
  const root = worktreeRoot?.trim().replace(/[\\/]+$/, "");
  if (!root) {
    return undefined;
  }
  return `${root}/${trimmed.replace(/^[\\/]+/, "")}`;
}

function collectEditedPaths(
  groups: readonly EditedFileGroup[],
  worktreeRoot?: string,
): string[] {
  return [
    ...new Set(
      groups.flatMap((group) =>
        group.details
          .map((detail) => detail.path?.trim())
          .filter((path): path is string => Boolean(path)),
      ),
    ),
  ].flatMap((path) => {
    const absolutePath = toWorktreeAbsolutePath(path, worktreeRoot);
    return absolutePath ? [absolutePath] : [path];
  });
}

function useOtherWorktreeChanges(params: {
  desktopApi?: Pick<DesktopApi, "listWorktreeOtherChanges">;
  worktreeRoot?: string;
  editedPaths: readonly string[];
  refreshKey?: string;
}) {
  const [state, setState] = useState<{
    changes: WorktreeOtherChangeEntry[];
    totalChanges: number;
    truncated: boolean;
    loading: boolean;
  }>({
    changes: [],
    totalChanges: 0,
    truncated: false,
    loading: false,
  });
  const sortedEditedPaths = useMemo(
    () => [...params.editedPaths].sort(),
    [params.editedPaths],
  );
  const editedPathSignature = useMemo(
    () => JSON.stringify(sortedEditedPaths),
    [sortedEditedPaths],
  );

  useEffect(() => {
    const listChanges = params.desktopApi?.listWorktreeOtherChanges;
    const worktreePath = params.worktreeRoot?.trim();
    if (!listChanges || !worktreePath) {
      setState({ changes: [], totalChanges: 0, truncated: false, loading: false });
      return;
    }

    let cancelled = false;
    setState((current) => ({ ...current, loading: true }));
    void listChanges({
      worktreePath,
      excludePaths: sortedEditedPaths,
      maxFiles: OTHER_CHANGES_MAX_FILES,
    })
      .then((response) => {
        if (!cancelled) {
          setState({
            changes: response.changes,
            totalChanges: response.totalChanges,
            truncated: response.truncated,
            loading: false,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState({ changes: [], totalChanges: 0, truncated: false, loading: false });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    params.desktopApi?.listWorktreeOtherChanges,
    params.worktreeRoot,
    editedPathSignature,
    sortedEditedPaths,
    params.refreshKey,
  ]);

  return state;
}

function useUnpublishedCommits(params: {
  backend?: AppServerBackendKind;
  desktopApi?: Pick<DesktopApi, "listWorktreeUnpublishedCommits">;
  threadId?: string;
  worktreeRoot?: string;
  refreshKey?: string;
}) {
  const [state, setState] = useState<{
    commits: WorktreeUnpublishedCommit[];
    totalCommits: number;
    truncated: boolean;
    loading: boolean;
    worktreePath?: string;
  }>({ commits: [], totalCommits: 0, truncated: false, loading: false });

  useEffect(() => {
    const listCommits = params.desktopApi?.listWorktreeUnpublishedCommits;
    const worktreePath = params.worktreeRoot?.trim();
    if (!listCommits || !worktreePath) {
      setState({ commits: [], totalCommits: 0, truncated: false, loading: false });
      return;
    }

    let cancelled = false;
    setState((current) =>
      current.worktreePath === worktreePath
        ? { ...current, loading: true }
        : {
            commits: [],
            totalCommits: 0,
            truncated: false,
            loading: true,
            worktreePath,
          },
    );
    void listCommits({
      backend: params.backend,
      threadId: params.threadId,
      worktreePath,
      maxCommits: UNPUBLISHED_COMMITS_MAX,
      maxFilesPerCommit: UNPUBLISHED_COMMIT_FILES_MAX,
    })
      .then((response) => {
        if (!cancelled) {
          setState({
            commits: response.commits,
            totalCommits: response.totalCommits,
            truncated: response.truncated,
            loading: false,
            worktreePath,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState((current) =>
            current.worktreePath === worktreePath
              ? { ...current, loading: false }
              : {
                  commits: [],
                  totalCommits: 0,
                  truncated: false,
                  loading: false,
                  worktreePath,
                },
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    params.desktopApi?.listWorktreeUnpublishedCommits,
    params.backend,
    params.refreshKey,
    params.threadId,
    params.worktreeRoot,
  ]);

  return state;
}

function useCurrentEditedFileDetails(params: {
  desktopApi?: Pick<DesktopApi, "getWorktreeOtherChangeDiff">;
  enabled: boolean;
  groups: readonly EditedFileGroup[];
  refreshKey?: string;
  worktreeRoot?: string;
}) {
  const fallbackDetails = useMemo(
    () => flattenEditedFileGroups(params.groups),
    [params.groups],
  );
  const editedPaths = useMemo(
    () => collectEditedPaths(params.groups, params.worktreeRoot).sort(),
    [params.groups, params.worktreeRoot],
  );
  const editedPathSignature = useMemo(
    () => JSON.stringify(editedPaths),
    [editedPaths],
  );
  const [details, setDetails] = useState<
    AppServerThreadActivityDetail[] | undefined
  >();

  useEffect(() => {
    const getDiff = params.desktopApi?.getWorktreeOtherChangeDiff;
    const worktreePath = params.worktreeRoot?.trim();
    if (!params.enabled || !getDiff || !worktreePath || editedPaths.length === 0) {
      setDetails(undefined);
      return;
    }

    let cancelled = false;
    setDetails([]);
    void Promise.all(
      editedPaths.map(async (filePath) => ({
        filePath,
        response: await getDiff({
          worktreePath,
          path: filePath,
          maxBytes: OTHER_CHANGE_DIFF_MAX_BYTES,
        }).catch(() => ({ detail: undefined })),
      })),
    ).then((results) => {
      if (cancelled) {
        return;
      }

      const currentByPath = new Map<string, AppServerThreadActivityDetail>();
      for (const result of results) {
        const detail = result.response.detail;
        if (detail?.fileDiff) {
          currentByPath.set(normalizePath(result.filePath), detail);
        }
      }
      if (currentByPath.size === 0) {
        setDetails([]);
        return;
      }

      setDetails(
        fallbackDetails.flatMap((detail) => {
          const detailPath = detail.path?.trim();
          if (!detailPath) {
            return [];
          }
          const absolutePath = toWorktreeAbsolutePath(
            detailPath,
            params.worktreeRoot,
          );
          const current = absolutePath
            ? currentByPath.get(normalizePath(absolutePath))
            : undefined;
          return current?.fileDiff
            ? [
                {
                  ...detail,
                  path: current.path ?? detail.path,
                  status: current.status ?? detail.status,
                  fileDiff: current.fileDiff,
                },
              ]
            : [];
        }),
      );
    });

    return () => {
      cancelled = true;
    };
  }, [
    editedPathSignature,
    editedPaths,
    fallbackDetails,
    params.desktopApi?.getWorktreeOtherChangeDiff,
    params.enabled,
    params.refreshKey,
    params.worktreeRoot,
  ]);

  return details;
}

function statusAction(status: WorktreeOtherChangeStatus): string {
  switch (status) {
    case "added":
    case "untracked":
      return "Add";
    case "copied":
      return "Copy";
    case "deleted":
      return "Delete";
    case "modified":
    case "typechange":
      return "Update";
    case "renamed":
      return "Rename";
    default:
      return "Update";
  }
}

function basename(repoPath: string): string {
  const normalized = repoPath.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").filter(Boolean).pop() ?? repoPath;
}

function otherChangeLabel(change: WorktreeOtherChangeEntry): string {
  return `${statusAction(change.status)} ${basename(change.repoPath)}`;
}

function otherChangesSummary(totalChanges: number): string {
  return `Other ${totalChanges.toLocaleString()} ${
    totalChanges === 1 ? "file" : "files"
  }`;
}

function FileSizeStat(props: { bytes: number }) {
  const label = formatFileSize(props.bytes);
  if (!label) {
    return null;
  }
  return (
    <span className="diff-stat diff-stat--chip file-size-stat" aria-label={label}>
      {label}
    </span>
  );
}

/**
 * The panel's image previews: one store for the life of the panel, re-reading
 * the working tree and HEAD whenever the working state refreshes, and the
 * lightbox's position when one is open.
 */
function useImageDiffs(params: {
  readWorktreeImage?: DesktopApi["readWorktreeImage"];
  refreshKey?: string;
}) {
  const { readWorktreeImage, refreshKey } = params;
  // Created by the effect that disposes it, not by a memo: StrictMode runs
  // every cleanup once on mount, and disposing a memoized store revoked every
  // preview URL while the panel went on using it.
  const [store, setStore] = useState<ImagePreviewStore>();
  useEffect(() => {
    if (!readWorktreeImage) {
      setStore(undefined);
      return;
    }
    const created = createImagePreviewStore(readWorktreeImage);
    setStore(created);
    return () => created.dispose();
  }, [readWorktreeImage]);
  const [generation, setGeneration] = useState(0);
  const lastRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (!store || lastRefreshKey.current === refreshKey) return;
    lastRefreshKey.current = refreshKey;
    // Not cancelled by a newer key: a round that swapped a side must still
    // repaint, or the next round finds nothing changed and never does.
    void store.revalidateMutable().then((changed) => {
      if (changed) setGeneration((current) => current + 1);
    });
  }, [refreshKey, store]);
  const [lightbox, setLightbox] = useState<ImageDiffStop>();
  const closeLightbox = useCallback(() => setLightbox(undefined), []);
  const controller = useMemo<ImageDiffController | undefined>(
    () => store
      ? { store, generation, open: (entryKey, item) => setLightbox({ entryKey, item }) }
      : undefined,
    [store, generation],
  );
  return { controller, lightbox, closeLightbox };
}

/**
 * Context-rail Edits tab: unpublished commits plus the accumulated
 * uncommitted file edits for the open thread, grouped per turn (newest
 * first). The turn groups mirror the LiveWorkRail's Edited Files section;
 * the dock toggle controls whether that above-composer copy renders at all.
 *
 * The panel is a flex column with a FIXED header (title + view toggle +
 * dock toggle) and an internally scrolling body, so the chrome never
 * translates with the list — only the groups scroll, their sticky
 * headers pinning to the body's top edge.
 */
export const EditsPanel = memo(function EditsPanel(props: EditsPanelProps) {
  const [view, setView] = useState<EditedFileGroupView>("turns");
  const bodyRef = useRef<HTMLDivElement>(null);
  const artifacts = props.artifacts ?? [];
  const hasArtifacts = artifacts.length > 0;
  const hasGroups = props.groups.length > 0;
  const showViewToggle = props.groups.length > 1;
  useEffect(() => {
    if (!props.artifactsRevealKey) return;
    // A turn's overflow link names Details for both its pages and its files;
    // Output files follows Artifacts, so the first one present is the target.
    const target = bodyRef.current?.querySelector<HTMLElement>(
      '[data-details-section="artifacts"], [data-details-section="output-files"]',
    );
    if (target) {
      target.scrollIntoView?.({ block: "start" });
    } else if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [props.artifactsRevealKey]);
  const dockTooltip = useViewportTooltip({ className: "viewport-tooltip" });
  // Icon-only toggle (the full label would crowd the header at narrow rail
  // widths): an up arrow that fills with the accent when the edits are also
  // pinned above the composer. Its meaning lives in the custom viewport
  // tooltip + aria-label rather than inline text.
  const dockedAbove = props.dock === "above";
  const dockLabel = dockedAbove ? "Only show here" : "Show above composer";
  const editedPaths = useMemo(
    () => collectEditedPaths(props.groups, props.worktreeRoot),
    [props.groups, props.worktreeRoot],
  );
  const otherChanges = useOtherWorktreeChanges({
    desktopApi: props.desktopApi,
    worktreeRoot: props.worktreeRoot,
    editedPaths,
    refreshKey: props.workingStateRefreshKey,
  });
  const currentEditedFileDetails = useCurrentEditedFileDetails({
    desktopApi: props.desktopApi,
    enabled: view === "files",
    groups: props.groups,
    refreshKey: props.workingStateRefreshKey,
    worktreeRoot: props.worktreeRoot,
  });
  const unpublishedCommits = useUnpublishedCommits({
    backend: props.backend,
    desktopApi: props.desktopApi,
    threadId: props.threadId,
    worktreeRoot: props.worktreeRoot,
    refreshKey: props.workingStateRefreshKey,
  });
  const hasOtherChanges = otherChanges.changes.length > 0;
  const hasUnpublishedCommits = unpublishedCommits.commits.length > 0;
  const imageDiffs = useImageDiffs({
    readWorktreeImage: props.desktopApi?.readWorktreeImage,
    refreshKey: props.workingStateRefreshKey,
  });
  // Every image row, in the order the rail lists them: the lightbox's arrows
  // walk this one list across commits and the working tree alike.
  const imageEntries = useMemo<ImageDiffEntry[]>(() => {
    const worktreePath = props.worktreeRoot?.trim();
    if (!worktreePath) return [];
    return [
      ...unpublishedCommits.commits.flatMap((commit) =>
        commit.files
          .filter(isPreviewableImage)
          .map((file) => commitFileImageEntry(commit, file, worktreePath))),
      ...otherChanges.changes
        .filter(isPreviewableImage)
        .map((change) => otherChangeImageEntry(change, worktreePath)),
    ];
  }, [otherChanges.changes, props.worktreeRoot, unpublishedCommits.commits]);

  return (
    <ImageDiffContext.Provider value={imageDiffs.controller}>
    <section className="context-panel__section context-panel__section--edits">
      <div className="edits-panel__header">
        <div className="edits-panel__title-group">
          <h3>Edits</h3>
          {showViewToggle ? (
            <EditedFileViewToggle view={view} onViewChange={setView} />
          ) : null}
        </div>
        <button
          type="button"
          className={`edits-panel__dock-toggle${dockedAbove ? " is-active" : ""}`}
          aria-label={dockLabel}
          aria-pressed={dockedAbove}
          onClick={() => {
            dockTooltip.hide();
            props.onDockChange(dockedAbove ? "sidebar" : "above");
          }}
          onMouseEnter={(event) => dockTooltip.show(event.currentTarget, dockLabel)}
          onMouseLeave={dockTooltip.hide}
          onFocus={(event) => dockTooltip.show(event.currentTarget, dockLabel)}
          onBlur={dockTooltip.hide}
        >
          <ArrowUpIcon size={16} aria-hidden="true" />
        </button>
        {dockTooltip.tooltipNode}
      </div>
      <div ref={bodyRef} className="edits-panel__body">
        {hasArtifacts ? (
          <ThreadArtifactsSection
            artifacts={artifacts}
            desktopApi={props.desktopApi}
            onScrollToTurn={props.onScrollToTurn}
          />
        ) : null}
        {props.outputFiles?.length ? <ThreadOutputFiles files={props.outputFiles} /> : null}
        {hasUnpublishedCommits ? (
          <UnpublishedCommitsSection
            backend={props.backend}
            commits={unpublishedCommits.commits}
            totalCommits={unpublishedCommits.totalCommits}
            truncated={unpublishedCommits.truncated}
            worktreeRoot={props.worktreeRoot}
            desktopApi={props.desktopApi}
            threadId={props.threadId}
            onOpenFile={props.onOpenFile}
          />
        ) : null}
        {hasOtherChanges ? (
          <OtherChangesSection
            changes={otherChanges.changes}
            totalChanges={otherChanges.totalChanges}
            truncated={otherChanges.truncated}
            worktreeRoot={props.worktreeRoot}
            desktopApi={props.desktopApi}
            onOpenFile={props.onOpenFile}
          />
        ) : null}
        {hasGroups ? (
          <EditedFileGroupList
            groups={props.groups}
            commitStatesByKey={props.commitStatesByKey}
            view={view}
            worktreeRoot={props.worktreeRoot}
            onOpenFile={props.onOpenFile}
            preferredEditor={props.preferredEditor}
            onScrollToTurn={props.onScrollToTurn}
            flatDetailsOverride={currentEditedFileDetails}
            showSingleGroupHeader
          />
        ) : (
          !hasArtifacts && !props.outputFiles?.length
          && !hasOtherChanges
          && !hasUnpublishedCommits
          && !otherChanges.loading
          && !unpublishedCommits.loading ? (
            <p className="context-empty">
              No uncommitted file edits or unpublished commits.
            </p>
          ) : null
        )}
      </div>
      {imageDiffs.lightbox && imageDiffs.controller ? (
        <ImageDiffLightbox
          entries={imageEntries}
          controller={imageDiffs.controller}
          initialStop={imageDiffs.lightbox}
          onClose={imageDiffs.closeLightbox}
        />
      ) : null}
    </section>
    </ImageDiffContext.Provider>
  );
});

function unpublishedCommitsSummary(totalCommits: number): string {
  return `Unpublished ${totalCommits.toLocaleString()} ${
    totalCommits === 1 ? "commit" : "commits"
  }`;
}

function UnpublishedCommitsSection(props: {
  backend?: AppServerBackendKind;
  commits: WorktreeUnpublishedCommit[];
  totalCommits: number;
  truncated: boolean;
  worktreeRoot?: string;
  desktopApi?: Pick<DesktopApi, "getWorktreeUnpublishedCommitDiff">;
  threadId?: string;
  onOpenFile?: (absolutePath: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const bodyId = useId();
  const hiddenCount = Math.max(0, props.totalCommits - props.commits.length);
  const totals = useMemo(
    () =>
      props.commits.reduce(
        (sum, commit) => ({
          additions: sum.additions + commit.additions,
          removals: sum.removals + commit.removals,
        }),
        { additions: 0, removals: 0 },
      ),
    [props.commits],
  );

  return (
    <section className="edited-file-groups__group unpublished-commits">
      <div className="edited-file-groups__group-header unpublished-commits__header">
        <button
          type="button"
          className="edited-file-groups__group-toggle unpublished-commits__toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((current) => !current)}
        >
          <span className="live-work-rail__chevron" aria-hidden="true" />
          <span className="edited-file-groups__group-summary">
            {unpublishedCommitsSummary(props.totalCommits)}
          </span>
        </button>
        <DiffStat
          additions={totals.additions}
          removals={totals.removals}
          className="diff-stat--chip"
        />
      </div>
      <div id={bodyId} hidden={!expanded}>
        {expanded ? (
          <div className="unpublished-commits__list">
            {props.commits.map((commit, index) => (
              <UnpublishedCommitSection
                backend={props.backend}
                key={commit.sha}
                commit={commit}
                initiallyExpanded={index === 0}
                worktreeRoot={props.worktreeRoot}
                desktopApi={props.desktopApi}
                threadId={props.threadId}
                onOpenFile={props.onOpenFile}
              />
            ))}
            {props.truncated ? (
              <p className="other-changes__truncated">
                {hiddenCount.toLocaleString()} more not shown.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function UnpublishedCommitSection(props: {
  backend?: AppServerBackendKind;
  commit: WorktreeUnpublishedCommit;
  initiallyExpanded: boolean;
  worktreeRoot?: string;
  desktopApi?: Pick<DesktopApi, "getWorktreeUnpublishedCommitDiff">;
  threadId?: string;
  onOpenFile?: (absolutePath: string) => void;
}) {
  const [expanded, setExpanded] = useState(props.initiallyExpanded);
  const bodyId = useId();
  const hiddenCount = Math.max(
    0,
    props.commit.totalFiles - props.commit.files.length,
  );

  return (
    <section className="unpublished-commit">
      <div className="unpublished-commit__header">
        <button
          type="button"
          className="unpublished-commit__toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((current) => !current)}
        >
          <span className="live-work-rail__chevron" aria-hidden="true" />
          {/* Direct children of the toggle: it is a two-row grid that places
              the chevron on the subject line and tucks the sha under it. An
              identity wrapper here would collapse both back onto one row. */}
          <span className="unpublished-commit__subject">
            {props.commit.subject}
          </span>
          <span className="unpublished-commit__sha">{props.commit.shortSha}</span>
        </button>
        <DiffStat
          additions={props.commit.additions}
          removals={props.commit.removals}
          className="diff-stat--chip"
        />
      </div>
      <div id={bodyId} hidden={!expanded}>
        {expanded ? (
          <>
            <ul className="live-work-rail__file-list">
              {props.commit.files.map((file) => (
                <li key={file.repoPath} className="live-work-rail__file-row">
                  <UnpublishedCommitFileRow
                    backend={props.backend}
                    commitSha={props.commit.sha}
                    commitShortSha={props.commit.shortSha}
                    file={file}
                    worktreeRoot={props.worktreeRoot}
                    desktopApi={props.desktopApi}
                    threadId={props.threadId}
                    onOpenFile={props.onOpenFile}
                  />
                </li>
              ))}
            </ul>
            {props.commit.filesTruncated ? (
              <p className="other-changes__truncated">
                {hiddenCount.toLocaleString()} more files not shown.
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}

function UnpublishedCommitFileRow(props: {
  backend?: AppServerBackendKind;
  commitSha: string;
  commitShortSha: string;
  file: WorktreeUnpublishedCommitFile;
  worktreeRoot?: string;
  desktopApi?: Pick<DesktopApi, "getWorktreeUnpublishedCommitDiff">;
  threadId?: string;
  onOpenFile?: (absolutePath: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<
    AppServerThreadActivityDetail | undefined
  >();
  const [loading, setLoading] = useState(false);
  const diffId = useId();
  const canOpen = Boolean(props.onOpenFile);
  const hasStats =
    props.file.additions !== undefined || props.file.removals !== undefined;
  const imageController = useImageDiffController();
  const imageWorktree = props.worktreeRoot?.trim();
  const imageEntry = imageController && imageWorktree && isPreviewableImage(props.file)
    ? commitFileImageEntry({ sha: props.commitSha, shortSha: props.commitShortSha }, props.file, imageWorktree)
    : undefined;
  const isImage = imageEntry !== undefined;

  useEffect(() => {
    if (!expanded || detail || isImage) {
      return;
    }
    const getDiff = props.desktopApi?.getWorktreeUnpublishedCommitDiff;
    const worktreePath = props.worktreeRoot?.trim();
    if (!getDiff || !worktreePath) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    void getDiff({
      backend: props.backend,
      threadId: props.threadId,
      worktreePath,
      commitSha: props.commitSha,
      path: props.file.path,
      maxBytes: OTHER_CHANGE_DIFF_MAX_BYTES,
    })
      // `loading` clears in the same callback that sets `detail`. From a
      // `.finally` it ran after the `detail` change had already re-run this
      // effect and marked the request cancelled, so the row sat on "Loading
      // diff..." with the diff in hand.
      .then((response) => {
        if (!cancelled) {
          setDetail(response.detail);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDetail(undefined);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    detail,
    expanded,
    isImage,
    props.backend,
    props.commitSha,
    props.desktopApi,
    props.file.path,
    props.threadId,
    props.worktreeRoot,
  ]);

  return (
    <>
      <button
        type="button"
        className="live-work-rail__file-toggle"
        aria-controls={diffId}
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="live-work-rail__chevron" aria-hidden="true" />
        <span className="live-work-rail__file-label">
          <span className="live-work-rail__file-path" title={props.file.path}>
            {basename(props.file.repoPath)}
          </span>
        </span>
        {hasStats ? (
          <DiffStat
            additions={props.file.additions ?? 0}
            removals={props.file.removals ?? 0}
            className="diff-stat--chip"
          />
        ) : props.file.binary ? (
          <span className="unpublished-commit__binary">Binary</span>
        ) : null}
      </button>
      <div id={diffId} className="live-work-rail__file-diff" hidden={!expanded}>
        {expanded ? (
          <>
            <div className="edited-file-row__meta">
              <span className="edited-file-row__path" title={props.file.path}>
                {props.file.repoPath}
              </span>
              {canOpen ? (
                <button
                  type="button"
                  className="edited-file-row__open"
                  onClick={() => props.onOpenFile?.(props.file.path)}
                  aria-label={`Open ${props.file.repoPath} in editor`}
                  title="Open in editor"
                >
                  <EditorIcon className="edited-file-row__open-icon" />
                </button>
              ) : null}
            </div>
            {imageEntry ? (
              <ImageDiffPreview entry={imageEntry} />
            ) : loading ? (
              <p className="other-changes__loading">Loading diff...</p>
            ) : detail ? (
              <TranscriptDiff detail={detail} compact />
            ) : (
              <p className="other-changes__loading">Diff unavailable.</p>
            )}
          </>
        ) : null}
      </div>
    </>
  );
}

function OtherChangesSection(props: {
  changes: WorktreeOtherChangeEntry[];
  totalChanges: number;
  truncated: boolean;
  worktreeRoot?: string;
  desktopApi?: Pick<DesktopApi, "getWorktreeOtherChangeDiff">;
  onOpenFile?: (absolutePath: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const bodyId = useId();
  const hiddenCount = Math.max(0, props.totalChanges - props.changes.length);
  const totals = useMemo(
    () =>
      props.changes.reduce(
        (sum, change) => ({
          additions: sum.additions + (change.additions ?? 0),
          removals: sum.removals + (change.removals ?? 0),
        }),
        { additions: 0, removals: 0 },
      ),
    [props.changes],
  );

  return (
    <section className="edited-file-groups__group other-changes">
      <div className="edited-file-groups__group-header other-changes__header">
        <button
          type="button"
          className="edited-file-groups__group-toggle other-changes__toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((current) => !current)}
        >
          <span className="live-work-rail__chevron" aria-hidden="true" />
          <span className="edited-file-groups__group-summary">
            {otherChangesSummary(props.totalChanges)}
          </span>
        </button>
        <DiffStat
          additions={totals.additions}
          removals={totals.removals}
          className="diff-stat--chip"
        />
      </div>
      <div id={bodyId} hidden={!expanded}>
        {expanded ? (
          <>
            <ul className="live-work-rail__file-list">
              {props.changes.map((change) => (
                <li key={change.path} className="live-work-rail__file-row">
                  <OtherChangeRow
                    change={change}
                    worktreeRoot={props.worktreeRoot}
                    desktopApi={props.desktopApi}
                    onOpenFile={props.onOpenFile}
                  />
                </li>
              ))}
            </ul>
            {props.truncated ? (
              <p className="other-changes__truncated">
                {hiddenCount.toLocaleString()} more not shown.
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}

function OtherChangeRow(props: {
  change: WorktreeOtherChangeEntry;
  worktreeRoot?: string;
  desktopApi?: Pick<DesktopApi, "getWorktreeOtherChangeDiff">;
  onOpenFile?: (absolutePath: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<
    AppServerThreadActivityDetail | undefined
  >();
  const [loading, setLoading] = useState(false);
  const diffId = useId();
  const canOpen = Boolean(props.onOpenFile);
  const hasStats =
    props.change.additions !== undefined || props.change.removals !== undefined;
  const showSize = !hasStats && props.change.sizeBytes !== undefined;
  const label = otherChangeLabel(props.change);
  const imageController = useImageDiffController();
  const imageWorktree = props.worktreeRoot?.trim();
  const imageEntry = imageController && imageWorktree && isPreviewableImage(props.change)
    ? otherChangeImageEntry(props.change, imageWorktree)
    : undefined;
  const isImage = imageEntry !== undefined;

  useEffect(() => {
    if (!expanded || detail || isImage) {
      return;
    }
    const getDiff = props.desktopApi?.getWorktreeOtherChangeDiff;
    const worktreePath = props.worktreeRoot?.trim();
    if (!getDiff || !worktreePath) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    void getDiff({
      worktreePath,
      path: props.change.path,
      maxBytes: OTHER_CHANGE_DIFF_MAX_BYTES,
    })
      // `loading` clears in the same callback that sets `detail`. From a
      // `.finally` it ran after the `detail` change had already re-run this
      // effect and marked the request cancelled, so the row sat on "Loading
      // diff..." with the diff in hand.
      .then((response) => {
        if (!cancelled) {
          setDetail(response.detail);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDetail(undefined);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    detail,
    expanded,
    isImage,
    props.change.path,
    props.desktopApi,
    props.worktreeRoot,
  ]);

  return (
    <>
      <button
        type="button"
        className="live-work-rail__file-toggle"
        aria-controls={diffId}
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="live-work-rail__chevron" aria-hidden="true" />
        <span className="live-work-rail__file-label">
          <span className="live-work-rail__file-path" title={props.change.path}>
            {label}
          </span>
        </span>
        {hasStats ? (
          <DiffStat
            additions={props.change.additions ?? 0}
            removals={props.change.removals ?? 0}
            className="diff-stat--chip"
          />
        ) : showSize ? (
          <FileSizeStat bytes={props.change.sizeBytes ?? 0} />
        ) : null}
      </button>
      <div id={diffId} className="live-work-rail__file-diff" hidden={!expanded}>
        {expanded ? (
          <>
            <div className="edited-file-row__meta">
              <span className="edited-file-row__path" title={props.change.path}>
                {props.change.repoPath}
              </span>
              {canOpen ? (
                <button
                  type="button"
                  className="edited-file-row__open"
                  onClick={() => props.onOpenFile?.(props.change.path)}
                  aria-label={`Open ${props.change.repoPath} in editor`}
                  title="Open in editor"
                >
                  <EditorIcon className="edited-file-row__open-icon" />
                </button>
              ) : null}
            </div>
            {imageEntry ? (
              <ImageDiffPreview entry={imageEntry} />
            ) : loading ? (
              <p className="other-changes__loading">Loading diff...</p>
            ) : detail ? (
              <TranscriptDiff detail={detail} compact />
            ) : (
              <p className="other-changes__loading">Diff unavailable.</p>
            )}
          </>
        ) : null}
      </div>
    </>
  );
}
