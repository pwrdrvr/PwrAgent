import {
  AGENT_MEMORY_INDEX_BYTES, AGENT_MEMORY_NOTE_BYTES, buildAgentMemoryContext, type MemoryChange,
  type MemorySuggestion, type MemoryUsage,
} from "@pwragent/shared/contracts/agent-memory";

export type MemoryNote = { id: string; content: string; updatedAt: number; usage?: MemoryUsage };
export type MemorySnapshot = { index: string; notes: MemoryNote[]; archive: string };
export const MEMORY_TTL_MS = 90 * 86400000;
export const MEMORY_CONTEXT_BYTES = 8192;

const bytes = (value: string) => Buffer.byteLength(value, "utf8");
const protectedLine = /^\s*<!--\s*(?:pinned|locked)\s*-->/i;
export function protectedMemory(text: string): boolean {
  return protectedLine.test(text);
}

// Consume each possible label once. Retrying a whole label from every
// "-----BEGIN " in a malformed line would scan overlapping suffixes.
function redactPrivateKeys(text: string): string {
  const begin = /-----BEGIN [A-Z0-9 -]*?(PRIVATE KEY-----|(?=[^A-Z0-9 -]|$))/gi;
  const end = /-----END [A-Z0-9 -]*?(PRIVATE KEY-----|(?=[^A-Z0-9 -]|$))/gi;
  const pieces: string[] = [];
  let cursor = 0;
  let fence = begin;
  for (;;) {
    const match = fence.exec(text);
    if (!match) break;
    // An empty match group consumed a malformed label up to the first
    // invalid character. No prefix within it could complete a key marker.
    if (!match[1]) continue;
    if (fence === begin) {
      pieces.push(text.slice(cursor, match.index), "[redacted]");
      end.lastIndex = begin.lastIndex;
      fence = end;
    } else {
      cursor = end.lastIndex;
      begin.lastIndex = cursor;
      fence = begin;
    }
  }
  // An unfinished key suppresses everything after the header.
  if (fence === begin) pieces.push(text.slice(cursor));
  return pieces.join("");
}

