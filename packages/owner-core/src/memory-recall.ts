import { EMBEDDING_LIMITS } from "@pwragent/shared/embeddings";
import {
  clip, escapedClip, memoryActivity, memoryPointer, protectedMemory, sanitizeMemory, SHARED_CONTEXT_BYTES, type MemorySnapshot,
} from "./memory-consolidation";

// No authority to transmit tasks or private documents externally.
type Space = { id: string; dimensions: number; locality: "local" | "external"; queryPrefix: string; documentPrefix: string };
export interface MemoryEmbeddingPort {
  describe(): Space | null;
  embed(request: { purpose: "query" | "document"; inputs: readonly string[]; expectedSpaceId: string },
    signal?: AbortSignal): Promise<{ space: Space; vectors: readonly (readonly number[])[] }>;
}

// A dispatch owns this promise only until its role and project reads finish.
// Document scores and vectors stay private to each scope.
export type MemoryDispatch = {
  query?: { text: string; spaceId: string; result: Promise<number[][]> };
};

export interface MemoryVectorIndex {
  load(space: Space, texts: string[]): Promise<Map<string, number[]>>;
  save(space: Space, vectors: Map<string, number[]>): Promise<void>;
}

type Candidate = { id?: string; text: string; boost: number; score: number; offset: number };
const words = /[\p{L}\p{N}_./-]+/gu;
// Strip sentence endings on both sides without splitting paths or versions.
function lexicalToken(word: string) {
  let end = word.length;
  while (end && word[end - 1] === ".") end--;
  return word.slice(0, end);
}
const terms = (value: string) => value.match(words)?.map(lexicalToken).filter((w) => /[\p{L}\p{N}]/u.test(w)) ?? [];
const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

function candidates(snapshot: MemorySnapshot, now: number, startup: boolean) {
  const notes: Candidate[] = [];
  const expired = new Set<string>();
  for (const note of snapshot.notes) {
    const { id, content } = note;
    const text = sanitizeMemory(content);
    const pinned = protectedMemory(text);
    const { lastUse: recent, hits: frequency, stale } = memoryActivity(note, now);
    if (startup && stale && !pinned) {
      expired.add(id);
      continue;
    }
    const boost = 1 + (pinned ? 0.5 : 0)
      + 0.2 / (1 + Math.max(0, now - recent) / (30 * 86400000))
      + Math.min(0.4, 0.08 * Math.log1p(frequency));
    notes.push({ id, text, boost, score: 0, offset: 0 });
  }
  const index = sanitizeMemory(snapshot.index).split("\n").filter((line) => {
    const pointer = memoryPointer(line);
    return !pointer || !expired.has(pointer[2]!);
  });
  const lines = index.filter(Boolean).map((text) => ({ text, boost: protectedMemory(text) ? 1.5 : 1, score: 0, offset: 0 }));
  return { index, items: notes.concat(lines) };
}

// BM25 over one bounded scope. Keep counts only for the query vocabulary.
function lexical(items: Candidate[], query: string) {
  const exact = new Set(terms(query).slice(0, 64));
  const wanted = new Set(Array.from(exact, (word) => word.toLowerCase()));
  const df = new Map<string, number>();
  let total = 0;
  const docs = items.map((item) => {
    const counts = new Map<string, number>();
    let length = 0;
    const text = item.id ? item.id + " " + item.text : item.text;
    for (const match of text.matchAll(words)) {
      length++;
      const token = lexicalToken(match[0]);
      const term = token.toLowerCase();
      if (!wanted.has(term)) continue;
      if (!counts.size) item.offset = Math.max(0, match.index - (item.id?.length ?? -1) - 1);
      counts.set(term, (counts.get(term) ?? 0) + 1);
      if (exact.has(token)) item.score = Math.max(item.score, token === item.id ? 10 : 2);
    }
    total += length;
    for (const key of counts.keys()) df.set(key, (df.get(key) ?? 0) + 1);
    return { item, length, counts };
  });
  for (const { item, length, counts } of docs) {
    for (const [word, tf] of counts) {
      const n = df.get(word)!;
      const idf = Math.log1p((docs.length - n + 0.5) / (n + 0.5));
      item.score += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * length * docs.length / total));
    }
  }
}

function unitVector(vector: readonly number[], dimensions: number) {
  if (vector.length !== dimensions || !vector.every(Number.isFinite)) throw Error("Invalid vector");
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  if (!norm || !Number.isFinite(norm)) throw Error("Invalid norm");
  return vector.map((x) => x / norm);
}

