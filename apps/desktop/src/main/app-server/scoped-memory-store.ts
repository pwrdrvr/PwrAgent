import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  AGENT_MEMORY_INDEX_BYTES, AGENT_MEMORY_NOTE_BYTES, AGENT_MEMORY_NOTE_COUNT, AGENT_MEMORY_NOTE_ID_PATTERN,
  isAgentMemoryRead, type AgentMemoryArgs, type AgentMemoryResult, type SharedMemoryScope,
} from "@pwragent/shared/contracts/agent-memory";
import {
  consolidateMemory, protectedMemory, sanitizeMemory, type MemorySnapshot,
} from "@pwragent/owner-core/memory-consolidation";
import { resolveActiveProfilePath } from "../profile";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { AgentMemoryError, directoryExists, parseMemoryArgs, readDocument, writeDocument } from "./agent-memory-store";

type Target = { scope: SharedMemoryScope; key: string };
const locks = new PerKeyAsyncLock();
const validId = new RegExp(AGENT_MEMORY_NOTE_ID_PATTERN);
const maxBytes = (AGENT_MEMORY_NOTE_COUNT + 2) * (AGENT_MEMORY_NOTE_BYTES + 256);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function invalid(message: string): never {
  throw new AgentMemoryError("invalid_arguments", message);
}

function document(key: string, id: string | undefined, value?: string) {
  return {
    content: sanitizeMemory(value ?? ""), exists: value !== undefined,
    revision: digest(JSON.stringify([key, id, value])),
  };
}

function checkRevision(expected: string | undefined, actual: string) {
  if (expected !== undefined && expected !== actual) {
    throw new AgentMemoryError("conflict", "Memory changed. Reload before saving.");
  }
}

function operation(input: unknown): AgentMemoryArgs {
  if (input && typeof input === "object" && "action" in input && input.action === "consolidate") {
    if (!("dryRun" in input) || typeof input.dryRun !== "boolean"
      || Object.keys(input).some((field) => !["action", "dryRun", "revision"].includes(field))
      || ("revision" in input && typeof input.revision !== "string")) invalid("Invalid consolidation request.");
    return input as AgentMemoryArgs;
  }
  return parseMemoryArgs(input);
}

export function memorySegment(key: string): string {
  if (typeof key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(key)
    || /^(con|nul|prn|aux|com[1-9]|lpt[1-9])$/i.test(key)) invalid("Invalid memory key.");
  return key;
}

