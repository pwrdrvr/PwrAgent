import type {
  NavigationThreadSummary,
  PrSummary,
  ThreadAgentMetadata,
} from "@pwragent/shared/contracts/navigation";
import type { LinkedDirectorySummary } from "@pwragent/shared/contracts/normalized-app-server";

export type NavigationSearchThreadFieldPolicy =
  | "forward"
  | "excerpt"
  | "project"
  | "strip";

export type NavigationSearchSimpleFieldPolicy = "forward" | "excerpt" | "strip";

export type NavigationSearchAgentFieldPolicy =
  | "forward"
  | "excerpt"
  | "project_instructions"
  | "strip";

/**
 * Exhaustive allowlist policy for `compactNavigationSearchResult`. Adding a
 * field to `NavigationThreadSummary` fails typecheck until it is explicitly
 * classified as forwarded, excerpted, custom-projected, or stripped.
 */
export const NAVIGATION_SEARCH_RESULT_POLICY = {
  // AppServerThreadSummary fields
  contextWindow: "strip",
  id: "forward",
  title: "excerpt",
  titleSource: "forward",
  threadStatus: "strip",
  isPinned: "strip",
  summary: "strip",
  projectKey: "forward",
  createdAt: "forward",
  updatedAt: "forward",
  archivedAt: "strip",
  archiveRetentionStartedAt: "strip",
  archiveRetentionProtectedReason: "strip",
  linkedDirectories: "project",
  gitBranch: "excerpt",
  gitOriginUrl: "strip",
  observedGitBranch: "strip",
  gitWorkingState: "strip",
  source: "forward",
  executionMode: "strip",
  model: "strip",
  serviceTier: "strip",
  reasoningEffort: "strip",
  fastMode: "strip",
  cyberAccessProgram: "strip",
  acpRuntime: "strip",
  jobMonitorCreationControl: "strip",
  workspaceHandoff: "strip",
  workspaceMissing: "strip",
  workspaceHibernated: "strip",
  codexEnvironmentRuntime: "strip",
  worktreeSnapshots: "strip",
  codexNativeSubAgent: "strip",
  codexInternalSubAgent: "strip",
  codexNativeSubAgents: "strip",
  // NavigationThreadSummary fields
  codexSkillProfile: "strip",
  stacks: "strip",
  stackMemberships: "strip",
  stackLeadPrKey: "strip",
  checkoutProject: "strip",
  gitWorkingStateFetchedAt: "strip",
  homeProject: "strip",
  federation: "forward",
  hasActiveSubAgent: "strip",
  hasBackgroundTasks: "strip",
  hasAgentCommands: "strip",
  scheduledReturn: "strip",
  inbox: "project",
  primaryGitRepository: "strip",
  prAutoDispatchEnabled: "strip",
  prAutoDispatchPending: "strip",
  prAutoDispatchActive: "strip",
  modelMigrationRevision: "strip",
  modelSettingsManuallyUpdatedAt: "strip",
  threadSpendAlertPending: "strip",
  agent: "project",
  agentChange: "strip",
  tokenMiserEnabled: "strip",
  monitorJobSuggestionsEnabled: "strip",
  jobMonitorCreationEnabled: "strip",
  pinnedRank: "strip",
  settledAt: "strip",
  snoozedUntil: "strip",
  snoozedAt: "strip",
  lastTurnFailedAt: "strip",
  hasOpenQuestion: "strip",
  queueHeld: "strip",
  dependencyWaiting: "strip",
  dependencyReview: "strip",
  dependencyBlocked: "strip",
  parentThreadId: "strip",
  parentThreadBackend: "strip",
  parentThreadInstanceId: "strip",
  forkSourceThreadId: "strip",
  subthreadOrder: "strip",
  subthreadsCollapsed: "strip",
  retainedBranchDriftPairs: "strip",
  queuedExecutionMode: "strip",
  queuedNativeMode: "strip",
  queuedExecutionModeAt: "strip",
  queuedTurns: "strip",
  permissionTransitionLog: "strip",
  messagingBindingTransitionLog: "strip",
  turnFailureLog: "strip",
  questionnaireActivityLog: "strip",
  rewindLog: "strip",
  launchedThreadLog: "strip",
  optimisticUserMessage: "strip",
  optimisticActiveTurn: "strip",
  reactions: "strip",
  lock: "strip",
  checkoutHibernated: "strip",
  keepCheckoutAwake: "strip",
  prs: "project",
  codexEnvironmentOptions: "strip",
  messagingBindings: "strip",
  automationSummary: "strip",
  subAgents: "strip",
  activeSubAgents: "strip",
  activeSubAgentsIncomplete: "strip",
  activeSubAgentsMoreInPanel: "strip",
  activePrWatches: "strip",
  prCiWatches: "strip",
  pendingWakes: "strip",
  pendingWakesIncomplete: "strip",
  pendingWakesFollowUpsSuspended: "strip",
  pendingWakesMonitorWakesSuspended: "strip",
  handoffOrigin: "strip",
  scheduledStart: "strip",
} as const satisfies Record<
  keyof NavigationThreadSummary,
  NavigationSearchThreadFieldPolicy
