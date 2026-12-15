import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { scriptSlug, type ScriptFiles } from "@pwragent/owner-core/script-registry";

function directory(root: string, writable: boolean): string {
  if (writable) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error("Expected a scripts directory");
  return root;
}

function read(dir: string, slug: string): string {
  const file = path.join(dir, scriptSlug(slug) + ".mjs");
  if (!lstatSync(file).isFile()) throw new Error("Expected a regular script");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error("Invalid script file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export class ScriptFileStore implements ScriptFiles {
  private readonly dir: string;

  constructor(root: string) {
    this.dir = path.join(root, "scripts");
  }

  read(slug: string): string {
    return read(directory(this.dir, false), slug);
  }

  write(slug: string, source: string, replace: boolean): void {
    const dest = path.join(directory(this.dir, true), scriptSlug(slug) + ".mjs");
    const temp = dest + "." + randomUUID();
    try {
      writeFileSync(temp, source, { flag: "wx", mode: 0o600 });
      // Scripts share a root across profiles. Never replace an unregistered
      // file, even when another profile publishes between lookup and install.
      if (replace) renameSync(temp, dest);
      else linkSync(temp, dest);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  remove(slug: string): void {
    rmSync(path.join(directory(this.dir, false), scriptSlug(slug) + ".mjs"));
  }

  repository(root: string, slug?: string): { slug: string; source: string }[] {
    const files = [];
    try {
      const base = directory(path.join(root, ".pwragent"), false);
      const dir = directory(path.join(base, "scripts"), false);
      if (dir === this.dir) return [];
      const names = slug ? [slug + ".mjs"] : readdirSync(dir).filter((name) => name.endsWith(".mjs")).slice(0, 128);
      for (const name of names) {
        const key = name.slice(0, -4);
        try {
          files.push({ slug: key, source: read(dir, key) });
        } catch {
          // Ignore symlinks, invalid names and concurrently removed entries.
        }
      }
    } catch {
      // Most projects do not have repository scripts.
    }
    return files;
  }
}
