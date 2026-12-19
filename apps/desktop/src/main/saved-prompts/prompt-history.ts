import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PromptMode, PromptTemplate } from "@pwragent/shared/prompt-template";

type Snapshot = PromptTemplate & { description?: string; mode?: PromptMode };
export type PromptChange = { author: string; reason: string; restoredFrom?: string };
type Entry = PromptChange & { previous?: string; version: string; timestamp: number; snapshot?: Snapshot };

export async function rejectLink(file: string) {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info?.isSymbolicLink()) throw new Error("Linked prompt directory is not supported.");
  return info;
}

export function promptVersion(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export class MissingPromptRevision extends Error {}

export function promptHistory(directory: string, name: string, projectPath?: string) {
  const id = promptVersion(JSON.stringify([name, projectPath?.replace(/[\\/]+$/, "")]));
  const folder = path.join(directory, ".history-" + id);
  async function read(version: string) {
    if (!/^[a-f0-9]{64}$/.test(version)) throw new Error("Invalid history revision.");
    await rejectLink(folder);
    const file = path.join(folder, version + ".json");
    const info = await rejectLink(file);
    if (!info) throw new MissingPromptRevision("Unknown history revision.");
    if (!info.isFile() || info.size > 512 * 1024) throw new Error("Unknown history revision.");
    const entry = JSON.parse(await readFile(file, "utf8")) as Entry;
    if (entry.version !== version) throw new Error("Invalid history entry.");
    return entry;
  }
  const head = path.join(folder, "head");
  async function latest() {
    if (!await rejectLink(folder)) return;
    const info = await rejectLink(head);
    if (!info) return;
    if (!info.isFile() || info.size > 2048) throw new Error("Invalid prompt history.");
    const raw = await readFile(head, "utf8");
    if (/^[a-f0-9]{64}$/.test(raw)) return raw;
    // Recovery after interruption or failure to compact the intent. Atomic
    // replacement/unlink of the Markdown, not compaction, commits the edit.
    const { version, file } = JSON.parse(raw) as { version: string; file: string };
    if (!file || path.basename(file) !== file || !file.toLowerCase().endsWith(".md")) {
      throw new Error("Invalid prompt history path.");
    }
    const next = await read(version);
    const target = path.join(directory, file);
    const current = await rejectLink(target);
    if (!next.snapshot) return current ? next.previous : version;
    if (current?.isFile() && current.size <= 512 * 1024 && promptVersion(await readFile(target, "utf8")) === version) {
      return version;
    }
    return next.previous;
  }

  async function pointTo(value: string) {
    const temporary = path.join(folder, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, value, { flag: "wx", mode: 0o600 });
      await rename(temporary, head);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  async function persist(entry: Entry) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, entry.version + ".json");
    const temporary = path.join(folder, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
  return {
    read,
    // Follow immutable previous pointers. Paging never scans the directory,
    // depends on wall clock order, or loads old bodies during rendering.
    async list(before?: string) {
      let version = before ? (await read(before)).previous : await latest();
      const history = [];
      while (version && history.length < 30) {
        const { snapshot, previous, ...meta } = await read(version);
        history.push({ ...meta, deleted: !snapshot });
        version = previous;
      }
      return { history, next: version ? history.at(-1)?.version : undefined };
    },
    async capture(version: string, timestamp: number, snapshot: Snapshot) {
      const previous = await latest();
      if (version === previous) return;
      const file = path.join(folder, version + ".json");
      if (await rejectLink(file)) {
        // A retry can find the snapshot without the corresponding head.
        // Relink only its original parent, never rewind a later timeline.
        const entry = await read(version);
        if (entry.previous === previous) await pointTo(version);
        return;
      }
      await persist({ previous, timestamp, version, snapshot, author: "External", reason: "Existing Markdown before edit" });
      await pointTo(version);
    },
    // Under the directory lease, publish a recoverable intent before making
    // any live change. A failed pointer rename leaves the old Markdown live.
    async stage(change: PromptChange, version: string, snapshot: Snapshot | undefined, filePath: string) {
      const previous = await latest();
      await persist({ ...change, previous, timestamp: Date.now(), version, snapshot });
      await pointTo(JSON.stringify({ version, file: path.basename(filePath) }));
      return async (publish: boolean) => {
        // Best effort only. The intent already selects the committed version.
        if (publish || previous) await pointTo(publish ? version : previous!).catch(() => undefined);
        else await unlink(head).catch(() => undefined);
      };
    },
  };
}
