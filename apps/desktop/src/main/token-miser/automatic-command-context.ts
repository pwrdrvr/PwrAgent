import { takeUtf8Prefix, utf8ByteLength } from "./token-miser-types.js";

export type AutomaticCommandKind = "search" | "lint_test_build" | "general";

const LEADING_ENV_ASSIGNMENTS_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*/;
const SIMPLE_CD_SEGMENT_PATTERN = /^cd(?:\s+(?:'[^']*'|"[^"]*"|[^\s;&|]+))?\s*$/;
const SEARCH_SEGMENT_PATTERN = /^(?:(?:rg|grep|egrep|fgrep|ag|ack)\b|git\s+(?:(?:-[Cc]|--git-dir|--work-tree)(?:\s+\S+|=\S+)\s+)*grep\b|Grep(?:\s|$))/;
const LINT_TEST_BUILD_SEGMENT_PATTERN = /^(?:(?:pnpm|npm|yarn|bun|npx|pnpx)\s+(?:(?:--filter|-F|--dir|-C|--workspace|-w)(?:\s+\S+|=\S+)\s+)*(?:(?:run|exec)\s+)?(?:lint(?::\S*)?|test(?::\S*)?|typecheck(?::\S*)?|check(?::\S*)?|build(?::\S*)?|oxlint|eslint|vitest|jest|playwright|tsc|tsgo|biome|stylelint|ruff|mypy|pytest)\b|(?:oxlint|eslint|tsc|tsgo|vitest|jest|playwright|pytest|mypy|ruff|flake8|pylint|biome|stylelint|make|cmake|ninja|gradle|gradlew|mvn|xcodebuild|rustc|clang|gcc|g\+\+)\b|(?:cargo|go|swift|dotnet)\s+(?:test|check|clippy|vet|build)\b|node\s+--test\b)/i;

const EDIT_WRITE_TOOL_NAME_PATTERN = /^(?:edit|write|notebookedit|edit_file|write_file|replace_file_content|multi_replace_file_content|create_file|apply_patch)$/i;
const GENERIC_BASENAME_PATTERN = /^(?:index|types|utils|helpers|constants|config|main|mod|lib|app|page|layout|route|server|client)\.[^/]+$|^(?:package\.json|tsconfig(?:\.[^/]+)?\.json|README\.md|Makefile|Dockerfile)$/i;
const TEST_SEARCH_PATH_PATTERN = /(?:^|\/)(?:__tests__|__mocks__|__fixtures__)(?:\/|$)|\.(?:test|spec)\.[^/]+$/i;
const SEARCH_FILE_LINE_PATTERN = /^((?:[A-Za-z]:[/\\])?[^:\s][^:\n]*?):(\d+)(?::\d+)?:(.*)$/;
const SEARCH_HEADING_LINE_PATTERN = /^(\d+)(?::\d+)?:(.*)$/;
const SEARCH_HEADING_PATH_PATTERN = /^(?:[A-Za-z]:[/\\])?[^\s:*?"<>|][^\n:*?"<>|]*\.[A-Za-z0-9_-]{1,12}$/;
const URL_SCHEME_PATTERN = /^(?:https?|file|mailto|data|ftp|ws|wss)$/i;
const DIAGNOSTIC_HEADER_PATTERN = /^\s*(?:[!×✖✗]|warning\[|error\[|FAIL\b|FAILED\b)/i;
const MAX_REGEX_LINE_SCAN_CHARS = 512;
const MAX_TOUCHED_FILES_FOR_MATCHING = 32;

const RIGHT_BOUNDARY_CHARS = new Set([
  "/", "\\", ":", ")", "]", "}", ">", "'", "\"", "`", ",", ";", " ", "\t", "\r", "\n", "(",
]);
const BARE_LEFT_BOUNDARY_CHARS = new Set([
  " ", "\t", "(", "[", "{", "<", "'", "\"", "`", ",", ";", ":", "=", "\r", "\n",
]);
const PATH_STOP_CHARS = new Set([
  " ", "\t", "(", "[", "{", "<", "'", "\"", "`", ",", ";", "=", "\r", "\n",
]);

function splitShellControlSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      current += ch;
      quote = ch;
      continue;
    }
    const next = command[i + 1];
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function firstUnquotedPipeSegment(segment: string): string {
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "|") {
      return segment.slice(0, i);
    }
  }
  return segment;
}

function sliceUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const prev = text.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

export function classifyAutomaticCommandKind(command: string): AutomaticCommandKind {
  const trimmed = command.trim();
  if (!trimmed) return "general";
  const segments = splitShellControlSegments(trimmed);
  let sawSearch = false;
  let sawLintTestBuild = false;
  for (const segment of segments) {
    const withoutEnv = segment.replace(LEADING_ENV_ASSIGNMENTS_PATTERN, "").trim();
    if (!withoutEnv || SIMPLE_CD_SEGMENT_PATTERN.test(withoutEnv)) {
      continue;
    }
    const head = firstUnquotedPipeSegment(withoutEnv).trim();
    if (LINT_TEST_BUILD_SEGMENT_PATTERN.test(head)) {
      sawLintTestBuild = true;
    } else if (SEARCH_SEGMENT_PATTERN.test(head)) {
      sawSearch = true;
    }
  }
  if (sawLintTestBuild) return "lint_test_build";
  if (sawSearch) return "search";
  return "general";
}

export function normalizeTouchedFilePath(rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\n") || trimmed.includes("\r")) {
    return undefined;
  }
  const posix = trimmed.replaceAll("\\", "/").replace(/\/+/g, "/");
  if (posix.endsWith("/") || posix === "." || posix === ".." || posix.startsWith("/dev/")) {
    return undefined;
  }
  const stripped = posix.replace(/^(?:\.\/)+/, "");
  if (!stripped) return undefined;
  const segments = stripped.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0) return undefined;
  return stripped;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readStringField(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

const FILE_PATH_KEYS = ["path", "file_path", "filePath", "notebook_path", "Path", "TargetFile"] as const;

/**
 * Extracts edited or written file paths from a normalized `item/started` or
 * `item/completed` payload across Antigravity ACP, Claude Code, and Codex.
 */
export function extractTouchedFilesFromItem(value: unknown): string[] {
  const item = asRecord(value);
  if (!item) return [];
  if (
    item.success === false
    || item.status === "failed"
    || item.status === "declined"
    || item.status === "cancelled"
  ) {
    return [];
  }

  const collected: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (!candidate) return;
    const normalized = normalizeTouchedFilePath(candidate);
    if (normalized) collected.push(normalized);
  };

  if (item.acpFileEdit === true) {
    push(readStringField(item, FILE_PATH_KEYS));
  }

  if (item.type === "fileChange") {
    push(readStringField(item, FILE_PATH_KEYS));
    if (Array.isArray(item.changes)) {
      for (const change of item.changes) {
        const entry = asRecord(change);
        push(readStringField(entry, FILE_PATH_KEYS));
      }
    }
  }

  if (Array.isArray(item.commandActions)) {
    for (const action of item.commandActions) {
      const entry = asRecord(action);
      if (entry?.type === "write" || entry?.type === "edit") {
        push(readStringField(entry, FILE_PATH_KEYS));
      }
    }
  }

  const toolName = readStringField(item, ["toolName", "name"]);
  const commandAction = readStringField(item, ["commandAction"]);
  if (
    commandAction === "write"
    || commandAction === "edit"
    || (toolName && EDIT_WRITE_TOOL_NAME_PATTERN.test(toolName))
  ) {
    push(readStringField(item, FILE_PATH_KEYS));
    const args = asRecord(item.arguments);
    const data = asRecord(item.data);
    push(readStringField(args, FILE_PATH_KEYS));
    push(readStringField(data, FILE_PATH_KEYS));
    for (const container of [args, data]) {
      const filePaths = container?.filePaths;
      if (Array.isArray(filePaths)) {
        for (const entry of filePaths) {
          if (typeof entry === "string") push(entry);
        }
      }
    }
  }

  return [...new Set(collected)];
}