// Compare all eligible notes, including ones without a lexical hit. Scope
// size is capped by the store. A slow provider gets one deadline for the
// entire search, including every batch of previously unseen documents.
async function semantic(
  items: Candidate[], query: string, port: MemoryEmbeddingPort, index?: MemoryVectorIndex, dispatch?: MemoryDispatch,
) {
  const space = port.describe();
  const { maxInputs, maxInputBytes, maxBatchBytes, maxDimensions } = EMBEDDING_LIMITS;
  if (!space?.id || space.locality !== "local" || space.dimensions < 1 || space.dimensions > maxDimensions) return;
  const limit = Math.floor(maxBatchBytes / maxInputs) - byteLength(space.documentPrefix);
  const docs = items.flatMap((item) => {
    const text = item.id ? clip(item.text, limit) : "";
    return text.trim() ? [{ item, text }] : [];
  });
  if (!docs.length) return;
  const signal = AbortSignal.timeout(1500);
  const batch = async (purpose: "query" | "document", inputs: string[]) => {
    signal.throwIfAborted();
    const result = await port.embed({ purpose, inputs, expectedSpaceId: space.id }, signal);
    signal.throwIfAborted();
    if (result.space.id !== space.id || result.space.locality !== "local"
      || result.space.dimensions !== space.dimensions || result.vectors.length !== inputs.length) throw Error("Space mismatch");
    return result.vectors.map((v) => unitVector(v, space.dimensions));
  };
  const text = clip(query, maxInputBytes - byteLength(space.queryPrefix));
  const shared = dispatch?.query;
  const result = shared && shared.spaceId === space.id && shared.text === text
    ? shared.result : batch("query", [text]);
  if (dispatch) dispatch.query = { text, spaceId: space.id, result };
  const [q] = await result;
  const texts = [...new Set(docs.map(({ text }) => text))];
  const vectors = await index?.load(space, texts).catch(() => undefined) ?? new Map<string, number[]>();
  const missing = texts.filter((text) => !vectors.has(text));
  const initial = vectors.size;
  try {
    for (let i = 0; i < missing.length; i += maxInputs) {
      const inputs = missing.slice(i, i + maxInputs);
      const encoded = await batch("document", inputs);
      inputs.forEach((text, j) => vectors.set(text, encoded[j]!));
    }
  } finally {
    // Keep completed batches for the next attempt, but never rank a partial
    // result. A cache write failure cannot make lexical recall unavailable.
    if (vectors.size > initial && port.describe()?.id === space.id) {
      await index?.save(space, vectors).catch(() => undefined);
    }
  }
  if (port.describe()?.id !== space.id) return;
  for (const { item, text } of docs) {
    const score = vectors.get(text)!.reduce((sum, x, i) => sum + x * q![i]!, 0);
    if (score >= 0.65) item.score += score * 3;
  }
}

export async function recallMemory(
  snapshot: MemorySnapshot, task: string, now: number, startup: boolean | MemoryDispatch, port?: MemoryEmbeddingPort,
  vectors?: MemoryVectorIndex,
) {
  const query = sanitizeMemory(clip(task, 4096)).trim();
  const { items, index } = candidates(snapshot, now, Boolean(startup));
  if (query) lexical(items, query);
  const rank = (a: Candidate, b: Candidate) => b.score * b.boost - a.score * a.boost;
  if (query && port) {
    await semantic(items, query, port, vectors, typeof startup === "object" ? startup : undefined).catch(() => undefined);
  }
  items.sort(rank);
  const hits: string[] = [];
  const entries: string[] = [];
  for (const item of items) {
    if (!item.score || entries.length >= 8) break;
    let start = Math.max(0, item.offset - 48);
    if (start && /[\uDC00-\uDFFF]/.test(item.text[start]!)) start--;
    const entry = escapedClip((item.id ? item.id + ": " : "") + (start ? "…" : "") + item.text.slice(start), 480);
    const next = [...entries, entry].join("\n");
    if (escapedClip(next, startup ? SHARED_CONTEXT_BYTES - 640 : 4096) !== next) break;
    entries.push(entry);
    if (item.id) hits.push(item.id);
  }
  if (startup && snapshot.index) {
    const included = new Set(entries);
    entries.push(...index.filter((line) => !included.has(line)));
  }
  return { content: escapedClip(entries.join("\n"), startup ? SHARED_CONTEXT_BYTES : 4096), hits };
}
