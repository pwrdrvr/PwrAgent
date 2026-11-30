import { randomUUID } from "node:crypto";
import { lstat, open, opendir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  estimateTokenCount,
  takeUtf8Prefix,
  tokenMiserProviderModelVisibleCapBytes,
  utf8ByteLength,
  type TokenMiserHelperUsage,
  type TokenMiserObjectMetadata,
} from "./token-miser-types.js";
import {
  TOKEN_MISER_OUTPUT_ENTRY_BYTES,
} from "./token-miser-output-cache.js";
import {
  AUTOMATIC_HELPER_INPUT_MAX_BYTES,
  type BoundedCommandHelper,
} from "./bounded-command-helper.js";
import {
  classifyAutomaticCommandKind,
  extractStructuredSearchSummary,
  extractTouchedFileDiagnostics,
  formatTouchedFileLabels,
  normalizeTouchedFilePath,
} from "./automatic-command-context.js";
import type { TokenMiserStagedObject, TokenMiserStore } from "./token-miser-store.js";
import { getMainLogger } from "../log.js";

const tokenMiserAutoLog = getMainLogger("pwragent:token-miser");

export type AutomaticCommandBackend = "acp:antigravity" | "claude";

export type AutomaticCommandEligibility =
  | { eligible: true; shellMode: "subshell" | "brace" }
  | { eligible: false; reason: string };

export const AUTOMATIC_TOKEN_MISER_DEFAULT_THRESHOLD_BYTES = 5_000;
export const AUTOMATIC_INSPECTION_PASS_THROUGH_CAP_BYTES = 10_240;

const MAX_WRAPPABLE_COMMAND_LENGTH = 32_768;
const MAX_ACTIVE_SLOTS = 32;
const MAX_TOUCHED_FILES_PER_TURN = 32;
const MAX_TOUCHED_FILE_TURNS = 256;
const DEFAULT_SLOT_TTL_MS = 2 * 60 * 60_000; // 2 hours: never unlink files under live long-running commands
const DEFAULT_MAX_WAIT_ITERATIONS = 640; // 640 * 25ms = 16s fail-open ceiling (covers 3s decision + 10s helper)
const DEFAULT_DIGEST_TARGET_BYTES = 2_400;
const OVER_CAP_DIGEST_TARGET_BYTES = 3_200;
const MIN_NET_SAVINGS_BYTES = 1_536;
const MIN_REDUCTION_RATIO = 0.4;
const MAX_REPETITION_PATTERNS = 2_048;
const MAX_REGEX_LINE_SCAN_CHARS = 512;
// Keep stored originals comfortably below TokenMiserOutputCache's 4 MiB entry
// cap (put() budgets ~3 bytes per ASCII char for UTF-8 + UTF-16).
const MAX_STORED_ORIGINAL_BYTES = Math.floor(TOKEN_MISER_OUTPUT_ENTRY_BYTES / 4);

