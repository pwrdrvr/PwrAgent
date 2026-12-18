import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { embeddingBatches, EmbeddingError, type EmbeddingService } from "@pwragent/owner-core/embeddings";
import type { EmbeddingPurpose, EmbeddingSpace } from "@pwragent/shared/embeddings";
import { prepareEmbeddingDocuments, requireLocalPath } from "./embedding-documents";
import {
  DecisionFileError,
  resolveWritableDecisionOutputFile,
  type DecisionFileAccess,
} from "../openai-decisions/decision-io-files";

const activeFiles = new WeakSet<EmbeddingService>();

type FileJob = {
  service: EmbeddingService;
  space: EmbeddingSpace;
  purpose: EmbeddingPurpose;
  inputsFile: string;
  outputFile: string;
  access: DecisionFileAccess;
  fullAccess: boolean;
  signal?: AbortSignal;
};

async function newDestination(path: string, access: DecisionFileAccess) {
  requireLocalPath(path, access);
  const output = await resolveWritableDecisionOutputFile(path, access);
  requireLocalPath(output, access);
  const exists = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (exists) throw new DecisionFileError("invalid_input", "Use a new outputFile path.");
  return output;
}

/** One bounded file job per owner. Stream batches to a private file, then publish without replacing a concurrent writer. */
export async function embedFiles(job: FileJob) {
  const { service, space, purpose, access } = job;
  if (activeFiles.has(service)) throw new EmbeddingError("busy");
  const timeout = AbortSignal.timeout(120_000);
  const signal = job.signal ? AbortSignal.any([job.signal, timeout]) : timeout;
  const check = () => {
    if (signal.aborted) throw new EmbeddingError(job.signal?.aborted ? "cancelled" : "timeout");
    if (service.describe()?.id !== space.id) throw new EmbeddingError("space_mismatch");
  };
  activeFiles.add(service);
  try {
    check();
    const format = extname(job.outputFile).toLowerCase();
    if (![".json", ".jsonl", ".ndjson"].includes(format)) throw new EmbeddingError("invalid_input");
    const output = await newDestination(job.outputFile, access);
    const { texts, sources, prefix } = await prepareEmbeddingDocuments(
      job.inputsFile, access, job.fullAccess, space, purpose, signal,
    );
    const remaining = new Map<string, number>();
    for (const text of texts) remaining.set(text, (remaining.get(text) ?? 0) + 1);
    const batches = embeddingBatches([...remaining.keys()], prefix);
    const cache = new Map<string, readonly number[]>();
    const metadata = { provider: space.provider, model: space.model, spaceId: space.id, dimensions: space.dimensions, count: texts.length };
    check();
    await mkdir(dirname(output), { recursive: true });
    if (await newDestination(output, access) !== output) throw new EmbeddingError("invalid_input");
    const temporary = join(dirname(output), ".embeddings-" + randomUUID() + ".tmp");
    const file = await open(temporary, "wx", 0o600);
    let index = 0;
    let inputTokens: number | undefined = 0;
    try {
      try {
        if (format === ".json") await file.writeFile(JSON.stringify({ ...metadata, sources }).slice(0, -1) + ',"vectors":[');
        for (const inputs of batches) {
          check();
          const result = await service.embed({ purpose, inputs, expectedSpaceId: space.id, allowExternal: false }, signal);
          inputTokens = inputTokens !== undefined && result.usage ? inputTokens + result.usage.inputTokens : undefined;
          let chunk = "";
          for (const [i, input] of inputs.entries()) cache.set(input, result.vectors[i]!);
          // Flush the longest available prefix and evict after the last use.
          while (index < texts.length) {
            const text = texts[index]!;
            const vector = cache.get(text);
            if (!vector) break;
            chunk += format === ".json"
              ? (index ? "," : "") + JSON.stringify(vector)
              : JSON.stringify({ index, ...sources?.[index], spaceId: space.id, vector }) + "\n";
            index++;
            const left = remaining.get(text)! - 1;
            if (left === 0) cache.delete(text);
            else remaining.set(text, left);
            if (chunk.length >= 256_000) {
              check();
              await file.writeFile(chunk);
              chunk = "";
            }
          }
          if (chunk) await file.writeFile(chunk);
        }
        if (format === ".json") await file.writeFile("]}\n");
      } finally {
        await file.close();
      }
      if (await newDestination(output, access) !== output) throw new EmbeddingError("invalid_input");
      check();
      await link(temporary, output);
      return { ...metadata, outputFile: output, ...(inputTokens !== undefined ? { usage: { inputTokens } } : {}) };
    } finally {
      await unlink(temporary).catch(() => {});
    }
  } catch (error) {
    if (signal.aborted) throw new EmbeddingError(job.signal?.aborted ? "cancelled" : "timeout");
    throw error;
  } finally {
    activeFiles.delete(service);
  }
}
