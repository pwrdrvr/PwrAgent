import { createHash, randomUUID } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  DURABLE_STEER_PAYLOAD_POLICY,
  DURABLE_TURN_PAYLOAD_POLICY,
  DurableTurnRequestService,
  type DurableTurnPayloadFieldPolicy,
} from "@pwragent/owner-core/durable-turn-request-service";
import type {
  DurableRequestReceipt,
  DurableTurnRequestStorage,
} from "@pwragent/owner-core/durable-turn-request-storage";
import type {
  ForkThreadRequest,
  StartThreadRequest,
  SteerTurnRequest,
} from "@pwragent/shared/contracts/agent";
import {
  FACTORY_BUILDER_ISOLATION,
  type DurableSteerPayload,
  type DurableTurnPayload,
  type DurableTurnReceipt,
  type SubmitDurableSteerRequest,
  type SubmitDurableTurnRequest,
} from "@pwragent/shared/contracts/durable-turn-requests";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type {
  NavigationThreadSummary,
  PrSummary,
  ThreadAgentMetadata,
} from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
  AppServerThreadSummary,
  AppServerTurnInputItem,
  LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  canonicalDurableSteerRequest,
  canonicalDurableTurnRequest,
} from "@pwragent/shared/durable-turn-request";
import {
  FEDERATION_BACKEND_METHODS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FEDERATION_FORK_THREAD_INGRESS_POLICY,
  FEDERATION_REPLACE_QUEUED_MESSAGE_INGRESS_POLICY,
  FEDERATION_START_THREAD_INGRESS_POLICY,
  FEDERATION_START_TURN_INGRESS_POLICY,
  FEDERATION_STEER_TURN_INGRESS_POLICY,
  pickFederatedForkThreadIngress,
  pickFederatedReplaceQueuedMessageIngress,
  pickFederatedStartThreadIngress,
  pickFederatedStartTurnIngress,
  pickFederatedSteerTurnIngress,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
  type FederationReplaceQueuedMessageRequest,
  type FederationStartTurnRequest,
  type FederationStartTurnIngressFieldPolicy,
} from "../federation/federation-backend-bridge";
import {
  FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY,
  projectFederationArchivedThreads,
  type FederationArchivedThreadSummaryFieldPolicy,
} from "../federation/federation-collection-reads";
import { FederationRouter } from "../federation/federation-router";
import {
  NAVIGATION_SEARCH_AGENT_POLICY,
  NAVIGATION_SEARCH_LINKED_DIRECTORY_POLICY,
  NAVIGATION_SEARCH_PR_POLICY,
  NAVIGATION_SEARCH_RESULT_POLICY,
  compactNavigationSearchResult,
  type NavigationSearchThreadFieldPolicy,
} from "../federation/navigation-search-result";
import {
  schemaCompleteRecord,
  type SchemaArbitrary,
} from "./helpers/schema-arbitrary";

const OWNER_ID = "owner_peer_1";
const VIEWER_ID = "viewer_peer_1";
const NOW = 1_800_000_000_000;
const SCOPE = JSON.stringify(["federation", VIEWER_ID, "device-1"]);

const arbBackend: fc.Arbitrary<AppServerBackendKind> = fc.constantFrom(
  "codex",
  "claude",
  "acp:antigravity",
);
const arbSafeId = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,15}$/);
const arbShortText = fc.stringMatching(/^[a-zA-Z0-9 _.-]{1,24}$/);
const arbTurnInput: fc.Arbitrary<AppServerTurnInputItem[]> = arbShortText.map((text) => [
  { type: "text", text },
]);
const arbRemoteTarget = arbSafeId.map((instanceId) => ({
  scope: "remote" as const,
  instanceId,
}));
const arbMessageOrigin: fc.Arbitrary<AppServerThreadMessageOrigin> = arbSafeId.map(
  (threadId) => ({
    kind: "agent" as const,
    sourceThread: {
      backend: "codex" as const,
      instanceId: VIEWER_ID,
      instanceLabel: "Viewer Mac",
      threadId,
    },
  }),
);

function createInMemoryDurableStorage(): DurableTurnRequestStorage {
  const rows = new Map<string, { scope: string; receipt: DurableRequestReceipt }>();
  const keyFor = (scope: string, id: string) => `${scope}\u0000${id}`;
  return {
    transaction: <T,>(work: () => T): T => work(),
    read: (scope, id) => rows.get(keyFor(scope, id))?.receipt,
    write: (scope, receipt) => {
      rows.set(keyFor(scope, receipt.id), { scope, receipt });
    },
    pruneExpired: (now) => {
      for (const [key, value] of rows.entries()) {
        if (value.receipt.expiresAt <= now) rows.delete(key);
      }
    },
    count: (scope) => {
      if (scope === undefined) return rows.size;
      let count = 0;
      for (const value of rows.values()) {
        if (value.scope === scope) count += 1;
      }
      return count;
    },
    insert: (scope, receipt) => {
      const key = keyFor(scope, receipt.id);
      if (rows.has(key)) throw new Error("duplicate durable turn receipt");
      rows.set(key, { scope, receipt });
    },
    readQueueReceipt: (queueEntryId) => {
      for (const value of rows.values()) {
        if (value.receipt.queueEntryId === queueEntryId && !("operation" in value.receipt)) {
          return value.receipt as DurableTurnReceipt;
        }
      }
      return undefined;
    },
    findQueueReceipt: (queueEntryId) => {
      for (const value of rows.values()) {
        if (value.receipt.queueEntryId === queueEntryId && !("operation" in value.receipt)) {
          return { scope: value.scope, receipt: value.receipt as DurableTurnReceipt };
        }
      }
      return undefined;
    },
  };
}

