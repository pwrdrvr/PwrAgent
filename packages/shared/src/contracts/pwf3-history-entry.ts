import type { AppServerThreadEntry, AppServerThreadMessageOrigin } from "./normalized-app-server";
import type { DetCbor } from "./pwf3";
import { backend } from "./pwf3-navigation-fields";
import {
  array, bool, enumeration as one, literal as lit, optional as opt, pair, recursive, SchemaError,
  struct as row, text, union, type Schema,
} from "./pwf3-schema";

// THREADS_CORE v4 desktop entry. Record keys are one-based in declaration
// order and append-only. This projection is independent of the portable
// history/event segment and never appears in a baseline subscription.
const body = text(16 * 1024 * 1024);
export const nil: Schema<null> = {
  describe: () => ({ kind: "ref", name: "null" }),
  parse(input, _, path) {
    if (input !== null) throw new SchemaError("type", path, "null");
    return { wire: null, value: null };
  },
};
// The deterministic profile is integer-only. Preserve fractional provider
// timings with a canonical decimal string, never a rounded integer.
export const decimal: Schema<number> = {
  describe: () => ({ kind: "ref", name: "decimal" }),
  parse(input, mode, path) {
    const value = mode === "decode" && typeof input === "string" ? Number(input) : input;
    if (typeof value !== "number" || !Number.isFinite(value) || (mode === "decode" && String(value) !== input)) {
      throw new SchemaError("type", path, "finite decimal");
    }
    return { wire: String(value), value };
  },
};

// Provider approval evidence is a data record. Its keys are data, never
// operation fields. Preserve nulls, arrays and nested records distinctly.
export const providerValue: Schema<unknown> = {
  describe: () => ({ kind: "ref", name: "provider value" }),
  parse(input, mode, path) {
    function visit(v: unknown, depth: number): { value: unknown; wire: DetCbor } {
      if (depth > 32) throw new SchemaError("depth", path, "approval evidence");
      if (v === null || typeof v === "boolean" || typeof v === "string") return { value: v, wire: v };
      if (Array.isArray(v)) {
        const a = v.map(child => visit(child, depth + 1));
        return { value: a.map(p => p.value), wire: a.map(p => p.wire) };
      }
      if (mode === "encode" && typeof v === "number" && Number.isFinite(v)) {
        return { value: v, wire: new Map([[1, String(v)]]) };
      }
      if (mode === "decode" && v instanceof Map && v.size === 1 && v.has(1)) {
        return decimal.parse(v.get(1), mode, path);
      }
      const fields = mode === "decode" ? v instanceof Map && v.size === 1 && v.get(2)
        : v && typeof v === "object" && Object.entries(v);
      if (!Array.isArray(fields)) throw new SchemaError("type", path, "approval fields");
      const entries = new Map<string, unknown>();
      const pairs: DetCbor[] = [];
      for (const field of fields) {
        if (!Array.isArray(field) || field.length !== 2 || typeof field[0] !== "string" || entries.has(field[0])) {
          throw new SchemaError("type", path, "unique approval field");
        }
        const child = visit(field[1], depth + 1);
        entries.set(field[0], child.value);
        pairs.push([field[0], child.wire]);
      }
      return { value: Object.fromEntries(entries), wire: new Map([[2, pairs]]) };
    }
    return visit(input, 0);
  },
};
export const approvalEvidence: Schema<Record<string, unknown>> = {
  describe: () => ({ kind: "ref", name: "approval evidence" }),
  parse(input, mode, path) {
    const parsed = providerValue.parse(input, mode, path);
    if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
      throw new SchemaError("type", path, "approval record");
    }
    return { value: Object.fromEntries(Object.entries(parsed.value)), wire: parsed.wire };
  },
};

