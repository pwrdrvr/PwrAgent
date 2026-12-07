import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type {
  AppServerThreadEntry,
  AppServerThreadFilePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import { threadAssetRoot, type ThreadAssetOwner } from "./thread-assets";
import { sanitizeTurnAttachmentName } from "./turn-input-attachment-files";

const CONTENT_DIGEST = /^[a-f0-9]{64}$/u;
const MAX_CACHED_LISTINGS = 64;

type RetainedFileSystem = {
  readdir: (directory: string) => Promise<string[]>;
  stat: (filePath: string) => Promise<{ isFile(): boolean; mtimeMs: number; size: number }>;
};

const defaultFileSystem: RetainedFileSystem = { readdir, stat };

/**
 * One thread's retained files, by stored name. A new copy adds a digest
 * directory and so changes the root's mtime; older parts only ever name files
 * that were already there, so a listing stays valid until that mtime moves.
 */
type RetainedListing = { mtimeMs: number; files: Map<string, string[]> };
const listings = new Map<string, RetainedListing>();

/** Test seam: forget cached listings between fixtures. */
export function clearRetainedFileListings(): void {
  listings.clear();
}

async function retainedListing(root: string, fs: RetainedFileSystem): Promise<Map<string, string[]> | undefined> {
  const rootInfo = await fs.stat(root).catch(() => undefined);
  if (!rootInfo) return undefined;
  const cached = listings.get(root);
  if (cached && cached.mtimeMs === rootInfo.mtimeMs) {
    listings.delete(root);
    listings.set(root, cached);
    return cached.files;
  }
  const files = new Map<string, string[]>();
  const digests = (await fs.readdir(root).catch(() => [] as string[]))
    .filter((name) => CONTENT_DIGEST.test(name));
  await Promise.all(digests.map(async (digest) => {
    for (const name of await fs.readdir(path.join(root, digest)).catch(() => [] as string[])) {
      const paths = files.get(name) ?? [];
      paths.push(path.join(root, digest, name));
      files.set(name, paths);
    }
  }));
  listings.delete(root);
  listings.set(root, { mtimeMs: rootInfo.mtimeMs, files });
  while (listings.size > MAX_CACHED_LISTINGS) {
    const oldest = listings.keys().next().value;
    if (oldest === undefined) break;
    listings.delete(oldest);
  }
  return files;
}

function needsPath(part: { type: string }): part is AppServerThreadFilePart {
  if (part.type !== "file") return false;
  const file = part as AppServerThreadFilePart;
  return !file.path && !file.audio;
}

/**
 * Messages saved before file parts kept their retained path still have the
 * retained copy, at `<thread assets>/<sha256>/<sanitized name>`. Fill in a
 * missing path when exactly one retained file has the part's name (and size,
 * when known). The asset directory is listed only when a part needs it, and
 * that listing is reused until the directory changes.
 */
export async function withRetainedFilePaths(
  entries: AppServerThreadEntry[],
  owner: ThreadAssetOwner,
  fs: RetainedFileSystem = defaultFileSystem,
): Promise<AppServerThreadEntry[]> {
  const wanted = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message" || entry.role !== "user") continue;
    for (const part of entry.parts ?? []) {
      if (needsPath(part)) wanted.add(sanitizeTurnAttachmentName(part.name));
    }
  }
  if (wanted.size === 0) return entries;

  const listing = await retainedListing(threadAssetRoot(owner), fs);
  if (!listing) return entries;
  type Retained = { exact: boolean; path: string; size: number };
  const retained = new Map<string, Retained[]>();
  await Promise.all([...wanted].map(async (name) => {
    // A case-insensitive disk (macOS, Windows) keeps one file for two names
    // that differ only by case, under whichever name was stored first, so
    // other spellings are candidates too.
    const candidates = [...listing].flatMap(([stored, paths]) =>
      stored.toLowerCase() === name.toLowerCase()
        ? paths.map((filePath) => ({ exact: stored === name, filePath }))
        : []);
    const matches = await Promise.all(candidates.map(async ({ exact, filePath }) => {
      const info = await fs.stat(filePath).catch(() => undefined);
      return info?.isFile() ? { exact, path: filePath, size: info.size } : undefined;
    }));
    const found = matches.filter((match): match is Retained => Boolean(match));
    if (found.length) retained.set(name, found);
  }));
  if (retained.size === 0) return entries;

  return entries.map((entry) => {
    if (entry.type !== "message" || entry.role !== "user" || !entry.parts?.some(needsPath)) {
      return entry;
    }
    let changed = false;
    const parts = entry.parts.map((part) => {
      if (!needsPath(part)) return part;
      const sized = (retained.get(sanitizeTurnAttachmentName(part.name)) ?? []).filter((candidate) =>
        part.sizeBytes === undefined || candidate.size === part.sizeBytes);
      // The exact name identifies the copy; another spelling only stands in
      // when no copy has the exact name.
      const exact = sized.filter((candidate) => candidate.exact);
      const candidates = exact.length ? exact : sized;
      // Two copies with one name are different files; neither is safe to pick.
      if (candidates.length !== 1) return part;
      changed = true;
      return { ...part, path: candidates[0]!.path };
    });
    return changed ? { ...entry, parts } : entry;
  });
}
