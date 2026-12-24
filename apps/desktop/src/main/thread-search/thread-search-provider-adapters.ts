import { threadSearchAlternatives, threadSearchTextTerms } from "@pwragent/shared/thread-search-query";
import { awaitThreadSearchRead } from "./thread-search-cancellation";
import type {
  AppServerBackendKind,
  AppServerReadThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ThreadSearchResult,
  ThreadSearchUnavailableScope,
} from "@pwragent/shared/contracts/thread-search";
import type { RegistryReadThreadRequest, RegistryThreadSearchOrigin } from "../app-server/registry-host-ports";

const DEFAULT_TRANSCRIPT_READ_LIMIT = 80;
const MAX_TRANSCRIPT_CANDIDATES = 50;

const SURFACE_BONUS = {
  message: 20,
  activity: 10,
  command_output: 0,
} as const;

const FIDELITY_EXACT_PHRASE = 60;
const TOP_TIER_MESSAGE_SCORE = FIDELITY_EXACT_PHRASE + SURFACE_BONUS.message;
const MAX_ACTIVITY_SCORE = FIDELITY_EXACT_PHRASE + SURFACE_BONUS.activity;
const MAX_COMMAND_OUTPUT_SCORE = FIDELITY_EXACT_PHRASE + SURFACE_BONUS.command_output;

type TranscriptSurface = keyof typeof SURFACE_BONUS;

export type ThreadContentSearchRequest = {
  query: string;
  candidates: ThreadSearchResult[] | (() => ThreadSearchResult[]);
  limit: number;
  signal?: AbortSignal;
  collectMessage?: (candidate: ThreadSearchResult, field: string, text: string, turnId?: string) => void;
  searchOrigin?: RegistryThreadSearchOrigin;
};

export type ThreadContentSearchResponse = {
  results: ThreadSearchResult[];
  unavailableScopes: ThreadSearchUnavailableScope[];
  candidateCount: number;
  readsByBackend: Partial<Record<AppServerBackendKind, number>>;
};

export type ThreadTranscriptReader = (request: {
  backend: AppServerBackendKind;
  threadId: string;
  limit: number;
  searchOrigin?: RegistryThreadSearchOrigin;
}) => Promise<AppServerReadThreadResponse>;

/**
 * Reads each candidate's transcript through the registry. Scanning a thread
 * for a match is not use of it, so the read leaves a pending automatic
 * archive in place; opening a result is an ordinary read and cancels it.
 */
export function registryTranscriptReader(
  readThread: (request: RegistryReadThreadRequest) => Promise<AppServerReadThreadResponse>,
): ThreadTranscriptReader {
  return async ({ backend, threadId, limit, searchOrigin }) =>
    await readThread({
      backend, threadId, limit, allowProviderWake: false, preserveAutomaticArchive: true,
      searchOrigin: searchOrigin ?? { caller: "thread-search" },
    });
}

export class ProviderTranscriptThreadSearchAdapter {
  constructor(private readonly readThread: ThreadTranscriptReader) {}

