import type { FactoryRiskRouting, FactoryPrMergeableState, FactoryRun } from "./factory-autopilot";
import { sensitiveKind } from "./factory-landing-risk";
import {
  isFactoryBotAuthor,
  type FactoryProjectProjection,
  type FactoryProjectPullRequest,
} from "./factory-projection";
import {
  classifyReviewCoveragePath,
  createReviewCoveragePolicyMatcher,
  type FactoryReviewCoverageSummary,
} from "./factory-review-coverage";

export interface FactoryRollbackInput {
  inventoryKind?: FactoryRollback["kind"];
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
  kind: "clean_revert" | "careful_deps" | "careful_migration" | "irreversible_ops";
  label: string;
  reason: string;
}

export interface FactoryBlastRadius {
  totalFiles: number;
  additions: number;
  deletions: number;
  logicFiles: number;
  depsConfigFiles?: number;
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
  changedFiles?: readonly string[];
  changedLines?: number;
  reviewDecision?: "approved" | "changes_requested" | "review_required";
  riskRouting?: FactoryRiskRouting;
  policyPending?: boolean;
  requireExactHeadReview?: boolean;
  hasRecentAgentCompletion?: boolean;
  awaitingApproval?: boolean;
  postMergeFailure?: boolean;
  queueEvicted?: boolean;
  ownerOffline?: boolean;
  /** Open human PR that already rewrites this bot dependency update's files (see `findFactoryBotUpdatesWaitingOnHumanPrs`). */
  waitingOnPr?: number;
}

export interface FactoryUpdateOverlapPr {
  number: number;
  lifecycle: FactoryProjectPullRequest["lifecycle"];
  isBot: boolean;
  /** False for a PR from outside the selected repository, which never parks a bot update. */
  firstParty?: boolean;
  hasOwningThread: boolean;
  /** Undefined when the full changed-file list has not been observed. */
  changedFiles?: readonly string[];
}