const DURABLE_TURN_PAYLOAD_ARBITRARY: SchemaArbitrary<DurableTurnPayload> = {
  backend: arbBackend,
  threadId: arbSafeId,
  input: arbTurnInput,
  clientUserMessageId: arbSafeId,
  executionMode: fc.constantFrom("default" as const, "full-access" as const),
  approvalPolicy: fc.constantFrom("on-request" as const, "never" as const),
  sandbox: fc.constant("workspace-write"),
  model: fc.constant("gpt-5.4"),
  collaborationMode: fc.constant({ mode: "default" as const, settings: { model: "gpt-5.4" } }),
  serviceTier: fc.constant("fast"),
  reasoningEffort: fc.constantFrom("medium", "high"),
  reasoningSummary: fc.constantFrom("auto" as const, "concise" as const),
  fastMode: fc.boolean(),
  reviewFix: fc.boolean(),
  acpRuntime: fc.constant({ currentModeId: "code" }),
  messageOrigin: arbMessageOrigin,
  delivery: fc.constant("new_turn" as const),
  boundedStart: arbSafeId.map((slug) => ({
    before: NOW + 60_000,
    worktreePath: `/tmp/worktrees/${slug}`,
    repository: "pwrdrvr/pwragent",
  })),
  factoryBuilderIsolation: fc.constant(FACTORY_BUILDER_ISOLATION),
};

const DURABLE_STEER_PAYLOAD_ARBITRARY: SchemaArbitrary<DurableSteerPayload> = {
  backend: arbBackend,
  threadId: arbSafeId,
  input: arbTurnInput,
  expectedTurnId: arbSafeId,
};

const FEDERATION_START_TURN_ARBITRARY: SchemaArbitrary<FederationStartTurnRequest> = {
  ...DURABLE_TURN_PAYLOAD_ARBITRARY,
  federationTarget: arbRemoteTarget,
  queueEntryId: arbSafeId,
};

const FEDERATION_REPLACE_QUEUED_ARBITRARY: SchemaArbitrary<FederationReplaceQueuedMessageRequest> = {
  backend: arbBackend,
  threadId: arbSafeId,
  queueEntryId: arbSafeId,
  input: arbTurnInput,
  messageOrigin: arbMessageOrigin,
};

const STEER_TURN_ARBITRARY: SchemaArbitrary<SteerTurnRequest> = {
  backend: arbBackend,
  federationTarget: arbRemoteTarget,
  threadId: arbSafeId,
  input: arbTurnInput,
  expectedTurnId: arbSafeId,
  requestId: arbSafeId,
  delivery: fc.constantFrom("next" as const, "now" as const),
  fallback: arbShortText.map((displayText) => ({
    displayText,
    turn: {
      input: [{ type: "text" as const, text: displayText }],
    },
  })),
};

const START_THREAD_ARBITRARY: SchemaArbitrary<StartThreadRequest> = {
  backend: arbBackend,
  federationTarget: arbRemoteTarget,
  agent: fc.constant({ name: "Reviewer", instructions: "Check parity." }),
  executionMode: fc.constantFrom("default" as const, "full-access" as const),
  cwd: fc.constant("/repo"),
  directoryKey: fc.constant("directory:/repo"),
  model: fc.constant("gpt-5.4"),
  approvalPolicy: fc.constant("on-request" as const),
  sandbox: fc.constant("workspace-write"),
  serviceTier: fc.constant("fast"),
  reasoningEffort: fc.constant("high"),
  fastMode: fc.boolean(),
  cyberAccessProgram: fc.constantFrom("standard", "daybreakBlue", "daybreakRed"),
  mcpConnectionIds: fc.constant(["pwrsnap"]),
  mcpProviderServersEnabled: fc.boolean(),
  codexSkillProfileId: arbSafeId,
  workMode: fc.constantFrom("local" as const, "worktree" as const),
  branchName: arbSafeId,
  codexEnvironmentRuntime: fc.constant({
    environmentId: "env-1",
    environmentName: "Default",
    executionTarget: "local" as const,
  }),
  acpRuntime: fc.constant({ currentModeId: "code" }),
  parentThreadId: arbSafeId,
  parentThreadBackend: arbBackend,
  parentThreadInstanceId: arbSafeId,
};

const FORK_THREAD_ARBITRARY: SchemaArbitrary<ForkThreadRequest> = {
  backend: arbBackend,
  federationTarget: arbRemoteTarget,
  sourceThreadId: arbSafeId,
  parentThreadId: arbSafeId,
  parentThreadBackend: arbBackend,
  parentThreadInstanceId: arbSafeId,
  executionMode: fc.constantFrom("default" as const, "full-access" as const),
  directoryKind: fc.constantFrom("directory" as const, "workspace" as const),
  directoryLabel: arbShortText,
  directoryPath: fc.constant("/repo"),
  workMode: fc.constantFrom("local" as const, "worktree" as const),
  worktreeBranchMode: fc.constantFrom("attached" as const, "detached" as const),
  excludedWorktreePaths: fc.constant(["/tmp/excluded"]),
  branchName: arbSafeId,
  model: fc.constant("gpt-5.4"),
  modelProvider: fc.constant("openai"),
  approvalPolicy: fc.constant("on-request" as const),
  sandbox: fc.constant("workspace-write"),
  serviceTier: fc.constant("fast"),
  reasoningEffort: fc.constant("high"),
  fastMode: fc.boolean(),
  cyberAccessProgram: fc.constantFrom("standard", "daybreakBlue", "daybreakRed"),
  lastTurnId: arbSafeId,
  beforeTurnId: arbSafeId,
  deferGoalContinuation: fc.boolean(),
  codexEnvironmentSetupProgressKey: arbSafeId,
};

