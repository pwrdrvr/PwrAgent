import type {
  FactoryTracker,
  FactoryTrackerFetchByIdsInput,
  FactoryTrackerFetchCandidatesInput,
  FactoryTrackerFetchResult,
  FactoryTrackerRelationRef,
  FactoryTrackerWorkItem,
} from "@pwragent/owner-core/factory-tracker";
import {
  FACTORY_DELIVERY_LOOP_TERMINAL_STATES,
  type FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import {
  createFactoryWorkItemDagGithubClient,
  extractMarkdownGithubIssueRelations,
  githubIssueDagNodeId,
  githubIssueDisplayKey,
  type FactoryWorkItemDagGithubClient,
  type HydratedGithubIssue,
  type HydratedGithubIssueRef,
  parseGithubIssueAuthor,
} from "./factory-work-item-dag-github";
import { mapGithubIssueStateToDeliveryLoopState } from "./factory-work-item-dag-hydration";

export const MAX_GITHUB_FETCH_BY_IDS = 30;
export const MAX_GITHUB_ISSUE_CACHE_ENTRIES = 500;
const GITHUB_ISSUE_CACHE_TTL_MS = 5 * 60_000;
const GITHUB_RED_MAIN_CACHE_TTL_MS = 60_000;
const MAX_GITHUB_RED_MAIN_RUNS_PER_SYNC = 20;

const RED_MAIN_FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);

const RED_MAIN_PASSED_CONCLUSIONS = new Set([
  "success",
  "neutral",
  "skipped",
]);

const GITHUB_ISSUE_REF_FIELDS = `
  id
  number
  title
  url
  state
  stateReason
  repository {
    nameWithOwner
  }
`;

const SCHEMA_FIELD_ERROR_RE = /\bField\s+'(?:parent|subIssues|blockedBy)'\s+doesn't\s+exist\b/i;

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