type TouchedFileMatcher = {
  rawPath: string;
  segments: string[];
  basename: string;
  isGeneric: boolean;
  displayLabel: string;
};

/**
 * Formats touched file paths into compact, repo-safe display labels (no local
 * home prefixes) that disambiguate colliding or generic basenames.
 */
export function formatTouchedFileLabels(paths: readonly string[]): string[] {
  return buildTouchedFileMatchers(paths).map((m) => m.displayLabel);
}

function buildTouchedFileMatchers(paths: readonly string[]): TouchedFileMatcher[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeTouchedFilePath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    normalized.push(norm);
    if (normalized.length >= MAX_TOUCHED_FILES_FOR_MATCHING) break;
  }
  if (normalized.length === 0) return [];

  const parsed = normalized.map((rawPath) => {
    const segments = rawPath.split("/").filter((seg) => seg.length > 0 && seg !== ".");
    const basename = segments[segments.length - 1] ?? rawPath;
    const isGeneric = GENERIC_BASENAME_PATTERN.test(basename);
    return { rawPath, segments, basename, isGeneric };
  });

  const basenameCounts = new Map<string, number>();
  for (const entry of parsed) {
    basenameCounts.set(entry.basename, (basenameCounts.get(entry.basename) ?? 0) + 1);
  }

  // Pick shortest unique trailing suffix (1 segment when unique & non-generic,
  // otherwise 2..4 segments) so local home prefixes are never exposed.
  const suffixDepth: number[] = parsed.map((entry) =>
    entry.segments.length > 1 && (entry.isGeneric || (basenameCounts.get(entry.basename) ?? 0) > 1)
      ? 2
      : 1,
  );
  for (let depth = 2; depth <= 4; depth++) {
    const labelCounts = new Map<string, number>();
    for (let i = 0; i < parsed.length; i++) {
      const segs = parsed[i]!.segments;
      const label = segs.slice(-Math.min(segs.length, suffixDepth[i]!)).join("/");
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    let hadCollision = false;
    for (let i = 0; i < parsed.length; i++) {
      const segs = parsed[i]!.segments;
      const label = segs.slice(-Math.min(segs.length, suffixDepth[i]!)).join("/");
      if ((labelCounts.get(label) ?? 0) > 1 && suffixDepth[i]! < segs.length && suffixDepth[i]! < 4) {
        suffixDepth[i] = suffixDepth[i]! + 1;
        hadCollision = true;
      }
    }
    if (!hadCollision) break;
  }

  return parsed.map((entry, idx) => ({
    ...entry,
    displayLabel: entry.segments.slice(-Math.min(entry.segments.length, suffixDepth[idx]!)).join("/"),
  }));
}

