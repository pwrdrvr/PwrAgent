import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, opendir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { FederationRoleDeniedError } from "@pwragent/federation/federation-router";
import {
  REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE,
  type RegisteredRemoteProject,
  type RemoteProjectAction,
  type RemoteProjectLocation,
  type RemoteProjectResult,
  type RemoteProjectRequests,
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
  REMOTE_PROJECT_STAGING_PREFIX,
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
  register: (project: RegisteredRemoteProject) => Promise<string | void>;
  readGithubToken?: () => Promise<string | null>;
  clone?: typeof runRemoteProjectClone;
};

type CloneReceipt = {
  fingerprint: string;
  result: Promise<RegisteredRemoteProject>;
  done: boolean;
  cancellable: boolean;
  cancelled: boolean;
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

  abortClones(): void {
    for (const receipt of this.receipts.values()) {
      if (!receipt.done) receipt.controller.abort(new Error("The owning instance is stopping."));
    }
  }

  async drainClones(): Promise<void> {
    this.abortClones();
    await Promise.allSettled([...this.receipts.values()].filter((receipt) => !receipt.done).map((receipt) => receipt.result));
  }

  async handle(source: string, action: RemoteProjectAction, raw: unknown): Promise<RemoteProjectResult> {
    this.assertGrant(source);
    const request = parseRemoteProjectRequest(action, raw);
    switch (request.action) {
      case "listRoots": {
        const roots = await this.roots();
        this.assertGrant(source);
        return { action: request.action, roots };
      }
      case "browse": {
        const page = await this.browse(request.location, request.filter);
        this.assertGrant(source);
        return { action: request.action, ...page };
      }
      case "register": {
        const folder = await this.folder(request.location);
        return { action: request.action, project: await this.register(source, folder) };
      }
      case "clone":
        return { action: request.action, project: await this.clone(source, request) };
      case "cancelClone": {
        const receipt = this.receipts.get(this.receiptKey(source, request.requestId));
        if (receipt?.cancellable) {
          receipt.cancellable = false;
          receipt.cancelled = true;
          receipt.controller.abort(new Error(REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE));
        }
        return { action: request.action, requested: receipt?.cancelled === true };
      }
    }
  }

  private assertGrant(source: string): void {
    if (!source || !this.options.canManageProjects(source)) {
      throw new FederationRoleDeniedError("This viewer needs a project-management grant on the owning instance.");
    }
  }

  private configuredRoots(): string[] {
    return this.options.roots().slice(0, MAX_ROOTS).filter((configured) => path.isAbsolute(configured)
      && !/^[\\/]{2}/.test(configured) && !configured.split(/[\\/]/).includes("..") && !/\p{Cc}/u.test(configured));
  }

  private async canonicalRoot(configured: string): Promise<string | undefined> {
    const canonical = await realpath(configured).catch(() => undefined);
    if (!canonical || path.relative(configured, canonical) !== ""
      || canonical === path.parse(canonical).root || /^[\\/]{2}/.test(canonical)
      || !canonical.slice(path.parse(canonical).root.length).split(path.sep).every(isRemoteProjectFolderName)
      || Buffer.byteLength(canonical) > REMOTE_PROJECT_MAX_PATH_BYTES) return undefined;
    if (await lstat(canonical).then((info) => info.isDirectory(), () => false)) return canonical;
  }

  private async roots(): Promise<string[]> {
    const result = new Set<string>();
    for (const configured of this.configuredRoots()) {
      const canonical = await this.canonicalRoot(configured);
      if (canonical) result.add(canonical);
    }
    return [...result];
  }

  private async isAllowedRoot(root: string): Promise<boolean> {
    if (!path.isAbsolute(root)) return false;
    for (const configured of this.configuredRoots()) {
      // A configured path can resolve only to its own canonical spelling.
      if (path.relative(configured, root) === "" && await this.canonicalRoot(configured) === root) return true;
    }
    return false;
  }

  private async folder({ root, segments }: RemoteProjectLocation): Promise<string> {
    if (!(await this.isAllowedRoot(root))) throw new ProjectFolderUnavailable();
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
    this.assertNotPending(folder);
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
    // compare them as distinct. The final mkdir also arbitrates across processes.
    return folder.normalize("NFC").toLowerCase();
  }

  private assertNotPending(folder: string): void {
    const key = this.destinationKey(folder);
    for (const pending of this.pendingDestinations) {
      if (isInsideDirectory(pending, key)) throw new Error("A repository is still being cloned into this folder.");
    }
  }

  private async register(source: string, folder: string, fromClone = false): Promise<RegisteredRemoteProject> {
    this.assertGrant(source);
    if (!fromClone) this.assertNotPending(folder);
    const directoryPath = canonicalizeNavigationPath(folder);
    const project = { directoryPath, directoryKey: `directory:${directoryPath}`, directoryLabel: path.basename(folder) };
    const persistedKey = await this.options.register(project).catch(() => {
      throw new Error("The folder could not be registered on the owning instance.");
    });
    return { ...project, directoryKey: persistedKey ?? project.directoryKey };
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
      if (previous.done && previous.cancelled) throw new Error(REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE);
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
    const receipt = { fingerprint, result, done: false, controller, cancellable: true, cancelled: false };
    this.receipts.set(key, receipt);
    void result.then(
      () => { this.activeClones--; receipt.done = true; },
      () => {
        this.activeClones--;
        // Keep accepted cancellation in the same bounded cache as completed clones.
        if (receipt.cancelled) receipt.done = true;
        else this.receipts.delete(key);
      },
    );
    return result;
  }

  private async cloneAndRegister(source: string, request: RemoteProjectRequests["clone"], signal: AbortSignal, finishCheckout: () => void): Promise<RegisteredRemoteProject> {
    const root = await this.folder({ root: request.root, segments: [] });
    this.assertNotPending(root);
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
      await this.assertDestinationMissing(destination);
      const staging = await mkdtemp(path.join(root, REMOTE_PROJECT_STAGING_PREFIX)).catch(() => {
        throw new Error("The owning instance could not create a staging folder.");
      });
      const verifyStaging = await this.claimStagingFolder(root, staging);
      let cleanup = true;
      let verifyPublished: () => Promise<string>;
      try {
        await (this.options.clone ?? runRemoteProjectClone)({
          cwd: staging, url: request.url, branch: request.branch, signal,
          readGithubToken: this.options.readGithubToken,
          beforeSpawn: async () => { this.assertGrant(source); await verifyStaging(); },
        });
        this.assertGrant(source);
        await verifyStaging();
        signal.throwIfAborted();
        // Only owner shutdown can cancel after publication starts. A failed
        // publication can leave an incomplete checkout for the owner to inspect.
        finishCheckout();
        verifyPublished = await this.publishCheckout(source, staging, { root, segments: [name] }, signal);
      } catch (error) {
        // An unjoined child can still be writing to staging.
        cleanup = !(error instanceof OwnedCommandCleanupError);
        throw error;
      } finally {
        if (cleanup) {
          await verifyStaging().then(() => rm(staging, { recursive: true })).catch(() => {
            throw new Error("The owner could not safely clean up the clone staging folder.");
          });
        }
      }
      return await this.register(source, await verifyPublished(), true);
    } finally {
      this.pendingDestinations.delete(destinationKey);
    }
  }

  private async assertDestinationMissing(destination: string): Promise<void> {
    const present = await lstat(destination).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw new ProjectFolderUnavailable();
    });
    if (present) throw new Error("A folder with that name already exists. Choose another name or add the existing folder.");
  }

  private async claimStagingFolder(root: string, staging: string): Promise<() => Promise<void>> {
    const claimed = await lstat(staging, { bigint: true });
    const verify = async () => {
      const current = await lstat(staging, { bigint: true });
      if (!claimed.isDirectory() || !current.isDirectory() || !sameDirectory(current, claimed)
        || await realpath(staging) !== staging || !(await this.isAllowedRoot(root))) {
        throw new ProjectFolderUnavailable();
      }
    };
    await verify();
    return verify;
  }

  private async publishCheckout(source: string, staging: string, location: RemoteProjectLocation, signal: AbortSignal): Promise<() => Promise<string>> {
    const root = await this.folder({ root: location.root, segments: [] });
    const destination = path.join(root, ...location.segments);
    this.assertGrant(source);
    signal.throwIfAborted();
    await mkdir(destination, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error("A folder with that name already exists. Choose another name or add the existing folder.");
      throw new Error("The owning instance could not create the destination folder.");
    });
    // On failure leave the public path alone. It may already belong to another writer.
    const publicationError = new Error("The owner could not finish publishing the checkout. Check the destination folder before trying again.");
    try {
      const reserved = await lstat(destination, { bigint: true });
      const verify = async () => {
        signal.throwIfAborted();
        const canonical = await realpath(destination);
        const current = await lstat(destination, { bigint: true });
        if (!reserved.isDirectory() || !current.isDirectory() || !sameDirectory(reserved, current)
          || path.relative(destination, canonical) !== "") throw publicationError;
        signal.throwIfAborted();
        return canonical;
      };
      await this.folder(location);
      for await (const entry of await opendir(staging)) {
        await cp(path.join(staging, entry.name), path.join(destination, entry.name), {
          recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
          mode: constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
          filter: async () => { await verify(); return true; },
        });
      }
      return async () => {
        try {
          await this.folder(location);
          return await verify();
        } catch {
          throw publicationError;
        }
      };
    } catch {
      throw publicationError;
    }
  }
}