// eslint-disable-next-line no-control-regex -- intentional ANSI CSI/OSC stripping for colored test/build output
const ANSI_ESCAPE_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/gu;
const INSTRUCTION_FILE_PATTERN = /(?:^|[/\\\s"'`])(?:(?:AGENTS|CLAUDE|SKILL|UI-THEME|pr-style|pull_request_template|[^/\\\s"'`]*style-guide)\.md|action\.ya?ml|(?:\.github[/\\]+(?:PULL_REQUEST_TEMPLATE|ISSUE_TEMPLATE|workflows)|(?:\.github[/\\]+)?workflow-templates)[/\\]+[^\s"'`;&|]+\.(?:md|ya?ml))(?=$|[\s"'`\\;,)}\]])/i;
const PROTECTED_READ_PATTERN = /\b(?:cat|head|tail|sed|nl|bat|less|more)\b[^;\n|&]*/gi;
const LITERAL_FILE_READ_PATTERN = /^(?:cat|(?:head|tail)(?:\s+(?:-[nc]\s+\d+|-\d+))?|sed\s+-n\s+(?:'[^']+'|"[^"]+"|\d+(?:,\d+)?p)|nl(?:\s+-(?:[a-z]+(?:\s+\d+)?|[a-z]+\s+[a-z0-9_]+))*|bat(?:\s+--[a-z-]+(?:=\S+)?)*)\s+(?:--\s+)?(?:"[^"\\$`]+"|'[^']+'|[^\s"'\\$`;&|<>*?{}[\]()]+)\s*$/;
const LEADING_ENV_ASSIGNMENTS_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*/;
const INSPECTION_SEGMENT_PATTERN = /^(?:git\s+(?:(?:-[Cc]|--git-dir|--work-tree)(?:\s+\S+|=\S+)\s+)*(?:diff|show|status|log|branch|blame|ls-files|rev-parse|shortlog)\b|(?:rg|grep|egrep|fgrep|ag|ack|fd|find|ls|tree|sed|awk|nl|wc|stat|file|which|type|cat|head|tail|bat)\b)/;
const SIMPLE_CD_SEGMENT_PATTERN = /^cd(?:\s+(?:'[^']*'|"[^"]*"|[^\s;&|]+))?\s*$/;
const ZERO_TESTS_PATTERN = /\b(?:0\s+(?:tests?|passed|specs?)\b|no tests? (?:found|matched|ran|run))/i;
const INTERACTIVE_COMMAND_PATTERN = /^(?:sudo\s+)?(?:vim|nvim|vi|nano|emacs|less|more|top|htop|man|ssh|tmux|screen|irb|pry|sqlite3)\b/i;
const SHELL_STATE_ONLY_PATTERN = /^(?:cd|export|unset|alias|unalias|source|\.)(?:\s|$)/;
const SHELL_STATE_MUTATION_PATTERN = /(?:^|[;&|\n]\s*)(?:cd(?:\s|[;&|\n]|$)|(?:export|unset|alias|unalias|source|\.)\s)/;
const SHELL_EXIT_OR_EXEC_PATTERN = /(?:^|[;&|(\n]\s*)(?:exit|exec)\b/;
const BRACE_UNSAFE_SHELL_MUTATION_PATTERN = /(?:^|[;&|(\n]\s*)(?:(?:export\s+)?(?:PATH|IFS)=|unset\s+(?:-[fv]\s+)*(?:PATH|IFS)\b|set\s+(?:[^;\n|&]*\s)?(?:-[a-zA-Z]*[eu][a-zA-Z]*|-o\s+(?:errexit|nounset|noclobber)\b))/;
const TRAILING_BACKSLASH_PATTERN = /(?:^|[^\\])(?:\\\\)*\\$/;
const BACKGROUND_AMPERSAND_PATTERN = /(?:^|[^&>])&\s*$/;
const FAILURE_LINE_PATTERN = /(?:^\s*(?:[✗×✖]|not ok\b|FAIL\b|FAILED\b|--- FAIL:|ERROR\b|Traceback\b)|(?:AssertionError|ERR_ASSERTION|TypeError:|ReferenceError:|SyntaxError:|RangeError:|error TS\d+|error\[E\d+\]|expected:|actual:|operator:|failing tests:|panic:))/i;
const TEST_SUMMARY_LINE_PATTERN = /^(?:#\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|\s*(?:Test Files|Tests|Start at|Duration|Snapshots|Ran all test suites|PASS|FAIL)\b|ok\s+\d+|not ok\s+\d+)/i;

export function classifyAutomaticCommandEligibility(params: {
  command: string;
  backend: AutomaticCommandBackend;
  isDaemon?: boolean;
  runInBackground?: boolean;
  platform?: NodeJS.Platform;
}): AutomaticCommandEligibility {
  if ((params.platform ?? process.platform) === "win32") {
    return { eligible: false, reason: "unsupported_platform" };
  }
  if (params.isDaemon || params.runInBackground) {
    return { eligible: false, reason: "background_or_daemon" };
  }
  const trimmed = params.command.trim();
  if (!trimmed || trimmed.length > MAX_WRAPPABLE_COMMAND_LENGTH || trimmed.includes("\0")) {
    return { eligible: false, reason: "invalid_command" };
  }
  if (TRAILING_BACKSLASH_PATTERN.test(trimmed)) {
    return { eligible: false, reason: "trailing_backslash" };
  }
  if (trimmed.includes("pwragent-tm-") || trimmed.includes("pwragent-capture-")) {
    return { eligible: false, reason: "already_wrapped" };
  }
  if (INTERACTIVE_COMMAND_PATTERN.test(trimmed)) {
    return { eligible: false, reason: "interactive_command" };
  }
  if (BACKGROUND_AMPERSAND_PATTERN.test(trimmed)) {
    return { eligible: false, reason: "background_ampersand" };
  }
  if (containsProtectedFileRead(trimmed)) {
    return { eligible: false, reason: "protected_file_read" };
  }
  if (LITERAL_FILE_READ_PATTERN.test(trimmed)) {
    return { eligible: false, reason: "literal_file_read" };
  }
  if (params.backend === "claude") {
    // Claude Code's Bash runs in a persistent shell where `cd` / `export`
    // persist across calls. Leave pure shell-state commands untouched, and
    // run stateful compound commands in a brace group unless they call exit
    // or mutate shell options/PATH/IFS that the wrapper itself relies on.
    if (SHELL_STATE_ONLY_PATTERN.test(trimmed) && !/[;&|\n]/.test(trimmed)) {
      return { eligible: false, reason: "shell_state_only" };
    }
    if (SHELL_STATE_MUTATION_PATTERN.test(trimmed)) {
      if (SHELL_EXIT_OR_EXEC_PATTERN.test(trimmed)) {
        return { eligible: false, reason: "shell_state_with_exit" };
      }
      if (BRACE_UNSAFE_SHELL_MUTATION_PATTERN.test(trimmed)) {
        return { eligible: false, reason: "shell_state_unsafe_for_brace" };
      }
      return { eligible: true, shellMode: "brace" };
    }
  }
  return { eligible: true, shellMode: "subshell" };
}

export function isInspectionCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const segments = splitShellControlSegments(trimmed);
  if (segments.length === 0) return false;
  let sawInspection = false;
  for (const segment of segments) {
    const withoutEnv = segment.replace(LEADING_ENV_ASSIGNMENTS_PATTERN, "").trim();
    if (!withoutEnv || SIMPLE_CD_SEGMENT_PATTERN.test(withoutEnv)) {
      continue;
    }
    const pipelineHead = firstUnquotedPipeSegment(withoutEnv).trim();
    if (!INSPECTION_SEGMENT_PATTERN.test(pipelineHead)) {
      return false;
    }
    sawInspection = true;
  }
  return sawInspection;
}

export function buildAutomaticCommandWrapper(params: {
  command: string;
  shellMode: "subshell" | "brace";
  outPath: string;
  donePath: string;
  respPath: string;
  readyPath: string;
  thresholdBytes?: number;
  maxWaitIterations?: number;
}): string {
  const threshold = Math.max(1, Math.floor(params.thresholdBytes ?? AUTOMATIC_TOKEN_MISER_DEFAULT_THRESHOLD_BYTES));
  const maxWait = Math.max(1, Math.floor(params.maxWaitIterations ?? DEFAULT_MAX_WAIT_ITERATIONS));
  const out = quotePosix(params.outPath);
  const done = quotePosix(params.donePath);
  const resp = quotePosix(params.respPath);
  const ready = quotePosix(params.readyPath);
  const openGroup = params.shellMode === "brace" ? "{ " : "( ";
  const closeGroup = params.shellMode === "brace" ? "}" : ")";
  return [
    `${openGroup}${params.command}`,
    `${closeGroup} >| ${out} 2>&1`,
    "__tm_rc=$?",
    `__tm_sz=$(command wc -c < ${out} 2>/dev/null | command tr -d '[:space:]')`,
    `if [ -n "$__tm_sz" ] && [ "$__tm_sz" -gt ${threshold} ]; then`,
    `  printf '%s\\n' "$__tm_rc" >| ${done}`,
    "  __tm_i=0",
    `  while [ ! -s ${ready} ] && [ "$__tm_i" -lt ${maxWait} ]; do`,
    "    command sleep 0.025 2>/dev/null || command sleep 1",
    "    __tm_i=$((__tm_i + 1))",
    "  done",
    `  if [ -s ${resp} ]; then`,
    `    command cat ${resp}`,
    "  else",
    `    command cat ${out}`,
    "  fi",
    "else",
    `  command cat ${out}`,
    "fi",
    '(exit "$__tm_rc")',
  ].join("\n");
}

export function buildDeterministicCommandDigest(params: {
  command: string;
  exitCode?: number;
  output: string;
  originalBytes?: number;
  handle: string;
  providerCapBytes: number;
  maxDigestBytes?: number;
  minNetSavingsBytes?: number;
  minReductionRatio?: number;
  prefixNote?: string;
  touchedFiles?: readonly string[];
}): {
  text: string;
  summary: string;
  usefulDetails: string[];
  originalBytes: number;
  replacementBytes: number;
  totalLines: number;
  repeatedLines: number;
  zeroTests: boolean;
  sample: string;
  detail: string;
} | undefined {
  const originalBytes = params.originalBytes ?? utf8ByteLength(params.output);
  const effectiveBaselineBytes = Math.min(originalBytes, params.providerCapBytes);
  const minNetSavings = params.minNetSavingsBytes ?? MIN_NET_SAVINGS_BYTES;
  const minReductionRatio = params.minReductionRatio ?? MIN_REDUCTION_RATIO;
  const maxBySavings = Math.max(0, effectiveBaselineBytes - minNetSavings);
  const maxByRatio = Math.floor(effectiveBaselineBytes * (1 - minReductionRatio));
  const maxDigestBytes = Math.min(
    params.maxDigestBytes ?? DEFAULT_DIGEST_TARGET_BYTES,
    maxBySavings,
    maxByRatio,
  );
  if (maxDigestBytes < 320) {
    return undefined;
  }

  const rawLines = params.output.split(/\r?\n/u);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const totalLines = rawLines.length;
  const isDiff = /^\s*git\s+diff\b/.test(params.command);
  const head: string[] = [];
  const diffHeaders: string[] = [];
  const failures: string[] = [];
  const summaries: string[] = [];
  const tail: string[] = [];
  const seenFailures = new Set<string>();
  const seenSummaries = new Set<string>();
  const repeatedPatternCounts = new Map<string, number>();

  let failureContextRemaining = 0;
  let totalRepeatedLines = 0;
  let lastNorm = "";

  const cleanLine = (raw: string): string =>
    raw.includes("\u001b") ? raw.replace(ANSI_ESCAPE_PATTERN, "") : raw;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const line = cleanLine(raw);
    const trimmed = line.trim();
    const scanPrefix = line.length > MAX_REGEX_LINE_SCAN_CHARS
      ? sliceUtf16Safe(line, MAX_REGEX_LINE_SCAN_CHARS)
      : line;
    let preview: string | undefined;
    const getPreview = (): string => (preview ??= takeUtf8Prefix(line, 240));

    if (trimmed.length > 0) {
      const norm = normalizeForRepetition(trimmed);
      if (norm) {
        const existing = repeatedPatternCounts.get(norm);
        if (existing !== undefined) {
          repeatedPatternCounts.set(norm, existing + 1);
          totalRepeatedLines++;
        } else if (norm === lastNorm) {
          totalRepeatedLines++;
        } else if (repeatedPatternCounts.size < MAX_REPETITION_PATTERNS) {
          repeatedPatternCounts.set(norm, 1);
        }
        lastNorm = norm;
      }

      if (head.length < 6) {
        const p = getPreview();
        if (head.length === 0 || head[head.length - 1] !== p) {
          head.push(p);
        }
      }
    }

    if (isDiff && diffHeaders.length < 24 && (line.startsWith("diff --git ") || line.startsWith("@@ "))) {
      diffHeaders.push(getPreview());
    }

    if (failures.length < 36 && FAILURE_LINE_PATTERN.test(scanPrefix)) {
      // Include up to 2 preceding non-repetitive context lines when entering a failure block.
      if (failureContextRemaining === 0) {
        for (let back = Math.max(0, i - 2); back < i; back++) {
          const prevClean = cleanLine(rawLines[back]!);
          if (!prevClean.trim()) continue;
          const ctx = takeUtf8Prefix(prevClean, 240);
          const ctxKey = `${back}:${ctx}`;
          if (!seenFailures.has(ctxKey) && failures.length < 36) {
            seenFailures.add(ctxKey);
            failures.push(ctx);
          }
        }
      }
      failureContextRemaining = 10;
    }

    if (failureContextRemaining > 0) {
      if (failures.length < 36) {
        const p = getPreview();
        const failKey = `${i}:${p}`;
        if (!seenFailures.has(failKey)) {
          seenFailures.add(failKey);
          failures.push(p);
        }
      }
      failureContextRemaining--;
    }

    if (summaries.length < 12 && TEST_SUMMARY_LINE_PATTERN.test(scanPrefix)) {
      const p = getPreview();
      if (!seenSummaries.has(p)) {
        seenSummaries.add(p);
        summaries.push(p);
      }
    }
  }

  // Collect tail in reverse so we touch at most O(14) lines instead of running
  // takeUtf8Prefix + Array.shift on every line of a multi-megabyte output.
  for (let i = rawLines.length - 1; i >= 0 && tail.length < 14; i--) {
    const line = cleanLine(rawLines[i]!);
    if (!line.trim()) continue;
    const p = takeUtf8Prefix(line, 240);
    if (tail.length === 0 || tail[tail.length - 1] !== p) {
      tail.push(p);
    }
  }
  tail.reverse();

  const commandLabel = takeUtf8Prefix(params.command.replace(/\s+/g, " ").trim(), 160);
  const exitText = params.exitCode !== undefined ? ` exited ${params.exitCode}` : "";
  const noiseNote = totalRepeatedLines >= 20
    ? ` (${totalRepeatedLines.toLocaleString("en-US")} repetitive lines collapsed)`
    : "";
  const header = `[Token Miser] ${commandLabel}${exitText} — ${totalLines.toLocaleString("en-US")} lines, ${originalBytes.toLocaleString("en-US")} bytes${noiseNote}.`;
  const footer = `Output reference: ${params.handle} (use read_token_miser_output or search_token_miser_output with objectId "${params.handle}" for exact lines)`;

  const commandKind = classifyAutomaticCommandKind(params.command);
  const wantsStructuredSearch = commandKind === "search"
    && (originalBytes > AUTOMATIC_INSPECTION_PASS_THROUGH_CAP_BYTES || originalBytes > params.providerCapBytes);
  const wantsTouchedDiagnostics = Boolean(params.touchedFiles?.length)
    && (commandKind === "lint_test_build" || originalBytes > AUTOMATIC_HELPER_INPUT_MAX_BYTES);
  const cleanedLines = (wantsStructuredSearch || wantsTouchedDiagnostics)
    ? (params.output.includes("\u001b") ? rawLines.map(cleanLine) : rawLines)
    : undefined;
  const touchedDiagnostics = wantsTouchedDiagnostics && cleanedLines
    ? extractTouchedFileDiagnostics({
        lines: cleanedLines,
        touchedFiles: params.touchedFiles!,
        completeOutputScanned: originalBytes <= utf8ByteLength(params.output),
        maxBytes: Math.min(1_800, maxDigestBytes),
      })
    : undefined;
  const structuredSearch = wantsStructuredSearch && cleanedLines
    ? extractStructuredSearchSummary({
        lines: cleanedLines,
        touchedFiles: params.touchedFiles,
        maxBytes: Math.min(2_400, maxDigestBytes),
      })
    : undefined;

  const sections: string[] = [];
  if (params.prefixNote?.trim()) {
    sections.push(params.prefixNote.trim());
  }
  if (touchedDiagnostics) {
    if (touchedDiagnostics.matchedLineCount > 0) {
      sections.push(touchedDiagnostics.text);
    } else if (
      !params.prefixNote?.includes(touchedDiagnostics.statusLine)
      && !params.prefixNote?.toLowerCase().includes("0 warnings/errors in touched files")
    ) {
      sections.push(`Touched-file status: ${touchedDiagnostics.statusLine}`);
    }
  }
  if (structuredSearch) {
    sections.push(structuredSearch.text);
  }
  if (failures.length > 0) {
    sections.push(`Errors / failures:\n${failures.join("\n")}`);
  }
  if (summaries.length > 0) {
    sections.push(`Summary lines:\n${summaries.join("\n")}`);
  }
  if (diffHeaders.length > 0) {
    sections.push(`Changed hunks:\n${diffHeaders.join("\n")}`);
  }
  if (!structuredSearch && head.length > 0) {
    sections.push(`Head:\n${head.join("\n")}`);
  }
  if (!structuredSearch && tail.length > 0) {
    sections.push(`Tail:\n${tail.join("\n")}`);
  }

  const fixedOverhead = utf8ByteLength(header) + utf8ByteLength(footer) + 4;
  const bodyBudget = maxDigestBytes - fixedOverhead;
  if (bodyBudget < 120) {
    return undefined;
  }

  const body = assembleBoundedSections(sections, bodyBudget);
  const text = `${header}\n\n${body}\n\n${footer}`;
  const replacementBytes = utf8ByteLength(text);
  if (replacementBytes > effectiveBaselineBytes - minNetSavings || replacementBytes > maxByRatio) {
    return undefined;
  }

  const summary = params.prefixNote?.trim()
    ? takeUtf8Prefix(params.prefixNote.trim(), 320)
    : touchedDiagnostics
      ? takeUtf8Prefix(`${commandLabel}${exitText}: ${touchedDiagnostics.statusLine}`, 320)
      : `${commandLabel}${exitText}: ${totalLines} lines (${originalBytes} bytes) reduced to ${replacementBytes} bytes.`;
  const usefulDetails = [
    ...(touchedDiagnostics ? [touchedDiagnostics.statusLine] : []),
    ...(structuredSearch ? structuredSearch.topProductionLines.slice(0, 3) : []),
    ...failures.slice(0, 4),
    ...summaries.slice(0, 2),
  ].slice(0, 6);
  const zeroTests = summaries.some((line) => ZERO_TESTS_PATTERN.test(line))
    || tail.some((line) => ZERO_TESTS_PATTERN.test(line));
  const sample = takeUtf8Prefix(
    [...head.slice(0, 4), ...failures.slice(0, 4), ...tail.slice(-4)].join("\n"),
    512,
  );
  const detail = takeUtf8Prefix(
    [
      ...(touchedDiagnostics ? [`Touched files: ${touchedDiagnostics.statusLine}`] : []),
      ...(failures.length > 0 ? [`Failures:\n${failures.join("\n")}`] : []),
      ...(summaries.length > 0 ? [`Summary:\n${summaries.join("\n")}`] : []),
      ...(diffHeaders.length > 0 ? [`Diff headers:\n${diffHeaders.join("\n")}`] : []),
      ...(!structuredSearch && head.length > 0 ? [`Head:\n${head.join("\n")}`] : []),
      ...(!structuredSearch && tail.length > 0 ? [`Tail:\n${tail.join("\n")}`] : []),
    ].join("\n\n"),
    2_048,
  );

  return {
    text,
    summary,
    usefulDetails,
    originalBytes,
    replacementBytes,
    totalLines,
    repeatedLines: totalRepeatedLines,
    zeroTests,
    sample,
    detail,
  };
}

type ActiveSlot = {
  slotId: string;
  backend: AutomaticCommandBackend;
  threadId: string;
  turnId: string;
  toolUseId: string;
  toolName: string;
  originalCommand: string;
  wrappedCommand: string;
  outPath: string;
  donePath: string;
  respPath: string;
  readyPath: string;
  createdAt: number;
  pollTimer?: NodeJS.Timeout;
  ttlTimer?: NodeJS.Timeout;
  processing?: Promise<void>;
  processed: boolean;
  confirming: boolean;
  closed: boolean;
  handle?: string;
  staged?: TokenMiserStagedObject;
  deliveredText?: string;
  passThrough?: boolean;
  abortController: AbortController;
  recordStandaloneHelperUsage?: () => Promise<void>;
};

export type AutomaticCommandTokenMiserOptions = {
  store: TokenMiserStore;
  isEnabledForThread: (backend: AutomaticCommandBackend, threadId: string) => Promise<boolean>;
  resolveParentModel?: (backend: AutomaticCommandBackend, threadId: string) => Promise<{
    model?: string;
    serviceTier?: string;
  } | undefined>;
  resolveHelper?: (params: {
    backend: AutomaticCommandBackend;
    threadId: string;
    turnId: string;
  }) => BoundedCommandHelper | undefined;
  onInterceptionStored?: (metadata: TokenMiserObjectMetadata) => void | Promise<void>;
  thresholdBytes?: number;
  platform?: NodeJS.Platform;
  slotTtlMs?: number;
};

export class AutomaticCommandTokenMiser {
  private readonly slots = new Map<string, ActiveSlot>();
  private readonly touchedFilesByTurn = new Map<string, string[]>();
  private closed = false;
  private nextSweepAt = 0;
  private sweep?: Promise<void>;
  private readonly thresholdBytes: number;
  private readonly slotTtlMs: number;

  constructor(private readonly options: AutomaticCommandTokenMiserOptions) {
    this.thresholdBytes = options.thresholdBytes ?? AUTOMATIC_TOKEN_MISER_DEFAULT_THRESHOLD_BYTES;
    this.slotTtlMs = options.slotTtlMs ?? DEFAULT_SLOT_TTL_MS;
  }

  get activeSlotCount(): number {
    return this.slots.size;
  }

  private slotKey(backend: AutomaticCommandBackend, threadId: string, toolUseId: string): string {
    return JSON.stringify([backend, threadId, toolUseId]);
  }

  private turnKey(backend: AutomaticCommandBackend, threadId: string, turnId: string): string {
    return JSON.stringify([backend, threadId, turnId]);
  }

  /**
   * Records edited or written file paths for an active turn in memory only
   * (zero SQLite writes). Bounded per turn and across turns.
   */
  recordTouchedFiles(params: {
    backend: AutomaticCommandBackend;
    threadId: string;
    turnId: string;
    paths: readonly string[];
  }): void {
    if (this.closed || !params.threadId || !params.turnId || params.paths.length === 0) {
      return;
    }
    const key = this.turnKey(params.backend, params.threadId, params.turnId);
    const existing = this.touchedFilesByTurn.get(key) ?? [];
    let changed = false;
    for (const rawPath of params.paths) {
      const normalized = normalizeTouchedFilePath(rawPath);
      if (!normalized) continue;
      const existingIndex = existing.indexOf(normalized);
      if (existingIndex !== -1) {
        existing.splice(existingIndex, 1);
      }
      existing.push(normalized);
      if (existing.length > MAX_TOUCHED_FILES_PER_TURN) {
        existing.shift();
      }
      changed = true;
    }
    if (!changed) return;
    // Refresh Map insertion order so FIFO eviction drops the stalest turns.
    this.touchedFilesByTurn.delete(key);
    this.touchedFilesByTurn.set(key, existing);
    while (this.touchedFilesByTurn.size > MAX_TOUCHED_FILE_TURNS) {
      const oldest = this.touchedFilesByTurn.keys().next().value;
      if (typeof oldest !== "string") break;
      this.touchedFilesByTurn.delete(oldest);
    }
  }

  getTouchedFiles(
    backend: AutomaticCommandBackend,
    threadId: string,
    turnId: string,
  ): readonly string[] {
    if (!threadId || !turnId) return [];
    const entries = this.touchedFilesByTurn.get(this.turnKey(backend, threadId, turnId));
    return entries ? [...entries] : [];
  }

  getOriginalCommand(
    backend: AutomaticCommandBackend,
    threadId: string,
    toolUseId: string,
  ): string | undefined {
    return this.slots.get(this.slotKey(backend, threadId, toolUseId))?.originalCommand;
  }

  async prepareCommand(params: {
    backend: AutomaticCommandBackend;
    threadId: string;
    turnId: string;
    toolUseId: string;
    toolName: string;
    command: string;
    isDaemon?: boolean;
    runInBackground?: boolean;
  }): Promise<{ wrappedCommand: string; originalCommand: string; slotId: string } | undefined> {
    if (this.closed || !params.threadId || !params.turnId || !params.toolUseId) {
      return undefined;
    }
    const eligibility = classifyAutomaticCommandEligibility({
      command: params.command,
      backend: params.backend,
      isDaemon: params.isDaemon,
      runInBackground: params.runInBackground,
      platform: this.options.platform,
    });
    if (!eligibility.eligible) {
      return undefined;
    }
    if (!await this.options.isEnabledForThread(params.backend, params.threadId).catch(() => false)) {
      return undefined;
    }
    if (this.closed || this.slots.size >= MAX_ACTIVE_SLOTS) {
      return undefined;
    }

    if (!this.sweep && Date.now() >= this.nextSweepAt) {
      this.sweep = removeAbandonedAutomaticSlots(this.slotTtlMs)
        .then(() => { this.nextSweepAt = Date.now() + this.slotTtlMs; })
        .catch(() => {})
        .finally(() => { this.sweep = undefined; });
    }

    const key = this.slotKey(params.backend, params.threadId, params.toolUseId);
    const existing = this.slots.get(key);
    if (existing) {
      await this.disposeSlot(key, existing, true);
    }

    const slotId = randomUUID();
    const base = path.join(tmpdir(), `pwragent-tm-${process.pid}-${slotId}`);
    const outPath = `${base}.out`;
    const donePath = `${base}.done`;
    const respPath = `${base}.resp`;
    const readyPath = `${base}.ready`;

    try {
      const handles = await Promise.all([
        open(outPath, "wx", 0o600),
        open(donePath, "wx", 0o600),
        open(respPath, "wx", 0o600),
        open(readyPath, "wx", 0o600),
      ]);
      await Promise.all(handles.map((handle) => handle.close()));
    } catch {
      await cleanupSlotFiles({ outPath, donePath, respPath, readyPath });
      return undefined;
    }

    const wrappedCommand = buildAutomaticCommandWrapper({
      command: params.command,
      shellMode: eligibility.shellMode,
      outPath,
      donePath,
      respPath,
      readyPath,
      thresholdBytes: this.thresholdBytes,
    });

    const slot: ActiveSlot = {
      slotId,
      backend: params.backend,
      threadId: params.threadId,
      turnId: params.turnId,
      toolUseId: params.toolUseId,
      toolName: params.toolName,
      originalCommand: params.command,
      wrappedCommand,
      outPath,
      donePath,
      respPath,
      readyPath,
      createdAt: Date.now(),
      processed: false,
      confirming: false,
      closed: false,
      abortController: new AbortController(),
    };

    slot.ttlTimer = setTimeout(() => {
      void this.disposeSlot(key, slot, true);
    }, this.slotTtlMs);
    slot.ttlTimer.unref?.();

    this.slots.set(key, slot);
    this.schedulePoll(key, slot);

    return {
      slotId,
      wrappedCommand,
      originalCommand: params.command,
    };
  }

  private schedulePoll(key: string, slot: ActiveSlot): void {
    if (slot.closed || slot.processed || this.closed) {
      return;
    }
    const elapsed = Date.now() - slot.createdAt;
    const delayMs = elapsed < 1_000 ? 25 : elapsed < 5_000 ? 50 : elapsed < 20_000 ? 150 : 300;
    slot.pollTimer = setTimeout(() => {
      slot.pollTimer = undefined;
      if (slot.closed || slot.processed || this.closed) {
        return;
      }
      void this.pollDoneFile(key, slot);
    }, delayMs);
    slot.pollTimer.unref?.();
  }

  private async pollDoneFile(key: string, slot: ActiveSlot): Promise<void> {
    if (slot.closed || slot.processed || this.closed) {
      return;
    }
    try {
      const doneStat = await stat(slot.donePath);
      if (doneStat.size > 0) {
        const doneRaw = await readFile(slot.donePath, "utf8");
        if (doneRaw.includes("\n")) {
          slot.processed = true;
          slot.processing = this.processCompletedOutput(slot, doneRaw);
          await slot.processing;
          return;
        }
      }
    } catch {
      if (slot.closed) return;
    }
    this.schedulePoll(key, slot);
  }

  private async processCompletedOutput(slot: ActiveSlot, doneRaw: string): Promise<void> {
    let stagedForCleanup: TokenMiserStagedObject | undefined;
    let unbilledHelperUsage: (() => Promise<void>) | undefined;
    try {
      const parsedExit = Number.parseInt(doneRaw.trim(), 10);
      const exitCode = Number.isInteger(parsedExit) && parsedExit >= 0 && parsedExit <= 255
        ? parsedExit
        : 0;

      const outStat = await stat(slot.outPath);
      const originalBytes = outStat.size;
      if (originalBytes <= this.thresholdBytes || slot.closed) {
        if (!slot.closed) await writeReadyPassThrough(slot.readyPath);
        return;
      }

      const providerCapBytes = tokenMiserProviderModelVisibleCapBytes(slot.backend, { exitCode });
      const inspectionPassCapBytes = Math.min(providerCapBytes, AUTOMATIC_INSPECTION_PASS_THROUGH_CAP_BYTES);
      if (isInspectionCommand(slot.originalCommand) && originalBytes <= inspectionPassCapBytes) {
        if (!slot.closed) await writeReadyPassThrough(slot.readyPath);
        return;
      }

      const rawText = await readBoundedTextFile(slot.outPath, originalBytes, MAX_STORED_ORIGINAL_BYTES);
      if (slot.closed) {
        return;
      }

      const touchedFiles = this.getTouchedFiles(slot.backend, slot.threadId, slot.turnId);
      const touchedFileLabels = formatTouchedFileLabels(touchedFiles);
      const commandKind = classifyAutomaticCommandKind(slot.originalCommand);
      const handle = this.options.store.issueOutputHandle();
      const baseDigest = buildDeterministicCommandDigest({
        command: slot.originalCommand,
        exitCode,
        output: rawText,
        originalBytes,
        handle,
        providerCapBytes,
        ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
      });
      if (!baseDigest || slot.closed) {
        if (!slot.closed) await writeReadyPassThrough(slot.readyPath);
        return;
      }

      let digest = baseDigest;
      let helperUsage: TokenMiserHelperUsage | undefined;
      const helper = this.options.resolveHelper?.({
        backend: slot.backend,
        threadId: slot.threadId,
        turnId: slot.turnId,
      });
      if (!helper && this.options.resolveHelper) {
        tokenMiserAutoLog.info("Token Miser automatic reduction running without decision/helper policy", {
          backend: slot.backend,
          threadId: slot.threadId,
          bytes: originalBytes,
          providerCapBytes,
        });
      }
      if (helper?.evaluateAutomatic && !slot.closed) {
        const helperInput = buildAutomaticHelperInput({
          output: rawText,
          command: slot.originalCommand,
          digestDetail: baseDigest.detail,
          originalBytes,
          ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
          maxBytes: AUTOMATIC_HELPER_INPUT_MAX_BYTES,
        });
        const decision = await helper.evaluateAutomatic(
          {
            command: slot.originalCommand,
            exitCode,
            bytes: originalBytes,
            lines: baseDigest.totalLines,
            repeatedLines: baseDigest.repeatedLines,
            zeroTests: baseDigest.zeroTests,
            sample: baseDigest.sample,
            detail: baseDigest.detail,
            helperInput,
            providerCapBytes,
            commandKind,
            ...(touchedFileLabels.length > 0 ? { touchedFiles: touchedFileLabels } : {}),
          },
          slot.abortController.signal,
        ).catch(() => undefined);
        if (slot.closed) {
          await decision?.recordStandaloneUsage?.().catch(() => undefined);
          return;
        }
        if (decision?.action === "pass_through") {
          helperUsage = decision.helperUsage;
          unbilledHelperUsage = decision.recordStandaloneUsage;
          // Unblock the waiting shell immediately so the original output flows
          // through without waiting for ledger/parent-model metadata lookup.
          await writeReadyPassThrough(slot.readyPath);
          const parentModel = await this.options.resolveParentModel?.(
            slot.backend,
            slot.threadId,
          ).catch(() => undefined);
          if (slot.closed) {
            await unbilledHelperUsage?.().catch(() => undefined);
            unbilledHelperUsage = undefined;
            return;
          }
          const visibleCharacters = Math.min(originalBytes, providerCapBytes);
          const passSummary = decision.summary?.trim()
            || "Passed through unchanged after model evaluation.";
          const stagedPass = await this.options.store.stage({
            backend: slot.backend,
            threadId: slot.threadId,
            turnId: slot.turnId,
            toolUseId: slot.toolUseId,
            toolName: slot.toolName,
            output: "",
            baselineCharacters: originalBytes,
            baselineParentTokenCap: estimateTokenCount(providerCapBytes),
            replacementCharacters: visibleCharacters,
            summary: { summary: passSummary, usefulDetails: [] },
            disposition: "passed_through",
            ...(helperUsage ? { helperUsage } : {}),
            ...(parentModel?.model ? { parentModel: parentModel.model } : {}),
            ...(parentModel?.serviceTier ? { parentServiceTier: parentModel.serviceTier } : {}),
          });
          stagedForCleanup = stagedPass;
          await stagedPass.persist();
          if (slot.closed) {
            stagedForCleanup = undefined;
            await stagedPass.discard().catch(() => undefined);
            await unbilledHelperUsage?.().catch(() => undefined);
            unbilledHelperUsage = undefined;
            return;
          }
          slot.staged = stagedPass;
          slot.passThrough = true;
          slot.recordStandaloneHelperUsage = unbilledHelperUsage;
          unbilledHelperUsage = undefined;
          stagedForCleanup = undefined;
          return;
        }
        helperUsage = decision?.helperUsage;
        unbilledHelperUsage = decision?.recordStandaloneUsage;
        const prefixNote = decision?.summary ?? decision?.note;
        if (prefixNote) {
          const enrichedDigest = buildDeterministicCommandDigest({
            command: slot.originalCommand,
            exitCode,
            output: rawText,
            originalBytes,
            handle,
            providerCapBytes,
            maxDigestBytes: originalBytes > providerCapBytes
              ? OVER_CAP_DIGEST_TARGET_BYTES
              : undefined,
            prefixNote,
            ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
          });
          if (enrichedDigest) {
            digest = enrichedDigest;
          }
        }
      }

      const parentModel = await this.options.resolveParentModel?.(
        slot.backend,
        slot.threadId,
      ).catch(() => undefined);
      if (slot.closed) {
        await unbilledHelperUsage?.().catch(() => undefined);
        unbilledHelperUsage = undefined;
        return;
      }

      const staged = await this.options.store.stage({
        handle,
        backend: slot.backend,
        threadId: slot.threadId,
        turnId: slot.turnId,
        toolUseId: slot.toolUseId,
        toolName: slot.toolName,
        output: rawText,
        baselineCharacters: originalBytes,
        baselineParentTokenCap: estimateTokenCount(providerCapBytes),
        replacementCharacters: digest.replacementBytes,
        summary: {
          summary: digest.summary,
          usefulDetails: digest.usefulDetails,
        },
        disposition: "summarized",
        ...(helperUsage ? { helperUsage } : {}),
        ...(parentModel?.model ? { parentModel: parentModel.model } : {}),
        ...(parentModel?.serviceTier ? { parentServiceTier: parentModel.serviceTier } : {}),
      });
      stagedForCleanup = staged;
      await staged.persist();

      if (slot.closed) {
        stagedForCleanup = undefined;
        await staged.discard().catch(() => undefined);
        await unbilledHelperUsage?.().catch(() => undefined);
        unbilledHelperUsage = undefined;
        return;
      }

      await writeFile(slot.respPath, `${digest.text}\n`, { encoding: "utf8", mode: 0o600 });
      if (slot.closed) {
        stagedForCleanup = undefined;
        await staged.discard().catch(() => undefined);
        await unbilledHelperUsage?.().catch(() => undefined);
        unbilledHelperUsage = undefined;
        return;
      }

      slot.handle = handle;
      slot.staged = staged;
      slot.deliveredText = digest.text;
      slot.recordStandaloneHelperUsage = unbilledHelperUsage;
      unbilledHelperUsage = undefined;
      stagedForCleanup = undefined;

      await writeFile(slot.readyPath, "1\n", { encoding: "utf8", mode: 0o600 });
    } catch {
      if (stagedForCleanup) {
        await stagedForCleanup.discard().catch(() => undefined);
      }
      if (unbilledHelperUsage) {
        await unbilledHelperUsage().catch(() => undefined);
      }
      if (!slot.closed) {
        await writeReadyPassThrough(slot.readyPath);
      }
    }
  }

  /**
   * Confirms whether the provider actually delivered our reduced output to the
   * model. Commits Token Miser accounting ONLY when confirmed; otherwise
   * discards the staged object and cleans up temp files.
   */
  async confirmToolCompletion(params: {
    backend: AutomaticCommandBackend;
    threadId: string;
    toolUseId: string;
    output?: string;
    rejected?: boolean;
  }): Promise<boolean> {
    const key = this.slotKey(params.backend, params.threadId, params.toolUseId);
    const slot = this.slots.get(key);
    if (!slot || slot.confirming) {
      return false;
    }
    slot.confirming = true;
    if (slot.processing) {
      await slot.processing.catch(() => undefined);
    }
    const staged = slot.staged;
    const handle = slot.handle;
    const confirmed = Boolean(
      !params.rejected
      && staged
      && (
        slot.passThrough === true
        || (
          handle
          && typeof params.output === "string"
          && params.output.includes(`Output reference: ${handle} (`)
        )
      ),
    );
    const standaloneUsage = slot.recordStandaloneHelperUsage;
    slot.recordStandaloneHelperUsage = undefined;
    await this.disposeSlot(key, slot, !confirmed);
    if (confirmed && staged) {
      try {
        await staged.commit();
      } catch {
        await staged.discard().catch(() => undefined);
        await standaloneUsage?.().catch(() => undefined);
        return false;
      }
      try {
        await this.options.onInterceptionStored?.(staged.metadata);
      } catch (error) {
        tokenMiserAutoLog.warn("Token Miser post-commit callback failed", {
          backend: params.backend,
          threadId: params.threadId,
          objectId: staged.metadata.objectId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }
    await standaloneUsage?.().catch(() => undefined);
    return false;
  }

  /**
   * Reduces oversized output from a non-Bash Claude tool (such as Grep or Glob)
   * directly inside PostToolUse before model delivery.
   */
  async reducePostToolUseOutput(params: {
    backend: AutomaticCommandBackend;
    threadId: string;
    turnId: string;
    toolUseId: string;
    toolName: string;
    commandLabel: string;
    output: string;
  }): Promise<string | undefined> {
    if (
      this.closed
      || !params.threadId
      || !params.turnId
      || !params.toolUseId
      || utf8ByteLength(params.output) <= this.thresholdBytes
    ) {
      return undefined;
    }
    if (!await this.options.isEnabledForThread(params.backend, params.threadId).catch(() => false)) {
      return undefined;
    }
    const originalBytes = utf8ByteLength(params.output);
    const providerCapBytes = tokenMiserProviderModelVisibleCapBytes(params.backend);
    const touchedFiles = this.getTouchedFiles(params.backend, params.threadId, params.turnId);
    const touchedFileLabels = formatTouchedFileLabels(touchedFiles);
    const commandKind = classifyAutomaticCommandKind(params.commandLabel);
    const handle = this.options.store.issueOutputHandle();
    const baseDigest = buildDeterministicCommandDigest({
      command: params.commandLabel,
      output: params.output,
      originalBytes,
      handle,
      providerCapBytes,
      ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
    });
    if (!baseDigest) {
      return undefined;
    }
    let digest = baseDigest;
    let helperUsage: TokenMiserHelperUsage | undefined;
    let standaloneUsage: (() => Promise<void>) | undefined;
    const helper = this.options.resolveHelper?.({
      backend: params.backend,
      threadId: params.threadId,
      turnId: params.turnId,
    });
    if (helper?.evaluateAutomatic) {
      const controller = new AbortController();
      const helperInput = buildAutomaticHelperInput({
        output: params.output,
        command: params.commandLabel,
        digestDetail: baseDigest.detail,
        originalBytes,
        ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
        maxBytes: AUTOMATIC_HELPER_INPUT_MAX_BYTES,
      });
      const decision = await helper.evaluateAutomatic(
        {
          command: params.commandLabel,
          exitCode: 0,
          bytes: originalBytes,
          lines: baseDigest.totalLines,
          repeatedLines: baseDigest.repeatedLines,
          zeroTests: baseDigest.zeroTests,
          sample: baseDigest.sample,
          detail: baseDigest.detail,
          helperInput,
          providerCapBytes,
          commandKind,
          ...(touchedFileLabels.length > 0 ? { touchedFiles: touchedFileLabels } : {}),
        },
        controller.signal,
      ).catch(() => undefined);
      if (decision?.action === "pass_through") {
        const parentModel = await this.options.resolveParentModel?.(
          params.backend,
          params.threadId,
        ).catch(() => undefined);
        let committedMeta: TokenMiserObjectMetadata | undefined;
        try {
          const visibleCharacters = Math.min(originalBytes, providerCapBytes);
          const stagedPass = await this.options.store.stage({
            backend: params.backend,
            threadId: params.threadId,
            turnId: params.turnId,
            toolUseId: params.toolUseId,
            toolName: params.toolName,
            output: "",
            baselineCharacters: originalBytes,
            baselineParentTokenCap: estimateTokenCount(providerCapBytes),
            replacementCharacters: visibleCharacters,
            summary: {
              summary: decision.summary?.trim() || "Passed through unchanged after model evaluation.",
              usefulDetails: [],
            },
            disposition: "passed_through",
            ...(decision.helperUsage ? { helperUsage: decision.helperUsage } : {}),
            ...(parentModel?.model ? { parentModel: parentModel.model } : {}),
            ...(parentModel?.serviceTier ? { parentServiceTier: parentModel.serviceTier } : {}),
          });
          await stagedPass.commit();
          committedMeta = stagedPass.metadata;
        } catch {
          await decision.recordStandaloneUsage?.().catch(() => undefined);
        }
        if (committedMeta) {
          try {
            await this.options.onInterceptionStored?.(committedMeta);
          } catch (error) {
            tokenMiserAutoLog.warn("Token Miser post-commit callback failed", {
              backend: params.backend,
              threadId: params.threadId,
              objectId: committedMeta.objectId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return undefined;
      }
      helperUsage = decision?.helperUsage;
      standaloneUsage = decision?.recordStandaloneUsage;
      const prefixNote = decision?.summary ?? decision?.note;
      if (prefixNote) {
        const enrichedDigest = buildDeterministicCommandDigest({
          command: params.commandLabel,
          output: params.output,
          originalBytes,
          handle,
          providerCapBytes,
          maxDigestBytes: originalBytes > providerCapBytes
            ? OVER_CAP_DIGEST_TARGET_BYTES
            : undefined,
          prefixNote,
          ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
        });
        if (enrichedDigest) {
          digest = enrichedDigest;
        }
      }
    }
    const parentModel = await this.options.resolveParentModel?.(
      params.backend,
      params.threadId,
    ).catch(() => undefined);
    let committedMeta: TokenMiserObjectMetadata | undefined;
    try {
      const storedText = originalBytes > MAX_STORED_ORIGINAL_BYTES
        ? takeUtf8Prefix(params.output, MAX_STORED_ORIGINAL_BYTES)
        : params.output;
      const staged = await this.options.store.stage({
        handle,
        backend: params.backend,
        threadId: params.threadId,
        turnId: params.turnId,
        toolUseId: params.toolUseId,
        toolName: params.toolName,
        output: storedText,
        baselineCharacters: originalBytes,
        baselineParentTokenCap: estimateTokenCount(providerCapBytes),
        replacementCharacters: digest.replacementBytes,
        summary: {
          summary: digest.summary,
          usefulDetails: digest.usefulDetails,
        },
        disposition: "summarized",
        ...(helperUsage ? { helperUsage } : {}),
        ...(parentModel?.model ? { parentModel: parentModel.model } : {}),
        ...(parentModel?.serviceTier ? { parentServiceTier: parentModel.serviceTier } : {}),
      });
      await staged.commit();
      committedMeta = staged.metadata;
    } catch {
      await standaloneUsage?.().catch(() => undefined);
      return undefined;
    }
    try {
      await this.options.onInterceptionStored?.(committedMeta);
    } catch (error) {
      tokenMiserAutoLog.warn("Token Miser post-commit callback failed", {
        backend: params.backend,
        threadId: params.threadId,
        objectId: committedMeta.objectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return digest.text;
  }

  async discardToolCall(
    backend: AutomaticCommandBackend,
    threadId: string,
    toolUseId: string,
  ): Promise<void> {
    const key = this.slotKey(backend, threadId, toolUseId);
    const slot = this.slots.get(key);
    if (!slot) {
      return;
    }
    await this.disposeSlot(key, slot, true);
  }

  async endTurn(
    backend: AutomaticCommandBackend,
    threadId: string,
    turnId?: string,
  ): Promise<void> {
    if (turnId !== undefined) {
      this.touchedFilesByTurn.delete(this.turnKey(backend, threadId, turnId));
    } else {
      const prefix = JSON.stringify([backend, threadId]).slice(0, -1) + ",";
      for (const key of this.touchedFilesByTurn.keys()) {
        if (key.startsWith(prefix)) {
          this.touchedFilesByTurn.delete(key);
        }
      }
    }
    const matching: Array<[string, ActiveSlot]> = [];
    for (const entry of this.slots.entries()) {
      const slot = entry[1];
      if (
        !slot.confirming
        && slot.backend === backend
        && slot.threadId === threadId
        && (turnId === undefined || slot.turnId === turnId)
      ) {
        matching.push(entry);
      }
    }
    await Promise.all(matching.map(([key, slot]) => this.disposeSlot(key, slot, true)));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.touchedFilesByTurn.clear();
    const all = [...this.slots.entries()];
    await Promise.all(all.map(([key, slot]) => this.disposeSlot(key, slot, true)));
  }

  private async disposeSlot(key: string, slot: ActiveSlot, discardStaged: boolean): Promise<void> {
    if (this.slots.get(key) === slot) {
      this.slots.delete(key);
    }
    slot.closed = true;
    slot.abortController.abort();
    if (slot.pollTimer) {
      clearTimeout(slot.pollTimer);
      slot.pollTimer = undefined;
    }
    if (slot.ttlTimer) {
      clearTimeout(slot.ttlTimer);
      slot.ttlTimer = undefined;
    }
    if (slot.processing) {
      await slot.processing.catch(() => undefined);
    }
    if (discardStaged) {
      if (slot.staged) {
        const staged = slot.staged;
        slot.staged = undefined;
        await staged.discard().catch(() => undefined);
      }
      if (slot.recordStandaloneHelperUsage) {
        const recordUsage = slot.recordStandaloneHelperUsage;
        slot.recordStandaloneHelperUsage = undefined;
        await recordUsage().catch(() => undefined);
      }
    }
    await cleanupSlotFiles(slot);
  }
}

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

function containsProtectedFileRead(command: string): boolean {
  return [...command.matchAll(PROTECTED_READ_PATTERN)]
    .some((match) => INSTRUCTION_FILE_PATTERN.test(match[0]));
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

function normalizeForRepetition(line: string): string {
  if (!line) return "";
  const bounded = sliceUtf16Safe(line, 240);
  return sliceUtf16Safe(
    bounded
      .replace(/\b[0-9a-f]{8,}\b/gi, "<hex>")
      .replace(/\b\d+\b/g, "<n>"),
    120,
  );
}

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  const len = buf.length;
  if (len === 0) return buf;
  const minIndex = Math.max(0, len - 4);
  for (let i = len - 1; i >= minIndex; i--) {
    const byte = buf[i]!;
    if ((byte & 0x80) === 0) {
      return buf;
    }
    if ((byte & 0xc0) === 0x80) {
      continue;
    }
    const expected = (byte & 0xe0) === 0xc0
      ? 2
      : (byte & 0xf0) === 0xe0
        ? 3
        : (byte & 0xf8) === 0xf0
          ? 4
          : 1;
    return i + expected <= len ? buf : buf.subarray(0, i);
  }
  // 4+ trailing continuation bytes without a lead byte: drop the partial tail.
  return buf.subarray(0, minIndex);
}

function trimLeadingUtf8Continuations(buf: Buffer): Buffer {
  let start = 0;
  const limit = Math.min(3, buf.length);
  while (start < limit && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return start > 0 ? buf.subarray(start) : buf;
}

function assembleBoundedSections(sections: readonly string[], budgetBytes: number): string {
  const chosen: string[] = [];
  let used = 0;
  for (const section of sections) {
    const sep = chosen.length > 0 ? 2 : 0;
    const bytes = utf8ByteLength(section);
    if (used + sep + bytes <= budgetBytes) {
      chosen.push(section);
      used += sep + bytes;
      continue;
    }
    const remaining = budgetBytes - used - sep;
    if (remaining >= 120) {
      chosen.push(`${takeUtf8Prefix(section, remaining - 14)}\n… truncated`);
    }
    break;
  }
  return chosen.join("\n\n");
}

async function readBoundedTextFile(
  filePath: string,
  totalBytes: number,
  maxBytes: number,
): Promise<string> {
  if (totalBytes <= maxBytes) {
    return await readFile(filePath, "utf8");
  }
  // Keep head + tail aligned to UTF-8 code-point boundaries so failure
  // assertions at the end are preserved without introducing U+FFFD corruption
  // on CJK, Arabic, or emoji output.
  const handle = await open(filePath, "r");
  try {
    const headBytes = Math.floor(maxBytes * 0.25);
    const tailBytes = maxBytes - headBytes;
    const headBuf = Buffer.allocUnsafe(headBytes);
    const tailBuf = Buffer.allocUnsafe(tailBytes);
    const headRead = await handle.read(headBuf, 0, headBytes, 0);
    const tailRead = await handle.read(tailBuf, 0, tailBytes, Math.max(0, totalBytes - tailBytes));
    const headSlice = trimIncompleteTrailingUtf8(headBuf.subarray(0, headRead.bytesRead));
    const tailSlice = trimLeadingUtf8Continuations(tailBuf.subarray(0, tailRead.bytesRead));
    const headText = headSlice.toString("utf8");
    const tailText = tailSlice.toString("utf8");
    const omitted = Math.max(0, totalBytes - headSlice.length - tailSlice.length);
    return `${headText}\n[... ${omitted.toLocaleString("en-US")} bytes omitted from in-memory capture ...]\n${tailText}`;
  } finally {
    await handle.close();
  }
}

export function buildAutomaticHelperInput(params: {
  output: string;
  command?: string;
  digestDetail?: string;
  touchedFiles?: readonly string[];
  originalBytes?: number;
  maxBytes?: number;
}): string {
  const maxBytes = Math.max(512, Math.floor(params.maxBytes ?? AUTOMATIC_HELPER_INPUT_MAX_BYTES));
  const cleaned = params.output.includes("\u001b")
    ? params.output.replace(ANSI_ESCAPE_PATTERN, "")
    : params.output;
  const cleanedBuf = Buffer.from(cleaned, "utf8");
  const commandKind = params.command ? classifyAutomaticCommandKind(params.command) : "general";
  const needsSearchSummary = commandKind === "search"
    && (cleanedBuf.length > AUTOMATIC_INSPECTION_PASS_THROUGH_CAP_BYTES || cleanedBuf.length > maxBytes);
  const needsTouchedScan = Boolean(params.touchedFiles?.length)
    && (commandKind === "lint_test_build" || cleanedBuf.length > maxBytes);

  if (!needsSearchSummary && !needsTouchedScan && cleanedBuf.length <= maxBytes) {
    return cleaned;
  }

  const prioritySections: string[] = [];
  if (needsSearchSummary || needsTouchedScan) {
    const cleanedLines = cleaned.split(/\r?\n/u);
    if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] === "") {
      cleanedLines.pop();
    }
    if (needsTouchedScan) {
      const touchedBudget = Math.max(256, Math.min(6_144, Math.floor(maxBytes / 4)));
      const touchedDiag = extractTouchedFileDiagnostics({
        lines: cleanedLines,
        touchedFiles: params.touchedFiles!,
        completeOutputScanned: params.originalBytes === undefined
          || params.originalBytes <= utf8ByteLength(params.output),
        maxLines: 48,
        maxBytes: touchedBudget,
      });
      if (touchedDiag) {
        prioritySections.push(`Touched-file check (scanned before truncation):\n${touchedDiag.text}`);
      }
    }
    if (needsSearchSummary) {
      const searchBudget = Math.max(320, Math.min(8_192, Math.floor(maxBytes / 3)));
      const searchSummary = extractStructuredSearchSummary({
        lines: cleanedLines,
        touchedFiles: params.touchedFiles,
        maxProductionLines: 60,
        maxTestFilesListed: 16,
        maxBytes: searchBudget,
      });
      if (searchSummary) {
        prioritySections.push(
          `Structured search summary (production file:line hits first; tests summarized separately):\n${searchSummary.text}`,
        );
      }
    }
  }

  const rawPriorityHeader = prioritySections.length > 0
    ? `${prioritySections.join("\n\n")}\n\n`
    : "";
  const priorityCap = Math.max(256, Math.floor(maxBytes / 2));
  const priorityHeader = rawPriorityHeader
    ? (Buffer.byteLength(rawPriorityHeader, "utf8") <= priorityCap
        ? rawPriorityHeader
        : `${takeUtf8Prefix(rawPriorityHeader.trimEnd(), priorityCap - 2)}\n\n`)
    : "";

  if (!priorityHeader && cleanedBuf.length <= maxBytes) {
    return cleaned;
  }
  if (priorityHeader && Buffer.byteLength(priorityHeader, "utf8") + 12 + cleanedBuf.length <= maxBytes) {
    return `${priorityHeader}Raw output:\n${cleaned}`;
  }

  const detailHeader = params.digestDetail?.trim()
    ? `Extracted diagnostics:\n${takeUtf8Prefix(params.digestDetail.trim(), Math.min(4_096, Math.floor(maxBytes / 6)))}\n\n`
    : "";
  const prefixBlock = `${priorityHeader}${detailHeader}Raw output excerpt:\n`;
  const prefixBytes = Buffer.byteLength(prefixBlock, "utf8");
  const separatorReserve = 96;
  const remaining = Math.max(128, maxBytes - prefixBytes - separatorReserve);
  const headBudget = Math.floor(remaining * 0.55);
  const tailBudget = Math.max(64, remaining - headBudget);
  const headSlice = trimIncompleteTrailingUtf8(cleanedBuf.subarray(0, headBudget));
  const tailSlice = trimLeadingUtf8Continuations(
    cleanedBuf.subarray(Math.max(headSlice.length, cleanedBuf.length - tailBudget)),
  );
  const omitted = Math.max(0, cleanedBuf.length - headSlice.length - tailSlice.length);
  const marker = `\n[... ${omitted.toLocaleString("en-US")} bytes omitted from middle ...]\n`;
  return takeUtf8Prefix(
    `${prefixBlock}${headSlice.toString("utf8")}${marker}${tailSlice.toString("utf8")}`,
    maxBytes,
  );
}

async function writeReadyPassThrough(readyPath: string): Promise<void> {
  try {
    await writeFile(readyPath, "pass\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    // Slot may already be cleaned up.
  }
}

async function cleanupSlotFiles(paths: {
  outPath: string;
  donePath: string;
  respPath: string;
  readyPath: string;
}): Promise<void> {
  await Promise.all([
    unlink(paths.outPath).catch(() => {}),
    unlink(paths.donePath).catch(() => {}),
    unlink(paths.respPath).catch(() => {}),
    unlink(paths.readyPath).catch(() => {}),
  ]);
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function removeAbandonedAutomaticSlots(ttlMs: number): Promise<void> {
  const directory = tmpdir();
  const cutoff = Date.now() - ttlMs;
  for await (const entry of await opendir(directory)) {
    if (!entry.isFile()) continue;
    const match = /^pwragent-tm-([1-9]\d*)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:out|done|resp|ready)$/u.exec(entry.name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    const filename = path.join(directory, entry.name);
    const info = await lstat(filename).catch(() => undefined);
    if (info?.isFile() && info.uid === process.getuid?.() && info.birthtimeMs < cutoff) {
      await unlink(filename).catch(() => {});
    }
  }
}