// Resolve the trusted profile parent first (e.g. /var on macOS), then verify
// each descendant before creating its child. Reads never create directories.
export async function memoryDirectory(root: string, parts: string[], create: boolean): Promise<string | undefined> {
  if (create) await mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
  if (!create && !await directoryExists(root)) return;
  let current = await realpath(path.dirname(root));
  for (const part of [path.basename(root), ...parts]) {
    current = path.join(current, memorySegment(part));
    if (!await directoryExists(current)) {
      if (!create) return;
      await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    if (!await directoryExists(current) || await realpath(current) !== current) invalid("Invalid memory directory.");
  }
  return current;
}

// Length-prefixed Markdown sections keep arbitrary text (including delimiters)
// round-trippable. The first section can be read without loading any notes.
// One rename commits every section, including deletions, in one snapshot.
function encode(snapshot: MemorySnapshot) {
  function section(name: string, content: string, updatedAt = 0) {
    return `<!-- ${name} ${updatedAt} ${content.length} -->\n${content}\n`;
  }
  return section("index", snapshot.index)
    + snapshot.notes.map((note) => section("note-" + note.id, note.content, note.updatedAt)).join("")
    + section("archive", snapshot.archive);
}

function decode(data: string, prefix: boolean): MemorySnapshot {
  const snapshot: MemorySnapshot = { index: "", notes: [], archive: "" };
  const names = new Set<string>();
  const header = /<!-- ([a-z0-9-]+) (\d+) (\d+) -->\n/y;
  while (header.lastIndex < data.length) {
    const start = header.lastIndex;
    const match = header.exec(data);
    if (!match) invalid("Invalid memory section.");
    const [, name, stamp, length] = match;
    const end = header.lastIndex + Number(length);
    if (!name || names.has(name) || !Number.isSafeInteger(Number(stamp)) || data[end] !== "\n"
      || (!start && name !== "index")) invalid("Invalid memory snapshot.");
    names.add(name);
    const content = data.slice(header.lastIndex, end);
    if (name === "index") {
      snapshot.index = content;
      if (prefix) return snapshot;
    } else if (name === "archive") {
      snapshot.archive = content;
    } else if (name.startsWith("note-") && validId.test(name.slice(5)) && snapshot.notes.length < AGENT_MEMORY_NOTE_COUNT) {
      snapshot.notes.push({ id: name.slice(5), updatedAt: Number(stamp), content });
    } else invalid("Invalid memory note.");
    header.lastIndex = end + 1;
  }
  if (data && !names.has("archive")) invalid("Incomplete memory snapshot.");
  return snapshot;
}

export class ScopedMemoryStore {
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    private readonly root = resolveActiveProfilePath("state"),
    private readonly assertOwner: () => void = () => {},
  ) {}

  async drainMutations() {
    await Promise.allSettled(this.pending);
  }

  async access(target: Target, input: unknown, authorize: () => Promise<void>, operator = false): Promise<AgentMemoryResult> {
    const args = operation(input);
    if (target.scope !== "role" && target.scope !== "project") invalid("Invalid memory scope.");
    const parts = [target.scope + "s", memorySegment(target.key), "memory"];
    const key = path.join(this.root, ...parts);
    const read = isAgentMemoryRead(args);
    const work = locks.run(key, async (): Promise<AgentMemoryResult> => {
      await authorize();
      if (!read) this.assertOwner();
      const directory = await memoryDirectory(this.root, parts, false);
      const prefix = args.action === "read_index";
      const file = directory && path.join(directory, "index.md");
      const raw = file ? await readDocument(file, prefix ? AGENT_MEMORY_INDEX_BYTES + 128 : maxBytes, prefix) : undefined;
      const snapshot = decode(raw?.content ?? "", prefix);
      const commit = async (next: MemorySnapshot) => {
        const data = encode(next);
        if (Buffer.byteLength(data) > maxBytes || data !== sanitizeMemory(data)) invalid("Remove secrets or shorten the memory before saving.");
        await authorize();
        this.assertOwner();
        const dest = await memoryDirectory(this.root, parts, true);
        if (!dest || (directory && dest !== directory)) invalid("Invalid memory directory.");
        await writeDocument(path.join(dest, "index.md"), data);
      };
      if (args.action === "list") return { noteIds: snapshot.notes.map((n) => n.id).sort() };
      if (args.action === "consolidate") {
        const { snapshot: next, changes } = consolidateMemory(snapshot, Date.now());
        const revision = digest(JSON.stringify([key, raw?.revision, changes]));
        checkRevision(args.revision, revision);
        if (!args.dryRun && changes.length) await commit(next);
        // A preview guards the whole scope. After apply the editor resumes
        // ordinary index editing, so return its new per-document revision.
        const index = document(key, undefined, next.index);
        return { ...index, revision: args.dryRun ? revision : index.revision, plan: { changes, applied: !args.dryRun } };
      }
      const id = "noteId" in args ? args.noteId : undefined;
      const note = id ? snapshot.notes.find((n) => n.id === id) : undefined;
      const current = id ? note?.content : snapshot.index;
      if (read) return document(key, id, current);
      if ("revision" in args) checkRevision(args.revision, document(key, id, current).revision);
      const value = "content" in args ? args.content : undefined;
      if (!operator) {
        const markers = (content = "") => content.split("\n").filter(protectedMemory);
        if (id ? protectedMemory(current ?? "") || protectedMemory(value ?? "")
          : JSON.stringify(markers(current)) !== JSON.stringify(markers(value))) {
          invalid("Only the operator can change protected memory.");
        }
      }
      if (value === current) return document(key, id, current);
      if (value !== undefined) {
        if (value !== sanitizeMemory(value)) invalid("Remove secrets before saving.");
        if (Buffer.byteLength(value) > (id ? AGENT_MEMORY_NOTE_BYTES : AGENT_MEMORY_INDEX_BYTES)) invalid("Memory exceeds its byte limit.");
      }
      if (id) {
        snapshot.notes = snapshot.notes.filter((n) => n.id !== id);
        if (value !== undefined) {
          if (snapshot.notes.length >= AGENT_MEMORY_NOTE_COUNT) invalid("Memory note limit reached.");
          snapshot.notes.push({ id, content: value, updatedAt: Date.now() });
        }
      } else if (value !== undefined) snapshot.index = value;
      await commit(snapshot);
      return document(key, id, value);
    });
    if (!read) this.pending.add(work);
    try { return await work; }
    finally { this.pending.delete(work); }
  }
}