const LINKED_DIRECTORY_ARBITRARY: SchemaArbitrary<LinkedDirectorySummary> = {
  id: arbSafeId,
  label: arbShortText,
  path: fc.constant("/repo"),
  worktreePath: fc.constant("/tmp/worktree"),
  worktreeOwnership: fc.constant("external" as const),
  scratchWorkspaceRoot: fc.constant("/tmp/scratch"),
  gitBranch: arbSafeId,
  kind: fc.constantFrom("local" as const, "worktree" as const),
  repositoryKey: fc.constant("github.com/pwrdrvr/PwrAgent"),
  repositoryKeys: fc.constant(["github.com/pwrdrvr/PwrAgent"]),
};

const THREAD_AGENT_ARBITRARY: SchemaArbitrary<ThreadAgentMetadata> = {
  name: arbShortText,
  instructions: fc.constant("Check parity needle carefully."),
  instructionsDelivery: fc.constant("workspace-file" as const),
  instructionLineCount: fc.integer({ min: 1, max: 20 }),
  instructionsTooLong: fc.boolean(),
  updatedAt: fc.constant(NOW),
};

const PR_SUMMARY_ARBITRARY: SchemaArbitrary<PrSummary> = {
  provider: fc.constant("github.com" as const),
  number: fc.integer({ min: 1, max: 9999 }),
  org: fc.constant("pwrdrvr"),
  repo: fc.constant("PwrAgent"),
  sourceRepository: fc.constant({ provider: "github.com" as const, org: "pwrdrvr", repo: "PwrAgent" }),
  title: arbShortText,
  labels: fc.constant(["parity"]),
  baseRefName: fc.constant("main"),
  baseSha: fc.constant("aaaa1111"),
  headRefName: arbSafeId,
  linkedDirectoryPaths: fc.constant(["/repo"]),
  explicitlyAttached: fc.constant(true as const),
  autoFixOff: fc.constant(true as const),
  state: fc.constant("passing" as const),
  checkState: fc.constant("passing" as const),
  checksStillRunning: fc.boolean(),
  checksAllSkipped: fc.constant(true as const),
  lifecycleState: fc.constant("open" as const),
  reviewState: fc.constantFrom("draft" as const, "ready_for_review" as const),
  mergeState: fc.constant("mergeable" as const),
  mergeQueue: fc.constant({ kind: "merge_queue" as const, state: "queued" as const }),
  allowedMergeMethods: fc.constant(["squash" as const]),
  viewerCanMerge: fc.boolean(),
  mergeProtectionBlocked: fc.boolean(),
  viewerCanMergeAsAdmin: fc.boolean(),
  githubStack: fc.constant({ number: 1, position: 1, size: 1 }),
  headSha: fc.constant("bbbb2222"),
  failedCheckUrl: fc.constant("https://github.com/pwrdrvr/PwrAgent/runs/1"),
  commitShas: fc.constant(["bbbb2222"]),
  additions: fc.integer({ min: 0, max: 100 }),
  deletions: fc.integer({ min: 0, max: 100 }),
  changedFiles: fc.integer({ min: 1, max: 20 }),
  commitCount: fc.integer({ min: 1, max: 5 }),
  createdAt: fc.constant(NOW - 10_000),
  mergedAt: fc.constant(NOW - 1_000),
  closedAt: fc.constant(NOW - 500),
  url: fc.constant("https://github.com/pwrdrvr/PwrAgent/pull/5210"),
};

const APP_SERVER_THREAD_SUMMARY_ARBITRARY: SchemaArbitrary<AppServerThreadSummary> = {
  contextWindow: fc.constant({ totalTokens: 1000, modelContextWindow: 128_000 }),
  id: arbSafeId,
  title: arbShortText,
  titleSource: fc.constantFrom("explicit" as const, "fallback" as const),
  threadStatus: fc.constant("idle" as const),
  isPinned: fc.boolean(),
  summary: arbShortText,
  projectKey: fc.constant("project:/repo"),
  createdAt: fc.constant(NOW - 20_000),
  updatedAt: fc.constant(NOW - 5_000),
  archivedAt: fc.constant(NOW - 1_000),
  archiveRetentionStartedAt: fc.constant(NOW - 1_000),
  archiveRetentionProtectedReason: fc.constant("pinned"),
  linkedDirectories: schemaCompleteRecord(LINKED_DIRECTORY_ARBITRARY, { alwaysPopulate: true }).map((dir) => [dir]),
  gitBranch: arbSafeId,
  gitOriginUrl: fc.constant("https://github.com/pwrdrvr/PwrAgent.git"),
  observedGitBranch: arbSafeId,
  gitWorkingState: fc.constant({
    dirtyFiles: 0,
    dirtyAdditions: 0,
    dirtyDeletions: 0,
    untrackedFiles: 0,
    unpushedCommits: 0,
  }),
  source: arbBackend,
  executionMode: fc.constant("default" as const),
  model: fc.constant("gpt-5.4"),
  serviceTier: fc.constant("fast"),
  reasoningEffort: fc.constant("high"),
  fastMode: fc.boolean(),
  cyberAccessProgram: fc.constantFrom("standard", "daybreakBlue", "daybreakRed"),
  acpRuntime: fc.constant({ currentModeId: "code" }),
  jobMonitorCreationControl: fc.constant(true as const),
  workspaceHandoff: fc.constant({ available: true }),
  workspaceMissing: fc.constant({
    worktreePath: "/missing",
    repositoryPath: "/repo",
    repositoryAvailable: true,
  }),
  workspaceHibernated: fc.constant({
    worktreePath: "/hibernated",
    repositoryPath: "/repo",
    hibernatedAt: NOW,
  }),
  codexEnvironmentRuntime: fc.constant({
    environmentId: "env-1",
    environmentName: "Default",
    executionTarget: "local" as const,
  }),
  worktreeSnapshots: fc.constant([]),
  codexNativeSubAgent: fc.constant({ parentThreadId: "parent-1" }),
  codexInternalSubAgent: fc.constant({ kind: "guardian_review" as const, parentThreadId: "parent-1" }),
  codexNativeSubAgents: fc.constant([]),
};

