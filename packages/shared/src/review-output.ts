import { recoverReviewFindings, validReviewLocation } from "./review-finding-recovery";
import {
  REVIEW_COULD_NOT_RUN_REASONS,
  type AppServerReviewCouldNotRun,
  type AppServerReviewCouldNotRunReason,
  type AppServerReviewOutput,
  type AppServerReviewFinding,
  type AppServerThreadReviewEntry,
} from "./contracts/normalized-app-server";

/**
 * Exiting review mode is not proof that a review completed. Codex emits its
 * no-response artifact before the interrupted turn's terminal notification.
 * Replay has the turn status too; both paths must keep it out of tracking.
 * Claude's structured ReportFindings artifact is already complete when it
 * is published; subsequent --fix work can fail or stop its enclosing turn.
 */
export function reviewEntryFailure(
  entry: Pick<AppServerThreadReviewEntry, "review" | "turn" | "status" | "reviewer" | "output">,
): "stopped" | "failed" | "incomplete" | undefined {
  const publishedClaudeReport = entry.reviewer?.backend === "claude" && entry.output !== undefined;
  const parentStatus = publishedClaudeReport ? undefined : entry.turn?.status;
  if (parentStatus === "interrupted" || entry.status === "cancelled") return "stopped";
  if (parentStatus === "failed" || entry.status === "failed") return "failed";
  if (entry.review.trim() === "Reviewer failed to output a response.") return "incomplete";
  return undefined;
}

/** A result item can arrive while its enclosing review turn is still active. */
export function isReviewResultEntry(entry: AppServerThreadReviewEntry): boolean {
  return !entry.id.endsWith(":started")
    && (entry.displayText === undefined || Boolean(entry.output));
}

const REVIEW_OUTPUT_RUBRIC_LINES = [
  'overall_correctness must be exactly "patch is correct" or "patch is incorrect" — no other wording. Use "patch is incorrect" when you report any concrete defect that should be fixed (including P0-P2 issues), and "patch is correct" when no actionable defects remain.',
  // The field had no stated meaning for most of its life, so the number the
  // card printed was whatever each model decided it meant. The example value
  // is part of the definition: a schema showing 0.0 is a value weaker models
  // copy through, and a literal zero renders as "0% confidence" beside a
  // correct verdict.
  "overall_confidence_score is how confident you are, from 0 to 1, that overall_correctness is the right verdict. It is not a quality score for the patch and not a merge recommendation. Omit the field entirely if you cannot distinguish.",
  "Calibrate priority by impact:",
  "- 0 (P0): Critical or release-blocking defect (severe breakage, crash, data loss/corruption, or security vulnerability). Must fix before merge.",
  "- 1 (P1): Urgent, high-impact bug, broken contract, or major regression likely hit in normal usage. Should fix before merge.",
  "- 2 (P2): Moderate-impact issue worth fixing (edge-case or lifecycle bug, violated repository rule, or a non-falsifying/missing regression test that leaves the core fix unprotected).",
  "- 3 (P3): Low-impact, narrow-scope defect with a specific worthwhile fix (for example, inaccurate telemetry/metric semantics, misleading diagnostics, or minor contract roughness).",
];

const EXPLICIT_REVIEW_FINDING_FIELDS =
  "Each explicit finding must contain title, body, confidence_score (0 to 1, reflecting certainty that the issue is real and verified in the code), priority (integer 0-3), and code_location with absolute_file_path plus line_range.start/end. Put the numeric priority in the priority field and leave the [P0]-[P3] tag out of the title.";

const REVIEW_COULD_NOT_RUN_REASON_TEXT =
  `reason is one of ${REVIEW_COULD_NOT_RUN_REASONS.map((reason) => `"${reason}"`).join(", ")}: access_denied when a permission or approval was refused, sandbox when the sandbox blocked a command or file you needed, missing_context when the diff, branch, or files to review were not available, other for anything else. explanation says in one or two sentences what blocked you, naming the command or path.`;

