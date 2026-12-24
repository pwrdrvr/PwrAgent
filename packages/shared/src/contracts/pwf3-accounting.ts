import { backend } from "./pwf3-navigation-fields";
import {
  array, bool, enumeration as one, integer, literal, optional as opt, struct as row, text,
  u53, union, type Schema,
} from "./pwf3-schema";
import type { ThreadToolAccounting } from "./normalized-app-server";

const id = text(1024, 1);
const content = text(32768);
const signed = integer(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
const category = one("build-test", "file-io", "git", "mcp", "package-manager", "polling", "search", "shell", "sub-agent", "unknown");
const counts = {
  outputChars: u53, outputLines: u53, estimatedOutputTokens: u53, warningLines: u53,
  errorLines: u53, infoLines: u53, debugLines: u53,
};
const origin = { backend, threadId: id, turnId: opt(id) };
const invocation = row({
  ...origin, itemId: id, invocationId: id, findingId: opt(id), toolName: id, normalizedCommand: opt(content), category,
  status: one("pending", "in_progress", "completed", "failed", "cancelled"),
  startedAt: opt(u53), completedAt: opt(u53), observedAt: u53, updatedAt: u53, sessionId: opt(id),
  processId: opt(id), exitCode: opt(signed), ...counts, outputTruncated: bool,
  outputState: opt(one("available", "compacted", "truncated", "unavailable")), source: opt(one("history", "live")),
  noisy: bool, noisyReason: opt(content), suggestedPrompt: opt(content),
});
const summary = row({
  category, toolName: id, invocationCount: u53, ...counts, noisyInvocationCount: u53, lastObservedAt: u53,
});
const alert = row({
  alertId: id, ...origin, kind: one("large-output", "noisy-polling"), severity: one("warning", "critical"),
  toolName: id, sessionId: opt(id), processId: opt(id), firstObservedAt: u53, lastObservedAt: u53,
  invocationCount: u53, invocationIds: opt(array(id, 2048)), totalOutputChars: u53, estimatedOutputTokens: u53,
  worstInvocationId: opt(id), worstOutputChars: opt(u53), averageIntervalMs: opt(u53), message: content,
  suggestedPrompt: content, createdAt: u53, updatedAt: u53,
});
export const coverage = row({
  analyzerVersion: id, analyzedAt: u53, completeness: one("complete", "partial"), entryCount: u53,
  invocationCount: u53, missingOutputCount: u53, pageCount: u53, scannedThrough: opt(content), explanation: opt(content),
});

// Null means nested capture was unavailable. Zero is a measured count.
const countOrMissing = union(literal(false), u53);
const nullableCount: Schema<number | null> = {
  describe: countOrMissing.describe,
  parse(input, mode, path) {
    const parsed = countOrMissing.parse(mode === "encode" && input === null ? false : input, mode, path);
    return { wire: parsed.wire, value: parsed.value === false ? null : parsed.value };
  },
};
const observation = row({
  observationId: id, turnId: id, callId: id, cellId: id, createdAt: u53, outputCharacters: u53,
  outputPreview: opt(content), outputPreviewTruncated: opt(bool), maxOutputTokens: u53, scriptStatus: id,
  script: opt(content), retrieval: bool, capturedNestedInvocationCount: nullableCount,
  capturedCommandInvocationCount: opt(u53), capturedPollingInvocationCount: opt(u53), capturedPatchInvocationCount: opt(u53),
  capturedOtherInvocationCount: opt(u53), disposition: one("direct", "summarized", "passed_through", "retrieval"),
});
const codeMode = row({
  unclassifiedCellCount: opt(u53), callCount: u53, commandCellCount: nullableCount, directCommandCellCount: nullableCount,
  dispatchClusterCount: nullableCount, multiInvocationClusterCount: nullableCount, largestDispatchCluster: nullableCount,
  nestedCommandInvocationCount: nullableCount, patchCellCount: nullableCount, otherCellCount: nullableCount,
  pollingCellCount: nullableCount, directCount: u53, summarizedCount: u53, passThroughCount: u53, retrievalCount: u53,
  capturedNestedInvocationCount: nullableCount, observations: array(observation, 2048),
});
const decisionCounts = {
  passThroughCount: opt(u53), policyPassThroughCount: opt(u53), helperPassThroughCount: opt(u53), helperDecisionCount: opt(u53),
};
const savings = row({
  currency: literal("USD"), pricedGateCount: u53, gateCount: u53, ...decisionCounts, withoutGateCostMicros: u53,
  gateCostMicros: u53, revealedCostMicros: u53, savingsMicros: signed, directlyObservedReplayCount: u53,
  reconstructedReplayCount: u53, gateModel: opt(id), parentModel: opt(id),
});
const tokenCounts = {
  originalCharacters: u53, baselineParentTokens: u53, replacementTokens: u53, retrievedTokens: u53,
  estimatedParentTokensSaved: signed, cachedReplayCount: opt(u53), cachedBaselineTokens: opt(u53),
  cachedRevealedTokens: opt(u53), estimatedCachedReplayTokensSaved: opt(signed),
};
const interception = row({
  objectId: id, boundedCapture: opt(literal(true)), originalOutputAvailable: opt(bool), originalOutputAvailableUntil: opt(u53),
  turnId: id, toolUseId: id, toolName: id, createdAt: u53, ...tokenCounts,
  replacementCharacters: opt(u53), retrievedCharacters: opt(u53), replayTrackingVersion: opt(literal(2)),
  disposition: opt(one("summarized", "passed_through")), decisionSource: opt(one("helper", "policy")),
  groupMembers: opt(array(row({ objectId: id, toolCallId: id, toolName: id, summary: content }), 512)),
  summary: opt(row({ summary: content, usefulDetails: array(content, 128), suggestedNextStep: opt(content) })),
});
const tokenMiser = row({
  savings: opt(savings), suppressSavings: opt(literal(true)), interceptionCount: u53, boundedCaptureCount: opt(u53),
  ...decisionCounts, ...tokenCounts, interceptions: opt(array(interception, 2048)), codeMode: opt(codeMode),
});
export const accounting: Schema<ThreadToolAccounting> = row({
  analysis: opt(coverage), alerts: array(alert, 2048), invocations: array(invocation, 4096),
  summaries: array(summary, 2048), tokenMiser: opt(tokenMiser),
});
