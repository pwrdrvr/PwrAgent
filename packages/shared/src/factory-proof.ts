import type { FactoryPrMergeableState } from "./factory-autopilot";
import { sensitiveKind } from "./factory-landing-risk";
import type { FactoryProjectProjection, FactoryProjectPullRequest } from "./factory-projection";
import {
  classifyReviewCoveragePath,
  createReviewCoveragePolicyMatcher,
  type FactoryReviewCoverageSummary,
} from "./factory-review-coverage";

export interface FactoryRollbackInput {
  changedFiles: readonly string[];
  body?: string;
}

export interface FactoryBlastRadiusInput {
  changedFiles: readonly string[];
  additions?: number;
  deletions?: number;
  alwaysHumanMatches?: readonly string[];
  alwaysHumanPatterns?: readonly string[];
}

export interface FactoryUserSummaryInput {
  title: string;
  body?: string;
  areas?: readonly string[];
}

export interface FactoryRollback {
  kind: "clean_revert" | "careful_migration" | "irreversible_ops";
  label: string;
  reason: string;
}

export interface FactoryBlastRadius {
  totalFiles: number;
  additions: number;
  deletions: number;
  logicFiles: number;
  testFiles: number;
  docFiles: number;
  areas: string[];
  sensitiveFlags: string[];
  alwaysHumanMatches: string[];
}

export interface FactoryQueueInput {
  lifecycle: FactoryProjectPullRequest["lifecycle"];
  draft: boolean;
  headOid?: string;
  checks: "passed" | "pending" | "failed" | "absent";
  checksHeadOid?: string;
  reviewCoverage?: FactoryReviewCoverageSummary;
  mergeableState: FactoryPrMergeableState;
  openFindings: number;
  runningTurn: boolean;
  managedReviewRunning?: boolean;
  alwaysHumanMatches: readonly string[];
  rollbackKind: FactoryRollback["kind"];
  /** False when the PR's changed file list has not been observed (or was truncated); prevents failing open into Ready to land. */
  filesObserved?: boolean;
  awaitingApproval?: boolean;
  postMergeFailure?: boolean;
  queueEvicted?: boolean;
  ownerOffline?: boolean;
}

export interface FactoryQueueDecision {
  bucket: "ready_to_land" | "needs_you" | "background";
  reasonKind?: "cant_undo" | "blocked" | "needs_review";
  reasonLabel: string;
  priority: number;
}

export interface FactoryPullRequestAction {
  projectKey: string;
  prNumber: number;
  prUrl: string;
  expectedHeadOid: string;
}

export interface FactoryMergeRequest extends FactoryPullRequestAction {
  method?: "squash" | "merge" | "rebase";
  /** Explicit operator acknowledgement for single-PR merges of Can't-undo / always-human PRs. Never set for batch merges. */
  acknowledgeCantUndo?: boolean;
}

export type BatchMergeCandidate = FactoryPullRequestAction;
export interface BatchMergeHeldItem {
  projectKey: string;
  prNumber: number;
  reason: string;
}
export type FactoryBatchItem = FactoryQueueInput & Omit<BatchMergeCandidate, "expectedHeadOid">;
export interface FactoryBatchMergePlan {
  eligible: BatchMergeCandidate[];
  held: BatchMergeHeldItem[];
  summaryLine: string;
}

export type FactoryActionFailure = {
  ok: false;
  code: "invalid_request" | "unavailable" | "draft" | "closed" | "conflicts"
    | "queued" | "not_draft" | "merge_unconfirmed" | "requires_ack";
  message: string;
} | {
  ok: false;
  code: "head_changed";
  currentHeadOid: string;
  message: string;
};
export type FactoryReadyResult = FactoryActionFailure | { ok: true; prNumber: number; headOid: string };
export type FactoryMergeResult = FactoryActionFailure | { ok: true; prNumber: number; headOid: string; mergeCommitSha: string };

export interface FactoryProjectsBatchRequest {
  projects: Array<{ projectKey: string; repository?: string }>;
  waitForReviewCoverage?: boolean;
}

export type FactoryProjectsBatchResult = Array<
  { projectKey: string; ok: true; projection: FactoryProjectProjection }
  | { projectKey: string; ok: false; message: string }
>;

export type FactoryChangedFileGroupName = "Logic" | "Tests" | "Docs";

export interface FactoryGroupedFile {
  path: string;
  additions: number;
  deletions: number;
  group: FactoryChangedFileGroupName;
}

const migration = /(?:^|[/_.-])(?:migrations?|migrate|drizzle|prisma)(?:[/_.-]|$)|\.(?:sql|sqlite3?|prisma)$/i;
const irreversible = /(?:^|\/)\.github\/workflows\/[^/]*(?:release|publish|deploy)|(?:^|\/)(?:scripts|ops)\/.*(?:purge|destroy|wipe|truncate|drop|delete|reset)[/_.-]/i;
const policy = createReviewCoveragePolicyMatcher();

function changesMigration(file: string): boolean {
  return classifyReviewCoveragePath(file) === "logic"
    && (migration.test(file) || sensitiveKind(file) === "migration");
}

