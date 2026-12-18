import { createHash } from "node:crypto";
import path from "node:path";
import type { MemoryVectorIndex } from "@pwragent/owner-core/memory-recall";
import { AGENT_MEMORY_NOTE_COUNT } from "@pwragent/shared/contracts/agent-memory";
import { EMBEDDING_LIMITS } from "@pwragent/shared/embeddings";
import { readDocument, writeDocument } from "./agent-memory-store";

// One replaceable, derived file per scope. Keys bind the exact sanitized
// document input to this scope and model. No queries or text go on disk.
const limit = AGENT_MEMORY_NOTE_COUNT * (4 * Math.ceil(4 * EMBEDDING_LIMITS.maxDimensions / 3) + 256);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function memoryVectorIndex(directory: string, canWrite: () => Promise<boolean>): MemoryVectorIndex {
  const file = path.join(directory, "vectors.json");
  const key = (space: string, text: string) => hash(JSON.stringify([1, directory, space, text]));
  let writable = false;
  return {
    async load(space, texts) {
      const { content } = await readDocument(file, limit);
      writable = true;
      const vectors = new Map<string, number[]>();
      if (!content) return vectors;
      const rows = JSON.parse(content) as Record<string, unknown>;
      for (const text of texts) {
        const id = key(space.id, text);
        const row = rows[id];
        if (typeof row !== "string" || row.length !== 64 + 4 * Math.ceil(4 * space.dimensions / 3)) continue;
        const payload = row.slice(64);
        if (row.slice(0, 64) !== hash(id + payload)) continue;
        const bytes = Buffer.from(payload, "base64");
        if (bytes.length !== space.dimensions * 4) continue;
        const vector = Array.from({ length: space.dimensions }, (_, i) => bytes.readFloatLE(i * 4));
        const norm = vector.reduce((sum, x) => sum + x * x, 0);
        if (Math.abs(norm - 1) < 0.00001) vectors.set(text, vector);
      }
      return vectors;
    },
    async save(space, vectors) {
      if (!writable || !await canWrite()) return;
      const rows: Record<string, string> = {};
      for (const [text, vector] of vectors) {
        const id = key(space.id, text);
        const bytes = Buffer.alloc(vector.length * 4);
        vector.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
        const payload = bytes.toString("base64");
        rows[id] = hash(id + payload) + payload;
      }
      await writeDocument(file, JSON.stringify(rows));
    },
  };
}
