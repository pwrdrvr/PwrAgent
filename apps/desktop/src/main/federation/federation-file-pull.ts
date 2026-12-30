import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isAppServerBackendKind, type NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import { isFilePreviewPath } from "@pwragent/shared/file-preview";
import type { AppServerListSkillsRequest, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import {
  type ReadMarkdownFileRequest,
  type ReadMarkdownFileResponse,
  type ResolveTranscriptFilesRequest,
  type ResolveTranscriptFilesResponse,
} from "@pwragent/shared/contracts/settings";

import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { resolveThreadWorkspaceCwd } from "../app-server/linked-directory-identity";
import {
  checkHostFilePathSafety,
  resolveCanonicalPwragentRoots,
  SAFE_READ_OPEN_FLAGS,
} from "../host-path-safety";
import { readVisualizationSnapshot } from "../visualization-snapshots";
import { MAX_VISUALIZATION_BYTES } from "../visualization-outputs";
import { resolveTranscriptFiles, transcriptThreadDirectories } from "../transcript-files";

export const FILE_PULL_MARKDOWN_METHOD = "file.pull.markdown";
export const FILE_RESOLVE_TRANSCRIPT_METHOD = "file.resolve.transcript";
export const SAVED_VISUALIZATION_TYPE = "application/vnd.pwragent.visualization+html";
export const FILE_PULL_MAX_BYTES = 2 * 1024 * 1024;

export function previewSelector(request: ReadMarkdownFileRequest) {
  if (!request.inlineVisualization) return { path: request.path };
  return {
    visualizationPath: request.path,
    ...(request.visualizationMessageId && {
      visualizationMessageId: request.visualizationMessageId,
      ...(request.visualizationTurnId && { visualizationTurnId: request.visualizationTurnId }),
    }),
  };
}

type Options = {
  isVisualizationOutput?: (file: string, thread: NonNullable<ReadMarkdownFileRequest["thread"]>) => Promise<boolean>;
  permissions: () => { filePull: boolean; filePullOutsideThreadDirectories: boolean };
  resolveThread: (backend: AppServerThreadSummary["source"], threadId: string) => Promise<AppServerThreadSummary | undefined>;
};

type WaitingResolution = {
  resume: () => void;
  next?: WaitingResolution;
};

const MAX_ACTIVE_FILE_OPERATIONS = 4;

/** Skill descriptions come from files, so peer discovery shares file pull's
 * permissions and resolves workspaces on the owner before opening anything. */
export async function readFederatedAcpSkills(
  request: AppServerListSkillsRequest,
  options: Options & {
    listLaunchpads: () => Promise<Array<Pick<NavigationLaunchpadDraft, "directoryPath" | "federationTarget" | "registeredAt">>>;
    listSkills: DesktopBackendRegistry["listSkills"];
  },
): Promise<Awaited<ReturnType<DesktopBackendRegistry["listSkills"]>>> {
  const backend = request.backend ?? "acp:antigravity";
  if (backend !== "acp:antigravity" && backend !== "acp:grok") return { data: [] };
  const permissions = { ...options.permissions() };
  if (!permissions.filePull) return { data: [] };

  let cwds: string[];
  let directories: string[];
  if (typeof request.threadId === "string" && request.threadId) {
    const thread = await options.resolveThread(backend, request.threadId);
    if (!thread) return { data: [] };
    directories = transcriptThreadDirectories(thread);
    cwds = [
      resolveThreadWorkspaceCwd(thread),
      ...thread.linkedDirectories.map(({ worktreePath, path }) => worktreePath ?? path),
    ]
      .filter((cwd): cwd is string => !!cwd && path.isAbsolute(cwd));
  } else {
    const hint = request.cwd ?? (Array.isArray(request.cwds) && request.cwds.length === 1 ? request.cwds[0] : undefined);
    if (typeof hint !== "string" || !path.isAbsolute(hint)) return { data: [] };
    const launchpad = (await options.listLaunchpads()).find((draft) =>
      draft.registeredAt != null && draft.federationTarget?.scope !== "remote"
      && draft.directoryPath && path.isAbsolute(draft.directoryPath)
      && path.relative(draft.directoryPath, hint) === "");
    if (!launchpad?.directoryPath) return { data: [] };
    directories = cwds = [launchpad.directoryPath];
  }
  if (!cwds.length) return { data: [] };

  const canonicalPwragentRoots = await resolveCanonicalPwragentRoots();
  const roots = permissions.filePullOutsideThreadDirectories ? undefined : await Promise.all(
    directories.map((directory) => realpath(directory).catch(() => undefined)),
  );
  const canonicalApprovedRoots = (roots ?? []).filter((root): root is string => root !== undefined);
  const resolvePath = roots && (async (file: string) => {
    if (!path.isAbsolute(file)) return undefined;
    if (!checkHostFilePathSafety(file, { approvedRoots: directories }).ok) return undefined;
    const target = await realpath(file).catch(() => undefined);
    if (
      !target
      || !checkHostFilePathSafety(target, {
        approvedRoots: [...directories, ...canonicalApprovedRoots],
        canonicalPwragentRoots,
      }).ok
    ) {
      return undefined;
    }
    return roots.some((root) => root && isWithin(root, target)) ? target : undefined;
  });
  const result = await options.listSkills({
    backend,
    refresh: request.refresh,
    catalog: request.catalog,
    threadId: request.threadId,
    authorizedSkillWorkspace: { cwds, resolvePath },
  });
  if (backend === "acp:grok" && resolvePath) {
    for (const entry of result.data) {
      const skills = [];
      for (const skill of entry.skills) {
        if (skill.path && await resolvePath(skill.path)) skills.push(skill);
      }
      entry.skills = skills;
      if (entry.errors?.length) entry.errors = ["Could not load Grok skills."];
    }
  }
  const current = options.permissions();
  if (!current.filePull || (permissions.filePullOutsideThreadDirectories && !current.filePullOutsideThreadDirectories)) {
    return { data: [] };
  }
  return result;
}

/** Resolve ownership for both current and archived threads. Refresh the archive
 * on a miss so archiving a thread does not break an already-open file viewer. */
export async function resolveFilePullThread(
  registry: Pick<DesktopBackendRegistry, "resolveThread" | "listThreads">,
  backend: AppServerThreadSummary["source"],
  threadId: string,
): Promise<AppServerThreadSummary | undefined> {
  const thread = await registry.resolveThread({ backend, threadId });
  if (thread) return thread;
  const archivedThreads = await registry.listThreads({
    backend,
    archived: true,
    forceRefresh: true,
    enrichDirectories: false,
    callerReason: "federation-file-pull",
  });
  return archivedThreads.find((candidate) => candidate.source === backend && candidate.id === threadId);
}

/** Owner-side authorization. Paths and directory membership supplied by the
 * viewer are never trusted. Reads are bounded and create no persistent copy. */
export class FederationFilePullReader {
  private active = 0;
  private waitingResolutionHead?: WaitingResolution;
  private waitingResolutionTail?: WaitingResolution;

  constructor(private readonly options: Options) {}

  // One owner-wide FIFO shares the same slots as previews. Mounting a whole
  // transcript (or several viewers) must wait for capacity, not lose links.
  private acquireResolutionSlot(): Promise<void> {
    return new Promise((resolve) => {
      const waiter: WaitingResolution = { resume: resolve };
      if (this.waitingResolutionTail) this.waitingResolutionTail.next = waiter;
      else this.waitingResolutionHead = waiter;
      this.waitingResolutionTail = waiter;
      this.drainWaitingResolutions();
    });
  }

  private drainWaitingResolutions(): void {
    while (this.active < MAX_ACTIVE_FILE_OPERATIONS && this.waitingResolutionHead) {
      const waiter = this.waitingResolutionHead;
      this.waitingResolutionHead = waiter.next;
      if (!this.waitingResolutionHead) this.waitingResolutionTail = undefined;
      // Reserve before waking the waiter so a new request cannot steal it.
      this.active++;
      waiter.resume();
    }
  }

  private releaseSlot(): void {
    this.active--;
    this.drainWaitingResolutions();
  }

  async resolveTranscript(input: unknown): Promise<ResolveTranscriptFilesResponse> {
    await this.acquireResolutionSlot();
    try {
      const permissions = { ...this.options.permissions() };
      if (!permissions.filePull) throw new Error("File pull is disabled on the owning machine.");
      const request = input as ResolveTranscriptFilesRequest | null;
      const identity = request?.thread;
      if (!request || !identity || !isAppServerBackendKind(identity.backend)
        || typeof identity.threadId !== "string" || !identity.threadId) {
        throw new Error("File resolution requires an owning thread.");
      }
      const thread = await this.options.resolveThread(identity.backend, identity.threadId);
      if (!thread) throw new Error("File pull thread was not found on the owning machine.");
      const result = await resolveTranscriptFiles(request, transcriptThreadDirectories(thread),
        !permissions.filePullOutsideThreadDirectories);
      const current = this.options.permissions();
      if (!current.filePull || (permissions.filePullOutsideThreadDirectories && !current.filePullOutsideThreadDirectories)) {
        throw new Error("File pull permissions changed. Try again.");
      }
      return result;
    } finally {
      this.releaseSlot();
    }
  }

  async readMarkdown(input: unknown): Promise<ReadMarkdownFileResponse> {
    const result = await this.readPreview(input);
    return {
      path: result.path, content: result.bytes.toString("utf8"),
      ...("saved" in result && result.saved && { visualizationSource: "saved" as const }),
    };
  }

  async readPreview(input: unknown) {
    if (this.active >= MAX_ACTIVE_FILE_OPERATIONS) throw new Error("File pull is busy. Try again.");
    this.active++;
    try {
      return await this.read(input);
    } finally {
      this.releaseSlot();
    }
  }

  private async read(input: unknown) {
    const permissions = { ...this.options.permissions() };
    if (!permissions.filePull) throw new Error("File pull is disabled on the owning machine. Enable Allow file pull in its Federation settings.");
    const request = input as { path?: unknown; visualizationPath?: unknown; visualizationMessageId?: unknown; visualizationTurnId?: unknown; thread?: { backend?: unknown; threadId?: unknown } } | null;
    const visualization = request?.visualizationPath !== undefined;
    const requestedPath = visualization ? request?.visualizationPath : request?.path;
    if (!request || typeof requestedPath !== "string" || !path.isAbsolute(requestedPath)
      || requestedPath.includes("\0") || !isFilePreviewPath(requestedPath)) {
      throw new Error("Select an absolute path to a file type that can be previewed.");
    }
    const identity = request.thread;
    if (!identity || typeof identity.backend !== "string" || !isAppServerBackendKind(identity.backend)
      || typeof identity.threadId !== "string" || !identity.threadId) {
      throw new Error("File pull requires an owning thread.");
    }
    const thread = await this.options.resolveThread(identity.backend, identity.threadId);
    if (!thread) throw new Error("File pull thread was not found on the owning machine.");
    const rawDirectories = thread.linkedDirectories.flatMap((directory) =>
      [directory.path, directory.worktreePath]);
    if (thread.projectKey) rawDirectories.push(thread.projectKey);
    const threadDirectories = rawDirectories.filter((directory): directory is string =>
      Boolean(directory && path.isAbsolute(directory)));

    // Reject network/UNC/WSL shares (outside thread directories), device
    // namespaces/reserved names, POSIX virtual paths, and PwrAgent internal
    // state/config/secrets BEFORE `realpath` touches the OS.
    const preCheck = checkHostFilePathSafety(requestedPath, {
      approvedRoots: threadDirectories,
    });
    if (!preCheck.ok) {
      throw new Error("Select an absolute path to a file type that can be previewed.");
    }

    if (visualization && typeof request.visualizationMessageId === "string" && /\.html$/i.test(requestedPath)) {
      const bytes = await readVisualizationSnapshot({ backend: identity.backend, threadId: identity.threadId }, {
        path: requestedPath, visualizationMessageId: request.visualizationMessageId,
        visualizationTurnId: typeof request.visualizationTurnId === "string" ? request.visualizationTurnId : undefined,
      }, permissions).catch(() => undefined);
      if (bytes) {
        const current = this.options.permissions();
        if (!current.filePull || (permissions.filePullOutsideThreadDirectories && !current.filePullOutsideThreadDirectories)) {
          throw new Error("File pull permissions changed. Try again.");
        }
        return { path: requestedPath, bytes, saved: true };
      }
    }
    const target = await realpath(requestedPath);
    // A previewable name can be a symlink to a file that must stay out.
    if (!isFilePreviewPath(target)) {
      throw new Error("Select an absolute path to a file type that can be previewed.");
    }
    const roots = await Promise.all(
      threadDirectories.map((directory) => realpath(directory).catch(() => undefined)),
    );
    const canonicalRoots = roots.filter((root): root is string => root !== undefined);
    const canonicalPwragentRoots = await resolveCanonicalPwragentRoots();
    const postCheck = checkHostFilePathSafety(target, {
      approvedRoots: [...threadDirectories, ...canonicalRoots],
      canonicalPwragentRoots,
    });
    if (!postCheck.ok) {
      throw new Error("Select an absolute path to a file type that can be previewed.");
    }
    const inWorkspace = roots.some((root) => root && isWithin(root, target));
    if (!inWorkspace && !permissions.filePullOutsideThreadDirectories) {
      throw new Error("File is outside the thread’s directories. The owning machine has not allowed file pull outside thread directories.");
    }
    if (visualization) {
      if (!/\.html$/i.test(requestedPath) || !/\.html$/i.test(target)) {
        throw new Error("Visualizations must be HTML files.");
      }
      if (!inWorkspace && !await this.options.isVisualizationOutput?.(target, {
        backend: identity.backend, threadId: identity.threadId,
      })) {
        throw new Error("This visualization is outside the thread’s folders.");
      }
    }
    const limit = visualization ? MAX_VISUALIZATION_BYTES : FILE_PULL_MAX_BYTES;
    // NOFOLLOW rejects a substituted final symlink; NONBLOCK prevents special
    // files such as FIFOs from hanging before the regular-file check.
    const file = await open(target, SAFE_READ_OPEN_FLAGS);
    try {
      const before = await file.stat();
      if (!before.isFile()) throw new Error("File pull requires a regular file.");
      if (before.size > limit) {
        throw new Error(visualization ? "Visualization exceeds 1 MiB." : "File is too large to preview (maximum 2 MiB).");
      }
      const buffer = Buffer.alloc(limit + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      const after = await file.stat();
      const currentPath = await stat(target);
      if (size > limit || size !== before.size || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || currentPath.dev !== before.dev || currentPath.ino !== before.ino
        || await realpath(requestedPath) !== target || await realpath(target) !== target) {
        throw new Error("File changed during pull. Try again.");
      }
      const current = this.options.permissions();
      if (!current.filePull || (permissions.filePullOutsideThreadDirectories && !current.filePullOutsideThreadDirectories)) {
        throw new Error("File pull permissions changed. Try again.");
      }
      return { path: requestedPath, bytes: buffer.subarray(0, size) };
    } finally {
      await file.close();
    }
  }
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function pullDesktopMarkdown(
  client: ReturnType<typeof import("./pwf3-desktop-resource-adapter").desktopTransfers>,
  request: import("@pwragent/shared/contracts/settings").ReadMarkdownFileRequest,
): Promise<ReadMarkdownFileResponse> {
  if (!request.thread || !isFilePreviewPath(request.path)) throw new Error("File preview requires a thread and a supported file.");
  const { backend, threadId } = request.thread;
  const { bytes, ref } = await client.download({
    purpose: "preview", target: { kind: "thread", thread: { backend, threadId } }, selector: previewSelector(request),
  });
  if (request.inlineVisualization && bytes.length > MAX_VISUALIZATION_BYTES) throw new Error("Visualization exceeds 1 MiB.");
  if (bytes.length > FILE_PULL_MAX_BYTES) throw new Error("File is too large to preview (maximum 2 MiB).");
  return {
    path: request.path, content: Buffer.from(bytes).toString("utf8"),
    ...(request.inlineVisualization && request.visualizationMessageId && {
      visualizationSource: ref.mediaType === SAVED_VISUALIZATION_TYPE ? "saved" as const : "current" as const,
    }),
  };
}
