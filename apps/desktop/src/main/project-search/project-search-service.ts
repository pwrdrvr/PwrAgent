import { realpath } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { EmbeddingError, embeddingBatches, type EmbeddingService } from "@pwragent/owner-core/embeddings";
import {
  PROJECT_SEARCH_WORK,
  cosineSimilarity,
  fuseProjectSearch,
  parseProjectSearchQuery,
  type VectorHit,
} from "@pwragent/owner-core/project-search-ranking";
import {
  PROJECT_SEARCH_LIMITS,
  type ProjectSearchResponse,
  type ProjectSearchSemanticStatus,
} from "@pwragent/shared/contracts/project-search";
import { embeddingInputByteLimit } from "../embeddings/embedding-documents";
import { resolveMainEntryPath } from "../runtime-resources";
import { listProjectSearchFiles, ProjectSearchError } from "./project-search-git";
import type { ProjectSearchJob, ProjectSearchJobResult, ProjectSearchPassage } from "./project-search-job";

const MAX_ACTIVE = 2;
const SEARCH_TIMEOUT_MS = 30_000;
const SEMANTIC_TIMEOUT_MS = 10_000;

export type ProjectSearchInput = {
  /** A directory the caller has already been authorized to read. */
  root: string;
  query: string;
  limit?: number;
  semantic?: boolean;
  /** The embedding service this caller may use. */
  embeddings: EmbeddingService;
};

export type ProjectSearchService = {
  search(input: ProjectSearchInput, signal?: AbortSignal): Promise<ProjectSearchResponse>;
};

async function runWorker(job: ProjectSearchJob, signal: AbortSignal): Promise<ProjectSearchJobResult> {
  signal.throwIfAborted();
  const worker = new Worker(resolveMainEntryPath("project-search-worker.js", __dirname), {
    workerData: job, resourceLimits: { maxOldGenerationSizeMb: 512 },
  });
  const response = Promise.withResolvers<ProjectSearchJobResult>();
  const abort = () => response.reject(signal.reason);
  try {
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", (value: { result: ProjectSearchJobResult } | { error: string }) => {
      if ("result" in value) response.resolve(value.result);
      else response.reject(new ProjectSearchError("failed", value.error));
    });
    worker.once("error", response.reject);
    worker.once("exit", () => response.reject(new ProjectSearchError("failed", "The project search worker stopped before it replied.")));
    return await response.promise;
  } finally {
    signal.removeEventListener("abort", abort);
    await worker.terminate();
  }
}

/** The location and the text without its indentation, cut to what one input may hold. */
export function passageInput({ candidate, text }: ProjectSearchPassage, maxBytes: number): string {
  const full = `${candidate.path} ${candidate.symbol?.name ?? ""}\n${text}`.replace(/\s+/gu, " ").trim();
  let bytes = 0;
  let end = 0;
  for (const char of full) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return full.slice(0, end);
}

async function compareByMeaning(
  service: EmbeddingService, query: string, passages: readonly ProjectSearchPassage[], complete: boolean, signal: AbortSignal,
): Promise<{ hits: VectorHit[]; status: ProjectSearchSemanticStatus }> {
  const unavailable = (message: string, reason: "not_configured" | "hosted_provider" | "failed" = "failed") => ({
    hits: [], status: { status: "unavailable" as const, reason, message },
  });
  const space = service.describe();
  if (!space) return unavailable("No local embedding model is ready. These are text and symbol matches.", "not_configured");
  // Project files stay on this machine. A hosted model needs its own consent.
  if (space.locality !== "local") {
    return unavailable("Project files are not sent to a hosted embedding model. These are text and symbol matches.", "hosted_provider");
  }
  const stop = AbortSignal.any([signal, AbortSignal.timeout(SEMANTIC_TIMEOUT_MS)]);
  const embed = async (purpose: "query" | "document", inputs: string[]) =>
    (await service.embed({ purpose, inputs, expectedSpaceId: space.id }, stop)).vectors;
  try {
    const limit = embeddingInputByteLimit(space, "document");
    const inputs = passages.map((passage) => passageInput(passage, limit));
    const distinct = [...new Set(inputs)];
    const queryText = passageInput({ candidate: { path: "" } as ProjectSearchPassage["candidate"], text: query },
      embeddingInputByteLimit(space, "query"));
    const [queryVector] = await embed("query", [queryText]);
    const similarity = new Map<string, number>();
    for (const batch of embeddingBatches(distinct, space.documentPrefix)) {
      const vectors = await embed("document", batch);
      for (const [index, text] of batch.entries()) similarity.set(text, cosineSimilarity(queryVector!, vectors[index]!));
    }
    return {
      hits: passages.map((passage, index) => ({ candidate: passage.candidate, similarity: similarity.get(inputs[index]!)! }))
        .toSorted((left, right) => right.similarity - left.similarity)
        .slice(0, PROJECT_SEARCH_WORK.vectorHits),
      status: { status: "used", model: space.model, spaceId: space.id, passages: passages.length, complete },
    };
  } catch (error) {
    signal.throwIfAborted();
    const detail = error instanceof EmbeddingError ? error.message : "The local embedding model did not answer.";
    return unavailable(`${detail} These are text and symbol matches.`);
  }
}

export function createProjectSearchService(options: {
  privateStorageRoots: () => readonly string[];
  listFiles?: typeof listProjectSearchFiles;
  run?: typeof runWorker;
}): ProjectSearchService {
  let active = 0;
  return {
    async search(input, callerSignal) {
      const started = performance.now();
      const query = parseProjectSearchQuery(input.query);
      if (!query.terms.length || query.text.length > PROJECT_SEARCH_LIMITS.maxQueryChars) {
        throw new ProjectSearchError("invalid_query", `Search for 1 to ${PROJECT_SEARCH_LIMITS.maxQueryChars} characters with at least one letter or digit.`);
      }
      const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? PROJECT_SEARCH_LIMITS.defaultResults)), PROJECT_SEARCH_LIMITS.maxResults);
      if (active >= MAX_ACTIVE) throw new ProjectSearchError("busy", "Two project searches are already running. Try again when one finishes.");
      const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
      active++;
      try {
        signal.throwIfAborted();
        const root = await realpath(input.root).catch(() => {
          throw new ProjectSearchError("scope_unavailable", "The project folder is not available on this machine.");
        });
        const files = await (options.listFiles ?? listProjectSearchFiles)(root, signal);
        const wanted = input.semantic !== false;
        const local = wanted && input.embeddings.describe()?.locality === "local";
        const result = await (options.run ?? runWorker)({
          root, query, files, privateStorageRoots: options.privateStorageRoots(),
          passages: local ? PROJECT_SEARCH_WORK.passages : 0,
        }, signal);
        const semantic = wanted
          ? await compareByMeaning(input.embeddings, query.text, result.passages, result.passagesComplete, signal)
          : { hits: [], status: {
            status: "off" as const, reason: "not_requested" as const, message: "Matching by meaning was turned off for this search.",
          } };
        return {
          root,
          query: query.text,
          ...fuseProjectSearch({ exact: result.exact, lexical: result.lexical, vector: semantic.hits, limit }),
          semantic: semantic.status,
          coverage: {
            eligibleFiles: files.length, scannedFiles: result.scannedFiles, matchingFiles: result.matchingFiles,
          },
          tookMs: Math.round(performance.now() - started),
        };
      } catch (error) {
        if (timeout.aborted && !callerSignal?.aborted) throw new ProjectSearchError("failed", "The project search took too long and was stopped.");
        throw error;
      } finally {
        active--;
      }
    },
  };
}
