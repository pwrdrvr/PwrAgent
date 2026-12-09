import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  mapLinearPriorityToNormalized,
  type FactoryTracker,
  type FactoryTrackerFetchByIdsInput,
  type FactoryTrackerFetchCandidatesInput,
  type FactoryTrackerFetchResult,
  type FactoryTrackerWorkItem,
} from "@pwragent/owner-core/factory-tracker";
import type {
  FactoryDeliveryLoopBlockingIssueRef,
  FactoryDeliveryLoopState,
  FactoryLinearIssueCounts,
  FactoryLinearScopeOptions,
} from "@pwragent/shared/factory-delivery-loop";
import { isLinearMcpServerUrl } from "@pwragent/shared/linear-paste";
import type { McpConnectionRecord, McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { SandboxerCleanupTransport } from "../mcp-connections/sandboxer-pr-cleanup";

const LINEAR_SCOPE_NAME = "pwragent-factory-delivery-loop";
const STATUS_CACHE_TTL_MS = 5 * 60_000;
const MAX_SCOPE_OPTION_CACHE_ENTRIES = 32;
const MAX_SCOPE_OPTION_PAGES = 4;
const MAX_SCOPE_OPTIONS_PER_PAGE = 50;
export const MAX_LINEAR_ISSUES_PER_TEAM = 100;
const MAX_RELATION_HYDRATION_ISSUES = 30;
const MAX_EXTERNAL_BLOCKER_LOOKUPS = 30;
const MAX_RELATION_CACHE_ENTRIES = 500;
const LINEAR_KEY_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

export interface LinearWorkflowStatus {
  id?: string;
  name: string;
  type?: string;
}

export interface HydratedLinearIssue {
  id: string;
  key: string;
  title: string;
  description?: string;
  state: FactoryDeliveryLoopState;
  statusName?: string;
  labels: string[];
  branchName?: string;
  updatedAt: number;
  blockedBy: FactoryDeliveryLoopBlockingIssueRef[];
  /** Optional parent issue ref hydrated from Linear `parent` / `parentId` for `parent-child` DAG edges. */
  parent?: FactoryDeliveryLoopBlockingIssueRef;
  /** Optional inverse `blocks` refs hydrated from Linear `relations.blocks`. */
  blocks?: FactoryDeliveryLoopBlockingIssueRef[];
  /** Optional Linear priority value (1 urgent, 2 high, 3 medium, 4 low, 0 none). */
  priority?: number;
  /** Optional Linear web URL. */
  url?: string;
  /** False when relation hydration failed or was deferred for this issue on this sync. */
  relationsHydrated?: boolean;
}

export interface FactoryDeliveryLoopLinearSessionProvider {
  listConnections(): Promise<readonly McpConnectionStatus[]>;
  openSession(params: {
    connectionId: string;
    scopeKey: string;
    signal: AbortSignal;
  }): Promise<SandboxerCleanupTransport>;
}

export interface FactoryDeliveryLoopLinearClient {
  hasLinearConnection(): Promise<boolean>;
  readScopeOptions?(teamKey: string | undefined, signal: AbortSignal): Promise<FactoryLinearScopeOptions>;
  fetchTeamIssues(input: {
    teamKey: string;
    projectId?: string;
    signal: AbortSignal;
  }): Promise<HydratedLinearIssue[]>;
  /**
   * Fetches team issues and workflow statuses in a single MCP session so cold
   * syncs do not open two bridges or run tools/list twice.
   */
  fetchTeamSyncData?(input: {
    teamKey: string;
    projectId?: string;
    signal: AbortSignal;
  }): Promise<{
    issues: HydratedLinearIssue[];
    teamStatuses: LinearWorkflowStatus[];
    issueCounts?: FactoryLinearIssueCounts;
    warnings?: string[];
  }>;
  fetchTeamStatuses?(input: {
    teamKey: string;
    signal: AbortSignal;
  }): Promise<LinearWorkflowStatus[]>;
  /**
   * Fetches specific Linear issues by ID/key with blocking and parent relations
   * in a single MCP session, bounded by `MAX_RELATION_HYDRATION_ISSUES`.
   */
  fetchIssuesByIds?(input: {
    ids: readonly string[];
    signal: AbortSignal;
  }): Promise<{
    issues: HydratedLinearIssue[];
    warnings?: string[];
    complete: boolean;
  }>;
  transitionIssueState(input: {
    issueId: string;
    issueKey: string;
    teamKey?: string;
    previousState?: FactoryDeliveryLoopState;
    nextState: FactoryDeliveryLoopState;
    signal: AbortSignal;
  }): Promise<void>;
  postIssueComment(input: {
    issueId: string;
    issueKey: string;
    body: string;
    signal: AbortSignal;
  }): Promise<void>;
  /** Code-owned tracker label / canonical duplicate link write (never invoked by the model). */
  applyIssueLabel?(input: {
    issueId: string;
    issueKey: string;
    label?: string;
    duplicateOf?: string;
    signal: AbortSignal;
  }): Promise<void>;
}

const TRANSIENT_LINEAR_ERROR_RE = /\b(?:401|403|408|429|500|502|503|504|rate[\s-]?limit|too\s+many\s+requests|timeout|timed\s*out|etimedout|econnreset|econnrefused|unauthorized|forbidden)\b/i;

function isTransientLinearError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return TRANSIENT_LINEAR_ERROR_RE.test(message);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeStateToken(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function mapLinearStateToDeliveryLoopState(
  stateName?: string,
  stateType?: string,
): FactoryDeliveryLoopState {
  const token = stateName ? normalizeStateToken(stateName) : "";
  switch (token) {
    case "backlog":
    case "triage":
      return "backlog";
    case "todo":
    case "to do":
    case "ready":
      return "todo";
    case "in progress":
    case "in development":
    case "building":
    case "implementing":
      return "in_progress";
    case "pending ci":
    case "ci":
    case "awaiting ci":
    case "in agent review":
    case "agent review":
      return "pending_ci";
    case "ready for owner review":
    case "owner review":
    case "in review":
    case "ready for review":
      return "ready_for_owner_review";
    case "external review required":
    case "external review":
      return "external_review_required";
    case "applying feedback":
    case "addressing feedback":
    case "changes requested":
      return "applying_feedback";
    case "approved":
    case "ready to merge":
      return "approved";
    case "done":
    case "completed":
    case "merged":
      return "done";
    case "input required":
    case "needs input":
    case "awaiting input":
    case "waiting for input":
      return "input_required";
    case "deferred":
    case "parked":
    case "on hold":
    case "paused":
      return "deferred";
    case "waiting on subtasks":
    case "split into subtasks":
      return "waiting_on_subtasks";
    case "requires human":
    case "needs human":
    case "blocked":
    case "escalated":
      return "requires_human";
    case "duplicate":
      return "duplicate";
    case "canceled":
    case "cancelled":
    case "wontfix":
    case "won t fix":
      return "canceled";
    default:
      break;
  }

  const normalizedType = stateType ? normalizeStateToken(stateType) : "";
  switch (normalizedType) {
    case "backlog":
    case "triage":
      return "backlog";
    case "unstarted":
      return "todo";
    case "started":
      return "in_progress";
    case "completed":
      return "done";
    case "canceled":
    case "cancelled":
      return "canceled";
    default:
      return "backlog";
  }
}

export function mapDeliveryLoopStateToLinearName(state: FactoryDeliveryLoopState): string {
  switch (state) {
    case "backlog":
      return "Backlog";
    case "todo":
      return "Todo";
    case "in_progress":
      return "In Progress";
    case "pending_ci":
      return "Pending CI";
    case "ready_for_owner_review":
      return "Ready for Owner Review";
    case "external_review_required":
      return "External Review Required";
    case "applying_feedback":
      return "Applying Feedback";
    case "approved":
      return "Approved";
    case "done":
      return "Done";
    case "input_required":
      return "Input Required";
    case "deferred":
      return "Deferred";
    case "waiting_on_subtasks":
      return "Waiting on Subtasks";
    case "requires_human":
      return "Requires Human";
    case "canceled":
      return "Canceled";
    case "duplicate":
      return "Duplicate";
  }
}

const STATE_FALLBACK_ALIASES: Record<FactoryDeliveryLoopState, readonly string[]> = {
  backlog: ["backlog", "triage"],
  todo: ["todo", "to do", "ready"],
  in_progress: ["in progress", "in development"],
  pending_ci: ["pending ci", "in progress"],
  ready_for_owner_review: ["ready for owner review", "in review", "owner review"],
  external_review_required: ["external review required", "external review", "in review"],
  applying_feedback: ["applying feedback", "in progress"],
  approved: ["approved", "ready to merge", "in review"],
  input_required: ["input required", "needs input", "requires human", "needs human", "blocked"],
  deferred: ["deferred", "parked", "on hold", "backlog"],
  waiting_on_subtasks: ["waiting on subtasks", "backlog"],
  done: ["done", "completed"],
  requires_human: ["requires human", "needs human", "blocked"],
  canceled: ["canceled", "cancelled"],
  duplicate: ["duplicate", "canceled", "cancelled"],
};

const LINEAR_FALLBACK_COARSE_BUCKETS: Partial<Record<FactoryDeliveryLoopState, FactoryDeliveryLoopState>> = {
  pending_ci: "in_progress",
  applying_feedback: "in_progress",
  external_review_required: "ready_for_owner_review",
  approved: "ready_for_owner_review",
  input_required: "requires_human",
  deferred: "backlog",
  waiting_on_subtasks: "backlog",
  duplicate: "canceled",
};

/**
 * Returns true when `linearState` is the coarse Linear workflow fallback bucket
 * that `localState` maps to on teams without dedicated delivery-loop sub-states.
 */
export function isLinearFallbackCoarseState(
  localState: FactoryDeliveryLoopState,
  linearState: FactoryDeliveryLoopState,
): boolean {
  return LINEAR_FALLBACK_COARSE_BUCKETS[localState] === linearState;
}

/**
 * Returns true when a Linear team defines a dedicated workflow status matching
 * `state` directly (rather than relying on a coarse fallback like "In Progress").
 */
export function hasDedicatedLinearState(
  state: FactoryDeliveryLoopState,
  teamStatuses: readonly LinearWorkflowStatus[],
): boolean {
  const dedicatedToken = normalizeStateToken(mapDeliveryLoopStateToLinearName(state));
  return teamStatuses.some((entry) => normalizeStateToken(entry.name) === dedicatedToken);
}

export function resolveLinearTargetState(
  state: FactoryDeliveryLoopState,
  teamStatuses: readonly LinearWorkflowStatus[],
): { name: string; id?: string } {
  const aliases = STATE_FALLBACK_ALIASES[state];
  for (const alias of aliases) {
    const matched = teamStatuses.find((entry) => normalizeStateToken(entry.name) === alias);
    if (matched) {
      return { name: matched.name, ...(matched.id ? { id: matched.id } : {}) };
    }
  }
  return { name: mapDeliveryLoopStateToLinearName(state) };
}

export function extractMcpToolJson(result: CallToolResult): unknown {
  if (result.isError) {
    const message = (result.content ?? [])
      .map((block) => (block.type === "text" ? block.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
    throw new Error(message || "Linear MCP tool call failed.");
  }
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  if (structured !== undefined) return structured;

  const textBlocks = (result.content ?? [])
    .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text.trim())
    .filter(Boolean);

  for (const text of textBlocks) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
      if (fenced?.[1]) {
        try {
          return JSON.parse(fenced[1].trim()) as unknown;
        } catch {
          // Try next block.
        }
      }
    }
  }
  return textBlocks.length === 1 ? textBlocks[0] : textBlocks;
}

function readPayloadArray(raw: unknown, keys: readonly string[]): unknown[] | undefined {
  if (Array.isArray(raw)) return raw;
  const rec = asRecord(raw);
  if (!rec) return undefined;
  for (const key of keys) {
    const nested = rec[key];
    if (Array.isArray(nested)) return nested;
    const nestedRec = asRecord(nested);
    if (nestedRec && Array.isArray(nestedRec.nodes)) return nestedRec.nodes;
  }
  return undefined;
}

function unwrapArray(raw: unknown, keys: readonly string[]): unknown[] {
  return readPayloadArray(raw, keys) ?? [];
}

export function parseLinearWorkflowStatuses(raw: unknown): LinearWorkflowStatus[] {
  const entries = unwrapArray(raw, ["statuses", "states", "workflowStates", "nodes", "data", "items"]);
  const statuses: LinearWorkflowStatus[] = [];
  for (const entry of entries) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const name = nonEmptyString(rec.name);
    if (!name) continue;
    statuses.push({
      ...(nonEmptyString(rec.id) ? { id: nonEmptyString(rec.id) } : {}),
      name,
      ...(nonEmptyString(rec.type) ? { type: nonEmptyString(rec.type) } : {}),
    });
  }
  return statuses;
}

