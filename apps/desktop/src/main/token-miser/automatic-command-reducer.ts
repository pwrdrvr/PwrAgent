import { randomUUID } from "node:crypto";
import { lstat, open, opendir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  estimateTokenCount,
  takeUtf8Prefix,
  takeUtf8Suffix,
  tokenMiserProviderModelVisibleCapBytes,
  utf8ByteLength,
  type TokenMiserGateScores,
  type TokenMiserHelperRouteReason,
  type TokenMiserHelperUsage,
  type TokenMiserObjectMetadata,
  type TokenMiserSummarySource,
} from "./token-miser-types.js";
import {
  TOKEN_MISER_OUTPUT_ENTRY_BYTES,
} from "./token-miser-output-cache.js";
import {
  AUTOMATIC_HELPER_INPUT_MAX_BYTES,
  AUTOMATIC_HELPER_ROUTING_THRESHOLD_BYTES,
  AUTOMATIC_HELPER_TIMEOUT_MS,
  GATE_TIMEOUT_MS,
  type BoundedCommandHelper,
} from "./bounded-command-helper.js";
import type { TokenMiserStagedObject, TokenMiserStore } from "./token-miser-store.js";
import { getMainLogger } from "../log.js";

const tokenMiserAutoLog = getMainLogger("pwragent:token-miser");

export type AutomaticCommandBackend = "acp:antigravity" | "acp:opencode" | "claude" | "codex";

export type AutomaticCommandEligibility =
  | { eligible: true; shellMode: "subshell" | "brace" }
  | { eligible: false; reason: string };

export const AUTOMATIC_TOKEN_MISER_DEFAULT_THRESHOLD_BYTES = 5_000;
export const AUTOMATIC_INSPECTION_PASS_THROUGH_CAP_BYTES = 10_240;

