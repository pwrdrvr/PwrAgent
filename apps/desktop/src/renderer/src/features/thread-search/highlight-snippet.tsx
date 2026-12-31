import type { ReactNode } from "react";
import { threadSearchTextTerms } from "@pwragent/shared/thread-search-query";

/**
 * Wrap each query token where it appears in a snippet so the matched text
 * reads as a tangerine highlight instead of a flat gray run. React owns the
 * escaping; we only split on literal, regex-escaped tokens.
 */
export function highlightSnippet(text: string, query: string): ReactNode[] {
  const tokens = Array.from(
    new Set(
      threadSearchTextTerms(query)
        .map((term) => term.text.toLowerCase())
        .filter((token) => token.length >= 2),
    ),
  ).sort((a, b) => b.length - a.length);
  if (tokens.length === 0) {
    return [text];
  }
  const escaped = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const splitter = new RegExp(`(${escaped.join("|")})`, "ig");
  const tokenSet = new Set(tokens);
  return text
    .split(splitter)
    .filter((part) => part.length > 0)
    .map((part, index) =>
      tokenSet.has(part.toLowerCase()) ? (
        <mark key={index} className="thread-search-result__mark">
          {part}
        </mark>
      ) : (
        <span key={index}>{part}</span>
      ),
    );
}
