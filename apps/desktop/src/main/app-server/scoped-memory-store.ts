import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  AGENT_MEMORY_INDEX_BYTES, AGENT_MEMORY_NOTE_BYTES, AGENT_MEMORY_NOTE_COUNT, AGENT_MEMORY_NOTE_ID_PATTERN,
  isAgentMemoryRead, type AgentMemoryArgs, type AgentMemoryResult, type SharedMemoryScope, type MemoryUsage,
} from "@pwragent/shared/contracts/agent-memory";
import {
  consolidateMemory, protectedMemory, sanitizeMemory, type MemorySnapshot,
} from "@pwragent/owner-core/memory-consolidation";
import { recallMemory, type MemoryDispatch, type MemoryEmbeddingPort } from "@pwragent/owner-core/memory-recall";
import { memoryVectorIndex } from "./memory-vector-index";
import { resolveActiveProfilePath } from "../profile";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { AgentMemoryError, directoryExists, parseMemoryArgs, readDocument, writeDocument } from "./agent-memory-store";

type Undo = { slot: number; before: string; after: string };
type Stored = MemorySnapshot & { undo?: Undo; cursor?: number };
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

const revisionPattern = /^[a-f0-9]{64}$/;
function operation(input: unknown): AgentMemoryArgs {
  if (input && typeof input === "object" && "action" in input && input.action === "recall") {
    if (!("query" in input) || typeof input.query !== "string" || !input.query.trim()
      || Buffer.byteLength(input.query) > 4096 || Object.keys(input).some((k) => k !== "action" && k !== "query")) {
      invalid("Provide a nonempty recall query of up to 4096 bytes.");
    }
    return { action: "recall", query: input.query };
  }
  if (input && typeof input === "object" && "action" in input && input.action === "rollback") {
    if (!("revision" in input) || typeof input.revision !== "string" || !revisionPattern.test(input.revision)
      || Object.keys(input).some((k) => k !== "action" && k !== "revision")) invalid("Rollback requires an undo revision.");
    return { action: "rollback", revision: input.revision };
  }
  if (input && typeof input === "object" && "action" in input && input.action === "consolidate") {
    if (!("dryRun" in input) || typeof input.dryRun !== "boolean"
      || Object.keys(input).some((field) => !["action", "dryRun", "revision"].includes(field))
      || ("revision" in input && typeof input.revision !== "string")) invalid("Invalid consolidation request.");
    if (!input.dryRun && (!("revision" in input) || !revisionPattern.test(String(input.revision)))) {
      invalid("Apply requires the revision from a dry run.");
    }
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
function encode(snapshot: Stored) {
  function section(name: string, content: string, updatedAt = 0) {
    return `<!-- ${name} ${updatedAt} ${content.length} -->\n${content}\n`;
  }
  const usage = snapshot.notes.flatMap((n) => n.usage ? [[n.id, n.usage]] : []);
  return section("index", snapshot.index)
    + snapshot.notes.map((note) => section("note-" + note.id, note.content, note.updatedAt)).join("")
    + section("archive", snapshot.archive)
    + (usage.length ? section("usage", JSON.stringify(usage)) : "")
    + (snapshot.cursor !== undefined ? section("cursor", String(snapshot.cursor)) : "")
    + (snapshot.undo ? section("undo", JSON.stringify(snapshot.undo)) : "");
}

function decode(data: string): Stored {
  const snapshot: Stored = { index: "", notes: [], archive: "" };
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
    } else if (name === "archive") {
      snapshot.archive = content;
    } else if (name === "cursor") {
      if (!/^[0-2]$/.test(content)) invalid("Invalid memory cursor.");
      snapshot.cursor = Number(content);
    } else if (name === "undo") {
      const undo = JSON.parse(content) as Undo;
      if (![0, 1, 2].includes(undo?.slot) || !revisionPattern.test(undo.before) || !revisionPattern.test(undo.after)) {
        invalid("Invalid memory snapshot reference.");
      }
      snapshot.undo = { slot: undo.slot, before: undo.before, after: undo.after };
    } else if (name === "usage") {
      const notes = new Map(snapshot.notes.map((note) => [note.id, note]));
      const rows = JSON.parse(content);
      if (!Array.isArray(rows) || rows.length > notes.size) invalid("Invalid memory usage.");
      for (const [id, usage] of rows) {
        const note = notes.get(id);
        const { readCount, lastReadAt, recallCount, lastRecalledAt } = usage;
        if (!note || note.usage || ![readCount, lastReadAt, recallCount, lastRecalledAt]
          .every((n) => Number.isSafeInteger(n) && n >= 0)) invalid("Invalid memory usage.");
        note.usage = { readCount, lastReadAt, recallCount, lastRecalledAt };
      }
    } else if (name.startsWith("note-") && validId.test(name.slice(5)) && snapshot.notes.length < AGENT_MEMORY_NOTE_COUNT) {
      snapshot.notes.push({ id: name.slice(5), updatedAt: Number(stamp), content });
    } else invalid("Invalid memory note.");
    header.lastIndex = end + 1;
  }
  if (data && !names.has("archive")) invalid("Incomplete memory snapshot.");
  return snapshot;
}