  async searchContent(
    request: ThreadContentSearchRequest,
  ): Promise<ThreadContentSearchResponse> {
    const alternatives = parseTranscriptAlternatives(request.query);
    if (alternatives.length === 0 && !request.collectMessage) {
      return { results: [], unavailableScopes: [], candidateCount: 0, readsByBackend: {} };
    }

    const matched: ThreadSearchResult[] = [];
    const unavailableScopes: ThreadSearchUnavailableScope[] = [];
    const candidates = (typeof request.candidates === "function" ? request.candidates() : request.candidates)
      .slice(0, MAX_TRANSCRIPT_CANDIDATES);
    const suffixBestBounds = buildSuffixBestBounds(candidates);
    const readsByBackend: ThreadContentSearchResponse["readsByBackend"] = {};

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      request.signal?.throwIfAborted();
      if (!request.collectMessage && canStopScanningCandidates(matched, request.limit, suffixBestBounds[index]!)) {
        break;
      }
      try {
        const response = await awaitThreadSearchRead(() => {
          readsByBackend[candidate.backend] = (readsByBackend[candidate.backend] ?? 0) + 1;
          return this.readThread({
            backend: candidate.backend,
            threadId: candidate.threadId,
            limit: DEFAULT_TRANSCRIPT_READ_LIMIT,
            ...(request.searchOrigin ? { searchOrigin: request.searchOrigin } : {}),
          });
        }, request.signal);
        request.signal?.throwIfAborted();
        // Reuse the bounded lexical read. Never embed tools, commands or activity.
        if (request.collectMessage && response.backend === candidate.backend && response.threadId === candidate.threadId) {
          for (const message of response.replay.messages.slice(-2)) {
            if (message.role === "user" || message.role === "assistant") {
              request.collectMessage(candidate, `message:${message.role}`, message.text, turnIdForMessage(response, message.id));
            }
          }
        }
        if (!alternatives.length) continue;
        const match = findBestTranscriptMatch(response, alternatives);
        if (!match) {
          continue;
        }
        const combinedScore = combineMetadataAndContentScore(candidate.score, match.score);
        const contentConfidence = confidenceForTranscriptMatch(match);
        const contentReason = {
          kind: "provider_content_match" as const,
          field: match.field,
          weight: Math.round(match.score),
        };
        const contentSnippet = {
          scope: "provider_content" as const,
          field: match.field,
          text: match.text,
          truncated: match.truncated,
          ...(match.turnId ? { turnId: match.turnId } : {}),
        };
        const hasExactMetadata = candidate.score > 0;
        const matchReasons = hasExactMetadata
          ? [...candidate.matchReasons, contentReason]
          : [contentReason, ...candidate.matchReasons];
        const snippets = hasExactMetadata
          ? [...candidate.snippets, contentSnippet]
          : [contentSnippet, ...candidate.snippets];
        matched.push({
          ...candidate,
          score: combinedScore,
          confidence: higherConfidence(
            hasExactMetadata ? candidate.confidence : "low",
            contentConfidence,
          ),
          matchReasons,
          snippets,
        });
      } catch (error) {
        request.signal?.throwIfAborted();
        unavailableScopes.push({
          scope: "provider_content",
          backend: candidate.backend,
          reason: "error",
          message:
            error instanceof Error
              ? error.message
              : "Provider transcript search failed.",
        });
      }
    }

    const results = matched
      .sort(compareSearchResults)
      .slice(0, request.limit);

    return { results, unavailableScopes, candidateCount: candidates.length, readsByBackend };
  }
}

type OptimisticSearchBound = Pick<
  ThreadSearchResult,
  "score" | "updatedAt" | "createdAt" | "identityKey"
>;

function buildSuffixBestBounds(
  candidates: readonly ThreadSearchResult[],
): OptimisticSearchBound[] {
  const bounds = new Array<OptimisticSearchBound>(candidates.length);
  let best: OptimisticSearchBound | undefined;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index]!;
    const optimistic: OptimisticSearchBound = {
      score: combineMetadataAndContentScore(candidate.score, TOP_TIER_MESSAGE_SCORE),
      updatedAt: candidate.updatedAt,
      createdAt: candidate.createdAt,
      identityKey: candidate.identityKey,
    };
    if (!best || compareSearchResults(optimistic, best) < 0) {
      best = optimistic;
    }
    bounds[index] = best;
  }
  return bounds;
}

function canStopScanningCandidates(
  matched: readonly ThreadSearchResult[],
  limit: number,
  bestRemaining: OptimisticSearchBound,
): boolean {
  if (limit <= 0) return true;
  if (matched.length < limit) return false;
  let unbeatable = 0;
  for (const entry of matched) {
    if (compareSearchResults(entry, bestRemaining) < 0) {
      unbeatable += 1;
      if (unbeatable >= limit) return true;
    }
  }
  return false;
}

