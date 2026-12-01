import { recoverReviewFindings, validReviewLocation } from "./review-finding-recovery";
import type {
  AppServerReviewOutput,
  AppServerReviewFinding,
  AppServerThreadReviewEntry,
} from "@pwragent/shared/contracts/normalized-app-server";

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
  if (!finding || typeof finding.title !== "string" || !finding.title.trim()
    || typeof finding.body !== "string"
    || typeof finding.confidence_score !== "number" || !Number.isFinite(finding.confidence_score)
    || finding.confidence_score < 0 || finding.confidence_score > 1
    || (finding.priority != null && (typeof finding.priority !== "number"
      || !Number.isInteger(finding.priority) || finding.priority < 0 || finding.priority > 3))
    || !validReviewLocation(finding.code_location)) return undefined;
  const category = normalizeReviewCategory(finding.category);
  return {
    title: finding.title, body: finding.body, confidence_score: finding.confidence_score,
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
  const record = readReviewArtifactObject(text);
  if (!record) {
    return undefined;
  }
  if (
    !Array.isArray(record.findings)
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
  for (const finding of output.findings.map(withoutRedundantPriorityTag)) {
    const tag = reviewFindingTag(finding);
    const range = finding.code_location.line_range;
    lines.push(
      `- ${tag ? `[${tag}] ` : ""}${finding.title} (${finding.code_location.absolute_file_path}:${range.start}-${range.end})`,
      `  ${finding.body}`,
    );
  }
  return lines.join("\n");
}

function extractJsonObject(value: string): string {
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  return start === -1 || end <= start ? "" : value.slice(start, end + 1);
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
  const [rawExplanation, rawComments] = review.split(PLAIN_REVIEW_COMMENTS);
  if (!rawComments) {
    return {
      explanation: review,
      findings: [],
    };
  }

  const findingPattern =
    /(?:^|\n)- \[P(\d+)\] ([^\n—]+?)\s+—\s+(.+?):(\d+)(?:-(\d+))?\n([\s\S]*?)(?=\n- \[P\d+\] |\n*$)/g;
  const findings: AppServerReviewFinding[] = [];

  for (const match of rawComments.matchAll(findingPattern)) {
    const priority = Number.parseInt(match[1] ?? "", 10);
    const title = match[2]?.trim();
    const absoluteFilePath = match[3]?.trim();
    const start = Number.parseInt(match[4] ?? "", 10);
    const end = Number.parseInt(match[5] ?? match[4] ?? "", 10);
    const body = match[6]?.trim();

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
    explanation: rawExplanation.trim(),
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
  explanation: string;
  findings: AppServerReviewFinding[];
} {
  const envelope = entry.output ? undefined : reviewEnvelope(entry.review);
  const output = entry.output ?? (envelope && parseReviewEnvelope(envelope.text));
  if (!output && envelope?.structured) {
    const partial = recoverReviewFindings(envelope.text, readReviewFinding);
    return partial
      ? { invalid: false, partialTitle: partial.title, explanation: partial.explanation,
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

/** Both parsers must start at the same object. A native finding can quote a
 * complete report in its body without granting that example a verdict. */
function reviewEnvelope(text: string): { text: string; structured: boolean } | undefined {
  const prefix = /^\s*(?:```json\b\s*|```\s*(?=\{)|(?=\{))/i.exec(text);
  if (prefix) return { text: text.slice(prefix[0].length), structured: true };
  const report = /(?:^|\n)[ \t]*\{\s*"(?:findings|overall_correctness|overall_explanation|overall_confidence_score)"\s*:/.exec(text);
  const start = report ? text.indexOf("{", report.index) : text.indexOf("{");
  if (start < 0 || PLAIN_REVIEW_COMMENTS.test(text.slice(0, start))) return undefined;
  // Existing providers also embed valid JSON directly after their narration.
  return { text: text.slice(start), structured: Boolean(report) };
}

/** Also recognizes the review envelope in a clipped summary from older builds. */
export function looksLikeReviewJson(text: string): boolean {
  return reviewEnvelope(text)?.structured === true;
}

export function reviewEntryFindings(entry: Pick<AppServerThreadReviewEntry, "review" | "reviewer" | "output">): AppServerReviewFinding[] {
  return readReviewContent(entry).findings;
}