const NAVIGATION_THREAD_SUMMARY_ARBITRARY: SchemaArbitrary<NavigationThreadSummary> = {
  ...APP_SERVER_THREAD_SUMMARY_ARBITRARY,
  codexSkillProfile: fc.constant({
    profileId: "profile-1",
    profileName: "Default",
    hiddenSkills: [],
  }),
  stacks: fc.constant([]),
  stackMemberships: fc.constant([]),
  stackLeadPrKey: fc.constant("github.com/pwrdrvr/PwrAgent#5210"),
  checkoutProject: fc.constant({ key: "project:/repo", label: "PwrAgent" }),
  gitWorkingStateFetchedAt: fc.constant(NOW),
  homeProject: fc.constant({ directoryKey: "directory:/repo" }),
  federation: fc.constant({
    ref: { target: { scope: "remote" as const, instanceId: OWNER_ID }, backend: "codex" as const, threadId: "thread-1" },
    instanceLabel: "Owner Mac",
    peerStatus: "connected" as const,
  }),
  hasActiveSubAgent: fc.boolean(),
  hasBackgroundTasks: fc.boolean(),
  hasAgentCommands: fc.boolean(),
  scheduledReturn: fc.record({ at: fc.nat(), recurring: fc.boolean(), waiting: fc.boolean() }),
  inbox: fc.constant({ inInbox: true, reason: "updated-since-seen" as const, unreadCount: 2 }),
  primaryGitRepository: fc.constant("github.com/pwrdrvr/PwrAgent"),
  prAutoDispatchEnabled: fc.boolean(),
  prAutoDispatchPending: fc.constant({
    fingerprint: "fp-1",
    prKey: "github.com/pwrdrvr/PwrAgent#5210",
    prNumber: 5210,
    prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5210",
    headSha: "bbbb2222",
    eventKinds: ["ci-failure" as const],
    createdAt: NOW,
    scheduledAt: NOW + 60_000,
  }),
  prAutoDispatchActive: fc.constant(true as const),
  modelMigrationRevision: fc.constant("rev-1"),
  modelSettingsManuallyUpdatedAt: fc.constant(NOW),
  threadSpendAlertPending: fc.constant({
    alertId: "alert-1",
    createdAt: NOW,
    currency: "USD" as const,
    kind: "thread-spend" as const,
    spendMicros: 6_000_000,
    threadId: "thread-1",
    thresholdMicros: 5_000_000,
  }),
  agent: schemaCompleteRecord(THREAD_AGENT_ARBITRARY, { alwaysPopulate: true }),
  agentChange: fc.constant({ enabled: true, requestedAt: NOW }),
  tokenMiserEnabled: fc.boolean(),
  monitorJobSuggestionsEnabled: fc.boolean(),
  jobMonitorCreationEnabled: fc.boolean(),
  pinnedRank: fc.constant("0001"),
  settledAt: fc.constant(NOW),
  snoozedUntil: fc.constant(NOW + 60_000),
  snoozedAt: fc.constant(NOW),
  lastTurnFailedAt: fc.constant(NOW),
  hasOpenQuestion: fc.boolean(),
  queueHeld: fc.constant(true as const),
  dependencyWaiting: fc.constant(true as const),
  dependencyReview: fc.constant(true as const),
  dependencyBlocked: fc.constant(true as const),
  parentThreadId: arbSafeId,
  parentThreadBackend: arbBackend,
  parentThreadInstanceId: arbSafeId,
  forkSourceThreadId: arbSafeId,
  subthreadOrder: fc.constant(["child-1"]),
  subthreadsCollapsed: fc.boolean(),
  retainedBranchDriftPairs: fc.constant([]),
  queuedExecutionMode: fc.constant("full-access" as const),
  queuedNativeMode: fc.constant("code"),
  queuedExecutionModeAt: fc.constant(NOW),
  queuedTurns: fc.constant([]),
  permissionTransitionLog: fc.constant([]),
  messagingBindingTransitionLog: fc.constant([]),
  turnFailureLog: fc.constant([]),
  questionnaireActivityLog: fc.constant([]),
  rewindLog: fc.constant([]),
  launchedThreadLog: fc.constant([]),
  optimisticUserMessage: fc.constant({ text: "optimistic" }),
  optimisticActiveTurn: fc.constant({ id: "turn-1", statusText: "working" }),
  reactions: fc.constant(["👍"]),
  lock: fc.constant({ source: "operator" as const, lockedAt: NOW }),
  checkoutHibernated: fc.boolean(),
  keepCheckoutAwake: fc.boolean(),
  prs: schemaCompleteRecord(PR_SUMMARY_ARBITRARY, { alwaysPopulate: true }).map((pr) => [pr]),
  codexEnvironmentOptions: fc.constant([]),
  messagingBindings: fc.constant([]),
  automationSummary: fc.constant({
    totalCount: 1,
    enabledCount: 1,
    pausedCount: 0,
    pendingRunCount: 0,
    coalescedWindowCount: 0,
    skippedSinceLastCompletedCount: 0,
    automations: [],
  }),
  subAgents: fc.constant([]),
  activeSubAgents: fc.constant([]),
  activeSubAgentsIncomplete: fc.constant(true as const),
  activeSubAgentsMoreInPanel: fc.constant(true as const),
  activePrWatches: fc.constant([]),
  prCiWatches: fc.constant([]),
  pendingWakes: fc.constant([]),
  pendingWakesIncomplete: fc.constant(true as const),
  pendingWakesFollowUpsSuspended: fc.constant(true as const),
  pendingWakesMonitorWakesSuspended: fc.constant(true as const),
  handoffOrigin: fc.constant({
    sourceThreadId: "parent-1",
    sourceBackend: "codex" as const,
    seedMode: "clean" as const,
    groupingMode: "none" as const,
    createdAt: NOW,
    workspace: {
      mode: "none" as const,
      git: {
        kind: "none" as const,
        worktreeCreationAvailable: false as const,
        unavailableReason: "none",
      },
    },
  }),
  scheduledStart: fc.constant({
    actionId: "sched-1",
    scheduledFor: NOW + 60_000,
    state: "scheduled" as const,
  }),
};

