import type {
  ProjectSearchMatch,
  ProjectSearchScore,
} from "@pwragent/shared/contracts/project-search";

/** Bounds on the work one search may do, whatever the size of the project. */
export const PROJECT_SEARCH_WORK = {
  terms: 6,
  symbols: 3,
  scanFiles: 30_000,
  files: 240,
  symbolFiles: 24,
  exactHits: 30,
  lexicalChunks: 60,
  passages: 128,
  vectorHits: 30,
  resultsPerFile: 3,
} as const;

const CHUNK_MAX_LINES = 48;
const CHUNK_MAX_CHARS = 2_400;
const EXCERPT_MAX_LINES = 14;
const EXCERPT_MAX_CHARS = 1_200;
const RRF_K = 60;
// Words the query and the source share are stronger evidence than similar
// meaning. Compared on the tuning labels in scripts/project-search-eval.json.
const VECTOR_WEIGHT = 0.5;

export type ProjectSearchQuery = {
  /** The query with whitespace collapsed. */
  text: string;
  /** Lowercase substrings to look for. */
  terms: string[];
  /** Case-sensitive identifiers whose declarations always rank first. */
  symbols: string[];
};

const STOP_WORDS = new Set(("a about after all also an and any are as at be been before but by can could did do does "
  + "for from get has have how i if in into is it its me my no not of on or our should so some that the their them then "
  + "there these they this to up us was we were what when where which while who why will with would you your").split(" "));