function lineMatchesTouchedMatcher(line: string, matcher: TouchedFileMatcher): boolean {
  const { basename, segments, isGeneric } = matcher;
  if (!basename) return false;
  let fromIndex = 0;
  while (fromIndex <= line.length - basename.length) {
    const idx = line.indexOf(basename, fromIndex);
    if (idx === -1) return false;
    fromIndex = idx + 1;

    const afterIdx = idx + basename.length;
    if (afterIdx < line.length && !RIGHT_BOUNDARY_CHARS.has(line[afterIdx]!)) {
      continue;
    }

    if (idx === 0 || BARE_LEFT_BOUNDARY_CHARS.has(line[idx - 1]!)) {
      if (!isGeneric || segments.length === 1) {
        return true;
      }
      continue;
    }

    const prev = line[idx - 1]!;
    if (prev === "/" || prev === "\\") {
      // Walk backward to gather the path token preceding the basename.
      let start = idx - 1;
      while (start > 0 && !PATH_STOP_CHARS.has(line[start - 1]!)) {
        start--;
      }
      const candidatePath = line.slice(start, afterIdx).replaceAll("\\", "/");
      const candSegments = candidatePath.split("/").filter((s) => s.length > 0 && s !== ".");
      const overlap = Math.min(candSegments.length, segments.length);
      if (isGeneric && segments.length >= 2 && overlap < 2) {
        continue;
      }
      let allMatch = overlap > 0;
      for (let k = 1; k <= overlap; k++) {
        if (candSegments[candSegments.length - k] !== segments[segments.length - k]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        return true;
      }
    }
  }
  return false;
}

export type TouchedFileDiagnosticsResult = {
  matchedFiles: string[];
  unmatchedFiles: string[];
  matchedLineCount: number;
  statusLine: string;
  text: string;
};

export function extractTouchedFileDiagnostics(params: {
  lines: readonly string[];
  touchedFiles: readonly string[];
  completeOutputScanned?: boolean;
  maxLines?: number;
  maxBytes?: number;
}): TouchedFileDiagnosticsResult | undefined {
  const matchers = buildTouchedFileMatchers(params.touchedFiles);
  if (matchers.length === 0) return undefined;

  const maxLines = Math.max(4, params.maxLines ?? 44);
  const maxBytes = Math.max(256, params.maxBytes ?? 4_096);
  const complete = params.completeOutputScanned !== false;
  const matchedLabels = new Set<string>();
  const matchedIndices: number[] = [];

  for (let i = 0; i < params.lines.length; i++) {
    const line = params.lines[i]!;
    if (!line.trim()) continue;
    let lineMatched = false;
    for (const matcher of matchers) {
      if (lineMatchesTouchedMatcher(line, matcher)) {
        matchedLabels.add(matcher.displayLabel);
        lineMatched = true;
      }
    }
    if (lineMatched) {
      matchedIndices.push(i);
    }
  }

  const allLabels = matchers.map((m) => m.displayLabel);
  const matchedFiles = allLabels.filter((label) => matchedLabels.has(label));
  const unmatchedFiles = allLabels.filter((label) => !matchedLabels.has(label));

  if (matchedIndices.length === 0) {
    const statusLine = complete
      ? `0 warnings/errors in touched files: [${allLabels.join(", ")}]`
      : `0 warnings/errors in captured portion for touched files: [${allLabels.join(", ")}] (output exceeded capture limit; verify with search_token_miser_output)`;
    return {
      matchedFiles,
      unmatchedFiles,
      matchedLineCount: 0,
      statusLine,
      text: takeUtf8Prefix(statusLine, maxBytes),
    };
  }

  // Expand each matched line into a tight diagnostic block: 1 preceding non-empty
  // line (captures oxlint/eslint rule header above `,-[file:line:col]`) plus up
  // to 5 following lines within the same diagnostic block.
  const selected = new Set<number>();
  for (const idx of matchedIndices) {
    if (selected.size >= maxLines) break;
    if (idx > 0 && params.lines[idx - 1]!.trim().length > 0) {
      selected.add(idx - 1);
    }
    selected.add(idx);
    for (let forward = idx + 1; forward <= Math.min(params.lines.length - 1, idx + 5); forward++) {
      if (selected.size >= maxLines) break;
      const nextLine = params.lines[forward]!;
      if (!nextLine.trim()) break;
      if (forward > idx + 1 && DIAGNOSTIC_HEADER_PATTERN.test(nextLine)) break;
      selected.add(forward);
    }
  }

  const ordered = [...selected].sort((a, b) => a - b);
  const statusParts = [
    `Touched-file matches (${matchedIndices.length} line${matchedIndices.length === 1 ? "" : "s"} in [${matchedFiles.join(", ")}])`,
  ];
  if (unmatchedFiles.length > 0) {
    statusParts.push(`0 warnings/errors in [${unmatchedFiles.join(", ")}]`);
  }
  const statusLine = statusParts.join("; ");

  const outputLines: string[] = [statusLine];
  let usedBytes = utf8ByteLength(statusLine);
  let lastLineIdx: number | undefined;
  let omittedCount = 0;

  for (let i = 0; i < ordered.length; i++) {
    const lineIdx = ordered[i]!;
    if (lastLineIdx !== undefined && lineIdx > lastLineIdx + 1) {
      const gap = "...";
      const gapBytes = 4;
      if (usedBytes + gapBytes <= maxBytes - 48) {
        outputLines.push(gap);
        usedBytes += gapBytes;
      }
    }
    const preview = takeUtf8Prefix(params.lines[lineIdx]!, 240);
    const addedBytes = 1 + utf8ByteLength(preview);
    if (usedBytes + addedBytes > maxBytes - 48) {
      omittedCount = ordered.length - i;
      break;
    }
    outputLines.push(preview);
    usedBytes += addedBytes;
    lastLineIdx = lineIdx;
  }

  if (omittedCount > 0 || matchedIndices.length > ordered.length) {
    const note = `... (+${Math.max(omittedCount, matchedIndices.length - ordered.length)} more touched-file lines omitted)`;
    if (usedBytes + 1 + utf8ByteLength(note) <= maxBytes) {
      outputLines.push(note);
    }
  }

  return {
    matchedFiles,
    unmatchedFiles,
    matchedLineCount: matchedIndices.length,
    statusLine,
    text: takeUtf8Prefix(outputLines.join("\n"), maxBytes),
  };
}

export function isTestSearchPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return TEST_SEARCH_PATH_PATTERN.test(normalized);
}