describe("durable turn and steer payload boundary contracts", () => {
  it("accepts every schema-complete DurableTurnPayload field and rejects forbidden or spoofed keys", async () => {
    const arbPayload = schemaCompleteRecord(DURABLE_TURN_PAYLOAD_ARBITRARY, {
      alwaysPopulate: true,
    });
    await fc.assert(
      fc.asyncProperty(arbPayload, async (payload) => {
        const dispatch = vi.fn(async (request) => ({
          backend: request.backend,
          threadId: request.threadId,
          turnId: "turn-1",
          queueStatus: "started" as const,
          queueEntryId: request.queueEntryId,
        }));
        const service = new DurableTurnRequestService({
          storage: createInMemoryDurableStorage(),
          ownerInstanceId: OWNER_ID,
          now: () => NOW,
          authorize: async () => {},
          dispatch,
        });
        const plainPayload: DurableTurnPayload = { ...payload };
        const submission: SubmitDurableTurnRequest = {
          clientRequest: { version: 1, id: randomUUID(), createdAt: NOW, payloadHash: "" },
          request: plainPayload,
        };
        submission.clientRequest.payloadHash = createHash("sha256")
          .update(canonicalDurableTurnRequest(OWNER_ID, submission))
          .digest("hex");

        const receipt = await service.submit(SCOPE, submission);
        expect(receipt.state).toBe("dispatched");
        expect(dispatch).toHaveBeenCalledTimes(1);
        const dispatched = dispatch.mock.calls[0]?.[0] as Record<string, unknown>;
        for (const key of Object.keys(DURABLE_TURN_PAYLOAD_POLICY)) {
          expect(dispatched[key]).toEqual((payload as Record<string, unknown>)[key]);
        }

        const spoofedSubmission = {
          clientRequest: { version: 1 as const, id: randomUUID(), createdAt: NOW, payloadHash: "" },
          request: {
            ...payload,
            spoofedField: "hostile",
          } as unknown as DurableTurnPayload,
        };
        spoofedSubmission.clientRequest.payloadHash = createHash("sha256")
          .update(canonicalDurableTurnRequest(OWNER_ID, spoofedSubmission))
          .digest("hex");
        await expect(service.submit(SCOPE, spoofedSubmission)).rejects.toMatchObject({
          code: "request_invalid",
        });
      }),
      { numRuns: 20 },
    );
  });

  it("accepts every schema-complete DurableSteerPayload field and rejects spoofed keys", async () => {
    const arbPayload = schemaCompleteRecord(DURABLE_STEER_PAYLOAD_ARBITRARY, {
      alwaysPopulate: true,
    });
    await fc.assert(
      fc.asyncProperty(arbPayload, async (payload) => {
        const steer = vi.fn(async (request: DurableSteerPayload & { requestId: string }) => ({
          ok: true as const,
          backend: request.backend,
          threadId: request.threadId,
          requestId: request.requestId,
          turnId: request.expectedTurnId,
          disposition: "steered" as const,
        }));
        const service = new DurableTurnRequestService({
          storage: createInMemoryDurableStorage(),
          ownerInstanceId: OWNER_ID,
          now: () => NOW,
          authorize: async () => {},
          dispatch: async () => {
            throw new Error("unexpected dispatch");
          },
          steer,
        });
        const plainPayload: DurableSteerPayload = { ...payload };
        const submission: SubmitDurableSteerRequest = {
          clientRequest: { version: 1, id: randomUUID(), createdAt: NOW, payloadHash: "" },
          request: plainPayload,
        };
        submission.clientRequest.payloadHash = createHash("sha256")
          .update(canonicalDurableSteerRequest(OWNER_ID, submission))
          .digest("hex");

        const receipt = await service.submitSteer(SCOPE, submission);
        expect(receipt.state).toBe("dispatched");
        expect(steer).toHaveBeenCalledTimes(1);
        const dispatched = steer.mock.calls[0]?.[0] as Record<string, unknown>;
        for (const key of Object.keys(DURABLE_STEER_PAYLOAD_POLICY)) {
          expect(dispatched[key]).toEqual((payload as Record<string, unknown>)[key]);
        }

        const spoofed = {
          clientRequest: { version: 1 as const, id: randomUUID(), createdAt: NOW, payloadHash: "" },
          request: {
            ...payload,
            reviewFix: true,
          } as unknown as DurableSteerPayload,
        };
        spoofed.clientRequest.payloadHash = createHash("sha256")
          .update(canonicalDurableSteerRequest(OWNER_ID, spoofed))
          .digest("hex");
        await expect(service.submitSteer(SCOPE, spoofed)).rejects.toMatchObject({
          code: "request_invalid",
        });
      }),
      { numRuns: 20 },
    );
  });
});

