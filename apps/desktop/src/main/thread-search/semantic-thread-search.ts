import { embeddingBatches, type EmbeddingService } from "@pwragent/owner-core/embeddings";
import type { EmbeddingSpace } from "@pwragent/shared/embeddings";
import type {
  ThreadSearchResult,
  ThreadSearchSnippet,
  ThreadSearchUnavailableScope,
} from "@pwragent/shared/contracts/thread-search";
import { awaitThreadSearchRead } from "./thread-search-cancellation";

// Bound both the model context and the excerpt returned across federation.
const EXCERPT_LENGTH = 320;
const MIN_SIMILARITY = 0.65;

type Passage = {
  candidate: ThreadSearchResult;
  snippet: ThreadSearchSnippet;
};

function cosine(left: readonly number[], right: readonly number[]): number {
  let product = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < left.length; i++) {
    product += left[i]! * right[i]!;
    a += left[i]! ** 2;
    b += right[i]! ** 2;
  }
  return product / Math.sqrt(a * b);
}

export function prepareSemanticSearch(
  readService: (() => EmbeddingService | undefined) | undefined,
): { session?: SemanticThreadSearch; unavailable?: ThreadSearchUnavailableScope } {
  try {
    const service = readService?.();
    const space = service?.describe();
    if (service && space?.locality === "local") return { session: new SemanticThreadSearch(service, space) };
    return { unavailable: {
      scope: "semantic", reason: readService ? "not_configured" : "disabled",
      message: "Using keyword results. Semantic search needs a local embedding model on this instance.",
    } };
  } catch {
    return { unavailable: semanticFailure() };
  }
}

export function semanticFailure(): ThreadSearchUnavailableScope {
  return { scope: "semantic", reason: "error", message: "Local model unavailable. Showing keyword results." };
}

/** One owner's request only. Neither excerpts nor vectors survive as an index. */
class SemanticThreadSearch {
  private readonly passages: Passage[] = [];

  constructor(private readonly service: EmbeddingService, private readonly space: EmbeddingSpace) {}

  add(candidate: ThreadSearchResult, field: string, text: string, turnId?: string): void {
    const excerpt = text.slice(0, EXCERPT_LENGTH).replace(/[\uD800-\uDBFF]$/u, "").trim();
    if (!excerpt) return;
    this.passages.push({
      candidate,
      snippet: { scope: "semantic", field, text: excerpt, truncated: text.length > EXCERPT_LENGTH, turnId },
    });
  }

  async rank(query: string, signal?: AbortSignal): Promise<ThreadSearchResult[]> {
    if (!this.passages.length) return [];
    const timeout = AbortSignal.timeout(15_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const expectedSpaceId = this.space.id;
    const embed = async (purpose: "query" | "document", inputs: string[]) => {
      const result = await awaitThreadSearchRead(() =>
        this.service.embed({ purpose, inputs, expectedSpaceId }, deadline), deadline);
      if (this.service.describe()?.id !== expectedSpaceId) throw new Error("Embedding model changed");
      return result.vectors;
    };
    const [target] = await embed("query", [query]);
    const best = new Map<string, ThreadSearchResult>();
    const texts = this.passages.map(({ snippet }) => snippet.text);
    let offset = 0;
    for (const batch of embeddingBatches(texts, this.space.documentPrefix)) {
      const vectors = await embed("document", batch);
      for (const vector of vectors) {
        const { candidate, snippet } = this.passages[offset++]!;
        // Positive lexical tiers outrank similarity, which outranks relaxed projections.
        const score = cosine(target!, vector);
        if (!Number.isFinite(score) || score < MIN_SIMILARITY
          || score <= (best.get(candidate.identityKey)?.score ?? 0)) continue;
        best.set(candidate.identityKey, {
          ...candidate, score, confidence: "medium",
          matchReasons: [{ kind: "semantic_match", field: snippet.field, weight: score }],
          snippets: [snippet],
        });
      }
    }
    return [...best.values()];
  }
}