function parseIsoMs(raw: unknown): number {
  if (typeof raw !== "string") return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseState(raw: unknown): "open" | "closed" {
  return (nonEmptyString(raw) ?? "OPEN").toUpperCase() === "CLOSED" ? "closed" : "open";
}

function parseStateReason(raw: unknown): HydratedGithubIssue["stateReason"] {
  const upper = (nonEmptyString(raw) ?? "").toUpperCase();
  if (upper === "COMPLETED" || upper === "NOT_PLANNED" || upper === "REOPENED") {
    return upper;
  }
  return undefined;
}

function extractGraphqlErrors(raw: unknown): string[] {
  const errors = asRecord(raw)?.errors;
  if (!Array.isArray(errors)) return [];
  return errors
    .map((entry) => nonEmptyString(asRecord(entry)?.message))
    .filter((msg): msg is string => Boolean(msg));
}

export function githubRedMainNodeId(
  repoNameWithOwner: string,
  workflowName: string,
): string {
  const normalizedRepo = repoNameWithOwner.trim().toLowerCase();
  const normalizedWorkflow = workflowName.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  return `github:red_main:${normalizedRepo}:${normalizedWorkflow}`;
}

export function parseGithubIssueNumber(
  issueId: string,
  issueKey?: string,
  expectedRepo?: string,
): number | undefined {
  if (issueId.startsWith("github:red_main:")) return undefined;
  const scopedId = issueId.match(/^github:issue:([^/#]+\/[^/#]+)#(\d+)$/i);
  if (scopedId?.[1] && scopedId?.[2]) {
    if (expectedRepo && scopedId[1].trim().toLowerCase() !== expectedRepo.trim().toLowerCase()) {
      return undefined;
    }
    const parsed = Number.parseInt(scopedId[2], 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    return undefined;
  }
  const fromId = issueId.match(/#(\d+)$/);
  if (fromId?.[1]) {
    const repoPrefix = issueId.slice(0, fromId.index).trim();
    if (expectedRepo && repoPrefix.includes("/") && repoPrefix.toLowerCase() !== expectedRepo.trim().toLowerCase()) {
      return undefined;
    }
    const parsed = Number.parseInt(fromId[1], 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  if (issueKey) {
    const trimmedKey = issueKey.trim();
    const scopedKey = trimmedKey.match(/^([^/#]+\/[^/#]+)#(\d+)$/i);
    if (scopedKey?.[1] && scopedKey?.[2]) {
      if (expectedRepo && scopedKey[1].trim().toLowerCase() !== expectedRepo.trim().toLowerCase()) {
        return undefined;
      }
      const parsed = Number.parseInt(scopedKey[2], 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
      return undefined;
    }
    const fromKey = trimmedKey.match(/^#?(\d+)$/);
    if (fromKey?.[1]) {
      const parsed = Number.parseInt(fromKey[1], 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function toTrackerRelationRef(ref: HydratedGithubIssueRef): FactoryTrackerRelationRef {
  return {
    id: ref.id,
    key: ref.key,
    state: mapGithubIssueStateToDeliveryLoopState(ref.state, ref.stateReason),
    ...(ref.title ? { title: ref.title } : {}),
    ...(ref.url ? { url: ref.url } : {}),
  };
}

export function hydratedGithubIssueToTrackerWorkItem(
  issue: HydratedGithubIssue,
  options?: {
    requiredLabels?: readonly string[];
  },
): FactoryTrackerWorkItem {
  const baseState = mapGithubIssueStateToDeliveryLoopState(issue.state, issue.stateReason);
  let state: FactoryDeliveryLoopState = baseState;
  if (issue.state === "open" && options?.requiredLabels && options.requiredLabels.length > 0) {
    const allowedLower = new Set(options.requiredLabels.map((label) => label.trim().toLowerCase()).filter(Boolean));
    const matchesLabel = allowedLower.size === 0
      || issue.labels.some((label) => allowedLower.has(label.trim().toLowerCase()));
    if (!matchesLabel) {
      state = "backlog";
    }
  }
  return {
    id: issue.id,
    key: issue.key,
    title: issue.title,
    ...(issue.body ? { description: issue.body } : {}),
    source: "github",
    kind: "issue",
    state,
    ...(issue.state === "closed" ? { forceStateOverride: true } : {}),
    labels: [...issue.labels],
    url: issue.url,
    priority: 2,
    updatedAt: issue.updatedAt,
    ...(issue.authorLogin ? { authorLogin: issue.authorLogin } : {}),
    authorAssociation: issue.authorAssociation,
    blockedBy: issue.blockedBy.map(toTrackerRelationRef),
    ...(issue.parent ? { parent: toTrackerRelationRef(issue.parent) } : {}),
    ...(issue.subIssues.length > 0 ? { subIssues: issue.subIssues.map(toTrackerRelationRef) } : {}),
    preflightStatus: "skipped",
  };
}

export interface GithubWorkflowRunEntry {
  id: string;
  workflowKey: string;
  workflowName: string;
  branch: string;
  headSha?: string;
  status: string;
  conclusion?: string;
  url?: string;
  updatedAt: number;
}

export function parseGithubWorkflowRunsPayload(raw: unknown): GithubWorkflowRunEntry[] {
  const runsRaw = asRecord(raw)?.workflow_runs;
  if (!Array.isArray(runsRaw)) return [];
  const entries: GithubWorkflowRunEntry[] = [];
  for (const item of runsRaw.slice(0, MAX_GITHUB_RED_MAIN_RUNS_PER_SYNC)) {
    const rec = asRecord(item);
    if (!rec) continue;
    const rawId = rec.id;
    const id = typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : nonEmptyString(rawId);
    const workflowName = nonEmptyString(rec.name) ?? nonEmptyString(rec.display_title);
    const branch = nonEmptyString(rec.head_branch);
    const status = (nonEmptyString(rec.status) ?? "").toLowerCase();
    if (!id || !workflowName || !branch) continue;
    const workflowId = rec.workflow_id !== undefined ? String(rec.workflow_id) : workflowName.toLowerCase();
    const conclusion = nonEmptyString(rec.conclusion)?.toLowerCase();
    entries.push({
      id,
      workflowKey: workflowId,
      workflowName: workflowName.slice(0, 200),
      branch,
      ...(nonEmptyString(rec.head_sha) ? { headSha: nonEmptyString(rec.head_sha) } : {}),
      status,
      ...(conclusion ? { conclusion } : {}),
      ...(nonEmptyString(rec.html_url) ? { url: nonEmptyString(rec.html_url) } : {}),
      updatedAt: parseIsoMs(rec.updated_at ?? rec.created_at),
    });
  }
  return entries;
}

/**
 * Evaluates default-branch GitHub Actions runs into normalized `red_main`
 * work items. Only the latest completed run per workflow triggers a red-main
 * item; if a newer run for the same workflow succeeded, any persisted red-main
 * item for that workflow transitions to `done` (`forceStateOverride: true`).
 */
function isNewerWorkflowRun(candidate: GithubWorkflowRunEntry, existing: GithubWorkflowRunEntry): boolean {
  if (candidate.updatedAt !== existing.updatedAt) {
    return candidate.updatedAt > existing.updatedAt;
  }
  const candNum = /^\d+$/.test(candidate.id) ? BigInt(candidate.id) : undefined;
  const existNum = /^\d+$/.test(existing.id) ? BigInt(existing.id) : undefined;
  if (candNum !== undefined && existNum !== undefined && candNum !== existNum) {
    return candNum > existNum;
  }
  return candidate.id > existing.id;
}

export function buildRedMainTrackerItems(input: {
  repository: string;
  runs: readonly GithubWorkflowRunEntry[];
  persistedIssues: readonly FactoryTrackerFetchCandidatesInput["persistedIssues"][number][];
  releaseLabel: string;
}): FactoryTrackerWorkItem[] {
  // Key by canonical red-main node ID so workflow names that sanitize to the
  // same slug (e.g. "CI / Build" vs "CI: Build") never emit duplicate IDs.
  const latestCompletedByNodeId = new Map<string, GithubWorkflowRunEntry>();
  for (const run of input.runs) {
    if (run.status !== "completed" || !run.conclusion) continue;
    const nodeId = githubRedMainNodeId(input.repository, run.workflowName);
    const existing = latestCompletedByNodeId.get(nodeId);
    if (!existing || isNewerWorkflowRun(run, existing)) {
      latestCompletedByNodeId.set(nodeId, run);
    }
  }

  // Pre-index active persisted red-main items once by canonical workflow node ID
  // so recovery lookup is O(W + P) rather than O(W * P).
  const activePersistedByNodeId = new Map<string, FactoryTrackerFetchCandidatesInput["persistedIssues"][number][]>();
  for (const persisted of input.persistedIssues) {
    if (persisted.source !== "github" || persisted.kind !== "red_main") continue;
    if (FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(persisted.state)) continue;
    const persistedNodeId = persisted.redMain?.workflowName
      ? githubRedMainNodeId(input.repository, persisted.redMain.workflowName)
      : persisted.id;
    let bucket = activePersistedByNodeId.get(persistedNodeId);
    if (!bucket) {
      bucket = [];
      activePersistedByNodeId.set(persistedNodeId, bucket);
    }
    bucket.push(persisted);
  }

  const items: FactoryTrackerWorkItem[] = [];
  const emittedIds = new Set<string>();
  const labels = [...new Set([input.releaseLabel.trim(), "red-main"].filter(Boolean))];

  const failedNodeIds = new Set<string>();
  for (const [nodeId, latest] of latestCompletedByNodeId) {
    if (RED_MAIN_FAILED_CONCLUSIONS.has(latest.conclusion ?? "")) {
      failedNodeIds.add(nodeId);
      if (emittedIds.has(nodeId)) continue;
      emittedIds.add(nodeId);
      const shaText = latest.headSha ? ` at \`${latest.headSha.slice(0, 12)}\`` : "";
      const urlText = latest.url ? `\nRun URL: ${latest.url}` : "";
      items.push({
        id: nodeId,
        key: `CI-${latest.id}`,
        title: `Red main: ${latest.workflowName}`,
        description: `Default-branch workflow "${latest.workflowName}" failed (${latest.conclusion}) on \`${latest.branch}\`${shaText}.${urlText}`,
        source: "github",
        kind: "red_main",
        state: "todo",
        labels,
        ...(latest.url ? { url: latest.url } : {}),
        priority: 1,
        updatedAt: latest.updatedAt,
        blockedBy: [],
        preflightStatus: "skipped",
        redMain: {
          repository: input.repository,
          workflowName: latest.workflowName,
          runId: latest.id,
          ...(latest.branch ? { branch: latest.branch } : {}),
          ...(latest.headSha ? { headSha: latest.headSha } : {}),
          ...(latest.url ? { url: latest.url } : {}),
        },
      });
    } else if (RED_MAIN_PASSED_CONCLUSIONS.has(latest.conclusion ?? "")) {
      // Mark any active persisted red-main items for this recovered workflow as done.
      for (const persisted of activePersistedByNodeId.get(nodeId) ?? []) {
        if (emittedIds.has(persisted.id)) continue;
        emittedIds.add(persisted.id);
        items.push({
          id: persisted.id,
          key: persisted.key,
          title: persisted.title,
          ...(persisted.description ? { description: persisted.description } : {}),
          source: "github",
          kind: "red_main",
          state: "done",
          forceStateOverride: true,
          labels: [...persisted.labels],
          ...(persisted.externalUrl ? { url: persisted.externalUrl } : {}),
          priority: 1,
          updatedAt: Math.max(persisted.updatedAt, latest.updatedAt),
          blockedBy: [],
          preflightStatus: "skipped",
          ...(persisted.redMain ? { redMain: persisted.redMain } : {}),
        });
      }
    }
  }

  // Never silently evict active persisted red-main items when githubFullSync is true:
  // - Legacy run-scoped persisted items superseded by a newer workflow-scoped failing item
  //   are transitioned to `canceled` (forceStateOverride) so the loop cancels turns and
  //   cleans up their worktrees cleanly.
  // - Items whose latest workflow run was cancelled or aged past the 20-run API window
  //   are preserved in place so active builders/worktrees are never orphaned.
  for (const persisted of input.persistedIssues) {
    if (persisted.source !== "github" || persisted.kind !== "red_main") continue;
    if (FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(persisted.state)) continue;
    if (emittedIds.has(persisted.id)) continue;
    emittedIds.add(persisted.id);
    const persistedNodeId = persisted.redMain?.workflowName
      ? githubRedMainNodeId(input.repository, persisted.redMain.workflowName)
      : undefined;
    const supersededByNewerRun = Boolean(persistedNodeId && failedNodeIds.has(persistedNodeId));
    items.push({
      id: persisted.id,
      key: persisted.key,
      title: persisted.title,
      ...(persisted.description ? { description: persisted.description } : {}),
      source: "github",
      kind: "red_main",
      state: supersededByNewerRun ? "canceled" : persisted.state,
      ...(supersededByNewerRun ? { forceStateOverride: true } : {}),
      labels: [...persisted.labels],
      ...(persisted.externalUrl ? { url: persisted.externalUrl } : {}),
      priority: 1,
      updatedAt: persisted.updatedAt,
      blockedBy: [],
      preflightStatus: persisted.preflightStatus,
      ...(persisted.redMain ? { redMain: persisted.redMain } : {}),
    });
  }

  return items;
}

function buildFetchByNumbersQuery(numbers: readonly number[], includeRelations: boolean): string {
  const relFields = includeRelations
    ? `
        parent {${GITHUB_ISSUE_REF_FIELDS}}
        subIssues(first: 50) {
          pageInfo { hasNextPage }
          nodes {${GITHUB_ISSUE_REF_FIELDS}}
        }
        blockedBy(first: 50) {
          pageInfo { hasNextPage }
          nodes {${GITHUB_ISSUE_REF_FIELDS}}
        }
    `
    : "";
  const selections = numbers.map((num, idx) => `
    i${idx}: issue(number: ${num}) {
      id
      number
      title
      body
      url
      state
      stateReason
      updatedAt
      author { login }
      authorAssociation
      labels(first: 20) {
        nodes { name }
      }
      ${relFields}
    }
  `).join("\n");

  return `query($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      ${selections}
    }
  }`;
}

function parseIssueRefNode(raw: unknown, defaultRepo: string): HydratedGithubIssueRef | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const number = typeof rec.number === "number" && Number.isSafeInteger(rec.number) && rec.number > 0
    ? rec.number
    : undefined;
  if (!number) return undefined;
  const repoName = nonEmptyString(asRecord(rec.repository)?.nameWithOwner) ?? defaultRepo;
  const stateReason = parseStateReason(rec.stateReason);
  const title = nonEmptyString(rec.title);
  const url = nonEmptyString(rec.url);
  return {
    id: githubIssueDagNodeId(repoName, number),
    key: githubIssueDisplayKey(repoName, number, defaultRepo),
    number,
    repository: repoName,
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
    state: parseState(rec.state),
    ...(stateReason ? { stateReason } : {}),
  };
}

function parseAliasedIssuesPayload(
  raw: unknown,
  count: number,
  defaultRepo: string,
  parseBodyFallback: boolean,
): HydratedGithubIssue[] {
  const repository = asRecord(asRecord(asRecord(raw)?.data)?.repository);
  if (!repository) return [];
  const results: HydratedGithubIssue[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < count; i += 1) {
    const node = asRecord(repository[`i${i}`]);
    if (!node) continue;
    const number = typeof node.number === "number" && Number.isSafeInteger(node.number) && node.number > 0
      ? node.number
      : undefined;
    const title = nonEmptyString(node.title);
    const url = nonEmptyString(node.url);
    if (!number || !title || !url) continue;
    const id = githubIssueDagNodeId(defaultRepo, number);
    if (seen.has(id)) continue;
    seen.add(id);

    const body = typeof node.body === "string" && node.body.trim().length > 0
      ? node.body.slice(0, 16_384)
      : undefined;
    const labelNodes = (asRecord(node.labels)?.nodes as unknown[] | undefined) ?? [];
    const labels: string[] = [];
    for (const rawLabel of labelNodes) {
      const name = nonEmptyString(asRecord(rawLabel)?.name);
      if (name) labels.push(name);
    }

    let parent = parseIssueRefNode(node.parent, defaultRepo);
    const subIssues: HydratedGithubIssueRef[] = [];
    const seenSub = new Set<string>();
    for (const rawSub of ((asRecord(node.subIssues)?.nodes as unknown[] | undefined) ?? [])) {
      const ref = parseIssueRefNode(rawSub, defaultRepo);
      if (ref && ref.id !== id && !seenSub.has(ref.id)) {
        seenSub.add(ref.id);
        subIssues.push(ref);
      }
    }
    const blockedBy: HydratedGithubIssueRef[] = [];
    const seenBlocked = new Set<string>();
    for (const rawBlocker of ((asRecord(node.blockedBy)?.nodes as unknown[] | undefined) ?? [])) {
      const ref = parseIssueRefNode(rawBlocker, defaultRepo);
      if (ref && ref.id !== id && !seenBlocked.has(ref.id)) {
        seenBlocked.add(ref.id);
        blockedBy.push(ref);
      }
    }

    if (parseBodyFallback && body) {
      const fallback = extractMarkdownGithubIssueRelations(body, defaultRepo, number);
      if (!parent && fallback.parent) parent = fallback.parent;
      for (const ref of fallback.subIssues) {
        if (!seenSub.has(ref.id)) {
          seenSub.add(ref.id);
          subIssues.push(ref);
        }
      }
      for (const ref of fallback.blockedBy) {
        if (!seenBlocked.has(ref.id)) {
          seenBlocked.add(ref.id);
          blockedBy.push(ref);
        }
      }
    }

    const stateReason = parseStateReason(node.stateReason);
    results.push({
      id,
      key: githubIssueDisplayKey(defaultRepo, number, defaultRepo),
      number,
      repository: defaultRepo,
      title: title.slice(0, 512),
      ...(body ? { body } : {}),
      url,
      state: parseState(node.state),
      ...(stateReason ? { stateReason } : {}),
      labels,
      updatedAt: parseIsoMs(node.updatedAt),
      ...parseGithubIssueAuthor(node),
      ...(parent ? { parent } : {}),
      subIssues,
      blockedBy,
    });
  }

  return results;
}

export interface GithubFactoryTrackerOptions {
  requestGithub: ForgeCiClient["requestGithub"];
  resolveRepository: (projectKey: string) => Promise<ForgeRepository | undefined>;
  isGithubEnabled?: () => boolean;
  /** Optional default branch resolver (e.g. from default-branch policy ref); defaults to `"main"`. */
  resolveDefaultBranch?: (projectKey: string) => Promise<string | undefined>;
  /** Optional pre-built DAG GitHub client for candidate listing. */
  dagGithubClient?: FactoryWorkItemDagGithubClient;
  now?: () => number;
}

/**
 * Unified `FactoryTracker` adapter for GitHub Issues and default-branch
 * red-main CI failures, built on PwrAgent's existing `ForgeCiClient`.
 */
export function createGithubFactoryTracker(options: GithubFactoryTrackerOptions): FactoryTracker {
  const now = options.now ?? Date.now;
  const dagClient = options.dagGithubClient ?? createFactoryWorkItemDagGithubClient({
    requestGithub: options.requestGithub,
    resolveRepository: options.resolveRepository,
    isGithubEnabled: options.isGithubEnabled,
  });
  const fallbackHosts = new Set<string>();
  const issueCache = new Map<string, { fetchedAt: number; item: FactoryTrackerWorkItem }>();
  const redMainCache = new Map<string, { fetchedAt: number; runs: GithubWorkflowRunEntry[] }>();

  function rememberIssue(item: FactoryTrackerWorkItem): void {
    issueCache.delete(item.id);
    issueCache.set(item.id, { fetchedAt: now(), item });
    while (issueCache.size > MAX_GITHUB_ISSUE_CACHE_ENTRIES) {
      const oldest = issueCache.keys().next().value;
      if (oldest === undefined) break;
      issueCache.delete(oldest);
    }
  }

  async function requireRepo(projectKey: string): Promise<ForgeRepository | undefined> {
    if (options.isGithubEnabled && !options.isGithubEnabled()) return undefined;
    return await options.resolveRepository(projectKey);
  }

  async function fetchRedMainRuns(
    projectKey: string,
    repo: ForgeRepository,
    defaultBranch: string,
    signal?: AbortSignal,
  ): Promise<GithubWorkflowRunEntry[]> {
    const cacheKey = `${projectKey}:${defaultBranch}`;
    const cached = redMainCache.get(cacheKey);
    if (cached && now() - cached.fetchedAt < GITHUB_RED_MAIN_CACHE_TTL_MS) {
      return cached.runs;
    }
    const query = new URLSearchParams({
      branch: defaultBranch,
      per_page: String(MAX_GITHUB_RED_MAIN_RUNS_PER_SYNC),
    });
    const raw = await options.requestGithub(
      repo,
      {
        method: "GET",
        path: `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/actions/runs?${query.toString()}`,
      },
      signal,
    );
    const runs = parseGithubWorkflowRunsPayload(raw);
    redMainCache.delete(cacheKey);
    redMainCache.set(cacheKey, { fetchedAt: now(), runs });
    while (redMainCache.size > 100) {
      const oldest = redMainCache.keys().next().value;
      if (oldest === undefined) break;
      redMainCache.delete(oldest);
    }
    return runs;
  }

  return {
    kind: "github",

    async isAvailable({ projectKey }): Promise<boolean> {
      try {
        const repo = await requireRepo(projectKey);
        return Boolean(repo);
      } catch {
        return false;
      }
    },

    async fetchCandidates(input: FactoryTrackerFetchCandidatesInput): Promise<FactoryTrackerFetchResult> {
      const warnings: string[] = [];
      const ghSync = await dagClient.fetchIssuesWithRelations({
        projectKey: input.projectKey,
        signal: input.signal,
      });

      const requiredLabels = input.policy?.intake.githubLabels;
      const items = ghSync.issues.map((issue) => {
        // Cache the unfiltered normalized work item so repo intake.github_labels
        // filtering never poisons subsequent fetchByIds lookups.
        const unfiltered = hydratedGithubIssueToTrackerWorkItem(issue);
        rememberIssue(unfiltered);
        return requiredLabels && requiredLabels.length > 0
          ? hydratedGithubIssueToTrackerWorkItem(issue, { requiredLabels })
          : unfiltered;
      });

      const redMainEnabled = input.config.redMainEnabled ?? Boolean(input.policy?.intake.redMain);
      let redMainComplete = true;
      if (redMainEnabled) {
        const repo = await requireRepo(input.projectKey);
        if (repo) {
          try {
            const rawBranch = input.policy?.source.ref
              ?? await options.resolveDefaultBranch?.(input.projectKey)
              ?? "main";
            const defaultBranch = rawBranch
              .replace(/^refs\/remotes\/origin\//, "")
              .replace(/^refs\/heads\//, "")
              .replace(/^origin\//, "")
              .trim() || "main";
            const runs = await fetchRedMainRuns(input.projectKey, repo, defaultBranch, input.signal);
            const redItems = buildRedMainTrackerItems({
              repository: `${repo.owner}/${repo.repo}`,
              runs,
              persistedIssues: input.persistedIssues,
              releaseLabel: input.config.releaseLabel || input.policy?.intake.label || "factory",
            });
            items.push(...redItems);
          } catch (error) {
            if (input.signal.aborted) throw error;
            redMainComplete = false;
            warnings.push(`GitHub red-main intake failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } else {
        // Preserve active persisted red-main items even when redMainEnabled is turned off
        // so an in-flight builder/worktree is never silently evicted by githubFullSync.
        for (const persisted of input.persistedIssues) {
          if (persisted.source !== "github" || persisted.kind !== "red_main") continue;
          if (FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(persisted.state)) continue;
          items.push({
            id: persisted.id,
            key: persisted.key,
            title: persisted.title,
            ...(persisted.description ? { description: persisted.description } : {}),
            source: "github",
            kind: "red_main",
            state: persisted.state,
            labels: [...persisted.labels],
            ...(persisted.externalUrl ? { url: persisted.externalUrl } : {}),
            priority: 1,
            updatedAt: persisted.updatedAt,
            blockedBy: [],
            preflightStatus: persisted.preflightStatus,
            ...(persisted.redMain ? { redMain: persisted.redMain } : {}),
          });
        }
      }

      return {
        items,
        complete: ghSync.complete && redMainComplete && warnings.length === 0,
        warnings,
      };
    },

    async fetchByIds(input: FactoryTrackerFetchByIdsInput): Promise<FactoryTrackerFetchResult> {
      const repo = await requireRepo(input.projectKey);
      if (!repo) {
        return { items: [], complete: false, warnings: [] };
      }
      const defaultRepo = `${repo.owner}/${repo.repo}`;
      const hostKey = (repo.host || "github.com").trim().toLowerCase();
      const currentNow = now();

      const items: FactoryTrackerWorkItem[] = [];
      const seenIds = new Set<string>();
      const missingNumbers: number[] = [];
      const seenNumbers = new Set<number>();

      for (const rawId of input.ids) {
        const trimmed = rawId.trim();
        if (!trimmed) continue;
        const cachedDirect = issueCache.get(trimmed);
        if (cachedDirect && currentNow - cachedDirect.fetchedAt < GITHUB_ISSUE_CACHE_TTL_MS) {
          if (!seenIds.has(cachedDirect.item.id)) {
            seenIds.add(cachedDirect.item.id);
            items.push(cachedDirect.item);
          }
          continue;
        }
        const num = parseGithubIssueNumber(trimmed, trimmed, defaultRepo);
        if (!num) continue;
        const canonicalId = githubIssueDagNodeId(defaultRepo, num);
        const cachedCanonical = issueCache.get(canonicalId);
        if (cachedCanonical && currentNow - cachedCanonical.fetchedAt < GITHUB_ISSUE_CACHE_TTL_MS) {
          if (!seenIds.has(cachedCanonical.item.id)) {
            seenIds.add(cachedCanonical.item.id);
            items.push(cachedCanonical.item);
          }
          continue;
        }
        if (!seenNumbers.has(num)) {
          seenNumbers.add(num);
          missingNumbers.push(num);
        }
      }

      if (missingNumbers.length === 0) {
        return { items, complete: true, warnings: [] };
      }

      const batch = missingNumbers.slice(0, MAX_GITHUB_FETCH_BY_IDS);
      const deferredCount = missingNumbers.length - batch.length;
      const warnings: string[] = [];
      if (deferredCount > 0) {
        warnings.push(`GitHub fetchByIds deferred ${deferredCount} remaining issue(s); bounded at ${MAX_GITHUB_FETCH_BY_IDS} per sync.`);
      }

      let hydrated: HydratedGithubIssue[] | undefined;
      if (!fallbackHosts.has(hostKey)) {
        try {
          const raw = await options.requestGithub(
            repo,
            {
              graphql: true,
              path: "",
              method: "POST",
              body: {
                query: buildFetchByNumbersQuery(batch, true),
                variables: { owner: repo.owner, name: repo.repo },
              },
            },
            input.signal,
          );
          const errors = extractGraphqlErrors(raw);
          if (errors.length === 0) {
            hydrated = parseAliasedIssuesPayload(raw, batch.length, defaultRepo, false);
          } else if (errors.some((message) => SCHEMA_FIELD_ERROR_RE.test(message))) {
            fallbackHosts.add(hostKey);
          } else {
            throw new Error(errors.join("; "));
          }
        } catch (error) {
          if (input.signal.aborted) throw error;
          const message = error instanceof Error ? error.message : String(error ?? "");
          if (SCHEMA_FIELD_ERROR_RE.test(message)) {
            fallbackHosts.add(hostKey);
          } else {
            throw error;
          }
        }
      }

      if (!hydrated) {
        const fallbackRaw = await options.requestGithub(
          repo,
          {
            graphql: true,
            path: "",
            method: "POST",
            body: {
              query: buildFetchByNumbersQuery(batch, false),
              variables: { owner: repo.owner, name: repo.repo },
            },
          },
          input.signal,
        );
        const fallbackErrors = extractGraphqlErrors(fallbackRaw);
        if (fallbackErrors.length > 0) {
          throw new Error(fallbackErrors.join("; "));
        }
        hydrated = parseAliasedIssuesPayload(fallbackRaw, batch.length, defaultRepo, true);
      }

      for (const issue of hydrated) {
        const normalized = hydratedGithubIssueToTrackerWorkItem(issue);
        rememberIssue(normalized);
        if (!seenIds.has(normalized.id)) {
          seenIds.add(normalized.id);
          items.push(normalized);
        }
      }

      return {
        items,
        complete: deferredCount === 0 && warnings.length === 0,
        warnings,
      };
    },

    async transitionState(input): Promise<void> {
      const repo = await requireRepo(input.projectKey);
      if (!repo) return;
      const defaultRepo = `${repo.owner}/${repo.repo}`;
      const issueNumber = parseGithubIssueNumber(input.issueId, input.issueKey, defaultRepo);
      if (!issueNumber) return;

      const prevTerminal = input.previousState !== undefined
        && FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(input.previousState);
      const nextTerminal = FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(input.nextState);
      // GitHub Issues only supports open/closed states; avoid noisy REST writes
      // for intermediate delivery-loop sub-states (todo, in_progress, pending_ci, etc.).
      if (!nextTerminal && !prevTerminal) return;

      const body = nextTerminal
        ? {
          state: "closed",
          state_reason: input.nextState === "done" ? "completed" : "not_planned",
        }
        : {
          state: "open",
          state_reason: "reopened",
        };
      await options.requestGithub(
        repo,
        {
          method: "PATCH",
          path: `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${issueNumber}`,
          body,
        },
        input.signal,
      );
      issueCache.delete(input.issueId);
      issueCache.delete(githubIssueDagNodeId(defaultRepo, issueNumber));
    },

    async postComment(input): Promise<void> {
      if (!input.body.trim()) return;
      const repo = await requireRepo(input.projectKey);
      if (!repo) return;
      const issueNumber = parseGithubIssueNumber(input.issueId, input.issueKey, `${repo.owner}/${repo.repo}`);
      if (!issueNumber) return;
      await options.requestGithub(
        repo,
        {
          method: "POST",
          path: `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${issueNumber}/comments`,
          body: { body: input.body },
        },
        input.signal,
      );
    },

    async applyLabel(input): Promise<void> {
      if (!input.label?.trim()) return;
      const repo = await requireRepo(input.projectKey);
      if (!repo) return;
      const defaultRepo = `${repo.owner}/${repo.repo}`;
      const issueNumber = parseGithubIssueNumber(input.issueId, input.issueKey, defaultRepo);
      if (!issueNumber) return;
      await options.requestGithub(
        repo,
        {
          method: "POST",
          path: `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${issueNumber}/labels`,
          body: { labels: [input.label.trim()] },
        },
        input.signal,
      );
      issueCache.delete(input.issueId);
      issueCache.delete(githubIssueDagNodeId(defaultRepo, issueNumber));
    },
  };
}
