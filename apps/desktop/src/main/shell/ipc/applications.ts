import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { access, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { BrowserWindow, dialog, ipcMain, shell } from "electron";
import { resolveDefaultCodexHome } from "@pwrdrvr/codex-discovery";
import { getDesktopSettingsService } from "../../settings/desktop-settings-singleton";
import { isThreadVisualizationOutput, MAX_VISUALIZATION_BYTES } from "../../visualization-outputs";
import { resolveActiveProfilePath } from "../../profile";
import { readVisualizationSnapshot } from "../../visualization-snapshots";
import { withVisualizationRuntime } from "../../visualization-runtime";
import { openPath } from "../open-external";
import {
  type ListThreadArtifactsRequest,
  type ListThreadArtifactsResponse,
} from "@pwragent/shared/artifact-review";
import { filePreviewKind, isFilePreviewPath, MAX_TEXT_FILE_PREVIEW_BYTES } from "@pwragent/shared/file-preview";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import {
  type DesktopApplicationsSnapshot,
  type OpenDesktopApplicationRequest,
  type OpenDesktopApplicationResponse,
  type PeerApplicationWorkspaceRequest,
  type ReadDesktopApplicationsRequest,
  type ReadDesktopApplicationsResponse,
  type OpenMarkdownFileViewerRequest,
  type OpenMarkdownFileViewerResponse,
  type OpenPathRequest,
  type OpenPathResponse,
  type ReadMarkdownFileRequest,
  type SaveMarkdownCopyRequest,
  type ReadMarkdownFileResponse,
  type ReadHtmlPreviewAssetsRequest,
  type ReadHtmlPreviewAssetsResponse,
  type ResolveTranscriptFilesRequest,
  type ResolveTranscriptFilesResponse,
  type ReadMarkdownFileViewerSnapshotRequest,
  type ReadMarkdownFileViewerSnapshotResponse,
} from "@pwragent/shared/contracts/settings";
import {
  type OpenSubAgentTranscriptWindowRequest,
  type OpenSubAgentTranscriptWindowResponse,
} from "@pwragent/shared/contracts/subagent-transcript";
import {
  type OpenToolOutputIncidentExplorerWindowRequest,
  type OpenToolOutputIncidentExplorerWindowResponse,
} from "@pwragent/shared/contracts/tool-output-incidents";
import {
  APPLICATION_WORKSPACE_EXISTS_CHANNEL,
  APPLICATIONS_READ_CHANNEL,
  APPLICATION_OPEN_CHANNEL,
  MARKDOWN_COPY_REVEAL_CHANNEL,
  MARKDOWN_COPY_SAVE_CHANNEL,
  MARKDOWN_FILE_READ_CHANNEL,
  THREAD_ARTIFACTS_LIST_CHANNEL,
  PLAN_SAVE_TO_WORKSPACE_CHANNEL,
  HTML_PREVIEW_ASSETS_READ_CHANNEL,
  TRANSCRIPT_FILES_RESOLVE_CHANNEL,
  MARKDOWN_FILE_VIEWER_OPEN_CHANNEL,
  MARKDOWN_FILE_VIEWER_SNAPSHOT_READ_CHANNEL,
  PATH_OPEN_CHANNEL,
  PATH_REVEAL_CHANNEL,
  SUB_AGENT_TRANSCRIPT_WINDOW_OPEN_CHANNEL,
  TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL,
  TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL,
} from "../../../shared/ipc";
import type { WindowShowThreadRequest } from "../../../shared/window-show-thread";
import {
  readMarkdownFileViewerSnapshot,
  showMarkdownFileViewerWindow,
} from "../markdown-files-window";
import { getFilesOwner, isPwf3ObservationDeniedError } from "../../federation/owner-access";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { listAntigravityThreadArtifacts } from "../../acp/antigravity-artifacts";
import { resolveFilePullThread } from "../../federation/federation-file-pull";
import {
  isThreadWorkspaceFile,
  resolveTranscriptFiles,
  transcriptRelativeLinkBase,
  transcriptThreadDirectories,
} from "../../transcript-files";
import { savePlanMarkdown } from "../../plan-workspace-save";
import type {
  SavePlanToWorkspaceRequest,
  SavePlanToWorkspaceResponse,
} from "../../../shared/plan-workspace-save";
import {
  checkHostFilePathSafety,
  readSafeRegularFileBounded,
  resolveCanonicalPwragentRoots,
  SafeFileReadError,
} from "../../host-path-safety";
import {
  MAX_HTML_PREVIEW_FILE_BYTES,
  readHtmlPreviewAssets,
} from "../../html-preview-assets";
import { showSubAgentTranscriptWindow } from "../subagent-transcript-window";
import {
  showThreadFromToolOutputIncidentExplorer,
  showToolOutputIncidentExplorerWindow,
} from "../tool-output-incident-explorer-window";
import {
  discoverDesktopApplications,
  openDesktopApplication,
  withApplicationIcons,
} from "../../settings/application-discovery";

/**
 * Open a filesystem path with the OS default handler. The fallback the
 * edited-file rows use when no editor application is configured/available, so
 * "open file" still does something via the OS-registered program.
 */
async function openPathWithOsDefault(
  request: OpenPathRequest,
): Promise<OpenPathResponse> {
  const target = request.path?.trim();
  if (!target) {
    return { opened: false, error: "No file path was provided." };
  }
  try {
    await access(target);
  } catch {
    return { opened: false, error: `Path does not exist: ${target}`, missing: true };
  }
  const error = await openPath(target);
  return error ? { opened: false, error } : { opened: true };
}

/**
 * Reveal a filesystem path in the OS file manager (Finder on macOS),
 * highlighting the item. Used by the Logs window's "Reveal" button so the user
 * can grab the log file off disk even while it's open in the viewer.
 */
async function revealPathInFolder(
  request: OpenPathRequest,
): Promise<OpenPathResponse> {
  const target = request.path?.trim();
  if (!target) {
    return { opened: false, error: "No file path was provided." };
  }
  return revealExactPath(target);
}

async function revealExactPath(target: string): Promise<OpenPathResponse> {
  try {
    await access(target);
  } catch {
    return { opened: false, error: `Path does not exist: ${target}`, missing: true };
  }
  shell.showItemInFolder(target);
  return { opened: true };
}

async function resolveApprovedThreadRootsForTarget(
  target: string,
  threadRef: ReadMarkdownFileRequest["thread"] | undefined,
  requireOwner = false,
): Promise<{
  approvedRoots: string[];
  resolvedThread: Awaited<ReturnType<typeof resolveFilePullThread>>;
  threadLookedUp: boolean;
}> {
  if (!threadRef || (!requireOwner && !/^[\\/]{2}/.test(target) && !/^file:/i.test(target))) {
    return { approvedRoots: [], resolvedThread: undefined, threadLookedUp: false };
  }
  try {
    // Search both live and archived threads so archived WSL/UNC thread previews
    // remain consistent with `TRANSCRIPT_FILES_RESOLVE_CHANNEL`.
    const resolvedThread = await resolveFilePullThread(
      getDesktopBackendRegistry(),
      threadRef.backend,
      threadRef.threadId,
    );
    return {
      approvedRoots: resolvedThread ? transcriptThreadDirectories(resolvedThread) : [],
      resolvedThread,
      threadLookedUp: true,
    };
  } catch {
    return { approvedRoots: [], resolvedThread: undefined, threadLookedUp: true };
  }
}

// The existing file-viewer channel serves every preview kind, not only
// Markdown. Keep the channel name stable for preload and federation clients.
async function readMarkdownFile(
  request: ReadMarkdownFileRequest,
): Promise<ReadMarkdownFileResponse> {
  if (!request.inlineVisualization) return readPreviewFile(request);
  const path = request.path;
  const remote = request.federationTarget && isRemoteFederationTarget(request.federationTarget);
  if (!request.thread?.threadId || !/\.html$/i.test(path) || (!remote && !isAbsolute(path))) {
    return { path, error: "Select an HTML file in this thread’s workspace." };
  }
  const file = await readPreviewFile(request);
  if (typeof file.content !== "string" || file.error) {
    return { path, error: remote ? "Could not load the visualization from its owner."
      : file.error ?? "Visualization file unavailable." };
  }
  if (!file.content.trim() || Buffer.byteLength(file.content) > MAX_VISUALIZATION_BYTES) {
    return { path, error: "The visualization is empty or exceeds 1 MiB." };
  }
  try {
    return {
      path, content: await withVisualizationRuntime(file.content, resolveActiveProfilePath("cache/visualize")),
      ...(request.visualizationMessageId && { visualizationSource: file.visualizationSource ?? "current" }),
    };
  } catch {
    return { path, error: "Could not load the chart library. Check your connection." };
  }
}

async function readPreviewFile(request: ReadMarkdownFileRequest): Promise<ReadMarkdownFileResponse> {
  if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
    try {
      // A peer's say-so never makes its page the viewer's own work.
      const { threadWorkspace: _threadWorkspace, ...response } = await getFilesOwner()
        .pullMarkdownFile(request.federationTarget, request);
      return response;
    } catch (error) {
      return { path: request.path, error: error instanceof Error ? error.message : "Remote file could not be read." };
    }
  }
  const target = request.path?.trim();
  if (!target) {
    return { path: "", error: "No file path was provided." };
  }

  if (!isFilePreviewPath(target)) {
    return { path: target, error: "This file type cannot be previewed." };
  }

  const { approvedRoots, resolvedThread, threadLookedUp } = await resolveApprovedThreadRootsForTarget(
    target,
    request.thread,
    request.inlineVisualization,
  );
  if (request.inlineVisualization && !resolvedThread) {
    return { path: target, error: "The thread that owns this visualization is unavailable." };
  }

  const preCheck = checkHostFilePathSafety(target, { approvedRoots });
  if (!preCheck.ok) {
    return { path: target, error: "This file type cannot be previewed." };
  }

  if (request.inlineVisualization && request.thread && request.visualizationMessageId) {
    const bytes = await readVisualizationSnapshot(request.thread, {
      path: target, visualizationMessageId: request.visualizationMessageId, visualizationTurnId: request.visualizationTurnId,
    }).catch(() => undefined);
    if (bytes) return { path: target, content: bytes.toString("utf8"), visualizationSource: "saved" };
  }

  try {
    // Gate the file a symlink resolves to as well, so a previewable name
    // cannot reach a `.env` file, PwrAgent state, device, or Codex session log.
    const resolved = await realpath(target);
    if (!isFilePreviewPath(resolved)) {
      return { path: target, error: "This file type cannot be previewed." };
    }
    const canonicalPwragentRoots = await resolveCanonicalPwragentRoots();
    const canonicalApprovedRoots = (
      await Promise.all(approvedRoots.map((root) => realpath(root).catch(() => undefined)))
    ).filter((root): root is string => root !== undefined);
    const postCheck = checkHostFilePathSafety(resolved, {
      approvedRoots: [...approvedRoots, ...canonicalApprovedRoots],
      canonicalPwragentRoots,
    });
    if (!postCheck.ok) {
      return { path: target, error: "This file type cannot be previewed." };
    }

    const html = filePreviewKind(resolved) === "html";
    const isWorkspaceHtml = request.thread && html
      ? threadLookedUp
        ? (resolvedThread
            ? await isThreadWorkspaceFile(resolved, resolvedThread, { canonicalPwragentRoots }).catch(() => false)
            : false)
        : await readsThreadWorkspaceFile(resolved, request.thread, canonicalPwragentRoots)
      : false;
    if (request.inlineVisualization && !/\.html$/i.test(resolved)) {
      return { path: target, error: "Visualizations must be HTML files." };
    }
    if (request.inlineVisualization && !isWorkspaceHtml) {
      const thread = request.thread;
      if (!thread || !await isThreadVisualizationOutput(resolved, thread, {
        codexHome: thread.backend === "codex" && basename(dirname(resolved)) === thread.threadId
          ? getDesktopSettingsService().resolveStartupCodexHome() ?? resolveDefaultCodexHome()
          : undefined,
        agentSessionId: thread.backend === "acp:antigravity"
          ? getDesktopBackendRegistry().getAntigravityAgentSessionId(thread.threadId)
          : undefined,
      })) {
        return { path: target, error: "This visualization is outside the thread’s folders." };
      }
    }
    const maxBytes = request.inlineVisualization
      ? MAX_VISUALIZATION_BYTES
      : html ? MAX_HTML_PREVIEW_FILE_BYTES : MAX_TEXT_FILE_PREVIEW_BYTES;
    const { bytes } = await readSafeRegularFileBounded(resolved, { maxBytes });
    const content = bytes.toString("utf8");
    return {
      path: target,
      content,
      ...(isWorkspaceHtml ? { threadWorkspace: true } : {}),
    };
  } catch (error) {
    if (error instanceof SafeFileReadError) {
      if (error.code === "not-regular-file") {
        return { path: target, error: `Path is not a file: ${target}` };
      }
      if (error.code === "too-large") {
        return { path: target, error: request.inlineVisualization
          ? "This visualization exceeds 1 MiB."
          : "File is too large to preview." };
      }
    }
    return { path: target, error: request.inlineVisualization ? "Visualization not found." : `Path does not exist: ${target}` };
  }
}

