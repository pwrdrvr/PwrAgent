import { constants } from "node:fs";
import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { collectConcurrent } from "../../../shared/concurrent-work";

const MAX_POINTER_BYTES = 1024 * 1024;
// Replacing invalid bytes or stripping a BOM could change the path Git reads.
const pointerDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Bound both the file opened and the bytes read if a pointer is replaced. */
export async function readBoundedGitPointer(target: string): Promise<string> {
  const before = await stat(target);
  if (!before.isFile() || before.size > MAX_POINTER_BYTES) throw new Error("Unrecognized Git pointer");
  const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      throw new Error("Git pointer changed before it was read");
    }
    const buffer = Buffer.alloc(before.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== before.size) throw new Error("Git pointer changed during read");
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

export function parseGitPathPointer(contents: string): string | undefined {
  const value = contents.replace(/[\r\n]+$/, "");
  return value && !/[\r\n\0]/.test(value) ? value : undefined;
}

export function parseGitDirPointer(contents: string): string | undefined {
  return contents.startsWith("gitdir: ") ? parseGitPathPointer(contents.slice(8)) : undefined;
}

export function gitPointerTarget(parent: string, target: string): string {
  // Let the filesystem resolve symlinks before interpreting "..".
  return path.isAbsolute(target) ? target : parent + path.sep + target;
}

export function inferRepositoryFromGitdir(gitdirPath: string): {
  inferredRepositoryPath?: string;
  inferredWorktreeAdminName?: string;
} {
  const normalized = path.resolve(gitdirPath).replace(/[\\/]+$/, "");
  const match = normalized.match(/^(.*)[\\/]\.git[\\/]worktrees[\\/]([^\\/]+)$/);
  if (!match) {
    return {};
  }

  return {
    inferredRepositoryPath: path.resolve(match[1]),
    inferredWorktreeAdminName: match[2],
  };
}

export type GitDirectoryObservation = {
  repository: boolean;
  relationship: string;
  localRelationship?: string;
  head: string;
  checkoutRoot?: string;
  missingWorktreeRepository?: string;
  gitDirectory?: string;
  dotGitDirectory?: boolean;
  separateGitDirectory?: boolean;
  commonDirectory?: string;
  commonVersion?: string;
  physicalDirectory?: string;
  registeredWorktree?: boolean;
  standardWorktreeLink?: boolean;
};

type FileState = Awaited<ReturnType<typeof fileState>>;

async function fileState(target: string, signal?: AbortSignal, followSymlinks = true, onProgress?: () => void) {
  signal?.throwIfAborted();
  try {
    const info = await (followSymlinks ? stat : lstat)(target, { bigint: true });
    onProgress?.();
    // Directory mtimes change for ordinary edits, commits and sibling worktree
    // creation. Only replacement of the directory invalidates its identity.
    return {
      directory: info.isDirectory(),
      file: info.isFile(),
      device: info.dev,
      owner: info.uid,
      mode: info.mode,
      size: info.size,
      signature: [
        info.dev,
        info.ino,
        info.birthtimeNs,
        ...(info.isDirectory() ? [] : [info.size, info.mtimeNs, info.ctimeNs]),
      ].join(":"),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      onProgress?.();
      return undefined;
    }
    throw error;
  }
}

type ReadCommonFile = (target: string) => Promise<FileState>;

/** A display scan can share each common file only while its evidence is current. */
export function createGitDirectoryCommonFileObservation() {
  const files = new Map<string, { previous: Promise<FileState>; checkouts: Set<string> }>();
  return {
    readFor(cwd: string): ReadCommonFile {
      return (target) => {
        let sample = files.get(target);
        if (!sample) {
          sample = { previous: fileState(target), checkouts: new Set() };
          files.set(target, sample);
        }
        sample.checkouts.add(cwd);
        return sample.previous;
      };
    },
    async changedCheckouts(checkpoint: () => void): Promise<Set<string>> {
      const changed = new Set<string>();
      await collectConcurrent([...files], 16, async ([target, { previous, checkouts }]) => {
        checkpoint();
        try {
          const before = await previous;
          const current = await fileState(target);
          if (before?.signature === current?.signature && before?.owner === current?.owner && before?.mode === current?.mode) return;
        } catch {
          // A failed recheck cannot confirm the shared evidence.
        }
        for (const cwd of checkouts) changed.add(cwd);
      });
      return changed;
    },
  };
}

/**
 * On-demand filesystem evidence, never a timer or watcher. Tiny Git pointer
 * files are read only when their stat signature changes. This reads Git's
 * workspace metadata, never the coding harness's private storage.
 */
