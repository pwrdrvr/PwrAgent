import type { EmbeddingService } from "@pwragent/owner-core/embeddings";
import {
  cleanText, fingerprint, KnowledgeError, KnowledgeStore,
  type KnowledgeChange, type KnowledgeGuard, type KnowledgeIdentity, type KnowledgeNote, type KnowledgeScope,
} from "./knowledge-store";

export type KnowledgeRequest = KnowledgeIdentity & {
  query: string;
  limit?: number;
  semantic?: boolean;
  scope?: KnowledgeScope;
};

const STALE_MS = 90 * 86_400_000;
const VECTOR_WINDOW = 16;
type Fallback = "local_unavailable" | "evidence_changed";
type Cost = { embeddingCalls: number; embeddedNotes: number; externalCalls: 0 };

const stopWords = new Set("a an and are as at be by do for from how i in is it of on or that the this to what where with".split(" "));

function terms(text: string) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu));
}

function lexical(notes: KnowledgeNote[], query: string, now: number) {
  const words = [...terms(query)].filter(word => !stopWords.has(word)).slice(0, 32);
  const frequency = new Map<string, number>();
  const candidates = notes.map(note => {
    const tokens = terms(note.text);
    const matched = words.filter(word => tokens.has(word));
    for (const word of matched) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    return { note, matched };
  });
  return candidates.map(({ note, matched }) => {
    const exact = matched.length > 0 && matched.length === words.length && note.text.toLowerCase().includes(query.toLowerCase());
    const score = matched.reduce((sum, word) => sum + Math.log(1 + notes.length / frequency.get(word)!), 0);
    const stale = now - note.updatedAt >= STALE_MS;
    return { ...note, stale, exact, matched, lexical: score * (stale ? 0.4 : 1), similarity: undefined as number | undefined };
  }).sort((a, b) => Number(b.exact) - Number(a.exact) || b.lexical - a.lexical
    || b.updatedAt - a.updatedAt || a.citation.localeCompare(b.citation));
}

function cosine(a: readonly number[], b: readonly number[]) {
  if (a.length !== b.length) throw Error("Mismatched embedding dimensions.");
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! ** 2;
    bb += b[i]! ** 2;
  }
  const score = dot / Math.sqrt(aa * bb);
  if (!Number.isFinite(score)) throw Error("Invalid embedding.");
  return Math.min(1, Math.max(-1, score));
}

type Candidates = ReturnType<typeof lexical>;

// Exact phrases survive fusion (#5863). At most one occurrence of a
// normalized note consumes vector capacity or a result slot.
function rank(candidates: Candidates, limit: number) {
  const seen = new Set<string>();
  return candidates.map((hit, i) => ({
    hit,
    score: (hit.lexical ? 1 / (i + 1) : 0) + (hit.similarity ?? 0) * (hit.stale ? 0.4 : 1),
  })).filter(({ hit }) => hit.lexical || hit.similarity !== undefined)
    .sort((a, b) => Number(b.hit.exact) - Number(a.hit.exact) || b.score - a.score)
    .flatMap(({ hit }) => {
      const key = fingerprint(hit.text);
      if (seen.has(key)) return [];
      seen.add(key);
      return [hit];
    }).slice(0, limit);
}

export class KnowledgeService {
  constructor(
    private readonly store: Pick<KnowledgeStore, "read" | "change" | "observe" | "purgeRole" | "reconcileRoles"> = new KnowledgeStore(),
    private readonly embeddings?: EmbeddingService,
    private readonly assertOwner: () => void = () => {},
    private readonly now = Date.now,
  ) {}

  async inspect(identity: KnowledgeIdentity, scope: KnowledgeScope, guard: KnowledgeGuard, citation?: string) {
    this.assertOwner();
    const watch = this.store.observe(identity, [scope]);
    let notes: KnowledgeNote[];
    try {
      notes = await this.store.read(identity, scope);
      await guard();
      this.assertOwner();
      if (!watch.current()) return citation !== undefined ? { status: "gone" } : { scope, notes: [], status: "changed" };
    } finally {
      watch.release();
    }
    if (citation !== undefined) {
      const note = notes.find(item => item.citation === citation);
      if (!note) return { status: "gone" };
      return { status: note.withheld ? "withheld" : "current", note: { ...note, stale: this.now() - note.updatedAt >= STALE_MS } };
    }
    return { scope, notes: notes.map(({ citation, updatedAt, text, withheld }) => ({
      citation, updatedAt, preview: text.slice(0, 80), withheld,
    })) };
  }

  async change(identity: KnowledgeIdentity, scope: KnowledgeScope, change: KnowledgeChange, guard: KnowledgeGuard) {
    this.assertOwner();
    return this.store.change(identity, scope, change, async () => {
      await guard();
      this.assertOwner();
    });
  }

  async purgeRole(roleId: string) {
    this.assertOwner();
    await this.store.purgeRole(roleId, this.assertOwner);
  }

  async reconcileRoles(roleIds: () => string[]) {
    this.assertOwner();
    await this.store.reconcileRoles(roleIds, this.assertOwner);
  }