describe("federation turn, steer, and thread ingress boundary policies", () => {
  it("enforces FEDERATION_START_TURN_INGRESS_POLICY across schema-complete payloads and spoofed keys", () => {
    const arb = schemaCompleteRecord(FEDERATION_START_TURN_ARBITRARY, { alwaysPopulate: true });
    fc.assert(
      fc.property(arb, (request) => {
        const resolvedInput: AppServerTurnInputItem[] = [{ type: "text", text: "resolved" }];
        const authenticatedOrigin: AppServerThreadMessageOrigin = {
          kind: "agent",
          sourceThread: { backend: "codex", instanceId: VIEWER_ID, threadId: "src-1" },
        };
        const projected = pickFederatedStartTurnIngress(
          {
            ...request,
            turnInputSource: "desktop",
            origin: "automation",
            spoofedExtra: "drop-me",
          },
          resolvedInput,
          authenticatedOrigin,
        ) as Record<string, unknown>;

        for (const [key, policy] of Object.entries(FEDERATION_START_TURN_INGRESS_POLICY)) {
          if (policy === "forward") {
            expect(projected[key]).toEqual((request as Record<string, unknown>)[key]);
          } else if (policy === "strip") {
            expect(Object.prototype.hasOwnProperty.call(projected, key)).toBe(false);
          }
        }
        expect(projected.input).toEqual(resolvedInput);
        expect(projected.messageOrigin).toEqual(authenticatedOrigin);
        expect(projected).not.toHaveProperty("turnInputSource");
        expect(projected).not.toHaveProperty("origin");
        expect(projected).not.toHaveProperty("spoofedExtra");
      }),
      { numRuns: 40 },
    );
  });

  it("enforces replaceQueuedMessage, steerTurn, startThread, and forkThread ingress policies", () => {
    fc.assert(
      fc.property(
        schemaCompleteRecord(FEDERATION_REPLACE_QUEUED_ARBITRARY, { alwaysPopulate: true }),
        schemaCompleteRecord(STEER_TURN_ARBITRARY, { alwaysPopulate: true }),
        schemaCompleteRecord(START_THREAD_ARBITRARY, { alwaysPopulate: true }),
        schemaCompleteRecord(FORK_THREAD_ARBITRARY, { alwaysPopulate: true }),
        (replaceReq, steerReq, startThreadReq, forkThreadReq) => {
          const resolvedInput: AppServerTurnInputItem[] = [{ type: "text", text: "resolved" }];
          const projectedReplace = pickFederatedReplaceQueuedMessageIngress(
            { ...replaceReq, boundedStart: { before: 1 }, spoofed: true },
            resolvedInput,
            undefined,
          ) as Record<string, unknown>;
          for (const [key, policy] of Object.entries(FEDERATION_REPLACE_QUEUED_MESSAGE_INGRESS_POLICY)) {
            if (policy === "forward") {
              expect(projectedReplace[key]).toEqual((replaceReq as Record<string, unknown>)[key]);
            }
          }
          expect(projectedReplace.input).toEqual(resolvedInput);
          expect(projectedReplace).not.toHaveProperty("messageOrigin");
          expect(projectedReplace).not.toHaveProperty("boundedStart");
          expect(projectedReplace).not.toHaveProperty("spoofed");

          const projectedSteer = pickFederatedSteerTurnIngress({
            ...steerReq,
            spoofed: true,
          }) as Record<string, unknown>;
          for (const [key, policy] of Object.entries(FEDERATION_STEER_TURN_INGRESS_POLICY)) {
            if (policy === "forward") {
              expect(projectedSteer[key]).toEqual((steerReq as Record<string, unknown>)[key]);
            } else {
              expect(Object.prototype.hasOwnProperty.call(projectedSteer, key)).toBe(false);
            }
          }
          expect(projectedSteer).not.toHaveProperty("spoofed");

          const projectedStart = pickFederatedStartThreadIngress({
            ...startThreadReq,
            spoofed: true,
          }) as Record<string, unknown>;
          for (const [key, policy] of Object.entries(FEDERATION_START_THREAD_INGRESS_POLICY)) {
            if (policy === "forward") {
              expect(projectedStart[key]).toEqual((startThreadReq as Record<string, unknown>)[key]);
            } else {
              expect(Object.prototype.hasOwnProperty.call(projectedStart, key)).toBe(false);
            }
          }
          expect(projectedStart).not.toHaveProperty("spoofed");

          const projectedFork = pickFederatedForkThreadIngress({
            ...forkThreadReq,
            spoofed: true,
          }) as Record<string, unknown>;
          for (const [key, policy] of Object.entries(FEDERATION_FORK_THREAD_INGRESS_POLICY)) {
            if (policy === "forward") {
              expect(projectedFork[key]).toEqual((forkThreadReq as Record<string, unknown>)[key]);
            } else {
              expect(Object.prototype.hasOwnProperty.call(projectedFork, key)).toBe(false);
            }
          }
          expect(projectedFork).not.toHaveProperty("spoofed");
        },
      ),
      { numRuns: 30 },
    );
  });

  it("strips spoofed and policy-forbidden fields inside real registerFederationBackendHandlers RPC routes", async () => {
    const startTurn = vi.fn(async (_request: unknown) => ({
      backend: "codex" as const,
      threadId: "thread-1",
      turnId: "turn-1",
      queueStatus: "started" as const,
    }));
    const replaceQueuedMessage = vi.fn(async (_request: unknown) => ({
      backend: "codex" as const,
      threadId: "thread-1",
      turnId: "queue-1",
      queueStatus: "queued" as const,
      queueEntryId: "queue-1",
    }));
    const steerTurn = vi.fn(async (_request: unknown) => ({
      backend: "codex" as const,
      threadId: "thread-1",
      turnId: "turn-1",
      disposition: "steered" as const,
    }));
    const startThread = vi.fn(async (_request: unknown) => ({
      backend: "codex" as const,
      threadId: "thread-new",
      executionMode: "default" as const,
    }));
    const forkThread = vi.fn(async (_request: unknown) => ({
      backend: "codex" as const,
      sourceThreadId: "thread-1",
      threadId: "thread-fork",
      executionMode: "default" as const,
      workMode: "local" as const,
    }));
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: OWNER_ID,
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: VIEWER_ID,
      capabilities: [...new Set([
        FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.startTurn],
        FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.replaceQueuedMessage],
        FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.steerTurn],
        FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.startThread],
        FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.forkThread],
      ])],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: {
        startTurn,
        replaceQueuedMessage,
        steerTurn,
        startThread,
        forkThread,
      } as unknown as FederationBackendOperations,
    });

    const send = async (method: string, params: unknown) => {
      await router.routeEnvelope({
        sourcePeerId: VIEWER_ID,
        envelope: {
          kind: "request",
          id: `req-${method}`,
          method,
          params,
          protocolVersion: 1,
          sourceInstanceId: VIEWER_ID,
          targetInstanceId: OWNER_ID,
          createdAt: NOW,
        },
      });
    };

    await send(FEDERATION_BACKEND_METHODS.startTurn, {
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "go" }],
      reviewFix: true,
      federationTarget: { scope: "remote", instanceId: "other" },
      boundedStart: { before: NOW + 60_000, worktreePath: "/tmp/wt", repository: "pwrdrvr/PwrAgent" },
      factoryBuilderIsolation: FACTORY_BUILDER_ISOLATION,
      turnInputSource: "desktop",
      origin: "automation",
      spoofedKey: "evil",
    });
    expect(startTurn).toHaveBeenCalledTimes(1);
    const receivedStartTurn = startTurn.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(receivedStartTurn).toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      reviewFix: true,
      input: [{ type: "text", text: "go" }],
    });
    expect(receivedStartTurn).not.toHaveProperty("federationTarget");
    expect(receivedStartTurn).not.toHaveProperty("boundedStart");
    expect(receivedStartTurn).not.toHaveProperty("factoryBuilderIsolation");
    expect(receivedStartTurn).not.toHaveProperty("turnInputSource");
    expect(receivedStartTurn).not.toHaveProperty("origin");
    expect(receivedStartTurn).not.toHaveProperty("spoofedKey");

    await send(FEDERATION_BACKEND_METHODS.replaceQueuedMessage, {
      backend: "codex",
      threadId: "thread-1",
      queueEntryId: "queue-1",
      input: [{ type: "text", text: "updated" }],
      origin: "automation",
      spoofedKey: "evil",
    });
    expect(replaceQueuedMessage).toHaveBeenCalledTimes(1);
    const receivedReplace = replaceQueuedMessage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(receivedReplace).toEqual({
      backend: "codex",
      threadId: "thread-1",
      queueEntryId: "queue-1",
      input: [{ type: "text", text: "updated" }],
    });

    await send(FEDERATION_BACKEND_METHODS.steerTurn, {
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "steer" }],
      expectedTurnId: "turn-1",
      requestId: "req-1",
      federationTarget: { scope: "remote", instanceId: "other" },
      spoofedKey: "evil",
    });
    expect(steerTurn).toHaveBeenCalledTimes(1);
    const receivedSteer = steerTurn.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(receivedSteer).not.toHaveProperty("federationTarget");
    expect(receivedSteer).not.toHaveProperty("spoofedKey");

    await send(FEDERATION_BACKEND_METHODS.startThread, {
      backend: "codex",
      cwd: "/repo",
      federationTarget: { scope: "remote", instanceId: "other" },
      spoofedKey: "evil",
    });
    expect(startThread).toHaveBeenCalledTimes(1);
    const receivedStartThread = startThread.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(receivedStartThread).toEqual({ backend: "codex", cwd: "/repo" });

    await send(FEDERATION_BACKEND_METHODS.forkThread, {
      backend: "codex",
      sourceThreadId: "thread-1",
      federationTarget: { scope: "remote", instanceId: "other" },
      spoofedKey: "evil",
    });
    expect(forkThread).toHaveBeenCalledTimes(1);
    const receivedFork = forkThread.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(receivedFork).toEqual({ backend: "codex", sourceThreadId: "thread-1" });
  });
});