export function sanitizeMemory(text: string): string {
  return redactPrivateKeys(text)
    .replace(/(?:\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|auth[_-]?token|api[_-]?token|client[_-]?secret|password)["']?\s*[:=]\s*|\bbearer\s+)[^\r\n]*/gi, "[redacted]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[a-z0-9_+=./-]{8,}/gi, "[redacted]");
}

export function clip(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  const buffer = Buffer.from(text);
  let end = limit;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.toString("utf8", 0, end);
}

function fingerprint(text: string): string {
  const normalized = text.replace(protectedLine, "").trim().replace(/\s+/g, " ");
  let end = normalized.length;
  while (end && ".!?".includes(normalized[end - 1]!)) end--;
  return normalized.slice(0, end).toLowerCase();
}

// Exact equality is the sole automatic merge rule. Fuzzy keys only group
// alternatives for the operator, never authorize deleting an entry.
const exact = (text: string) => text.replaceAll("\r\n", "\n");

// Only the documented Markdown bullet form "- note-id: description"
// references a note. Plain labels and URI schemes are ordinary index text.
export function memoryPointer(line: string) {
  return /^([ \t]*[-*][ \t]+)([a-z0-9][a-z0-9-]{0,63})(?=:[ \t]+)/.exec(line);
}

function compactIndex(
  index: string, seen: Map<string, string | null>, pointers: Map<string, string | null>,
  suggest: (value: string, file: string) => void,
): string {
  const lines = exact(index).split("\n");
  const pinned = lines.filter(protectedMemory);
  let remaining = AGENT_MEMORY_INDEX_BYTES - bytes(pinned.join("\n"));
  if (remaining < 0) throw Error("Protected index entries exceed the byte limit.");
  for (const line of pinned) seen.set(line, null);
  const kept: string[] = [];
  let count = pinned.length;
  for (const [i, line] of lines.entries()) {
    if (protectedMemory(line)) {
      kept.push(line);
      continue;
    }
    const budget = remaining - (count ? 1 : 0);
    if (budget <= 0) continue;
    // The standard index format is "- note-id: description". Keep
    // pointers live when their target was merged into another note.
    const pointer = memoryPointer(line);
    const target = pointer ? pointers.get(pointer[2]!) : undefined;
    if (target === null) continue;
    const updated = target && pointer ? pointer[1] + target + line.slice(pointer[0].length) : line;
    const value = clip(updated, budget);
    if (!value || seen.has(value)) continue;
    suggest(value, "index.md:" + (i + 1));
    seen.set(value, null);
    kept.push(value);
    remaining = budget - bytes(value);
    count++;
  }
  return kept.join("\n");
}

export function memoryActivity(note: MemoryNote, now: number) {
  const { usage } = note;
  const lastUse = Math.max(note.updatedAt, usage?.lastReadAt ?? 0, usage?.lastRecalledAt ?? 0);
  const hits = (usage?.readCount ?? 0) + (usage?.recallCount ?? 0);
  // Repeated consultation is evidence of durable value, even after a quiet quarter.
  return { hits, lastUse, stale: hits < 3 && now - lastUse >= MEMORY_TTL_MS };
}

/** Treat notes as whole entries. Never splice paragraphs out of a Markdown document. */
export function consolidateMemory(input: MemorySnapshot, now: number) {
  const changes: MemoryChange[] = [];
  const suggestions: MemorySuggestion[] = [];
  const groups = new Map<string, string>();
  function suggest(value: string, file: string) {
    const key = fingerprint(value);
    if (!key) return;
    const similarTo = groups.get(key);
    if (!similarTo) groups.set(key, file);
    else if (suggestions.length < 128) suggestions.push({ file, similarTo });
  }
  function record(file: string, reason: string, before: string, after: string) {
    if (before !== after) changes.push({ file, reason, beforeBytes: bytes(before), afterBytes: bytes(after) });
  }

  const notes: MemoryNote[] = [];
  const seen = new Map<string, string | null>();
  const pointers = new Map<string, string | null>();
  const summaries: string[] = [];
  // Stable tie break independent of filesystem enumeration or locale.
  const sorted = input.notes.map((note) => {
    const safe = sanitizeMemory(note.content);
    return { ...note, safe, pinned: protectedMemory(safe), ...memoryActivity(note, now) };
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned)
    || Number(a.stale) - Number(b.stale) || b.hits - a.hits || b.lastUse - a.lastUse || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { id, updatedAt, content, safe, pinned, stale, usage } of sorted) {
    if (pinned && bytes(safe) > AGENT_MEMORY_NOTE_BYTES) throw Error("Protected note exceeds the byte limit.");
    const value = clip(safe, AGENT_MEMORY_NOTE_BYTES);
    const key = exact(value);
    const file = "note-" + id + ".md";
    if (!pinned && (seen.has(key) || stale)) {
      const duplicate = seen.has(key);
      pointers.set(id, seen.get(key) ?? null);
      if (!duplicate) summaries.push(id + ": " + clip(value.trim().split("\n", 1)[0]!, 160));
      changes.push({ file, reason: duplicate ? "duplicate" : "archived", beforeBytes: bytes(content), afterBytes: 0 });
    } else {
      suggest(value, file);
      notes.push({ id, updatedAt, content: value, ...(usage && { usage }) });
      record(file, safe !== content ? "redacted" : "shortened", content, value);
    }
    if (!seen.has(key)) seen.set(key, !pinned && stale ? null : id);
  }
  const index = compactIndex(sanitizeMemory(input.index), seen, pointers, suggest);
  const archive = clip([...summaries, sanitizeMemory(input.archive)].filter(Boolean).join("\n"), AGENT_MEMORY_NOTE_BYTES);
  record("index.md", "compacted", input.index, index);
  record("archive.md", "summarized", input.archive, archive);
  return { snapshot: { index, notes, archive }, changes, suggestions };
}

const sectionLabels = ["Thread", "Role", "Project"].map((name) => "\n[" + name + "]\n");
export const SHARED_CONTEXT_BYTES = Math.floor(
  (MEMORY_CONTEXT_BYTES - bytes(buildAgentMemoryContext(sectionLabels.join("")))) / 4,
);

export function escapedClip(value: string, limit: number) {
  let used = 0;
  let result = "";
  for (const character of value) {
    used += character === "<" ? 6 : bytes(JSON.stringify(character)) - 2;
    if (used > limit) break;
    result += character;
  }
  return result;
}

/** Include JSON escaping, instructions and delimiters in the budget. */
export function memoryContext(thread: string, role?: string, project?: string): string {
  if (!role && !project) return buildAgentMemoryContext(thread);
  const parts = [thread, role, project].map((value, i) =>
    value ? sectionLabels[i] + escapedClip(value, SHARED_CONTEXT_BYTES * (i ? 1 : 2)) : "");
  return buildAgentMemoryContext(parts.join(""));
}