/**
 * The structured review contract a PwrAgent Sub Agent child answers in when no
 * managed review tool is attached. Main parses the child's reply into the
 * review card's output and its text form.
 */
export const REVIEW_OUTPUT_INSTRUCTIONS = [
  "Return only one JSON object with this exact top-level shape:",
  '{"findings":[],"overall_correctness":"patch is correct","overall_explanation":"...","overall_confidence_score":0.85}',
  EXPLICIT_REVIEW_FINDING_FIELDS,
  ...REVIEW_OUTPUT_RUBRIC_LINES,
  "Do not wrap the JSON in Markdown fences and do not include prose outside it.",
  "If access, the sandbox, or missing context stops you from reviewing the change, do not describe the problem in prose and do not guess a verdict. Return this JSON object instead:",
  '{"status":"could_not_run","reason":"sandbox","explanation":"git diff was blocked by the sandbox."}',
  REVIEW_COULD_NOT_RUN_REASON_TEXT,
].join("\n");

/**
 * The structured review contract when the managed review child has the
 * `submit_review_output` tool attached. Passing findings as structured tool
 * arguments lets the provider/MCP transport serialize JSON instead of asking
 * the model to hand-escape long Markdown prose in free text.
 */
export const REVIEW_OUTPUT_TOOL_INSTRUCTIONS = [
  "After triaging every recorded candidate, call `submit_review_output` once with `use_ledger: true`, the verdict, and a short explanation. Example for a review with zero kept or overflow findings:",
  '{"use_ledger":true,"overall_correctness":"patch is correct","overall_explanation":"No actionable defects found."}',
  "PwrAgent includes every kept candidate using its current title, body, and location. Submit even when the ledger is empty or every candidate was dropped.",
  "Only include a `findings` array alongside `use_ledger: true` for verified findings you could not record, such as when the ledger was full. Include each finding once. To submit a fully explicit review, omit `use_ledger` and send the complete `findings` array.",
  EXPLICIT_REVIEW_FINDING_FIELDS,
  ...REVIEW_OUTPUT_RUBRIC_LINES,
  "After `submit_review_output` succeeds, end your turn with a brief one-sentence confirmation rather than repeating the JSON in plain text.",
  "If access, the sandbox, or missing context stops you from reviewing the change, do not describe the problem in prose and do not guess a verdict. Call `submit_review_output` with `status: \"could_not_run\"` instead:",
  '{"status":"could_not_run","reason":"sandbox","explanation":"git diff was blocked by the sandbox."}',
  REVIEW_COULD_NOT_RUN_REASON_TEXT,
].join("\n");

/**
 * Keeps a reviewer-reported confidence only when it can mean something.
 *
 * The score is the reviewer's own confidence that its `overall_correctness`
 * verdict is right. Three values look like numbers and are not judgements:
 *
 * - Exactly `0`. The output schema in the review prompt has to show the field,
 *   and whatever value it shows is the one a weaker model copies through. A
 *   literal zero next to "patch is correct" is a transcription, not a reviewer
 *   with no confidence at all.
 * - Anything above 1. A model answering `95` may mean 95%, or may mean nothing.
 *   Rescaling it guesses at intent; dropping it does not.
 * - Anything below 0, or non-finite.
 *
 * Dropping the value is safe because the verdict stands on its own — readers
 * render the correctness without a number. Substituting zero would not.
 */
export function normalizeReviewConfidenceScore(
  value: unknown,
): number | undefined {
  return typeof value === "number"
    && Number.isFinite(value)
    && value > 0
    && value <= 1
    ? value
    : undefined;
}