export function createGitDirectoryObserver(options: { navigation?: boolean; requireRegularHead?: boolean } = {}): (
  cwd: string,
  onCheckoutBoundary?: (root: string) => void,
  signal?: AbortSignal,
  readCommonFile?: ReadCommonFile,
  onProgress?: () => void,
) => Promise<GitDirectoryObservation | undefined> {
  const files = new Map<string, { signature: string; value: string }>();
  async function pointer(target: string, state: FileState, signal?: AbortSignal, onProgress?: () => void): Promise<string> {
    signal?.throwIfAborted();
    if (!state) {
      files.delete(target);
      return "";
    }
    if (!state.file || state.size > MAX_POINTER_BYTES) {
      throw new Error("Unrecognized Git pointer");
    }
    if (files.get(target)?.signature === state.signature) {
      return files.get(target)!.value;
    }
    const value = options.navigation ? await readBoundedGitPointer(target) : pointerDecoder.decode(await readFile(target));
    onProgress?.();
    if ((await fileState(target, signal, true, onProgress))?.signature !== state.signature) {
      throw new Error("Git pointer changed during directory observation");
    }
    files.set(target, { signature: state.signature, value });
    if (files.size > 4_096) files.delete(files.keys().next().value!);
    return value;
  }

  async function isBareBoundary(directory: string, signal?: AbortSignal, onProgress?: () => void): Promise<boolean> {
    const headPath = path.join(directory, "HEAD");
    // For checkout reuse, even a dangling HEAD symlink can change Git's
    // discovery boundary. Leave any intervening HEAD entry to Git.
    if (options.requireRegularHead) return Boolean(await fileState(headPath, signal, false, onProgress));
    const head = await fileState(headPath, signal, true, onProgress);
    if (!head?.file) return false;
    const objects = await fileState(path.join(directory, "objects"), signal, true, onProgress);
    const refs = await fileState(path.join(directory, "refs"), signal, true, onProgress);
    if (!objects?.directory || !refs?.directory) return false;
    return /^(?:ref:\s*refs\/[^\s]+|[a-f0-9]{40}|[a-f0-9]{64})$/i.test((await pointer(headPath, head, signal, onProgress)).trim());
  }

  return async (cwd, onCheckoutBoundary, signal, readCommonFile, onProgress) => {
    const observeFile = (target: string) => fileState(target, signal, true, onProgress);
    const observeCommon = readCommonFile ?? observeFile;
    const directory = await observeFile(cwd);
    if (!directory?.directory) return undefined;
    signal?.throwIfAborted();
    const resolved = await realpath(cwd);
    onProgress?.();
    // Git discovers repositories from the physical directory. Walking the
    // alias's parents misses .git when cwd links to a repository subdirectory.
    let parent = resolved;
    let dotGit: FileState;
    let dotGitPath: string;
    const belowCheckout: string[] = [];
    const unversioned = () => ({
      repository: false,
      relationship: JSON.stringify([resolved, directory.signature, "unversioned"]),
      head: "",
    });
    for (;;) {
      dotGitPath = path.join(parent, ".git");
      dotGit = await observeFile(dotGitPath);
      if (dotGit) break;
      const next = path.dirname(parent);
      if (parent === next) return unversioned();
      // Git stops at a filesystem boundary unless an environment override
      // permits it. Navigation does not project directories under overrides.
      if (options.navigation && (await observeFile(next))?.device !== directory.device) return undefined;
      belowCheckout.push(parent);
      parent = next;
    }
    // A bare repository can stop Git before an enclosing .git entry. Paths
    // with no enclosing checkout already use the ordinary directory fallback.
    for (const directory of belowCheckout) {
      if (await isBareBoundary(directory, signal, onProgress)) {
        return options.navigation && !options.requireRegularHead ? unversioned() : undefined;
      }
    }
    onCheckoutBoundary?.(parent);
    const link = dotGit.directory ? "" : await pointer(dotGitPath, dotGit, signal, onProgress);
    const gitdirPointer = parseGitDirPointer(link);
    if (!dotGit.directory && !gitdirPointer) return undefined;
    const adminTarget = gitdirPointer ? gitPointerTarget(parent, gitdirPointer) : dotGitPath;
    const admin = await observeFile(adminTarget);
    signal?.throwIfAborted();
    const gitdir = gitdirPointer && admin?.directory ? await realpath(adminTarget) : adminTarget;
    if (gitdirPointer && admin?.directory) onProgress?.();
    const headPath = path.join(gitdir, "HEAD");
    // A reusable stack checkout must defer to Git for HEAD symlinks.
    const head = admin?.directory ? await fileState(headPath, signal, !options.requireRegularHead, onProgress) : undefined;
    if (!admin?.directory || !head?.file) {
      // Git can accept a symbolic HEAD pointing to an unborn ref. Only treat
      // HEAD as missing after checking the directory entry itself.
      if (!options.navigation && gitdirPointer
        && (!admin?.directory || (!head && !await fileState(headPath, signal, false, onProgress)))) {
        const { inferredRepositoryPath } = inferRepositoryFromGitdir(adminTarget);
        if (inferredRepositoryPath) {
          return {
            repository: false,
            checkoutRoot: parent,
            missingWorktreeRepository: inferredRepositoryPath,
            relationship: JSON.stringify([resolved, parent, dotGit.signature, link, "missing-worktree-admin"]),
            head: "",
          };
        }
      }
      return undefined;
    }
    const commonPath = path.join(gitdir, "commondir");
    const commonState = await observeFile(commonPath);
    const common = parseGitPathPointer(await pointer(commonPath, commonState, signal, onProgress));
    if (commonState && !common) return undefined;
    signal?.throwIfAborted();
    const commonDir = gitdirPointer && common === "../.." ? path.dirname(path.dirname(gitdir))
      : common ? await realpath(gitPointerTarget(adminTarget, common)) : gitdir;
    if (common && !(gitdirPointer && common === "../..")) onProgress?.();
    const commonInfo = await observeCommon(commonDir);
    if (!commonInfo?.directory) return undefined;
    const configPath = path.join(commonDir, "config");
    const config = await observeCommon(configPath);
    const worktreeConfig = await fileState(path.join(gitdir, "config.worktree"), signal, !options.requireRegularHead, onProgress);
    const backlink = await observeFile(path.join(gitdir, "gitdir"));
    if (options.navigation) {
      const owner = process.getuid?.();
      if (owner !== undefined && (dotGit.owner !== BigInt(owner)
        || admin.owner !== BigInt(owner)
        || (resolved === parent ? directory : await observeFile(parent))?.owner !== BigInt(owner))) return undefined;
      const objects = await observeCommon(path.join(commonDir, "objects"));
      const configText = await pointer(configPath, config, signal, onProgress);
      // A layout hint cannot account for injected configuration, an external
      // work tree or a bare main repository. Leave those layouts to Git.
      if (!objects?.directory || worktreeConfig
        || configText.split(/\r?\n/).some((line) => {
          const entry = line.trim();
          // Git permits a setting directly after its section header.
          const setting = entry.replace(/^\[\s*core\s*\]\s*/i, "");
          return /^\[\s*include/i.test(entry) || /^worktree\b/i.test(setting)
            || (/^bare\b/i.test(setting) && !/^bare\s*=\s*false$/i.test(setting));
        })) return undefined;
    }
    // Reftable's HEAD is a static compatibility file. Ref updates atomically
    // replace tables.list instead. Observe both stacks: linked worktrees own
    // their HEAD stack while ordinary refs live in the common directory.
    const refs = await observeFile(path.join(gitdir, "reftable", "tables.list"));
    const commonRefs = commonDir === gitdir
      ? refs
      : await observeCommon(path.join(commonDir, "reftable", "tables.list"));
    if (refs?.directory || commonRefs?.directory) return undefined;
    const worktreeLink = gitdirPointer?.replaceAll("/", path.sep);
    const standardWorktreeLink = options.navigation && worktreeLink === gitdir && common === "../.."
      && path.dirname(gitdir) === path.join(commonDir, "worktrees")
      && parseGitPathPointer(await pointer(path.join(gitdir, "gitdir"), backlink, signal, onProgress))?.replaceAll("/", path.sep) === dotGitPath;
    const registeredWorktree = options.requireRegularHead && standardWorktreeLink && resolved === parent && !refs && !commonRefs
      && (await fileState(dotGitPath, signal, false, onProgress))?.file
      && /^(?:ref: refs\/heads\/[^\r\n]+|[0-9a-f]{40}|[0-9a-f]{64})\r?\n?$/
        .test(await pointer(path.join(gitdir, "HEAD"), head, signal, onProgress));
    return {
      repository: true,
      physicalDirectory: resolved,
      registeredWorktree,
      standardWorktreeLink,
      checkoutRoot: parent,
      gitDirectory: gitdir,
      dotGitDirectory: dotGit.directory,
      separateGitDirectory: !dotGit.directory && !commonState && !backlink,
      commonDirectory: commonDir,
      commonVersion: JSON.stringify([commonDir, commonInfo.signature, config?.signature]),
      relationship: JSON.stringify([
        resolved, directory.signature, dotGitPath, dotGit.signature, link,
        gitdir, admin.signature, common, commonState?.signature, commonInfo.signature,
        config?.signature, worktreeConfig?.signature, backlink?.signature,
      ]),
      localRelationship: JSON.stringify([
        resolved, directory.signature, dotGitPath, dotGit.signature, link,
        gitdir, admin.signature, common, commonState?.signature, commonInfo.signature,
        worktreeConfig?.signature, backlink?.signature,
      ]),
      // Ref table contents matter to branch enrichment, but refreshing refs
      // does not change the checkout identity used by the stack reader.
      head: JSON.stringify(options.requireRegularHead ? [head.signature] : [head.signature, refs?.signature, commonRefs?.signature]),
    };
  };
}
