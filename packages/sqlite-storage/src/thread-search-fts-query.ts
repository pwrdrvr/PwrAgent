import { threadSearchAlternatives, threadSearchTextTerms } from "@pwragent/shared/thread-search-query";

const MAX_FTS_TOKENS = 12;
const MAX_TYPO_TERMS = 2;
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const FTS_TOKEN_CHARS = ["-", "_", ".", "/", ":"] as const;

type FtsTerm = { expression: string; word?: string };

function numericFtsExpression(word: string): string {
  // thread_search_fts uses `tokenchars '-_./:'`, so `#889:`, `#889.`,
  // `#889-followup`, and `12345678-abcd-...` are indexed as tokens starting
  // with the digits plus a tokenchar. Match exact whole numbers and
  // tokenchar-delimited continuations without prefix-matching longer numbers
  // like `#90` or `#8890`.
  return `("${word}" OR ${FTS_TOKEN_CHARS.map((ch) => `"${word}${ch}"*`).join(" OR ")})`;
}

function buildFtsTerms(raw: string | undefined): FtsTerm[] {
  const tokens = threadSearchTextTerms(raw ?? "").flatMap((term): FtsTerm[] => {
    const words = term.text.match(/[\p{L}\p{N}_./:-]+/gu) ?? [];
    return term.quoted
      ? words.length ? [{ expression: `"${words.join(" ")}"` }] : []
      : words.map((word) => ({
          expression: /^\d+$/.test(word) ? numericFtsExpression(word) : `"${word}"*`,
          word,
        }));
  });
  return [...new Map(tokens.map((token) => [token.expression, token])).values()].slice(0, MAX_FTS_TOKENS);
}

function joinFtsConjunction(expressions: readonly string[]): string {
  // FTS5 implicit space-AND rejects a parenthesized subexpression such as
  // `"issue"* ("889" OR ...)`. Use explicit `AND` whenever a clause contains
  // a grouped expression, while keeping plain terms space-separated.
  const separator = expressions.some((expression) => expression.startsWith("(")) ? " AND " : " ";
  return expressions.join(separator);
}

export function buildThreadSearchFtsQuery(raw: string | undefined): string | null {
  const alternatives = threadSearchAlternatives(raw ?? "");
  if (alternatives.length <= 1) {
    return joinFtsConjunction(buildFtsTerms(alternatives[0]).map((term) => term.expression)) || null;
  }
  const expressions: string[] = [];
  let remaining = MAX_FTS_TOKENS;
  for (const alternative of alternatives) {
    const terms = buildFtsTerms(alternative).slice(0, remaining);
    if (!terms.length) continue;
    expressions.push(`(${joinFtsConjunction(terms.map((term) => term.expression))})`);
    remaining -= terms.length;
    if (remaining === 0) break;
  }
  return expressions.join(" OR ") || null;
}

export function buildPartialThreadSearchFtsQuery(raw: string | undefined): string | undefined {
  const alternatives = threadSearchAlternatives(raw ?? "");
  // Explicit alternatives are whole clauses. Relaxing them would admit a
  // fragment that satisfies none of the clauses the caller supplied.
  if (alternatives.length > 1) return undefined;
  const terms = buildFtsTerms(alternatives[0]);
  const bare = terms.filter((term) => term.word !== undefined);
  const phrases = terms.filter((term) => term.word === undefined);
  if (bare.length === 0 || terms.length < 2) return undefined;

  // Every explicit phrase stays mandatory. With any phrases present, a
  // phrase alone is still evidence for a partial match.
  const relaxed = phrases.length > 0
    ? joinFtsConjunction(phrases.map((term) => term.expression))
    : `(${bare.map((term) => term.expression).join(" OR ")})`;
  return `${relaxed} NOT (${joinFtsConjunction(terms.map((term) => term.expression))})`;
}

function oneEditSpellings(word: string): string[] {
  const spellings = new Set<string>();
  for (let index = 0; index <= word.length; index++) {
    const prefix = word.slice(0, index);
    const suffix = word.slice(index);
    for (const letter of LETTERS) spellings.add(prefix + letter + suffix);
    if (index === word.length) break;
    const after = suffix.slice(1);
    spellings.add(prefix + after);
    for (const letter of LETTERS) spellings.add(prefix + letter + after);
    if (after) spellings.add(prefix + after[0] + suffix[0] + after.slice(1));
  }
  spellings.delete(word);
  return [...spellings];
}

export function buildTypoThreadSearchFtsQuery(raw: string | undefined): string | undefined {
  const alternatives = threadSearchAlternatives(raw ?? "");
  if (alternatives.length > 1) return undefined;
  const terms = buildFtsTerms(alternatives[0]);
  // Keep index work bounded. Exact variants are only useful for words long
  // enough that a single edit is discriminating. Paths, IDs, and explicit
  // phrases retain their literal behavior.
  const variants = terms
    .flatMap((term, index) => term.word && /^[a-z]{5,16}$/i.test(term.word)
      ? [{ word: term.word.toLowerCase(), index }]
      : [])
    .slice(0, MAX_TYPO_TERMS)
    .map(({ word, index }) => {
      const spellings = oneEditSpellings(word);
      const corrected = `(${spellings.map((spelling) => `"${spelling}"`).join(" OR ")})`;
      return `(${terms.map((term, at) => at === index ? corrected : term.expression).join(" AND ")})`;
    });

  return variants.length > 0 ? variants.join(" OR ") : undefined;
}