function extractLabels(raw: unknown): string[] {
  const list = unwrapArray(raw, ["nodes", "items", "labels"]);
  const labels: string[] = [];
  for (const entry of list) {
    if (typeof entry === "string" && entry.trim()) {
      labels.push(entry.trim());
      continue;
    }
    const rec = asRecord(entry);
    const name = nonEmptyString(rec?.name);
    if (name) labels.push(name);
  }
  return labels;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1_000_000_000_000 ? raw : raw * 1000;
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function extractStateInfo(raw: unknown, fallbackType?: unknown): { name?: string; type?: string } {
  const fallback = nonEmptyString(fallbackType);
  if (typeof raw === "string") {
    return {
      name: raw,
      ...(fallback ? { type: fallback } : {}),
    };
  }
  const rec = asRecord(raw);
  if (!rec) {
    return fallback ? { type: fallback } : {};
  }
  const type = nonEmptyString(rec.type) ?? fallback;
  return {
    name: nonEmptyString(rec.name) ?? nonEmptyString(rec.status),
    ...(type ? { type } : {}),
  };
}

interface ExtractedBlockedByEntry {
  ref: FactoryDeliveryLoopBlockingIssueRef;
  hasInlineState: boolean;
}

function hasRelationKeys(rec: Record<string, unknown>): boolean {
  return rec.relations !== undefined
    || rec.blockedBy !== undefined
    || rec.inverseRelations !== undefined;
}

function extractBlockedByEntries(rec: Record<string, unknown>): ExtractedBlockedByEntry[] {
  const entries: ExtractedBlockedByEntry[] = [];
  const seenKeys = new Set<string>();

  const pushRef = (candidate: unknown) => {
    const node = asRecord(candidate);
    if (!node) return;
    const explicitKey = nonEmptyString(node.identifier) ?? nonEmptyString(node.key);
    const rawId = nonEmptyString(node.id) ?? nonEmptyString(node.issueId);
    const uuid = nonEmptyString(node.uuid);
    const id = explicitKey ? (rawId ?? uuid) : (uuid ?? rawId);
    const key = explicitKey ?? rawId;
    if (!id || !key) return;
    const dedupeKey = key.toLowerCase();
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    const stateInfo = extractStateInfo(node.state ?? node.status, node.statusType);
    const hasInlineState = Boolean(stateInfo.name || stateInfo.type);
    // Linear MCP compact relation refs ({ id: "PWR-281", title: "..." }) omit
    // workflow state; fail closed as non-terminal ("todo") until reconciled
    // against live team issues or an external blocker get_issue lookup.
    const state = hasInlineState
      ? mapLinearStateToDeliveryLoopState(stateInfo.name, stateInfo.type)
      : "todo";
    entries.push({ ref: { id, key, state }, hasInlineState });
  };

  for (const entry of unwrapArray(rec.blockedBy, ["nodes", "items"])) {
    pushRef(entry);
  }

  // Linear MCP v1.0.2 get_issue returns `relations: { blocks: [...], blockedBy: [...] }`.
  const relationsRecord = asRecord(rec.relations);
  if (relationsRecord && relationsRecord.blockedBy !== undefined) {
    for (const entry of unwrapArray(relationsRecord.blockedBy, ["nodes", "items"])) {
      pushRef(entry);
    }
  }

  for (const rel of unwrapArray(rec.relations, ["nodes", "items"])) {
    const relRec = asRecord(rel);
    if (!relRec) continue;
    const type = normalizeStateToken(nonEmptyString(relRec.type) ?? "");
    if (type === "blocked by" || type === "is blocked by") {
      pushRef(relRec.relatedIssue ?? relRec.issue);
    }
  }

  for (const rel of unwrapArray(rec.inverseRelations, ["nodes", "items"])) {
    const relRec = asRecord(rel);
    if (!relRec) continue;
    const type = normalizeStateToken(nonEmptyString(relRec.type) ?? "");
    if (type === "blocks") {
      pushRef(relRec.issue ?? relRec.relatedIssue);
    }
  }

  return entries;
}

function extractParentEntry(rec: Record<string, unknown>): ExtractedBlockedByEntry | undefined {
  const parentObj = asRecord(rec.parent);
  if (parentObj) {
    const explicitKey = nonEmptyString(parentObj.identifier) ?? nonEmptyString(parentObj.key);
    const rawId = nonEmptyString(parentObj.id) ?? nonEmptyString(parentObj.issueId);
    const uuid = nonEmptyString(parentObj.uuid);
    const id = explicitKey ? (rawId ?? uuid) : (uuid ?? rawId);
    const key = explicitKey ?? rawId;
    if (id && key) {
      const stateInfo = extractStateInfo(parentObj.state ?? parentObj.status, parentObj.statusType);
      const hasInlineState = Boolean(stateInfo.name || stateInfo.type);
      const state = hasInlineState
        ? mapLinearStateToDeliveryLoopState(stateInfo.name, stateInfo.type)
        : "todo";
      return { ref: { id, key, state }, hasInlineState };
    }
  }
  const parentId = nonEmptyString(rec.parentId);
  if (parentId) {
    return { ref: { id: parentId, key: parentId, state: "todo" }, hasInlineState: false };
  }
  return undefined;
}

function extractBlocksEntries(rec: Record<string, unknown>): ExtractedBlockedByEntry[] {
  const entries: ExtractedBlockedByEntry[] = [];
  const seenKeys = new Set<string>();

  const pushRef = (candidate: unknown) => {
    const node = asRecord(candidate);
    if (!node) return;
    const explicitKey = nonEmptyString(node.identifier) ?? nonEmptyString(node.key);
    const rawId = nonEmptyString(node.id) ?? nonEmptyString(node.issueId);
    const uuid = nonEmptyString(node.uuid);
    const id = explicitKey ? (rawId ?? uuid) : (uuid ?? rawId);
    const key = explicitKey ?? rawId;
    if (!id || !key) return;
    const dedupeKey = key.toLowerCase();
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    const stateInfo = extractStateInfo(node.state ?? node.status, node.statusType);
    const hasInlineState = Boolean(stateInfo.name || stateInfo.type);
    const state = hasInlineState
      ? mapLinearStateToDeliveryLoopState(stateInfo.name, stateInfo.type)
      : "todo";
    entries.push({ ref: { id, key, state }, hasInlineState });
  };

  const relationsRecord = asRecord(rec.relations);
  if (relationsRecord && relationsRecord.blocks !== undefined) {
    for (const entry of unwrapArray(relationsRecord.blocks, ["nodes", "items"])) {
      pushRef(entry);
    }
  }

  for (const rel of unwrapArray(rec.relations, ["nodes", "items"])) {
    const relRec = asRecord(rel);
    if (!relRec) continue;
    const type = normalizeStateToken(nonEmptyString(relRec.type) ?? "");
    if (type === "blocks") {
      pushRef(relRec.relatedIssue ?? relRec.issue);
    }
  }

  return entries;
}

function extractLinearPriority(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 4) {
    return raw;
  }
  const rec = asRecord(raw);
  if (rec && typeof rec.value === "number" && Number.isInteger(rec.value) && rec.value >= 0 && rec.value <= 4) {
    return rec.value;
  }
  return undefined;
}

