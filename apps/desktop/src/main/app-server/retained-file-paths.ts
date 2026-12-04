import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type {
  AppServerThreadEntry,
  AppServerThreadFilePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import { threadAssetRoot, type ThreadAssetOwner } from "./thread-assets";

const CONTENT_DIGEST = /^[a-f0-9]{64}$/u;

function needsPath(part: { type: string }): part is AppServerThreadFilePart {
  return part.type === "file" && !(part as AppServerThreadFilePart).path;
}

/**
 * Messages saved before file parts kept their retained path still have the
 * retained copy, at `<thread assets>/<sha256>/<name>`. Fill in a missing path
 * when exactly one retained file has the part's name (and size, when known).
 * The asset directory is scanned once per call, and only when a part needs it.
 */
export async function withRetainedFilePaths(
  entries: AppServerThreadEntry[],
  owner: ThreadAssetOwner,
): Promise<AppServerThreadEntry[]> {
  const wanted = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message" || entry.role !== "user") continue;
    for (const part of entry.parts ?? []) {
      if (needsPath(part)) wanted.add(part.name);
    }
  }
  if (wanted.size === 0) return entries;

  const root = threadAssetRoot(owner);
  const digests = await readdir(root).catch(() => [] as string[]);
  const retained = new Map<string, Array<{ path: string; size: number }>>();
  await Promise.all(digests.filter((name) => CONTENT_DIGEST.test(name)).map(async (digest) => {
    const names = await readdir(path.join(root, digest)).catch(() => [] as string[]);
    await Promise.all(names.filter((name) => wanted.has(name)).map(async (name) => {
      const filePath = path.join(root, digest, name);
      const info = await stat(filePath).catch(() => undefined);
      if (!info?.isFile()) return;
      const matches = retained.get(name) ?? [];
      matches.push({ path: filePath, size: info.size });
      retained.set(name, matches);
    }));
  }));
  if (retained.size === 0) return entries;

  return entries.map((entry) => {
    if (entry.type !== "message" || entry.role !== "user" || !entry.parts?.some(needsPath)) {
      return entry;
    }
    let changed = false;
    const parts = entry.parts.map((part) => {
      if (!needsPath(part)) return part;
      const candidates = (retained.get(part.name) ?? []).filter((candidate) =>
        part.sizeBytes === undefined || candidate.size === part.sizeBytes);
      // Two copies with one name are different files; neither is safe to pick.
      if (candidates.length !== 1) return part;
      changed = true;
      return { ...part, path: candidates[0]!.path };
    });
    return changed ? { ...entry, parts } : entry;
  });
}