function combineMetadataAndContentScore(metadataScore: number, contentScore: number): number {
  const exactMeta = Math.max(metadataScore, 0);
  if (exactMeta === 0) return contentScore;
  return Math.max(exactMeta, contentScore) + Math.min(exactMeta, contentScore) * 0.25;
}

function confidenceForTranscriptMatch(
  match: Pick<TranscriptMatch, "surface" | "exactPhrase" | "fidelity">,
): ThreadSearchResult["confidence"] {
  if (match.surface === "message" && match.exactPhrase) return "high";
  if (match.fidelity >= 26) return "medium";
  return "low";
}

function higherConfidence(
  left: ThreadSearchResult["confidence"],
  right: ThreadSearchResult["confidence"],
): ThreadSearchResult["confidence"] {
  if (left === "high" || right === "high") return "high";
  if (left === "medium" || right === "medium") return "medium";
  return "low";
}

function resultTimestamp(result: Pick<ThreadSearchResult, "updatedAt" | "createdAt">): number {
  return result.updatedAt ?? result.createdAt ?? 0;
}

function compareSearchResults(
  left: OptimisticSearchBound,
  right: OptimisticSearchBound,
): number {
  return (
    right.score - left.score
    || resultTimestamp(right) - resultTimestamp(left)
    || left.identityKey.localeCompare(right.identityKey)
  );
}

const READ_THREAD_TOOL = /(?:^|[/.])read_thread$/i;

type TranscriptTerm =
  | { kind: "quoted"; literal: string }
  | { kind: "hash"; literal: string; bare: string; isNumeric: boolean }
  | { kind: "numeric"; bare: string }
  | { kind: "word"; bare: string };

type TranscriptAlternative = {
  phrase?: string;
  terms: TranscriptTerm[];
};

type TermHit = {
  pos: number;
  end: number;
  exact: boolean;
};

type TextMatchScore = {
  score: number;
  fidelity: number;
  exactPhrase: boolean;
  start: number;
  end: number;
};

type TranscriptMatch = {
  field: string;
  surface: TranscriptSurface;
  score: number;
  fidelity: number;
  exactPhrase: boolean;
  text: string;
  truncated?: boolean;
  turnId?: string;
};

function findBestTranscriptMatch(
  response: AppServerReadThreadResponse,
  alternatives: readonly TranscriptAlternative[],
): TranscriptMatch | undefined {
  let best:
    | (TextMatchScore & {
        surface: TranscriptSurface;
        field: string;
        rawText: string;
        messageId?: string;
        turnId?: string;
      })
    | undefined;

  const consider = (
    rawText: string | undefined,
    surface: TranscriptSurface,
    field: string,
    locator: { messageId?: string; turnId?: string },
  ): void => {
    const trimmed = rawText?.trim();
    if (!trimmed) return;
    const scored = scoreTextAgainstAlternatives(trimmed, alternatives, surface);
    if (!scored) return;
    if (!best || scored.score > best.score) {
      best = { ...scored, surface, field, rawText: trimmed, ...locator };
    }
  };

  // 1. Scan conversation messages first (highest surface bonus).
  for (const message of response.replay.messages) {
    consider(message.text, "message", `message:${message.role}`, { messageId: message.id });
    if (best && best.score >= TOP_TIER_MESSAGE_SCORE) {
      break;
    }
  }

  // If messages already outscore any possible activity or command-output match,
  // skip scanning tool activities and raw command outputs entirely.
  if (!best || best.score < MAX_ACTIVITY_SCORE) {
    // 2. Scan structured activity metadata (summaries, labels, markdown, commands).
    for (const entry of response.replay.entries) {
      if (entry.type !== "activity") continue;
      consider(entry.summary, "activity", "activity", { turnId: entry.turn?.id });
      for (const detail of entry.details) {
        consider(detail.label, "activity", "activity", { turnId: entry.turn?.id });
        consider(detail.markdown, "activity", "activity", { turnId: entry.turn?.id });
        consider(detail.command?.displayCommand, "activity", "activity", { turnId: entry.turn?.id });
      }
      if (best && best.score >= MAX_ACTIVITY_SCORE) {
        break;
      }
    }
  }

  // 3. Only scan raw command outputs if a command-output match could still beat `best`.
  if (!best || best.score < MAX_COMMAND_OUTPUT_SCORE) {
    for (const entry of response.replay.entries) {
      if (entry.type !== "activity") continue;
      for (const detail of entry.details) {
        // A thread read's result is the other thread's transcript. Matching
        // it would list every thread that read a thread beside that thread.
        if (READ_THREAD_TOOL.test(detail.command?.rawCommand ?? "")) continue;
        consider(detail.command?.output, "command_output", "activity", { turnId: entry.turn?.id });
        if (best && best.score >= MAX_COMMAND_OUTPUT_SCORE) {
          break;
        }
      }
      if (best && best.score >= MAX_COMMAND_OUTPUT_SCORE) {
        break;
      }
    }
  }

  if (!best) return undefined;

  const turnId = best.turnId ?? (best.messageId ? turnIdForMessage(response, best.messageId) : undefined);
  return {
    field: best.field,
    surface: best.surface,
    score: best.score,
    fidelity: best.fidelity,
    exactPhrase: best.exactPhrase,
    ...(turnId ? { turnId } : {}),
    ...buildSnippet(best.rawText, best.start, best.end),
  };
}

