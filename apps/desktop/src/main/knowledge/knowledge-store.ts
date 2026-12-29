import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveActiveProfileDir } from "../profile";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";

export type KnowledgeScope = "project" | "role";
export type KnowledgeIdentity = { projectKey: string; roleId?: string };
export type KnowledgeNote = { citation: string; text: string; updatedAt: number; scope: KnowledgeScope; author?: string; withheld?: boolean };
export type KnowledgeGuard = () => Promise<void>;
export type KnowledgeChange = { action: "save"; text: string; author?: string } | { action: "delete"; citation: string };
export const NOTE_LIMIT = 64;
const FILE_BYTES = 128 * 1024;
const locks = new PerKeyAsyncLock();

export class KnowledgeError extends Error {
  constructor(readonly code: "forbidden" | "invalid_arguments" | "capacity", reason: string) {
    super(reason);
  }
}

export function projectIdentity(key: string) {
  const raw = key.replace(/^directory:/u, "");
  if (!raw || raw !== raw.trim() || /\p{Cc}/u.test(raw) || raw.length > 4096) {
    throw new KnowledgeError("invalid_arguments", "Use one explicit project.");
  }
  return "directory:" + (path.isAbsolute(raw) ? path.resolve(raw) : raw);
}

// Adapted from #5517's sanitizeMemory. Suppress the entire tail of a PEM
// block, including an unterminated one, before any splitting or clipping.
export function cleanText(value: string, bytes: number) {
  if (typeof value !== "string" || value.length > bytes || Buffer.byteLength(value) > bytes) {
    throw new KnowledgeError("invalid_arguments", `Supply at most ${bytes} bytes of text.`);
  }
  const text = value
    .replace(/[\p{Cc}\s]+/gu, " ").trim()
    .replace(/-----BEGIN [^\r\n]*?PRIVATE KEY-----[\s\S]*/iu, "[redacted]")
    .replace(/(?:^|(?<=[^\w.-]))(--?[\w.-]+\s+|[\w.-]+["']?\s*[:=]\s*)/gu, label =>
      /authorization|cookie|api[_-]?key|token|secret|password|passphrase|passcode|passwd|private[_-]?key|credential/iu.test(label)
        ? "[sensitive-field]" : label)
    .replace(/(?:\[sensitive-field\]|\bbearer\s+).*/giu, "[redacted]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|glpat-|eyJ)[a-z0-9_+=./-]{8,}/giu, "[redacted]")
    .replace(/\b\w+:\/\/[^\s/@]+@/gu, "[redacted]@")
    .trim();
  if (!text || !text.replaceAll("[redacted]", "").trim() || Buffer.byteLength(text) > bytes) {
    throw new KnowledgeError("invalid_arguments", "Supply non-sensitive text.");
  }
  return text;
}

export function fingerprint(text: string) {
  return text.normalize("NFC");
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function roleDirectory(roleId: string) {
  return "role-" + digest(roleId);
}

async function directory(root: string, create: boolean, roleId?: string) {
  const dir = path.join(root, "knowledge");
  const pathParts = [root, dir];
  if (roleId) pathParts.push(path.join(dir, roleDirectory(roleId)));
  for (const name of pathParts) {
    if (create) await mkdir(name, { recursive: true, mode: 0o700 });
    if (!(await lstat(name)).isDirectory()) throw Error("Invalid knowledge directory.");
  }
  return pathParts.at(-1)!;
}

function bucket(identity: KnowledgeIdentity, scope: KnowledgeScope) {
  if (scope === "role" && !identity.roleId) {
    throw new KnowledgeError("forbidden", "Role notes require an active assignment.");
  }
  const key = [projectIdentity(identity.projectKey), scope, scope === "role" ? identity.roleId : null];
  const roleId = scope === "role" ? identity.roleId : undefined;
  const hash = digest(JSON.stringify(key));
  return { key: hash, roleId, lock: roleId ? roleDirectory(roleId) : hash, scope };
}

async function load(root: string, { key, scope, roleId }: ReturnType<typeof bucket>): Promise<KnowledgeNote[]> {
  try {
    const file = path.join(await directory(root, false, roleId), key + ".json");
    const before = await lstat(file);
    if (!before.isFile() || before.nlink !== 1 || before.size > FILE_BYTES) throw Error("Invalid knowledge file.");
    const handle = await open(file, "r");
    try {
      const stat = await handle.stat();
      if (stat.ino !== before.ino || stat.dev !== before.dev || stat.nlink !== 1 || !stat.isFile()) {
        throw Error("Knowledge file changed.");
      }
      const data = Buffer.alloc(Math.min(stat.size, FILE_BYTES) + 1);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      if (bytesRead !== stat.size || bytesRead > FILE_BYTES) throw Error("Invalid knowledge file size.");
      const saved = JSON.parse(data.toString("utf8", 0, bytesRead));
      if (saved.key !== key || !Array.isArray(saved.notes) || saved.notes.length > NOTE_LIMIT) {
        throw Error("Invalid knowledge snapshot.");
      }
      return saved.notes.map(({ citation, text, updatedAt, author }: KnowledgeNote) => {
        if (typeof citation !== "string" || !/^note-[0-9a-f-]{36}$/u.test(citation)
          || !Number.isSafeInteger(updatedAt) || updatedAt < 0) throw Error("Invalid knowledge note.");
        const metadata = { citation, updatedAt, scope,
          ...(typeof author === "string" && /^[a-f0-9]{64}$/u.test(author) ? { author } : {}) };
        try {
          return { ...metadata, text: cleanText(text, 1024) };
        } catch {
          // A stricter redactor must never strand a legacy note or block deletion.
          return { ...metadata, text: "", withheld: true };
        }
      });
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/** Explicitly published notes belong to the project or role, independent of
 * the authoring turn. No transcript, thread notebook, or vector cache. */
export class KnowledgeStore {
  constructor(
    private readonly root = path.join(resolveActiveProfileDir(), "state"),
    private readonly now = Date.now,
  ) {}

  read(identity: KnowledgeIdentity, scope: KnowledgeScope) {
    const target = bucket(identity, scope);
    return locks.run(target.lock, () => load(this.root, target));
  }

  async purgeRole(id: string) {
    if (!id) throw new KnowledgeError("invalid_arguments", "A role identity is required.");
    await locks.run(roleDirectory(id), async () => {
      try {
        const dir = await directory(this.root, false, id);
        await rm(dir, { recursive: true, force: true });
      } catch (error) {
        if (!missing(error)) throw error;
      }
    });
  }

  async change(identity: KnowledgeIdentity, scope: KnowledgeScope, change: KnowledgeChange, guard: KnowledgeGuard) {
    const location = bucket(identity, scope);
    const { key, roleId } = location;
    return locks.run(location.lock, async () => {
      const notes = await load(this.root, location);
      await guard();
      let citation: string;
      let saved: { text: string; redacted: boolean } | undefined;
      if (change.action === "save") {
        const text = cleanText(change.text, 1024);
        saved = { text, redacted: text.includes("[redacted]") };
        const existing = notes.find(note => fingerprint(note.text) === fingerprint(text));
        if (existing) return { status: "duplicate", citation: existing.citation, scope, ...saved, text: existing.text };
        if (notes.length >= NOTE_LIMIT) throw new KnowledgeError("capacity", "Delete a note before saving another.");
        citation = "note-" + randomUUID();
        notes.unshift({ citation, scope, text, updatedAt: this.now(),
          ...(change.author ? { author: digest(change.author) } : {}) });
      } else {
        citation = change.citation;
        const index = notes.findIndex(note => note.citation === citation);
        if (index < 0) return { status: "gone", scope };
        notes.splice(index, 1);
      }
      const data = JSON.stringify({ key, notes });
      if (Buffer.byteLength(data) > FILE_BYTES) throw new KnowledgeError("capacity", "Knowledge file is full.");
      const target = path.join(await directory(this.root, true, roleId), key + ".json");
      const temporary = target + "." + randomUUID();
      try {
        await writeFile(temporary, data, { flag: "wx", mode: 0o600, flush: true });
        await guard();
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
      return { status: change.action === "save" ? "saved" : "deleted", citation, scope, ...saved };
    });
  }
}
