import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import {
  PROJECT_SEARCH_WORK,
  chunkSource,
  countTerms,
  declarationPattern,
  declaredName,
  declaresSymbol,
  excerptFor,
  scoreChunk,
  scoreFile,
  selectPassages,
  splitSourceLines,
  symbolLeaf,
  weighTerms,
  type FileCounts,
  type LexicalHit,
  type ProjectSearchCandidate,
  type ProjectSearchQuery,
  type SourceChunk,
} from "@pwragent/owner-core/project-search-ranking";
import { outlineSpans } from "../file-outline/file-outline";
import { readSafeRegularFileBounded, SAFE_READ_OPEN_FLAGS } from "../host-path-safety";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_SCAN_BYTES = 768 * 1024 * 1024;
const MAX_SCAN_MS = 10_000;
const MAX_PASSAGE_CHARS = 4_096;

export type ProjectSearchJob = {
  /** Canonical project directory. Nothing outside it is read. */
  root: string;
  privateStorageRoots: readonly string[];
  query: ProjectSearchQuery;
  /** Every relative path in scope. */
  files: readonly string[];
  /** Passages to return for comparison by meaning. Zero when that is off. */
  passages: number;
};

export type ProjectSearchPassage = { candidate: ProjectSearchCandidate; text: string };

export type ProjectSearchJobResult = {
  exact: ProjectSearchCandidate[];
  lexical: LexicalHit[];
  passages: ProjectSearchPassage[];
  /** Every chunk in the project is among the passages. */
  passagesComplete: boolean;
  scannedFiles: number;
  matchingFiles: number;
};

type SourceFile = { path: string; bytes: Buffer; revision: string; lines: string[] };

type Scan = { files: FileCounts[]; symbolFiles: Set<string>; scanned: number };

/**
 * Counts every query term in one pass over the project. Only counts leave this
 * function. Text that is shown or embedded is read again by `readSource`, which
 * enforces the scope.
 */
function scan(job: ProjectSearchJob): Scan {
  const { query } = job;
  const ascii = query.terms.every((term) => /^[\x20-\x7e]*$/u.test(term));
  const symbols = query.symbols.map((symbol) => ({ leaf: symbolLeaf(symbol), pattern: declarationPattern(symbol) }));
  const buffer = Buffer.allocUnsafe(MAX_FILE_BYTES);
  const result: Scan = { files: [], symbolFiles: new Set(), scanned: 0 };
  const deadline = performance.now() + MAX_SCAN_MS;
  let budget = MAX_SCAN_BYTES;
  for (const relative of job.files.slice(0, PROJECT_SEARCH_WORK.scanFiles)) {
    if (budget <= 0 || performance.now() > deadline) break;
    result.scanned++;
    let length = 0;
    try {
      const handle = openSync(path.join(job.root, relative), SAFE_READ_OPEN_FLAGS);
      try {
        const stats = fstatSync(handle);
        if (!stats.isFile() || stats.size > MAX_FILE_BYTES) continue;
        for (let read = -1; read !== 0 && length < buffer.length; length += read) {
          read = readSync(handle, buffer, length, buffer.length - length, length);
        }
      } finally {
        closeSync(handle);
      }
    } catch {
      continue;
    }
    budget -= length;
    // A NUL near the start marks a binary file, as it does for Git.
    if (buffer.subarray(0, Math.min(length, 8_000)).includes(0)) continue;
    const text = buffer.toString(ascii ? "latin1" : "utf8", 0, length);
    result.files.push({ path: relative, bytes: length, counts: countTerms(text.toLowerCase(), query) });
    if (symbols.some(({ leaf, pattern }) => text.includes(leaf) && pattern.test(text))) result.symbolFiles.add(relative);
  }
  return result;
}

async function readSource(job: ProjectSearchJob, relative: string, maxBytes: number): Promise<SourceFile | undefined> {
  const expected = path.join(job.root, ...relative.split("/"));
  try {
    const allowed = await resolveReadableLocalFilePath(expected, {
      allowedRoots: [job.root], privateStorageRoots: job.privateStorageRoots,
    });
    // A link anywhere below the root gives another path. Skip it: its target
    // is either elsewhere or already listed under its own name.
    if (!allowed.ok || allowed.path !== expected) return undefined;
    const { bytes } = await readSafeRegularFileBounded(expected, { maxBytes });
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (source.includes("\0")) return undefined;
    const lines = splitSourceLines(source);
    return { path: relative, bytes, lines, revision: createHash("sha256").update(bytes).digest("hex").slice(0, 12) };
  } catch {
    // Deleted, replaced, too large or not text since Git listed it.
    return undefined;
  }
}

function candidateFor(
  file: SourceFile, span: SourceChunk, terms: readonly string[], text: string,
): ProjectSearchCandidate {
  return {
    path: file.path,
    startLine: span.startLine,
    endLine: span.endLine,
    revision: file.revision,
    ...(span.symbol ? { symbol: span.symbol } : {}),
    excerpt: excerptFor(file.lines, span, terms),
    textHash: createHash("sha256").update(text.trim()).digest("base64url"),
  };
}