describe("federation search and archived summary projection policies", () => {
  it("enforces FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY across schema-complete AppServerThreadSummary values", () => {
    const arbSummary = schemaCompleteRecord(APP_SERVER_THREAD_SUMMARY_ARBITRARY, {
      alwaysPopulate: true,
    });
    fc.assert(
      fc.property(arbSummary, (summary) => {
        const result = projectFederationArchivedThreads([summary], {
          backend: summary.source,
          threadIds: [summary.id],
        });
        expect(result.threads).toHaveLength(1);
        const projected = result.threads[0] as Record<string, unknown>;
        for (const [key, policy] of Object.entries(FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY)) {
          if (policy === "forward") {
            expect(projected[key]).toEqual((summary as Record<string, unknown>)[key]);
          } else {
            expect(Object.prototype.hasOwnProperty.call(projected, key)).toBe(false);
          }
        }
      }),
      { numRuns: 40 },
    );
  });

  it("enforces NAVIGATION_SEARCH_RESULT_POLICY and nested directory/agent/PR policies on schema-complete rows", () => {
    const arbSummary = schemaCompleteRecord(NAVIGATION_THREAD_SUMMARY_ARBITRARY, {
      alwaysPopulate: true,
    });
    fc.assert(
      fc.property(arbSummary, (summary) => {
        const compacted = compactNavigationSearchResult(summary, "needle") as Record<string, unknown>;
        for (const [key, policy] of Object.entries(NAVIGATION_SEARCH_RESULT_POLICY)) {
          if (policy === "forward") {
            expect(compacted[key]).toEqual((summary as Record<string, unknown>)[key]);
          } else if (policy === "excerpt") {
            expect(typeof compacted[key]).toBe("string");
          } else if (policy === "strip") {
            expect(Object.prototype.hasOwnProperty.call(compacted, key)).toBe(false);
          }
        }

        const dir = (compacted.linkedDirectories as Array<Record<string, unknown>>)[0]!;
        for (const [key, policy] of Object.entries(NAVIGATION_SEARCH_LINKED_DIRECTORY_POLICY)) {
          if (policy === "forward") {
            expect(dir[key]).toEqual((summary.linkedDirectories[0] as Record<string, unknown>)[key]);
          } else if (policy === "excerpt") {
            expect(typeof dir[key]).toBe("string");
          } else {
            expect(Object.prototype.hasOwnProperty.call(dir, key)).toBe(false);
          }
        }

        const agent = compacted.agent as Record<string, unknown>;
        for (const [key, policy] of Object.entries(NAVIGATION_SEARCH_AGENT_POLICY)) {
          if (policy === "forward" || policy === "excerpt") {
            expect(agent[key]).toEqual((summary.agent as Record<string, unknown>)[key]);
          } else if (policy === "strip") {
            expect(Object.prototype.hasOwnProperty.call(agent, key)).toBe(false);
          }
        }
        expect(agent.instructions).toContain("needle");

        const pr = (compacted.prs as Array<Record<string, unknown>>)[0]!;
        for (const [key, policy] of Object.entries(NAVIGATION_SEARCH_PR_POLICY)) {
          if (policy === "forward") {
            expect(pr[key]).toEqual((summary.prs![0] as Record<string, unknown>)[key]);
          } else if (policy === "excerpt") {
            expect(typeof pr[key]).toBe("string");
          } else {
            expect(Object.prototype.hasOwnProperty.call(pr, key)).toBe(false);
          }
        }

        expect(compacted.inbox).toEqual({ inInbox: summary.inbox.inInbox });
      }),
      { numRuns: 30 },
    );
  });
});