async function readsThreadWorkspaceFile(
  resolved: string,
  request: NonNullable<ReadMarkdownFileRequest["thread"]>,
  canonicalPwragentRoots?: readonly string[],
): Promise<boolean> {
  try {
    // Live threads only: an archived thread's lookup would force a listing on
    // every preview, and its page still opens behind the scripts notice.
    const thread = await getDesktopBackendRegistry().resolveThread({
      backend: request.backend,
      threadId: request.threadId,
    });
    return thread ? await isThreadWorkspaceFile(resolved, thread, { canonicalPwragentRoots }) : false;
  } catch {
    // An unknown thread only loses the default; the operator can still run scripts.
    return false;
  }
}

/** Saves a proposed plan into the working folder of a thread on this machine. */
async function savePlanToWorkspace(
  request: SavePlanToWorkspaceRequest,
): Promise<SavePlanToWorkspaceResponse> {
  if (
    !request
    || typeof request.backend !== "string"
    || typeof request.threadId !== "string"
    || typeof request.markdown !== "string"
  ) {
    return { ok: false, error: "The plan could not be saved." };
  }
  const thread = await getDesktopBackendRegistry()
    .resolveThread({ backend: request.backend, threadId: request.threadId })
    .catch(() => undefined);
  if (!thread) {
    return { ok: false, error: "Save the plan on the machine that runs this thread." };
  }
  const root = transcriptRelativeLinkBase(thread);
  if (!root) {
    return { ok: false, error: "This thread has no working folder." };
  }
  return await savePlanMarkdown(root, request.markdown);
}