const IDENTIFIER_PATH = /^[\p{L}_$][\p{L}\p{N}_$]*(?:(?:\.|::|#)[\p{L}_$][\p{L}\p{N}_$]*)*$/u;
const FILE_NAME = /\.(?:[cm]?[jt]sx?|json|jsonc|md|mdx|txt|css|scss|html|py|go|rs|toml|ya?ml|sh|sql|swift|kt|java|rb|c|h|cc|cpp|hpp|cs|php|lua|xml|svg|png|pdf)$/iu;

function looksLikeCode(word: string): boolean {
  return /[_$#]|::|\.|\p{Ll}\p{Lu}|\p{Lu}{2,}\p{Ll}/u.test(word);
}

/** Drops an English inflection so that the shorter form still matches as a substring. */
function stem(word: string): string {
  if (word.length > 6 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 5 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 5 && word.endsWith("ies")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function parseProjectSearchQuery(raw: string): ProjectSearchQuery {
  // oxlint-disable-next-line no-control-regex -- control characters never reach a Git argument
  const text = raw.replace(/[\u0000-\u001f\u007f\s]+/gu, " ").trim();
  const words = text.split(" ")
    .map((word) => word.replace(/^[^\p{L}\p{N}_$]+|(?:\(\))?[^\p{L}\p{N}_$]*$/gu, ""))
    .filter(Boolean);
  const symbols = [...new Set(words.filter((word) => IDENTIFIER_PATH.test(word) && !FILE_NAME.test(word)
    && (words.length === 1 || looksLikeCode(word))))].slice(0, PROJECT_SEARCH_WORK.symbols);
  const pieces: { term: string; code: boolean }[] = [];
  for (const word of words) {
    const code = looksLikeCode(word);
    for (const piece of word.split(/[^\p{L}\p{N}_$-]+/u)) {
      if (piece) pieces.push({ term: code ? piece.toLowerCase() : stem(piece.toLowerCase()), code });
    }
  }
  const meaningful = pieces.filter(({ term, code }) => code || (term.length > 1 && !STOP_WORDS.has(term)));
  // Identifiers are the most selective terms. Among plain words, longer ones are.
  const terms = (meaningful.length ? meaningful : pieces)
    .toSorted((left, right) => Number(right.code) - Number(left.code) || right.term.length - left.term.length)
    .map(({ term }) => term);
  return { text, terms: [...new Set(terms)].slice(0, PROJECT_SEARCH_WORK.terms), symbols };
}

/**
 * A cheap test for files that may declare a symbol. It lets through some that
 * only mention it, such as a call at the start of a line. The parser decides.
 */
export function declarationPattern(symbol: string): RegExp {
  const name = symbolLeaf(symbol).replace(/[$]/gu, "\\$&");
  return new RegExp(`(?:\\b(?:function|class|interface|type|enum|const|let|var|def|func|fn|struct|trait|impl|mod|module|namespace|union|protocol|extension|object|record|static)[\\s*]+(?:\\([^)\\n]*\\)\\s*)?(?:<[^>\\n]*>\\s*)?|^[ \\t]*(?:[a-z]+[ \\t]+)*[*#]?)${name}(?![\\w$])`, "mu");
}

/** The part of a qualified name that appears at its declaration. */
export function symbolLeaf(symbol: string): string {
  return symbol.split(/\.|::|#/u).at(-1)!;
}

/** Whether an outline name such as `Queue.drain` is the declaration a query symbol names. */
export function declaresSymbol(outlineName: string, symbol: string): boolean {
  const wanted = symbol.replace(/::|#/gu, ".");
  return outlineName === wanted || outlineName.endsWith("." + wanted);
}

/** Matches the line numbering of `file_outline`: CRLF, LF and CR each end a line. */
export function splitSourceLines(source: string): string[] {
  const lines = source.split(/\r\n|\n|\r/u);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

export type SourceChunk = {
  startLine: number;
  endLine: number;
  symbol?: { name: string; kind: string };
};

const PROSE = /\.(?:md|mdx|markdown|txt|rst|adoc)$/iu;
const DECLARATION = /^(\s*)(?:(?:export|default|declare|public|private|protected|internal|static|abstract|final|async|override|readonly|pub(?:\([^)]*\))?|unsafe|extern|inline)\s+)*(function\*?|class|interface|type|enum|const|let|var|def|func|fn|struct|trait|impl|mod|module|namespace|union|protocol|extension|object|record|macro_rules!)\s+(?:\([^)]*\)\s*)?(?:<[^>]*>\s*)?([\p{L}_$][\p{L}\p{N}_$]*)/u;

/** The name a line declares, by keyword alone, for languages without an outline parser. */
export function declaredName(line: string): { name: string; kind: string } | undefined {
  const match = line.length <= 400 ? DECLARATION.exec(line) : null;
  return match ? { name: match[3]!, kind: match[2]! } : undefined;
}

const LEADING_TRIVIA = /^\s*(?:\/\/|\/\*|\*|#(?!!)|@|--)/u;

/**
 * Splits a file into consecutive ranges that together cover every line once.
 * Breaks fall before a heading or an outer declaration, taking the comment or
 * decorators above it along, and otherwise at a blank line near the size cap.
 */
export function chunkSource(path: string, lines: readonly string[]): SourceChunk[] {
  const prose = PROSE.test(path);
  const starts = new Map<number, SourceChunk["symbol"]>();
  let fence = false;
  for (const [index, line] of lines.entries()) {
    if (prose) {
      if (/^\s*(?:```|~~~)/u.test(line)) fence = !fence;
      const heading = fence ? undefined : /^(#{1,6})\s+(.+?)\s*#*$/u.exec(line);
      if (heading) starts.set(index, { name: heading[2]!.slice(0, 120), kind: "heading" });
      continue;
    }
    const declaration = line.length <= 400 ? DECLARATION.exec(line) : null;
    if (!declaration || declaration[1]!.replace(/\t/gu, "    ").length > 4) continue;
    // A local binding inside a function is not a place to start reading.
    if (declaration[1] && /^(?:const|let|var)$/u.test(declaration[2]!)) continue;
    let start = index;
    while (start > 0 && LEADING_TRIVIA.test(lines[start - 1]!) && !starts.has(start - 1)) start--;
    if (!starts.has(start)) starts.set(start, { name: declaration[3]!, kind: declaration[2]! });
  }
  const chunks: SourceChunk[] = [];
  let start = 0;
  let blank = -1;
  let chars = 0;
  let symbol = starts.get(0);
  const close = (end: number) => {
    if (end > start) chunks.push({ startLine: start + 1, endLine: end, ...(symbol ? { symbol } : {}) });
    start = end;
    blank = -1;
  };
  for (let index = 0; index < lines.length; index++) {
    if (index > start && starts.has(index)) {
      close(index);
      symbol = starts.get(index);
      chars = 0;
    } else if (index > start && (index - start >= CHUNK_MAX_LINES || chars + lines[index]!.length > CHUNK_MAX_CHARS)) {
      const end = blank > start + (index - start) / 2 ? blank : index;
      close(end);
      chars = 0;
      for (let line = end; line < index; line++) chars += lines[line]!.length + 1;
    }
    if (!lines[index]!.trim()) blank = index + 1;
    chars += lines[index]!.length + 1;
  }
  close(lines.length);
  return chunks;
}

/** Inverse document frequency over files, which is what the candidate pass counts. */
export function termWeight(files: number, filesWithTerm: number): number {
  return Math.log(1 + (files - filesWithTerm + 0.5) / (filesWithTerm + 0.5));
}

/** Short terms such as `app` or `per` occur inside unrelated words, so they match whole words only. */
export function matchesWholeWord(term: string): boolean {
  return term.length <= 3;
}

function occurrences(text: string, term: string): number {
  const whole = matchesWholeWord(term);
  const inWord = (at: number) => /[\p{L}\p{N}_]/u.test(text[at] ?? "");
  let count = 0;
  for (let at = text.indexOf(term); at >= 0 && count < 32; at = text.indexOf(term, at + term.length)) {
    if (!whole || (!inWord(at - 1) && !inWord(at + term.length))) count++;
  }
  return count;
}

const SUPPORTING_FILE = /(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|fixtures?|testdata)\/|[._-](?:test|tests|spec|fixture)\.[^/]+$|(?:^|\/)(?:test_[^/]*|[^/]*_test)\.[^/]+$|(?:^|\/)changelog[^/]*$/iu;

/** Tests, fixtures and changelogs repeat a subject's words without explaining it. */
function pathPrior(path: string, query: ProjectSearchQuery): number {
  return SUPPORTING_FILE.test(path) && !/\b(?:tests?|specs?|fixtures?|mocks?|e2e|changelog)\b/iu.test(query.text) ? 0.6 : 1;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).toLowerCase();
}

/** Whether the query names this file, with or without its extension. */
export function namesFile(query: ProjectSearchQuery, path: string): boolean {
  const base = baseName(path);
  const text = query.text.toLowerCase();
  const stemmed = base.replace(/\.[^.]+$/u, "");
  return text === base || text === stemmed || text.endsWith("/" + base)
    || (base.length > 4 && base.includes(".") && text.split(/[\s"'`]+/u).includes(base));
}

export type TermWeights = ReadonlyMap<string, number>;

export type FileCounts = { path: string; bytes: number; counts: readonly number[] };

/** How often each query term occurs, for text already in lower case. */
export function countTerms(lower: string, query: ProjectSearchQuery): number[] {
  return query.terms.map((term) => occurrences(lower, term));
}

export function weighTerms(files: readonly FileCounts[], query: ProjectSearchQuery): Map<string, number> {
  return new Map(query.terms.map((term, index) =>
    [term, termWeight(files.length, files.reduce((sum, file) => sum + (file.counts[index] ? 1 : 0), 0))]));
}

/** Decides which files are worth splitting into chunks. */
export function scoreFile(file: FileCounts, query: ProjectSearchQuery, weights: TermWeights): number {
  const lower = file.path.toLowerCase();
  // Length counts for little here: one good section can sit in a long file.
  const length = 0.6 + 0.4 * Math.min(4, file.bytes / 16_000);
  let score = namesFile(query, file.path) ? 40 : 0;
  for (const [index, term] of query.terms.entries()) {
    const weight = weights.get(term)!;
    const count = file.counts[index]!;
    score += weight * (count * 2.2) / (count + 1.2 * length);
    if (occurrences(lower, term)) score += 0.8 * weight;
  }
  return score * pathPrior(file.path, query);
}

/** BM25 over one chunk, with credit for terms in its symbol and path. */
export function scoreChunk(
  path: string, chunk: SourceChunk, text: string, query: ProjectSearchQuery, weights: TermWeights,
): { score: number; terms: string[] } {
  const lower = text.toLowerCase();
  const label = chunk.symbol?.name.toLowerCase() ?? "";
  const lowerPath = path.toLowerCase();
  const length = 0.25 + 0.75 * (text.length / 1_200);
  const terms: string[] = [];
  let score = 0;
  for (const term of query.terms) {
    const weight = weights.get(term) ?? 0;
    const count = occurrences(lower, term);
    if (count) {
      terms.push(term);
      score += weight * (count * 2.2) / (count + 1.2 * length);
      if (occurrences(label, term)) score += weight;
      if (occurrences(lowerPath, term)) score += 0.5 * weight;
    } else if (chunk.startLine === 1 && occurrences(lowerPath, term)) {
      // A file can match by name alone. Cite where it begins.
      terms.push(term);
      score += 0.5 * weight;
    }
  }
  if (!terms.length) return { score: 0, terms };
  score *= pathPrior(path, query);
  score *= 0.4 + 0.6 * (terms.length / query.terms.length);
  if (query.text.includes(" ") && lower.includes(query.text.toLowerCase())) score *= 2;
  if (chunk.startLine === 1 && namesFile(query, path)) score += 40;
  return { score, terms };
}

/** Lines of the cited range that show the match, copied without changes. */
export function excerptFor(
  lines: readonly string[], span: { startLine: number; endLine: number }, terms: readonly string[],
): ProjectSearchMatch["excerpt"] {
  let start = span.startLine;
  if (span.endLine - span.startLine + 1 > EXCERPT_MAX_LINES && terms.length) {
    // The window with the most distinct terms, or the start of the range.
    const hits: Set<string>[] = [];
    for (let line = span.startLine; line <= span.endLine; line++) {
      const lower = lines[line - 1]!.toLowerCase();
      hits.push(new Set(terms.filter((term) => lower.includes(term))));
    }
    let best = 0;
    for (let offset = 0; offset + EXCERPT_MAX_LINES <= hits.length; offset++) {
      const found = new Set<string>();
      for (const line of hits.slice(offset, offset + EXCERPT_MAX_LINES)) for (const term of line) found.add(term);
      if (found.size > best) {
        best = found.size;
        start = span.startLine + offset;
      }
    }
  }
  let end = start;
  let chars = 0;
  while (end <= span.endLine && end - start < EXCERPT_MAX_LINES) {
    const next = lines[end - 1]!.length + 1;
    if (end > start && chars + next > EXCERPT_MAX_CHARS) break;
    chars += next;
    end++;
  }
  let text = lines.slice(start - 1, end - 1).join("\n");
  const clipped = text.length > EXCERPT_MAX_CHARS;
  if (clipped) {
    // One very long line. Never cut a surrogate pair in half.
    const cut = /[\uD800-\uDBFF]/u.test(text[EXCERPT_MAX_CHARS - 1]!) ? EXCERPT_MAX_CHARS - 1 : EXCERPT_MAX_CHARS;
    text = text.slice(0, cut);
  }
  return {
    startLine: start, endLine: end - 1, text,
    truncated: clipped || start > span.startLine || end - 1 < span.endLine,
  };
}

export type ProjectSearchCandidate = Omit<ProjectSearchMatch, "score" | "alsoIn"> & {
  /** Identifies equal text, so copies of one passage become one result. */
  textHash: string;
};

export type LexicalHit = { candidate: ProjectSearchCandidate; score: number; terms: string[] };
export type VectorHit = { candidate: ProjectSearchCandidate; similarity: number };

function spanKey({ path, startLine, endLine }: ProjectSearchCandidate): string {
  return `${path}\0${startLine}\0${endLine}`;
}

/** A chunk that shows the same declaration as an exact hit adds nothing to it. */
function repeatsDeclaration(chunk: ProjectSearchCandidate, symbol: ProjectSearchCandidate): boolean {
  if (chunk.path !== symbol.path) return false;
  if (chunk.startLine <= symbol.startLine && symbol.startLine <= chunk.endLine) return true;
  return symbol.endLine - symbol.startLine < CHUNK_MAX_LINES
    && symbol.startLine <= chunk.startLine && chunk.endLine <= symbol.endLine;
}

/**
 * Merges the rankings. Exact declarations come first in the order given, which
 * no vector score can change. Everything else is ordered by reciprocal rank, so
 * without vector hits the lexical order stands.
 */
export function fuseProjectSearch(input: {
  exact: readonly ProjectSearchCandidate[];
  lexical: readonly LexicalHit[];
  vector: readonly VectorHit[];
  limit: number;
}): { matches: ProjectSearchMatch[]; truncated: boolean } {
  type Entry = {
    candidate: ProjectSearchCandidate;
    score: ProjectSearchScore;
    alsoIn: NonNullable<ProjectSearchMatch["alsoIn"]>;
  };
  const exact: Entry[] = [];
  const exactByPath = new Map<string, Entry[]>();
  const seen = new Set<string>();
  for (const candidate of input.exact) {
    const key = spanKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: Entry = { candidate, score: { fused: 0, exactSymbol: true }, alsoIn: [] };
    exact.push(entry);
    exactByPath.set(candidate.path, [...exactByPath.get(candidate.path) ?? [], entry]);
  }
  const ranked = new Map<string, Entry>();
  const place = (candidate: ProjectSearchCandidate, rank: number, weight: number, provenance: Partial<ProjectSearchScore>) => {
    const declaration = exactByPath.get(candidate.path)?.find((entry) => repeatsDeclaration(candidate, entry.candidate));
    let entry = declaration ?? ranked.get(spanKey(candidate));
    if (!entry) {
      entry = { candidate, score: { fused: 0 }, alsoIn: [] };
      ranked.set(spanKey(candidate), entry);
    }
    // Several chunks can repeat one declaration. Its best rank counts, once.
    if ((provenance.lexical && entry.score.lexical) || (provenance.vector && entry.score.vector)) return;
    Object.assign(entry.score, provenance);
    entry.score.fused += weight / (RRF_K + rank);
  };
  for (const [index, { candidate, score, terms }] of input.lexical.entries()) {
    place(candidate, index + 1, 1, { lexical: { rank: index + 1, score, terms } });
  }
  for (const [index, { candidate, similarity }] of input.vector.entries()) {
    place(candidate, index + 1, VECTOR_WEIGHT, { vector: { rank: index + 1, similarity } });
  }
  const ordered = [...ranked.values()].toSorted((left, right) => right.score.fused - left.score.fused
    || (left.score.lexical?.rank ?? Infinity) - (right.score.lexical?.rank ?? Infinity)
    || (spanKey(left.candidate) < spanKey(right.candidate) ? -1 : 1));

  const byText = new Map<string, Entry>();
  const perFile = new Map<string, number>();
  const kept: Entry[] = [];
  const crowded: Entry[] = [];
  for (const entry of ordered) {
    const copy = byText.get(entry.candidate.textHash);
    if (copy) {
      const { path, startLine, endLine } = entry.candidate;
      copy.alsoIn.push({ path, startLine, endLine });
      continue;
    }
    byText.set(entry.candidate.textHash, entry);
    const count = (perFile.get(entry.candidate.path) ?? 0) + 1;
    perFile.set(entry.candidate.path, count);
    // One long file must not fill the page while others wait.
    (count > PROJECT_SEARCH_WORK.resultsPerFile ? crowded : kept).push(entry);
  }
  const all = [...exact, ...kept, ...crowded];
  return {
    truncated: all.length > input.limit,
    matches: all.slice(0, input.limit).map(({ candidate, score, alsoIn }) => {
      const { textHash: _textHash, ...match } = candidate;
      return { ...match, score, ...(alsoIn.length ? { alsoIn: alsoIn.slice(0, 5) } : {}) };
    }),
  };
}

/**
 * Picks the passages to compare by meaning. The best lexical chunks are always
 * among them. The rest of the budget goes round-robin over the files that were
 * read, so that wording the query does not share can still be found.
 */
export function selectPassages<T extends { file: number; order: number; lexicalRank?: number }>(
  chunks: readonly T[], budget: number,
): T[] {
  const lexical = chunks.filter((chunk) => chunk.lexicalRank !== undefined)
    .toSorted((left, right) => left.lexicalRank! - right.lexicalRank!)
    .slice(0, Math.ceil(budget / 2));
  const chosen = new Set(lexical);
  const rest = chunks.filter((chunk) => !chosen.has(chunk))
    .toSorted((left, right) => left.order - right.order || left.file - right.file);
  return [...lexical, ...rest.slice(0, budget - lexical.length)];
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  let dot = 0;
  let leftSquare = 0;
  let rightSquare = 0;
  for (let index = 0; index < left.length; index++) {
    dot += left[index]! * right[index]!;
    leftSquare += left[index]! ** 2;
    rightSquare += right[index]! ** 2;
  }
  return leftSquare && rightSquare ? dot / Math.sqrt(leftSquare * rightSquare) : 0;
}