export function extractBlockedByRefs(rec: Record<string, unknown>): FactoryDeliveryLoopBlockingIssueRef[] {
  return extractBlockedByEntries(rec).map((entry) => entry.ref);
}

function reconcileBlockedByWithIssues(
  blockedBy: readonly FactoryDeliveryLoopBlockingIssueRef[],
  byId: ReadonlyMap<string, Pick<HydratedLinearIssue, "id" | "key" | "state">>,
  byKeyLower: ReadonlyMap<string, Pick<HydratedLinearIssue, "id" | "key" | "state">>,
): FactoryDeliveryLoopBlockingIssueRef[] {
  if (blockedBy.length === 0) return [];
  return blockedBy.map((ref) => {
    const matched = byId.get(ref.id) ?? byKeyLower.get(ref.key.toLowerCase());
    if (!matched) return ref;
    return {
      id: matched.id,
      key: matched.key,
      state: matched.state,
    };
  });
}

function hasInlineRelationFields(raw: unknown): boolean {
  const entries = unwrapArray(raw, ["issues", "nodes", "data", "items", "results"]);
  for (const entry of entries) {
    const rec = asRecord(entry);
    if (!rec) continue;
    if (
      rec.blockedBy !== undefined
      || rec.relations !== undefined
      || rec.inverseRelations !== undefined
    ) {
      return true;
    }
  }
  return false;
}

export function parseLinearIssuesPayload(raw: unknown): HydratedLinearIssue[] {
  const entries = unwrapArray(raw, ["issues", "nodes", "data", "items", "results"]);
  const parsed: HydratedLinearIssue[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const explicitKey = nonEmptyString(rec.identifier) ?? nonEmptyString(rec.key);
    const rawId = nonEmptyString(rec.id);
    const uuid = nonEmptyString(rec.uuid);
    let id: string | undefined;
    let key: string | undefined;
    if (explicitKey) {
      id = rawId ?? uuid;
      key = explicitKey;
    } else if (rawId && (uuid || LINEAR_KEY_RE.test(rawId))) {
      // Linear MCP v1.0.2 returns `{ id: "PWR-281", uuid: "<uuid>" }` without `identifier`.
      id = uuid ?? rawId;
      key = rawId;
    }
    const title = nonEmptyString(rec.title);
    if (!id || !key || !title || seen.has(id)) continue;
    seen.add(id);

    const stateInfo = extractStateInfo(rec.state ?? rec.status, rec.statusType);
    const description = typeof rec.description === "string" && rec.description.trim().length > 0
      ? rec.description.slice(0, 16_384)
      : undefined;
    const branchName = nonEmptyString(rec.gitBranchName) ?? nonEmptyString(rec.branchName);
    const updatedAt = parseTimestampMs(rec.updatedAt ?? rec.createdAt);
    const parentEntry = extractParentEntry(rec);
    const blocksEntries = extractBlocksEntries(rec);
    const priority = extractLinearPriority(rec.priority);
    const url = nonEmptyString(rec.url);

    parsed.push({
      id,
      key,
      title: title.slice(0, 512),
      ...(description ? { description } : {}),
      state: mapLinearStateToDeliveryLoopState(stateInfo.name, stateInfo.type),
      ...(stateInfo.name ? { statusName: stateInfo.name } : {}),
      labels: extractLabels(rec.labels),
      ...(branchName ? { branchName } : {}),
      updatedAt,
      blockedBy: extractBlockedByRefs(rec),
      ...(parentEntry ? { parent: parentEntry.ref } : {}),
      ...(blocksEntries.length > 0 ? { blocks: blocksEntries.map((entry) => entry.ref) } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(url ? { url } : {}),
    });
  }

  if (parsed.length > 0) {
    const byId = new Map<string, HydratedLinearIssue>();
    const byKeyLower = new Map<string, HydratedLinearIssue>();
    for (const issue of parsed) {
      byId.set(issue.id, issue);
      byKeyLower.set(issue.key.toLowerCase(), issue);
    }
    for (let i = 0; i < parsed.length; i += 1) {
      const issue = parsed[i]!;
      const reconciledBlockedBy = issue.blockedBy.length > 0
        ? reconcileBlockedByWithIssues(issue.blockedBy, byId, byKeyLower)
        : issue.blockedBy;
      const reconciledParent = issue.parent
        ? reconcileBlockedByWithIssues([issue.parent], byId, byKeyLower)[0]
        : undefined;
      const reconciledBlocks = issue.blocks && issue.blocks.length > 0
        ? reconcileBlockedByWithIssues(issue.blocks, byId, byKeyLower)
        : issue.blocks;
      if (issue.blockedBy.length > 0 || issue.parent || (issue.blocks && issue.blocks.length > 0)) {
        parsed[i] = {
          ...issue,
          blockedBy: reconciledBlockedBy,
          ...(reconciledParent ? { parent: reconciledParent } : {}),
          ...(reconciledBlocks ? { blocks: reconciledBlocks } : {}),
        };
      }
    }
  }

  return parsed;
}

function countLinearIssueStatuses(issues: readonly HydratedLinearIssue[], truncated: boolean): FactoryLinearIssueCounts {
  const statuses = new Map<string, number>();
  let todo = 0;
  for (const issue of issues) {
    if (issue.state === "todo") {
      todo += 1;
    } else if (issue.state !== "done" && issue.state !== "canceled" && issue.state !== "duplicate") {
      const name = issue.statusName ?? "Unknown status";
      statuses.set(name, (statuses.get(name) ?? 0) + 1);
    }
  }
  return {
    todo,
    otherStatuses: [...statuses].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ name, count })),
    truncated,
  };
}