const MAX_WRAPPABLE_COMMAND_LENGTH = 32_768;
const MAX_ACTIVE_SLOTS = 32;
const MAX_REMEMBERED_ORIGINAL_COMMANDS = 512;
const DEFAULT_SLOT_TTL_MS = 2 * 60 * 60_000; // 2 hours: never unlink files under live long-running commands
const WRAPPER_POLL_INTERVAL_MS = 25;
const WRAPPER_WAIT_HEADROOM_MS = 3_000;
// Fail-open ceiling: covers decision gate + automatic helper + headroom (3s + 30s + 3s = 36s).
export const DEFAULT_MAX_WAIT_ITERATIONS = Math.ceil(
  (GATE_TIMEOUT_MS + AUTOMATIC_HELPER_TIMEOUT_MS + WRAPPER_WAIT_HEADROOM_MS)
  / WRAPPER_POLL_INTERVAL_MS,
);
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
const LITERAL_FILE_READ_PATTERN = /^(?:cat(?:\s+-[nb]+)?|(?:head|tail)(?:\s+(?:-[nc]\s*[+]?\d+|-\d+))?|sed\s+-n\s+(?:'[^']+'|"[^"\\$`]+"|\d+(?:,\d+)?p)|nl(?:\s+-[a-z]+(?:\s+[a-z0-9_]+)?)*|bat(?:\s+--[a-z-]+(?:=\S+)?)*)\s+(?:--\s+)?(?:"[^"\\$`]+"|'[^']+'|[^\s"'\\$`;&|<>*?{}[\]()]+)\s*$/;
const LITERAL_FILE_READ_SLICER_PATTERN = /^(?:(?:head|tail)(?:\s+(?:-[nc]\s*[+]?\d+|-\d+))?|sed\s+-n\s+(?:'[^']+'|"[^"\\$`]+"|\d+(?:,\d+)?p)|nl(?:\s+-[a-z]+(?:\s+[a-z0-9_]+)?)*)\s*$/;
const INSPECTION_SEGMENT_PATTERN = /^(?:git\s+(?:(?:-[Cc]|--git-dir|--work-tree)(?:\s+\S+|=\S+)\s+)*(?:diff|show|status|log|branch|blame|ls-files|rev-parse|shortlog)\b|(?:rg|grep|egrep|fgrep|ag|ack|fd|find|ls|tree|sed|awk|nl|wc|stat|file|which|type|cat|head|tail|bat)\b)/;
const GIT_DIFF_SEGMENT_PATTERN = /^git\s+(?:(?:-[Cc]|--git-dir|--work-tree)(?:\s+\S+|=\S+)\s+)*diff\b/;
const SIMPLE_CD_SEGMENT_PATTERN = /^cd(?:\s+(?:'[^']*'|"[^"]*"|[^\s;&|]+))?\s*$/;
const SIMPLE_NOOP_FALLBACK_SEGMENT_PATTERN = /^(?:true|:)\s*$/;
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
  tty?: boolean;
  platform?: NodeJS.Platform;
}): AutomaticCommandEligibility {
  if ((params.platform ?? process.platform) === "win32") {
    return { eligible: false, reason: "unsupported_platform" };
  }
  if (params.isDaemon || params.runInBackground) {
    return { eligible: false, reason: "background_or_daemon" };
  }
  if (params.tty) {
    return { eligible: false, reason: "interactive_tty" };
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
  if (isLiteralFileReadCommand(trimmed)) {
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

/**
 * Eligibility check for unwrapped Bash outputs reduced in PostToolUse (such as
 * Claude Code `auto` mode, where PreToolUse command rewriting is skipped to
 * avoid conflicting with the server-side auto-mode permission classifier).
 * Unlike PreToolUse wrapping, PostToolUse runs after native execution so
 * shell-wrapper limitations (Windows, brace-unsafe mutations, trailing
 * backslash) do not apply, while protected/literal file reads, explicit v2
 * captures, interactive commands, and background jobs remain excluded.
 */
function isEligibleForPostToolBashReduction(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > MAX_WRAPPABLE_COMMAND_LENGTH || trimmed.includes("\0")) {
    return false;
  }
  if (trimmed.includes("pwragent-tm-") || trimmed.includes("pwragent-capture-")) {
    return false;
  }
  if (INTERACTIVE_COMMAND_PATTERN.test(trimmed)) {
    return false;
  }
  if (BACKGROUND_AMPERSAND_PATTERN.test(trimmed)) {
    return false;
  }
  if (containsProtectedFileRead(trimmed)) {
    return false;
  }
  if (isLiteralFileReadCommand(trimmed)) {
    return false;
  }
  if (SHELL_STATE_ONLY_PATTERN.test(trimmed) && !/[;&|\n]/.test(trimmed)) {
    return false;
  }
  return true;
}

export function isLiteralFileReadCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const segments = splitShellControlSegments(trimmed);
  if (segments.length === 0) return false;
  let sawLiteralRead = false;
  for (const segment of segments) {
    if (isSimpleEnvSetupSegment(segment)) {
      continue;
    }
    const withoutEnv = stripLeadingInlineEnvAssignments(segment);
    if (!withoutEnv || isSimpleCdSegment(withoutEnv)) {
      continue;
    }
    const pipeSegments = splitUnquotedPipeSegments(withoutEnv);
    if (pipeSegments.length === 0 || !LITERAL_FILE_READ_PATTERN.test(pipeSegments[0]!)) {
      return false;
    }
    for (let i = 1; i < pipeSegments.length; i++) {
      if (!LITERAL_FILE_READ_SLICER_PATTERN.test(pipeSegments[i]!)) {
        return false;
      }
    }
    sawLiteralRead = true;
  }
  return sawLiteralRead;
}

export function isInspectionCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const segments = splitShellControlSegments(trimmed);
  if (segments.length === 0) return false;
  let sawInspection = false;
  for (const segment of segments) {
    if (isSimpleEnvSetupSegment(segment)) {
      continue;
    }
    const withoutEnv = stripLeadingInlineEnvAssignments(segment);
    if (!withoutEnv || isSimpleCdSegment(withoutEnv) || SIMPLE_NOOP_FALLBACK_SEGMENT_PATTERN.test(withoutEnv)) {
      continue;
    }
    if (hasCommandSubstitution(withoutEnv)) {
      return false;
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
  if (params.shellMode === "brace") {
    return [
      `{ ${params.command}`,
      `} >| ${out} 2>&1`,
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
      `command rm -f ${out} 2>/dev/null || true`,
      '(exit "$__tm_rc")',
    ].join("\n");
  }
  // Subshell mode probes temp-file writability before redirecting so commands
  // running inside read-only or restricted sandboxes (such as Codex's
  // read-only sandbox) fail open cleanly with untouched stdout/stderr and
  // exact exit status without duplicating the original command text.
  return [
    "__tm_w=0",
    `if ( : >> ${out} && : >> ${done} ) 2>/dev/null; then`,
    "  __tm_w=1",
    "fi",
    `( if [ "$__tm_w" -eq 1 ]; then exec >| ${out} 2>&1; fi`,
    params.command,
    ")",
    "__tm_rc=$?",
    'if [ "$__tm_w" -eq 1 ]; then',
    `  __tm_sz=$(command wc -c < ${out} 2>/dev/null | command tr -d '[:space:]')`,
    `  if [ -n "$__tm_sz" ] && [ "$__tm_sz" -gt ${threshold} ]; then`,
    `    printf '%s\\n' "$__tm_rc" >| ${done}`,
    "    __tm_i=0",
    `    while [ ! -s ${ready} ] && [ "$__tm_i" -lt ${maxWait} ]; do`,
    "      command sleep 0.025 2>/dev/null || command sleep 1",
    "      __tm_i=$((__tm_i + 1))",
    "    done",
    `    if [ -s ${resp} ]; then`,
    `      command cat ${resp}`,
    "    else",
    `      command cat ${out}`,
    "    fi",
    "  else",
    `    command cat ${out}`,
    "  fi",
    `  command rm -f ${out} 2>/dev/null || true`,
    "fi",
    '(exit "$__tm_rc")',
  ].join("\n");
}

type ExtractedCommandDigest = {
  totalLines: number;
  totalRepeatedLines: number;
  head: string[];
  diffHeaders: string[];
  failures: string[];
  summaries: string[];
  tail: string[];
  usefulDetails: string[];
  zeroTests: boolean;
  sample: string;
  detail: string;
};

type DeterministicCommandDigest = {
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
};

function extractCommandDigestData(command: string, output: string): ExtractedCommandDigest {
  const rawLines = output.split(/\r?\n/u);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const totalLines = rawLines.length;
  const isDiff = isGitDiffCommand(command);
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

  const cleanLine = (raw: string): string => {
    if (!raw.includes("\u001b")) {
      return raw;
    }
    const bounded = raw.length > 4_096 ? sliceUtf16Safe(raw, 4_096) : raw;
    return bounded.replace(ANSI_ESCAPE_PATTERN, "");
  };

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

  const usefulDetails = [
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
      ...(failures.length > 0 ? [`Failures:\n${failures.join("\n")}`] : []),
      ...(summaries.length > 0 ? [`Summary:\n${summaries.join("\n")}`] : []),
      ...(diffHeaders.length > 0 ? [`Diff headers:\n${diffHeaders.join("\n")}`] : []),
      ...(head.length > 0 ? [`Head:\n${head.join("\n")}`] : []),
      ...(tail.length > 0 ? [`Tail:\n${tail.join("\n")}`] : []),
    ].join("\n\n"),
    2_048,
  );

  return {
    totalLines,
    totalRepeatedLines,
    head,
    diffHeaders,
    failures,
    summaries,
    tail,
    usefulDetails,
    zeroTests,
    sample,
    detail,
  };
}

function formatCommandDigestData(
  extracted: ExtractedCommandDigest,
  params: {
    command: string;
    exitCode?: number;
    originalBytes: number;
    handle: string;
    providerCapBytes: number;
    maxDigestBytes?: number;
    minNetSavingsBytes?: number;
    minReductionRatio?: number;
    prefixNote?: string;
  },
): DeterministicCommandDigest | undefined {
  const effectiveBaselineBytes = Math.min(params.originalBytes, params.providerCapBytes);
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

  const commandLabel = takeUtf8Prefix(params.command.replace(/\s+/g, " ").trim(), 160);
  const exitText = params.exitCode !== undefined ? ` exited ${params.exitCode}` : "";
  const noiseNote = extracted.totalRepeatedLines >= 20
    ? ` (${extracted.totalRepeatedLines.toLocaleString("en-US")} repetitive lines collapsed)`
    : "";
  const header = `[Token Miser] ${commandLabel}${exitText} — ${extracted.totalLines.toLocaleString("en-US")} lines, ${params.originalBytes.toLocaleString("en-US")} bytes${noiseNote}.`;
  const footer = `Output reference: ${params.handle} (use read_token_miser_output or search_token_miser_output with objectId "${params.handle}" for exact lines)`;

  const sections: string[] = [];
  if (params.prefixNote?.trim()) {
    sections.push(params.prefixNote.trim());
  }
  if (extracted.failures.length > 0) {
    sections.push(`Errors / failures:\n${extracted.failures.join("\n")}`);
  }
  if (extracted.summaries.length > 0) {
    sections.push(`Summary lines:\n${extracted.summaries.join("\n")}`);
  }
  if (extracted.diffHeaders.length > 0) {
    sections.push(`Changed hunks:\n${extracted.diffHeaders.join("\n")}`);
  }
  if (extracted.head.length > 0) {
    sections.push(`Head:\n${extracted.head.join("\n")}`);
  }
  if (extracted.tail.length > 0) {
    sections.push(`Tail:\n${extracted.tail.join("\n")}`);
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
    : `${commandLabel}${exitText}: ${extracted.totalLines} lines (${params.originalBytes} bytes) reduced to ${replacementBytes} bytes.`;

  return {
    text,
    summary,
    usefulDetails: extracted.usefulDetails,
    originalBytes: params.originalBytes,
    replacementBytes,
    totalLines: extracted.totalLines,
    repeatedLines: extracted.totalRepeatedLines,
    zeroTests: extracted.zeroTests,
    sample: extracted.sample,
    detail: extracted.detail,
  };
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
}): DeterministicCommandDigest | undefined {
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
  const extracted = extractCommandDigestData(params.command, params.output);
  return formatCommandDigestData(extracted, {
    ...params,
    originalBytes,
  });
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
  getParentCumulativeInputTokens?: (
    backend: AutomaticCommandBackend,
    threadId: string,
  ) => number | undefined;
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

type InFlightPostToolUse = {
  backend: AutomaticCommandBackend;
  threadId: string;
  turnId: string;
  abortController: AbortController;
};

type AutomaticCommandPreparation = {
  backend: AutomaticCommandBackend;
  threadId: string;
  turnId: string;
  toolUseId: string;
  toolName: string;
  command: string;
  isDaemon?: boolean;
  runInBackground?: boolean;
  tty?: boolean;
};

type PreparedAutomaticCommand = { wrappedCommand: string; originalCommand: string; slotId: string };

export class AutomaticCommandTokenMiser {
  private readonly slots = new Map<string, ActiveSlot>();
  private readonly preparing = new Map<string, {
    turnId: string;
    command: string;
    result: Promise<PreparedAutomaticCommand | undefined>;
  }>();
  private readonly inFlightPostToolUse = new Set<InFlightPostToolUse>();
  private readonly rememberedOriginalCommands = new Map<string, {
    backend: AutomaticCommandBackend;
    threadId: string;
    turnId: string;
    command: string;
  }>();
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

  getOriginalCommand(
    backend: AutomaticCommandBackend,
    threadId: string,
    toolUseId: string,
  ): string | undefined {
    const key = this.slotKey(backend, threadId, toolUseId);
    return this.slots.get(key)?.originalCommand
      ?? this.rememberedOriginalCommands.get(key)?.command;
  }

  private rememberOriginalCommand(
    key: string,
    entry: {
      backend: AutomaticCommandBackend;
      threadId: string;
      turnId: string;
      command: string;
    },
  ): void {
    this.rememberedOriginalCommands.delete(key);
    this.rememberedOriginalCommands.set(key, entry);
    while (this.rememberedOriginalCommands.size > MAX_REMEMBERED_ORIGINAL_COMMANDS) {
      const oldestKey = this.rememberedOriginalCommands.keys().next().value;
      if (oldestKey === undefined) break;
      this.rememberedOriginalCommands.delete(oldestKey);
    }
  }

  async prepareCommand(params: AutomaticCommandPreparation): Promise<PreparedAutomaticCommand | undefined> {
    if (this.closed || !params.threadId || !params.turnId || !params.toolUseId) {
      return undefined;
    }
    const eligibility = classifyAutomaticCommandEligibility({
      command: params.command,
      backend: params.backend,
      isDaemon: params.isDaemon,
      runInBackground: params.runInBackground,
      tty: params.tty,
      platform: this.options.platform,
    });
    if (!eligibility.eligible) {
      return undefined;
    }
    if (!await this.options.isEnabledForThread(params.backend, params.threadId).catch(() => false)) {
      return undefined;
    }
    if (this.closed) return undefined;
    const key = this.slotKey(params.backend, params.threadId, params.toolUseId);
    const pending = this.preparing.get(key);
    if (pending) {
      return pending.turnId === params.turnId && pending.command === params.command ? await pending.result : undefined;
    }
    const existing = this.slots.get(key);
    // A long-running Codex command can outlive the bridge's recent replies.
    // Its original wrapper still owns the output files and confirmation.
    if (params.backend === "codex" && existing && !existing.closed
        && existing.turnId === params.turnId && existing.originalCommand === params.command) {
      const { slotId, originalCommand, wrappedCommand } = existing;
      return { slotId, originalCommand, wrappedCommand };
    }
    if (this.slots.size + this.preparing.size >= MAX_ACTIVE_SLOTS) return undefined;

    // The file opens yield. Reserve capacity before yielding so concurrent
    // hooks see the same limit as hooks delivered one at a time.
    const result = this.prepareSlot(key, params, eligibility.shellMode, existing);
    this.preparing.set(key, { turnId: params.turnId, command: params.command, result });
    try {
      return await result;
    } finally {
      this.preparing.delete(key);
    }
  }

  private async prepareSlot(
    key: string,
    params: AutomaticCommandPreparation,
    shellMode: Extract<AutomaticCommandEligibility, { eligible: true }>["shellMode"],
    existing?: ActiveSlot,
  ): Promise<PreparedAutomaticCommand | undefined> {
    if (!this.sweep && Date.now() >= this.nextSweepAt) {
      this.sweep = removeAbandonedAutomaticSlots(this.slotTtlMs)
        .then(() => { this.nextSweepAt = Date.now() + this.slotTtlMs; })
        .catch(() => {})
        .finally(() => { this.sweep = undefined; });
    }

    if (existing) {
      await this.disposeSlot(key, existing, true);
    }
    if (this.closed) return undefined;

    const slotId = randomUUID();
    const base = path.join(tmpdir(), `pwragent-tm-${process.pid}-${slotId}`);
    const outPath = `${base}.out`;
    const donePath = `${base}.done`;
    const respPath = `${base}.resp`;
    const readyPath = `${base}.ready`;

    const handles = await Promise.allSettled([outPath, donePath, respPath, readyPath].map((file) => open(file, "wx", 0o600)));
    const releases = await Promise.allSettled(handles.flatMap((handle) => handle.status === "fulfilled" ? [handle.value.close()] : []));
    if (this.closed || handles.some(({ status }) => status === "rejected") || releases.some(({ status }) => status === "rejected")) {
      await cleanupSlotFiles({ outPath, donePath, respPath, readyPath });
      return undefined;
    }

    const wrappedCommand = buildAutomaticCommandWrapper({
      command: params.command,
      shellMode,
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
      if (!slot.confirming) {
        void this.disposeSlot(key, slot, true);
      }
    }, this.slotTtlMs);
    slot.ttlTimer.unref?.();

    this.slots.set(key, slot);
    this.rememberOriginalCommand(key, {
      backend: params.backend,
      threadId: params.threadId,
      turnId: params.turnId,
      command: params.command,
    });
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

      const handle = this.options.store.issueOutputHandle();
      const extracted = extractCommandDigestData(slot.originalCommand, rawText);
      const baseDigest = formatCommandDigestData(extracted, {
        command: slot.originalCommand,
        exitCode,
        originalBytes,
        handle,
        providerCapBytes,
      });
      if (!baseDigest || slot.closed) {
        if (!slot.closed) await writeReadyPassThrough(slot.readyPath);
        return;
      }

      let digest = baseDigest;
      let helperUsage: TokenMiserHelperUsage | undefined;
      let summarySource: TokenMiserSummarySource = "deterministic_digest";
      let summaryCharacters = utf8ByteLength(baseDigest.summary);
      let gateScores: TokenMiserGateScores | undefined;
      let helperRouteReason: TokenMiserHelperRouteReason | undefined;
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
          digestDetail: baseDigest.detail,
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
          },
          slot.abortController.signal,
        ).catch(() => undefined);
        if (slot.closed) {
          await decision?.recordStandaloneUsage?.().catch(() => undefined);
          return;
        }
        gateScores = decision?.scores;
        helperRouteReason = decision?.helperRouteReason;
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
          const parentCumulativeInputTokens = this.options.getParentCumulativeInputTokens?.(
            slot.backend,
            slot.threadId,
          );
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
            summarySource: decision.decidedBy === "helper" || Boolean(helperUsage || helperRouteReason)
              ? "helper_pass_through"
              : "gate_pass_through",
            ...(helperRouteReason ? { helperRouteReason } : {}),
            ...(gateScores ? { gateScores } : {}),
            disposition: "passed_through",
            ...(parentCumulativeInputTokens !== undefined ? { parentCumulativeInputTokens } : {}),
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
          const enrichedDigest = formatCommandDigestData(extracted, {
            command: slot.originalCommand,
            exitCode,
            originalBytes,
            handle,
            providerCapBytes,
            maxDigestBytes: originalBytes > providerCapBytes || originalBytes >= AUTOMATIC_HELPER_ROUTING_THRESHOLD_BYTES
              ? OVER_CAP_DIGEST_TARGET_BYTES
              : undefined,
            prefixNote,
          });
          if (enrichedDigest) {
            digest = enrichedDigest;
            if (decision?.action === "summarize" && decision.summary?.trim()) {
              summarySource = "helper_summary";
              summaryCharacters = utf8ByteLength(decision.summary.trim());
            } else {
              summaryCharacters = utf8ByteLength(enrichedDigest.summary);
            }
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

      const parentCumulativeInputTokens = this.options.getParentCumulativeInputTokens?.(
        slot.backend,
        slot.threadId,
      );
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
        summarySource,
        summaryCharacters,
        ...(helperRouteReason ? { helperRouteReason } : {}),
        ...(gateScores ? { gateScores } : {}),
        disposition: "summarized",
        ...(parentCumulativeInputTokens !== undefined ? { parentCumulativeInputTokens } : {}),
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

      // Leave slot.outPath intact until the shell wrapper removes it
      // synchronously after `cat` completes (with disposeSlot as backstop)
      // so a racing shell timeout fail-open read of `${out}` cannot ENOENT.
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
    deferIfOutputMissing?: boolean;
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
    // On Codex, item/completed can arrive before PostToolUse without
    // aggregatedOutput. Leave an active staged slot intact for PostToolUse
    // rather than prematurely discarding it; endTurn still cleans up orphans.
    if (
      params.deferIfOutputMissing
      && !params.rejected
      && params.output === undefined
      && staged
      && slot.passThrough !== true
      && !slot.closed
    ) {
      slot.confirming = false;
      return false;
    }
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
   * Reduces oversized output directly inside PostToolUse before model delivery,
   * covering Grep/Glob and unwrapped Claude Bash commands (e.g. in `auto`
   * permission mode where PreToolUse input rewriting is skipped).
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
    ) {
      return undefined;
    }
    const originalBytes = utf8ByteLength(params.output);
    if (originalBytes <= this.thresholdBytes) {
      return undefined;
    }
    if (params.toolName === "Bash" && !isEligibleForPostToolBashReduction(params.commandLabel)) {
      return undefined;
    }
    const providerCapBytes = tokenMiserProviderModelVisibleCapBytes(params.backend);
    if (params.toolName === "Bash") {
      const inspectionPassCapBytes = Math.min(providerCapBytes, AUTOMATIC_INSPECTION_PASS_THROUGH_CAP_BYTES);
      if (isInspectionCommand(params.commandLabel) && originalBytes <= inspectionPassCapBytes) {
        return undefined;
      }
    }
    const inFlight: InFlightPostToolUse = {
      backend: params.backend,
      threadId: params.threadId,
      turnId: params.turnId,
      abortController: new AbortController(),
    };
    this.inFlightPostToolUse.add(inFlight);
    let standaloneUsage: (() => Promise<void>) | undefined;
    try {
      if (!await this.options.isEnabledForThread(params.backend, params.threadId).catch(() => false)) {
        return undefined;
      }
      if (this.closed || inFlight.abortController.signal.aborted) {
        return undefined;
      }
      const boundedOutput = boundTextHeadTailUtf8(params.output, originalBytes, MAX_STORED_ORIGINAL_BYTES);
      const handle = this.options.store.issueOutputHandle();
      const extracted = extractCommandDigestData(params.commandLabel, boundedOutput);
      const baseDigest = formatCommandDigestData(extracted, {
        command: params.commandLabel,
        originalBytes,
        handle,
        providerCapBytes,
      });
      if (!baseDigest) {
        return undefined;
      }
      let digest = baseDigest;
      let helperUsage: TokenMiserHelperUsage | undefined;
      let summarySource: TokenMiserSummarySource = "deterministic_digest";
      let summaryCharacters = utf8ByteLength(baseDigest.summary);
      let gateScores: TokenMiserGateScores | undefined;
      let helperRouteReason: TokenMiserHelperRouteReason | undefined;
      const helper = this.options.resolveHelper?.({
        backend: params.backend,
        threadId: params.threadId,
        turnId: params.turnId,
      });
      if (helper?.evaluateAutomatic && !this.closed && !inFlight.abortController.signal.aborted) {
        const helperInput = buildAutomaticHelperInput({
          output: boundedOutput,
          digestDetail: baseDigest.detail,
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
          },
          inFlight.abortController.signal,
        ).catch(() => undefined);
        if (this.closed || inFlight.abortController.signal.aborted) {
          await decision?.recordStandaloneUsage?.().catch(() => undefined);
          return undefined;
        }
        gateScores = decision?.scores;
        helperRouteReason = decision?.helperRouteReason;
        if (decision?.action === "pass_through") {
          const parentModel = await this.options.resolveParentModel?.(
            params.backend,
            params.threadId,
          ).catch(() => undefined);
          if (this.closed || inFlight.abortController.signal.aborted) {
            await decision.recordStandaloneUsage?.().catch(() => undefined);
            return undefined;
          }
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
              summarySource: decision.decidedBy === "helper" || Boolean(decision.helperUsage || helperRouteReason)
                ? "helper_pass_through"
                : "gate_pass_through",
              ...(helperRouteReason ? { helperRouteReason } : {}),
              ...(gateScores ? { gateScores } : {}),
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
          const enrichedDigest = formatCommandDigestData(extracted, {
            command: params.commandLabel,
            originalBytes,
            handle,
            providerCapBytes,
            maxDigestBytes: originalBytes > providerCapBytes || originalBytes >= AUTOMATIC_HELPER_ROUTING_THRESHOLD_BYTES
              ? OVER_CAP_DIGEST_TARGET_BYTES
              : undefined,
            prefixNote,
          });
          if (enrichedDigest) {
            digest = enrichedDigest;
            if (decision?.action === "summarize" && decision.summary?.trim()) {
              summarySource = "helper_summary";
              summaryCharacters = utf8ByteLength(decision.summary.trim());
            } else {
              summaryCharacters = utf8ByteLength(enrichedDigest.summary);
            }
          }
        }
      }
      const parentModel = await this.options.resolveParentModel?.(
        params.backend,
        params.threadId,
      ).catch(() => undefined);
      if (this.closed || inFlight.abortController.signal.aborted) {
        await standaloneUsage?.().catch(() => undefined);
        standaloneUsage = undefined;
        return undefined;
      }
      let committedMeta: TokenMiserObjectMetadata | undefined;
      try {
        const staged = await this.options.store.stage({
          handle,
          backend: params.backend,
          threadId: params.threadId,
          turnId: params.turnId,
          toolUseId: params.toolUseId,
          toolName: params.toolName,
          output: boundedOutput,
          baselineCharacters: originalBytes,
          baselineParentTokenCap: estimateTokenCount(providerCapBytes),
          replacementCharacters: digest.replacementBytes,
          summary: {
            summary: digest.summary,
            usefulDetails: digest.usefulDetails,
          },
          summarySource,
          summaryCharacters,
          ...(helperRouteReason ? { helperRouteReason } : {}),
          ...(gateScores ? { gateScores } : {}),
          disposition: "summarized",
          ...(helperUsage ? { helperUsage } : {}),
          ...(parentModel?.model ? { parentModel: parentModel.model } : {}),
          ...(parentModel?.serviceTier ? { parentServiceTier: parentModel.serviceTier } : {}),
        });
        await staged.commit();
        committedMeta = staged.metadata;
        standaloneUsage = undefined;
      } catch {
        await standaloneUsage?.().catch(() => undefined);
        standaloneUsage = undefined;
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
    } finally {
      this.inFlightPostToolUse.delete(inFlight);
    }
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

  hasActiveSlot(
    backend: AutomaticCommandBackend,
    threadId: string,
    toolUseId: string,
  ): boolean {
    const slot = this.slots.get(this.slotKey(backend, threadId, toolUseId));
    return Boolean(slot && !slot.confirming);
  }

  hasTurnWork(
    backend: AutomaticCommandBackend,
    threadId: string,
    turnId?: string,
  ): boolean {
    for (const entry of this.inFlightPostToolUse) {
      if (
        entry.backend === backend
        && entry.threadId === threadId
        && (turnId === undefined || entry.turnId === turnId)
      ) {
        return true;
      }
    }
    for (const slot of this.slots.values()) {
      if (
        !slot.confirming
        && slot.backend === backend
        && slot.threadId === threadId
        && (turnId === undefined || slot.turnId === turnId)
      ) {
        return true;
      }
    }
    for (const remembered of this.rememberedOriginalCommands.values()) {
      if (
        remembered.backend === backend
        && remembered.threadId === threadId
        && (turnId === undefined || remembered.turnId === turnId)
      ) {
        return true;
      }
    }
    return false;
  }

  async endTurn(
    backend: AutomaticCommandBackend,
    threadId: string,
    turnId?: string,
  ): Promise<void> {
    for (const entry of this.inFlightPostToolUse) {
      if (
        entry.backend === backend
        && entry.threadId === threadId
        && (turnId === undefined || entry.turnId === turnId)
      ) {
        entry.abortController.abort();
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
    for (const [key, remembered] of this.rememberedOriginalCommands.entries()) {
      if (
        remembered.backend === backend
        && remembered.threadId === threadId
        && (turnId === undefined || remembered.turnId === turnId)
      ) {
        this.rememberedOriginalCommands.delete(key);
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.inFlightPostToolUse) {
      entry.abortController.abort();
    }
    const all = [...this.slots.entries()];
    await Promise.all([
      ...all.map(([key, slot]) => this.disposeSlot(key, slot, true)),
      ...[...this.preparing.values()].map(({ result }) => result.catch(() => undefined)),
    ]);
    this.rememberedOriginalCommands.clear();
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

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function skipWhitespaceOrLineContinuation(text: string, pos: number): number {
  const len = text.length;
  while (pos < len) {
    if (isAsciiWhitespace(text[pos]!)) {
      pos++;
      continue;
    }
    if (text[pos] === "\\" && text[pos + 1] === "\n") {
      pos += 2;
      continue;
    }
    if (text[pos] === "\\" && text[pos + 1] === "\r" && text[pos + 2] === "\n") {
      pos += 3;
      continue;
    }
    break;
  }
  return pos;
}

function hasCommandSubstitution(segment: string): boolean {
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
      if (ch === '"') {
        quote = undefined;
      } else if (ch === "`" || (ch === "$" && segment[i + 1] === "(")) {
        return true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && segment[i + 1] === "(")) {
      return true;
    }
  }
  return false;
}

function isSimpleCdSegment(segment: string): boolean {
  return SIMPLE_CD_SEGMENT_PATTERN.test(segment) && !hasCommandSubstitution(segment);
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentContinue(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

/**
 * Parses one shell env assignment token (`NAME=VALUE`, or bare `NAME` when
 * `allowBareName` is true for `export`). Rejects command substitutions (`$(...)`
 * and backticks) and unquoted shell control/redirection metacharacters.
 */
function parseSimpleEnvAssignmentAt(
  segment: string,
  start: number,
  allowBareName: boolean,
): number | undefined {
  const len = segment.length;
  if (start >= len || !isIdentStart(segment[start]!)) {
    return undefined;
  }
  let pos = start + 1;
  while (pos < len && isIdentContinue(segment[pos]!)) {
    pos++;
  }
  if (pos >= len || isAsciiWhitespace(segment[pos]!)) {
    return allowBareName ? pos : undefined;
  }
  if (segment[pos] !== "=") {
    return undefined;
  }
  pos++; // consume '='
  while (pos < len && !isAsciiWhitespace(segment[pos]!)) {
    const ch = segment[pos]!;
    if (ch === "'") {
      pos++;
      while (pos < len && segment[pos] !== "'") {
        pos++;
      }
      if (pos >= len) return undefined;
      pos++; // closing "'"
      continue;
    }
    if (ch === '"') {
      pos++;
      while (pos < len && segment[pos] !== '"') {
        const inner = segment[pos]!;
        if (inner === "\\") {
          if (pos + 1 >= len) return undefined;
          pos += 2;
          continue;
        }
        if (inner === "`" || (inner === "$" && segment[pos + 1] === "(")) {
          return undefined;
        }
        pos++;
      }
      if (pos >= len) return undefined;
      pos++; // closing '"'
      continue;
    }
    if (ch === "\\") {
      if (pos + 1 >= len) return undefined;
      pos += 2;
      continue;
    }
    if (
      ch === "`"
      || (ch === "$" && segment[pos + 1] === "(")
      || ch === ";"
      || ch === "&"
      || ch === "|"
      || ch === "<"
      || ch === ">"
      || ch === "("
      || ch === ")"
    ) {
      return undefined;
    }
    pos++;
  }
  return pos;
}

function isSimpleEnvSetupSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  let pos = 0;
  let allowBareName = false;
  if (
    trimmed.startsWith("export")
    && trimmed.length > 6
    && (
      isAsciiWhitespace(trimmed[6]!)
      || (trimmed[6] === "\\" && (trimmed[7] === "\n" || (trimmed[7] === "\r" && trimmed[8] === "\n")))
    )
  ) {
    pos = skipWhitespaceOrLineContinuation(trimmed, 6);
    allowBareName = true;
  }
  if (pos >= trimmed.length) {
    return false;
  }
  let tokenCount = 0;
  while (pos < trimmed.length) {
    const end = parseSimpleEnvAssignmentAt(trimmed, pos, allowBareName);
    if (end === undefined) {
      return false;
    }
    tokenCount++;
    pos = skipWhitespaceOrLineContinuation(trimmed, end);
  }
  return tokenCount > 0;
}

function stripLeadingInlineEnvAssignments(segment: string): string {
  const trimmed = segment.trim();
  let pos = 0;
  while (pos < trimmed.length) {
    const end = parseSimpleEnvAssignmentAt(trimmed, pos, false);
    if (end === undefined) {
      break;
    }
    if (end >= trimmed.length) {
      return "";
    }
    const next = skipWhitespaceOrLineContinuation(trimmed, end);
    if (next === end) {
      break;
    }
    pos = next;
  }
  return trimmed.slice(pos).trim();
}

function splitUnquotedPipeSegments(segment: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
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
    if (ch === "|") {
      if (!current.trim()) return [];
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== undefined || escaped || !current.trim()) return [];
  parts.push(current.trim());
  return parts;
}

function isGitDiffCommand(command: string): boolean {
  const segments = splitShellControlSegments(command.trim());
  for (const segment of segments) {
    if (isSimpleEnvSetupSegment(segment)) {
      continue;
    }
    const withoutEnv = stripLeadingInlineEnvAssignments(segment);
    if (!withoutEnv || isSimpleCdSegment(withoutEnv)) {
      continue;
    }
    if (GIT_DIFF_SEGMENT_PATTERN.test(firstUnquotedPipeSegment(withoutEnv).trim())) {
      return true;
    }
  }
  return false;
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

function boundTextHeadTailUtf8(text: string, totalBytes: number, maxBytes: number): string {
  if (totalBytes <= maxBytes) {
    return text;
  }
  const headBytes = Math.floor(maxBytes * 0.25);
  const tailBytes = maxBytes - headBytes;
  const headText = takeUtf8Prefix(text, headBytes);
  const tailText = takeUtf8Suffix(text, tailBytes);
  const omitted = Math.max(0, totalBytes - utf8ByteLength(headText) - utf8ByteLength(tailText));
  return `${headText}\n[... ${omitted.toLocaleString("en-US")} bytes omitted from in-memory capture ...]\n${tailText}`;
}

export function buildAutomaticHelperInput(params: {
  output: string;
  digestDetail?: string;
  maxBytes?: number;
}): string {
  const maxBytes = Math.max(512, Math.floor(params.maxBytes ?? AUTOMATIC_HELPER_INPUT_MAX_BYTES));
  const rawBytes = utf8ByteLength(params.output);
  if (rawBytes <= maxBytes) {
    return params.output.includes("\u001b")
      ? params.output.replace(ANSI_ESCAPE_PATTERN, "")
      : params.output;
  }
  const detailHeader = params.digestDetail?.trim()
    ? `Extracted diagnostics:\n${takeUtf8Prefix(params.digestDetail.trim(), Math.min(4_096, Math.floor(maxBytes / 6)))}\n\nRaw output excerpt:\n`
    : "";
  const detailBytes = utf8ByteLength(detailHeader);
  const separatorReserve = 96;
  const remaining = Math.max(256, maxBytes - detailBytes - separatorReserve);
  const headBudget = Math.floor(remaining * 0.55);
  const tailBudget = Math.max(128, remaining - headBudget);
  const stripBounded = (slice: string): string =>
    slice.includes("\u001b") ? slice.replace(ANSI_ESCAPE_PATTERN, "") : slice;
  // For inputs within 2x maxBytes, clean directly so ANSI-heavy outputs that
  // shrink under maxBytes return whole without overlapping head/tail slices.
  if (rawBytes <= maxBytes * 2) {
    const cleaned = stripBounded(params.output);
    const cleanedBytes = utf8ByteLength(cleaned);
    if (cleanedBytes <= maxBytes) {
      return cleaned;
    }
    const headText = takeUtf8Prefix(cleaned, headBudget);
    const tailText = takeUtf8Suffix(cleaned, tailBudget);
    const omitted = Math.max(0, cleanedBytes - utf8ByteLength(headText) - utf8ByteLength(tailText));
    const marker = `\n[... ${omitted.toLocaleString("en-US")} bytes omitted from middle ...]\n`;
    return takeUtf8Prefix(`${detailHeader}${headText}${marker}${tailText}`, maxBytes);
  }
  // Above 2x maxBytes, headBudget*2 + tailBudget*2 < rawBytes so windows cannot
  // overlap; slice only bounded ends instead of ANSI-stripping multi-MB text.
  const headRaw = takeUtf8Prefix(params.output, headBudget * 2);
  const tailRaw = takeUtf8Suffix(params.output, tailBudget * 2);
  const headText = takeUtf8Prefix(stripBounded(headRaw), headBudget);
  const tailText = takeUtf8Suffix(stripBounded(tailRaw), tailBudget);
  const headUsedBytes = utf8ByteLength(headText);
  const tailUsedBytes = utf8ByteLength(tailText);
  const omitted = Math.max(0, rawBytes - headUsedBytes - tailUsedBytes);
  const marker = `\n[... ${omitted.toLocaleString("en-US")} bytes omitted from middle ...]\n`;
  return takeUtf8Prefix(
    `${detailHeader}${headText}${marker}${tailText}`,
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