>;

export const NAVIGATION_SEARCH_LINKED_DIRECTORY_POLICY = {
  id: "forward",
  label: "excerpt",
  path: "forward",
  worktreePath: "forward",
  worktreeOwnership: "strip",
  scratchWorkspaceRoot: "strip",
  gitBranch: "excerpt",
  kind: "forward",
  repositoryKey: "strip",
  repositoryKeys: "strip",
} as const satisfies Record<
  keyof LinkedDirectorySummary,
  NavigationSearchSimpleFieldPolicy
>;

export const NAVIGATION_SEARCH_AGENT_POLICY = {
  name: "excerpt",
  instructions: "project_instructions",
  instructionsDelivery: "strip",
  instructionLineCount: "forward",
  instructionsTooLong: "forward",
  updatedAt: "forward",
} as const satisfies Record<
  keyof ThreadAgentMetadata,
  NavigationSearchAgentFieldPolicy
>;

export const NAVIGATION_SEARCH_PR_POLICY = {
  provider: "forward",
  number: "forward",
  org: "forward",
  repo: "forward",
  sourceRepository: "strip",
  title: "excerpt",
  labels: "strip",
  baseRefName: "strip",
  baseSha: "strip",
  headRefName: "strip",
  linkedDirectoryPaths: "strip",
  explicitlyAttached: "strip",
  autoFixOff: "strip",
  state: "forward",
  checkState: "forward",
  checksStillRunning: "strip",
  checksAllSkipped: "strip",
  lifecycleState: "forward",
  reviewState: "forward",
  mergeState: "forward",
  mergeQueue: "strip",
  allowedMergeMethods: "strip",
  viewerCanMerge: "strip",
  mergeProtectionBlocked: "strip",
  viewerCanMergeAsAdmin: "strip",
  githubStack: "strip",
  headSha: "strip",
  failedCheckUrl: "strip",
  commitShas: "strip",
  additions: "strip",
  deletions: "strip",
  changedFiles: "strip",
  commitCount: "strip",
  createdAt: "strip",
  mergedAt: "strip",
  closedAt: "strip",
  url: "forward",
} as const satisfies Record<keyof PrSummary, NavigationSearchSimpleFieldPolicy>;

function keysWithPolicy<P extends Record<string, string>, V extends P[keyof P]>(
  policy: P,
  value: V,
): Array<keyof P & string> {
  return (Object.keys(policy) as Array<keyof P & string>).filter(
    (key) => policy[key] === value,
  );
}

const THREAD_FORWARD_KEYS = keysWithPolicy(NAVIGATION_SEARCH_RESULT_POLICY, "forward");
const THREAD_EXCERPT_KEYS = keysWithPolicy(NAVIGATION_SEARCH_RESULT_POLICY, "excerpt");
const DIR_FORWARD_KEYS = keysWithPolicy(NAVIGATION_SEARCH_LINKED_DIRECTORY_POLICY, "forward");
const DIR_EXCERPT_KEYS = keysWithPolicy(NAVIGATION_SEARCH_LINKED_DIRECTORY_POLICY, "excerpt");
const AGENT_FORWARD_KEYS = keysWithPolicy(NAVIGATION_SEARCH_AGENT_POLICY, "forward");
const AGENT_EXCERPT_KEYS = keysWithPolicy(NAVIGATION_SEARCH_AGENT_POLICY, "excerpt");
const PR_FORWARD_KEYS = keysWithPolicy(NAVIGATION_SEARCH_PR_POLICY, "forward");
const PR_EXCERPT_KEYS = keysWithPolicy(NAVIGATION_SEARCH_PR_POLICY, "excerpt");