export function isEnabledLinearConnection(connection: McpConnectionRecord): boolean {
  return connection.enabled && (
    connection.linearPasteImages !== undefined
    || (typeof connection.serverUrl === "string" && isLinearMcpServerUrl(connection.serverUrl))
    || /\blinear\b/i.test(connection.displayName ?? "")
  );
}

export function selectLinearMcpConnectionIds(connections: readonly McpConnectionStatus[]): string[] {
  const candidates = connections.filter(isEnabledLinearConnection);
  candidates.sort((left, right) => {
    const leftReady = left.state === "ready" ? 0 : 1;
    const rightReady = right.state === "ready" ? 0 : 1;
    if (leftReady !== rightReady) return leftReady - rightReady;
    return left.id.localeCompare(right.id);
  });
  return candidates.map((connection) => connection.id);
}

function findMatchingTool(
  available: readonly string[],
  preferred: readonly string[],
): string | undefined {
  const lowerMap = new Map<string, string>();
  for (const name of available) {
    lowerMap.set(name.toLowerCase(), name);
  }
  for (const candidate of preferred) {
    const exact = lowerMap.get(candidate.toLowerCase());
    if (exact) return exact;
  }
  for (const candidate of preferred) {
    const suffix = `_${candidate.toLowerCase()}`;
    const match = available.find((name) => name.toLowerCase().endsWith(suffix));
    if (match) return match;
  }
  return undefined;
}

export function findLinearIssueListingTool(names: readonly string[], projectId?: string): string | undefined {
  return findMatchingTool(names, projectId ? ["list_issues"] : ["list_issues", "search_issues", "get_issues"]);
}

