import {
  AGENT_MEMORY_INDEX_BYTES, AGENT_MEMORY_NOTE_BYTES, buildAgentMemoryContext, type MemoryChange,
} from "@pwragent/shared/contracts/agent-memory";

export type MemoryNote = { id: string; content: string; updatedAt: number };
export type MemorySnapshot = { index: string; notes: MemoryNote[]; archive: string };
export const MEMORY_TTL_MS = 90 * 86400000;
export const MEMORY_CONTEXT_BYTES = 8192;

const bytes = (value: string) => Buffer.byteLength(value, "utf8");
const protectedLine = /^\s*<!--\s*(?:pinned|locked)\s*-->/i;
export function protectedMemory(text: string): boolean {
  return protectedLine.test(text);
}

// Scan a complete document before taking any excerpts. An unfinished PEM must
// suppress everything after the header, including line breaks.
export function sanitizeMemory(text: string): string {
  return text.replace(/-----BEGIN [A-Z0-9 -]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 -]*PRIVATE KEY-----|$)/gi, "[redacted]")
    .replace(/(?:\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|auth[_-]?token|api[_-]?token|client[_-]?secret|password)["']?\s*[:=]\s*|\bbearer\s+)[^\r\n]*/gi, "[redacted]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[a-z0-9_+=./-]{8,}/gi, "[redacted]");
}

function clip(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  const buffer = Buffer.from(text);
  let end = limit;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.toString("utf8", 0, end);
}

function fingerprint(text: string): string {
  return text.replace(protectedLine, "").trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "").toLowerCase();
}

function compactIndex(index: string, seen: Map<string, string | null>, pointers: Map<string, string | null>): string {
  const lines = index.split("\n");
  const pinned = lines.filter(protectedMemory);
  let remaining = AGENT_MEMORY_INDEX_BYTES - bytes(pinned.join("\n"));
  if (remaining < 0) throw Error("Protected index entries exceed the byte limit.");
  for (const line of pinned) seen.set(fingerprint(line), null);
  const kept: string[] = [];
  let count = pinned.length;
  for (const line of lines) {
    if (protectedMemory(line)) {
      kept.push(line);
      continue;
    }
    const budget = remaining - (count ? 1 : 0);
    if (budget <= 0) continue;
    // The standard index format is "- note-id: description". Keep
    // pointers live when their target was merged into another note.
    const pointer = /^(\s*(?:[-*]\s+)?)([a-z0-9][a-z0-9-]{0,63})(?=:)/.exec(line);
    const target = pointer ? pointers.get(pointer[2]!) : undefined;
    if (target === null) continue;
    const updated = target && pointer ? pointer[1] + target + line.slice(pointer[0].length) : line;
    const value = clip(updated, budget).trimEnd();
    const key = fingerprint(value);
    if (!key || seen.has(key)) continue;
    seen.set(key, null);
    kept.push(value);
    remaining = budget - bytes(value);
    count++;
  }
  return kept.join("\n");
}

/** Treat notes as whole entries. Never splice paragraphs out of a Markdown document. */
export function consolidateMemory(input: MemorySnapshot, now: number) {
  const changes: MemoryChange[] = [];
  function record(file: string, reason: string, before: string, after: string) {
    if (before !== after) changes.push({ file, reason, beforeBytes: bytes(before), afterBytes: bytes(after) });
  }

  const notes: MemoryNote[] = [];
  const seen = new Map<string, string | null>();
  const pointers = new Map<string, string | null>();
  const summaries: string[] = [];
  // Stable tie break independent of filesystem enumeration or locale.
  const sorted = input.notes.map((note) => ({ ...note, safe: sanitizeMemory(note.content) }))
    .sort((a, b) => Number(protectedMemory(b.safe)) - Number(protectedMemory(a.safe))
      || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { id, updatedAt, content, safe } of sorted) {
    const pinned = protectedMemory(safe);
    if (pinned && bytes(safe) > AGENT_MEMORY_NOTE_BYTES) throw Error("Protected note exceeds the byte limit.");
    const value = clip(safe, AGENT_MEMORY_NOTE_BYTES);
    const key = fingerprint(value);
    const stale = now - updatedAt >= MEMORY_TTL_MS;
    const file = "note-" + id + ".md";
    if (!pinned && (seen.has(key) || stale)) {
      const duplicate = seen.has(key);
      pointers.set(id, seen.get(key) ?? null);
      if (!duplicate) summaries.push(id + ": " + clip(value.trim().split("\n", 1)[0]!, 160));
      changes.push({ file, reason: duplicate ? "duplicate" : "archived", beforeBytes: bytes(content), afterBytes: 0 });
    } else {
      notes.push({ id, updatedAt, content: value });
      record(file, safe !== content ? "redacted" : "shortened", content, value);
    }
    if (!seen.has(key)) seen.set(key, !pinned && stale ? null : id);
  }
  const index = compactIndex(sanitizeMemory(input.index), seen, pointers);
  const archive = clip([...summaries, sanitizeMemory(input.archive)].filter(Boolean).join("\n"), AGENT_MEMORY_NOTE_BYTES);
  record("index.md", "compacted", input.index, index);
  record("archive.md", "summarized", input.archive, archive);
  return { snapshot: { index, notes, archive }, changes };
}

/** Bound the encoded block, including JSON escaping, instructions and delimiters.
 * Retain the original byte-for-byte thread-only envelope where no sharing applies. */
export function memoryContext(thread: string, role?: string, project?: string): string {
  if (!role && !project) return buildAgentMemoryContext(thread);
  const sections = [["Thread", thread], ["Role", role], ["Project", project]] as const;
  const labels = sections.map(([name, value]) => value ? "\n[" + name + "]\n" : "");
  const payload = MEMORY_CONTEXT_BYTES - bytes(buildAgentMemoryContext(labels.join("")));
  const parts = sections.map(([, value], i) => {
    if (!value) return "";
    const budget = Math.floor(payload * (i === 0 ? 0.5 : 0.25));
    let used = 0;
    let result = "";
    for (const character of value) {
      used += character === "<" ? 6 : bytes(JSON.stringify(character)) - 2;
      if (used > budget) break;
      result += character;
    }
    return labels[i] + result;
  });
  return buildAgentMemoryContext(parts.join(""));
}