function applySimplePolicy<T extends Record<string, unknown>>(
  source: T,
  forwardKeys: readonly string[],
  excerptKeys: readonly string[],
  excerpt: (value: string | undefined) => string | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of forwardKeys) {
    if (!Object.hasOwn(source, key)) {
      continue;
    }
    const value = source[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  for (const key of excerptKeys) {
    if (!Object.hasOwn(source, key)) {
      continue;
    }
    const value = source[key];
    if (typeof value === "string") {
      out[key] = excerpt(value);
    }
  }
  return out;
}

/** Search rows are navigation-compatible placeholders, not hydrated thread state.
 * Use compile-time exhaustive allowlist policies so new overlay fields never
 * silently become search payloads. Selecting a row pins its owner/id and
 * refreshes navigation before opening it.
 */
export function compactNavigationSearchResult(
  thread: NavigationThreadSummary,
  query: string,
): NavigationThreadSummary {
  const needle = query.trim().toLowerCase();
  const excerpt = (value: string | undefined, length = 512): string | undefined => {
    if (value === undefined || value.length <= length) return value;
    const at = value.toLowerCase().indexOf(needle);
    const start = Math.max(0, at - 80);
    return value.slice(start, start + length);
  };
  // Older viewers re-run matching. Retain small genuine instruction excerpts
  // around each matching token instead of shipping the complete persona text.
  const instructions = thread.agent?.instructions;
  const lowerInstructions = instructions?.toLowerCase();
  const tokens = needle.split(/\s+/).filter(Boolean);
  const instructionExcerpts = instructions
    ? tokens.map((token) => {
        const at = lowerInstructions!.indexOf(token);
        return at < 0 ? "" : instructions.slice(Math.max(0, at - 24), at + token.length + 24);
      }).filter(Boolean).join(" … ").slice(0, 2048)
    : undefined;
  const prNumber = Number(needle.replace(/^#/, ""));

  const compactBase = applySimplePolicy(
    thread as unknown as Record<string, unknown>,
    THREAD_FORWARD_KEYS,
    THREAD_EXCERPT_KEYS,
    excerpt,
  );
  const linkedDirectories = [...thread.linkedDirectories]
    .sort((a, b) => Number(b.label.toLowerCase().includes(needle)) - Number(a.label.toLowerCase().includes(needle)))
    .slice(0, 3)
    .map((directory) =>
      applySimplePolicy(
        directory as unknown as Record<string, unknown>,
        DIR_FORWARD_KEYS,
        DIR_EXCERPT_KEYS,
        excerpt,
      ) as unknown as LinkedDirectorySummary,
    );
  const agent = thread.agent
    ? ({
        ...applySimplePolicy(
          thread.agent as unknown as Record<string, unknown>,
          AGENT_FORWARD_KEYS,
          AGENT_EXCERPT_KEYS,
          excerpt,
        ),
        ...(instructionExcerpts !== undefined ? { instructions: instructionExcerpts } : {}),
      } as unknown as ThreadAgentMetadata)
    : undefined;
  const prs = [...(thread.prs ?? [])]
    .sort((a, b) =>
      Number(b.number === prNumber) - Number(a.number === prNumber)
      || Number(String(b.number).includes(needle.replace(/^#/, "")))
        - Number(String(a.number).includes(needle.replace(/^#/, ""))),
    )
    .slice(0, 8)
    .map((pr) =>
      applySimplePolicy(
        pr as unknown as Record<string, unknown>,
        PR_FORWARD_KEYS,
        PR_EXCERPT_KEYS,
        excerpt,
      ) as unknown as PrSummary,
    );

  return {
    ...compactBase,
    linkedDirectories,
    inbox: { inInbox: thread.inbox.inInbox },
    ...(agent ? { agent } : {}),
    prs,
  } as unknown as NavigationThreadSummary;
}