function readReviewFinding(value: unknown): AppServerReviewFinding | undefined {
  const finding = asRecord(value);
  // Native reviews can omit a per-finding score. Use the same unscored
  // value as plain-text and ledger findings, preserving invalid scores for rejection.
  const score = finding?.confidence_score === undefined ? 0 : finding.confidence_score;
  if (!finding || typeof finding.title !== "string" || !finding.title.trim()
    || typeof finding.body !== "string"
    || typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1
    || (finding.priority != null && (typeof finding.priority !== "number"
      || !Number.isInteger(finding.priority) || finding.priority < 0 || finding.priority > 3))
    || !validReviewLocation(finding.code_location)) return undefined;
  const category = normalizeReviewCategory(finding.category);
  return {
    title: finding.title, body: finding.body, confidence_score: score,
    ...(typeof finding.priority === "number" ? { priority: finding.priority } : {}),
    ...(category ? { category } : {}),
    code_location: { absolute_file_path: finding.code_location.absolute_file_path,
      line_range: { start: finding.code_location.line_range.start, end: finding.code_location.line_range.end } },
  };
}

export function parseReviewOutputText(
  text: string | undefined,
  options?: { exactVerdict?: boolean },
): AppServerReviewOutput | undefined {
  const envelope = text && reviewEnvelope(text);
  return envelope ? parseReviewEnvelope(envelope.text, options) : undefined;
}

function parseReviewEnvelope(text: string, options?: { exactVerdict?: boolean }): AppServerReviewOutput | undefined {
  if (!text.startsWith("{")) return undefined;
  const record = readReviewArtifactObject(text);
  return normalizeReviewOutputRecord(record, options);
}

export function normalizeReviewOutputRecord(
  value: unknown, options?: { exactVerdict?: boolean },
): AppServerReviewOutput | undefined {
  const record = asRecord(value);
  if (
    !record
    || !Array.isArray(record.findings)
    || typeof record.overall_correctness !== "string"
    || !record.overall_correctness.trim()
    || typeof record.overall_explanation !== "string"
  ) {
    return undefined;
  }

  const confidenceScore = normalizeReviewConfidenceScore(
    record.overall_confidence_score,
  );
  const findings: AppServerReviewFinding[] = [];
  for (const value of record.findings) {
    const finding = readReviewFinding(value);
    if (!finding) return undefined;
    findings.push(finding);
  }

  if (options?.exactVerdict && ((record.overall_correctness !== "patch is correct"
    && record.overall_correctness !== "patch is incorrect") || !record.overall_explanation.trim())) return undefined;

  return {
    findings,
    overall_correctness: normalizeOverallCorrectness(
      record.overall_correctness,
      findings,
    ),
    overall_explanation: record.overall_explanation,
    ...(confidenceScore === undefined
      ? {}
      : { overall_confidence_score: confidenceScore }),
  };
}

/**
 * Reads a reviewer's report that it could not review. Requires
 * `status: "could_not_run"` and a non-empty explanation; a reason PwrAgent
 * does not know becomes `other` rather than discarding the report.
 */
export function normalizeReviewCouldNotRunRecord(value: unknown): AppServerReviewCouldNotRun | undefined {
  const record = asRecord(value);
  if (record?.status !== "could_not_run") return undefined;
  const explanation = typeof record.explanation === "string" ? record.explanation.trim() : "";
  if (!explanation) return undefined;
  return { reason: readCouldNotRunReason(record.reason), explanation };
}

function readCouldNotRunReason(value: unknown): AppServerReviewCouldNotRunReason {
  return (REVIEW_COULD_NOT_RUN_REASONS as readonly unknown[]).includes(value)
    ? value as AppServerReviewCouldNotRunReason
    : "other";
}

/** Reads the published `couldNotRun` field back from an item or entry. */
export function readReviewCouldNotRun(value: unknown): AppServerReviewCouldNotRun | undefined {
  const record = asRecord(value);
  const explanation = typeof record?.explanation === "string" ? record.explanation.trim() : "";
  if (!record || !explanation) return undefined;
  return { reason: record.reason === "no_verdict" ? "no_verdict" : readCouldNotRunReason(record.reason), explanation };
}

