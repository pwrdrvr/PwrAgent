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

  async rank(
    query: string,
    visibleKeys: (keys: string[]) => Set<string>,
    signal?: AbortSignal,
  ): Promise<ThreadSearchResult[]> {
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
    // A title, summary and message may repeat the same passage. Share only
    // the score, never the owning thread, message anchor or visibility.
    const groups = new Map<string, Passage[]>();
    for (const passage of this.passages) {
      const text = passage.snippet.text;
      const group = groups.get(text);
      if (group) group.push(passage);
      else groups.set(text, [passage]);
    }
    for (const batch of embeddingBatches([...groups.keys()], this.space.documentPrefix)) {
      const keys = new Set(batch.flatMap((text) =>
        groups.get(text)!.map(({ candidate }) => candidate.identityKey)));
      const visible = visibleKeys([...keys]);
      const inputs = batch.filter((text) =>
        groups.get(text)!.some(({ candidate }) => visible.has(candidate.identityKey)));
      if (!inputs.length) continue;
      const vectors = await embed("document", inputs);
      for (const [index, vector] of vectors.entries()) {
        // Positive lexical tiers outrank similarity, which outranks relaxed projections.
        const score = cosine(target!, vector);
        if (!Number.isFinite(score) || score < MIN_SIMILARITY) continue;
        for (const { candidate, snippet } of groups.get(inputs[index]!)!) {
          if (!visible.has(candidate.identityKey) || score <= (best.get(candidate.identityKey)?.score ?? 0)) continue;
          best.set(candidate.identityKey, {
            ...candidate, score, confidence: "medium",
            matchReasons: [{ kind: "semantic_match", field: snippet.field, weight: score }],
            snippets: [snippet],
          });
        }
      }
    }
    return [...best.values()];
  }
}