export type StructuredSearchSummary = {
  productionFileCount: number;
  productionHitCount: number;
  testFileCount: number;
  testHitCount: number;
  topProductionLines: string[];
  text: string;
};

type ParsedSearchBucket = {
  filePath: string;
  touched: boolean;
  totalHits: number;
  lines: string[];
};

const MAX_STORED_LINES_PER_SEARCH_FILE = 40;

export function extractStructuredSearchSummary(params: {
  lines: readonly string[];
  touchedFiles?: readonly string[];
  maxProductionLines?: number;
  maxTestFilesListed?: number;
  maxBytes?: number;
}): StructuredSearchSummary | undefined {
  const matchers = params.touchedFiles?.length
    ? buildTouchedFileMatchers(params.touchedFiles)
    : [];
  const maxProductionLines = Math.max(8, params.maxProductionLines ?? 48);
  const maxTestFilesListed = Math.max(4, params.maxTestFilesListed ?? 12);
  const maxBytes = Math.max(320, params.maxBytes ?? 4_096);

  const productionBuckets = new Map<string, ParsedSearchBucket>();
  const testBuckets = new Map<string, ParsedSearchBucket>();
  let productionHitCount = 0;
  let testHitCount = 0;
  let currentHeadingFile: string | undefined;

  const isTouched = (filePath: string): boolean =>
    matchers.some((matcher) => lineMatchesTouchedMatcher(filePath, matcher));

  const recordHit = (rawFile: string, lineNumber: string, snippet: string): void => {
    const normalizedFile = rawFile.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
    if (!normalizedFile || URL_SCHEME_PATTERN.test(normalizedFile)) return;
    const isTest = isTestSearchPath(normalizedFile);
    const targetMap = isTest ? testBuckets : productionBuckets;
    if (isTest) {
      testHitCount++;
    } else {
      productionHitCount++;
    }
    let bucket = targetMap.get(normalizedFile);
    if (!bucket) {
      bucket = {
        filePath: normalizedFile,
        touched: isTouched(normalizedFile),
        totalHits: 0,
        lines: [],
      };
      targetMap.set(normalizedFile, bucket);
    }
    bucket.totalHits++;
    if (bucket.lines.length < MAX_STORED_LINES_PER_SEARCH_FILE) {
      const compactSnippet = snippet.trim();
      const formatted = compactSnippet
        ? `${normalizedFile}:${lineNumber}: ${compactSnippet}`
        : `${normalizedFile}:${lineNumber}`;
      bucket.lines.push(takeUtf8Prefix(formatted, 200));
    }
  };

  for (let i = 0; i < params.lines.length; i++) {
    const line = params.lines[i]!;
    if (!line.trim()) {
      currentHeadingFile = undefined;
      continue;
    }
    const scan = line.length > MAX_REGEX_LINE_SCAN_CHARS
      ? sliceUtf16Safe(line, MAX_REGEX_LINE_SCAN_CHARS)
      : line;

    const standardMatch = SEARCH_FILE_LINE_PATTERN.exec(scan);
    if (standardMatch) {
      const filePart = standardMatch[1]!;
      if (!URL_SCHEME_PATTERN.test(filePart) && (filePart.includes("/") || filePart.includes("\\") || filePart.includes("."))) {
        currentHeadingFile = undefined;
        recordHit(filePart, standardMatch[2]!, standardMatch[3] ?? "");
        continue;
      }
    }

    if (currentHeadingFile) {
      const headingLineMatch = SEARCH_HEADING_LINE_PATTERN.exec(scan);
      if (headingLineMatch) {
        recordHit(currentHeadingFile, headingLineMatch[1]!, headingLineMatch[2] ?? "");
        continue;
      }
    }

    if (SEARCH_HEADING_PATH_PATTERN.test(scan.trim())) {
      currentHeadingFile = scan.trim();
    } else if (scan.trim() === "--") {
      // Context separator in rg -C output; keep currentHeadingFile if set.
    } else {
      currentHeadingFile = undefined;
    }
  }

  if (productionHitCount === 0 && testHitCount === 0) {
    return undefined;
  }

  const sortBuckets = (map: Map<string, ParsedSearchBucket>): ParsedSearchBucket[] => {
    const all = [...map.values()];
    if (matchers.length === 0) return all;
    return [
      ...all.filter((b) => b.touched),
      ...all.filter((b) => !b.touched),
    ];
  };

  const prodList = sortBuckets(productionBuckets);
  const testList = sortBuckets(testBuckets);

  // Build balanced exact `file:line` lines so every matched file gets represented
  // before a single noisy file consumes the entire line budget.
  const pickBalancedLines = (buckets: readonly ParsedSearchBucket[], limit: number): {
    lines: string[];
    shownByFile: Map<string, number>;
  } => {
    const lines: string[] = [];
    const shownByFile = new Map<string, number>();
    if (buckets.length === 0) return { lines, shownByFile };
    const firstPassCap = buckets.length === 1
      ? limit
      : Math.max(3, Math.floor(limit / buckets.length));
    for (const bucket of buckets) {
      const take = Math.min(bucket.lines.length, firstPassCap, limit - lines.length);
      for (let i = 0; i < take; i++) {
        lines.push(bucket.lines[i]!);
      }
      shownByFile.set(bucket.filePath, take);
      if (lines.length >= limit) break;
    }
    if (lines.length < limit) {
      for (const bucket of buckets) {
        const already = shownByFile.get(bucket.filePath) ?? 0;
        for (let i = already; i < bucket.lines.length && lines.length < limit; i++) {
          lines.push(bucket.lines[i]!);
          shownByFile.set(bucket.filePath, i + 1);
        }
        if (lines.length >= limit) break;
      }
    }
    return { lines, shownByFile };
  };

  const sections: string[] = [];
  let topProductionLines: string[] = [];

  if (productionHitCount > 0) {
    const { lines: prodLines, shownByFile } = pickBalancedLines(prodList, maxProductionLines);
    topProductionLines = prodLines.slice(0, 6);

    // Reserve budget for the test summary footer so `__tests__/` counts are never starved.
    const testSummaryLines: string[] = [];
    if (testHitCount > 0) {
      testSummaryLines.push(
        `Test matches (__tests__/ & tests — ${testHitCount} hit${testHitCount === 1 ? "" : "s"} across ${testList.length} file${testList.length === 1 ? "" : "s"}):`,
      );
      const listed = testList.slice(0, maxTestFilesListed);
      for (const bucket of listed) {
        const touchedTag = bucket.touched ? " [touched]" : "";
        testSummaryLines.push(
          `- ${bucket.filePath}: ${bucket.totalHits} hit${bucket.totalHits === 1 ? "" : "s"}${touchedTag}`,
        );
      }
      if (testList.length > listed.length) {
        testSummaryLines.push(`- ... (+${testList.length - listed.length} more test files)`);
      }
    }
    const testSummaryText = testSummaryLines.join("\n");
    const testReserve = testSummaryText
      ? Math.min(utf8ByteLength(testSummaryText) + 2, Math.floor(maxBytes * 0.35))
      : 0;
    const prodBudget = Math.max(160, maxBytes - testReserve);

    const prodHeader = `Production matches (${productionHitCount} hit${productionHitCount === 1 ? "" : "s"} across ${prodList.length} file${prodList.length === 1 ? "" : "s"}):`;
    const prodOut: string[] = [prodHeader];
    let prodUsed = utf8ByteLength(prodHeader);
    let shownLines = 0;

    for (const line of prodLines) {
      const added = 1 + utf8ByteLength(line);
      if (prodUsed + added > prodBudget - 56) {
        break;
      }
      prodOut.push(line);
      prodUsed += added;
      shownLines++;
    }
    const remainingProdHits = Math.max(0, productionHitCount - shownLines);
    if (remainingProdHits > 0) {
      const truncatedFiles = prodList
        .filter((b) => (shownByFile.get(b.filePath) ?? 0) < b.totalHits)
        .length;
      const moreNote = truncatedFiles > 0
        ? `... (+${remainingProdHits} more production hits; use search_token_miser_output for exact lines)`
        : `... (+${remainingProdHits} more production hits)`;
      if (prodUsed + 1 + utf8ByteLength(moreNote) <= prodBudget) {
        prodOut.push(moreNote);
      }
    }
    sections.push(prodOut.join("\n"));

    if (testSummaryText) {
      sections.push(takeUtf8Prefix(testSummaryText, Math.max(120, maxBytes - utf8ByteLength(sections[0]!) - 2)));
    }
  } else {
    // No production hits (e.g., search intentionally scoped to `__tests__/`):
    // list exact `file:line` test hits directly so the result stays actionable.
    const { lines: testLines } = pickBalancedLines(testList, maxProductionLines);
    const header = `Production matches: 0 hits.\nTest matches (${testHitCount} hit${testHitCount === 1 ? "" : "s"} across ${testList.length} file${testList.length === 1 ? "" : "s"}):`;
    const out: string[] = [header];
    let used = utf8ByteLength(header);
    let shown = 0;
    for (const line of testLines) {
      const added = 1 + utf8ByteLength(line);
      if (used + added > maxBytes - 48) break;
      out.push(line);
      used += added;
      shown++;
    }
    const remaining = Math.max(0, testHitCount - shown);
    if (remaining > 0) {
      const more = `... (+${remaining} more test hits)`;
      if (used + 1 + utf8ByteLength(more) <= maxBytes) {
        out.push(more);
      }
    }
    sections.push(out.join("\n"));
  }

  return {
    productionFileCount: prodList.length,
    productionHitCount,
    testFileCount: testList.length,
    testHitCount,
    topProductionLines,
    text: takeUtf8Prefix(sections.join("\n\n"), maxBytes),
  };
}