export function classifyFactoryChangedFileGroup(filePath: string): FactoryChangedFileGroupName {
  const kind = classifyReviewCoveragePath(filePath);
  if (kind === "test") return "Tests";
  if (kind === "doc") return "Docs";
  return "Logic";
}

export function groupFactoryChangedFiles(
  files: readonly { path: string; additions: number; deletions: number }[],
): Record<FactoryChangedFileGroupName, FactoryGroupedFile[]> {
  const groups: Record<FactoryChangedFileGroupName, FactoryGroupedFile[]> = {
    Logic: [],
    Tests: [],
    Docs: [],
  };
  for (const file of files) {
    const group = classifyFactoryChangedFileGroup(file.path);
    groups[group].push({ ...file, group });
  }
  return groups;
}

export function classifyFactoryRollback(input: FactoryRollbackInput): FactoryRollback {
  if (input.changedFiles.some((file) => irreversible.test(file))
    || /\b(?:drop\s+(?:table|database|column)|truncate\s+table)\b/i.test(input.body ?? "")) {
    return { kind: "irreversible_ops", label: "Irreversible operations", reason: "A revert may leave data or deployed releases changed." };
  }
  if (input.changedFiles.some(changesMigration) || /\balter\s+table\b/i.test(input.body ?? "")) {
    return { kind: "careful_migration", label: "Migration", reason: "Check schema and data compatibility before reverting." };
  }
  return { kind: "clean_revert", label: "Clean revert", reason: "The listed changes can be reverted in Git." };
}

function productArea(file: string): string {
  const parts = file.split("/");
  if (parts[0] === "packages") return parts[1] ?? "packages";
  if (parts[0] === "apps" && parts[1] === "desktop") {
    return parts.some((part) => /^factory(?:$|[-.])/.test(part)) ? "desktop/factory" : "desktop";
  }
  return parts.length > 1 ? parts[0]! : "repository";
}

export function summarizeFactoryBlastRadius(input: FactoryBlastRadiusInput): FactoryBlastRadius {
  const files = new Set(input.changedFiles);
  const counts = { logic: 0, test: 0, doc: 0 };
  const areas = new Map<string, number>();
  const flags = new Set<string>();
  const matches = new Set(input.alwaysHumanMatches);
  const matcher = input.alwaysHumanPatterns?.length
    ? createReviewCoveragePolicyMatcher(input.alwaysHumanPatterns)
    : policy;
  for (const file of files) {
    counts[classifyReviewCoveragePath(file)]++;
    const area = productArea(file);
    areas.set(area, (areas.get(area) ?? 0) + 1);
    const domain = sensitiveKind(file);
    if (domain === "auth" || /(?:^|[/._-])(?:auth(?:entication|orization)?|oauth)(?:$|[/_.-])/i.test(file)) flags.add("auth");
    if (domain === "secrets" || /secret|credential|(?:^|\/)\.env(?:\.|$)/i.test(file)) flags.add("secrets");
    if (changesMigration(file)) flags.add("migrations");
    if (file.startsWith(".github/workflows/")) flags.add("ci-workflows");
    const matchesPolicy = matcher(file);
    if (matchesPolicy) matches.add(file);
    if (matchesPolicy || /polic(?:y|ies)/i.test(file)) flags.add("policy");
  }
  return {
    totalFiles: files.size, additions: input.additions ?? 0, deletions: input.deletions ?? 0,
    logicFiles: counts.logic, testFiles: counts.test, docFiles: counts.doc,
    areas: [...areas].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 3).map(([area]) => area),
    sensitiveFlags: [...flags].sort(), alwaysHumanMatches: [...matches].sort(),
  };
}