const memoryCitationEntries = row({
  path: body, lineStart: decimal, lineEnd: decimal, note: body,
});
const memoryCitation = row({
  entries: array(memoryCitationEntries, 65536), threadIds: array(body, 65536),
});
const messageEntryQuestions = row({
  title: body, options: union(nil, array(body, 65536)),
});
const textPart = row({
  type: lit("text"), text: body,
});
const imagePart = row({
  type: lit("image"), url: body, alt: opt(body), sourceUrl: opt(body), width: opt(decimal), height: opt(decimal),
  unavailableReason: opt(body),
});
const filePartAudio = row({
  url: opt(body), fileId: opt(body),
});
const filePart = row({
  audio: opt(filePartAudio), type: lit("file"), name: body, mimeType: opt(body), sizeBytes: opt(decimal),
  path: opt(body),
});
const messagingCausalSourceRef = row({
  ownerId: body, requestId: body, connectionId: opt(body), surfaceSelector: opt(body), instanceId: opt(body),
});
const stackNoticeBy = row({
  threadId: body, actor: one("agent", "automation", "operator"),
});
const stackNoticeProof = row({
  patchIdsMatch: lit(true), dropped: array(body, 65536),
});
const stackNoticeBelow = row({
  branch: body, added: decimal, removed: decimal, files: array(body, 65536),
});
const stackNoticeWorktree = row({
  followed: one("reset --keep", "not checked out"), keptDirty: opt(array(body, 65536)),
});
const stackNoticeCompletion = row({
  child: opt(body), provisioningAbandoned: opt(bool), provisioningIssue: opt(body),
});
const stackNotice = row({
  opId: body, kind: one("restack", "sync", "add_branch", "adopt", "remove", "undo"), stack: body, by: stackNoticeBy,
  branch: body, from: union(nil, body), to: union(nil, body), parent: opt(body),
  position: opt(pair(decimal, decimal)), changedFiles: array(body, 65536), proof: opt(stackNoticeProof),
  below: opt(array(stackNoticeBelow, 65536)), staleReads: opt(array(body, 65536)),
  worktree: opt(stackNoticeWorktree), interruptedBy: opt(lit("operator")), completion: opt(stackNoticeCompletion),
  undo: body,
});
const messageOriginSourceThread = row({
  messageId: opt(body), turnId: opt(body), rootTurnId: opt(body), backend: backend, instanceId: opt(body),
  instanceLabel: opt(body),
  celestialIcon: opt(one("sun", "moon", "ringed-planet", "tilted-ringed-planet", "black-hole")), threadId: body,
  title: opt(body),
});
const messageOriginThreadTodo = row({
  id: body, title: opt(body),
});
const messageOriginMessagingSurface = row({
  id: body, kind: one("dm", "channel", "thread", "topic"), title: opt(body), parentTitle: opt(body),
  ancestorTitle: opt(body),
});
const messageOriginMessagingActor = row({
  platformUserId: body, displayName: opt(body), phoneNumber: opt(body), username: opt(body),
});
export const messageOriginMessaging = row({

  platform: one("telegram", "discord", "slack", "mattermost", "feishu", "googlechat", "msteams", "matrix", "irc", "imessage", "signal", "whatsapp", "line", "zalo", "nextcloud-talk", "synology-chat", "twitch", "nostr", "qqbot", "bluebubbles", "tlon", "voice-call", "custom"),
  sourceUrl: opt(body), surface: messageOriginMessagingSurface, actor: messageOriginMessagingActor,
});
const messageOriginSubAgent = row({
  kind: lit("monitor"), monitorId: body, task: body, outcome: one("success", "failure", "cancelled"), summary: body,
});
const messageOriginReviewAutoFix = row({
  reviewId: body, title: opt(body), findingCount: decimal,
});
const messageOriginPrAutomation = row({
  kind: one("auto-fix", "watch"), prKey: body, prNumber: decimal, prTitle: opt(body), failedCheckUrl: opt(body),
  headSha: body, eventKinds: opt(array(one("ci-failure", "merge-conflict"), 65536)),
  outcome: opt(one("success", "failure", "merged", "closed", "dequeued")),
});
export const messageOrigin = recursive<AppServerThreadMessageOrigin>("origin", self => row({
  kind: one("agent", "automation", "messaging", "pwragent", "sub-agent"),
  causalMessagingSource: opt(messagingCausalSourceRef), causalMessagingAmbiguous: opt(bool), dependencyId: opt(body),
  stackNotice: opt(stackNotice),
  systemReason: opt(one("monitor-job-suggestion", "thread-correspondence", "app-restart", "compaction-recovery", "stack-notice", "auto-compaction", "turn-recovery", "thread-handoff", "dependency-notice")),
  correspondenceRevision: opt(decimal), operatorApproved: opt(bool), sourceThread: opt(messageOriginSourceThread),
  threadTodo: opt(messageOriginThreadTodo), messaging: opt(messageOriginMessaging),
  subAgent: opt(messageOriginSubAgent), reviewAutoFix: opt(messageOriginReviewAutoFix),
  deliveredMessages: opt(array(row({ origin: self, receivedAt: decimal, inputItemCount: decimal }), 65536)), prAutomation: opt(messageOriginPrAutomation),
}));
const threadTurnError = row({
  turnId: body, message: body, category: one("refusal", "error"), occurredAt: opt(decimal),
  errorCode: opt(union(body, decimal)), codexErrorInfo: opt(body), httpStatusCode: opt(decimal),
});
const turnMetadata = row({
  error: opt(threadTurnError), id: body, rootTurnId: opt(union(nil, body)),
  status: opt(one("cancelled", "in_progress", "completed", "failed", "interrupted")), startedAt: opt(decimal),
  completedAt: opt(decimal), durationMs: opt(decimal),
});
const messageEntry = row({
  startedAtMs: opt(decimal), completedAtMs: opt(decimal), memoryCitation: opt(memoryCitation), id: body,
  role: one("user", "assistant"), text: body, delivery: opt(lit("async")),
  questions: opt(array(messageEntryQuestions, 65536)),
  parts: opt(array(union(textPart, imagePart, filePart), 65536)), origin: opt(messageOrigin),
  createdAt: opt(decimal), type: lit("message"), phase: opt(one("commentary", "partial", "final")),
  turn: opt(turnMetadata),
});
const subAgentCallDetailAgents = row({
  threadId: body, name: opt(body), status: opt(body), message: opt(body),
});
const subAgentCallDetail = row({
  backend: backend, origin: one("pwragent", "codex-native"),
  operation: one("spawn", "wait", "send_input", "resume", "close", "complete", "interrupt", "unknown"),
  agents: array(subAgentCallDetailAgents, 65536), model: opt(body), reasoningEffort: opt(body), fastMode: opt(bool),
});
const commandDetail = row({
  displayCommand: body, rawCommand: opt(body), outputDeferred: opt(lit(true)),
  source: opt(one("agent", "shell", "tool")), cwd: opt(body), output: opt(body), exitCode: opt(decimal),
  durationMs: opt(decimal), subAgent: opt(subAgentCallDetail),
});
const fileDiffRef = row({
  source: one("thread", "live"), key: body, threadId: body, entryId: body, detailId: body, backend: opt(backend),
});
const fileDiff = row({
  kind: one("add", "delete", "update"), diff: body, diffRef: opt(fileDiffRef),
  diffRefs: opt(array(fileDiffRef, 65536)), additions: decimal, removals: decimal, omittedReason: opt(body),
  originalLength: opt(decimal),
});
const browserUseWebMcpTool = row({
  name: body, title: opt(body), sourceHostname: opt(body),
});
const browserUseDetail = row({
  backend: opt(body), browserFamily: opt(body), browserId: opt(body), url: opt(body), tabId: opt(body),
  handoffReason: opt(one("authentication", "captcha", "user_requested", "other")), cloudHandoff: opt(bool),
  sessionEnded: opt(bool), screenshotUrl: opt(body), webMcpTools: opt(array(browserUseWebMcpTool, 65536)),
});
const guardianReviewDetail = row({
  reviewId: body, threadId: body, turnId: opt(body),
  status: one("in_progress", "approved", "denied", "timed_out", "aborted"), actionSummary: body,
  riskLevel: opt(body), userAuthorization: opt(body), rationale: opt(body), decisionSource: opt(body),
  approvalEvent: opt(approvalEvidence),
});
const imageGenerationDetail = row({
  status: body, revisedPrompt: opt(body), savedPath: opt(body), transparentBackground: opt(bool),
  failureMessage: opt(body),
});
const artifactDetail = row({
  id: opt(body), url: body, title: opt(body), version: opt(body),
  change: one("read", "created", "updated", "unchanged", "opened", "deleted", "touched"), pageName: opt(body),
});
const sleepDetail = row({
  requestedDurationMs: opt(decimal), replayed: opt(lit(true)),
});
const resourceOwner = row({
  server: body, environmentId: opt(body), sourceKey: opt(body), connectionId: opt(body),
});
const activityDetailOutputFiles0 = row({
  server: body, environmentId: opt(body), sourceKey: opt(body), connectionId: opt(body), kind: lit("resource"),
  uri: body, name: body, mimeType: opt(body), title: opt(body),
});
const activityDetailOutputFiles1 = row({
  kind: lit("projectDocument"), documentId: body, name: body,
});
export const activityDetail = row({
  startedAtMs: opt(decimal), completedAtMs: opt(decimal), hookRunId: opt(body), id: body,
  kind: one("read", "write", "command"), label: body, images: opt(array(imagePart, 65536)), markdown: opt(body),
  path: opt(body), url: opt(body), status: opt(one("cancelled", "in_progress", "completed", "failed")),
  command: opt(commandDetail), fileDiff: opt(fileDiff), mcpAppResourceUri: opt(body),
  browserUse: opt(browserUseDetail), guardianReview: opt(guardianReviewDetail),
  imageGeneration: opt(imageGenerationDetail), artifact: opt(artifactDetail), sleep: opt(sleepDetail),
  outputSource: opt(union(resourceOwner, lit("project_write"))),
  outputFiles: opt(array(union(activityDetailOutputFiles0, activityDetailOutputFiles1), 65536)),
});
const artifactRef = row({
  id: opt(body), url: body, title: opt(body), version: opt(body),
  change: one("read", "created", "updated", "unchanged", "opened", "deleted", "touched"), pageName: opt(body),
  touchedAt: opt(decimal),
});
const browserUsePresentation = row({
  standalone: opt(bool), title: body, surfaceLabel: opt(body), backend: opt(body), browserFamily: opt(body),
  browserId: opt(body), url: opt(body),
  handoffReason: opt(one("authentication", "captcha", "user_requested", "other")), cloudHandoff: opt(bool),
  sessionEnded: opt(bool), screenshotUrl: opt(body), stepCount: decimal,
  webMcpTools: opt(array(browserUseWebMcpTool, 65536)), hasNonBrowserDetails: opt(bool), ambiguousSurface: opt(bool),
});
const activityEntryDetailsRef = row({
  backend: backend, threadId: body, turnId: body, entryId: body, revision: body, itemIds: opt(array(body, 65536)),
});
const threadUsageLineRecordRequestPricingCodexCredits = row({
  rateIds: array(body, 65536), totalCreditMicros: decimal,
});
const threadUsageLineRecordRequestPricing = row({
  apiRateIds: array(body, 65536), codexCredits: opt(threadUsageLineRecordRequestPricingCodexCredits),
});
const threadUsageLineRecord = row({
  backend: body, accountKey: opt(body), cacheWriteInputCostMicros: opt(decimal), cacheWriteInputTokens: opt(decimal),
  cachedInputCostMicros: decimal, cachedInputTokens: decimal, cacheReadsReported: opt(lit(true)),
  completedAt: opt(decimal), createdAt: decimal, currency: body, cumulativeCachedInputTokens: opt(decimal),
  cumulativeCacheWriteInputTokens: opt(decimal), cumulativeInputTokens: opt(decimal),
  cumulativeOutputTokens: opt(decimal), cumulativeReasoningOutputTokens: opt(decimal),
  cumulativeTotalCostMicros: opt(decimal), cumulativeTotalTokens: opt(decimal),
  cumulativeUncachedInputTokens: opt(decimal), fastMode: opt(bool), inputTokens: decimal, model: opt(body),
  modelLabel: opt(body), observedColdReplayCount: opt(decimal), observedColdReplayUncachedTokens: opt(decimal),
  observedHotReplayCachedTokens: opt(decimal), observedHotReplayCount: opt(decimal),
  finalContextTokens: opt(decimal), peakContextTokens: opt(decimal), modelContextWindow: opt(decimal),
  outputCostMicros: decimal, outputTokens: decimal, parentThreadId: opt(body),
  priceStatus: one("priced", "unpriced"),
  priceUnavailableReason: opt(one("missing-model", "missing-rate", "unsupported-service-tier", "insufficient-token-breakdown")),
  provider: body, pricingCatalogId: opt(body), pricingCatalogVersion: opt(body),
  pricingBasis: opt(one("aggregate", "request-components", "provider-reported", "decisions-output-uncharged", "configured-provider")),
  pricingRateId: opt(body), requestPricing: opt(threadUsageLineRecordRequestPricing), reasoningEffort: opt(body),
  reasoningOutputTokens: decimal,
  scope: one("monitor", "turn", "latest-request", "total", "backfill", "fork-baseline"), serviceTier: opt(body),
  settingsConfidence: opt(one("unknown", "exact", "observed", "fallback")),
  settingsSource: opt(one("monitor", "unknown", "event", "turn-context", "observed-settings", "thread-overlay")),
  source: one("monitor", "live", "backfill", "hydration", "openai_decisions"), sourceItemId: opt(body),
  startedAt: opt(decimal), status: one("pending", "finalized", "superseded"), threadId: body,
  totalCostMicros: decimal, totalTokens: decimal, turnId: opt(body), turnUsageAttributed: opt(bool),
  uncachedInputCostMicros: decimal, uncachedInputTokens: decimal, usageLineId: body, usageTurnId: opt(body),
});
const activityEntry = row({
  startedAtMs: opt(decimal), completedAtMs: opt(decimal), hookPrompt: opt(lit(true)), type: lit("activity"),
  id: body, summary: body, createdAt: opt(decimal), tone: opt(lit("warning")),
  status: opt(one("cancelled", "in_progress", "completed", "failed")), details: array(activityDetail, 65536),
  artifacts: opt(array(artifactRef, 65536)), browserUse: opt(browserUsePresentation),
  itemIds: opt(array(body, 65536)), detailsRef: opt(activityEntryDetailsRef), turn: opt(turnMetadata),
  usageLine: opt(threadUsageLineRecord),
});
const planStep = row({
  step: body, status: one("in_progress", "completed", "pending"),
});
const planEntry = row({
  startedAtMs: opt(decimal), completedAtMs: opt(decimal), type: lit("plan"), id: body, createdAt: opt(decimal),
  explanation: opt(body), markdown: opt(body), steps: array(planStep, 65536), turn: opt(turnMetadata),
});
const reviewEntryReviewer = row({
  backend: backend, model: opt(body), reasoningEffort: opt(body),
});
const reviewPullRequest = row({
  provider: body, org: body, repo: body, number: decimal, url: body, title: opt(body), headRefName: opt(body),
  baseRefName: opt(body),
});
const reviewPullRequestSnapshot = row({
  pullRequest: reviewPullRequest, baseCommit: body, headCommit: body, mergeBaseCommit: body, capturedAt: decimal,
  changedPaths: opt(array(body, 65536)),
});
const reviewContext = row({
  workspacePath: body, projectLabel: opt(body), repositoryPath: opt(body), gitBranch: opt(body),
  baseBranch: opt(body), headCommit: opt(body), reviewedTree: opt(body), baseCommit: opt(body),
  pullRequestSnapshot: opt(reviewPullRequestSnapshot), pullRequest: opt(union(nil, reviewPullRequest)),
  pullRequests: opt(array(reviewPullRequest, 65536)),
  pullRequestSnapshots: opt(array(reviewPullRequestSnapshot, 65536)),
});
const reviewFindingCode_locationLine_range = row({
  start: decimal, end: decimal,
});
const reviewFindingCode_location = row({
  absolute_file_path: body, line_range: reviewFindingCode_locationLine_range,
});
const reviewFinding = row({
  title: body, body: body, confidence_score: decimal, priority: opt(decimal), category: opt(body),
  code_location: reviewFindingCode_location,
});
const reviewOutput = row({
  findings: array(reviewFinding, 65536), overall_correctness: one("patch is correct", "patch is incorrect"),
  overall_explanation: body, overall_confidence_score: opt(decimal),
});
const reviewCouldNotRun = row({
  reason: one("other", "access_denied", "sandbox", "missing_context", "no_verdict"), explanation: body,
});
const reviewEntryPinnedBranchReview = row({
  attemptId: body, verdict: one("clear", "findings", "inconclusive"),
});
const reviewEntry = row({
  startedAtMs: opt(decimal), completedAtMs: opt(decimal), type: lit("review"), id: body, createdAt: opt(decimal),
  status: opt(one("cancelled", "in_progress", "completed", "failed")), review: body, displayText: opt(body),
  reviewer: opt(reviewEntryReviewer), context: opt(reviewContext), output: opt(reviewOutput),
  couldNotRun: opt(reviewCouldNotRun), pinnedBranchReview: opt(reviewEntryPinnedBranchReview),
  turn: opt(turnMetadata),
});
const reasoningBodyRef = row({
  backend: backend, threadId: body, turnId: opt(body), entryId: body, revision: body,
});
const reasoningEntry = row({
  startedAtMs: opt(decimal), completedAtMs: opt(decimal), type: lit("reasoning"), id: body, createdAt: opt(decimal),
  completedAt: opt(decimal), durationMs: opt(decimal),
  status: opt(one("cancelled", "in_progress", "completed", "failed")), summary: array(body, 65536),
  content: array(body, 65536), preview: opt(body), bodyDeferred: opt(bool), bodyRef: opt(reasoningBodyRef),
  turn: opt(turnMetadata),
});
export const desktopEntry: Schema<AppServerThreadEntry> = union(messageEntry, activityEntry, planEntry, reviewEntry, reasoningEntry);
