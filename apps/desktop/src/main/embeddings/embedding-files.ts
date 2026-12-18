import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { embeddingBatches, EmbeddingError, type EmbeddingService } from "@pwragent/owner-core/embeddings";
import type { EmbeddingPurpose, EmbeddingSpace } from "@pwragent/shared/embeddings";
import { checkHostFilePathSafety, readSafeRegularFileBounded } from "../host-path-safety";
import {
  DECISION_INPUT_FILE_MAX_BYTES,
  DecisionFileError,
  parseDecisionInputsFileContent,
  resolveWritableDecisionOutputFile,
  type DecisionFileAccess,
} from "../openai-decisions/decision-io-files";

export const MAX_EMBEDDING_FILE_INPUTS = 500;
const activeFiles = new WeakSet<EmbeddingService>();

type FileJob = {
  service: EmbeddingService;
  space: EmbeddingSpace;
  purpose: EmbeddingPurpose;
  inputsFile: string;
  outputFile: string;
  access: DecisionFileAccess;
  signal?: AbortSignal;
};

function requireLocalPath(path: string, access: DecisionFileAccess) {
  if (!isAbsolute(path) || !checkHostFilePathSafety(path, { approvedRoots: access.allowedRoots }).ok) {
    throw new DecisionFileError("file_access_denied", "Expected an absolute local file path.");
  }
}

async function readTexts(path: string, access: DecisionFileAccess) {
  requireLocalPath(path, access);
  const source = await resolveReadableLocalFilePath(path, access);
  if (!source.ok) throw new DecisionFileError("file_access_denied", "Input file unavailable.");
  requireLocalPath(source.path, access);
  const { bytes } = await readSafeRegularFileBounded(source.path, { maxBytes: DECISION_INPUT_FILE_MAX_BYTES });
  const texts = parseDecisionInputsFileContent(new TextDecoder("utf-8", { fatal: true }).decode(bytes), source.path);
  if (!texts.length || texts.length > MAX_EMBEDDING_FILE_INPUTS || !texts.every(text => typeof text === "string")) {
    throw new EmbeddingError("invalid_input");
  }
  return texts;
}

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
    const texts = await readTexts(job.inputsFile, access);
    const batches = embeddingBatches(texts, purpose === "query" ? space.queryPrefix : space.documentPrefix);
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
        if (format === ".json") await file.writeFile(JSON.stringify(metadata).slice(0, -1) + ',"vectors":[');
        for (const inputs of batches) {
          check();
          const result = await service.embed({ purpose, inputs, expectedSpaceId: space.id, allowExternal: false }, signal);
          inputTokens = inputTokens !== undefined && result.usage ? inputTokens + result.usage.inputTokens : undefined;
          let chunk = "";
          for (const vector of result.vectors) {
            chunk += format === ".json"
              ? (index ? "," : "") + JSON.stringify(vector)
              : JSON.stringify({ index, spaceId: space.id, vector }) + "\n";
            index++;
          }
          await file.writeFile(chunk);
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