// Ignore telemetry in the content guard. A later note edit (including its
// timestamp) invalidates undo even when the index itself was untouched.
function stateId(snapshot: Stored) {
  return digest(encode({
    index: snapshot.index, archive: snapshot.archive,
    notes: snapshot.notes.map(({ id, content, updatedAt }) => ({ id, content, updatedAt })),
  }));
}

function undoToken(key: string, snapshot: Stored) {
  return snapshot.undo && snapshot.undo.after === stateId(snapshot)
    ? digest(JSON.stringify([key, snapshot.undo])) : undefined;
}

function safe(data: string) {
  if (Buffer.byteLength(data) > maxBytes || data !== sanitizeMemory(data)) {
    invalid("Remove secrets or shorten the memory before saving.");
  }
  return data;
}

const maxPendingScopes = 64;
type Feedback = { parts: string[]; revision: string; usage: Map<string, MemoryUsage> };

function overlay(snapshot: Stored, feedback?: Feedback) {
  if (!feedback) return;
  for (const note of snapshot.notes) {
    const usage = feedback.usage.get(note.id);
    if (usage) note.usage = usage;
  }
}

export class ScopedMemoryStore {
  private readonly pending = new Set<Promise<unknown>>();
  private readonly feedback = new Map<string, Feedback>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly root = resolveActiveProfilePath("state"),
    private readonly assertOwner: () => void = () => {},
    private embeddings?: MemoryEmbeddingPort,
    private readonly ownsFeedback: () => boolean = () => true,
  ) {}

  setEmbeddings(embeddings: MemoryEmbeddingPort) {
    this.embeddings = embeddings;
  }

  private async flush(key: string) {
    await locks.run(key, async () => {
      const batch = this.feedback.get(key);
      if (!batch) return;
      const dir = await memoryDirectory(this.root, batch.parts, false);
      if (dir) {
        const file = path.join(dir, "index.md");
        const raw = await readDocument(file, maxBytes);
        // A replacement from a different owner must never inherit these hits.
        if (raw.revision === batch.revision) {
          const snapshot = decode(raw.content);
          overlay(snapshot, batch);
          const data = safe(encode(snapshot));
          if (this.ownsFeedback()) await writeDocument(file, data);
        }
      }
      this.feedback.delete(key);
    });
  }

  private scheduleFlush() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const work = this.flushAll();
      this.pending.add(work);
      void work.finally(() => this.pending.delete(work));
    }, 30000);
    this.timer.unref();
  }

  private async flushAll() {
    for (const key of [...this.feedback.keys()]) {
      // Feedback is best effort. Leave failed batches available for the next
      // read or shutdown without starting a background retry loop.
      await this.flush(key).catch(() => undefined);
    }
  }

  async drainMutations() {
    await Promise.allSettled(this.pending);
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.flushAll();
  }

  async access(
    target: Target, input: unknown, authorize: () => Promise<void>, operator = false, startup: boolean | MemoryDispatch = false,
  ): Promise<AgentMemoryResult> {
    const args = operation(input);
    if (target.scope !== "role" && target.scope !== "project") invalid("Invalid memory scope.");
    const parts = [target.scope + "s", memorySegment(target.key), "memory"];
    const key = path.join(this.root, ...parts);
    const read = isAgentMemoryRead(args);
    // Never hold two scope locks. A failed batch must not block subsequent
    // requests, and list/index operations need no space for feedback.
    if ((args.action === "read_note" || args.action === "recall")
      && this.feedback.size >= maxPendingScopes && !this.feedback.has(key)) {
      const [oldest, batch] = this.feedback.entries().next().value!;
      await this.flush(oldest).catch(() => {
        if (this.feedback.get(oldest) === batch) this.feedback.delete(oldest);
      });
    }
    const work = locks.run(key, async (): Promise<AgentMemoryResult> => {
      await authorize();
      if (!read) this.assertOwner();
      const directory = await memoryDirectory(this.root, parts, false);
      const file = directory && path.join(directory, "index.md");
      const raw = file ? await readDocument(file, maxBytes) : undefined;
      const snapshot = decode(raw?.content ?? "");
      const feedback = this.feedback.get(key);
      if (feedback?.revision !== raw?.revision) this.feedback.delete(key);
      overlay(snapshot, this.feedback.get(key));

      const record = (ids: string[], kind: "read" | "recall") => {
        if (!ids.length || !raw?.exists || !this.ownsFeedback()) return;
        // Concurrent reads can fill the slot between eviction and admission.
        if (!this.feedback.has(key) && this.feedback.size >= maxPendingScopes) return;
        const selected = new Set(ids);
        const batch = this.feedback.get(key) ?? { parts, revision: raw.revision, usage: new Map<string, MemoryUsage>() };
        const now = Date.now();
        for (const note of snapshot.notes) {
          if (!selected.has(note.id)) continue;
          const usage = { readCount: 0, lastReadAt: 0, recallCount: 0, lastRecalledAt: 0, ...note.usage };
          if (kind === "read") {
            usage.readCount = Math.min(Number.MAX_SAFE_INTEGER, usage.readCount + 1);
            usage.lastReadAt = now;
          } else {
            usage.recallCount = Math.min(Number.MAX_SAFE_INTEGER, usage.recallCount + 1);
            usage.lastRecalledAt = now;
          }
          note.usage = usage;
          batch.usage.set(note.id, usage);
        }
        this.feedback.set(key, batch);
        this.scheduleFlush();
      };
      const commit = async (data: string) => {
        safe(data);
        await authorize();
        const dest = await memoryDirectory(this.root, parts, true);
        if (!dest || (directory && dest !== directory)) invalid("Invalid memory directory.");
        this.assertOwner();
        await writeDocument(path.join(dest, "index.md"), data);
        this.feedback.delete(key);
      };
      if (args.action === "list") return { noteIds: snapshot.notes.map((n) => n.id).sort() };
      if (args.action === "recall") {
        const vectors = directory && this.embeddings ? memoryVectorIndex(directory, async () => {
          await authorize();
          return await memoryDirectory(this.root, parts, false) === directory && this.ownsFeedback();
        }) : undefined;
        const { content, hits } = await recallMemory(snapshot, args.query, Date.now(), startup, this.embeddings, vectors);
        if (!startup || this.embeddings) await authorize();
        record(hits, "recall");
        return document(key, "recall", content);
      }
      if (args.action === "rollback") {
        const undo = snapshot.undo;
        if (!undo || args.revision !== undoToken(key, snapshot)) {
          throw new AgentMemoryError("conflict", "Memory changed. Reload before undoing consolidation.");
        }
        const dir = await memoryDirectory(this.root, [...parts, "snapshots"], false);
        if (!dir) invalid("Missing memory snapshot.");
        const previous = await readDocument(path.join(dir, undo.slot + ".md"), maxBytes);
        if (!previous.exists || digest(previous.content) !== undo.before) invalid("Invalid memory snapshot.");
        const restored = decode(previous.content);
        await commit(previous.content);
        return { ...document(key, undefined, restored.index), undoRevision: undoToken(key, restored) };
      }
      if (args.action === "consolidate") {
        const { snapshot: next, changes, suggestions } = consolidateMemory(snapshot, Date.now());
        // Read feedback can invalidate a destructive decision without changing
        // the raw file. Bind the token to both the source and planned output.
        const revision = digest(JSON.stringify([key, stateId(snapshot), snapshot.undo, stateId(next), changes]));
        checkRevision(args.revision, revision);
        let undoRevision = undoToken(key, snapshot);
        if (!args.dryRun && changes.length) {
          const before = safe(this.feedback.has(key) ? encode(snapshot) : raw?.content ?? "");
          const slot = ((snapshot.cursor ?? 2) + 1) % 3;
          const applied = { ...next, cursor: slot, undo: { slot, before: digest(before), after: stateId(next) } };
          const data = safe(encode(applied));
          await authorize();
          const dir = await memoryDirectory(this.root, [...parts, "snapshots"], true);
          if (!dir) invalid("Invalid memory snapshot directory.");
          const backup = path.join(dir, slot + ".md");
          await readDocument(backup, maxBytes);
          this.assertOwner();
          await writeDocument(backup, before);
          await commit(data);
          undoRevision = undoToken(key, applied);
        }
        const index = document(key, undefined, next.index);
        return { ...index, revision: args.dryRun ? revision : index.revision, undoRevision,
          plan: { changes, suggestions, applied: !args.dryRun } };
      }
      const id = "noteId" in args ? args.noteId : undefined;
      const note = id ? snapshot.notes.find((n) => n.id === id) : undefined;
      const current = id ? note?.content : snapshot.index;
      if (read) {
        if (note) record([note.id], "read");
        return { ...document(key, id, current), ...(note ? { usage: note.usage } : { undoRevision: undoToken(key, snapshot) }) };
      }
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
      delete snapshot.undo;
      await commit(encode(snapshot));
      return document(key, id, value);
    });
    this.pending.add(work);
    try { return await work; }
    finally { this.pending.delete(work); }
  }
}