const COULD_NOT_RUN_OBJECT_START = /\{\s*"(?:status|reason|explanation)"\s*:/g;

/**
 * Finds a could-not-run report in a reviewer's final text, fenced or not.
 * Each candidate is read to its own closing brace, so prose after the report
 * (even prose with braces) does not hide it.
 */
export function parseReviewCouldNotRunText(text: string | undefined): AppServerReviewCouldNotRun | undefined {
  if (!text) return undefined;
  for (const start of text.matchAll(COULD_NOT_RUN_OBJECT_START)) {
    const candidate = balancedJsonObject(text, start.index);
    if (!candidate) continue;
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    const report = normalizeReviewCouldNotRunRecord(value);
    if (report) return report;
  }
  return undefined;
}

/** The object that opens at `start`, read to its matching brace outside strings. */
function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === "\"") inString = false;
    } else if (char === "\"") {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

const COULD_NOT_RUN_REASON_LABELS: Record<AppServerReviewCouldNotRunReason, string> = {
  access_denied: "Access denied",
  sandbox: "Blocked by sandbox",
  missing_context: "Missing context",
  other: "Blocked",
  no_verdict: "No verdict",
};

export function reviewCouldNotRunReasonLabel(reason: AppServerReviewCouldNotRunReason): string {
  return COULD_NOT_RUN_REASON_LABELS[reason] ?? COULD_NOT_RUN_REASON_LABELS.other;
}

/** The provider and older snapshots use both field spellings and locations. */
export function reviewOutputFromItem(item: Record<string, unknown>): unknown {
  const data = asRecord(item.data);
  return data?.reviewOutput ?? data?.review_output ?? item.reviewOutput ?? item.review_output;
}

/** Preserve damaged provider objects as evidence for the text recovery path. */
export function reviewFieldsFromItem(
  item: Record<string, unknown>, text: string,
): Pick<AppServerThreadReviewEntry, "review" | "output" | "couldNotRun"> {
  const couldNotRun = readReviewCouldNotRun(asRecord(item.data)?.couldNotRun);
  if (couldNotRun) return { review: text || couldNotRun.explanation, couldNotRun };
  const raw = reviewOutputFromItem(item);
  if (raw == null) return { review: text };
  const output = normalizeReviewOutputRecord(raw);
  if (output) return { review: text || output.overall_explanation, output };
  const serialized = typeof raw === "string" ? raw : JSON.stringify(raw);
  if (asRecord(raw) || looksLikeReviewJson(serialized)) return { review: serialized };
  if (looksLikeReviewJson(text)) return { review: text };
  // The field itself identified this payload as structured. Carry that
  // information through a text-only entry even if the first token is broken.
  return { review: ["```json", serialized, "```"].join("\n") };
}

/**
 * The prompt asks for a bare JSON object and nothing else. Grok Build streams
 * two or three narration sentences first ("I'll review this branch against
 * `main`…") and only then the object, so the artifact has to be recovered from
 * the surrounding prose. Failing that recovery is not cosmetic: the unparsed
 * blob becomes the review text and is replayed verbatim into the parent thread
 * as the next turn's context.
 */
function readReviewArtifactObject(
  text: string,
): Record<string, unknown> | undefined {
  const candidate = extractJsonObject(text);
  if (!candidate) return undefined;
  try {
    return asRecord(JSON.parse(candidate));
  } catch {
    return undefined;
  }
}

/**
 * Codex review/start answers with exactly the two documented phrases. Other
 * agents paraphrase — Grok Build reports "patch has issues" — and an artifact
 * with real findings is worth more than the exact wording.
 *
 * Both directions have to be read, not just the negative one: the renderer
 * paints anything that is not "patch is correct" as a red "Patch needs work"
 * badge, so mapping an unrecognized-but-clean verdict to incorrect puts that
 * badge next to a "0 findings" badge. When the wording says nothing either
 * way, the findings list is the more trustworthy signal.
 */
export function normalizeOverallCorrectness(
  value: string,
  findings: AppServerReviewOutput["findings"],
): AppServerReviewOutput["overall_correctness"] {
  const normalized = value.trim().toLowerCase();
  const negation = String.raw`\b(no|not|without|zero|free of)\b[^.]{0,20}?`;
  const fault = String.raw`\b(incorrect|issues?|problems?|bugs?|defects?)\b`;
  const clean = String.raw`\b(correct|fine|good|ok|okay)\b`;
  // "no issues found" names the fault word to deny it; "not correct" does the
  // same to the clean word. Check both denials before either bare match.
  if (new RegExp(negation + fault).test(normalized)) {
    return "patch is correct";
  }
  if (new RegExp(negation + clean).test(normalized)) {
    return "patch is incorrect";
  }
  if (new RegExp(fault).test(normalized)) {
    return "patch is incorrect";
  }
  if (new RegExp(clean).test(normalized)) {
    return "patch is correct";
  }
  return findings.length > 0 ? "patch is incorrect" : "patch is correct";
}

type ReviewFinding = AppServerReviewOutput["findings"][number];

const LEADING_PRIORITY_TAG = /^\s*\[P([0-3])\]\s*/i;

/**
 * Reviewers that learned Codex's own review format lead a finding's title
 * with its tag — "[P2] Persist review provenance" — although the
 * contract gives priority a field of its own. Every surface that draws the
 * priority separately (the card's badge, the copied heading, the text form)
 * then prints it twice.
 *
 * The stored finding keeps the reviewer's words; those surfaces read this
 * view of it. A tag that contradicts the field stays in the title, so the
 * disagreement shows rather than being settled either way, and a finding
 * with no priority takes its tag as the priority.
 */
export function withoutRedundantPriorityTag<T extends ReviewFinding>(
  finding: T,
): T {
  const tag = LEADING_PRIORITY_TAG.exec(finding.title);
  const title = tag ? finding.title.slice(tag[0].length) : "";
  if (!tag || !title.trim()) {
    return finding;
  }
  const tagged = Number(tag[1]);
  if (finding.priority === undefined) {
    return { ...finding, priority: tagged, title };
  }
  return finding.priority === tagged ? { ...finding, title } : finding;
}

const REVIEW_CATEGORY_MAX_LENGTH = 40;

/**
 * A category is a short label drawn in a one-line chip. Anything longer, or
 * spanning lines, is a reviewer's prose in the wrong field and is dropped.
 */
export function normalizeReviewCategory(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const category = value.trim();
  return category
    && category.length <= REVIEW_CATEGORY_MAX_LENGTH
    && !/[\r\n]/.test(category)
    ? category
    : undefined;
}

/** "test-coverage" reads as "Test coverage". */
export function reviewCategoryLabel(category: string): string {
  const words = category.trim().replace(/[-_]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * What labels a finding: its priority, else its category. Codex-style
 * reviewers rank findings; Claude Code classifies them and never ranks.
 * A finding with neither has no label, rather than a "P?" placeholder.
 */
export function reviewFindingTag(finding: {
  priority?: number;
  category?: string;
}): string | undefined {
  if (typeof finding.priority === "number") {
    return `P${finding.priority}`;
  }
  const category = normalizeReviewCategory(finding.category);
  return category ? reviewCategoryLabel(category) : undefined;
}

export function formatReviewOutputText(
  output: AppServerReviewOutput,
): string {
  const lines = [
    output.overall_explanation.trim() || output.overall_correctness,
  ];
  if (output.findings.length === 0) {
    return [...lines, "", "No findings."].join("\n");
  }
  lines.push("");
  lines.push(...output.findings.map(formatReviewFindingText));
  return lines.join("\n");
}

export function formatReviewFindingText(row: AppServerReviewFinding): string {
  const finding = withoutRedundantPriorityTag(row);
  const tag = reviewFindingTag(finding);
  const { absolute_file_path, line_range } = finding.code_location;
  return `- ${tag ? `[${tag}] ` : ""}${finding.title} (${absolute_file_path}:${line_range.start}-${line_range.end})\n  ${finding.body}`;
}

function extractJsonObject(value: string): string {
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start === -1 || end <= start) return "";
  // Prose or a closing Markdown fence may follow a report. An unmatched
  // JSON delimiter belongs to the artifact and must fail strict parsing.
  const suffix = value.slice(end + 1).trimStart();
  if (suffix && "[]{}:,".includes(suffix[0]!)) return "";
  return value.slice(start, end + 1);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

const PLAIN_REVIEW_COMMENTS = /(?:^|\n)[ \t]*(?:Full[ \t]+)?Review comments?:[ \t]*\r?\n/i;

export function parsePlainReview(review: string): {
  explanation: string;
  findings: AppServerReviewFinding[];
} {
  const heading = PLAIN_REVIEW_COMMENTS.exec(review);
  if (!heading) {
    return {
      explanation: review,
      findings: [],
    };
  }

  const rawComments = review.slice(heading.index + heading[0].length).replace(/\r\n/g, "\n");
  const findingPattern =
    /(?:^|\n)- \[P(\d+)\] ([^\n]+):(\d+)(?:-(\d+))?\n([\s\S]*?)(?=\n- \[P\d+\] |$)/g;
  const findings: AppServerReviewFinding[] = [];

  for (const match of rawComments.matchAll(findingPattern)) {
    const priority = Number.parseInt(match[1] ?? "", 10);
    const heading = match[2]!;
    // Titles and paths may themselves contain an em dash. Prefer the
    // separator introducing an absolute path, retaining older relative paths.
    const separator = /[ \t]+—[ \t]+(?=\/|[A-Za-z]:[\\/]|\\\\)/.exec(heading)
      ?? /[ \t]+—[ \t]+/.exec(heading);
    if (!separator) continue;
    const title = heading.slice(0, separator.index).trim();
    const absoluteFilePath = heading.slice(separator.index + separator[0].length).trim();
    const start = Number.parseInt(match[3] ?? "", 10);
    const end = Number.parseInt(match[4] ?? match[3] ?? "", 10);
    const body = match[5]?.trim();

    if (
      !title ||
      !absoluteFilePath ||
      !body ||
      !Number.isInteger(priority) ||
      !Number.isInteger(start) ||
      !Number.isInteger(end)
    ) {
      continue;
    }

    findings.push({
      title,
      body,
      priority,
      confidence_score: 0,
      code_location: {
        absolute_file_path: absoluteFilePath,
        line_range: {
          start,
          end,
        },
      },
    });
  }

  return {
    explanation: review.slice(0, heading.index).trim(),
    findings,
  };
}

// The old mapper's last paragraph: the category, then " · " and the verdict.
const LEGACY_CLAUDE_FACTS = /\n\nCategory: ([^\n·]+?)(?: · Verdict: (\w+))?$/;

/**
 * Claude reviews recorded before findings carried a category wrote it into
 * the body's last paragraph ("Category: correctness · Verdict: CONFIRMED").
 * Lift it back out so those reviews get the same badge as new ones.
 */
function withLegacyClaudeCategory(
  finding: AppServerReviewFinding,
): AppServerReviewFinding {
  if (finding.category !== undefined || finding.priority !== undefined) {
    return finding;
  }
  const facts = LEGACY_CLAUDE_FACTS.exec(finding.body);
  const category = normalizeReviewCategory(facts?.[1]);
  if (!facts || !category) {
    return finding;
  }
  const rest = finding.body.slice(0, facts.index);
  return {
    ...finding,
    category,
    body: facts[2] ? `${rest}\n\nVerdict: ${facts[2]}` : rest,
  };
}

/**
 * Resolve the artifact once for tracking and presentation. Only prose reviews
 * use the plain-text fallback. An unreadable structured report has no verdict.
 */
export function readReviewContent(entry: {
  output?: AppServerReviewOutput;
  review: string;
  reviewer?: { backend: string };
}): {
  output?: AppServerReviewOutput;
  invalid: boolean;
  partialTitle?: string;
  sourceIndices?: number[];
  explanation: string;
  findings: AppServerReviewFinding[];
} {
  // Older owners can send an already-projected entry with unchecked rows.
  const supplied = entry.output && normalizeReviewOutputRecord(entry.output);
  const text = entry.output && !supplied ? JSON.stringify(entry.output) : entry.review;
  const envelope = supplied ? undefined : reviewEnvelope(text);
  const output = supplied ?? (envelope && parseReviewEnvelope(envelope.text));
  if (!output && envelope?.structured) {
    const partial = recoverReviewFindings(envelope.text, readReviewFinding);
    return partial
      ? { invalid: false, partialTitle: partial.title, explanation: partial.explanation, sourceIndices: partial.sourceIndices,
          findings: partial.findings.map(withoutRedundantPriorityTag) }
      : { invalid: true, explanation: "", findings: [] };
  }
  const { explanation, findings } = output
    ? { explanation: output.overall_explanation, findings: output.findings.map(withoutRedundantPriorityTag) }
    : parsePlainReview(entry.review);
  return {
    output, invalid: false, explanation,
    findings: entry.reviewer?.backend === "claude" ? findings.map(withLegacyClaudeCategory) : findings,
  };
}

export const INVALID_REVIEW_JSON_MESSAGE = "Could not parse the review JSON. Run the review again.";

const REVIEW_OBJECT_START = /\{\s*"(?:findings|overall_correctness|overall_explanation|overall_confidence_score)"\s*:/;
const REVIEW_OBJECT_LINE = new RegExp(`^[ \\t]*(${REVIEW_OBJECT_START.source})`, "m");

/** Both parsers must start at the same object. A native finding can quote a
 * complete report in its body without granting that example a verdict. */
function reviewEnvelope(text: string): { text: string; structured: boolean } | undefined {
  // A real native comments section identifies the outer document even when
  // its introduction shows a complete JSON example.
  if (/(?:^|\n)[ \t]*(?:Full[ \t]+)?Review comments?:[ \t]*\r?\n(?:[ \t]*\r?\n)*- \[P\d+\] /i.test(text)) return undefined;
  // A bare array has no report-level verdict. Recognize JSON element starts
  // without mistaking a Markdown priority tag or a link for a review.
  const candidate = text.trimStart();
  const fence = /^(?:```json\b\s*|```\s*(?=\{|\[))/i.exec(candidate);
  if (fence) return { text: candidate.slice(fence[0].length), structured: true };
  if (candidate.startsWith("{") || /^\[\s*(?:\{|\](?!\()|"|null\b|$)/.test(candidate)) {
    return { text: candidate, structured: true };
  }
  const report = REVIEW_OBJECT_LINE.exec(text) ?? REVIEW_OBJECT_START.exec(text);
  const start = report ? text.indexOf("{", report.index) : text.indexOf("{");
  if (start < 0 || PLAIN_REVIEW_COMMENTS.test(text.slice(0, start))) return undefined;
  const line = text.slice(text.lastIndexOf("\n", start) + 1, start);
  if (line.trimStart().startsWith(">")) return undefined;
  let inlineDelimiter: string | undefined;
  for (const [ticks] of line.matchAll(/`+/g)) {
    if (!inlineDelimiter) inlineDelimiter = ticks;
    else if (ticks === inlineDelimiter) inlineDelimiter = undefined;
  }
  if (inlineDelimiter) return undefined;
  return { text: text.slice(start), structured: Boolean(report) };
}

/** Also recognizes the review envelope in a clipped summary from older builds. */
export function looksLikeReviewJson(text: string): boolean {
  return reviewEnvelope(text)?.structured === true;
}

export function reviewEntryFindings(entry: Pick<AppServerThreadReviewEntry, "review" | "reviewer" | "output">): AppServerReviewFinding[] {
  return readReviewContent(entry).findings;
}
