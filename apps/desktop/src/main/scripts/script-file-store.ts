import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync,
  readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { scriptSlug, type ScriptFiles } from "@pwragent/owner-core/script-registry";

const maxBytes = 128 * 1024;

function directory(root: string, create = false): string | undefined {
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error("Expected a scripts directory");
  return realpathSync(root);
}

function read(file: string): string {
  const before = lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) throw new Error("Invalid script file");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== before.size
      || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error("Script changed while opening");
    // Bound the actual read even if another writer grows the file after fstat.
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error("Script changed while reading");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(dir: string) {
  if (process.platform === "win32") return;
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function blobName(hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid source digest");
  return hash + ".mjs";
}

export class ScriptFileStore implements ScriptFiles {
  private readonly legacy: string;
  private readonly blobs: string;

  constructor(root: string, profileDir = root) {
    this.legacy = path.join(root, "scripts");
    this.blobs = path.join(profileDir, "script-revisions");
  }

  legacyExists(slug: string) {
    const dir = directory(this.legacy);
    return Boolean(dir && lstatSync(path.join(dir, scriptSlug(slug) + ".mjs"), { throwIfNoEntry: false }));
  }

  read(hash: string, legacySlug?: string): string {
    const dir = directory(legacySlug ? this.legacy : this.blobs);
    if (!dir) throw new Error("Missing script source");
    return read(path.join(dir, legacySlug ? scriptSlug(legacySlug) + ".mjs" : blobName(hash)));
  }

  // Called under the profile's immediate SQLite writer transaction. Never
  // replace a referenced file or undo an install that another version can use.
  write(hash: string, source: string): void {
    if (Buffer.byteLength(source) > maxBytes) throw new Error("Script source too large");
    const name = blobName(hash);
    const dir = directory(this.blobs, true)!;
    const dest = path.join(dir, name);
    if (!lstatSync(dest, { throwIfNoEntry: false })) {
      const temp = path.join(dir, "." + randomUUID());
      try {
        writeFileSync(temp, source, { flag: "wx", mode: 0o600, flush: true });
        renameSync(temp, dest);
      } finally {
        rmSync(temp, { force: true });
      }
    }
    if (read(dest) !== source) throw new Error("Script source changed outside the registry");
    syncDirectory(dir);
    syncDirectory(path.dirname(dir));
  }

  private workspace(root: string) {
    const base = directory(path.join(root, ".pwragent"));
    const dir = base && directory(path.join(base, "scripts"));
    if (dir && dir !== directory(this.legacy)) return dir;
  }

  reserved(root: string, slug: string) {
    const dir = this.workspace(root);
    return Boolean(dir && lstatSync(path.join(dir, scriptSlug(slug) + ".mjs"), { throwIfNoEntry: false }));
  }

  repository(root: string, slug?: string): { slug: string; source: string }[] {
    if (slug !== undefined) scriptSlug(slug);
    const dir = this.workspace(root);
    if (!dir) return [];
    const names: string[] = [];
    if (slug) names.push(slug + ".mjs");
    else {
      const entries = opendirSync(dir);
      try {
        for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
          if (names.length === 128) throw new Error("Workspace scripts directory exceeds 128 entries");
          names.push(entry.name);
        }
      } finally {
        entries.closeSync();
      }
    }
    const files = [];
    for (const name of names.sort()) {
      if (!name.endsWith(".mjs")) continue;
      try {
        const key = scriptSlug(name.slice(0, -4));
        files.push({ slug: key, source: read(path.join(dir, name)) });
      } catch {
        // Skip malformed, unsafe and concurrently removed entries. A bad
        // entry still reserves its name against writable publications.
      }
    }
    return files;
  }
}