export interface FactoryQueueDecision {
  bucket: "ready_to_land" | "needs_you" | "background";
  reasonKind?: "cant_undo" | "blocked" | "needs_review";
  reasonLabel: string;
  priority: number;
  readyReason?: "reviewed" | "github_approved" | "low_risk";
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

export const FACTORY_PROJECTS_BATCH_LIMIT = 64;

export interface FactoryProjectsBatchRequest {
  projects: Array<{ projectKey: string; repository?: string }>;
  refresh?: boolean;
  waitForReviewCoverage?: boolean;
}

export type FactoryProjectsBatchResult = Array<
  { projectKey: string; ok: true; projection: FactoryProjectProjection }
  | { projectKey: string; ok: true; localOnly: true }
  | { projectKey: string; ok: false; message: string }
>;

export const FACTORY_CHANGED_FILE_GROUP_LABELS = {
  Logic: "Logic", Tests: "Tests", Docs: "Docs", deps_config: "Deps / Config",
} as const;
export type FactoryChangedFileGroupName = keyof typeof FACTORY_CHANGED_FILE_GROUP_LABELS;

export interface FactoryGroupedFile {
  path: string;
  additions: number;
  deletions: number;
  group: FactoryChangedFileGroupName;
}

const migration = /(?:^|[/_.-])(?:migrations?|migrate|drizzle|prisma)(?:[/_.-]|$)|\.(?:sql|sqlite3?|prisma)$/i;
const irreversible = /(?:^|\/)\.github\/workflows\/[^/]*(?:release|publish|deploy)|(?:^|\/)(?:scripts|ops)\/.*(?:purge|destroy|wipe|truncate|drop|delete|reset)[/_.-]/i;
const policy = createReviewCoveragePolicyMatcher();
const MAX_POLICY_MATCHER_CACHE = 64;
const policyMatcherCache = new Map<string, (filePath: string) => boolean>();

function getReviewCoveragePolicyMatcher(patterns?: readonly string[]): (filePath: string) => boolean {
  if (!patterns?.length) return policy;
  const cacheKey = patterns.join("\0");
  const cached = policyMatcherCache.get(cacheKey);
  if (cached) return cached;
  const compiled = createReviewCoveragePolicyMatcher(patterns);
  if (policyMatcherCache.size >= MAX_POLICY_MATCHER_CACHE) {
    const oldest = policyMatcherCache.keys().next().value;
    if (oldest !== undefined) policyMatcherCache.delete(oldest);
  }
  policyMatcherCache.set(cacheKey, compiled);
  return compiled;
}

function changesMigration(file: string): boolean {
  const kind = sensitiveKind(file);
  return classifyReviewCoveragePath(file) === "logic" && kind !== "dependencies"
    && (migration.test(file) || kind === "migration");
}

export function classifyFactoryChangedFileGroup(filePath: string): FactoryChangedFileGroupName {
  if (sensitiveKind(filePath) === "dependencies"
    || /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lock[^/]*|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|tsconfig[^/]*\.json|\.?eslint[^/]*|\.?oxlint[^/]*|\.prettierrc[^/]*|Dockerfile[^/]*|Makefile)$|\.(?:toml|ya?ml)$|(?:^|\/)\.github\//i.test(filePath)) return "deps_config";
  const kind = classifyReviewCoveragePath(filePath);
  if (kind === "test") return "Tests";
  if (kind === "doc") return "Docs";
  return "Logic";
}

export function groupFactoryChangedFiles(
  files: readonly { path: string; additions: number; deletions: number }[],
): Record<FactoryChangedFileGroupName, FactoryGroupedFile[]> {
  const groups: Record<FactoryChangedFileGroupName, FactoryGroupedFile[]> = {
    deps_config: [],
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
  if (input.inventoryKind === "irreversible_ops" || input.changedFiles.some((file) => irreversible.test(file))
    || /\b(?:drop\s+(?:table|database|column)|truncate\s+table)\b/i.test(input.body ?? "")) {
    return { kind: "irreversible_ops", label: "Irreversible operations", reason: "A revert may leave data or deployed releases changed." };
  }
  if (input.inventoryKind === "careful_migration" || input.changedFiles.some(changesMigration) || /\balter\s+table\b/i.test(input.body ?? "")) {
    return { kind: "careful_migration", label: "Migration", reason: "Check schema and data compatibility before reverting." };
  }
  if (input.inventoryKind === "careful_deps" || input.changedFiles.some((path) => sensitiveKind(path) === "dependencies")) {
    return { kind: "careful_deps", label: "Dependency change", reason: "Changes dependencies." };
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
  const counts = { Logic: 0, Tests: 0, Docs: 0, deps_config: 0 };
  const areas = new Map<string, number>();
  const flags = new Set<string>();
  const matches = new Set(input.alwaysHumanMatches);
  const matcher = getReviewCoveragePolicyMatcher(input.alwaysHumanPatterns);
  for (const file of files) {
    counts[classifyFactoryChangedFileGroup(file)]++;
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
    logicFiles: counts.Logic, testFiles: counts.Tests, docFiles: counts.Docs,
    ...(counts.deps_config > 0 ? { depsConfigFiles: counts.deps_config } : {}),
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

/** Merge protection applies even inside test and documentation directories. */
export function isProtectedFactoryPath(path: string): boolean {
  const normalized = path.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
  return policy(path) || /(^|\/)\.pwragent\//i.test(path) || Boolean(sensitiveKind(path)) || migration.test(normalized)
    || /(?:^|[/._-])(?:polic(?:y|ies)|auth(?:n|z|entication|orization)?|oauth|credentials?|login|permissions?|rbac|acl|secrets?|schema|migrations?|dependencies|deps?|dependabot|renovate|ci|github|gitlab|circleci|workflows?|actions|releases?|deploy|publish|signing|changelog|dependency-cruiser|jenkinsfile|buildkite|travis|codeowners)(?:[/._-]|$)/.test(normalized)
    || /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|pipfile|gemfile|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|cargo\.toml|go\.(?:mod|sum)|deno\.jsonc?|npm-shrinkwrap\.json)$|\.lock$/i.test(path);
}

export function isSmallFactoryChange(
  files: readonly { path: string; previousPath?: string }[],
  lines: number | undefined,
  routing?: FactoryRiskRouting,
): boolean {
  const eligible = (path: string) => {
    if (!path || path !== path.trim() || path.includes("\\") || /\p{Cc}/u.test(path) || isProtectedFactoryPath(path)) return false;
    const group = classifyFactoryChangedFileGroup(path);
    return group === "Docs" || (group === "Tests"
      && /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec)\.[a-z0-9]+$/i.test(path));
  };
  return routing?.allowLowRiskFastPath !== false
    && files.length > 0 && files.length <= Math.min(5, routing?.lowRiskMaxFiles ?? 5)
    && lines !== undefined && Number.isSafeInteger(lines) && lines >= 0
    && lines <= Math.min(80, routing?.lowRiskMaxLines ?? 80)
    && files.every((file) => eligible(file.path) && (file.previousPath === undefined || eligible(file.previousPath)));
}

function isLowRiskFactoryDiff(input: FactoryQueueInput): boolean {
  return input.reviewDecision !== "changes_requested"
    && isSmallFactoryChange((input.changedFiles ?? []).map((path) => ({ path })), input.changedLines, input.riskRouting);
}

export function factoryMergeability(pr?: FactoryProjectPullRequest): FactoryPrMergeableState {
  const local = pr?.localState?.mergeable;
  if (local === "conflicting") return local;
  const inventory = pr?.activity?.mergeable;
  return inventory ?? local ?? "unknown";
}

export function compareFactoryNeedsPriority(
  a: { priority: number; isBot: boolean; hasOwningThread: boolean; updatedAt: number },
  b: { priority: number; isBot: boolean; hasOwningThread: boolean; updatedAt: number },
): number {
  return Number(a.isBot && !a.hasOwningThread) - Number(b.isBot && !b.hasOwningThread)
    || a.priority - b.priority
    || b.updatedAt - a.updatedAt;
}

export function factoryRunHasThread(run?: Pick<FactoryRun, "threads" | "linkedThread">): boolean {
  return Boolean(run && (run.linkedThread || Object.values(run.threads).some(Boolean)));
}

/** An inventory-only run has a fresh creation time even for a six-week-old draft. */
export function factoryAgentRunActivity(run?: FactoryRun): number | undefined {
  if (!run) return undefined;
  let latest = run.linkedThread?.updatedAt;
  for (const step of run.steps) {
    if (step.completedAt && ["spec_drafted", "builder_opened_pr", "verifier_passed", "verifier_failed", "review_round", "review_settled", "steward_push"].includes(step.kind)) {
      latest = Math.max(latest ?? 0, step.completedAt);
    }
  }
  return latest;
}

export function factoryRunFilesAtHead(run: FactoryRun | undefined, head?: string): string[] | undefined {
  return head && run?.headOid === head && run.prFilesHeadOid === head && !run.prFilesIncomplete ? run.changedFiles : undefined;
}

export { isFactoryBotAuthor };

export function factoryUpdateOverlapInput(
  pr: FactoryProjectPullRequest,
  run?: FactoryRun,
  hasLinkedThread = false,
): FactoryUpdateOverlapPr {
  return {
    number: pr.number,
    lifecycle: pr.lifecycle,
    isBot: isFactoryBotAuthor(pr.activity?.author, pr.activity?.isBot),
    firstParty: pr.firstParty,
    hasOwningThread: Boolean(pr.localState?.threads.length || hasLinkedThread || factoryRunHasThread(run)),
    changedFiles: pr.activity?.changedFilesTruncated
      ? undefined
      : pr.activity?.changedFiles ?? factoryRunFilesAtHead(run, pr.revision?.headOid),
  };
}

/**
 * Maps each unowned bot dependency update to the lowest-numbered open, first-party
 * human PR that changes one of the same files. Landing that PR rewrites the update's
 * manifests, and the bot then rebases or closes it, so until then the update
 * is not the operator's next decision.
 */
export function findFactoryBotUpdatesWaitingOnHumanPrs(prs: readonly FactoryUpdateOverlapPr[]): Map<number, number> {
  const lowestHumanPrByFile = new Map<string, number>();
  for (const pr of prs) {
    if (pr.lifecycle !== "open" || pr.isBot || pr.firstParty === false || !pr.changedFiles) continue;
    for (const file of pr.changedFiles) {
      const current = lowestHumanPrByFile.get(file);
      if (current === undefined || pr.number < current) lowestHumanPrByFile.set(file, pr.number);
    }
  }
  const waiting = new Map<number, number>();
  if (lowestHumanPrByFile.size === 0) return waiting;
  for (const pr of prs) {
    if (pr.lifecycle !== "open" || !pr.isBot || pr.hasOwningThread || !pr.changedFiles?.length) continue;
    if (!pr.changedFiles.every((file) => classifyFactoryChangedFileGroup(file) === "deps_config")) continue;
    let target: number | undefined;
    for (const file of pr.changedFiles) {
      const human = lowestHumanPrByFile.get(file);
      if (human !== undefined && (target === undefined || human < target)) target = human;
    }
    if (target !== undefined) waiting.set(pr.number, target);
  }
  return waiting;
}

export function hasRecentFactoryCompletion(threads?: readonly { updatedAt?: number }[], runUpdatedAt?: number, now = Date.now()): boolean {
  const recent = (at?: number) => at !== undefined && at <= now && now - at <= 48 * 60 * 60 * 1000;
  return recent(runUpdatedAt) || Boolean(threads?.some((thread) => recent(thread.updatedAt)));
}

export function classifyFactoryQueueBucket(input: FactoryQueueInput): FactoryQueueDecision {
  const background = (reasonLabel: string): FactoryQueueDecision => ({ bucket: "background", priority: 4, reasonLabel });
  const human = (reasonKind: NonNullable<FactoryQueueDecision["reasonKind"]>, reasonLabel: string): FactoryQueueDecision =>
    ({ bucket: "needs_you", priority: { cant_undo: 0, blocked: 1, needs_review: 2 }[reasonKind], reasonKind, reasonLabel });
  if (input.postMergeFailure) return human("cant_undo", "post-merge failure");
  if (input.lifecycle !== "open") return background(input.lifecycle);
  if (input.runningTurn || input.managedReviewRunning) return background(input.runningTurn ? "agent running" : "review running");
  if (input.draft) {
    if (input.hasRecentAgentCompletion && input.headOid?.trim() && input.checksHeadOid === input.headOid && input.checks === "passed") {
      return human("needs_review", "draft (agent finished)");
    }
    return background("draft");
  }
  if (input.waitingOnPr !== undefined) return background(`waiting on #${input.waitingOnPr}`);
  if (input.rollbackKind === "irreversible_ops" || input.rollbackKind === "careful_migration") {
    return human("cant_undo", input.rollbackKind === "careful_migration" ? "migration" : "irreversible operations");
  }
  if (input.awaitingApproval) return human("cant_undo", "approval needed");
  if (input.ownerOffline) return human("blocked", "owner offline");
  if (input.queueEvicted) return human("blocked", "queue eviction");
  if (input.mergeableState === "conflicting" || input.mergeableState === "dirty") return human("blocked", "conflicts");
  if (input.openFindings !== 0) return human("blocked", "open findings");
  if (!input.headOid?.trim()) return background("head unknown");
  if (input.checksHeadOid !== input.headOid) return background("waiting for head checks");
  if (input.checks === "failed") return human("blocked", "CI failed");
  if (input.checks !== "passed") return background("checks pending");
  // A protected path or a dependency change still reverts cleanly in Git: hold it for review, not as Can't undo.
  // An incomplete file list keeps its own hold below, which callers raise to Can't undo for large diffs.
  if (input.filesObserved !== false) {
    if (input.alwaysHumanMatches.length) return human("needs_review", "touches policy");
    if (input.rollbackKind === "careful_deps") return human("needs_review", "dependency change");
  }
  const coverage = input.reviewCoverage;
  const exact = input.requireExactHeadReview || coverage?.mode === "exact_head";
  const reviewed = coverage?.verdict === "covered" && coverage.currentHead === input.headOid
    && (!exact || coverage.reviewedHead === input.headOid);
  if (exact && !reviewed) return human("needs_review", "needs exact-head review");
  const readyReason = reviewed ? "reviewed"
    : input.reviewDecision === "approved" && input.riskRouting?.allowGithubApprovedReady !== false ? "github_approved"
    : isLowRiskFactoryDiff(input) ? "low_risk" : undefined;
  if (!readyReason) return human("needs_review", "needs review");
  if (input.mergeableState !== "clean" && input.mergeableState !== "mergeable") return human("blocked", "mergeability unconfirmed");
  if (input.filesObserved === false) return human("needs_review", "files not inspected");
  if (input.policyPending) return background("checking project policy");
  return { bucket: "ready_to_land", reasonLabel: "ready to land", readyReason, priority: 3 };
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