export function extractFactoryUserSummary(input: FactoryUserSummaryInput): string {
  const lines = (input.body ?? "").replace(/<!--[\s\S]*?(?:-->|$)|!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>/gi, "").split(/\r?\n/);
  let skip = false;
  const paragraph: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#/.test(line)) {
      if (paragraph.length) break;
      skip = /^#+\s*(?:verification|testing|test plan|screenshots|checklist|notes)\b/i.test(line);
      continue;
    }
    if (!line && paragraph.length) break;
    if (skip || /^[-*]?\s*\[[ xX]\]|^(?:[-*]|n\/a|none|no ui change\.?)$/i.test(line)) continue;
    const plain = line.replace(/<[^>]+>/g, "").replace(/^[-*]\s+/, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*`]/g, "").trim();
    if (plain) paragraph.push(plain);
  }
  const summary = paragraph.join(" ").split(/(?<=[.!?])\s+/).slice(0, 2).join(" ")
    || [input.title.trim(), input.areas?.slice(0, 3).join(", ")].filter(Boolean).join(" · ");
  return summary.length > 320 ? summary.slice(0, 319).trimEnd() + "…" : summary;
}

export function classifyFactoryQueueBucket(input: FactoryQueueInput): FactoryQueueDecision {
  const background = (reasonLabel: string): FactoryQueueDecision => ({ bucket: "background", priority: 4, reasonLabel });
  const human = (reasonKind: NonNullable<FactoryQueueDecision["reasonKind"]>, reasonLabel: string): FactoryQueueDecision =>
    ({ bucket: "needs_you", priority: { cant_undo: 0, blocked: 1, needs_review: 2 }[reasonKind], reasonKind, reasonLabel });
  if (input.postMergeFailure) return human("cant_undo", "post-merge failure");
  if (input.lifecycle !== "open") return background(input.lifecycle);
  if (input.runningTurn || input.managedReviewRunning) return background(input.runningTurn ? "agent running" : "review running");
  if (input.draft) {
    if (input.headOid?.trim() && input.checksHeadOid === input.headOid && input.checks === "passed") {
      return human("needs_review", "draft (agent finished)");
    }
    return background("draft");
  }
  if (input.alwaysHumanMatches.length) return human("cant_undo", "touches policy");
  if (input.rollbackKind !== "clean_revert") return human("cant_undo", input.rollbackKind === "careful_migration" ? "migration" : "irreversible operations");
  if (input.awaitingApproval) return human("cant_undo", "approval needed");
  if (input.ownerOffline) return human("blocked", "owner offline");
  if (input.queueEvicted) return human("blocked", "queue eviction");
  if (input.mergeableState === "conflicting" || input.mergeableState === "dirty") return human("blocked", "conflicts");
  if (input.openFindings !== 0) return human("blocked", "open findings");
  if (!input.headOid?.trim()) return background("head unknown");
  if (input.checksHeadOid !== input.headOid) return background("waiting for head checks");
  if (input.checks === "failed") return human("blocked", "CI failed");
  if (input.checks !== "passed") return background("checks pending");
  const coverage = input.reviewCoverage;
  if (coverage?.verdict !== "covered" || coverage.currentHead !== input.headOid
    || (coverage.mode === "exact_head" && coverage.reviewedHead !== input.headOid)) {
    return human("needs_review", "needs review");
  }
  if (input.mergeableState !== "clean" && input.mergeableState !== "mergeable") return human("blocked", "mergeability unconfirmed");
  if (input.filesObserved === false) return human("needs_review", "files not inspected");
  return { bucket: "ready_to_land", reasonLabel: "ready to land", priority: 3 };
}

export function buildFactoryBatchMergePlan(items: readonly FactoryBatchItem[]): FactoryBatchMergePlan {
  const eligible: FactoryBatchMergePlan["eligible"] = [];
  const held: FactoryBatchMergePlan["held"] = [];
  const reasons = new Set<string>();
  for (const item of items) {
    if (item.lifecycle !== "open") continue;
    const { bucket, reasonLabel } = classifyFactoryQueueBucket(item);
    const { projectKey, prNumber, prUrl } = item;
    if (bucket === "ready_to_land" && item.headOid) eligible.push({ projectKey, prNumber, prUrl, expectedHeadOid: item.headOid });
    else {
      held.push({ projectKey, prNumber, reason: `#${prNumber} ${reasonLabel}` });
      reasons.add(reasonLabel.replace(/^touches /, ""));
    }
  }
  return { eligible, held, summaryLine: `${eligible.length} merge · ${held.length} held${held.length ? ": " + [...reasons].join(", ") : ""}` };
}

/** Default Queue snooze horizon (24h). Snoozes wake early automatically whenever PR head advances. */
export const DEFAULT_FACTORY_QUEUE_SNOOZE_MS = 24 * 60 * 60 * 1000;

export interface FactoryQueueSnoozeRecord {
  repositoryKey: string;
  prNumber: number;
  headOid: string;
  snoozedUntil: number;
  snoozedAt: number;
}

export interface FactoryQueueSnoozeRequest {
  repositoryKey: string;
  prNumber: number;
  headOid: string;
  /** Optional epoch ms expiry; defaults to `now + DEFAULT_FACTORY_QUEUE_SNOOZE_MS`. */
  snoozedUntil?: number;
}

export interface FactoryQueueUnsnoozeRequest {
  repositoryKey: string;
  prNumber: number;
}

export function normalizeFactoryQueueSnoozeRepositoryKey(repositoryKey: string): string {
  return repositoryKey.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\.git$/, "");
}

export function factoryQueueSnoozeKey(repositoryKey: string, prNumber: number): string {
  return `${normalizeFactoryQueueSnoozeRepositoryKey(repositoryKey)}#${prNumber}`;
}

/**
 * Pure active check for a persisted Queue snooze. Auto-expires when either
 * `now >= snoozedUntil` or the PR's head OID advances past `record.headOid`,
 * requiring zero SQLite writes on read or wake.
 */
export function isFactoryQueueSnoozeActive(
  record: Pick<FactoryQueueSnoozeRecord, "headOid" | "snoozedUntil">,
  currentHeadOid: string | undefined,
  now: number,
): boolean {
  if (!Number.isFinite(record.snoozedUntil) || now >= record.snoozedUntil) return false;
  if (
    record.headOid.trim()
    && currentHeadOid?.trim()
    && record.headOid.trim().toLowerCase() !== currentHeadOid.trim().toLowerCase()
  ) {
    return false;
  }
  return true;
}