// Compile-time negative proofs: adding an undeclared field to any contract
// fails typecheck on both the policy table and its SchemaArbitrary generator.
type HypotheticalDurableTurnPayload = DurableTurnPayload & {
  hypotheticalTurnFlag?: boolean;
};
const _incompleteDurableTurnPolicy = {
  ...DURABLE_TURN_PAYLOAD_POLICY,
  // @ts-expect-error hypotheticalTurnFlag must be declared on DurableTurnPayload policy
} satisfies Record<keyof HypotheticalDurableTurnPayload, DurableTurnPayloadFieldPolicy>;

type HypotheticalStartTurnRequest = FederationStartTurnRequest & {
  hypotheticalIngressField?: string;
};
const _incompleteStartTurnPolicy = {
  ...FEDERATION_START_TURN_INGRESS_POLICY,
  // @ts-expect-error hypotheticalIngressField must be declared on startTurn ingress policy
} satisfies Record<keyof HypotheticalStartTurnRequest, FederationStartTurnIngressFieldPolicy>;

type HypotheticalArchivedSummary = AppServerThreadSummary & {
  hypotheticalSummaryField?: string;
};
const _incompleteArchivedPolicy = {
  ...FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY,
  // @ts-expect-error hypotheticalSummaryField must be declared on archived summary policy
} satisfies Record<keyof HypotheticalArchivedSummary, FederationArchivedThreadSummaryFieldPolicy>;

type HypotheticalNavigationSummary = NavigationThreadSummary & {
  hypotheticalNavField?: string;
};
const _incompleteSearchPolicy = {
  ...NAVIGATION_SEARCH_RESULT_POLICY,
  // @ts-expect-error hypotheticalNavField must be declared on navigation search policy
} satisfies Record<keyof HypotheticalNavigationSummary, NavigationSearchThreadFieldPolicy>;

// @ts-expect-error hypotheticalTurnFlag must be populated in SchemaArbitrary<T>
const _incompleteDurableTurnArbitrary: SchemaArbitrary<HypotheticalDurableTurnPayload> = {
  ...DURABLE_TURN_PAYLOAD_ARBITRARY,
};

void _incompleteDurableTurnPolicy;
void _incompleteStartTurnPolicy;
void _incompleteArchivedPolicy;
void _incompleteSearchPolicy;
void _incompleteDurableTurnArbitrary;
