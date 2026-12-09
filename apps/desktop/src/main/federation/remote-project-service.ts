import { Buffer } from "node:buffer";
import { lstat, mkdir, opendir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { FederationRoleDeniedError } from "@pwragent/federation/federation-router";
import type {
  RegisteredRemoteProject,
  RemoteProjectAction,
  RemoteProjectLocation,
  RemoteProjectResult,
  RemoteProjectRequests,
} from "@pwragent/shared/contracts/remote-projects";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import type { EnsureDirectoryLaunchpadRequest } from "@pwragent/shared/contracts/agent";
import { isInsideDirectory } from "../bundled-git";
import { OwnedCommandCleanupError } from "../owned-text-command";
import { FEDERATION_COLLECTION_PAGE_BYTES, FEDERATION_COLLECTION_PAGE_ROWS } from "./federation-collection-reads";
import {
  isRemoteProjectFolderName,
  parseRemoteProjectRequest,
  REMOTE_PROJECT_MAX_PATH_BYTES,
} from "./remote-project-input";
import { runRemoteProjectClone } from "./remote-project-git";

const MAX_ROOTS = 32;
const MAX_FOLDER_ENTRIES_SCANNED = 1024;
const MAX_ACTIVE_CLONES = 2;
const MAX_CLONE_RECEIPTS = 64;

export function remoteProjectLaunchpadRequest(project: RegisteredRemoteProject, now = Date.now()): EnsureDirectoryLaunchpadRequest {
  return { ...project, directoryKind: "directory", registeredAt: now };
}

type Options = {
  roots: () => readonly string[];
  canManageProjects: (sourceInstanceId: string) => boolean;
  register: (project: RegisteredRemoteProject) => Promise<void>;
  readGithubToken?: () => Promise<string | null>;
  clone?: typeof runRemoteProjectClone;
};

type CloneReceipt = {
  fingerprint: string;
  result: Promise<RegisteredRemoteProject>;
  done: boolean;
  cancellable: boolean;
  controller: AbortController;
};

class ProjectFolderUnavailable extends Error {
  constructor() {
    super("The folder is unavailable or outside the allowed project roots.");
  }
}

function sameDirectory(left: { dev: bigint; ino: bigint }, right: { dev: bigint; ino: bigint }): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export class RemoteProjectService {
  private readonly pendingDestinations = new Set<string>();
  private readonly receipts = new Map<string, CloneReceipt>();
  private activeClones = 0;

  constructor(private readonly options: Options) {}

  async handle(source: string, action: RemoteProjectAction, raw: unknown): Promise<RemoteProjectResult> {
    this.assertGrant(source);
    const request = parseRemoteProjectRequest(action, raw);
    switch (request.action) {
      case "listRoots":
        return { action: request.action, roots: await this.roots() };
      case "browse":
        return { action: request.action, ...await this.browse(request.location, request.filter) };
      case "register": {
        const folder = await this.folder(request.location);
        return { action: request.action, project: await this.register(source, folder) };
      }
      case "clone":
        return { action: request.action, project: await this.clone(source, request) };
      case "cancelClone": {
        const receipt = this.receipts.get(this.receiptKey(source, request.requestId));
        const requested = receipt?.cancellable === true;
        if (requested) receipt.controller.abort(new Error("Cloning was cancelled."));
        return { action: request.action, requested };
      }
    }
  }

  private assertGrant(source: string): void {
    if (!source || !this.options.canManageProjects(source)) {
      throw new FederationRoleDeniedError("This viewer needs a project-management grant on the owning instance.");
    }
  }

  private async roots(): Promise<string[]> {
    const result = new Set<string>();
    for (const configured of this.options.roots().slice(0, MAX_ROOTS)) {
      if (!path.isAbsolute(configured) || /^[\\/]{2}/.test(configured)
        || configured.split(/[\\/]/).includes("..") || /\p{Cc}/u.test(configured)) continue;
      const canonical = await realpath(configured).catch(() => undefined);
      const configuredPath = path.resolve(configured);
      if (!canonical || path.relative(configuredPath, canonical) !== ""
        || canonical === path.parse(canonical).root || /^[\\/]{2}/.test(canonical)
        || !canonical.slice(path.parse(canonical).root.length).split(path.sep).every(isRemoteProjectFolderName)
        || Buffer.byteLength(canonical) > REMOTE_PROJECT_MAX_PATH_BYTES) continue;
      if (await lstat(canonical).then((info) => info.isDirectory(), () => false)) result.add(canonical);
    }
    return [...result];
  }

  private async folder({ root, segments }: RemoteProjectLocation): Promise<string> {
    if (!(await this.roots()).includes(root)) throw new ProjectFolderUnavailable();
    let folder = root;
    try {
      for (const segment of segments) {
        folder = path.join(folder, segment);
        if (!(await lstat(folder)).isDirectory()) throw new ProjectFolderUnavailable();
      }
      const canonical = await realpath(folder);
      if (!isInsideDirectory(root, canonical) || !(await lstat(canonical)).isDirectory()) throw new ProjectFolderUnavailable();
      return canonical;
    } catch {
      throw new ProjectFolderUnavailable();
    }
  }

  private async browse(location: RemoteProjectLocation, filter?: string) {
    const folder = await this.folder(location);
    const folders: string[] = [];
    const query = filter?.toLowerCase();
    let bytes = 0;
    try {
      const dir = await opendir(folder);
      try {
        for (let scanned = 0; scanned < MAX_FOLDER_ENTRIES_SCANNED; scanned++) {
          const entry = await dir.read();
          if (!entry) return { folders: folders.sort(), truncated: false };
          if (!entry.isDirectory() || !isRemoteProjectFolderName(entry.name)
            || (query && !entry.name.toLowerCase().includes(query))
            || this.pendingDestinations.has(this.destinationKey(path.join(folder, entry.name)))) continue;
          bytes += Buffer.byteLength(JSON.stringify(entry.name)) + 1;
          if (folders.length === FEDERATION_COLLECTION_PAGE_ROWS || bytes > FEDERATION_COLLECTION_PAGE_BYTES - 4096) break;
          folders.push(entry.name);
        }
        return { folders: folders.sort(), truncated: true };
      } finally {
        await dir.close();
      }
    } catch {
      throw new ProjectFolderUnavailable();
    }
  }

  private destinationKey(folder: string): string {
    // Deduplicate case and Unicode spelling aliases even on filesystems that
    // compare them as distinct. mkdir also arbitrates with other owner processes.
    return folder.normalize("NFC").toLowerCase();
  }

  private async register(source: string, folder: string, fromClone = false): Promise<RegisteredRemoteProject> {
    this.assertGrant(source);
    if (!fromClone && this.pendingDestinations.has(this.destinationKey(folder))) {
      throw new Error("A repository is still being cloned into this folder.");
    }
    const directoryPath = canonicalizeNavigationPath(folder);
    const project = { directoryPath, directoryKey: `directory:${directoryPath}`, directoryLabel: path.basename(folder) };
    await this.options.register(project).catch(() => {
      throw new Error("The folder could not be registered on the owning instance.");
    });
    return project;
  }

  private receiptKey(source: string, requestId: string): string {
    return JSON.stringify([source, requestId]);
  }

  private clone(source: string, request: RemoteProjectRequests["clone"]): Promise<RegisteredRemoteProject> {
    const key = this.receiptKey(source, request.requestId);
    const fingerprint = JSON.stringify(request);
    const previous = this.receipts.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error("This clone request ID was already used.");
      return previous.result;
    }
    if (this.activeClones >= MAX_ACTIVE_CLONES) throw new Error("The owning instance is busy cloning repositories. Try again shortly.");
    if (this.receipts.size >= MAX_CLONE_RECEIPTS) {
      for (const [id, receipt] of this.receipts) {
        if (receipt.done) {
          this.receipts.delete(id);
          break;
        }
      }
    }
    this.activeClones++;
    const controller = new AbortController();
    const result = this.cloneAndRegister(source, request, controller.signal, () => { receipt.cancellable = false; });
    const receipt = { fingerprint, result, done: false, controller, cancellable: true };
    this.receipts.set(key, receipt);
    void result.then(
      () => { this.activeClones--; receipt.done = true; },
      () => { this.activeClones--; this.receipts.delete(key); },
    );
    return result;
  }

  private async cloneAndRegister(source: string, request: RemoteProjectRequests["clone"], signal: AbortSignal, finishCheckout: () => void): Promise<RegisteredRemoteProject> {
    const root = await this.folder({ root: request.root, segments: [] });
    const url = new URL(request.url);
    const name = request.folderName ?? path.posix.basename(url.pathname).replace(/\.git$/i, "");
    if (!isRemoteProjectFolderName(name) || Buffer.byteLength(root) + Buffer.byteLength(name) + 1 > REMOTE_PROJECT_MAX_PATH_BYTES) {
      throw new Error("Enter a valid destination folder name.");
    }
    const destination = path.join(root, name);
    const destinationKey = this.destinationKey(destination);
    if (this.pendingDestinations.has(destinationKey)) throw new Error("A repository is already being cloned into this folder.");
    this.pendingDestinations.add(destinationKey);
    try {
      this.assertGrant(source);
      signal.throwIfAborted();
      await mkdir(destination, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new Error("A folder with that name already exists. Choose another name or add the existing folder.");
        throw new Error("The owning instance could not create the destination folder.");
      });
      const location = { root, segments: [name] };
      const claimed = await lstat(destination, { bigint: true }).catch(() => undefined);
      const verifyClaim = async () => {
        const canonical = await this.folder(location);
        const current = await lstat(canonical, { bigint: true }).catch(() => undefined);
        if (!claimed?.isDirectory() || !current?.isDirectory() || !sameDirectory(current, claimed)) {
          throw new ProjectFolderUnavailable();
        }
        return canonical;
      };
      let canonical: string;
      try {
        await (this.options.clone ?? runRemoteProjectClone)({
          cwd: destination, url: request.url, branch: request.branch,
          signal,
          readGithubToken: this.options.readGithubToken,
          beforeSpawn: async () => { this.assertGrant(source); await verifyClaim(); },
        });
        canonical = await verifyClaim();
        signal.throwIfAborted();
      } catch (error) {
        if (error instanceof OwnedCommandCleanupError) throw error;
        try {
          await verifyClaim();
          await rm(destination, { recursive: true });
        } catch {
          throw new Error("Cloning failed. The owner could not safely clean up the destination folder.");
        }
        throw error;
      }
      // Keep a successful checkout if registration fails. A retry can add it
      // through Existing folder, and an uncertain DB result cannot orphan a row.
      finishCheckout();
      return await this.register(source, canonical, true);
    } finally {
      this.pendingDestinations.delete(destinationKey);
    }
  }
}