export function createFactoryDeliveryLoopLinearClient(
  provider: FactoryDeliveryLoopLinearSessionProvider,
  options: { now?: () => number } = {},
): FactoryDeliveryLoopLinearClient {
  const now = options.now ?? Date.now;
  // The MCP gateway shares one bridge grant among sessions with the same
  // scope key, and closing any of them revokes it. Sessions here overlap (a
  // loop sync beside the scope picker's team and project reads), so each one
  // gets its own key and closes only itself.
  let sessionCount = 0;
  const statusCache = new Map<string, { fetchedAt: number; statuses: LinearWorkflowStatus[] }>();
  const scopeOptionsCache = new Map<string, { expiresAt: number; result: Promise<FactoryLinearScopeOptions> }>();
  const relationCache = new Map<string, {
    updatedAt: number;
    fetchedAt: number;
    entries: ExtractedBlockedByEntry[];
    blocksEntries?: ExtractedBlockedByEntry[];
    parentEntry?: ExtractedBlockedByEntry;
  }>();
  const externalBlockerStateCache = new Map<string, {
    fetchedAt: number;
    id: string;
    key: string;
    state: FactoryDeliveryLoopState;
  }>();

  function rememberRelations(
    issueId: string,
    updatedAt: number,
    entries: ExtractedBlockedByEntry[],
    blocksEntries?: ExtractedBlockedByEntry[],
    parentEntry?: ExtractedBlockedByEntry,
  ): void {
    relationCache.delete(issueId);
    relationCache.set(issueId, {
      updatedAt,
      fetchedAt: now(),
      entries,
      ...(blocksEntries && blocksEntries.length > 0 ? { blocksEntries } : {}),
      ...(parentEntry ? { parentEntry } : {}),
    });
    while (relationCache.size > MAX_RELATION_CACHE_ENTRIES) {
      const oldest = relationCache.keys().next().value;
      if (oldest === undefined) break;
      relationCache.delete(oldest);
    }
  }

  function rememberExternalBlockerState(
    blocker: { id: string; key: string; state: FactoryDeliveryLoopState },
  ): void {
    const cacheKey = blocker.key.toLowerCase();
    externalBlockerStateCache.delete(cacheKey);
    externalBlockerStateCache.set(cacheKey, {
      fetchedAt: now(),
      id: blocker.id,
      key: blocker.key,
      state: blocker.state,
    });
    while (externalBlockerStateCache.size > MAX_RELATION_CACHE_ENTRIES) {
      const oldest = externalBlockerStateCache.keys().next().value;
      if (oldest === undefined) break;
      externalBlockerStateCache.delete(oldest);
    }
  }

  async function resolveExternalBlockerStates(
    session: SandboxerCleanupTransport,
    getIssueTool: string,
    unresolvedRefs: readonly FactoryDeliveryLoopBlockingIssueRef[],
    byId: Map<string, Pick<HydratedLinearIssue, "id" | "key" | "state">>,
    byKeyLower: Map<string, Pick<HydratedLinearIssue, "id" | "key" | "state">>,
    signal: AbortSignal,
    warnings: string[],
  ): Promise<void> {
    const uncachedKeys: FactoryDeliveryLoopBlockingIssueRef[] = [];
    const seen = new Set<string>();
    const currentNow = now();
    for (const ref of unresolvedRefs) {
      const lower = ref.key.toLowerCase();
      if (seen.has(lower) || byId.has(ref.id) || byKeyLower.has(lower)) continue;
      seen.add(lower);
      // Always serve cache hits for all external blockers without counting them
      // against the per-sync network RPC cap so multi-tick hydration converges.
      const cached = externalBlockerStateCache.get(lower);
      if (cached && currentNow - cached.fetchedAt < STATUS_CACHE_TTL_MS) {
        byId.set(cached.id, cached);
        byKeyLower.set(lower, cached);
        continue;
      }
      uncachedKeys.push(ref);
    }

    const batch = uncachedKeys.slice(0, MAX_EXTERNAL_BLOCKER_LOOKUPS);
    const deferredCount = uncachedKeys.length - batch.length;
    if (deferredCount > 0) {
      warnings.push(
        `Linear external blocker lookup deferred for ${deferredCount} remaining blocker(s); retrying on next sync.`,
      );
    }

    let usePlainGetFallback = false;
    for (const ref of batch) {
      if (signal.aborted) {
        const abortError = new Error("Factory delivery loop Linear blocker state hydration aborted.");
        abortError.name = "AbortError";
        throw abortError;
      }
      const lower = ref.key.toLowerCase();

      let detailRec: Record<string, unknown> | undefined;
      let lastError: unknown;
      let skipPlainFallback = false;
      if (!usePlainGetFallback) {
        try {
          const raw = extractMcpToolJson(await session.callTool(getIssueTool, {
            id: ref.key,
            fields: ["id", "uuid", "status", "statusType"],
          }));
          const candidate = asRecord(raw);
          const candidateState = candidate
            ? extractStateInfo(candidate.state ?? candidate.status, candidate.statusType)
            : {};
          if (candidate && (candidateState.name || candidateState.type)) {
            detailRec = candidate;
          } else {
            usePlainGetFallback = true;
          }
        } catch (error) {
          lastError = error;
          if (isTransientLinearError(error)) {
            skipPlainFallback = true;
          } else {
            usePlainGetFallback = true;
          }
        }
      }

      if (!detailRec && !skipPlainFallback) {
        try {
          const raw = extractMcpToolJson(await session.callTool(getIssueTool, { id: ref.key }));
          detailRec = asRecord(raw);
        } catch (error) {
          lastError = error;
        }
      }

      const stateInfo = detailRec
        ? extractStateInfo(detailRec.state ?? detailRec.status, detailRec.statusType)
        : {};
      if (!detailRec || (!stateInfo.name && !stateInfo.type)) {
        const detail = lastError instanceof Error ? lastError.message : "missing workflow status";
        warnings.push(`Linear external blocker lookup failed for ${ref.key}: ${detail}`);
        continue;
      }

      const explicitKey = nonEmptyString(detailRec.identifier) ?? nonEmptyString(detailRec.key);
      const rawId = nonEmptyString(detailRec.id);
      const uuid = nonEmptyString(detailRec.uuid);
      const resolvedId = explicitKey ? (rawId ?? uuid ?? ref.id) : (uuid ?? rawId ?? ref.id);
      const resolvedKey = explicitKey ?? rawId ?? ref.key;
      const resolved = {
        id: resolvedId,
        key: resolvedKey,
        state: mapLinearStateToDeliveryLoopState(stateInfo.name, stateInfo.type),
      };
      rememberExternalBlockerState(resolved);
      byId.set(resolved.id, resolved);
      byKeyLower.set(lower, resolved);
      byKeyLower.set(resolved.key.toLowerCase(), resolved);
    }
  }

  async function hydrateBlockedByRelations(
    session: SandboxerCleanupTransport,
    toolNames: readonly string[],
    issues: HydratedLinearIssue[],
    rawListPayload: unknown,
    signal: AbortSignal,
    options?: { alreadyFetchedDetails?: boolean },
  ): Promise<{ issues: HydratedLinearIssue[]; warnings: string[] }> {
    const warnings: string[] = [];
    if (issues.length === 0) {
      return { issues, warnings };
    }
    const getIssueTool = findMatchingTool(toolNames, ["get_issue"]);
    const inlineRelationsPresent = options?.alreadyFetchedDetails === true
      || hasInlineRelationFields(rawListPayload);

    const byId = new Map<string, Pick<HydratedLinearIssue, "id" | "key" | "state">>();
    const byKeyLower = new Map<string, Pick<HydratedLinearIssue, "id" | "key" | "state">>();
    for (const issue of issues) {
      byId.set(issue.id, issue);
      byKeyLower.set(issue.key.toLowerCase(), issue);
    }

    const hydrated = [...issues];
    const entriesByIssueIdx = new Map<number, ExtractedBlockedByEntry[]>();
    const blocksByIssueIdx = new Map<number, ExtractedBlockedByEntry[]>();
    const parentByIssueIdx = new Map<number, ExtractedBlockedByEntry>();

    for (let i = 0; i < issues.length; i += 1) {
      const issue = issues[i]!;
      if (issue.parent) {
        parentByIssueIdx.set(i, {
          ref: issue.parent,
          hasInlineState: byId.has(issue.parent.id) || byKeyLower.has(issue.parent.key.toLowerCase()),
        });
      }
      if (issue.blocks && issue.blocks.length > 0) {
        blocksByIssueIdx.set(i, issue.blocks.map((ref) => ({
          ref,
          hasInlineState: byId.has(ref.id) || byKeyLower.has(ref.key.toLowerCase()),
        })));
      }
    }

    if (inlineRelationsPresent && getIssueTool) {
      const rawEntries = unwrapArray(rawListPayload, ["issues", "nodes", "data", "items", "results"]);
      const issueIdxById = new Map<string, number>();
      const issueIdxByKeyLower = new Map<string, number>();
      for (let i = 0; i < issues.length; i += 1) {
        issueIdxById.set(issues[i]!.id, i);
        issueIdxByKeyLower.set(issues[i]!.key.toLowerCase(), i);
      }
      for (const rawEntry of rawEntries) {
        const rec = asRecord(rawEntry);
        if (!rec || !hasRelationKeys(rec)) continue;
        const explicitKey = nonEmptyString(rec.identifier) ?? nonEmptyString(rec.key);
        const rawId = nonEmptyString(rec.id);
        const uuid = nonEmptyString(rec.uuid);
        const idx = (uuid ? issueIdxById.get(uuid) : undefined)
          ?? (rawId ? issueIdxById.get(rawId) : undefined)
          ?? (explicitKey ? issueIdxByKeyLower.get(explicitKey.toLowerCase()) : undefined)
          ?? (rawId ? issueIdxByKeyLower.get(rawId.toLowerCase()) : undefined);
        if (idx === undefined) continue;
        const extracted = extractBlockedByEntries(rec);
        if (extracted.length > 0) {
          entriesByIssueIdx.set(idx, extracted);
        }
        const extractedBlocks = extractBlocksEntries(rec);
        if (extractedBlocks.length > 0) {
          blocksByIssueIdx.set(idx, extractedBlocks);
        }
        const extractedParent = extractParentEntry(rec);
        if (extractedParent) {
          parentByIssueIdx.set(idx, extractedParent);
        }
      }
    }

    if (!inlineRelationsPresent && getIssueTool) {
      // Prioritize releasable/active non-terminal issues; skip terminal issues.
      const activeCandidates: number[] = [];
      const secondaryCandidates: number[] = [];
      for (let i = 0; i < issues.length; i += 1) {
        const issue = issues[i]!;
        if (issue.state === "done" || issue.state === "canceled" || issue.state === "duplicate") {
          continue;
        }
        if (issue.state === "backlog" || issue.state === "requires_human" || issue.state === "deferred" || issue.state === "input_required") {
          secondaryCandidates.push(i);
        } else {
          activeCandidates.push(i);
        }
      }
      const allCandidateIndices = [...activeCandidates, ...secondaryCandidates];
      const uncachedCandidateIndices: number[] = [];
      const currentNow = now();

      // Serve warm relationCache hits for ALL non-terminal issues first without
      // consuming the per-sync RPC cap so large teams converge across ticks.
      for (const idx of allCandidateIndices) {
        const issue = hydrated[idx]!;
        const cached = relationCache.get(issue.id);
        if (
          cached
          && cached.updatedAt === issue.updatedAt
          && currentNow - cached.fetchedAt < STATUS_CACHE_TTL_MS
        ) {
          entriesByIssueIdx.set(idx, cached.entries);
          if (cached.blocksEntries && cached.blocksEntries.length > 0) {
            blocksByIssueIdx.set(idx, cached.blocksEntries);
          }
          if (cached.parentEntry) {
            parentByIssueIdx.set(idx, cached.parentEntry);
          }
        } else {
          uncachedCandidateIndices.push(idx);
        }
      }

      const batchIndices = uncachedCandidateIndices.slice(0, MAX_RELATION_HYDRATION_ISSUES);
      const deferredIndices = uncachedCandidateIndices.slice(MAX_RELATION_HYDRATION_ISSUES);
      if (deferredIndices.length > 0) {
        for (const idx of deferredIndices) {
          const issue = hydrated[idx]!;
          const staleCached = relationCache.get(issue.id);
          if (staleCached) {
            entriesByIssueIdx.set(idx, staleCached.entries);
            if (staleCached.blocksEntries && staleCached.blocksEntries.length > 0) {
              blocksByIssueIdx.set(idx, staleCached.blocksEntries);
            }
            if (staleCached.parentEntry) {
              parentByIssueIdx.set(idx, staleCached.parentEntry);
            }
          } else {
            hydrated[idx] = { ...issue, relationsHydrated: false };
          }
        }
        warnings.push(
          `Linear relation hydration deferred for ${deferredIndices.length} remaining issue(s); retrying on next sync.`,
        );
      }

      let useIncludeRelationsFallback = false;
      for (const idx of batchIndices) {
        if (signal.aborted) {
          const abortError = new Error("Factory delivery loop Linear relation hydration aborted.");
          abortError.name = "AbortError";
          throw abortError;
        }
        const issue = hydrated[idx]!;
        const cached = relationCache.get(issue.id);

        let detailRec: Record<string, unknown> | undefined;
        let lastError: unknown;
        let skipIncludeFallback = false;
        if (!useIncludeRelationsFallback) {
          try {
            const rawDetail = extractMcpToolJson(
              await session.callTool(getIssueTool, { id: issue.key, fields: ["id", "relations", "parentId"] }),
            );
            const candidate = asRecord(rawDetail);
            if (candidate && hasRelationKeys(candidate)) {
              detailRec = candidate;
            } else {
              // MCP server ignored unknown `fields` without throwing — fall back to includeRelations.
              useIncludeRelationsFallback = true;
            }
          } catch (error) {
            lastError = error;
            if (isTransientLinearError(error)) {
              // Do not amplify 429/5xx rate-limit/network failures with an immediate heavy retry.
              skipIncludeFallback = true;
            } else {
              useIncludeRelationsFallback = true;
            }
          }
        }

        if (!detailRec && !skipIncludeFallback) {
          try {
            const rawDetail = extractMcpToolJson(
              await session.callTool(getIssueTool, { id: issue.key, includeRelations: true }),
            );
            const candidate = asRecord(rawDetail);
            if (candidate && hasRelationKeys(candidate)) {
              detailRec = candidate;
            }
          } catch (error) {
            lastError = error;
          }
        }

        if (!detailRec) {
          // Fail closed: preserve any prior cached blockers instead of overwriting
          // with [] and emit a sync warning so live mode pauses dispatch.
          if (cached) {
            entriesByIssueIdx.set(idx, cached.entries);
            if (cached.blocksEntries && cached.blocksEntries.length > 0) {
              blocksByIssueIdx.set(idx, cached.blocksEntries);
            }
            if (cached.parentEntry) {
              parentByIssueIdx.set(idx, cached.parentEntry);
            }
          } else {
            hydrated[idx] = { ...issue, relationsHydrated: false };
          }
          const detail = lastError instanceof Error
            ? lastError.message
            : "get_issue response omitted relations";
          warnings.push(`Linear relation hydration failed for ${issue.key}: ${detail}`);
          continue;
        }

        const extracted = extractBlockedByEntries(detailRec);
        const extractedBlocks = extractBlocksEntries(detailRec);
        const extractedParent = extractParentEntry(detailRec) ?? parentByIssueIdx.get(idx);
        rememberRelations(issue.id, issue.updatedAt, extracted, extractedBlocks, extractedParent);
        entriesByIssueIdx.set(idx, extracted);
        if (extractedBlocks.length > 0) {
          blocksByIssueIdx.set(idx, extractedBlocks);
        }
        if (extractedParent) {
          parentByIssueIdx.set(idx, extractedParent);
        }
      }
    }

    // Collect compact blockers and parents that lacked inline state and were absent from the
    // list_issues page (e.g., archived, completed outside top-100, or another project/team).
    if (getIssueTool && (entriesByIssueIdx.size > 0 || parentByIssueIdx.size > 0)) {
      const unresolvedExternalRefs: FactoryDeliveryLoopBlockingIssueRef[] = [];
      for (const entries of entriesByIssueIdx.values()) {
        for (const entry of entries) {
          if (entry.hasInlineState) continue;
          if (byId.has(entry.ref.id) || byKeyLower.has(entry.ref.key.toLowerCase())) continue;
          unresolvedExternalRefs.push(entry.ref);
        }
      }
      for (const parentEntry of parentByIssueIdx.values()) {
        if (parentEntry.hasInlineState) continue;
        if (byId.has(parentEntry.ref.id) || byKeyLower.has(parentEntry.ref.key.toLowerCase())) continue;
        unresolvedExternalRefs.push(parentEntry.ref);
      }
      if (unresolvedExternalRefs.length > 0) {
        await resolveExternalBlockerStates(
          session,
          getIssueTool,
          unresolvedExternalRefs,
          byId,
          byKeyLower,
          signal,
          warnings,
        );
      }
    }

    const updatedIndices = new Set<number>([
      ...entriesByIssueIdx.keys(),
      ...blocksByIssueIdx.keys(),
      ...parentByIssueIdx.keys(),
    ]);
    for (const idx of updatedIndices) {
      const issue = hydrated[idx]!;
      const entries = entriesByIssueIdx.get(idx);
      const blocksEntries = blocksByIssueIdx.get(idx);
      const parentEntry = parentByIssueIdx.get(idx);
      const reconciledParent = parentEntry
        ? reconcileBlockedByWithIssues([parentEntry.ref], byId, byKeyLower)[0]
        : issue.parent;
      const reconciledBlocks = blocksEntries
        ? reconcileBlockedByWithIssues(blocksEntries.map((entry) => entry.ref), byId, byKeyLower)
        : issue.blocks;
      hydrated[idx] = {
        ...issue,
        ...(entries
          ? {
            blockedBy: reconcileBlockedByWithIssues(
              entries.map((entry) => entry.ref),
              byId,
              byKeyLower,
            ),
          }
          : {}),
        ...(reconciledParent ? { parent: reconciledParent } : {}),
        ...(reconciledBlocks && reconciledBlocks.length > 0 ? { blocks: reconciledBlocks } : {}),
      };
    }

    return { issues: hydrated, warnings };
  }

  async function withLinearSession<T>(
    signal: AbortSignal,
    fn: (session: SandboxerCleanupTransport, toolNames: string[]) => Promise<T>,
    selectedConnectionIds?: string[],
  ): Promise<T> {
    const connectionIds = selectedConnectionIds ?? selectLinearMcpConnectionIds(await provider.listConnections());
    if (connectionIds.length === 0) {
      throw new Error("No enabled Linear MCP connection is available in this PwrAgent profile.");
    }
    let lastError: unknown;
    for (const connectionId of connectionIds) {
      let session: SandboxerCleanupTransport | undefined;
      try {
        session = await provider.openSession({
          connectionId,
          scopeKey: JSON.stringify([LINEAR_SCOPE_NAME, String(sessionCount += 1)]),
          signal,
        });
        const toolNames = await session.listToolNames();
        return await fn(session, toolNames);
      } catch (error) {
        lastError = error;
      } finally {
        session?.close();
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Failed to open a Linear MCP session.");
  }

  async function loadScopeOptions(teamKey: string | undefined, signal: AbortSignal, connectionIds: string[]): Promise<FactoryLinearScopeOptions> {
    return await withLinearSession(signal, async (session, names) => {
      const tool = findMatchingTool(names, [teamKey ? "list_projects" : "list_teams"]);
      if (!tool) return {};
      const kind = teamKey ? "projects" : "teams";
      const choices = new Map<string, { id: string; name: string; identifier?: string; url?: string }>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_SCOPE_OPTION_PAGES; page += 1) {
        const raw = extractMcpToolJson(await session.callTool(tool, {
          limit: MAX_SCOPE_OPTIONS_PER_PAGE,
          includeArchived: false,
          ...(teamKey ? { team: teamKey } : {}),
          ...(cursor ? { cursor } : {}),
        }));
        const results = readPayloadArray(raw, [kind, "nodes", "items", "results"]);
        if (!results) throw new Error("Linear returned an invalid scope options list.");
        for (const entry of results.slice(0, MAX_SCOPE_OPTIONS_PER_PAGE)) {
          const record = asRecord(entry);
          const rawId = nonEmptyString(record?.id);
          const id = teamKey ? (nonEmptyString(record?.uuid) ?? rawId) : nonEmptyString(record?.key);
          const name = nonEmptyString(record?.name) ?? nonEmptyString(record?.displayName);
          if (!id || !name) continue;
          const statusType = nonEmptyString(asRecord(record?.status)?.type);
          if (teamKey && (statusType === "completed" || statusType === "canceled")) continue;
          const identifier = nonEmptyString(record?.identifier) ?? (rawId !== id ? rawId : undefined);
          const url = nonEmptyString(record?.url);
          choices.set(id, {
            id, name,
            ...(identifier ? { identifier } : {}),
            ...(url?.startsWith("https://linear.app/") ? { url } : {}),
          });
        }
        const payload = asRecord(raw);
        const next = payload?.hasNextPage === true ? nonEmptyString(payload.cursor) : undefined;
        if (!next || next === cursor) break;
        cursor = next;
      }
      const sorted = [...choices.values()].sort((a, b) => teamKey ? a.name.localeCompare(b.name) : a.id.localeCompare(b.id));
      return teamKey ? { projects: sorted } : { teams: sorted.map(({ id, name }) => ({ key: id, name })) };
    }, connectionIds);
  }

  async function loadTeamStatuses(
    session: SandboxerCleanupTransport,
    toolNames: readonly string[],
    teamKey: string | undefined,
  ): Promise<LinearWorkflowStatus[]> {
    if (!teamKey) return [];
    const cached = statusCache.get(teamKey);
    if (cached && now() - cached.fetchedAt < STATUS_CACHE_TTL_MS) {
      return cached.statuses;
    }
    const statusTool = findMatchingTool(toolNames, [
      "list_issue_statuses",
      "list_workflow_states",
      "get_issue_statuses",
    ]);
    if (!statusTool) return [];
    try {
      const raw = extractMcpToolJson(await session.callTool(statusTool, { team: teamKey }));
      const statuses = parseLinearWorkflowStatuses(raw);
      statusCache.set(teamKey, { fetchedAt: now(), statuses });
      return statuses;
    } catch {
      return [];
    }
  }

  return {
    async readScopeOptions(teamKey, signal) {
      const connectionIds = selectLinearMcpConnectionIds(await provider.listConnections());
      if (connectionIds.length === 0 || signal.aborted) return {};
      const key = JSON.stringify([connectionIds, teamKey?.toLowerCase()]);
      const cached = scopeOptionsCache.get(key);
      if (cached && cached.expiresAt > now()) return await cached.result;
      scopeOptionsCache.delete(key);
      if (scopeOptionsCache.size >= MAX_SCOPE_OPTION_CACHE_ENTRIES) {
        const oldest = scopeOptionsCache.keys().next().value;
        if (oldest !== undefined) scopeOptionsCache.delete(oldest);
      }
      const entry = {
        expiresAt: Infinity,
        result: loadScopeOptions(teamKey, signal, connectionIds).then(
          (options) => {
            entry.expiresAt = now() + STATUS_CACHE_TTL_MS;
            return options;
          },
          () => {
            if (scopeOptionsCache.get(key) === entry) scopeOptionsCache.delete(key);
            return {};
          },
        ),
      };
      scopeOptionsCache.set(key, entry);
      return await entry.result;
    },

    async hasLinearConnection(): Promise<boolean> {
      try {
        const connections = await provider.listConnections();
        return selectLinearMcpConnectionIds(connections).length > 0;
      } catch {
        return false;
      }
    },

    async fetchTeamIssues({ teamKey, projectId, signal }): Promise<HydratedLinearIssue[]> {
      return await withLinearSession(signal, async (session, toolNames) => {
        const listTool = findLinearIssueListingTool(toolNames, projectId);
        if (!listTool) {
          throw new Error("Connected Linear MCP server does not expose an issue listing tool.");
        }
        const args: Record<string, unknown> = {
          team: teamKey,
          limit: MAX_LINEAR_ISSUES_PER_TEAM,
          includeArchived: false,
          ...(projectId ? { project: projectId } : {}),
        };
        const raw = extractMcpToolJson(await session.callTool(listTool, args));
        const parsed = parseLinearIssuesPayload(raw);
        const hydrated = await hydrateBlockedByRelations(session, toolNames, parsed, raw, signal);
        if (hydrated.warnings.length > 0) {
          throw new Error(hydrated.warnings.join("; "));
        }
        return hydrated.issues;
      });
    },

    async fetchTeamSyncData({ teamKey, projectId, signal }): Promise<{
      issues: HydratedLinearIssue[];
      teamStatuses: LinearWorkflowStatus[];
      issueCounts: FactoryLinearIssueCounts;
      warnings?: string[];
    }> {
      return await withLinearSession(signal, async (session, toolNames) => {
        const listTool = findLinearIssueListingTool(toolNames, projectId);
        if (!listTool) {
          throw new Error("Connected Linear MCP server does not expose an issue listing tool.");
        }
        const args: Record<string, unknown> = {
          team: teamKey,
          limit: MAX_LINEAR_ISSUES_PER_TEAM,
          includeArchived: false,
          ...(projectId ? { project: projectId } : {}),
        };
        const raw = extractMcpToolJson(await session.callTool(listTool, args));
        if (!readPayloadArray(raw, ["issues", "nodes", "data", "items", "results"])) {
          throw new Error("Linear returned an invalid issue list.");
        }
        const parsed = parseLinearIssuesPayload(raw);
        const hasNextPage = asRecord(raw)?.hasNextPage;
        const issueCounts = countLinearIssueStatuses(parsed,
          typeof hasNextPage === "boolean" ? hasNextPage : parsed.length >= MAX_LINEAR_ISSUES_PER_TEAM);
        const hydrated = await hydrateBlockedByRelations(session, toolNames, parsed, raw, signal);
        const teamStatuses = await loadTeamStatuses(session, toolNames, teamKey);
        return {
          issues: hydrated.issues,
          teamStatuses,
          issueCounts,
          ...(hydrated.warnings.length > 0 ? { warnings: hydrated.warnings } : {}),
        };
      });
    },

    async fetchTeamStatuses({ teamKey, signal }): Promise<LinearWorkflowStatus[]> {
      const cached = statusCache.get(teamKey);
      if (cached && now() - cached.fetchedAt < STATUS_CACHE_TTL_MS) {
        return cached.statuses;
      }
      return await withLinearSession(signal, async (session, toolNames) => (
        await loadTeamStatuses(session, toolNames, teamKey)
      ));
    },

    async fetchIssuesByIds({ ids, signal }): Promise<{
      issues: HydratedLinearIssue[];
      warnings?: string[];
      complete: boolean;
    }> {
      const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
      if (uniqueIds.length === 0) {
        return { issues: [], complete: true };
      }
      return await withLinearSession(signal, async (session, toolNames) => {
        const getIssueTool = findMatchingTool(toolNames, ["get_issue"]);
        if (!getIssueTool) {
          throw new Error("Connected Linear MCP server does not expose a get_issue tool.");
        }
        const warnings: string[] = [];
        const batch = uniqueIds.slice(0, MAX_RELATION_HYDRATION_ISSUES);
        const deferredCount = uniqueIds.length - batch.length;
        if (deferredCount > 0) {
          warnings.push(
            `Linear fetchByIds deferred for ${deferredCount} remaining issue(s); bounded at ${MAX_RELATION_HYDRATION_ISSUES} per sync.`,
          );
        }
        const rawRecords: Record<string, unknown>[] = [];
        for (const id of batch) {
          if (signal.aborted) {
            const abortError = new Error("Factory delivery loop Linear fetchByIds aborted.");
            abortError.name = "AbortError";
            throw abortError;
          }
          try {
            const raw = extractMcpToolJson(await session.callTool(getIssueTool, {
              id,
              includeRelations: true,
            }));
            const rec = asRecord(raw);
            if (rec) {
              rawRecords.push(rec);
            } else {
              warnings.push(`Linear fetchByIds returned no issue record for ${id}.`);
            }
          } catch (error) {
            if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
              throw error;
            }
            warnings.push(`Linear fetchByIds failed for ${id}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const parsed = parseLinearIssuesPayload(rawRecords);
        const hydrated = await hydrateBlockedByRelations(session, toolNames, parsed, rawRecords, signal, {
          alreadyFetchedDetails: true,
        });
        if (hydrated.warnings.length > 0) {
          warnings.push(...hydrated.warnings);
        }
        return {
          issues: hydrated.issues,
          ...(warnings.length > 0 ? { warnings } : {}),
          complete: deferredCount === 0 && warnings.length === 0,
        };
      });
    },

    async transitionIssueState({ issueId, issueKey, teamKey, previousState, nextState, signal }): Promise<void> {
      // Short-circuit before opening an MCP session when cached team statuses already
      // show that previousState and nextState map to the exact same Linear workflow state.
      if (previousState && teamKey) {
        const cached = statusCache.get(teamKey);
        if (cached && now() - cached.fetchedAt < STATUS_CACHE_TTL_MS) {
          const resolvedPrev = resolveLinearTargetState(previousState, cached.statuses);
          const resolvedNext = resolveLinearTargetState(nextState, cached.statuses);
          if ((resolvedPrev.id ?? resolvedPrev.name) === (resolvedNext.id ?? resolvedNext.name)) {
            return;
          }
        }
      }
      await withLinearSession(signal, async (session, toolNames) => {
        const updateTool = findMatchingTool(toolNames, [
          "save_issue",
          "update_issue",
        ]);
        if (!updateTool) {
          throw new Error("Connected Linear MCP server does not expose an issue update tool.");
        }
        const teamStatuses = await loadTeamStatuses(session, toolNames, teamKey);
        const resolvedNext = resolveLinearTargetState(nextState, teamStatuses);
        if (previousState) {
          const resolvedPrev = resolveLinearTargetState(previousState, teamStatuses);
          if ((resolvedPrev.id ?? resolvedPrev.name) === (resolvedNext.id ?? resolvedNext.name)) {
            return;
          }
        }
        const result = await session.callTool(updateTool, {
          id: issueId || issueKey,
          state: resolvedNext.id ?? resolvedNext.name,
        });
        extractMcpToolJson(result);
      });
    },

    async postIssueComment({ issueId, issueKey, body, signal }): Promise<void> {
      await withLinearSession(signal, async (session, toolNames) => {
        const commentTool = findMatchingTool(toolNames, [
          "save_comment",
          "create_comment",
          "add_comment",
        ]);
        if (!commentTool) {
          throw new Error("Connected Linear MCP server does not expose a comment creation tool.");
        }
        const result = await session.callTool(commentTool, {
          issueId: issueId || issueKey,
          body,
        });
        extractMcpToolJson(result);
      });
    },

    async applyIssueLabel({ issueId, issueKey, label, duplicateOf, signal }): Promise<void> {
      if (!label && !duplicateOf) return;
      await withLinearSession(signal, async (session, toolNames) => {
        const updateTool = findMatchingTool(toolNames, [
          "save_issue",
          "update_issue",
        ]);
        if (!updateTool) {
          throw new Error("Connected Linear MCP server does not expose an issue update tool.");
        }
        const args: Record<string, unknown> = {
          id: issueId || issueKey,
          ...(label ? { addLabels: [label] } : {}),
          ...(duplicateOf ? { duplicateOf } : {}),
        };
        const result = await session.callTool(updateTool, args);
        extractMcpToolJson(result);
      });
    },
  };
}

export function hydratedLinearIssueToTrackerWorkItem(
  issue: HydratedLinearIssue,
): FactoryTrackerWorkItem {
  return {
    id: issue.id,
    key: issue.key,
    title: issue.title,
    ...(issue.description ? { description: issue.description } : {}),
    source: "linear",
    kind: "issue",
    state: issue.state,
    labels: [...issue.labels],
    ...(issue.branchName ? { branchName: issue.branchName } : {}),
    ...(issue.url ? { url: issue.url } : {}),
    priority: mapLinearPriorityToNormalized(issue.priority),
    updatedAt: issue.updatedAt,
    blockedBy: issue.blockedBy.map((ref) => ({ ...ref })),
    ...(issue.blocks && issue.blocks.length > 0 ? { blocks: issue.blocks.map((ref) => ({ ...ref })) } : {}),
    ...(issue.parent ? { parent: { ...issue.parent } } : {}),
    ...(issue.relationsHydrated === false ? { relationsHydrated: false } : {}),
  };
}

/**
 * Adapts `FactoryDeliveryLoopLinearClient` onto the shared `owner-core`
 * `FactoryTracker` contract while preserving cached relation hydration,
 * coarse-state fallback resolution, and fail-closed sync warnings.
 */
export function createLinearFactoryTracker(
  client: FactoryDeliveryLoopLinearClient,
): FactoryTracker {
  return {
    kind: "linear",

    async isAvailable({ config }): Promise<boolean> {
      const connected = await client.hasLinearConnection();
      if (!connected) return false;
      return config?.linearTeamKey ? true : connected;
    },

    async fetchCandidates(input: FactoryTrackerFetchCandidatesInput): Promise<FactoryTrackerFetchResult> {
      const teamKey = input.config.linearTeamKey === undefined ? input.policy?.intake.linearTeam : input.config.linearTeamKey;
      const projectId = input.config.linearProjectId === undefined ? input.policy?.intake.linearProject : input.config.linearProjectId;
      if (!teamKey) {
        return { items: [], complete: false, warnings: [] };
      }
      if (!(await client.hasLinearConnection())) {
        return { items: [], complete: false, warnings: [] };
      }
      if (client.fetchTeamSyncData) {
        const syncData = await client.fetchTeamSyncData({
          teamKey,
          projectId: projectId ?? undefined,
          signal: input.signal,
        });
        const warnings = syncData.warnings ? [...syncData.warnings] : [];
        return {
          items: syncData.issues.map(hydratedLinearIssueToTrackerWorkItem),
          complete: !(syncData.issueCounts?.truncated ?? (syncData.issues.length >= MAX_LINEAR_ISSUES_PER_TEAM)) && warnings.length === 0,
          warnings,
          workflowStatuses: syncData.teamStatuses,
          ...(syncData.issueCounts ? { linearIssueCounts: syncData.issueCounts } : {}),
        };
      }
      const issues = await client.fetchTeamIssues({
        teamKey,
        projectId: projectId ?? undefined,
        signal: input.signal,
      });
      let workflowStatuses: LinearWorkflowStatus[] | undefined;
      if (client.fetchTeamStatuses) {
        try {
          workflowStatuses = await client.fetchTeamStatuses({
            teamKey,
            signal: input.signal,
          });
        } catch (error) {
          if (input.signal.aborted) throw error;
        }
      }
      return {
        items: issues.map(hydratedLinearIssueToTrackerWorkItem),
        complete: issues.length < MAX_LINEAR_ISSUES_PER_TEAM,
        warnings: [],
        ...(workflowStatuses ? { workflowStatuses } : {}),
      };
    },

    async fetchByIds(input: FactoryTrackerFetchByIdsInput): Promise<FactoryTrackerFetchResult> {
      if (!(await client.hasLinearConnection())) {
        return { items: [], complete: false, warnings: [] };
      }
      if (client.fetchIssuesByIds) {
        const res = await client.fetchIssuesByIds({
          ids: input.ids,
          signal: input.signal,
        });
        return {
          items: res.issues.map(hydratedLinearIssueToTrackerWorkItem),
          complete: res.complete,
          warnings: res.warnings ? [...res.warnings] : [],
        };
      }
      const teamKey = input.config?.linearTeamKey;
      if (!teamKey) {
        return { items: [], complete: false, warnings: [] };
      }
      const wanted = new Set(input.ids.map((id) => id.trim().toLowerCase()).filter(Boolean));
      const all = await client.fetchTeamIssues({
        teamKey,
        projectId: input.config?.linearProjectId ?? undefined,
        signal: input.signal,
      });
      return {
        items: all
          .filter((issue) => wanted.has(issue.id.toLowerCase()) || wanted.has(issue.key.toLowerCase()))
          .map(hydratedLinearIssueToTrackerWorkItem),
        complete: true,
        warnings: [],
      };
    },

    async transitionState(input): Promise<void> {
      await client.transitionIssueState({
        issueId: input.issueId,
        issueKey: input.issueKey,
        teamKey: input.teamKey,
        previousState: input.previousState,
        nextState: input.nextState,
        signal: input.signal,
      });
    },

    async postComment(input): Promise<void> {
      await client.postIssueComment({
        issueId: input.issueId,
        issueKey: input.issueKey,
        body: input.body,
        signal: input.signal,
      });
    },

    async applyLabel(input): Promise<void> {
      if (!client.applyIssueLabel) return;
      await client.applyIssueLabel({
        issueId: input.issueId,
        issueKey: input.issueKey,
        ...(input.label ? { label: input.label } : {}),
        ...(input.duplicateOf ? { duplicateOf: input.duplicateOf } : {}),
        signal: input.signal,
      });
    },
  };
}