async function openApplication(
  request: OpenDesktopApplicationRequest,
): Promise<OpenDesktopApplicationResponse> {
  if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
    const { federationTarget: _federationTarget, ...remoteRequest } = request;
    return await getFilesOwner()
      .remoteBackend(request.federationTarget)
      .openApplication(remoteRequest);
  }
  return await openDesktopApplication(request);
}

function emptyRemoteDesktopApplicationsSnapshot(): DesktopApplicationsSnapshot {
  return {
    editors: [],
    terminals: [],
    preferredEditorId: { value: "", source: "default" },
    preferredTerminalId: { value: "", source: "default" },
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

async function readApplications(
  request: ReadDesktopApplicationsRequest,
): Promise<ReadDesktopApplicationsResponse> {
  if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
    const filesOwner = getFilesOwner();
    if (filesOwner.canAccessRemoteApplications?.(request.federationTarget) === false) {
      return { applications: emptyRemoteDesktopApplicationsSnapshot() };
    }
    try {
      return {
        applications: await filesOwner
          .remoteBackend(request.federationTarget)
          .readApplications(),
      };
    } catch (error) {
      if (isPwf3ObservationDeniedError(error)) {
        filesOwner.noteRemoteApplicationsScopeDenied?.(request.federationTarget);
        return { applications: emptyRemoteDesktopApplicationsSnapshot() };
      }
      throw error;
    }
  }
  return { applications: await withApplicationIcons(await discoverDesktopApplications()) };
}

async function saveMarkdownAtomically(destination: string, content: string): Promise<void> {
  const temporary = join(dirname(destination), `.pwragent-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await writeFile(handle, content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function registerApplicationIpcHandlers(): void {
  ipcMain.removeHandler(TRANSCRIPT_FILES_RESOLVE_CHANNEL);
  ipcMain.handle(
    TRANSCRIPT_FILES_RESOLVE_CHANNEL,
    async (_event, request: ResolveTranscriptFilesRequest): Promise<ResolveTranscriptFilesResponse> => {
      try {
        if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
          return await getFilesOwner().resolveTranscriptFiles(request.federationTarget, request);
        }
        const thread = request.thread
          ? await resolveFilePullThread(getDesktopBackendRegistry(), request.thread.backend, request.thread.threadId)
          : undefined;
        // A missing thread must not fall back to a viewer-supplied root.
        if (request.thread && !thread) return { files: [] };
        const directories = thread ? transcriptThreadDirectories(thread) : request.projectPath ? [request.projectPath] : [];
        return await resolveTranscriptFiles(request, directories);
      } catch {
        // Offline/older peers leave code literal and never fall back to local stat.
        return { files: [] };
      }
    },
  );
  ipcMain.removeHandler(APPLICATION_WORKSPACE_EXISTS_CHANNEL);
  ipcMain.handle(
    APPLICATION_WORKSPACE_EXISTS_CHANNEL,
    async (_event, request: PeerApplicationWorkspaceRequest) => {
      const filesOwner = getFilesOwner();
      if (filesOwner.canAccessRemoteApplications?.(request.federationTarget) === false) {
        return false;
      }
      try {
        return await filesOwner
          .remoteBackend(request.federationTarget)
          .applicationWorkspaceExists(request.targetPath);
      } catch (error) {
        if (isPwf3ObservationDeniedError(error)) {
          filesOwner.noteRemoteApplicationsScopeDenied?.(request.federationTarget);
          return false;
        }
        throw error;
      }
    },
  );
  ipcMain.removeHandler(APPLICATIONS_READ_CHANNEL);
  ipcMain.handle(
    APPLICATIONS_READ_CHANNEL,
    async (
      _event,
      request: ReadDesktopApplicationsRequest,
    ): Promise<ReadDesktopApplicationsResponse> => readApplications(request),
  );

  ipcMain.removeHandler(APPLICATION_OPEN_CHANNEL);
  ipcMain.handle(
    APPLICATION_OPEN_CHANNEL,
    async (
      _event,
      request: OpenDesktopApplicationRequest,
    ): Promise<OpenDesktopApplicationResponse> => openApplication(request),
  );

  ipcMain.removeHandler(PATH_OPEN_CHANNEL);
  ipcMain.handle(
    PATH_OPEN_CHANNEL,
    async (_event, request: OpenPathRequest): Promise<OpenPathResponse> =>
      openPathWithOsDefault(request),
  );

  ipcMain.removeHandler(PATH_REVEAL_CHANNEL);
  ipcMain.handle(
    PATH_REVEAL_CHANNEL,
    async (_event, request: OpenPathRequest): Promise<OpenPathResponse> =>
      revealPathInFolder(request),
  );

  ipcMain.removeHandler(MARKDOWN_COPY_REVEAL_CHANNEL);
  ipcMain.removeHandler(MARKDOWN_COPY_SAVE_CHANNEL);
  ipcMain.removeHandler(MARKDOWN_FILE_READ_CHANNEL);
  ipcMain.removeHandler(THREAD_ARTIFACTS_LIST_CHANNEL);
  // Remote viewers cannot reveal arbitrary local paths. A receipt is good for
  // one reveal from the same window, shortly after a successful local save.
  const savedCopies = new WeakMap<Electron.WebContents, Map<string, string>>();
  ipcMain.handle(MARKDOWN_COPY_REVEAL_CHANNEL, async (event, id: string) => {
    const copies = savedCopies.get(event.sender);
    const destination = copies?.get(id);
    if (!copies || !destination) return false;
    copies.delete(id);
    return (await revealExactPath(destination)).opened;
  });
  ipcMain.handle(MARKDOWN_COPY_SAVE_CHANNEL, async (event, request: SaveMarkdownCopyRequest) => {
    const viewer = BrowserWindow.fromWebContents(event.sender);
    if (!viewer || typeof request?.content !== "string"
      || Buffer.byteLength(request.content) > MAX_TEXT_FILE_PREVIEW_BYTES) {
      throw new Error("Invalid Markdown preview.");
    }
    // The owner can suggest a leaf name only. The local picker owns the entire destination.
    const leaf = typeof request.name === "string" ? request.name.split(/[\\/]/).pop() : undefined;
    const defaultPath = leaf && Buffer.byteLength(leaf) <= 200
      && /\.(md|markdown)$/i.test(leaf)
      && !/^[. ]|[<>:"|?*\p{Cc}\p{Cf}]/u.test(leaf)
      && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *\./i.test(leaf)
      ? leaf : "document.md";
    const result = await dialog.showSaveDialog(viewer, {
      title: "Save Markdown As",
      properties: ["showOverwriteConfirmation"],
      defaultPath,
      filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
    });
    if (result.canceled || !result.filePath) return false;
    await saveMarkdownAtomically(result.filePath, request.content);
    const copies = savedCopies.get(event.sender) ?? new Map<string, string>();
    savedCopies.set(event.sender, copies);
    const id = randomUUID();
    copies.set(id, result.filePath);
    setTimeout(() => copies.delete(id), 60_000).unref();
    return { id, name: basename(result.filePath) };
  });
  ipcMain.handle(
    MARKDOWN_FILE_READ_CHANNEL,
    async (
      _event,
      request: ReadMarkdownFileRequest,
    ): Promise<ReadMarkdownFileResponse> => readMarkdownFile(request),
  );
  ipcMain.handle(
    THREAD_ARTIFACTS_LIST_CHANNEL,
    async (
      _event,
      request: ListThreadArtifactsRequest,
    ): Promise<ListThreadArtifactsResponse> => listThreadArtifacts(request),
  );

  ipcMain.removeHandler(PLAN_SAVE_TO_WORKSPACE_CHANNEL);
  ipcMain.handle(
    PLAN_SAVE_TO_WORKSPACE_CHANNEL,
    async (
      _event,
      request: SavePlanToWorkspaceRequest,
    ): Promise<SavePlanToWorkspaceResponse> => savePlanToWorkspace(request),
  );

  ipcMain.removeHandler(HTML_PREVIEW_ASSETS_READ_CHANNEL);
  ipcMain.handle(
    HTML_PREVIEW_ASSETS_READ_CHANNEL,
    async (
      _event,
      request: ReadHtmlPreviewAssetsRequest,
    ): Promise<ReadHtmlPreviewAssetsResponse> => {
      const target = request.path?.trim() ?? "";
      const { approvedRoots } = await resolveApprovedThreadRootsForTarget(target, request.thread);
      return await readHtmlPreviewAssets(
        request,
        approvedRoots.length > 0 ? { approvedRoots } : undefined,
      );
    },
  );

  ipcMain.removeHandler(MARKDOWN_FILE_VIEWER_OPEN_CHANNEL);
  ipcMain.handle(
    MARKDOWN_FILE_VIEWER_OPEN_CHANNEL,
    async (
      event,
      request: OpenMarkdownFileViewerRequest,
    ): Promise<OpenMarkdownFileViewerResponse> => {
      showMarkdownFileViewerWindow(request, {
        sourceWindow: BrowserWindow.fromWebContents(event.sender),
      });
      return { opened: true };
    },
  );

  ipcMain.removeHandler(MARKDOWN_FILE_VIEWER_SNAPSHOT_READ_CHANNEL);
  ipcMain.handle(
    MARKDOWN_FILE_VIEWER_SNAPSHOT_READ_CHANNEL,
    async (
      _event,
      request: ReadMarkdownFileViewerSnapshotRequest,
    ): Promise<ReadMarkdownFileViewerSnapshotResponse> =>
      readMarkdownFileViewerSnapshot(request.contextKey),
  );

  ipcMain.removeHandler(SUB_AGENT_TRANSCRIPT_WINDOW_OPEN_CHANNEL);
  ipcMain.handle(
    SUB_AGENT_TRANSCRIPT_WINDOW_OPEN_CHANNEL,
    async (
      event,
      request: OpenSubAgentTranscriptWindowRequest,
    ): Promise<OpenSubAgentTranscriptWindowResponse> => {
      showSubAgentTranscriptWindow(request, {
        sourceWindow: BrowserWindow.fromWebContents(event.sender),
      });
      return { opened: true };
    },
  );
  ipcMain.removeHandler(TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL);
  ipcMain.handle(
    TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL,
    async (
      event,
      request: OpenToolOutputIncidentExplorerWindowRequest,
    ): Promise<OpenToolOutputIncidentExplorerWindowResponse> => {
      showToolOutputIncidentExplorerWindow(request, {
        sourceWindow: BrowserWindow.fromWebContents(event.sender),
      });
      return { opened: true };
    },
  );
  ipcMain.removeHandler(TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL);
  ipcMain.handle(
    TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL,
    async (event, request: WindowShowThreadRequest): Promise<void> => {
      showThreadFromToolOutputIncidentExplorer(event.sender, request);
    },
  );
}

async function listThreadArtifacts(
  request: ListThreadArtifactsRequest,
): Promise<ListThreadArtifactsResponse> {
  if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
    return {
      artifacts: [],
      unavailableReason: "Artifacts live on the machine that runs this thread.",
    };
  }
  const backend = request.thread?.backend;
  const threadId = request.thread?.threadId?.trim();
  if (!backend || !threadId) {
    return { artifacts: [] };
  }
  if (backend !== "acp:antigravity") {
    return { artifacts: [] };
  }
  try {
    const registry = getDesktopBackendRegistry();
    const agentSessionId = typeof registry.getAntigravityAgentSessionId === "function"
      ? registry.getAntigravityAgentSessionId(threadId)
      : undefined;
    const artifacts = await listAntigravityThreadArtifacts({
      backend,
      threadId,
      agentSessionId,
    });
    return { artifacts };
  } catch (error) {
    return {
      artifacts: [],
      error: error instanceof Error ? error.message : "Could not list thread artifacts.",
    };
  }
}

export function disposeApplicationIpcHandlers(): void {
  ipcMain.removeHandler(APPLICATION_WORKSPACE_EXISTS_CHANNEL);
  ipcMain.removeHandler(TRANSCRIPT_FILES_RESOLVE_CHANNEL);
  ipcMain.removeHandler(APPLICATION_OPEN_CHANNEL);
  ipcMain.removeHandler(PATH_OPEN_CHANNEL);
  ipcMain.removeHandler(PATH_REVEAL_CHANNEL);
  ipcMain.removeHandler(MARKDOWN_COPY_REVEAL_CHANNEL);
  ipcMain.removeHandler(MARKDOWN_COPY_SAVE_CHANNEL);
  ipcMain.removeHandler(MARKDOWN_FILE_READ_CHANNEL);
  ipcMain.removeHandler(THREAD_ARTIFACTS_LIST_CHANNEL);
  ipcMain.removeHandler(MARKDOWN_FILE_VIEWER_OPEN_CHANNEL);
  ipcMain.removeHandler(MARKDOWN_FILE_VIEWER_SNAPSHOT_READ_CHANNEL);
  ipcMain.removeHandler(SUB_AGENT_TRANSCRIPT_WINDOW_OPEN_CHANNEL);
  ipcMain.removeHandler(TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL);
  ipcMain.removeHandler(TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL);
}