function turnIdForMessage(
  response: AppServerReadThreadResponse,
  messageId: string,
): string | undefined {
  for (const entry of response.replay.entries) {
    if (entry.type === "message" && entry.id === messageId) {
      return entry.turn?.id;
    }
  }
  return undefined;
}

function parseTranscriptAlternatives(query: string): TranscriptAlternative[] {
  const alternatives: TranscriptAlternative[] = [];
  let remaining = 8;
  for (const alternative of threadSearchAlternatives(query.toLowerCase())) {
    const rawTerms = threadSearchTextTerms(alternative);
    const seen = new Set<string>();
    const terms: TranscriptTerm[] = [];

    for (const rawTerm of rawTerms) {
      if (rawTerm.quoted) {
        if (!rawTerm.text) continue;
        const key = `quoted:${rawTerm.text}`;
        if (!seen.has(key) && terms.length < remaining) {
          seen.add(key);
          terms.push({ kind: "quoted", literal: rawTerm.text });
        }
        continue;
      }
      const tokens = rawTerm.text.match(/#[\p{L}\p{N}_.-]+|[\p{L}\p{N}_./:-]+/gu) ?? [];
      for (const token of tokens) {
        const isHash = token.startsWith("#");
        const bare = isHash ? token.slice(1) : token;
        if (!/[\p{L}\p{N}]/u.test(bare)) continue;
        if (bare.length <= 1 && !/^[0-9]$/.test(bare)) continue;
        const term: TranscriptTerm = isHash
          ? { kind: "hash", literal: token, bare, isNumeric: /^\d+$/.test(bare) }
          : /^\d+$/.test(bare)
            ? { kind: "numeric", bare }
            : { kind: "word", bare };
        const key = `${term.kind}:${term.kind === "hash" ? term.literal : term.bare}`;
        if (!seen.has(key) && terms.length < remaining) {
          seen.add(key);
          terms.push(term);
        }
      }
    }

    if (!terms.length) continue;
    // Derive the exact literal phrase from the original raw terms so dropped
    // single-letter words or punctuation (e.g. `fix a bug`, `foo & bar`) keep
    // exact query matches ahead of shorter variants like `fix bug`.
    const phrase = rawTerms.map((term) => term.text).join(" ").trim() || undefined;
    alternatives.push({
      phrase,
      terms,
    });
    remaining -= terms.length;
    if (remaining === 0) break;
  }
  return alternatives;
}

function isAlphaNumChar(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  if (code < 128) {
    return (code >= 48 && code <= 57)
      || (code >= 65 && code <= 90)
      || (code >= 97 && code <= 122);
  }
  return /[\p{L}\p{N}]/u.test(text[index]!);
}

function isLineNumberPrefix(text: string, pos: number, length: number): boolean {
  const after = pos + length;
  if (text.charCodeAt(after) !== 58 /* ':' */) return false;
  const afterColon = text.charCodeAt(after + 1);
  if (
    after + 1 < text.length
    && afterColon !== 32
    && afterColon !== 9
    && afterColon !== 10
    && afterColon !== 13
  ) {
    return false;
  }
  if (pos === 0) return true;
  const before = text.charCodeAt(pos - 1);
  return (
    before === 10
    || before === 13
    || before === 32
    || before === 9
    || before === 123
    || before === 125
    || before === 59
  );
}

function findExactPhraseHit(
  normalized: string,
  phrase: string,
  quoted: boolean,
): { start: number; end: number } | undefined {
  if (!phrase) return undefined;
  const needLeft = !quoted && isAlphaNumChar(phrase, 0);
  const needRight = !quoted && isAlphaNumChar(phrase, phrase.length - 1);
  let from = 0;
  while (from <= normalized.length - phrase.length) {
    const pos = normalized.indexOf(phrase, from);
    if (pos < 0) break;
    const leftOk = !needLeft || !isAlphaNumChar(normalized, pos - 1);
    const rightOk = !needRight || !isAlphaNumChar(normalized, pos + phrase.length);
    if (leftOk && rightOk) {
      return { start: pos, end: pos + phrase.length };
    }
    from = pos + 1;
  }
  return undefined;
}

function collectTermHits(
  normalized: string,
  term: TranscriptTerm,
  surface: TranscriptSurface,
  maxExactHits = Number.POSITIVE_INFINITY,
): TermHit[] {
  const hits: TermHit[] = [];
  let exactHits = 0;
  if (term.kind === "quoted") {
    let from = 0;
    while (from <= normalized.length - term.literal.length) {
      const pos = normalized.indexOf(term.literal, from);
      if (pos < 0) break;
      hits.push({ pos, end: pos + term.literal.length, exact: true });
      exactHits += 1;
      if (exactHits >= maxExactHits) break;
      from = pos + 1;
    }
    return hits;
  }

  if (term.kind === "hash") {
    // Raw command output is full of line numbers (e.g. `889: code`). When the
    // query explicitly asked for `#889`, require literal `#889` in command output.
    if (surface === "command_output") {
      let from = 0;
      while (from <= normalized.length - term.literal.length) {
        const pos = normalized.indexOf(term.literal, from);
        if (pos < 0) break;
        if (!isAlphaNumChar(normalized, pos + term.literal.length)) {
          hits.push({ pos, end: pos + term.literal.length, exact: true });
          exactHits += 1;
          if (exactHits >= maxExactHits) break;
        }
        from = pos + 1;
      }
      return hits;
    }
    let from = 0;
    while (from <= normalized.length - term.bare.length) {
      const pos = normalized.indexOf(term.bare, from);
      if (pos < 0) break;
      const rightOk = !isAlphaNumChar(normalized, pos + term.bare.length);
      if (rightOk) {
        if (pos > 0 && normalized.charCodeAt(pos - 1) === 35 /* '#' */) {
          hits.push({ pos: pos - 1, end: pos + term.bare.length, exact: true });
          exactHits += 1;
          if (exactHits >= maxExactHits) break;
        } else if (
          !isAlphaNumChar(normalized, pos - 1)
          && !(surface === "activity" && term.isNumeric && isLineNumberPrefix(normalized, pos, term.bare.length))
        ) {
          hits.push({ pos, end: pos + term.bare.length, exact: false });
        }
      }
      from = pos + 1;
    }
    return hits;
  }

  if (term.kind === "numeric") {
    let from = 0;
    while (from <= normalized.length - term.bare.length) {
      const pos = normalized.indexOf(term.bare, from);
      if (pos < 0) break;
      if (
        !isAlphaNumChar(normalized, pos - 1)
        && !isAlphaNumChar(normalized, pos + term.bare.length)
      ) {
        const exact = !(surface === "command_output" && isLineNumberPrefix(normalized, pos, term.bare.length));
        hits.push({ pos, end: pos + term.bare.length, exact });
        if (exact) {
          exactHits += 1;
          if (exactHits >= maxExactHits) break;
        }
      }
      from = pos + 1;
    }
    return hits;
  }

  // Word or identifier term: require word-start boundary (matching FTS5 prefix semantics),
  // distinguishing exact whole-word hits from prefix-only hits (e.g. `issue` vs `issued`).
  let from = 0;
  while (from <= normalized.length - term.bare.length) {
    const pos = normalized.indexOf(term.bare, from);
    if (pos < 0) break;
    if (!isAlphaNumChar(normalized, pos - 1)) {
      const exact = !isAlphaNumChar(normalized, pos + term.bare.length);
      hits.push({
        pos,
        end: pos + term.bare.length,
        exact,
      });
      if (exact) {
        exactHits += 1;
        if (exactHits >= maxExactHits) break;
      }
    }
    from = pos + 1;
  }
  return hits;
}

/**
 * Scores a single text block against parsed query alternatives in O(text.length) time.
 * Exported for deterministic scaling probes and property tests.
 */
export function scoreTranscriptTextForTest(
  text: string,
  query: string,
  surface: TranscriptSurface = "message",
): (TextMatchScore & { windowSteps: number }) | undefined {
  const alternatives = parseTranscriptAlternatives(query);
  if (alternatives.length === 0) return undefined;
  const counter = { windowSteps: 0 };
  const result = scoreTextAgainstAlternatives(text, alternatives, surface, counter);
  return result ? { ...result, windowSteps: counter.windowSteps } : undefined;
}

function scoreTextAgainstAlternatives(
  text: string,
  alternatives: readonly TranscriptAlternative[],
  surface: TranscriptSurface,
  counter?: { windowSteps: number },
): TextMatchScore | undefined {
  const normalized = text.toLowerCase();
  const surfaceBonus = SURFACE_BONUS[surface];
  let best: TextMatchScore | undefined;

  for (const alternative of alternatives) {
    const scored = scoreTextForAlternative(normalized, alternative, surface, surfaceBonus, counter);
    if (!scored) continue;
    if (!best || scored.score > best.score) {
      best = scored;
    }
  }
  return best;
}

function scoreTextForAlternative(
  normalized: string,
  alternative: TranscriptAlternative,
  surface: TranscriptSurface,
  surfaceBonus: number,
  counter?: { windowSteps: number },
): TextMatchScore | undefined {
  const { terms, phrase } = alternative;

  // Fast path: single-term alternative (no multi-term window needed).
  if (terms.length === 1) {
    const term = terms[0]!;
    const hits = collectTermHits(normalized, term, surface, 1);
    if (hits.length === 0) return undefined;
    const firstExact = hits.find((hit) => hit.exact);
    if (firstExact) {
      return {
        score: FIDELITY_EXACT_PHRASE + surfaceBonus,
        fidelity: FIDELITY_EXACT_PHRASE,
        exactPhrase: true,
        start: firstExact.pos,
        end: firstExact.end,
      };
    }
    const first = hits[0]!;
    const isCommandLineNumber =
      surface === "command_output"
      && term.kind === "numeric"
      && isLineNumberPrefix(normalized, first.pos, first.end - first.pos);
    const fidelity = isCommandLineNumber ? 6 : 16;
    return {
      score: fidelity + surfaceBonus,
      fidelity,
      exactPhrase: false,
      start: first.pos,
      end: first.end,
    };
  }

  // Multi-term fast path: exact contiguous literal phrase (e.g. `issue #889`, `branch drift`).
  if (phrase) {
    const allQuoted = terms.every((term) => term.kind === "quoted");
    const exactPhrase = findExactPhraseHit(normalized, phrase, allQuoted);
    if (exactPhrase) {
      return {
        score: FIDELITY_EXACT_PHRASE + surfaceBonus,
        fidelity: FIDELITY_EXACT_PHRASE,
        exactPhrase: true,
        start: exactPhrase.start,
        end: exactPhrase.end,
      };
    }
  }

  // Multi-term linear k-pointer minimum-window scan across sorted hit lists.
  const lists = terms.map((term) => collectTermHits(normalized, term, surface));
  if (lists.some((list) => list.length === 0)) return undefined;

  // Every `allExact` window strictly outscores every non-exact window (`> 26`
  // vs `<= 20`). When every term has at least one exact hit, scan only the
  // exact hits so an earlier non-exact hit cannot hide a later exact hit.
  const exactLists = lists.map((list) => list.filter((hit) => hit.exact));
  const scanLists = exactLists.every((list) => list.length > 0) ? exactLists : lists;

  const k = scanLists.length;
  const ptrs = new Array<number>(k).fill(0);
  let bestFidelity = -1;
  let bestSpan = Number.POSITIVE_INFINITY;
  let bestStart = 0;
  let bestEnd = 0;

  while (true) {
    if (counter) counter.windowSteps += 1;
    let minTerm = 0;
    let minPos = Number.POSITIVE_INFINITY;
    let maxEnd = -1;
    let allExact = true;
    let inOrder = true;
    let prevPos = -1;

    for (let t = 0; t < k; t += 1) {
      const hit = scanLists[t]![ptrs[t]!]!;
      if (hit.pos < minPos) {
        minPos = hit.pos;
        minTerm = t;
      }
      if (hit.end > maxEnd) maxEnd = hit.end;
      if (!hit.exact) allExact = false;
      if (hit.pos < prevPos) inOrder = false;
      prevPos = hit.pos;
    }

    const span = maxEnd - minPos;
    const fidelity = computeWindowFidelity(allExact, inOrder, span);
    if (
      fidelity > bestFidelity
      || (fidelity === bestFidelity && span < bestSpan)
    ) {
      bestFidelity = fidelity;
      bestSpan = span;
      bestStart = minPos;
      bestEnd = maxEnd;
    }

    ptrs[minTerm]! += 1;
    if (ptrs[minTerm]! >= scanLists[minTerm]!.length) break;
  }

  return {
    score: bestFidelity + surfaceBonus,
    fidelity: bestFidelity,
    exactPhrase: false,
    start: bestStart,
    end: bestEnd,
  };
}

function computeWindowFidelity(allExact: boolean, inOrder: boolean, span: number): number {
  if (allExact) {
    if (span <= 80) return inOrder ? 48 : 44;
    if (span <= 240) return inOrder ? 40 : 36;
    return 26 + 8 / (1 + span / 500);
  }
  if (span <= 80) return inOrder ? 20 : 16;
  if (span <= 240) return 12;
  return 4 + 6 / (1 + span / 500);
}

function buildSnippet(
  text: string,
  matchStart: number,
  matchEnd: number,
): { text: string; truncated?: boolean } {
  const windowLength = 340;
  const span = Math.max(0, matchEnd - matchStart);
  const start = span <= windowLength - 60
    ? Math.max(0, Math.floor((matchStart + matchEnd - windowLength) / 2))
    : Math.max(0, matchStart - 120);
  const end = Math.min(text.length, start + windowLength);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return {
    text: `${prefix}${text.slice(start, end).trim()}${suffix}`,
    truncated: start > 0 || end < text.length,
  };
}
