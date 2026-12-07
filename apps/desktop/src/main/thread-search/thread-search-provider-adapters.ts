import { threadSearchTextTerms } from "@pwragent/shared/thread-search-query";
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
  candidates: ThreadSearchResult[];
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
    const terms = tokenizeQuery(request.query);
    if (terms.length === 0 || request.candidates.length === 0) {
      return { results: [], unavailableScopes: [], candidateCount: 0, readsByBackend: {} };
    }

    const results: ThreadSearchResult[] = [];
    const unavailableScopes: ThreadSearchUnavailableScope[] = [];
    const candidates = request.candidates.slice(0, MAX_TRANSCRIPT_CANDIDATES);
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
        const snippet = findTranscriptSnippet(response, terms);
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

function findTranscriptSnippet(
  response: AppServerReadThreadResponse,
  terms: string[],
): { field: string; text: string; truncated?: boolean; turnId?: string } | undefined {
  for (const message of response.replay.messages) {
    const text = message.text.trim();
    if (text && textMatchesTerms(text, terms)) {
      return {
        field: `message:${message.role}`,
        // Plain messages carry no turn; recover it from the matching entry so
        // the desktop can deep-link the result to the turn's `data-turn-id`.
        turnId: turnIdForMessage(response, message.id),
        ...buildSnippet(text, terms[0] ?? ""),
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
      if (textMatchesTerms(text, terms)) {
        return {
          field: "activity",
          turnId: entry.turn?.id,
          ...buildSnippet(text, terms[0] ?? ""),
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

function tokenizeQuery(query: string): string[] {
  const tokens = threadSearchTextTerms(query.toLowerCase()).flatMap((term) =>
    term.quoted ? [term.text] : term.text.match(/[\p{L}\p{N}_./:-]+/gu) ?? [],
  );
  return [...new Set(tokens.filter((token) => token.length > 1))].slice(0, 8);
}

function textMatchesTerms(text: string, terms: string[]): boolean {
  const normalized = text.toLowerCase();
  return terms.every((term) => normalized.includes(term));
}

function buildSnippet(
  text: string,
  firstTerm: string,
): { text: string; truncated?: boolean } {
  const normalized = text.toLowerCase();
  const index = firstTerm ? normalized.indexOf(firstTerm) : -1;
  const start = Math.max(0, index - 120);
  const end = Math.min(text.length, (index >= 0 ? index : 0) + 220);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return {
    text: `${prefix}${text.slice(start, end).trim()}${suffix}`,
    truncated: start > 0 || end < text.length,
  };
}
