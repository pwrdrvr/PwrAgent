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

export type ThreadContentSearchRequest = {
  query: string;
  candidates: ThreadSearchResult[] | (() => ThreadSearchResult[]);
  limit: number;
  signal?: AbortSignal;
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
      backend, threadId, limit, preserveAutomaticArchive: true,
      searchOrigin: searchOrigin ?? { caller: "thread-search" },
    });
}

export class ProviderTranscriptThreadSearchAdapter {
  constructor(private readonly readThread: ThreadTranscriptReader) {}

  async searchContent(
    request: ThreadContentSearchRequest,
  ): Promise<ThreadContentSearchResponse> {
    const alternatives = tokenizeAlternatives(request.query);
    if (alternatives.length === 0) {
      return { results: [], unavailableScopes: [], candidateCount: 0, readsByBackend: {} };
    }

    const results: ThreadSearchResult[] = [];
    const unavailableScopes: ThreadSearchUnavailableScope[] = [];
    const candidates = (typeof request.candidates === "function" ? request.candidates() : request.candidates)
      .slice(0, MAX_TRANSCRIPT_CANDIDATES);
    const readsByBackend: ThreadContentSearchResponse["readsByBackend"] = {};

    for (const candidate of candidates) {
      request.signal?.throwIfAborted();
      if (results.length >= request.limit) {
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
        const snippet = findTranscriptSnippet(response, alternatives);
        if (!snippet) {
          continue;
        }
        results.push({
          ...candidate,
          score: Math.max(candidate.score, 0) + 25,
          confidence: candidate.confidence === "high" ? "high" : "medium",
          matchReasons: [
            ...candidate.matchReasons,
            { kind: "provider_content_match", field: snippet.field, weight: 25 },
          ],
          snippets: [
            ...candidate.snippets,
            {
              scope: "provider_content",
              field: snippet.field,
              text: snippet.text,
              truncated: snippet.truncated,
              ...(snippet.turnId ? { turnId: snippet.turnId } : {}),
            },
          ],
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

    return { results, unavailableScopes, candidateCount: candidates.length, readsByBackend };
  }
}

const READ_THREAD_TOOL = /(?:^|[/.])read_thread$/i;
type TranscriptSearchTerm = string | RegExp;

function findTranscriptSnippet(
  response: AppServerReadThreadResponse,
  alternatives: TranscriptSearchTerm[][],
): { field: string; text: string; truncated?: boolean; turnId?: string } | undefined {
  for (const message of response.replay.messages) {
    const text = message.text.trim();
    const index = matchingTextOffset(text, alternatives);
    if (index >= 0) {
      return {
        field: `message:${message.role}`,
        // Plain messages carry no turn; recover it from the matching entry so
        // the desktop can deep-link the result to the turn's `data-turn-id`.
        turnId: turnIdForMessage(response, message.id),
        ...buildSnippet(text, index),
      };
    }
  }

  for (const entry of response.replay.entries) {
    if (entry.type !== "activity") {
      continue;
    }
    const texts = [
      entry.summary,
      ...entry.details.flatMap((detail) => [
        detail.label,
        detail.markdown,
        detail.command?.displayCommand,
        // A thread read's result is the other thread's transcript. Matching
        // it would list every thread that read a thread beside that thread.
        READ_THREAD_TOOL.test(detail.command?.rawCommand ?? "") ? undefined : detail.command?.output,
      ]),
    ].filter((value): value is string => Boolean(value?.trim()));
    for (const text of texts) {
      const index = matchingTextOffset(text, alternatives);
      if (index >= 0) {
        return {
          field: "activity",
          turnId: entry.turn?.id,
          ...buildSnippet(text, index),
        };
      }
    }
  }

  return undefined;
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

function tokenizeAlternatives(query: string): TranscriptSearchTerm[][] {
  const alternatives: TranscriptSearchTerm[][] = [];
  let remaining = 8;
  for (const alternative of threadSearchAlternatives(query.toLowerCase())) {
    const tokens = threadSearchTextTerms(alternative).flatMap((term) =>
      term.quoted ? [term.text] : term.text.match(/[\p{L}\p{N}_./:-]+/gu) ?? [],
    );
    const terms = [...new Set(tokens.filter((token) => token.length > 1 || /^[0-9]$/.test(token)))].slice(0, remaining);
    if (!terms.length) continue;
    // A single digit can name a prerequisite PR. Match the whole number so
    // a newer transcript mentioning #90 cannot fill the page for #9.
    alternatives.push(terms.map((term) => term.length === 1
      ? new RegExp(`(?<![0-9])${term}(?![0-9])`)
      : term));
    remaining -= terms.length;
    if (remaining === 0) break;
  }
  return alternatives;
}

function matchingTextOffset(text: string, alternatives: TranscriptSearchTerm[][]): number {
  const normalized = text.toLowerCase();
  const offset = (term: TranscriptSearchTerm) =>
    typeof term === "string" ? normalized.indexOf(term) : normalized.search(term);
  for (const terms of alternatives) {
    const index = offset(terms[0]!);
    if (index >= 0 && terms.every((term, position) => position === 0 || offset(term) >= 0)) return index;
  }
  return -1;
}

function buildSnippet(
  text: string,
  index: number,
): { text: string; truncated?: boolean } {
  const start = Math.max(0, index - 120);
  const end = Math.min(text.length, index + 220);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return {
    text: `${prefix}${text.slice(start, end).trim()}${suffix}`,
    truncated: start > 0 || end < text.length,
  };
}
