import type { AppServerBackendKind } from "./normalized-app-server";

export const PROJECT_SEARCH_TOOL = "project_search";

export const PROJECT_SEARCH_LIMITS = {
  maxQueryChars: 400,
  defaultResults: 10,
  maxResults: 30,
} as const;

/**
 * Names what to search. The owner maps it to a directory, so a caller never
 * supplies a filesystem path that has not already been linked to PwrAgent.
 */
export type ProjectSearchScope =
  | { kind: "project"; directoryKey: string }
  | { kind: "thread"; backend: AppServerBackendKind; threadId: string };

export type ProjectSearchRequest = {
  scope: ProjectSearchScope;
  query: string;
  limit?: number;
  /** False skips the local embedding model. */
  semantic?: boolean;
};

/** Why a result was returned, and where each ranking put it (ranks start at 1). */
export type ProjectSearchScore = {
  /** Reciprocal rank fusion of the lexical and vector ranks. Comparable within one response. */
  fused: number;
  /** A declaration whose name is an identifier in the query. Always listed first. */
  exactSymbol?: true;
  lexical?: { rank: number; score: number; terms: string[] };
  vector?: { rank: number; similarity: number };
};

export type ProjectSearchMatch = {
  /** Relative to `root`, with forward slashes. */
  path: string;
  /** Inclusive, starting at 1. */
  startLine: number;
  endLine: number;
  /** First 12 hex digits of the SHA-256 of the file these lines were read from. */
  revision: string;
  symbol?: { name: string; kind: string };
  /** Source lines copied from inside the cited range. */
  excerpt: { startLine: number; endLine: number; text: string; truncated: boolean };
  score: ProjectSearchScore;
  /** Other places with the same text, folded into this result. */
  alsoIn?: { path: string; startLine: number; endLine: number }[];
};

export type ProjectSearchSemanticStatus =
  | {
    status: "used";
    model: string;
    spaceId: string;
    /** Passages compared with the query. */
    passages: number;
    /** False when the project holds more text than one search compares by meaning. */
    complete: boolean;
  }
  | {
    status: "off" | "unavailable";
    reason: "not_requested" | "not_configured" | "hosted_provider" | "failed";
    message: string;
  };

export type ProjectSearchResponse = {
  root: string;
  query: string;
  matches: ProjectSearchMatch[];
  /** More candidates ranked than were returned. */
  truncated: boolean;
  semantic: ProjectSearchSemanticStatus;
  /** Fewer scanned than eligible files means a very large project was searched in part. */
  coverage: { eligibleFiles: number; scannedFiles: number; matchingFiles: number };
  tookMs: number;
};