const spanText = (file: SourceFile, span: SourceChunk) => file.lines.slice(span.startLine - 1, span.endLine).join("\n");

async function declarations(file: SourceFile, symbols: readonly string[]): Promise<SourceChunk[]> {
  const wanted = (name: string) => symbols.some((symbol) => declaresSymbol(name, symbol));
  try {
    const spans = await outlineSpans(path.basename(file.path), file.bytes);
    return spans.filter(({ name }) => wanted(name))
      .map(({ startLine, endLine, name, kind }) => ({ startLine, endLine, symbol: { name, kind } }));
  } catch {
    // No parser for this language. A keyword marks the declaration, and the
    // chunk that holds it bounds the citation.
    const chunks = chunkSource(file.path, file.lines);
    return file.lines.flatMap((line, index) => {
      const symbol = declaredName(line);
      if (!symbol || !wanted(symbol.name)) return [];
      const chunk = chunks.find(({ startLine, endLine }) => startLine <= index + 1 && index + 1 <= endLine)!;
      return [{ startLine: index + 1, endLine: chunk.endLine, symbol }];
    });
  }
}

export async function runProjectSearchJob(job: ProjectSearchJob): Promise<ProjectSearchJobResult> {
  const { query } = job;
  const scanned = scan(job);
  const weights = weighTerms(scanned.files, query);
  // A small project is read whole. Its files without a match still hold
  // passages to compare by meaning.
  const order = scanned.files.map((file) => ({ path: file.path, score: scoreFile(file, query, weights) }))
    .toSorted((left, right) => right.score - left.score || left.path.length - right.path.length)
    .map((file) => file.path);
  const files = order.slice(0, PROJECT_SEARCH_WORK.files);
  const cache = new Map<string, SourceFile | undefined>();
  let remaining = MAX_TOTAL_BYTES;
  const read = async (relative: string) => {
    if (cache.has(relative)) return cache.get(relative);
    const file = remaining > 0 ? await readSource(job, relative, Math.min(MAX_FILE_BYTES, remaining)) : undefined;
    remaining -= file?.bytes.length ?? 0;
    cache.set(relative, file);
    return file;
  };

  const exact: { candidate: ProjectSearchCandidate; symbol: number }[] = [];
  const symbolFiles = order.filter((relative) => scanned.symbolFiles.has(relative)).slice(0, PROJECT_SEARCH_WORK.symbolFiles);
  for (const relative of symbolFiles) {
    if (exact.length >= PROJECT_SEARCH_WORK.exactHits) break;
    const file = await read(relative);
    if (!file) continue;
    for (const span of await declarations(file, query.symbols)) {
      exact.push({
        candidate: candidateFor(file, span, [], spanText(file, span)),
        symbol: query.symbols.findIndex((symbol) => declaresSymbol(span.symbol!.name, symbol)),
      });
    }
  }

  type Chunk = {
    file: number; order: number; source: SourceFile; span: SourceChunk; score: number; terms: string[]; lexicalRank?: number;
  };
  const chunks: Chunk[] = [];
  let unread = 0;
  for (const [index, relative] of files.entries()) {
    const source = await read(relative);
    if (!source) {
      if (remaining <= 0) unread++;
      continue;
    }
    for (const [order, span] of chunkSource(relative, source.lines).entries()) {
      const text = spanText(source, span);
      if (text.trim()) chunks.push({ file: index, order, source, span, ...scoreChunk(relative, span, text, query, weights) });
    }
  }
  const ranked = chunks.filter(({ score }) => score > 0)
    .toSorted((left, right) => right.score - left.score || left.file - right.file || left.order - right.order)
    .slice(0, PROJECT_SEARCH_WORK.lexicalChunks);
  for (const [index, chunk] of ranked.entries()) chunk.lexicalRank = index + 1;
  const passages = job.passages > 0 ? selectPassages(chunks, job.passages) : [];
  const candidates = new Map<Chunk, ProjectSearchCandidate>();
  const candidate = (chunk: Chunk) => {
    let value = candidates.get(chunk);
    if (!value) {
      value = candidateFor(chunk.source, chunk.span, chunk.terms, spanText(chunk.source, chunk.span));
      candidates.set(chunk, value);
    }
    return value;
  };
  return {
    // Earlier query symbols first, then the better matching file.
    exact: exact.toSorted((left, right) => left.symbol - right.symbol)
      .slice(0, PROJECT_SEARCH_WORK.exactHits).map((hit) => hit.candidate),
    lexical: ranked.map((chunk) => ({ candidate: candidate(chunk), score: chunk.score, terms: chunk.terms })),
    passages: passages.map((chunk) => ({
      candidate: candidate(chunk), text: spanText(chunk.source, chunk.span).slice(0, MAX_PASSAGE_CHARS),
    })),
    passagesComplete: unread === 0 && passages.length === chunks.length
      && files.length === order.length && scanned.scanned === job.files.length,
    scannedFiles: scanned.scanned,
    matchingFiles: scanned.files.filter(({ counts }) => counts.some(Boolean)).length,
  };
}