  /** Trusted owner API. Tools must derive identity from the live caller.
   * An explicit project is mandatory even for a profile-wide role. */
  async recall(request: KnowledgeRequest, authorize?: KnowledgeGuard, signal?: AbortSignal) {
    const { projectKey, roleId, scope } = request;
    const identity = { projectKey, roleId };
    const scopes: KnowledgeScope[] = scope ? [scope] : roleId ? ["project", "role"] : ["project"];
    const watch = this.store.observe(identity, scopes);
    try {
      const result = await this.search(request, watch.current, authorize, signal);
      if (watch.current()) return result;
      return {
        ...result, mode: "lexical" as const, fallback: "evidence_changed" as const,
        hits: [], coverage: { project: undefined, role: undefined, withheld: 0 },
      };
    } finally {
      watch.release();
    }
  }

  private async search(request: KnowledgeRequest, current: () => boolean, authorize?: KnowledgeGuard, signal?: AbortSignal) {
    const { projectKey, roleId, scope, limit = 5, semantic = false } = request;
    const identity = { projectKey, roleId };
    const query = cleanText(request.query, 512);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10 || typeof semantic !== "boolean"
      || (scope !== undefined && scope !== "role" && scope !== "project")) {
      throw new KnowledgeError("invalid_arguments", "Use a limit from 1 to 10 and optional project or role scope.");
    }
    const guard = async () => {
      await authorize?.();
      signal?.throwIfAborted();
      this.assertOwner();
    };
    const coverage = {
      project: scope !== "role" ? 0 : undefined as number | undefined,
      role: scope === "role" || (!scope && roleId) ? 0 : undefined as number | undefined,
      withheld: 0,
    };
    const snapshot = async () => {
      const notes = scope === "role" ? [] : await this.store.read(identity, "project");
      const roles = scope === "role" || (!scope && roleId) ? await this.store.read(identity, "role") : [];
      await guard();
      if (coverage.project !== undefined) coverage.project = notes.length;
      if (coverage.role !== undefined) coverage.role = roles.length;
      const admitted = [...notes, ...roles].filter(note => !note.withheld);
      coverage.withheld = notes.length + roles.length - admitted.length;
      return admitted;
    };
    await guard();
    const notes = await snapshot();
    const candidates = lexical(notes, query, this.now());
    const cost: Cost = { embeddingCalls: 0, embeddedNotes: 0, externalCalls: 0 };
    const result = (mode: "lexical" | "hybrid", rows: Candidates, fallback?: Fallback) => ({
      mode, ...(fallback ? { fallback } : {}), hits: rank(rows, limit), cost, coverage,
    });
    if (!semantic || !candidates.length) return result("lexical", candidates);

    // Like #5632, use only the local, MCP-authorized provider. Keep a single
    // space throughout. Re-read before sending documents and after ranking.
    const service = this.embeddings;
    const describe = () => {
      try { return service?.describe(); } catch { return null; }
    };
    const space = describe();
    if (!service || space?.locality !== "local") return result("lexical", candidates, "local_unavailable");
    const changed = async () => {
      const latest = await snapshot();
      return JSON.stringify(notes) === JSON.stringify(latest)
        ? undefined : result("lexical", lexical(latest, query, this.now()), "evidence_changed");
    };
    const deadline = AbortSignal.timeout(3000);
    const cancel = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const embed = async (purpose: "query" | "document", inputs: string[]) => {
      try {
        if (cancel.aborted || describe()?.id !== space.id || !current()) return;
        cost.embeddingCalls++;
        if (purpose === "document") cost.embeddedNotes += inputs.length;
        const response = await service.embed({ purpose, inputs, expectedSpaceId: space.id }, cancel);
        if (!cancel.aborted && response.space.id === space.id && describe()?.id === space.id) {
          return response.vectors;
        }
      } catch {
        // Never surface provider messages or input text.
      }
      return undefined;
    };

    const target = (await embed("query", [query]))?.[0];
    const afterQuery = await changed();
    if (afterQuery) return afterQuery;
    if (!target) return result("lexical", candidates, "local_unavailable");
    const documents = new Map<string, Candidates[number]>();
    for (const hit of candidates) {
      const key = fingerprint(hit.text);
      if (!documents.has(key)) documents.set(key, hit);
      if (documents.size === VECTOR_WINDOW) break;
    }
    const window = [...documents.values()];
    const vectors = await embed("document", window.map(hit => hit.text));
    const afterDocuments = await changed();
    if (afterDocuments) return afterDocuments;
    if (!vectors || vectors.length !== window.length || describe()?.id !== space.id) {
      return result("lexical", candidates, "local_unavailable");
    }
    try {
      const scores = vectors.map(vector => cosine(target, vector));
      scores.forEach((score, i) => {
        if (score >= 0.55) window[i]!.similarity = score;
      });
    } catch {
      return result("lexical", candidates, "local_unavailable");
    }
    return result("hybrid", candidates);
  }
}
