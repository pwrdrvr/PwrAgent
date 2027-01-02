import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { detailReadKey, queueReadKey } from "./detail-admission";
import { localEngine, ownerCapabilities } from "./owner-capabilities";
import { recorder } from "@pwragent/shared/app-observability";
import { describeTurnError, terminalTurnError } from "@pwragent/shared/turn-error";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { observeWorkflowCondition } from "../workflows/workflow-evidence";
import type { WorkflowForgeEvent } from "@pwragent/shared/workflow-setup";
import type { ForgeDelivery } from "../workflows/forge-delivery";
import { WorkflowService } from "../workflows/workflow-service";
import { portfolioStorage, readDreamingPortfolios } from "../factory/factory-portfolio";
import { createFactoryStoppedTurns, type FactoryLaunchSelection } from "../factory/factory-stopped-turns";
import { createFactoryLaunchRecovery, type FactoryRecoveryOwnerPorts } from "../factory-launch-recovery";
import { createFactoryRecoveryAdmission, type FactoryThreadHold } from "../factory/factory-recovery-admission";
import { createRecoveryCi } from "../factory-recovery-ci";
import { recoveryWorktree } from "../factory-recovery-owner";
import { createFactoryRecoveryStorage } from "../storage/factory-recovery-storage";
import { getResourceCheckoutService } from "../resource-checkouts/checkout-runtime";
import { allowsForgeRepair, forgeObserverOrder, forgeProviderBlock, readForgeRouting } from "./forge-routing";
import { canonicalizeNavigationPath, navigationPathIdentity } from "@pwragent/shared/directory-navigation";
import {
  applyThreadReactionMutation,
  diffThreadReactionsForRemoteSync,
  type ThreadReactionMutation,
} from "@pwragent/shared/thread-reactions";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import type { AgentMemoryRequest, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import { DesktopDirectoryGitStatus } from "./desktop-directory-git-status";
import { ThreadPullRequestLookup } from "./thread-pull-request-lookup";
import type { ReviewPullRequestLookup } from "./pull-request-review";
import {
  normalizePrLookupDirectoryPaths,
  normalizePullRequestProvider,
  normalizePrSummary,
  mergeLinkedDirectoryPaths,
  stripPrLinkedDirectoryPaths,
  confirmedGithubPrMergeState,
  stabilizeGithubPrMergeState,
  type PrStatusObservations,
  dedupePrsByStatusKey,
  getPrStatusKey,
  prSummariesEqual,
} from "./thread-pull-request-summaries";

import { getOwnerHostServices, rendererSubscribers as subscribersForChannel } from "../owner-host";
import {
  createThreadDependencyStorage,
  createThreadSandboxStorage,
  createThreadSearchStorage,
} from "../storage/desktop-runtime-storage";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { ThreadPendingWakesCache } from "../app-server/thread-pending-wakes-cache";
import type { DesktopAutomaticArchiveRetiredNotice } from "@pwragent/shared/thread-archive-policy";
import { remoteTurnHint, type RemoteTurnSelection } from "./thread-dependency-remote-turns";
import { assertMergeNotHeld, blockingMergeDependencies, resolveMergePullRequest } from "./thread-dependency-merge-hold";
import {
  appendPeerDependents, collectPeerActiveDependencies, compactAgentDependencyResponse, hasPeerNoticeOwners, hintPeerPrerequisiteOwners,
  invalidatePeerActiveDependencies, manageRemoteThreadDependencies, markPeerWaitsOnSettledThreadsDone, notePeerNoticesSent,
  PeerNamedThreads, peerNoticeWaitsToTell, SentPeerNotices, stripContinuationField, untoldThreadsNamedByPeer,
  dependencyTurnSnapshot, readFederationThreadDependenciesRequest, readRemoteDependencyTurn,
} from "./thread-dependencies-federation";
import { detachOwnedThreadDirectory } from "../app-server/thread-directory-detach";
import { ForgeReadService, repositoryFromPr, resolveForgeRepositories } from "../pr-status/forge-read-service";
import { TranscriptWorkflowReads } from "./transcript-workflow";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { GithubPrToolClient } from "../pr-status/github-pr-tool-client";
import { PullRequestArtifactsService } from "../pr-status/pull-request-artifacts-service";
import type {
  ListPullRequestArtifactsRequest,
  ListPullRequestArtifactsResponse,
  PublishReviewArtifactRequest,
  PublishReviewArtifactResponse,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import { ForgePrToolService, type AttachedReviewRead, type ForgePrToolScope } from "../pr-status/forge-pr-tool-service";
import { guardFactoryLaunchCreatePullRequest, guardFactoryLaunchLocalPr, prepareFactoryLaunchCreate } from "../factory-launch-ingress";
import { resolveActiveProfileDir } from "../profile";
import { handbackIdentity, handbackMessage, operatorPublicationPending, publishOperatorPullRequest, type OperatorPublication } from "../factory-operator-publication";
import { isIdleSameWorkspaceUxChild } from "../factory/factory-launch-ux";
import {
  acquireHandbackPublishInFlight,
  completeHandbackPublished,
  endFactoryPublicationHandback,
  factoryHandbackEnrollmentDigest,
  handleFactoryPublicationHandbackAction,
  isThreadEnrolledInPrLate,
  reconcileActivePublicationHandbacks,
  recoverUnreservedPublishingHandback,
  revertHandbackToActive,
  transitionHandbackToPublishing,
} from "../factory/factory-publication-handback";
import type { FactoryLaunchPublicationPorts } from "../factory-launch-publish";
import type { ForgePrToolPreflightResult } from "../agent-tools/pwragent-forge-pr-agent-tools";
import { GitlabPrToolClient } from "../pr-status/gitlab-pr-tool-client";
import type { ForgePrToolArgs, ForgePrToolOperation } from "../pr-status/forge-pr-tool-contract";
import { ForgeReadError, repositoryKey as forgeRepositoryKey, type ForgeReadArgs, type ForgeReadOperation, type ForgeRepository } from "../pr-status/forge-tool-contract";
import { createScopedSshResolver, readForgeRepositoryRemotes, type GitHubRepoRef } from "../pr-status/git-remote";
import { isGitLaunchCircuitOpenError } from "../git-info/git-launch-circuit-breaker";
import {
  factoryRecoveryAssignment,
  factoryRecoveryHold,
  hasFactoryAutomaticWorkflowGrant,
  hasFactoryLaunchGrant,
  isFactoryProjectTracked,
  trackedFactoryPath,
} from "../factory/factory-local-authority";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import { classifyFactoryPeerFailure } from "../factory/factory-federation-placement";
import {
  checkedPeerInventory,
  describeFactoryPeerInventoryError,
  factoryOwnershipPeers,
  holdAbsentMemberBranches,
  isNonOwnedFactoryBranch,
} from "../factory/factory-setup-inventory";
import { readOwnerFactoryCost } from "../factory/factory-cost";
import { factoryFleetMembers } from "@pwragent/owner-core/factory-fleet";
import { factoryProjectDispatchHolds } from "../factory/factory-dispatch-readiness";
import { factorySetupModelCatalog, operatorProjectSetup, type FactorySetupEnvironment, type FactorySetupOrigin } from "../factory/factory-project-setup";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import { defaultInstanceLabel } from "../federation/federation-instance-label";
import { readFactoryDeliveryRemote, readFactoryGitCheckout } from "../factory/factory-branch-evidence";
import { readFactoryContinuationWorktreeHead } from "../factory/factory-continuation-worktree-head";
import { prepareVerifySetup } from "../factory/factory-launch-checks";
import { landFactoryLocalDelivery, localDeliveryGit, readFactoryLocalBaseRef, readLocalDeliveryTargetWarning, verifyFactoryLocalDelivery } from "../factory/factory-local-delivery";
import type {
  FactoryMergeRequest,
  FactoryPullRequestAction,
  FactoryProjectsBatchRequest,
  FactoryQueueSnoozeRequest,
  FactoryQueueUnsnoozeRequest,
} from "@pwragent/shared/factory-proof";
import { readFactoryProjectsBatch } from "../factory/factory-projects-batch";
import { getExistingRuntimeLeaseManager } from "../runtime-lease-manager";
import { mergeFactoryGithubHead, performFactoryPullRequestAction } from "../factory/factory-pull-request-actions";
import { GithubPrFetcher } from "../pr-status/github-pr-fetcher";
import {
  collectFactoryProject,
  FactoryForgeCache,
  rethrowFactoryGitThrottleError,
  searchFactoryRemotePullRequests,
} from "../factory/factory-evidence-collector";
import {
  collectFactoryLocalPrStates,
  createBatchedPrivatePrReviewReader,
  createFactoryActivitySnapshot,
  projectPersistedRemotePinForFactory,
  type FactoryLiveReviewRef,
} from "../factory/factory-local-pr-state";
import type { ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { effectiveFactoryPolicy, createGitDefaultBranchPolicyReader } from "../factory/factory-autopilot-runtime";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import {
  FactoryReviewCoverageRuntime,
  resolveReviewCoverageDecisionPort,
  selectReviewCoverageAnchor,
  summarizePostReviewTurns,
  type FactoryReviewCoverageEvaluationRequest,
  type ReviewCoverageThreadRef,
} from "../factory/factory-review-coverage-runtime";
import { recordOpenAIDecisionsAttemptsUsage } from "../openai-decisions/openai-decisions-runtime";
import {
  createFactoryAutopilotStorage,
  createFactoryPrivatePrReviewStorage,
  createFactoryQueueSnoozeStorage,
  createFactoryReviewCoverageStorage,
  createFactoryThreadContinuationStorage,
  createFactoryWorkflowRunStorage,
} from "../storage/factory-admission-storage";
import {
  createFactoryPostMergeContinuationCoordinator,
  type FactoryPostMergeContinuationCoordinator,
  type ObserveMergedPullRequestInput,
} from "../factory/factory-post-merge-continuation";
import {
  canonicalContinuationPrKey,
  FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP,
  isSemiAutoContinuationPolicyEnabled,
  type FactoryControlThreadContinuationRequest,
  type FactoryControlThreadContinuationResult,
} from "@pwragent/shared/factory-continuation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { defaultThreadGitRunner } from "./thread-git-actions";
import {
  hasHandoffWorkspace,
  normalizeWorktreePathForComparison,
  readCurrentGitBranch,
  resolveExpectedThreadBranch,
  resolveThreadWorkspaceCwd,
} from "./linked-directory-identity";
import {
  createFactoryAutomaticScheduler, type FactoryLaunchOwner, type FactoryLaunchReservation,
} from "../factory-automatic-scheduler";
import { factoryVerifyRecovery, isFactoryVerifyRunning } from "@pwragent/shared/factory-verify-recovery";
import { reserveFactoryLaunchControl } from "../factory/factory-launch-controls";
import { confirmFactoryLaunchCheckout, discoverFactoryLaunchThreads, type LaunchBase } from "../factory/factory-launch-checkout";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  advanceFactoryLocalStep,
  assertFactoryLaunchUnpublished,
  canonicalCheckoutPathKey,
  collectFactoryLocalItems,
  collectFactoryProjectSkills,
  FactoryWorkflowAuthorityChanged,
  indexFactoryOwnershipThreads,
  projectFactoryPeerOwnership,
  normalizeFactoryLocalProjectKey,
  openFactoryLocalPullRequest,
  projectFactoryRepoThreads,
  recordFactoryAutomaticWorkflowFailure,
  resolveFactoryLaunchPlan,
  resolveFactoryOwnershipCheckoutBranches,
  settleFactoryWorkflowRun,
  threadHasOpenPr,
  type FactoryOwnershipThreadSummary,
} from "../factory/factory-local-threads";
import {
  compareFactoryRefineryAssignments,
  evaluateFactoryRefineryAuthority,
  nextFactoryRefineryEpoch,
  planFactoryRefineryHandoffOrder,
  reconcileFactoryRefineryAssignment,
  resolveHighestFactoryRefineryAssignment,
  type FactoryRefineryPeerObservation,
} from "@pwragent/owner-core/factory-refinery";
import {
  matchOwnerProjectsByRepositoryKeys,
  mergeLocalAndPeerFactoryProjects,
  MAX_REPO_KEYS_PER_REQUEST,
  remapPeerLocalItemsForViewer,
  verifyRetryUnavailable,
  stampPeerPrStateForViewer,
} from "../factory/factory-federation-peer";
import {
  collectCanonicalRepositoryKeys,
  isFactoryProjectKey,
  isRemoteFactoryProjectKey,
  mergeViewerAndPeerPrStates,
  normalizeCanonicalRepositoryKey,
  parseRemoteFactoryProjectKey,
} from "@pwragent/shared/factory-federation";
import {
  FACTORY_FEDERATION_V2_CAPABILITY,
  type FactoryFederationHostPolicyEntry,
  type FactoryFederationRepositoryPolicySummary,
  type FactoryPeerPoliciesRequest,
  type FactoryPeerPoliciesResponse,
  type FactoryPeerProjectPolicyStatus,
  type FactoryReadFederationPoliciesRequest,
  type FactoryReadFederationPoliciesResponse,
  type FactoryRefineryAssignment,
  type FactoryRefineryAuthorityDecision,
  type FactorySetPeerAutopilotModeRequest,
  type FactorySetPeerAutopilotModeResponse,
  type FactorySyncRefineryAssignmentRequest,
  type FactorySyncRefineryAssignmentResponse,
  type FactoryViewerSetPeerAutopilotModeRequest,
  type FactoryViewerSetRefineryHostRequest,
  type FactoryViewerSetRefineryHostResponse,
} from "@pwragent/shared/factory-refinery";
import {
  FACTORY_PEER_PROJECTS_LIMIT,
  type FactoryPeerProjectsRequest,
  type FactoryPeerProjectsResponse,
  type FactoryPeerProjectSummary,
} from "@pwragent/shared/factory-projection";
import {
  activeFactoryHandback,
  disposeLocalThread,
  FACTORY_FEDERATION_CAPABILITY,
  FACTORY_PEER_LOCAL_ITEMS_LIMIT,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  factoryHandbackMismatchReason,
  type FactoryAdvanceLocalStepRequestPayload,
  factoryOpenPrAuthority,
  resolveEffectiveProjectWorkflow,
  resolveFactoryProjectAutomation,
  type FactoryAdvanceLocalStepResultPayload,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLaunchUxActionResultPayload,
  type FactoryProjectSetupRequest,
  type FactoryProjectSetupSnapshot,
  type FactoryListProjectSkillsRequestPayload,
  type FactoryLocalItem,
  type FactoryOpenLocalPrRequestPayload,
  type FactoryOpenLocalPrResultPayload,
  type FactoryPeerLocalItemsRequest,
  type FactoryPeerLocalItemsResponse,
  type FactoryProjectSkillsResponse,
  type FactoryPublicationHandbackRequest,
  type FactoryPublicationHandbackResponse,
  type FactoryReadLocalItemsRequest,
  type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { createInventoryRemoteConfigReader } from "../pr-status/git-remote-inventory";
import { prGitSubprocessCaller, type StackCheckoutSource } from "../diagnostics/git-subprocess-diagnostics";
import { getDesktopStackReader, StackReadObservation, stackMemberships, type StackReader, type StackThreadActivity } from "../stacks/stack-reader";
import {
  GithubForgeStackDiscovery,
  onGithubForgeStackRecorded,
  withGithubForgeStack,
  type GithubForgeStack,
} from "../stacks/github-forge-stacks";
import type {
  SetTranscriptForgeReferencesRequest,
  TranscriptForgeReferenceStatuses,
} from "@pwragent/shared/contracts/forge-references";
import { StackOperationsService } from "../stacks/stack-operations-service";
import { StackOperationError } from "@pwragent/owner-core/stacks/stack-coordinator";
import { PrStatusRegistry, type PrStatusRegistryEntry } from "../pr-status/pr-status-registry";
import { assertGithubStackMergeAllowed, stackRepositoryKey, isObservedStackParent } from "../stacks/stack-merge-guard";
import { readGithubStackPublishHead, readGithubStackPublishTarget, type ReadStackPublishTarget } from "../stacks/forge-stack-publish";
import { GitLabStackPublisher } from "../stacks/gitlab-stack-publish";
import type { StackLayer, StackSummary } from "@pwragent/shared/stacks/stack-status";
import { describeStackAutomationBlock, nextStackAdvance, stackDispatchBlock } from "@pwragent/shared/stacks/stack-automation";
import { readLocalHeadPastPrHead } from "../pr-status/local-pr-head";
import { PrChangeIdentityReader } from "../pr-status/pr-change-identity";
import { PrReviewOfferCoordinator, type PrReviewOfferThread } from "../pr-status/pr-review-offer-coordinator";
import {
  ineligiblePrReviewOfferThreads,
  selectPrReviewOfferOwner,
  type PrReviewOfferCandidate,
} from "../pr-status/pr-review-offer-owner";
import { describePrReviewReadiness } from "../pr-status/pr-review-readiness";
import { getThreadReviewService } from "../thread-reviews/thread-review-runtime";
import { reviewContextPullRequests, type ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { ReviewStackHoldObservation } from "../thread-reviews/review-auto-fix";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import {
  openPrBaseHints,
  publishedPrCommitShas,
  type OpenPrBaseHint,
} from "../../shared/pull-request-publication";
import {
  THREAD_PR_WATCH_HISTORY_MAX_LIMIT,
  type ThreadPrAutoFixState,
  type ThreadPrWatchesRequest,
  type ThreadPrWatchesResponse,
} from "@pwragent/shared/contracts/thread-pr-watches";
import { type WatchThreadPullRequestReason } from "@pwragent/shared/contracts/thread-tools";
import {
  DEFAULT_DEPENDENCY_COALESCE_WINDOW_MS,
  isThreadDependencyLocalThreadCondition,
  threadDependencyDeliveryKey,
  type DependencyTurnSnapshot,
  type ManageThreadDependenciesRequest,
  type ManageThreadDependenciesResponse,
  type ThreadDependency,
  type ThreadDependencyCondition,
  type ThreadDependencyMergeBuildObservation,
  type ThreadDependencyPrerequisiteActivity,
} from "@pwragent/shared/contracts/thread-dependencies";
import {
  buildDependencyPrerequisiteNotice,
  type DependencyPrerequisiteNoticeWait,
} from "@pwragent/shared/contracts/thread-system-messages";
import {
  type AppServerThreadTurnMetadata,
  type AppServerNotification,
  type ReadThreadWorktreeLockRequest,
  type ReadThreadWorktreeLockResponse,
  type RemoveLockedThreadWorktreesRequest,
  type RemoveLockedThreadWorktreesResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  type ThreadPendingWakesList,
  type ThreadPendingWakesRequest,
  type ThreadPendingWakesResponse,
} from "@pwragent/shared/contracts/thread-pending-wakes";
import { findRemoteHomeDirectoryIndex } from "@pwragent/shared/federation-project-match";
import { resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";
import {
  compareFactoryProjectPriority,
  type FactoryLocalPullRequestState,
  type FactoryPeerPrStatesRequest,
  type FactoryPeerPrStatesResponse,
  type FactoryProjectOption,
} from "@pwragent/shared/factory-projection";
import {
  buildThreadPendingWakes,
  stopSettledThreadWakes,
  stopThreadPendingWake,
  type ThreadPendingWakeReaders,
  type ThreadPendingWakeStoppers,
} from "../app-server/thread-pending-wakes";
import { getScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import {
  canTellPrerequisiteNow, evaluateCondition, evaluateEndedPr, isPrDependencyCondition, THREAD_DEPENDENCY_ARCHIVED_REASON, THREAD_DEPENDENCY_SETTLED_REASON, ThreadDependencyCoordinator,
  validateDependencyCreate, type DependencyThreadSnapshot, type EndedCiPrerequisites, type ThreadDependencyUnreadablePr,
} from "../app-server/thread-dependency-coordinator";
import { extractDeliveryDependencyIds } from "./thread-dependency-coalescing";
import { authorizeLocalFile, LocalFilePoller, readLocalFile } from "./thread-dependency-local-files";
import { CI_RUN_URL_FORMS, ciApprovalSettled, parseCiRunUrl, readCiRun, readGithubRunGates, ThreadDependencyCiRunPoller, type CiRunUrlOptions } from "../app-server/thread-dependency-ci-runs";
import { approveGithubCiDeployment, CiDeploymentReviewRefusal } from "../thread-todos/ci-deployment-review";
import { FORGE_AGENT_TOOL_GROUP_LABELS, resolveForgeAgentToolAccess } from "@pwragent/shared/contracts/forge-agent-tools";
import type { ReviewThreadTodoCiDeploymentRequest } from "@pwragent/shared/contracts/thread-todos";
import type { ThreadDependencyCiRunObservation } from "@pwragent/shared/contracts/thread-dependencies";
import { MergeBuildReadCache, mergeBuildPollDelay, mergeCommitOf, readMergeBuild, readMergeBuildWorkflowDetails } from "../app-server/thread-dependency-merge-builds";
import {
  getProjectForgeAutomationIndex,
  summarizeProjectHeldWakeup,
  type ProjectForgeAutomationResolution,
} from "../app-server/project-forge-automation-index";
import { getThreadTodoService, listThreadTodoProjectCandidates, readProjectMergeMethodPreference, readThreadTodoPlacement, setThreadTodoMergeOfferGate } from "../thread-todos/thread-todo-runtime";
import type { ThreadTodoService } from "../thread-todos/thread-todo-service";
import {
  buildTerminalPullRequestObservation,
  type PullRequestCardIdentity,
  type TerminalPullRequestLifecycle,
  type TerminalPullRequestObservation,
} from "../thread-todos/terminal-pr-merge-todos";
import { OperatorRequestOwner } from "./thread-dependency-operator-request-owner";
import type { OperatorRequestScope } from "./thread-dependency-operator-requests";
import { archiveCandidateProtectionReason } from "../app-server/thread-archive-sweeper";
import { threadArtifactDirectory } from "../app-server/thread-assets";
import { readFederatedThreadFamilyPricing } from "../app-server/thread-family-pricing";
import { createLocalThreadFamilyPricingReader } from "../app-server/thread-family-pricing-source";
import { conditionalThreadRead } from "../app-server/conditional-thread-read";
import type {
  ReadUsageActivityRequest,
  ReadUsageActivityResponse,
  AnalyzeUsageActivityRequest,
  AnalyzeUsageActivityResponse,
} from "@pwragent/shared/contracts/usage-activity";
import type {
  ReadThreadFamilyPricingRequest,
  ReadThreadFamilyPricingResponse,
} from "@pwragent/shared/thread-family-pricing";
import { summarizeThreadAgentChange } from "@pwragent/shared/navigation-state";
import { type PrActivitySnapshot } from "@pwragent/shared/contracts/pr-activity";
import { isDeepStrictEqual } from "node:util";
import { RemoteNavigationPageBaselines } from "../federation/remote-navigation-page-baselines";
import { sidebarAdmission } from "../federation/sidebar-admission";
import { readRemoteNavigationPageWithinBudget } from "../federation/federation-navigation-query";
import { OneTimeProfileNotice } from "../notices/one-time-profile-notice";
import {
  isSubthreadLaunchpadKey,
  navigationLaunchpadProviderKey,
  projectNavigationLaunchpadProviderSettings,
  type NavigationLaunchpadDefaults,
} from "@pwragent/shared/contracts/navigation";
import type { NavigationAttentionViewReleaseRequest } from "@pwragent/shared/contracts/navigation";
import type {
  MarkNavigationDirectorySeenRequest,
  MarkNavigationDirectorySeenResponse,
} from "@pwragent/shared/contracts/navigation";
import { markLocalNavigationDirectorySeen, removeLocalNavigationDirectory } from "../app-server/navigation-directory-actions";
import type {
  RemoveNavigationDirectoryRequest,
  RemoveNavigationDirectoryResponse,
} from "@pwragent/shared/contracts/navigation";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  OverlayStoreLike,
  PrAutoDispatchCandidateChange,
  PrStatusCacheEntry,
  DesktopOwnerStorage,
} from "../storage/desktop-overlay-store";
import {
  type AgentEvent,
  type CancelThreadPrAutoDispatchRequest,
  type SendThreadPrAutoDispatchNowRequest,
  type SetEligibleThreadsPrAutoDispatchRequest,
  type SetEligibleThreadsPrAutoDispatchResponse,
  type EnsureDirectoryLaunchpadRequest,
  type EnsureDirectoryLaunchpadResponse,
  type ListModelSettingsRecentsRequest,
  type ListModelSettingsRecentsResponse,
  type ListRecentFileReferencesRequest,
  type ListRecentFileReferencesResponse,
  type RecordModelSettingsRecentRequest,
  type PickDirectoryFromDiskResponse,
  type PickFileFromDiskResponse,
  type PickReferenceFromDiskResponse,
  type RenderComposerPdfPreviewRequest,
  type RenderComposerPdfPreviewResponse,
  type RecordRecentFileReferencesRequest,
  type RegisterDirectoryFromDiskRequest,
  type RegisterDirectoryFromDiskResponse,
  type ContinueThreadEnvironmentStartupRequest,
  type ContinueThreadEnvironmentStartupResponse,
  type ListThreadMigrationSourceThreadsRequest,
  type ListThreadMigrationSourceThreadsResponse,
  type ListThreadMigrationSourcesResponse,
  type RetryThreadMigrationRequest,
  type StartThreadMigrationRequest,
  type StartThreadMigrationResponse,
  type ResetDirectoryLaunchpadRequest,
  type ResetDirectoryLaunchpadResponse,
  type UpdateDirectoryLaunchpadRequest,
  type UpdateDirectoryLaunchpadResponse,
} from "@pwragent/shared/contracts/agent";
import {
  type AppServerBackendKind,
  type AppServerTurnInputItem,
  type AppServerBackendScope,
  type AppServerThreadSummary,
  type ArchiveWorktreeRequest,
  type ArchiveWorktreeResponse,
  type ArchiveThreadRequest,
  type ArchiveThreadResponse,
  type AppServerListSkillsRequest,
  type AppServerListSkillsResponse,
  type AppServerListThreadsRequest,
  type AppServerListThreadsResponse,
  type PersistThreadUsageActivityRequest,
  type PersistThreadUsageActivityResponse,
  type AppServerReadThreadRequest,
  type AppServerReadThreadResponse,
  type HandoffThreadWorkspaceRequest,
  type HandoffThreadWorkspaceResponse,
  type MoveThreadToMainCheckoutRequest,
  type MoveThreadToMainCheckoutResponse,
  type RecreateThreadWorktreeRequest,
  type RecreateThreadWorktreeResponse,
  type RenameThreadRequest,
  type RenameThreadResponse,
  type RestoreWorktreeRequest,
  type RestoreWorktreeResponse,
  type ResolveMissingCodexThreadsRequest,
  type ResolveMissingCodexThreadsResponse,
  type RestoreThreadRequest,
  type RestoreThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  type AttachDirectoryToThreadRequest,
  type AttachDirectoryToThreadResponse,
  type DetachDirectoryFromThreadRequest,
  type DetachDirectoryFromThreadResponse,
  type GetNavigationSnapshotRequest,
  type GetGhStatusRequest,
  type GetGlabStatusRequest,
  type GlabStatus,
  type GhStatus,
  type DetachThreadPullRequestRequest,
  type DetachThreadPullRequestResponse,
  type RefreshDirectoryGitStatusesRequest,
  type RefreshDirectoryGitStatusesResponse,
  type RefreshThreadGitWorkingStateRequest,
  type RefreshThreadGitWorkingStateResponse,
  type RefreshOwnedThreadPullRequestsRequest,
  type RefreshThreadPullRequestsRequest,
  type SetPullRequestPollingFocusRequest,
  type SetTranscriptPullRequestsRequest,
  type PullRequestPollingHealthSnapshot,
  type TranscriptPullRequestStatuses,
  buildPullRequestStatusKey,
  type RefreshThreadPullRequestsResponse,
  type MarkThreadSeenRequest,
  type MarkThreadSeenResponse,
  type NavigationDirectoryGitStatus,
  type NavigationQueryPage,
  type NavigationQueryRequest,
  type NavigationQueueProjection,
  type NavigationQueueProjectionRequest,
  type NavigationLaunchpadConfigRequest,
  type NavigationLaunchpadConfigResponse,
  type NavigationLaunchpadDraft,
  type NavigationSelectedDetailRequest,
  type NavigationSelectedDetailResponse,
  type NavigationSnapshot,
  type NavigationThreadSummary,
  type PrSummary,
  type AddRemoteThreadPinRequest,
  type AddRemoteThreadPinResponse,
  type FederationJumpSearchProgress,
  type FederationJumpSearchRequest,
  type FederationJumpSearchResponse,
  type RemoveRemoteThreadPinRequest,
  type HasRemoteThreadPinRequest,
  type RemoveRemoteThreadPinResponse,
  type SetRemoteThreadLocalPinRequest,
  type SetRemoteThreadLocalPinResponse,
  type ReorderDirectoryPinsRequest,
  type ReorderDirectoryPinsResponse,
  type ReorderThreadPinsRequest,
  type ReorderThreadPinsResponse,
  type SetSubthreadsCollapsedRequest,
  type SetSubthreadsCollapsedResponse,
  type SetDirectoryPinRequest,
  type SetDirectoryPinResponse,
  type SetDirectoryThreadsCollapsedRequest,
  type SetDirectoryThreadsCollapsedResponse,
  type SetThreadParentRequest,
  type SetThreadParentResponse,
  type SetThreadAgentRequest,
  type SetThreadTokenMiserRequest,
  type SetThreadMonitorJobSuggestionsRequest,
  type SetThreadMonitorJobSuggestionsResponse,
  type SetThreadJobMonitorCreationRequest,
  type SetThreadJobMonitorCreationResponse,
  type SetThreadTokenMiserResponse,
  type SetThreadAgentResponse,
  type SetThreadPinRequest,
  type SetThreadPinResponse,
  type SetThreadReactionRequest,
  type SetThreadReactionResponse,
  type SetThreadLockRequest,
  type SetThreadCheckoutHibernationRequest,
  type SetThreadCheckoutHibernationResponse,
  type SetThreadLockResponse,
  type AcknowledgeThreadEnvironmentFailureRequest,
  type AcknowledgeThreadEnvironmentFailureResponse,
  type ListPendingThreadSpendAlertsRequest,
  type ListPendingThreadSpendAlertsResponse,
  type AcknowledgeThreadSpendAlertRequest,
  type AcknowledgeThreadSpendAlertResponse,
  type SetNavigationBrowseModeRequest,
  type SetNavigationBrowseModeResponse,
  type SetPinnedGroupCollapsedRequest,
  type SetPinnedGroupCollapsedResponse,
  type RecentThreadLockNotesResponse,
  type ThreadLockNoteRequest,
  type ResolveEditCommitStatesRequest,
  type ResolveEditCommitStatesResponse,
  type ListWorktreeOtherChangesRequest,
  type ListWorktreeOtherChangesResponse,
  type GetWorktreeOtherChangeDiffRequest,
  type GetWorktreeOtherChangeDiffResponse,
  type ListWorktreeUnpublishedCommitsRequest,
  type ListWorktreeUnpublishedCommitsResponse,
  type GetWorktreeUnpublishedCommitDiffRequest,
  type GetWorktreeUnpublishedCommitDiffResponse,
  type ReadWorktreeImageRequest,
  type ReadWorktreeImageResponse,
  type ThreadOverlayState,
  type ThreadPrAutoDispatchPending,
  type UpdateSubthreadOrderRequest,
  type UpdateSubthreadOrderResponse,
} from "@pwragent/shared/contracts/navigation";
import {
  type CheckThreadPullRequestStatusToolArgs,
  type WatchThreadPullRequestToolArgs,
  type WatchThreadPullRequestAutoAttached,
  type WatchThreadPullRequestResult,
  type ThreadPullRequestWatchListResult,
  type ThreadPullRequestAutomationStatus,
  type ThreadForgeAutomationGates,
  type ThreadPullRequestReviewReadiness,
  type ThreadPullRequestWatchEvent,
  type ThreadPullRequestWatchSummary,
  type ThreadPullRequestWatchBaseline,
  type PwrAgentThreadInspectionResponse,
  type PwrAgentThreadInspectionContext,
} from "@pwragent/shared/contracts/thread-tools";
import {
  type ThreadSearchRequest,
  type ThreadSearchResponse,
} from "@pwragent/shared/contracts/thread-search";
import {
  type InspectTokenMiserOutputRequest,
  type InspectTokenMiserOutputResponse,
  type AnalyzeThreadToolHistoryRequest,
  type AnalyzeThreadToolHistoryResponse,
  type SetThreadToolIncidentNoticeRequest,
  type SetThreadToolIncidentNoticeResponse,
} from "@pwragent/shared/contracts/tool-output-incidents";
import { type AutomationThreadSummary } from "@pwragent/shared/contracts/automations";
import {
  type PrAutoDispatchBudgetConfig,
  type PrAutoDispatchBudgetStatus,
} from "@pwragent/shared/contracts/settings";
import { type FederatedThreadRef, type FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  type SetProjectForgeAutomationRequest,
  type SetProjectForgeAutomationResponse,
  type ListProjectHeldWakeupsRequest,
  type ListProjectHeldWakeupsResponse,
  type ResolveProjectHeldWakeupsRequest,
  type ResolveProjectHeldWakeupsResponse,
  type HandsOffMatch,
  type ProjectForgeAutomation,
  buildHandsOffGuidance,
  buildProjectNeverMergeRefusal,
  describeHandsOffMatch,
  findHandsOffMatch,
  buildProjectPrDependencyNotice,
  buildProjectPrWatchRefusal,
  isDefaultProjectForgeAutomation,
  MAX_HANDS_OFF_RULES,
  normalizeHandsOffRules,
  PROJECT_PAUSED_ERROR_CODE,
  projectAllowsAutoFixKind,
  projectAllowsForgePolling,
  projectAllowsPrOffers,
  projectAllowsPrWatches,
  projectMergeBranches,
  projectMergesPullRequest,
  projectNeverMerges,
  projectWatchesMergeBuilds,
  resolveProjectForgeAutomation,
} from "@pwragent/shared/project-forge-automation";
import { type NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import {
  DEFAULT_BACKGROUND_PR_POLLING,
  DEFAULT_PR_AUTO_DISPATCH_ALLOWED,
  DEFAULT_PAUSE_PR_AUTO_DISPATCH_WHEN_BUDGET_EMPTY,
  DEFAULT_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
  DEFAULT_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
} from "@pwragent/shared/contracts/settings";
import {
  DEFAULT_PULL_REQUEST_PROVIDER,
  buildThreadIdentityKey,
  isAppServerBackendKind,
  parseThreadIdentityKey,
  pullRequestAttachmentIntent,
} from "@pwragent/shared/contracts/navigation";
import { buildPrependPinRank } from "@pwragent/shared/thread-pins";
import {
  buildFederatedThreadRef,
  federatedThreadIdentityKey,
  isFederationInstanceId,
  isRemoteFederationTarget,
  type FederationTarget,
} from "@pwragent/shared/contracts/federation";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { isThreadPendingWakeInvalidation } from "@pwragent/shared/contracts/thread-pending-wakes";
import { mergeThreadLinkedDirectories } from "@pwragent/shared/navigation-state";
import { rankInboxThreadKeys } from "@pwragent/shared/inbox";
import { IncompleteNavigationDirectoryInventoryError, readLocalNavigationDirectoryIndex } from "./navigation-directory-index";
import { linkedDirectoryForRegistration, registerDirectoryFromDisk } from "../app-server/directory-registration-service";
import { readWorktreeImage } from "../app-server/worktree-image-reader";
import {
  disposeDesktopBackendRegistry,
  getExistingDesktopBackendRegistry,
  getDesktopBackendRegistry,
} from "../app-server/backend-registry";
import { ArchiveDisplayDemand } from "./archive-display-demand";
import {
  selectStaleWorktreeWorkingStatePaths,
} from "../app-server/thread-working-state-refresh-policy";
import { materializeTranscriptImageUrlsForRenderer } from "../transcript-images";
import { hydrateLaunchpadCodexEnvironmentOptions } from "../app-server/codex-environment-config";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { setLocalDirectoryPin, reorderLocalDirectoryPins, rejectNonUserDirectoryKey } from "./local-directory-pins";
import {
  THREAD_SETTLE_FEDERATION_CAPABILITY,
  readUndoThreadPlacementTokens,
  type UndoThreadPlacementRequest,
  type UndoThreadPlacementResponse,
  type SetThreadSettledRequest,
  type SetThreadSettledResponse,
  type SettleDirectoryUnpinnedRequest,
  type SettleDirectoryUnpinnedResponse,
} from "@pwragent/shared/contracts/thread-settle";
import {
  type SetThreadSnoozeRequest,
  type SetThreadSnoozeResponse,
} from "@pwragent/shared/contracts/thread-snooze";
import { archiveLocalThreadUnlessBusy } from "./thread-archive-refusal";
import { withIsolatedThreadsLifecycleMutations } from "./batch-thread-lifecycle-mutation";
import { latestRequestedTurnId } from "./causal-messaging-context";
import { afterLocalThreadParentChanged, setLocalThreadSettled, setLocalThreadsSettled, settleLocalDirectoryUnpinned } from "./thread-settle-service";
import { setLocalThreadSnooze } from "./thread-snooze-service";
import { undoLocalThreadPlacement } from "./thread-placement-undo";
import { markLocalThreadSeen, markLocalThreadsSeen } from "../app-server/mark-local-thread-seen";
import { createThreadReviewStorage, createThreadTodoStorage, getAppScheduledThreadActionStore, getAppStateMode } from "../storage/desktop-runtime-storage";
import {
  SandboxPrCleanupService,
  formatSandboxCleanupLines,
  summarizeSandboxCleanup,
  type SandboxCleanupReport,
} from "../mcp-connections/sandbox-pr-cleanup";
import { getMcpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import {
  listModelSettingsRecents,
  recordModelSettingsRecent,
} from "../storage/desktop-recents-service";
import {
  listRecentFileReferencePaths,
  recordRecentFileReferencePaths,
} from "../storage/desktop-recents-service";
import {
  PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
  BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL,
  GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL,
  GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL,
  GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL,
  NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
} from "../../shared/ipc";
import { githubPrAccessTargetKey } from "../../shared/github-pr-access";
import {
  type ThreadBackend,
  threadCommands,
  getThreadOwner,
  existingThreadOwner,
} from "../federation/owner-access";
import {
  PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE,
} from "../federation/owner-operations";
import {
  pickRegistryReadThreadRequest,
  pickRemoteReadThreadRequest,
} from "../federation/federation-thread-read";
import {
  assertProjectHeldWakeupResolutions,
  readProjectForgeDirectoryKey,
} from "../app-server/project-forge-automation-requests";
import { getDesktopNavigationQueryStore } from "../app-server/navigation-query-store";
import { searchNavigationOwners } from "../app-server/navigation-jump-search";
import { appendViewerNavigationPins, archivedRemoteThreadPinMounts, attachRemoteThreadsToLocalDirectories, loadViewerNavigationPins, loadViewerWatchedNavigationRows } from "../app-server/navigation-viewer-pins";
import { readNavigationFilterFacts } from "../app-server/navigation-filter-facts";
import { awaitStartupProviderCoverage, isArchivePlanningQuery, isSidebarDisplayQuery, nonLiveNavigationSummaryRevision, loadLocalNavigationQueryIndex, loadLocalNavigationDisplayIndex, loadSidebarNavigationQueryIndex, navigationPullRequestProjection, isExplicitSettledPrRequest, navigationQueryShowsStacks } from "../app-server/navigation-query-source";
import { reconcileWindowsDirectoryAliases } from "../app-server/navigation-windows-directory-aliases";
import { navigationDirectoriesWithActiveDemand, navigationLocalAncestryKnown, navigationSettledThreadResolver, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { createThreadSettlementReader } from "./thread-settlement-placement";
import { updateLocalSubthreadOrder } from "../app-server/subthread-order-actions";
import { getDesktopNavigationDetailService } from "../app-server/navigation-detail-service";
import {
  isFederationPeerUnavailableError,
} from "../federation/federation-peer-unavailable-error";
import { renderComposerPdfPreview } from "../pdf/composer-pdf-preview";
import { getMainLogger } from "../log";
import { buildMessagingBindingsByThreadKey } from "../messaging/messaging-bindings-snapshot";
import { getRbacPolicyService } from "../messaging/rbac-policy-service";
import { getDesktopAutomationService } from "../automations/desktop-automation-service";
import { GitLabPrFetcher } from "../pr-status/gitlab-pr-fetcher";
import { ForgePrFetcher, parseForgePrRefFromUrl as parsePrRefFromUrl, type ForgePrRef } from "../pr-status/forge-pr-fetcher";
import {
  createScheduledPrPrefetchRepoResolver,
  filterStoredDiscoveredPullRequests,
  resolveScheduledPrPrefetchRepos,
  type PrAttachmentDemand,
} from "../pr-status/pr-detection";
import {
  GITHUB_PR_BATCH_SIZE,
  GithubGraphqlPrClient,
  branchRefKey,
} from "../pr-status/github-graphql-client";
import type { BranchRef } from "../pr-status/github-graphql-client";
import { primaryCheckoutKey, readStoredPrimaryThreadRepository, resolvePrimaryThreadRepoKey, resolvePullRequestDirectoryPath } from "../pr-status/primary-thread-repository";
import { PrPollingScheduler } from "../pr-status/pr-polling-scheduler";
import { TranscriptPrSubscriptions } from "../pr-status/transcript-pr-subscriptions";
import { TranscriptForgeReferences } from "../pr-status/transcript-forge-references";
import { createForgeReferenceFetchers } from "../pr-status/forge-reference-fetchers";
import { NAVIGATION_STACK_MEMBERSHIP_UPDATED_METHOD } from "@pwragent/shared/navigation-query-events";
import { PrThreadIndex } from "../pr-status/pr-thread-index";
import type { PrPollTarget } from "../pr-status/pr-polling-scheduler";
import { PrPollingFocusTracker } from "../pr-status/pr-polling-focus";
import {
  PrAutoDispatchCoordinator,
  getPrAutoDispatchEventKinds,
  isPrAutoDispatchTurnedOn,
  pullRequestMatchesRepositoryKey,
  type MergeConflictDispatch,
  type ThreadPrAutoDispatchPreferenceChange,
} from "../pr-status/pr-auto-dispatch";
import {
  PrActivityJournal,
  describePrCheck,
  describePrRepairOutcome,
  prCheckTone,
  prRepairDecisionTone,
} from "../pr-status/pr-activity";
import { PullRequestRepositoryAliases } from "../pr-status/pr-repository-aliases";
import { forgeHostBucketKey } from "@pwragent/shared/forge-hosts";
import { getForgeHostRegistry } from "../pr-status/forge-host-registry";
import {
  ForgeHostTokenBuckets,
  PR_STATUS_TOKEN_BUCKET_CAPACITY,
  PR_STATUS_TOKEN_BUCKET_REFILL_PER_MINUTE,
} from "../pr-status/pr-status-token-bucket";
import {
  buildPullRequestReferenceUrl,
  isSameNumberInAnotherRepository,
  parsePullRequestReferenceUrl,
  type PullRequestReferenceIdentity,
} from "../pr-status/forge-reference";
import { logPrAutoDispatchOutcome } from "../pr-status/pr-auto-dispatch-log";
import { PR_METADATA_PRIORITY, type PrMetadataDemand } from "../pr-status/pr-metadata-process";
import {
  PrStatusWatchCoordinator,
  getPrStatusWatchOutcome,
} from "../pr-status/pr-status-watch";
import { isTerminalPullRequest, mergeCommitShas } from "../pr-status/pr-derivations";
import {
  computePrStatusTransition,
  isBaseOnlyTransition,
  summarizePrStatusTransition,
} from "../pr-status/pr-transitions";
import type { PrStatusTransition } from "../pr-status/pr-transitions";
import type { ThreadPullRequestMergeResult } from "../pr-status/thread-pull-request-merge";
import { setPullRequestBaseLookup } from "../pr-status/pull-request-base-lookup";
import { setSharedGitLabPrFetcher } from "../pr-status/forge-thread-pull-request-merge";
import { selectDiscoveryDueThreadKeys, selectRecentPrDiscoveryThreads } from "../pr-status/pr-discovery";

/** Listener registered via `onPrStatusTransition`. */
type PrStatusTransitionListener = (transition: PrStatusTransition) => void;
import {
  getDesktopConfigStore,
  getExistingDesktopConfigStore,
  getDesktopSettingsService,
} from "../settings/desktop-settings-singleton";
import { resolvePrAutomationConfig } from "../settings/config-store/config-domains";
import { resolveScratchProjectsRoots } from "../app-server/scratch-projects";
import { ThreadMigrationService } from "../app-server/thread-migration-service";
import { ProviderTranscriptThreadSearchAdapter, registryTranscriptReader } from "../thread-search/thread-search-provider-adapters";
import { ThreadSearchService } from "../thread-search/thread-search-service";
import { bundledSkillRootAliases } from "../agent-tools/bundled-skill-root";
import {
  shapeReadThreadFileDiffsForRenderer,
} from "../app-server/thread-file-diff-cache";

/** The note in a recent-lock-note request; the renderer's payload is untrusted. */
export { prSummariesEqual } from "./thread-pull-request-summaries";

function readThreadLockNoteRequest(request: ThreadLockNoteRequest | undefined): string {
  return typeof request?.note === "string" ? request.note : "";
}

let nextTransientNavigationConsumer = 0;

const isDevelopment = process.env.NODE_ENV !== "production";
const PR_STATUS_WATCH_CURRENT_OUTCOME_MAX_AGE_MS = 30_000;
/**
 * GitHub can take this long to show a queued re-run, so a status read this
 * soon after `rerun_failed_ci_jobs` may still be the attempt it replaced.
 */
const RERUN_SETTLE_MS = 20_000;
/**
 * How long Continue After readability checks share one poller target list:
 * long enough to cover a sweep over every wait, short enough that a target
 * change it misses is seen at the wait's next evaluation.
 */
const DEPENDENCY_POLL_SNAPSHOT_MAX_AGE_MS = 2_000;
/** A recorded re-run older than this no longer explains a cached outcome. */
const RERUN_RECORD_MAX_AGE_MS = 24 * 60 * 60_000;
/** How long a merge/close wake waits for sandbox cleanup to report. */
const SANDBOX_CLEANUP_WAKE_WAIT_MS = 30_000;
/** A merge seen later than this after it happened arms no merge build watch. */
const MERGE_BUILD_ARM_MAX_AGE_MS = 6 * 60 * 60_000;
/** How long a by-URL resolve the forge could not answer waits before asking again. */
const PR_REFERENCE_RETRY_MS = 10 * 60_000;

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
// PR discovery (Layer B): a slow branch-lookup rotation across ALL open threads
// to catch newly opened PRs on projects the operator is not looking at. Tick
// often, but sweep each thread rarely and only a few per tick, so discovery
// never drains the shared PR token bucket away from the fast status poller.
const PR_DISCOVERY_TICK_INTERVAL_MS = 60_000;
const PR_DISCOVERY_CADENCE_MS = 5 * 60_000;
const PR_DISCOVERY_MAX_PER_TICK = 3;
type AppServerOverlayStoreLike = OverlayStoreLike &
  Pick<
    DesktopOwnerStorage,
    | "readDetachedThreadPullRequests"
    | "readThreadPullRequestUrls"
    | "initializeNavigationUnreadBaseline"
    | "readDirectoryGitStatusCache"
    | "writeDirectoryGitStatusCacheEntry"
    | "readThreadGitWorkingStateCache"
    | "writeThreadGitWorkingStateCacheEntry"
    | "addRemoteThreadPin"
    | "readRemoteThreadPin"
    | "takeRemoteThreadPin"
    | "restoreRemoteThreadPin"
    | "hasRemoteThreadPin"
    | "listPinnedThreadOverlayRanks"
    | "removeRemoteThreadPin"
    | "removeRemoteThreadPins"
    | "setRemoteThreadLocalPin"
    | "listRemoteThreadPins"
    | "updateRemoteThreadPinSnapshots"
    | "setThreadToolIncidentNotice"
    | "listPendingThreadSpendAlerts"
    | "acknowledgeThreadSpendAlert"
    | "acknowledgeThreadEnvironmentFailure"
  >;

type ThreadPrAttachment = {
  backend: AppServerBackendKind;
  primaryRepoKey?: string;
  workspace?: Pick<NavigationThreadSummary, "linkedDirectories" | "gitOriginUrl">;
  prs: PrSummary[];
};

type ThreadPrRefreshContext = {
  backend: AppServerBackendKind;
  threadId: string;
  branch: string;
  directoryPaths: string[];
  branchScoped: boolean;
};

const appServerLog = getMainLogger("pwragent:app-server");

/**
 * Forge Automation is owner-local and per Directories project. A remote
 * window's request belongs to the peer that owns the project, which v1 does
 * not reach.
 */
/**
 * The peer that owns the project a Forge Automation request names, or
 * undefined when this instance owns it. A peer that does not advertise
 * `project_forge_automation`, or grants no `turn_control`, is refused here
 * rather than asked.
 */
function remoteProjectForgeOwner(request: {
  federationTarget?: FederationTarget;
}): ThreadBackend | undefined {
  const target = request?.federationTarget;
  if (!target || !isRemoteFederationTarget(target)) return undefined;
  const runtime = getThreadOwner();
  if (!runtime.remoteTargetSupportsCapability(target, "project_forge_automation")) {
    throw new Error(PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE);
  }
  if (!runtime.remoteTargetSupportsCapability(target, "turn_control")) {
    throw new Error("The owning instance does not allow this machine to control its turns.");
  }
  return runtime.remoteBackend(target);
}

/**
 * The peer that owns a thread or project being settled. An owner that does
 * not advertise Settle, or grants this machine no `thread_navigation`, is
 * refused here rather than asked.
 */
function remoteSettleOwner(target: FederationRemoteTarget): ThreadBackend {
  const runtime = getThreadOwner();
  if (!runtime.remoteTargetSupportsCapability(target, THREAD_SETTLE_FEDERATION_CAPABILITY)) {
    throw new Error("The owning instance does not support Settle. Update PwrAgent there to settle its threads.");
  }
  if (!runtime.remoteTargetSupportsCapability(target, "thread_navigation")) {
    throw new Error("The owning instance does not allow this machine to change its sidebar.");
  }
  return runtime.remoteBackend(target);
}

/**
 * `preferredBackendFallback` for an ensure response, given the provider the
 * thread's owner resolved its defaults to. Ensure resolves `preferredBackend`
 * to itself whenever the owner can start it, so any other answer is the
 * owner's fallback.
 */
function preferredBackendFallback(
  preferredBackend: AppServerBackendKind | undefined,
  ownerBackend: AppServerBackendKind | undefined,
): Pick<EnsureDirectoryLaunchpadResponse, "preferredBackendFallback"> {
  return preferredBackend && ownerBackend && ownerBackend !== preferredBackend
    ? { preferredBackendFallback: ownerBackend }
    : {};
}

function hasViewerUnsentDraftContent(draft: NavigationLaunchpadDraft): boolean {
  return (
    draft.prompt.trim().length > 0
    || (draft.imageAttachments?.length ?? 0) > 0
    || (draft.fileAttachments?.length ?? 0) > 0
    || draft.agent !== undefined
    || draft.agentPresetId !== undefined
  );
}

/**
 * Reconcile a viewer's peer launchpad draft against the owning instance's
 * canonical sticky launchpad state.
 *
 * The viewer stores only its local unsent draft text/attachments and
 * in-progress composer edits; sticky launchpad settings belong to the owning
 * instance. Untouched viewer drafts always adopt the owner's sticky settings
 * (provider, model, access, workspace mode, base branch, environment, and
 * per-provider defaults). A viewer draft with unsent text keeps its local
 * choices, while an empty viewer draft whose owner's sticky state changed
 * since it last synced refreshes to the owner's newer sticky state.
 */
async function resolveRemoteLaunchpadSettings(params: {
  directoryKey: string;
  directoryKind: EnsureDirectoryLaunchpadRequest["directoryKind"];
  directoryPath: string | undefined;
  localResponse: EnsureDirectoryLaunchpadResponse;
  ownerResponse: EnsureDirectoryLaunchpadResponse;
  ownerGitStatus: NavigationDirectoryGitStatus | null | undefined;
  preferredBackend: AppServerBackendKind | undefined;
  /** Seeds or refreshes the viewer's stored peer draft under an atomic guard. */
  updateDraftSettings: (
    patch: Partial<NavigationLaunchpadDraft>,
    ownerProviderSettings: NavigationLaunchpadDefaults["providerSettings"],
    options: {
      clearSettingsTouched?: boolean;
      onlyIf: (current: NavigationLaunchpadDraft) => boolean;
    },
  ) => Promise<NavigationLaunchpadDraft>;
}): Promise<{ response: EnsureDirectoryLaunchpadResponse; ownerSettingsKey: string }> {
  const { localResponse, ownerResponse, ownerGitStatus } = params;
  const ownerLaunchpad = projectNavigationLaunchpadProviderSettings(ownerResponse.launchpad);
  const ownerDefaults = projectNavigationLaunchpadProviderSettings(ownerResponse.defaults);
  const isSubthread = isSubthreadLaunchpadKey(params.directoryKey);
  const useDirectorySticky =
    !isSubthread
    && ownerLaunchpad.settingsTouchedAt !== undefined
    && (params.preferredBackend === undefined || ownerLaunchpad.backend === ownerDefaults.backend);
  const providerSource = useDirectorySticky ? ownerLaunchpad : ownerDefaults;
  const ownerBackend = providerSource.backend;
  const ownerProviderSettings = {
    ...(ownerDefaults.providerSettings ?? {}),
    ...(useDirectorySticky ? (ownerLaunchpad.providerSettings ?? {}) : {}),
  };
  const codexModelProviderId = ownerBackend === "codex" ? providerSource.codexModelProviderId : undefined;
  const codexSkillProfileId = ownerBackend === "codex" ? providerSource.codexSkillProfileId : undefined;
  const isDirectory = params.directoryKind === "directory" && Boolean(params.directoryPath);
  const ownerWorkMode = isDirectory
    ? (providerSource.workMode ?? ownerLaunchpad.workMode ?? ownerDefaults.workMode ?? "local")
    : "local";
  const localDraft = localResponse.launchpad;
  const hasUnsentContent = hasViewerUnsentDraftContent(localDraft);
  const ownerBranchName = isDirectory
    ? reconcileRemoteLaunchpadBranch(ownerLaunchpad.branchName, ownerGitStatus)
    : undefined;
  const ownerEnvironmentId = ownerLaunchpad.codexEnvironmentId;
  const ownerEnvironmentTarget = ownerEnvironmentId !== undefined
    ? (ownerLaunchpad.codexEnvironmentExecutionTarget ?? "local")
    : undefined;
  const ownerEnvironmentActionId = ownerEnvironmentId !== undefined
    ? ownerLaunchpad.codexEnvironmentActionId
    : undefined;
  const ownerStickySettings: Partial<NavigationLaunchpadDraft> = {
    backend: ownerBackend,
    codexModelProviderId,
    codexSkillProfileId,
    executionMode: providerSource.executionMode,
    model: providerSource.model,
    reasoningEffort: providerSource.reasoningEffort,
    serviceTier: providerSource.serviceTier,
    fastMode: providerSource.fastMode,
    acpRuntime: providerSource.acpRuntime,
    workMode: ownerWorkMode,
    branchName: ownerBranchName,
    codexEnvironmentId: ownerEnvironmentId,
    codexEnvironmentExecutionTarget: ownerEnvironmentTarget,
    codexEnvironmentActionId: ownerEnvironmentActionId,
    prAutoDispatchEnabled: ownerLaunchpad.prAutoDispatchEnabled,
    tokenMiserEnabled: ownerLaunchpad.tokenMiserEnabled,
    mcpConnectionIds: ownerLaunchpad.mcpConnectionIds,
    mcpConnectionIdsFromDefaults: ownerLaunchpad.mcpConnectionIdsFromDefaults,
    mcpProviderServersEnabled: ownerLaunchpad.mcpProviderServersEnabled,
  };
  const canonicalProviderSettings = Object.fromEntries(
    Object.keys(ownerProviderSettings)
      .sort()
      .map((provider) => [provider, ownerProviderSettings[provider]]),
  );
  const ownerSettingsKey = JSON.stringify({
    ...ownerStickySettings,
    providerSettings: canonicalProviderSettings,
  });
  const stickyPatch: Partial<NavigationLaunchpadDraft> = {
    ...ownerStickySettings,
  };
  if (hasUnsentContent) {
    delete stickyPatch.branchName;
  }

  const isUntouched = localDraft.settingsTouchedAt === undefined;
  const ownerMovedForwardOnEmptyDraft =
    !isUntouched
    && !hasUnsentContent
    && localDraft.syncedOwnerSettingsKey !== undefined
    && localDraft.syncedOwnerSettingsKey !== ownerSettingsKey;
  if (!isUntouched && !ownerMovedForwardOnEmptyDraft) {
    return { response: localResponse, ownerSettingsKey };
  }

  const activeProvider = navigationLaunchpadProviderKey({
    backend: ownerBackend,
    model: stickyPatch.model,
    codexModelProviderId,
  });
  const inactive = (settings: NavigationLaunchpadDefaults["providerSettings"]) =>
    Object.fromEntries(Object.entries(settings ?? {}).filter(([provider]) => provider !== activeProvider));
  const hasOwnerProviders = Object.keys(ownerProviderSettings).length > 0;
  const providerSettingsChanged =
    !isDeepStrictEqual(inactive(ownerProviderSettings), inactive(localDraft.providerSettings));
  const fieldsChanged = Object.entries(stickyPatch).some(([key, value]) => {
    const currentValue = key === "workMode"
      ? (localDraft.workMode ?? "local")
      : localDraft[key as keyof NavigationLaunchpadDraft];
    return !isDeepStrictEqual(currentValue, value);
  });
  if (!ownerMovedForwardOnEmptyDraft && !providerSettingsChanged && !fieldsChanged) {
    return { response: localResponse, ownerSettingsKey };
  }

  const patch: Partial<NavigationLaunchpadDraft> = {
    ...stickyPatch,
    syncedOwnerSettingsKey: ownerSettingsKey,
  };
  const previousSyncedKey = localDraft.syncedOwnerSettingsKey;
  const updated = await params.updateDraftSettings(
    patch,
    hasOwnerProviders || Object.keys(localDraft.providerSettings ?? {}).length > 0
      ? ownerProviderSettings
      : undefined,
    {
      clearSettingsTouched: ownerMovedForwardOnEmptyDraft,
      onlyIf: ownerMovedForwardOnEmptyDraft
        ? (current) =>
            !hasViewerUnsentDraftContent(current)
            && current.syncedOwnerSettingsKey === previousSyncedKey
        : (current) => current.settingsTouchedAt === undefined,
    },
  );
  return {
    response: {
      ...localResponse,
      launchpad: updated,
    },
    ownerSettingsKey,
  };
}

/**
 * Classify combined reference-picker paths as files or directories via
 * `fs.stat`. Unreadable paths (and exotic kinds like sockets) are
 * skipped — the renderer only knows how to route these two kinds.
 */
function classifyReferencePaths(
  paths: string[],
): { path: string; kind: "file" | "directory" }[] {
  const entries: { path: string; kind: "file" | "directory" }[] = [];
  for (const candidate of paths) {
    try {
      const stats = fs.statSync(candidate);
      if (stats.isDirectory()) {
        entries.push({ path: candidate, kind: "directory" });
      } else if (stats.isFile()) {
        entries.push({ path: candidate, kind: "file" });
      }
    } catch {
      // Skip unreadable paths.
    }
  }
  return entries;
}

const PDF_MAGIC = Buffer.from("%PDF-");
const MAX_PDF_REFERENCE_PATHS = 20;
const MAX_COMPOSER_PDF_PREVIEW_FILE_BYTES = 64 * 1024 * 1024;

export function inspectPdfReferencePaths(paths: string[]): {
  filePaths: string[];
  pdfPaths: string[];
} {
  const filePaths: string[] = [];
  const pdfPaths: string[] = [];
  const candidates = [...new Set(paths.filter((candidate) => candidate.trim()))]
    .slice(0, MAX_PDF_REFERENCE_PATHS);
  for (const candidate of candidates) {
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(candidate, "r");
      if (!fs.fstatSync(descriptor).isFile()) {
        continue;
      }
      filePaths.push(candidate);
      const header = Buffer.alloc(PDF_MAGIC.byteLength);
      const bytesRead = fs.readSync(descriptor, header, 0, header.byteLength, 0);
      if (bytesRead === PDF_MAGIC.byteLength && header.equals(PDF_MAGIC)) {
        pdfPaths.push(candidate);
      }
    } catch {
      // The path may have been removed or be an unreadable non-file.
    } finally {
      if (descriptor !== undefined) {
        fs.closeSync(descriptor);
      }
    }
  }
  return { filePaths, pdfPaths };
}

/**
 * Read one explicitly referenced PDF from a stable descriptor. The preview
 * endpoint rechecks the magic bytes itself so a path swapped after Composer's
 * earlier inspection cannot become an arbitrary local-file renderer.
 */
function readComposerPdfPreviewFile(filePath: string): {
  data: Buffer;
  fileIdentity: string;
} {
  const candidate = filePath.trim();
  if (!candidate || !path.isAbsolute(candidate)) {
    throw new Error("Select a local PDF before opening its preview.");
  }

  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(candidate, "r");
    const before = fs.fstatSync(descriptor);
    if (!before.isFile()) {
      throw new Error("The selected PDF is no longer a regular file.");
    }
    if (before.size > MAX_COMPOSER_PDF_PREVIEW_FILE_BYTES) {
      throw new Error("This PDF is too large to preview locally.");
    }

    const header = Buffer.alloc(PDF_MAGIC.byteLength);
    const bytesRead = fs.readSync(descriptor, header, 0, header.byteLength, 0);
    if (bytesRead !== PDF_MAGIC.byteLength || !header.equals(PDF_MAGIC)) {
      throw new Error("The selected file is no longer a PDF.");
    }

    // The header read uses an explicit position, leaving the descriptor at
    // offset zero. Reading through that descriptor avoids a path-level
    // time-of-check/time-of-use gap while pdfjs consumes the document.
    const data = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor);
    const fileIdentity = composerPdfPreviewFileIdentity(before);
    if (
      data.byteLength !== after.size
      || fileIdentity !== composerPdfPreviewFileIdentity(after)
    ) {
      throw new Error("The selected PDF changed while its preview was loading.");
    }
    return { data, fileIdentity };
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("The selected PDF could not be read.", { cause: error });
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }
}

function composerPdfPreviewFileIdentity(stats: {
  ctimeMs: number;
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
}): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(":");
}

export async function renderExplicitComposerPdfPreview(
  request: RenderComposerPdfPreviewRequest,
): Promise<RenderComposerPdfPreviewResponse> {
  const file = readComposerPdfPreviewFile(request.path);
  if (request.knownFileIdentity === file.fileIdentity) {
    return { fileIdentity: file.fileIdentity, unchanged: true };
  }

  return {
    ...(await renderComposerPdfPreview({ data: file.data })),
    fileIdentity: file.fileIdentity,
    unchanged: false,
  };
}

/**
 * Service-boundary validation for remote-pin refs. The sqlite key is
 * (instanceId, backend, threadId); a malformed ref from a buggy caller
 * would persist a row that dims forever with no owner to resolve it, so
 * reject anything that is not a well-formed remote target with a known
 * backend before it reaches the store. Returns the validated instance id.
 */
function validateRemoteThreadPinRef(ref: FederatedThreadRef): string {
  if (
    !isRemoteFederationTarget(ref.target)
    || !isFederationInstanceId(ref.target.instanceId)
  ) {
    throw new Error("Remote thread pins require a valid remote federation target.");
  }
  if (!isAppServerBackendKind(ref.backend)) {
    throw new Error("Remote thread pins require a known backend kind.");
  }
  return ref.target.instanceId;
}

function logDebug(event: string, payload: Record<string, unknown>): void {
  if (!isDevelopment) {
    return;
  }

  appServerLog.debug(event, payload);
}

function isFederationMethodNotFoundError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === "object"
    && "code" in error
    && error.code === "method_not_found",
  );
}

async function hydrateRetainedThreadOverlayData(
  overlayStore: OverlayStoreLike,
  threads: AppServerThreadSummary[],
): Promise<AppServerThreadSummary[]> {
  if (threads.length === 0) {
    return threads;
  }

  const threadIdsByBackend = new Map<AppServerBackendKind, Set<string>>();
  for (const thread of threads) {
    const threadIds = threadIdsByBackend.get(thread.source) ?? new Set<string>();
    threadIds.add(thread.id);
    threadIdsByBackend.set(thread.source, threadIds);
  }

  const overlayEntries: Array<
    readonly [AppServerBackendKind, Record<string, ThreadOverlayState | undefined>]
  > = await Promise.all(
    [...threadIdsByBackend.entries()].map(
      async ([backend, threadIds]): Promise<
        readonly [
          AppServerBackendKind,
          Record<string, ThreadOverlayState | undefined>,
        ]
      > => [
        backend,
        // Listing metadata only: retention reads no transcript field.
        overlayStore.getThreadListingOverlayStates
          ? await overlayStore.getThreadListingOverlayStates({
              backend,
              threadIds: [...threadIds],
              withPrAutoDispatchPending: true,
            })
          : await overlayStore.getThreadOverlayStates({
              backend,
              threadIds: [...threadIds],
            }),
      ],
    ),
  );
  const overlaysByBackend = new Map(overlayEntries);

  return threads.map((thread) => {
    const overlay = overlaysByBackend.get(thread.source)?.[thread.id];
    if (!overlay) return thread;
    return {
      ...thread,
      ...(overlay.worktreeSnapshots?.length ? { worktreeSnapshots: overlay.worktreeSnapshots } : {}),
      archiveRetentionStartedAt: overlay.archiveRetentionStartedAt,
      archiveRetentionProtectedReason: archiveCandidateProtectionReason({ thread, overlay }),
    };
  });
}

function buildAutomationSummariesByThreadKey():
  | Record<string, AutomationThreadSummary | undefined>
  | undefined {
  try {
    return getDesktopAutomationService().buildThreadSummaries();
  } catch (error) {
    appServerLog.warn("automation store unavailable for navigation snapshot", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function directoryStatusesEqual(
  left: NavigationSnapshot["directories"],
  right: NavigationSnapshot["directories"],
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((directory, index) => {
    const candidate = right[index];
    if (!candidate || directory.key !== candidate.key) {
      return false;
    }

    const leftStatus = directory.gitStatus;
    const rightStatus = candidate.gitStatus;
    const leftCodexEnvironmentOptions =
      directory.launchpad?.codexEnvironmentOptions ?? null;
    const rightCodexEnvironmentOptions =
      candidate.launchpad?.codexEnvironmentOptions ?? null;
    return (
      JSON.stringify(leftStatus ?? null) === JSON.stringify(rightStatus ?? null) &&
      JSON.stringify(leftCodexEnvironmentOptions) ===
        JSON.stringify(rightCodexEnvironmentOptions)
    );
  });
}

async function hydrateDirectoryLaunchpads(
  directories: NavigationSnapshot["directories"],
): Promise<NavigationSnapshot["directories"]> {
  return await Promise.all(
    directories.map(async (directory) => {
      if (!directory.launchpad) {
        return directory;
      }

      try {
        return {
          ...directory,
          launchpad: await hydrateLaunchpadCodexEnvironmentOptions(
            directory.launchpad,
          ),
        };
      } catch (error) {
        logDebug("getNavigationSnapshot:launchpad-environments-failed", {
          directoryKey: directory.key,
          error: error instanceof Error ? error.message : String(error),
        });
        return directory;
      }
    }),
  );
}

function getNavigationSnapshotRequestKey(
  request: GetNavigationSnapshotRequest,
): string {
  return JSON.stringify({
    backend: request.backend ?? "all",
    federationTarget: request.federationTarget ?? { scope: "local" },
    filter: request.filter ?? "",
    forceRefresh: request.forceRefresh === true,
  });
}

function getRemoteNavigationSnapshotCacheKey(
  request: GetNavigationSnapshotRequest & {
    federationTarget: { scope: "remote"; instanceId: string };
  },
): string {
  // forceRefresh is a renderer scheduling hint. The remote RPC
  // reads the same owner snapshot either way, so every variant shares one
  // last-known fallback during a disconnect.
  return JSON.stringify({
    backend: request.backend ?? "all",
    federationTarget: request.federationTarget,
    filter: request.filter ?? "",
  });
}

function reconcileRemoteLaunchpadBranch(
  branchName: string | undefined,
  gitStatus: NavigationDirectoryGitStatus | null | undefined,
): string | undefined {
  const branchNames = new Set([
    ...(gitStatus?.branches ?? []),
    ...(gitStatus?.branchDetails ?? []).map((branch) => branch.name),
    ...(gitStatus?.baseBranches ?? []),
    ...(gitStatus?.baseBranchDetails ?? []).map((branch) => branch.name),
  ]);
  if (!branchName) {
    return gitStatus?.currentBranch;
  }
  if (branchNames.size === 0) {
    return gitStatus?.currentBranch ?? branchName;
  }
  if (branchNames.has(branchName)) {
    return branchName;
  }
  return gitStatus?.currentBranch;
}

function normalizePrStatusWatchEvents(
  events: ThreadPullRequestWatchEvent[] | undefined,
): ThreadPullRequestWatchEvent[] | undefined {
  if (events === undefined) return ["success", "failure"];
  const normalized = [...new Set(events)];
  if (
    normalized.length === 0
    || normalized.some((event) => !PR_STATUS_WATCH_EVENTS.has(event))
  ) {
    return undefined;
  }
  return normalized;
}

const PR_STATUS_WATCH_EVENTS: ReadonlySet<string> = new Set([
  "success",
  "failure",
  "merged",
  "closed",
]);

function parseRepositoryKey(
  repositoryKey: string | undefined,
): { provider: string; org: string; repo: string } | undefined {
  const trimmed = repositoryKey?.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length < 3) return undefined;
  return {
    provider: parts[0]!,
    org: parts.slice(1, -1).join("/"),
    repo: parts[parts.length - 1]!,
  };
}

function describePrWatchAutoAttach(params: {
  autoAttached: WatchThreadPullRequestAutoAttached;
  watchIds: readonly string[];
}): string {
  const ref = `${params.autoAttached.provider}/${params.autoAttached.org}/${params.autoAttached.repo}#${params.autoAttached.prNumber}`;
  const cancelHint = params.watchIds.length === 1
    ? `cancel the watch with watch_thread_pull_request (action "cancel", watchId "${params.watchIds[0]}"), `
    : params.watchIds.length > 1
      ? `cancel the watches with watch_thread_pull_request (action "cancel" for watchId ${params.watchIds.map((id) => `"${id}"`).join(" and ")}), `
      : "";
  return `PR #${params.autoAttached.prNumber} was not attached to this thread, so PwrAgent found and attached ${ref} (${params.autoAttached.prUrl}) before continuing. If that is the wrong PR, ${cancelHint}detach it with detach_thread_pull_request, and try again with the full PR URL.`;
}

/** One or two plain sentences on what will wake the thread, for the agent. */
function describePrWatchArming(params: {
  prNumber: number;
  headSha: string;
  ciEvents: ThreadPullRequestWatchEvent[];
  watch?: ThreadPullRequestWatchSummary;
  watchExisted: boolean;
  terminalWatch?: ThreadPullRequestWatchSummary;
  terminalWatchExisted: boolean;
  knownOutcome?: ThreadPullRequestWatchEvent;
  knownAgeMs?: number;
  /** The checkout's head, past the cached head the watch was armed at. */
  pushedHeadSha?: string;
  /** Who reads it: an agent learns the tool argument that waits anyway. */
  audience: "agent" | "operator";
}): string {
  const head = params.headSha.slice(0, 7);
  const sentences: string[] = [];
  if (params.watch) {
    const baseline = params.watch.baseline;
    const runAttempt = params.watch.runAttempt ?? baseline?.runAttempt;
    const attempt = runAttempt !== undefined
      ? ` (attempt ${runAttempt})`
      : "";
    sentences.push(
      `${params.watchExisted ? "Already watching" : "Watching"} PR #${params.prNumber} at ${head} for the next ${
        params.watch.notifyOn.join(" or ")
      }${attempt}.`,
    );
    if (baseline) {
      sentences.push(
        `The ${baseline.outcome} observed at ${new Date(baseline.observedAt).toISOString()} ${
          baseline.rerunRequestedAt !== undefined ? "predates the re-run and " : ""
        }will not fire this watch.`,
      );
    }
    if (params.pushedHeadSha) {
      sentences.push(
        `Your checkout is at ${params.pushedHeadSha.slice(0, 7)}, past ${head}, so that result is stale. The watch moves to the pushed head when PwrAgent sees it.`,
      );
    }
  } else if (params.knownOutcome && params.ciEvents.length > 0) {
    const seconds = Math.max(0, Math.round((params.knownAgeMs ?? 0) / 1000));
    sentences.push(
      `No ${params.terminalWatch ? "CI " : ""}watch was created: checks on ${head} already finished with ${params.knownOutcome} ${seconds}s ago.${
        params.audience === "agent"
          ? " If CI was re-run outside PwrAgent, call again with waitForNextResult: true."
          : ""
      }`,
    );
  }
  if (params.terminalWatch) {
    const outcomes = params.terminalWatch.notifyOn.map((event) =>
      event === "merged" ? "merges" : "closes without merge"
    );
    sentences.push(
      `${params.terminalWatchExisted ? "Already watching" : "Watching"} PR #${params.prNumber} until it ${
        outcomes.join(" or ")
      }.`,
    );
  }
  return sentences.join(" ");
}

function describePrWatchBrief(watch: ThreadPullRequestWatchSummary): string {
  return (watch.kind ?? "checks") === "checks"
    ? `CI on PR #${watch.prNumber}`
    : `merge or close of PR #${watch.prNumber}`;
}

function describePrWatchList(watches: readonly ThreadPullRequestWatchSummary[]): string {
  if (watches.length === 0) return "No PR watch is waiting on this thread.";
  return `${watches.length} ${watches.length === 1 ? "watch waits" : "watches wait"} on this thread: ${
    watches.map((watch) => `${describePrWatchBrief(watch)} (watchId ${watch.watchId})`).join(", ")
  }.`;
}

function describePrWatchCancel(
  cancelled: ThreadPullRequestWatchSummary,
  remaining: readonly ThreadPullRequestWatchSummary[],
): string {
  const stopped = (cancelled.kind ?? "checks") === "checks"
    ? `Stopped waiting for CI on PR #${cancelled.prNumber}.`
    : `Stopped watching PR #${cancelled.prNumber} for merge or close.`;
  return remaining.length === 0
    ? `${stopped} Nothing else waits on this thread.`
    : `${stopped} ${describePrWatchList(remaining)}`;
}

function isExplicitGithubAttachment(pr: PrSummary): boolean {
  return pr.explicitlyAttached === true && typeof pr.url === "string" && pr.url.startsWith("https://github.com/")
    && parsePrRefFromUrl(pr.url)?.host === "github.com";
}

function normalizePrWatchUrl(url: string | undefined): string | undefined {
  const normalized = url?.trim().replace(/\/+$/, "").toLowerCase();
  return normalized || undefined;
}

function isStalePrStatus(current: PrStatusRegistryEntry, pr: PrSummary, fetchedAt: number): boolean {
  // A merge is irreversible, including across a restart or a racing read.
  return current.fetchedAt > fetchedAt
    || (current.pr.lifecycleState === "merged" && pr.lifecycleState !== "merged");
}

/** Bounded sample of PR keys carried by the stale-observation debug line. */
const STALE_PR_OBSERVATION_LOG_SAMPLE = 5;

type FactoryOrigin = GitHubRepoRef & { remoteName?: string };

function factoryDeliveryPolicyBranch(source: { ref: string; commitOid: string } | undefined, remote: string): string | undefined {
  const prefix = `refs/remotes/${remote}/`;
  if (!source?.ref.startsWith(prefix) || /^0+$/.test(source.commitOid)) return undefined;
  const branch = source.ref.slice(prefix.length);
  return branch && branch !== "HEAD" ? branch : undefined;
}
type FactoryOriginCacheEntry = {
  at: number;
  origin: Promise<FactoryOrigin | undefined>;
  /** Whether the folder is a linked worktree; read the first time the project list needs it. */
  linkedWorktree?: Promise<boolean>;
};
/** How long a project's origin is reused when Factory re-lists projects on focus. */
const FACTORY_ORIGIN_TTL_MS = 30_000;
/** Upper bound on cached Factory project origin entries (LRU evicted). */
const FACTORY_ORIGIN_CACHE_LIMIT = 512;

class DesktopAppServerService {
  /** Origins by project path. Factory re-lists projects on every focus of its window. */
  private readonly factoryOrigins = new Map<string, FactoryOriginCacheEntry>();
  private readonly factoryForgeCache = new FactoryForgeCache();
  private readonly factoryPolicyReader = createGitDefaultBranchPolicyReader();
  private readonly factoryPeerObservations = new Map<string, {
    repoKeys: Set<string>;
    absentRepoKeys: Set<string>;
    repoListComplete: boolean;
    refineryEligible: boolean;
    isAlwaysOn: boolean;
    observedAt: number;
    assignmentsByRepo: Map<string, FactoryRefineryAssignment>;
  }>();
  private readonly refineryHandoffInFlightCounts = new Map<string, number>();
  private readonly refineryHandoffChains = new Map<string, Promise<unknown>>();
  private readonly refineryWriteChains = new Map<string, Promise<unknown>>();
  /** Told after a repository's coordinator changed here. Must not throw or wait on the handoff. */
  onFactoryRefineryChange: ((repositoryKey: string) => void) | undefined;
  private inFlightLocalFactoryProjects: Promise<FactoryProjectOption[]> | undefined;
  private readonly automaticFactorySteps = new Map<string, string>();
  private factoryLaunchOwner?: FactoryLaunchOwner;
  private factoryLaunchScheduler?: ReturnType<typeof createFactoryAutomaticScheduler>;
  private factoryLaunchTimer?: ReturnType<typeof setInterval>;
  private factoryLaunchConfigUnsubscribe?: () => void;
  private readonly runningFactoryWorkflowSteps = new Set<string>();
  private readonly openingFactoryPullRequests = new Set<string>();
  private factoryReviewCoverageRuntime: FactoryReviewCoverageRuntime | undefined;
  private readonly pendingFactoryReviewCoverageNotifications = new Map<string, {
    projectKey: string;
    prKey: string;
    prNumber: number;
    allowWithoutRuntime?: boolean;
  }>();
  private factoryReviewCoverageNotifyQueued = false;
  private readonly pendingWakesCache = new ThreadPendingWakesCache(async (thread, options) =>
    await buildThreadPendingWakes(this.pendingWakeReaders(), thread, {
      ...options,
      onReadError: (source, error) => appServerLog.warn("pending wake source unreadable", {
        source, backend: thread.backend, threadId: thread.threadId,
        error: error instanceof Error ? error.message : String(error),
      }),
    }));
  private prFetcher: ForgePrFetcher | undefined;
  private readonly pendingNavigationSnapshots = new Map<
    string,
    Promise<NavigationSnapshot>
  >();
  private readonly remoteNavigationSnapshotCache = new Map<
    string,
    NavigationSnapshot
  >();
  private readonly pendingEditCommitResolves = new Map<
    string,
    Promise<ResolveEditCommitStatesResponse>
  >();
  private readonly prStatusRegistry = new PrStatusRegistry();
  private readonly prCardMerges = new Map<string, { transition?: PrStatusTransition }>();
  private readonly stackReader = getDesktopStackReader();
  private readonly stackPublishAttempts = new Map<string,
    { signature: string; retryAfter?: number } | { declinedHead: string }
  >();
  private readonly stackPublishActive = new Map<string, AbortController>();
  private readonly stackPublishAwaitingObservation = new Map<string, string>();
  private readonly stackOperations = new StackOperationsService(undefined, async (cwd) =>
    (await this.readScopedStacks([cwd], undefined, new StackReadObservation(
      { priority: () => PR_METADATA_PRIORITY.selected }, { source: "selected-stack" },
    ))).stacks);

  async resumeInterruptedStackOperations(): Promise<void> {
    const registry = getDesktopBackendRegistry();
    const threads = await registry.listThreads({ callerReason: "stack-recovery" });
    const directories = threads.flatMap((thread) => resolveThreadPullRequestDirectoryPaths(thread));
    for (const error of await this.stackOperations.resumeInterrupted(directories, registry)) {
      appServerLog.warn("Stack operation recovery paused", { error });
    }
  }
  private publishedStacks: readonly StackSummary[] = [];
  /** Reads a GitHub stack's members when the poll shows they may have changed; see the module. */
  private readonly githubForgeStackDiscovery = new GithubForgeStackDiscovery({
    read: async (repository, path) => await this.getForgeCiClient().requestGithub(repository, { path }),
  });
  private readonly stopStackUpdates = onGithubForgeStackRecorded((stack, previous) =>
    this.publishGithubForgeStackLearned(stack, previous));
  /** Issue and stack chips' status; PR links stay with `transcriptPrSubscriptions`. */
  private readonly transcriptForgeReferences = new TranscriptForgeReferences({
    fetchers: createForgeReferenceFetchers({
      requestGithub: async (repository, request) => await this.getForgeCiClient().requestGithub(repository, request),
      readGitlab: async (repository, endpoint) => await this.getForgeCiClient().readGitlab(repository, endpoint),
      isAllowed: (identity) => getForgeHostRegistry().isTranscriptHostAllowed(identity.forge, identity.host),
      readStackMembers: (repository, number) => this.githubForgeStackDiscovery.readMembers(repository, number),
    }),
    // A number learned to be an issue or a stack leaves the PR poll at once.
    onKindsLearned: (identities) => {
      this.transcriptPrSubscriptions.applyKnownKinds(identities.map((identity) => buildPullRequestStatusKey({
        provider: identity.host, org: identity.owner, repo: identity.repo, number: identity.number,
      })));
    },
  });
  private readonly prActivity = new PrActivityJournal();
  /** Repository renames the forge has answered with. See its class. */
  private readonly prRepositoryAliases = new PullRequestRepositoryAliases();
  readonly reviewPullRequestLookup: ReviewPullRequestLookup = {
    aliases: this.prRepositoryAliases,
    fetch: (urls) => this.fetchReviewPullRequests(urls),
  };
  readonly threadPullRequestLookup = new ThreadPullRequestLookup({
    getOverlayStore: (...args) => this.getOverlayStore(...args),
    loadPrStatusRegistry: (...args) => this.loadPrStatusRegistry(...args),
    filterStoredDiscoveredPrs: (...args) => this.filterStoredDiscoveredPrs(...args),
    mergePrHistory: (...args) => this.mergePrHistory(...args),
    rememberPrStatuses: (...args) => this.rememberPrStatuses(...args),
    reconcileTerminalPullRequestTodos: () => this.reconcileOpenMergeTodosWithKnownTerminalPrs(),
    canonicalizePrs: (...args) => this.canonicalizePrs(...args),
    detachedPrKeyCanonicalizer: (...args) => this.detachedPrKeyCanonicalizer(...args),
    publishThreadPullRequestsUpdated: (...args) => this.publishThreadPullRequestsUpdated(...args),
    getPrFetcher: (...args) => this.getPrFetcher(...args),
    storedPrsNeedRename: (...args) => this.storedPrsNeedRename(...args),
    threadForgeAutomation: (...args) => this.threadForgeAutomation(...args),
    nextPrObservationTimestamp: (...args) => this.nextPrObservationTimestamp(...args),
    writePrStatusesToCache: (...args) => this.writePrStatusesToCache(...args),
    publishPullRequestStatusUpdates: (...args) => this.publishPullRequestStatusUpdates(...args),
    learnPullRequestRepository: (...args) => this.learnPullRequestRepository(...args),
    recordPrCheck: (...args) => this.recordPrCheck(...args),
    handlePrAutoDispatchSnapshots: (...args) => this.handlePrAutoDispatchSnapshots(...args),
    takePrPollingToken: (...args) => this.takePrPollingToken(...args),
    prRepositoryAliases: this.prRepositoryAliases,
    prActivity: this.prActivity,
    logDebug,
    isFederationMethodNotFoundError,
  });
  /** Counts learned renames, so stored watch keys move once per rename. */
  private prRepositoryAliasGeneration = 0;
  private prWatchKeysGeneration = 0;
  private prWatchKeySync: Promise<void> = Promise.resolve();
  /** One terminal-watch retry covers every rename learned in the same tick. */
  private prRenameRetryQueued = false;
  /**
   * By-URL resolves asked for stored references, by URL. An answer is kept
   * for the session; a failure is asked again after `PR_REFERENCE_RETRY_MS`.
   */
  private readonly prReferenceResolutions = new Map<string, {
    askedAt: number;
    result: Promise<string | undefined>;
    answered: boolean;
  }>();
  /** Serializes post-fetch check-and-attach critical sections per thread. */
  private readonly prWatchAutoAttachLocks = new Map<string, Promise<void>>();
  private readonly prStatusTokenBuckets = new ForgeHostTokenBuckets();
  private lastPrObservationTimestamp = 0;
  private prStatusRegistryLoaded = false;
  private prStatusRegistryLoadPromise: Promise<void> | undefined;
  private prGraphqlClient: GithubGraphqlPrClient | undefined;
  private readonly githubSamlBlockedRepositories = new Set<string>();
  private readonly githubPrAuthenticationNotice = new OneTimeProfileNotice(
    OneTimeProfileNotice.markerFor("github-pr-authentication-failure"),
    (error) => appServerLog.warn("Could not persist GitHub PR authentication notice", { error }),
  );
  private readonly bundledGitLfsNotice = new OneTimeProfileNotice(
    OneTimeProfileNotice.markerFor("bundled-git-lfs"),
    (error) => appServerLog.warn("Could not persist bundled Git LFS advisory", { error }),
  );
  private prPollingScheduler: PrPollingScheduler | undefined;
  private prPollingStartup: "ready" | "started" | undefined;
  private readonly transcriptPrSubscriptions = new TranscriptPrSubscriptions((key) => {
    if (!this.primaryPrThreadsByKey.has(key)) this.prPollingScheduler?.forgetTarget(key);
  });
  private backgroundPrPollingEnabled = false;
  private prPollingShuttingDown = false;
  private prAutoDispatchAllowed = false;
  private prAutoDispatchBudgetConfig: PrAutoDispatchBudgetConfig = {
    capacity: DEFAULT_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
    refillPerMinute: DEFAULT_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
    pauseWhenEmpty: DEFAULT_PAUSE_PR_AUTO_DISPATCH_WHEN_BUDGET_EMPTY,
  };
  private prAutoDispatchBudgetPaused = false;
  private prAutoDispatchBudgetPausedAt: number | undefined;
  private prAutoDispatchCoordinator: PrAutoDispatchCoordinator | undefined;
  private prReviewOfferCoordinator: PrReviewOfferCoordinator | undefined;
  private prReviewOfferUnsubscribe: (() => void) | undefined;
  private installedTerminalTodoService: ThreadTodoService | undefined;
  private prStatusWatchCoordinator: PrStatusWatchCoordinator | undefined;
  /**
   * CI re-runs this instance requested, by PR. In memory only: they explain
   * why a cached result at the same head is not the next one.
   */
  private readonly ciRerunsByPrKey = new Map<string, {
    headSha?: string;
    runId: number;
    runAttempt?: number;
    requestedAt: number;
  }>();
  private threadDependencyCoordinator: ThreadDependencyCoordinator | undefined;
  private onDependencyAgentWaitRegistered: ((target: { backend: AppServerBackendKind; threadId: string }) => void) | undefined;
  // Terminal events can lead the provider's replay. Keep only bounded metadata
  // for peer reads during that gap. Restart catch-up uses provider history.
  private readonly dependencyTerminals = new Map<string, { thread: string; turn: AppServerThreadTurnMetadata }>();
  private readonly latestDependencyTerminal = new Map<string, AppServerThreadTurnMetadata>();
  /** Peer notices sent this run, so a lost `record_notice` never tells a thread twice. */
  private readonly sentPeerNotices = new SentPeerNotices();
  /** Local threads a peer's wait may name, so unrelated turn ends list no peers. */
  private readonly peerNamedThreads = new PeerNamedThreads();
  /** Requests that waits here and on peers make of the operator. */
  private readonly operatorRequests = new OperatorRequestOwner({
    runtime: getThreadOwner,
    localInstanceId: () => getThreadOwner().knownLocalInstanceId(),
    active: () => this.getThreadDependencyCoordinator().active(),
    current: ({ backend, threadId, id }) => createThreadDependencyStorage().get(backend, threadId, id),
    todos: getThreadTodoService,
    placement: (dependency) => readThreadTodoPlacement(getDesktopBackendRegistry(), dependency),
    publish: async ({ backend, threadId, dependencyId }) => {
      if (!isAppServerBackendKind(backend)) return;
      await getDesktopBackendRegistry().publishLocalEvent({
        backend, notification: { method: "thread/dependencies/updated", params: { threadId, dependencyId } },
      });
    },
    warn: (message, details) => appServerLog.warn(message, details),
  });
  /** Checks CI runs that Continue After waits on; armed only while one waits. */
  private localFilePoller: LocalFilePoller | undefined;
  private resourceCheckoutPoller: LocalFilePoller | undefined;
  private unsubscribeResourceCheckouts?: () => void;
  private threadDependencyCiRunPoller: ThreadDependencyCiRunPoller | undefined;
  private threadDependencyMergeBuildPoller: ThreadDependencyCiRunPoller<ThreadDependencyMergeBuildObservation> | undefined;
  private readonly mergeBuildReadCache = new MergeBuildReadCache();
  /** Open CI approval cards' runs, read until GitHub no longer holds their gates. */
  private ciApprovalPoller: ThreadDependencyCiRunPoller | undefined;
  /** The latest check of each run an approval card waits on. Memory only. */
  private readonly ciApprovalRuns = new Map<string, ThreadDependencyCiRunObservation>();
  private sandboxPrCleanup: SandboxPrCleanupService | undefined;
  private ownerNavigationActive = false;
  /** Archived threads whose peers' waits are marked done in the next batch. */
  private readonly pendingArchivedPeerThreads = new Set<string>();
  private pendingArchivedPeerFlush: Promise<void> | undefined;
  private unsubscribeRestartGate?: () => void;
  private ownerNavigationMetadataVersion = 0;
  private ownerNavigationMetadataRead: Promise<void> | undefined;
  private ownerNavigationMetadataAbort: AbortController | undefined;
  private ownerNavigationPrInventory: { abort: AbortController; supersede: () => void } | undefined;
  private settledNavigationThreadKeys = new Set<string>();
  private readonly parkedPrWorkspaceKeys = new Map<string, string | undefined>();
  private ownerNavigationDemandReady = false;
  private autoFixEligibilityChanged = false;
  private readonly autoFixPlacementNotifications = new Set<string>();
  private readonly primaryPrThreadsByKey = new PrThreadIndex();
  /** Includes secondary and settled attachments for display, never for polling authority. */
  private readonly attachedThreadsByPrKey = new PrThreadIndex();
  // Explicit attachments are candidates for status ownership only. They
  // must never confer primary auto-dispatch or merge eligibility.
  private readonly explicitGithubThreadsByKey = new PrThreadIndex();
  private secondaryMergeWaits?: Map<string, Set<string>>;
  /** Owner thread→PR attachments plus the primary workspace's repository. */
  private readonly attachedPrsByThreadKey = new Map<string, ThreadPrAttachment>();
  /**
   * This enrichment follows overlay snapshot hashing, so retain the last value
   * sent to the renderer and invalidate when repository resolution changes.
   */
  private readonly publishedPrimaryGitRepositoriesByThreadKey = new Map<
    string,
    string | undefined
  >();
  private readonly prDiscoveryAccessByThreadKey = new Map<string, number>();
  private prDiscoveryTimer: NodeJS.Timeout | undefined;
  /** Per-thread last discovery branch-lookup time, driving the slow rotation. */
  private readonly prDiscoveryLastRefreshedAt = new Map<string, number>();
  /** Set once we subscribe to settings writes for live flag re-sync. */
  private prPollingSettingsUnsubscribe: (() => void) | undefined;
  /** Monotonically increases so an older settings read cannot overwrite a newer one. */
  private prPollingSettingsSyncGeneration = 0;
  /** The background PR polling setting the last settings read settled on. */
  private settledBackgroundPrPolling: boolean | undefined;
  /**
   * The poller's full target list, by canonical key, and the PR watches,
   * shared by the Continue After readability checks of one sweep: each wait
   * held for fresh CI checks every evaluation, so a sweep over many waits
   * would otherwise collect every target once per wait. Cleared when a
   * project or the polling setting stops or starts reads.
   */
  private dependencyPollSnapshot: {
    takenAt: number;
    listed: Promise<Map<string, string>>;
    watches?: Promise<ThreadPullRequestWatchSummary[]>;
  } | undefined;
  /**
   * Threads the operator currently has selected / on screen, pushed from the
   * renderer per window. Drives the poller's fast tier — main cannot infer
   * selection.
   */
  private readonly prPollingFocus = new PrPollingFocusTracker();
  /** prKey → backend to publish its status updates on. Rebuilt per poll pass. */
  private readonly prPollBackendByKey = new Map<string, AppServerBackendKind>();
  /** Subscribers to typed PR status transitions. */
  private readonly prStatusTransitionListeners = new Map<PrStatusTransitionListener, boolean>();
  private factoryContinuationCoordinator: FactoryPostMergeContinuationCoordinator | undefined;
  private readonly viewerAutoContinuationAttempted = new Map<
    string,
    { state: "in_flight" | "settled" | "retry_after"; retryAfterAt?: number }
  >();
  private readonly previousDirectoriesByBackend = new Map<
    AppServerBackendScope,
    NavigationSnapshot["directories"]
  >();
  // Seeded with the empty-list hash so a pinless boot never flips
  // `unchanged` on the first snapshot.
  private lastRemoteThreadPinsMergeHash = "[]";
  private readonly lastDirectoriesByKey = new Map<
    string,
    NavigationSnapshot["directories"][number]
  >();
  private readonly directoryGitStatus = new DesktopDirectoryGitStatus({
    getNavigationQueryPage: (request, consumerId) => this.getNavigationQueryPage(request, consumerId),
    releaseNavigationPage: (consumerId) => getDesktopNavigationQueryPool().release(consumerId),
    findDirectory: (key) => this.lastDirectoriesByKey.get(key),
    getOverlayStore: () => this.getOverlayStore(),
    readDirectoryStatusEntries: (...args) => getDesktopBackendRegistry().readDirectoryStatusEntries(...args),
    publishLocalEvent: (event) => getDesktopBackendRegistry().publishLocalEvent(event),
    logDebug,
  });
  // Maps a thread identity (`backend:threadId`) to its working directory so
  // a turn/command-completion event can refresh the right worktree's chips
  // without re-reading the navigation snapshot. Populated on every snapshot.
  private readonly worktreePathByThreadKey = new Map<string, string>();
  private readonly prRefreshContextByThreadKey = new Map<
    string,
    ThreadPrRefreshContext[]
  >();
  // Provider-observed PR commits are published even with stale local remote
  // refs or a deleted source branch. Keep PR identities to read fresh status,
  // indexed by worktree so per-worktree lookups stay O(threads-in-worktree).
  private readonly publishedPrCommitsByThread = new Map<
    string,
    { worktreePath: string; attachedPrs: PrSummary[]; detachedPrs: PrSummary[] }
  >();
  private readonly publishedPrThreadKeysByWorktree = new Map<string, Set<string>>();
  private threadSearchService: ThreadSearchService | null = null;
  private threadMigrationService: ThreadMigrationService | null = null;
  // Parent of the most recently picked directory, used as the "Add directory"
  // dialog's defaultPath so it reopens where you last browsed instead of the
  // OS default (Documents on a fresh Windows profile). Falls back to the home
  // folder. In-memory: resets to home on app restart.
  private lastPickedDirectoryParent: string | undefined;

  private getThreadMigrationService(): ThreadMigrationService {
    if (!this.threadMigrationService) {
      this.threadMigrationService = new ThreadMigrationService({
        destination: getDesktopBackendRegistry(),
      });
    }
    return this.threadMigrationService;
  }

  private getThreadSearchService(): ThreadSearchService {
    if (!this.threadSearchService) {
      this.threadSearchService = new ThreadSearchService(
        createThreadSearchStorage(),
        async ({ backend, archived }) => {
          const threads = await getDesktopBackendRegistry().listThreads({
            backend,
            archived,
            callerReason: "thread-search",
            enrichDirectories: true,
          });
          return await hydrateRetainedThreadOverlayData(this.getOverlayStore(), threads);
        },
        new ProviderTranscriptThreadSearchAdapter(
          registryTranscriptReader(async (request) => await getDesktopBackendRegistry().readThread(request)),
        ),
        async (threads, signal) => await readNavigationFilterFacts(getDesktopBackendRegistry(), threads, signal),
      );
    }
    return this.threadSearchService;
  }

  async listThreads(
    request: AppServerListThreadsRequest = {}
  ): Promise<AppServerListThreadsResponse> {
    return recorder ? recorder.refresh("threads.list", "demand", () => this.observeListThreads(request))
      : this.observeListThreads(request);
  }

  private async observeListThreads(
    request: AppServerListThreadsRequest = {}
  ): Promise<AppServerListThreadsResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      return await getThreadOwner()
        .remoteBackend(request.federationTarget)
        .listThreads({
          backend: request.backend,
          archived: request.archived,
          filter: request.filter,
        });
    }
    const backend = request.backend;
    const callerReason = "ipc-list-threads";
    const threads = await getDesktopBackendRegistry().listThreads({
      backend,
      archived: request.archived,
      callerReason,
      archiveDisplay: !request.archived && !request.filter?.trim() && (!backend || backend === "codex")
        ? new ArchiveDisplayDemand(callerReason) : undefined,
      forceRefresh: request.archived === true,
      filter: request.filter,
    });
    if (request.archived) {
      await getDesktopBackendRegistry().observeArchivedThreads(
        threads.map((thread) => ({ backend: thread.source, threadId: thread.id })), Date.now(),
      );
    }
    const hydratedThreads = await hydrateRetainedThreadOverlayData(
      this.getOverlayStore(),
      threads,
    );

    logDebug("listThreads", {
      backend: backend ?? "all",
      count: hydratedThreads.length,
      threadIds: hydratedThreads.slice(0, 5).map((thread) => thread.id),
    });

    return {
      backend: backend ?? "all",
      fetchedAt: Date.now(),
      threads: hydratedThreads,
      workspaceRoots: resolveScratchProjectsRoots(),
    };
  }

  async searchThreads(
    request: ThreadSearchRequest = {},
    onProgress?: (response: ThreadSearchResponse) => void,
    signal?: AbortSignal,
  ): Promise<ThreadSearchResponse> {
    return await getThreadOwner().searchThreadContent(
      request,
      async (localRequest, localSignal) => await this.getThreadSearchService().search(localRequest, localSignal),
      onProgress,
      signal,
    );
  }

  async listSkills(
    request: AppServerListSkillsRequest = {},
  ): Promise<AppServerListSkillsResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      // A peer's skill paths are on the peer's machine, so this machine's
      // bundled skill root must never classify them, whatever the peer sent.
      const { bundledSkillRoots: _peerRoots, ...remote } = await getThreadOwner()
        .remoteBackend(request.federationTarget)
        .listSkills({
          backend: request.backend,
          catalog: request.catalog,
          ...(request.refresh ? { refresh: true } : {}),
          cwd: request.cwd,
          cwds: request.cwds,
          threadId: request.threadId,
        });
      return remote;
    }
    const backend = request.backend ?? "codex";
    const response = await getDesktopBackendRegistry().listSkills({
      backend,
      catalog: request.catalog,
      ...(request.refresh ? { refresh: true } : {}),
      cwd: request.cwd,
      cwds: request.cwds,
      threadId: request.threadId,
    });

    logDebug("listSkills", {
      backend,
      cwd: request.cwd ?? null,
      cwds: request.cwds ?? [],
      entries: response.data.length,
      commands: response.data.reduce(
        (count, entry) => count + (entry.commands?.length ?? 0),
        0,
      ),
      skills: response.data.reduce((count, entry) => count + entry.skills.length, 0),
    });

    return {
      backend,
      fetchedAt: Date.now(),
      data: response.data,
      bundledSkillRoots: bundledSkillRootAliases(),
    };
  }

  async readThread(
    request: AppServerReadThreadRequest,
    view?: import("../acp/antigravity-subagent-transcript").AntigravityTranscriptView,
  ): Promise<AppServerReadThreadResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      return await getThreadOwner()
        .remoteBackend(request.federationTarget)
        .readThread(pickRemoteReadThreadRequest(request));
    }
    const backend = request.backend ?? "codex";
    const registry = getDesktopBackendRegistry();
    const response = view
      ? await registry.readAntigravityTranscript(request, view)
      : await localEngine("local", ownerCapabilities(registry)).history({
          ...pickRegistryReadThreadRequest(request),
          backend,
        });

    logDebug("readThread", {
      backend,
      displayResource: request.display?.resource,
      threadId: request.threadId,
      messageCount: response.replay.messages.length,
      hasLastUserMessage: Boolean(response.replay.lastUserMessage),
      hasLastAssistantMessage: Boolean(response.replay.lastAssistantMessage),
      hasPreviousPage: response.replay.pagination.hasPreviousPage,
      threadStatus: response.threadStatus ?? response.replay.threadStatus,
    });

    const hydrated = await getThreadOwner()
      .hydrateThreadMessageOrigins(response);
    const materialized = await materializeTranscriptImageUrlsForRenderer(
      hydrated,
      {},
      {
        includeTemporaryImageRoots: true,
        resolveApprovedLocalImageRoots: async () =>
          await registry.getThreadTranscriptImageRoots({
            backend,
            threadId: request.threadId,
          }),
        resolveRelativeImageLinkBase: async () =>
          await registry.getThreadTranscriptRelativeLinkBase({
            backend,
            threadId: request.threadId,
          }),
      },
    );
    // Transcript bodies are lossless. Character cuts can split Markdown tables,
    // code fences, and cross-thread message arguments in the middle.
    // A viewer holding this exact page keeps it, as federation owners allow.
    return conditionalThreadRead(
      shapeReadThreadFileDiffsForRenderer(materialized),
      request.knownRevision,
      request.knownPrefixes,
    );
  }

  async readUsageActivity(request: ReadUsageActivityRequest): Promise<ReadUsageActivityResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget).readUsageActivity(remoteRequest);
    }
    return await getDesktopBackendRegistry().readUsageActivity(request);
  }

  /**
   * A family can span machines: each owner keeps its own threads' totals, so
   * this machine asks each one for its part, wherever the root lives.
   */
  async readThreadFamilyPricing(request: ReadThreadFamilyPricingRequest): Promise<ReadThreadFamilyPricingResponse> {
    const readLineage = () => {
      const tree = getDesktopBackendRegistry().assignedAgents?.lineage(request, request);
      return tree && (tree.tasks > 1 || tree.ancestors?.length || tree.turns?.length || request.lineageFocus)
        ? tree : undefined;
    };
    if (request.lineageOnly && !request.federationTarget) {
      return { readAt: Date.now(), members: [], lineage: readLineage() };
    }
    const federation = getThreadOwner();
    // Without health, pins still resolve by their recorded owner; only the
    // alias for this machine's own id is lost.
    const health = await Promise.resolve().then(() => federation.health()).catch(() => undefined);
    const localInstanceId = health?.instanceId;
    const owner = request.federationTarget && isRemoteFederationTarget(request.federationTarget)
      ? request.federationTarget.instanceId : undefined;
    const family = await readFederatedThreadFamilyPricing({
      root: { backend: request.backend, threadId: request.threadId, ...(owner ? { ownerInstanceId: owner } : {}) },
      readLocal: createLocalThreadFamilyPricingReader(localInstanceId),
      readRemote: (instanceId, root, deadlineAt) => federation.remoteBackend({ scope: "remote", instanceId })
        .readThreadFamilyPricing(root, { deadlineAt }),
      localInstanceId,
      peerLabel: (instanceId) => health?.peers?.find((peer) => peer.id === instanceId)?.label,
    });
    const lineage = !owner && request.includeLineage ? readLineage() : undefined;
    return lineage ? { ...family, lineage } : family;
  }

  async analyzeUsageActivity(request: AnalyzeUsageActivityRequest): Promise<AnalyzeUsageActivityResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget).analyzeUsageActivity(remoteRequest);
    }
    return await getDesktopBackendRegistry().analyzeUsageActivity(request);
  }

  async inspectTokenMiserOutput(
    request: InspectTokenMiserOutputRequest,
  ): Promise<InspectTokenMiserOutputResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget)
        .inspectTokenMiserOutput(remoteRequest);
    }
    return await getDesktopBackendRegistry().inspectTokenMiserOutput(request);
  }

  async analyzeThreadToolHistory(
    request: AnalyzeThreadToolHistoryRequest,
  ): Promise<AnalyzeThreadToolHistoryResponse> {
    /* The scan pages the thread's transcript, which only the owning instance
       can serve. A viewer analyzing a peer's thread runs it over there. */
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .analyzeThreadToolHistory(remoteRequest);
    }
    return await getDesktopBackendRegistry().analyzeThreadToolHistory(request);
  }

  async persistThreadUsageActivity(
    request: PersistThreadUsageActivityRequest,
  ): Promise<PersistThreadUsageActivityResponse> {
    const response = await this.getOverlayStore().persistThreadUsageActivity({
      backend: request.backend,
      threadId: request.threadId,
      activity: request.activity,
    });
    if (response.persisted) {
      const turnId = request.activity.turn?.id;
      try {
        await getDesktopBackendRegistry().publishLocalEvent({
          backend: request.backend,
          federationLocalOnly: true,
          notification: { method: "thread/usageActivity/recorded", params: { threadId: request.threadId, ...(turnId && { turnId }) } },
        });
      } catch (error) {
        // The row is stored, so the caller must not see a failed write.
        appServerLog.warn("could not report a stored usage activity", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return {
      backend: request.backend,
      threadId: request.threadId,
      activityId: request.activity.id,
      persisted: response.persisted,
    };
  }

  async archiveThread(
    request: ArchiveThreadRequest,
  ): Promise<ArchiveThreadResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, captureViewerMount, ...remoteRequest } = request;
      const ref = { backend: request.backend, threadId: request.threadId, target: federationTarget };
      const store = captureViewerMount ? this.getOverlayStore() : undefined;
      const original = await store?.readRemoteThreadPin(ref);
      const response = await getThreadOwner()
        .remoteBackend(federationTarget)
        .archiveThread({ ...remoteRequest, acceptsRefusal: true });
      if (response.refusal) return response;
      if (!store) return response;
      if (!original?.mountToken) return { ...response, viewerMount: null };
      const { mountToken, ...originalMount } = original;
      const removed = await store.takeRemoteThreadPin(ref, mountToken);
      if (removed) await this.publishRemovedRemoteThreadPin(ref, federationTarget.instanceId);
      // The navigation projection can arrive at the same archive first and
      // retire the original mount. A live replacement belongs to the viewer.
      const viewerMount = removed ?? (await store.hasRemoteThreadPin({ ref }) ? null : originalMount);
      return { ...response, viewerMount };
    }
    const backend = request.backend ?? "codex";
    const response = await archiveLocalThreadUnlessBusy({ ...request, backend }, async () => {
      await getThreadOwner().ungroupRemoteChildrenOfArchivedThread({
        backend, parentThreadId: request.threadId, expectedParent: request.expectedParent,
      });
    });

    logDebug("archiveThread", {
      backend,
      threadId: request.threadId,
      cleanupCount: response.cleanup.length,
      ...(response.refusal ? { refusal: response.refusal } : {}),
    });

    return response;
  }

  async resolveMissingCodexThreads(
    request: ResolveMissingCodexThreadsRequest,
  ): Promise<ResolveMissingCodexThreadsResponse> {
    const response = await getDesktopBackendRegistry()
      .resolveMissingCodexThreads(request);
    for (const threadId of response.archivedThreadIds) {
      // The archives are already committed. One unreachable peer must not
      // skip the ungrouping the remaining threads still need, nor reject a
      // call whose result the caller uses to report what happened.
      try {
        await getThreadOwner().ungroupRemoteChildrenOfArchivedThread({
          backend: "codex",
          parentThreadId: threadId,
        });
      } catch (error) {
        logDebug("resolveMissingCodexThreads remote ungroup failed", {
          error: error instanceof Error ? error.message : String(error),
          threadId,
        });
      }
    }
    logDebug("resolveMissingCodexThreads", {
      action: response.action,
      archivedCount: response.archivedThreadIds.length,
      failedCount: response.failedThreadIds.length,
    });
    return response;
  }

  async restoreThread(
    request: RestoreThreadRequest,
  ): Promise<RestoreThreadResponse> {
    const { federationTarget, ...ownerRequest } = request;
    if (federationTarget && isRemoteFederationTarget(federationTarget)) {
      return await getThreadOwner().remoteBackend(federationTarget).restoreThread(ownerRequest);
    }
    const backend = request.backend ?? "codex";
    const response = await getDesktopBackendRegistry().restoreThread({
      ...ownerRequest,
      backend,
    });

    logDebug("restoreThread", {
      backend,
      threadId: request.threadId,
    });

    return response;
  }

  async listThreadMigrationSources(): Promise<ListThreadMigrationSourcesResponse> {
    return await this.getThreadMigrationService().listSources();
  }

  async listThreadMigrationSourceThreads(
    request: ListThreadMigrationSourceThreadsRequest,
  ): Promise<ListThreadMigrationSourceThreadsResponse> {
    return await this.getThreadMigrationService().listSourceThreads(request);
  }

  async startThreadMigration(
    request: StartThreadMigrationRequest,
  ): Promise<StartThreadMigrationResponse> {
    return await this.getThreadMigrationService().startMigration(request);
  }

  async retryThreadMigration(
    request: RetryThreadMigrationRequest,
  ): Promise<StartThreadMigrationResponse> {
    return await this.getThreadMigrationService().retryMigration(request);
  }

  async archiveWorktree(
    request: ArchiveWorktreeRequest,
  ): Promise<ArchiveWorktreeResponse> {
    const response = await getDesktopBackendRegistry().archiveWorktree(request);

    logDebug("archiveWorktree", {
      backend: request.backend,
      threadId: request.threadId,
      worktreePath: request.worktreePath,
      snapshotRef: response.snapshot.snapshotRef,
    });

    return response;
  }

  async restoreWorktree(
    request: RestoreWorktreeRequest,
  ): Promise<RestoreWorktreeResponse> {
    const response = await getDesktopBackendRegistry().restoreWorktree(request);

    logDebug("restoreWorktree", {
      backend: request.backend,
      threadId: request.threadId,
      worktreePath: request.worktreePath,
      snapshotRef: response.snapshot.snapshotRef,
    });

    return response;
  }

  async handoffThreadWorkspace(
    request: HandoffThreadWorkspaceRequest,
  ): Promise<HandoffThreadWorkspaceResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget: _federationTarget, ...remoteRequest } = request;
      const response = await getThreadOwner()
        .remoteBackend(request.federationTarget)
        .handoffThreadWorkspace(remoteRequest);
      logDebug("handoffThreadWorkspace", {
        backend: request.backend,
        threadId: request.threadId,
        direction: request.direction,
        workMode: response.workMode,
        targetPath: response.targetPath,
        federationTarget: request.federationTarget.instanceId,
      });
      return response;
    }
    const response = await getDesktopBackendRegistry().handoffThreadWorkspace(request);

    logDebug("handoffThreadWorkspace", {
      backend: request.backend,
      threadId: request.threadId,
      direction: request.direction,
      workMode: response.workMode,
      targetPath: response.targetPath,
    });

    return response;
  }

  async recreateThreadWorktree(
    request: RecreateThreadWorktreeRequest,
  ): Promise<RecreateThreadWorktreeResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .recreateThreadWorktree(remoteRequest);
    }
    const { federationTarget: _federationTarget, ...localRequest } = request;
    return await getDesktopBackendRegistry().recreateThreadWorktree(localRequest);
  }

  async moveThreadToMainCheckout(
    request: MoveThreadToMainCheckoutRequest,
  ): Promise<MoveThreadToMainCheckoutResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .moveThreadToMainCheckout(remoteRequest);
    }
    const { federationTarget: _federationTarget, ...localRequest } = request;
    return await getDesktopBackendRegistry().moveThreadToMainCheckout(localRequest);
  }

  /** On the thread's owner. An owner too old to read locks reports none, so
   * the handoff keeps a locked worktree, as before. */
  async readThreadWorktreeLock(
    request: ReadThreadWorktreeLockRequest,
  ): Promise<ReadThreadWorktreeLockResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .readThreadWorktreeLock(remoteRequest);
    }
    const { federationTarget: _federationTarget, ...localRequest } = request;
    return await getDesktopBackendRegistry().readThreadWorktreeLock(localRequest);
  }

  /** On the owner of every listed worktree; the caller groups by owner. */
  async removeLockedThreadWorktrees(
    request: RemoveLockedThreadWorktreesRequest,
  ): Promise<RemoveLockedThreadWorktreesResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .removeLockedThreadWorktrees(remoteRequest);
    }
    const { federationTarget: _federationTarget, ...localRequest } = request;
    return await getDesktopBackendRegistry().removeLockedThreadWorktrees(localRequest);
  }

  async renameThread(
    request: RenameThreadRequest,
  ): Promise<RenameThreadResponse> {
    const { federationTarget, backend = "codex", ...input } = request;
    const commands = threadCommands(federationTarget, () =>
      localEngine(existingThreadOwner()?.knownLocalInstanceId() ?? "local", ownerCapabilities(getDesktopBackendRegistry())));
    const response = await commands.renameThread({ ...input, backend });
    logDebug("renameThread", {
      backend, threadId: request.threadId,
      ...(federationTarget?.scope === "remote" && { federationTarget: federationTarget.instanceId }),
    });
    return response;
  }

  async getNavigationSnapshot(
    request: GetNavigationSnapshotRequest = {},
  ): Promise<NavigationSnapshot> {
    const remoteTarget =
      request.federationTarget && isRemoteFederationTarget(request.federationTarget)
        ? request.federationTarget
        : undefined;
    const requestKey = remoteTarget
      ? getRemoteNavigationSnapshotCacheKey({
          ...request,
          federationTarget: remoteTarget,
        })
      : getNavigationSnapshotRequestKey(request);
    const pending = this.pendingNavigationSnapshots.get(requestKey);
    if (pending) {
      return await pending;
    }

    const promise = (async () => {
      if (!remoteTarget && this.onboardingProjectSeedPromise) {
        await this.awaitOnboardingProjectSeed();
      }
      return await this.readNavigationSnapshot(request);
    })().finally(() => {
      if (this.pendingNavigationSnapshots.get(requestKey) === promise) {
        this.pendingNavigationSnapshots.delete(requestKey);
      }
    });
    this.pendingNavigationSnapshots.set(requestKey, promise);

    return await promise;
  }

  /** A page for callers in this process: another owner's rows arrive filled in. */
  async getNavigationQueryPage(
    request: NavigationQueryRequest,
    consumerId?: string,
  ): Promise<NavigationQueryPage> {
    return expandNavigationRemoteOwner(await this.getNavigationQueryWirePage(request, consumerId));
  }

  /**
   * A page as it is retained and sent to a window. Another owner's rows stay
   * as the owner selected them, with this viewer's facts once in
   * `remoteOwner`; the window fills its rows in from that.
   */
  async getNavigationQueryWirePage(
    request: NavigationQueryRequest,
    consumerId?: string,
  ): Promise<NavigationQueryPage> {
    return recorder ? recorder.refresh("navigation.page", request.readReason ?? "demand", () => this.observeGetNavigationQueryWirePage(request, consumerId))
      : this.observeGetNavigationQueryWirePage(request, consumerId);
  }

  private async observeGetNavigationQueryWirePage(
    request: NavigationQueryRequest,
    consumerId?: string,
  ): Promise<NavigationQueryPage> {
    if (consumerId) {
      return getDesktopNavigationQueryPool().read({
        consumerId,
        summaryRevision: nonLiveNavigationSummaryRevision(request),
        request,
        load: async ({ signal, deadlineAt }) => {
          signal.throwIfAborted();
          return this.readNavigationQueryPage(request, { signal, deadlineAt });
        },
      });
    }
    return this.readNavigationQueryPage(request);
  }

  private readonly remoteNavigationPageBaselines = new RemoteNavigationPageBaselines();
  private onboardingProjectSeedPromise?: Promise<void>;

  /**
   * Register the startup onboarding-project seed promise so the first local
   * navigation query sees projects checked in Get started before landing.
   */
  setOnboardingProjectSeedPromise(promise: Promise<unknown>): void {
    const wrapped = promise.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (this.onboardingProjectSeedPromise === wrapped) {
        this.onboardingProjectSeedPromise = undefined;
      }
    });
    this.onboardingProjectSeedPromise = wrapped;
  }

  private async awaitOnboardingProjectSeed(signal?: AbortSignal): Promise<void> {
    const pending = this.onboardingProjectSeedPromise;
    if (!pending) {
      return;
    }
    if (!signal) {
      await pending;
      return;
    }
    if (signal.aborted) {
      throw signal.reason ?? new Error("Navigation query aborted.");
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new Error("Navigation query aborted."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void pending.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      );
    });
  }

  private async readNavigationQueryPage(
    request: NavigationQueryRequest,
    rpcOptions?: { deadlineAt: number; signal: AbortSignal },
  ): Promise<NavigationQueryPage> {
    if (!request.federationTarget || !isRemoteFederationTarget(request.federationTarget)) {
      if (this.onboardingProjectSeedPromise) {
        await this.awaitOnboardingProjectSeed(rpcOptions?.signal);
      }
      return this.readNavigationQueryPageOnce(request, rpcOptions);
    }
    if (request.query.kind === "exact" && request.query.resolveFromOwners) {
      throw new Error("Owner-resolved navigation is available only to this machine's viewer inventory.");
    }
    const runtime = getThreadOwner();
    const read = runtime.remoteNavigationReader(request.federationTarget, request, rpcOptions);
    const negotiated = request.consumer === "main-sidebar"
      && runtime.remoteTargetSupportsCapability(request.federationTarget, "navigation_page_deltas_v1");
    // Checked per read: a revoked or disconnected owner never serves a batched page.
    const range = negotiated
      && runtime.remoteTargetSupportsCapability(request.federationTarget, "thread_navigation")
      && runtime.remoteTargetSupportsCapability(request.federationTarget, "navigation_range_revalidation_v1");
    return readRemoteNavigationPageWithinBudget({
      request,
      read: async sized => this.readNavigationQueryPageOnce(sized, rpcOptions,
        await this.remoteNavigationPageBaselines.read(sized, async ownerRequest => {
          const result = recorder
            ? await recorder.refresh("federation.navigation", "remote", () => read(ownerRequest))
            : await read(ownerRequest);
          rpcOptions?.signal.throwIfAborted();
          return result;
        }, negotiated, range)),
    });
  }

  private async readNavigationQueryPageOnce(
    request: NavigationQueryRequest,
    rpcOptions?: { deadlineAt: number; signal: AbortSignal },
    ownerPage?: NavigationQueryPage,
  ): Promise<NavigationQueryPage> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      if (!ownerPage) throw new Error("Missing remote navigation page");
      const target = request.federationTarget;
      const runtime = getThreadOwner();
      rpcOptions?.signal.throwIfAborted();
      // The owner's rows are returned untouched. Everything this viewer adds
      // goes in one block, so the page costs here what it cost its owner.
      const codecBytes = sidebarAdmission(ownerPage)?.bytes;
      const page: NavigationQueryPage = { ...ownerPage, remoteOwner: {
        ...runtime.remoteNavigationOwner(target), ...(codecBytes !== undefined && { codecBytes }),
      } };
      if (request.query.kind === "exact" && request.consumer === "main-sidebar" && !page.unchanged && !page.rangeUnchanged) {
        const instanceId = request.federationTarget.instanceId;
        const snapshots = expandNavigationRemoteOwner(page).entries.flatMap(({ row }) => {
          const federation = row.federation;
          if (federation?.ref.target.scope !== "remote" || federation.ref.target.instanceId !== instanceId) return [];
          return [{ ref: federation.ref, summary: row, instanceLabel: federation.instanceLabel }];
        });
        const hydrated = await this.getOverlayStore().updateRemoteThreadPinSnapshots(snapshots, { onlyMissing: true });
        if (hydrated) {
          appServerLog.info("hydrated summaryless remote thread pins from exact owner rows", { instanceId,
            candidates: snapshots.slice(0, 10).map(({ ref, summary }) => ({ backend: ref.backend,
              threadId: ref.threadId.slice(0, 200), parentThreadId: summary.parentThreadId?.slice(0, 200),
              parentInstanceId: summary.parentThreadInstanceId?.slice(0, 200), directoryCount: summary.linkedDirectories.length })) });
          await getDesktopBackendRegistry().publishLocalEvent({
            backend: snapshots[0]!.ref.backend,
            notification: { method: "navigation/remoteThreadPins/changed", params: { instanceId } },
          });
        }
      }
      const directoryKeys = [...new Set([...(page.directories ?? []).map((directory) => directory.key),
        ...(page.selectionDirectory ? [page.selectionDirectory.key] : [])])];
      if (!directoryKeys.length) return page;
      const overlays = await this.getOverlayStore().readRemoteDirectoryOverlays({
        instanceId: request.federationTarget.instanceId, directoryKeys,
      });
      rpcOptions?.signal.throwIfAborted();
      // The owner's Forge Automation rides on its rows as stored there; only
      // the disclosure is this viewer's own.
      const directoryThreadsCollapsed: Record<string, boolean> = {};
      const settledCollapsed: Record<string, boolean> = {};
      const snoozedCollapsed: Record<string, boolean> = {};
      for (const directory of [...(page.directories ?? []), ...(page.selectionDirectory ? [page.selectionDirectory] : [])]) {
        const overlay = overlays[directory.key];
        if (!overlay) continue;
        if (overlay.directoryThreadsCollapsed !== undefined && overlay.directoryThreadsCollapsed !== directory.directoryThreadsCollapsed) {
          directoryThreadsCollapsed[directory.key] = overlay.directoryThreadsCollapsed;
        }
        if (overlay.settledCollapsed !== undefined && overlay.settledCollapsed !== directory.settledCollapsed) {
          settledCollapsed[directory.key] = overlay.settledCollapsed;
        }
        if (overlay.snoozedCollapsed !== undefined && overlay.snoozedCollapsed !== directory.snoozedCollapsed) {
          snoozedCollapsed[directory.key] = overlay.snoozedCollapsed;
        }
      }
      const hasDirectoryThreadsCollapsed = Object.keys(directoryThreadsCollapsed).length > 0;
      const hasSettledCollapsed = Object.keys(settledCollapsed).length > 0;
      const hasSnoozedCollapsed = Object.keys(snoozedCollapsed).length > 0;
      return hasDirectoryThreadsCollapsed || hasSettledCollapsed || hasSnoozedCollapsed
        ? {
            ...page,
            remoteOwner: {
              ...page.remoteOwner!,
              ...(hasDirectoryThreadsCollapsed ? { directoryThreadsCollapsed } : {}),
              ...(hasSettledCollapsed ? { settledCollapsed } : {}),
              ...(hasSnoozedCollapsed ? { snoozedCollapsed } : {}),
            },
          }
        : page;
    }
    const sidebar = isSidebarDisplayQuery(request);
    const source = {
      scopeKey: request.inventory === "viewer" ? "renderer-viewer" : "renderer-local",
      loadIndex: async () => {
        rpcOptions?.signal.throwIfAborted();
        await awaitStartupProviderCoverage({ query: request.query, consumer: request.consumer, readReason: request.readReason,
          deadlineAt: rpcOptions?.deadlineAt ?? request.deadlineAt, signal: rpcOptions?.signal });
        const summaries = request.inventory === "viewer"
          ? getThreadOwner().remoteThreadSummaries() : undefined;
        const prepare = async () => {
          const pins = await loadViewerNavigationPins(getDesktopOverlayStore(), summaries!);
          const localInstanceId = pins.length ? (await getThreadOwner().health()).instanceId : undefined;
          return (local: NavigationQueryIndex) => pins.length ? appendViewerNavigationPins({ ...local, localInstanceId }, pins) : local;
        };
        const archivePlanning = request.query.kind === "group-members" || isArchivePlanningQuery(request);
        const params = {
          backend: request.backend,
          callerReason: "renderer-navigation-query",
          archiveDisplay: true,
          useSavedStartupInventory: archivePlanning,
          reuseSettledLive: archivePlanning,
          includeStacks: navigationQueryShowsStacks(request.query, request.consumer),
          signal: rpcOptions?.signal,
        };
        const viewerPins = summaries && { source: summaries, prepare, appendsPins: true as const };
        const index = sidebar
          ? await loadSidebarNavigationQueryIndex({ ...params, viewerPins })
          : await loadLocalNavigationDisplayIndex(request, { ...params, viewerPins, viewer: summaries && { source: summaries,
            project: async (local) => (await prepare())(local) } });
        rpcOptions?.signal.throwIfAborted();
        if (summaries) {
          // Drafts name threads on any instance. Peer rows come from the cache
          // that keeps pins current, so this read never waits on a peer.
          const watched = request.query.kind === "exact" && request.query.resolveFromOwners
            ? loadViewerWatchedNavigationRows(summaries, request.query.identities, index.threads,
                { cacheOnly: request.consumer === "exact-link" }) : [];
          if (!watched.length) return index;
          const localInstanceId = index.localInstanceId ?? (await getThreadOwner().health()).instanceId;
          rpcOptions?.signal.throwIfAborted();
          // Watched rows join local project groups as pins do, so a selected
          // draft resolves its project. The index serves this one read only.
          return appendViewerNavigationPins({ ...index, localInstanceId }, watched);
        }
        return index;
      },
    };
    if (sidebar) {
      return localEngine("local", ownerCapabilities(getDesktopBackendRegistry()), source).sidebar(request, rpcOptions);
    }
    return getDesktopNavigationQueryStore().readPage({
      ...source, request,
      pullRequests: navigationPullRequestProjection({ kind: request.query.kind, signal: rpcOptions?.signal, backgroundValidation: false,
        backend: request.backend, explicitSettledDemand: isExplicitSettledPrRequest(request) }),
    });
  }

  async releaseNavigationAttentionView(request: NavigationAttentionViewReleaseRequest): Promise<void> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      return getThreadOwner().remoteReleaseNavigationAttentionView(request.federationTarget, request);
    }
    getDesktopNavigationQueryStore().releaseAttentionView("renderer-local", request.viewId);
    getDesktopNavigationQueryStore().releaseAttentionView("renderer-viewer", request.viewId);
  }

  async markNavigationDirectorySeen(request: MarkNavigationDirectorySeenRequest): Promise<MarkNavigationDirectorySeenResponse> {
    const target = request.federationTarget;
    try {
      if (target && isRemoteFederationTarget(target)) {
        return await getThreadOwner().remoteMarkNavigationDirectorySeen(target, request);
      }
      return await markLocalNavigationDirectorySeen(request);
    } catch (error) {
      const owner = getThreadOwner().navigationActionOwnerLabel(target);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not mark ${request.directoryKey} read on ${owner}: ${message}`);
    }
  }

  async removeNavigationDirectory(request: RemoveNavigationDirectoryRequest): Promise<RemoveNavigationDirectoryResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      return getThreadOwner().remoteRemoveNavigationDirectory(request.federationTarget, request);
    }
    return removeLocalNavigationDirectory(request, (member) => this.archiveThread(member));
  }

  async getNavigationLaunchpadConfig(
    request: NavigationLaunchpadConfigRequest,
    consumerId?: string,
  ): Promise<NavigationLaunchpadConfigResponse> {
    if (request.protocol !== 2) throw new Error("Navigation query protocol 2 is required. Upgrade this instance.");
    const token = consumerId ?? `service-exact:${++nextTransientNavigationConsumer}`;
    const pool = getDesktopNavigationQueryPool();
    try {
      return await pool.readExact({ kind: "launchpad", consumerId: token,
        owner: request.federationTarget,
        identity: JSON.stringify([request.directoryKey ?? null]),
        operation: JSON.stringify([request.knownRevision ?? null]),
        load: async (options) => {
          if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
            return getThreadOwner().remoteNavigationLaunchpadConfig(request.federationTarget, request, options);
          }
          return getDesktopNavigationDetailService().readLaunchpadConfig(request, { includeLocalAgentDraft: true });
        },
      });
    } finally { if (!consumerId) pool.release(token); }
  }

  async getNavigationSelectedDetail(
    request: NavigationSelectedDetailRequest,
    consumerId?: string,
  ): Promise<NavigationSelectedDetailResponse> {
    if (request.protocol !== 2) throw new Error("Navigation query protocol 2 is required. Upgrade this instance.");
    const token = consumerId ?? `service-exact:${++nextTransientNavigationConsumer}`;
    const pool = getDesktopNavigationQueryPool();
    try {
      return await pool.readExact({ kind: "detail", consumerId: token,
        owner: request.federationTarget, ...detailReadKey(request),
        load: async (options) => {
          if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
            return getThreadOwner().remoteNavigationSelectedDetail(request.federationTarget, request, options);
          }
          return localEngine("local", ownerCapabilities(getDesktopBackendRegistry())).selectedDetail(request, options);
        },
      });
    } finally { if (!consumerId) pool.release(token); }
  }

  async getNavigationQueueProjection(
    request: NavigationQueueProjectionRequest,
    consumerId?: string,
  ): Promise<NavigationQueueProjection> {
    if (request.protocol !== 2) throw new Error("Navigation query protocol 2 is required. Upgrade this instance.");
    const token = consumerId ?? `service-exact:${++nextTransientNavigationConsumer}`;
    const pool = getDesktopNavigationQueryPool();
    try {
      return await pool.readExact({ kind: "queue", consumerId: token,
        owner: request.federationTarget, ...queueReadKey(request),
        deadlineAt: request.deadlineAt,
        load: async (options) => {
          if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
            return getThreadOwner().remoteNavigationQueueProjection(request.federationTarget, request, options);
          }
          return localEngine("local", ownerCapabilities(getDesktopBackendRegistry())).queue(request, options);
        },
      });
    } finally { if (!consumerId) pool.release(token); }
  }

  setNavigationResumeState(state: NavigationResumeState): void {
    this.getOverlayStore().setNavigationResumeState?.(state);
  }

  async setNavigationBrowseMode(
    request: SetNavigationBrowseModeRequest,
  ): Promise<SetNavigationBrowseModeResponse> {
    const browseMode = await this.getOverlayStore().setNavigationBrowseMode(
      request.browseMode,
    );

    logDebug("setNavigationBrowseMode", { browseMode });

    return { browseMode };
  }

  async setPinnedGroupCollapsed(
    request: SetPinnedGroupCollapsedRequest,
  ): Promise<SetPinnedGroupCollapsedResponse> {
    const collapsed = await this.getOverlayStore().setPinnedGroupCollapsed?.(
      request.collapsed === true,
    ) ?? request.collapsed === true;
    return { collapsed };
  }

  /** The hourly sweep stopped archiving threads. Tell a profile once when it
   * had archived threads and had not turned automatic archiving off. */
  readAutomaticArchiveRetiredNotice(): DesktopAutomaticArchiveRetiredNotice {
    const store = this.getOverlayStore();
    const settings = getDesktopSettingsService();
    const show = store.getAutomaticArchiveRetiredNoticeSeenSync?.() === false
      && store.hasArchivedThreadsSync?.() === true
      && settings.resolveAutomaticArchiveWasOn();
    return { show, hibernationOn: settings.resolveCheckoutHibernationPolicy().enabled };
  }

  async dismissAutomaticArchiveRetiredNotice(): Promise<void> {
    await this.getOverlayStore().markAutomaticArchiveRetiredNoticeSeen?.();
  }

  async listRecentThreadLockNotes(): Promise<RecentThreadLockNotesResponse> {
    return { notes: this.getOverlayStore().listRecentThreadLockNotes?.() ?? [] };
  }

  /**
   * Remembers a note the operator saved in the lock dialog. Local to this
   * profile even when the thread lives on a peer: the operator typed it here.
   */
  async rememberThreadLockNote(
    request: ThreadLockNoteRequest,
  ): Promise<RecentThreadLockNotesResponse> {
    const note = readThreadLockNoteRequest(request);
    return {
      notes: await this.getOverlayStore().rememberRecentThreadLockNote?.(note) ?? [],
    };
  }

  /** Removes a note from the recent list, as a chip's remove button asks. */
  async forgetThreadLockNote(
    request: ThreadLockNoteRequest,
  ): Promise<RecentThreadLockNotesResponse> {
    const note = readThreadLockNoteRequest(request);
    return {
      notes: await this.getOverlayStore().forgetRecentThreadLockNote?.(note) ?? [],
    };
  }

  private async readNavigationSnapshot(
    request: GetNavigationSnapshotRequest,
  ): Promise<NavigationSnapshot> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const federationTarget = request.federationTarget;
      const cacheKey = getRemoteNavigationSnapshotCacheKey({
        ...request,
        federationTarget,
      });
      // Reserved before the peer round trip. Two navigation refreshes for one
      // peer can be in flight together and can finish out of order; without
      // this, the older snapshot's rows land last and revert a rename the
      // operator has already seen.
      // The same cache instance must both reserve and spend the sequence. A
      // federation restart between the two drops the cache, and the rebuilt
      // one counts from zero — every later refresh would then lose to this
      // one snapshot's high sequence and peer renames would stop appearing.
      const remoteThreadSummaries = getThreadOwner()
        .remoteThreadSummaries();
      const nameObservationSequence =
        remoteThreadSummaries.reserveThreadNameObservation();
      try {
        const snapshot = await getThreadOwner()
          .remoteNavigationSnapshot(
            federationTarget,
            {
              backend: request.backend === "all" ? undefined : request.backend,
              filter: request.filter,
            },
          );
        this.remoteNavigationSnapshotCache.set(cacheKey, snapshot);
        // A federation window reads its navigation here, not through
        // RemoteThreadSummaryCache, so this is the only place most remote
        // threads are ever named on this instance. Anything that later needs
        // a display name without paying for a peer round trip — the quit
        // dialog's blocker rows, for one — depends on this.
        //
        // Remembering a name is a side errand, never a reason to fail the
        // snapshot the operator actually asked for: the worst case of losing
        // it is a row that reads as a thread id somewhere else.
        try {
          remoteThreadSummaries.rememberThreadNames(
            federationTarget.instanceId,
            snapshot.threads,
            nameObservationSequence,
          );
        } catch (error) {
          logDebug("rememberRemoteThreadNames failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return await this.applyRemoteDirectoryViewerOverlays(
          snapshot,
          federationTarget.instanceId,
        );
      } catch (error) {
        if (!isFederationPeerUnavailableError(error)) {
          throw error;
        }
        const cached = this.remoteNavigationSnapshotCache.get(cacheKey);
        const fallback: NavigationSnapshot = cached ?? {
          backend: request.backend ?? "all",
          fetchedAt: Date.now(),
          federationTarget: request.federationTarget,
          unchanged: false,
          threads: [],
          inboxThreadKeys: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex",
            executionMode: "default",
          },
        };
        return await this.applyRemoteDirectoryViewerOverlays(
          {
            ...fallback,
            unchanged: false,
            threads: fallback.threads.map((thread) =>
              thread.federation
                ? {
                    ...thread,
                    federation: {
                      ...thread.federation,
                      peerStatus: "disconnected",
                    },
                  }
                : thread,
            ),
          },
          federationTarget.instanceId,
        );
      }
    }
    const backend: AppServerBackendScope = request.backend ?? "all";
    const threads = await getDesktopBackendRegistry().listThreads({
      backend: backend === "all" ? undefined : backend,
      callerReason: "navigation-snapshot",
      filter: request.filter,
      forceRefresh: request.forceRefresh,
    });
    const messagingBindingsByThreadKey = await buildMessagingBindingsByThreadKey(threads);
    const automationsByThreadKey = buildAutomationSummariesByThreadKey();
    const queuedExecutionModesByThreadKey = getDesktopBackendRegistry()
      .getQueuedExecutionModesSnapshot();
    const queuedTurnsByThreadKey = getDesktopBackendRegistry()
      .getQueuedTurnsSnapshot();
    const snapshot = await this.getOverlayStore().reconcileNavigationSnapshot({
      backend,
      automationsByThreadKey,
      fetchedAt: Date.now(),
      messagingBindingsByThreadKey,
      queuedExecutionModesByThreadKey,
      queuedTurnsByThreadKey,
      threads,
      workspaceRoots: resolveScratchProjectsRoots(),
    });
    await this.loadPrStatusRegistry();
    await this.threadPullRequestLookup.loadPrLookupRegistry();
    const inSettled = navigationSettledThreadResolver(snapshot);
    const readPlacement = backend !== "all" || request.filter?.trim() ? createThreadSettlementReader(this.getOverlayStore()) : undefined;
    const isActive = (thread: NavigationSnapshot["threads"][number]) => {
      const placement = readPlacement?.({ backend: thread.source, threadId: thread.id });
      return placement !== "settled" && placement !== "unknown" && !inSettled(thread)
        && !this.settledNavigationThreadKeys.has(buildThreadIdentityKey(thread.source, thread.id));
    };
    this.seedPrStatusRegistryFromThreads(snapshot.threads.filter(isActive));
    const canonicalSnapshot = this.applyCanonicalPrStatuses(snapshot.threads);
    const activeThreads = canonicalSnapshot.threads.filter(isActive);
    const replaceThreadPrAttachments =
      backend === "all" && !request.filter?.trim();
    await this.rememberThreadPrAttachments(activeThreads, {
      replace: replaceThreadPrAttachments,
      resolveUnattached: true,
    });
    const threadsWithPrimaryGitRepositories =
      this.applyPrimaryGitRepositories(canonicalSnapshot.threads);
    const primaryGitRepositoriesChanged =
      this.rememberPublishedPrimaryGitRepositories(
        threadsWithPrimaryGitRepositories,
        { replace: replaceThreadPrAttachments },
      );
    void this.getPrAutoDispatchCoordinator().resume();
    await this.directoryGitStatus.loadDirectoryGitStatusCache();
    const { directories: ownerDirectories } = await reconcileWindowsDirectoryAliases(snapshot.directories, snapshot.threads);
    for (const directory of ownerDirectories) {
      this.lastDirectoriesByKey.set(directory.key, directory);
    }
    const directories = await hydrateDirectoryLaunchpads(
      ownerDirectories.map((directory) => this.directoryGitStatus.applyCachedStatus(directory)),
    );
    const previousDirectories = this.previousDirectoriesByBackend.get(backend);
    const directoriesUnchanged = previousDirectories
      ? directoryStatusesEqual(previousDirectories, directories)
      : false;
    this.previousDirectoriesByBackend.set(backend, directories);
    this.directoryGitStatus.startDirectoryGitStatusRefresh({
      automatic: true,
      directories: navigationDirectoriesWithActiveDemand(ownerDirectories,
        new Set(canonicalSnapshot.threads.filter((thread) => !isActive(thread)).map((thread) => buildThreadIdentityKey(thread.source, thread.id)))),
      requestKey: getNavigationSnapshotRequestKey(request),
    });

    await this.loadThreadGitWorkingStateCache();
    this.rememberThreadWorktreePaths(activeThreads);
    this.rememberThreadPrRefreshContexts(activeThreads);
    this.syncPrPollingSchedulerState();
    const detachedPrsByThreadKey = await this.readDetachedPrsByThreadKey(
      activeThreads,
    );
    this.rememberPublishedPrCommitShas(
      activeThreads,
      detachedPrsByThreadKey,
    );
    const threadsWithWorkingState = await getDesktopBackendRegistry()
      .hydrateThreadGitWorkingStates(
        threadsWithPrimaryGitRepositories.map((thread) =>
          this.applyCachedWorktreeWorkingState(thread),
        ),
      );
    // The registry owns the one automatic fleet round shared by renderer,
    // messaging, and federated navigation. Focused, user, and event-driven
    // refreshes still use this window's single-worktree lane below.
    void getDesktopBackendRegistry()
      .refreshThreadGitWorkingStates(activeThreads)
      .catch((error) => {
        logDebug("worktreeWorkingStateRefresh:failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });

    const { stacks } = await this.stackReader.read(threadsWithWorkingState.filter(isActive), this.knownStackPullRequests(), undefined,
      (key) => this.stackThreadActivity(key), new StackReadObservation({}, { source: "owner-navigation" }));
    if (replaceThreadPrAttachments) this.publishedStacks = stacks;
    const memberships = stackMemberships(stacks, new Map(threadsWithWorkingState.filter(isActive)
      .map((thread) => [buildThreadIdentityKey(thread.source, thread.id), thread.prs ?? []])));
    const threadsWithStacks = threadsWithWorkingState.map((thread) => {
      const stacks = memberships.get(buildThreadIdentityKey(thread.source, thread.id));
      return stacks ? { ...thread, stacks } : thread;
    });
    const remotePins = await this.mergePinnedRemoteThreads();

    const registry = getDesktopBackendRegistry();
    const providerRefresh =
      backend === "all"
      && !request.filter?.trim()
      && typeof registry.getStartupProviderRefreshStatus === "function"
        ? registry.getStartupProviderRefreshStatus()
        : undefined;
    const responseWithoutLiveTokenMiser = {
      ...snapshot,
      threads: [...threadsWithStacks, ...remotePins.threads],
      // One unified ranking over local + remote rows: the local keys were
      // computed by this same function inside the reconcile, so re-ranking
      // the combined set preserves their order while letting a fresher
      // remote unread outrank stale local entries instead of always
      // trailing them.
      inboxThreadKeys:
        remotePins.threads.length === 0
          ? snapshot.inboxThreadKeys
          : rankInboxThreadKeys([
              ...threadsWithWorkingState,
              ...remotePins.threads,
            ]),
      directories: attachRemoteThreadsToLocalDirectories(
        directories,
        remotePins.threads,
      ),
      unchanged:
        snapshot.unchanged
        && directoriesUnchanged
        && !canonicalSnapshot.changed
        && !primaryGitRepositoriesChanged
        && !remotePins.changed,
      ...(providerRefresh ? { providerRefresh } : {}),
    };
    const response = typeof registry.withLiveTokenMiserNavigationSnapshot
      === "function"
      ? registry.withLiveTokenMiserNavigationSnapshot(
          responseWithoutLiveTokenMiser,
        )
      : responseWithoutLiveTokenMiser;
    if (
      backend === "all"
      && !request.filter?.trim()
    ) {
      // Creation-time visibility and append-rank decisions must see the same
      // merged local + viewer-owned remote pin list the renderer sees.
      getDesktopBackendRegistry().rememberCompleteNavigationSnapshot(response);
    }
    return response;
  }

  private async applyRemoteDirectoryViewerOverlays(
    snapshot: NavigationSnapshot,
    instanceId: string,
  ): Promise<NavigationSnapshot> {
    const overlays = await this.getOverlayStore().readRemoteDirectoryOverlays({
      instanceId,
    });
    let changed = false;
    const directories = snapshot.directories.map((directory) => {
      const collapsed = overlays[directory.key]?.directoryThreadsCollapsed;
      // The owner's Forge Automation stays on its rows; only the disclosure
      // is this viewer's own.
      if (collapsed === undefined || directory.directoryThreadsCollapsed === collapsed) {
        return directory;
      }
      changed = true;
      return { ...directory, directoryThreadsCollapsed: collapsed };
    });
    return changed
      ? {
          ...snapshot,
          directories,
          // The owner's unchanged hash does not include viewer-local state.
          unchanged: false,
        }
      : snapshot;
  }

  /**
   * Viewer-side remote thread pins, merged into the main window's snapshot.
   * Reachable owners serve their cached stamped rows (and refresh the
   * cached pin payload); unreachable owners fall back to the persisted
   * payload stamped with their current non-connected status so rows render
   * dimmed. The merge never awaits a peer — stale summaries refetch in the
   * background and land via `navigation/remoteThreadPins/changed`, so
   * navigation refresh latency stays independent of peer responsiveness.
   * The merged rows get their own change hash so a peer-side
   * title/PR/reaction/status change can never be suppressed by the local
   * `unchanged` optimization.
   */
  private async mergePinnedRemoteThreads(): Promise<{
    threads: NavigationThreadSummary[];
    changed: boolean;
  }> {
    let resolved: { threads: NavigationThreadSummary[] } = { threads: [] };
    try {
      const overlayStore = this.getOverlayStore();
      const pins =
        typeof overlayStore.listRemoteThreadPins === "function"
          ? await overlayStore.listRemoteThreadPins({ includeMountTokens: true })
          : [];
      if (pins.length > 0) {
        const cache = getThreadOwner().remoteThreadSummaries();
        const resolution = await cache.resolvePinnedThreads(pins);
        // The owner's pinnedRank describes ITS pinned section — carrying it
        // over would promote the row into the viewer's Pins section by a
        // foreign rank and wire the pin chip to an owner-side unpin. Replace
        // it with the VIEWER-owned rank from the pin row (usually absent):
        // pin or unpin locally and only the viewer knows. The remote-viewer
        // window path is untouched — owner semantics are correct there.
        const localRankByKey = new Map(
          pins.map((pin) => [
            federatedThreadIdentityKey(pin.ref),
            pin.localPinnedRank,
          ]),
        );
        resolved = {
          ...resolution,
          threads: resolution.threads.map(
            ({ pinnedRank: _pinnedRank, ...thread }) => {
              const localRank = localRankByKey.get(
                thread.federation?.ref
                  ? federatedThreadIdentityKey(thread.federation.ref)
                  : buildThreadIdentityKey(thread.source, thread.id),
              );
              return localRank ? { ...thread, pinnedRank: localRank } : thread;
            },
          ),
        };
        const mountsToRemove = archivedRemoteThreadPinMounts(
          pins,
          [...resolution.archived, ...(resolution.settled ?? [])],
        );
        if (mountsToRemove.length > 0) {
          const deleted = typeof overlayStore.removeRemoteThreadPins === "function"
            ? await overlayStore.removeRemoteThreadPins(mountsToRemove)
            : (await Promise.all(mountsToRemove.map(async (mount) =>
                (await overlayStore.removeRemoteThreadPin(mount)) ? mount : undefined))).filter(
                  (mount): mount is (typeof mountsToRemove)[number] => mount !== undefined);
          if (deleted.length > 0) {
            if (resolution.acknowledgeArchiveDeletions) {
              resolution.acknowledgeArchiveDeletions(deleted);
            } else {
              for (const mount of deleted) resolution.acknowledgeArchiveDeletion?.(mount);
            }
          }
        }
        if (resolution.refreshed.length > 0) {
          await this.getOverlayStore().updateRemoteThreadPinSnapshots(
            resolution.refreshed,
          );
        }
      }
    } catch (error) {
      appServerLog.warn("Pinned remote thread merge failed.", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const hash = JSON.stringify(
      resolved.threads.map((thread) => ({
        id: thread.id,
        source: thread.source,
        title: thread.title,
        updatedAt: thread.updatedAt,
        threadStatus: thread.threadStatus,
        inbox: thread.inbox,
        prs: thread.prs,
        federation: thread.federation,
        reactions: thread.reactions,
        parentThreadId: thread.parentThreadId,
        parentThreadBackend: thread.parentThreadBackend,
        parentThreadInstanceId: thread.parentThreadInstanceId,
        // Viewer-owned rank: a local pin/unpin must invalidate the snapshot.
        pinnedRank: thread.pinnedRank,
        // Directory-group membership derives from these; a peer-side project
        // change must invalidate the snapshot like a title change does.
        linkedDirectories: thread.linkedDirectories,
      })),
    );
    const changed = hash !== this.lastRemoteThreadPinsMergeHash;
    this.lastRemoteThreadPinsMergeHash = hash;
    return { threads: resolved.threads, changed };
  }

  async resolveEditCommitStates(
    request: ResolveEditCommitStatesRequest,
  ): Promise<ResolveEditCommitStatesResponse> {
    const acceptedPushedCommitShas = this.getPublishedPrCommitShasForWorktree(
      request.worktreePath,
    );
    // Coalesce identical in-flight requests (same worktree + groups) so an
    // overlapping renderer re-resolve doesn't spawn a second git burst — they
    // share one result.
    const requestKey = JSON.stringify({
      worktreePath: request.worktreePath,
      groups: request.groups,
      acceptedPushedCommitShas,
    });
    const pending = this.pendingEditCommitResolves.get(requestKey);
    if (pending) {
      return await pending;
    }

    const promise = getDesktopBackendRegistry()
      .resolveEditCommitStates(request.worktreePath, request.groups, {
        acceptedPushedCommitShas,
      })
      .then((states) => ({ states }));
    this.pendingEditCommitResolves.set(requestKey, promise);
    try {
      return await promise;
    } finally {
      this.pendingEditCommitResolves.delete(requestKey);
    }
  }

  async listWorktreeOtherChanges(
    request: ListWorktreeOtherChangesRequest,
  ): Promise<ListWorktreeOtherChangesResponse> {
    return await getDesktopBackendRegistry().listWorktreeOtherChanges(
      request.worktreePath,
      {
        excludePaths: request.excludePaths,
        maxFiles: request.maxFiles,
      },
    );
  }

  async getWorktreeOtherChangeDiff(
    request: GetWorktreeOtherChangeDiffRequest,
  ): Promise<GetWorktreeOtherChangeDiffResponse> {
    return await getDesktopBackendRegistry().getWorktreeOtherChangeDiff(
      request.worktreePath,
      request.path,
      { maxBytes: request.maxBytes },
    );
  }

  async listWorktreeUnpublishedCommits(
    request: ListWorktreeUnpublishedCommitsRequest,
  ): Promise<ListWorktreeUnpublishedCommitsResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      if (!request.backend || !request.threadId?.trim()) {
        throw new Error(
          "Remote unpublished commit reads require an owning thread identity.",
        );
      }
      return await getThreadOwner()
        .remoteBackend(request.federationTarget)
        .listWorktreeUnpublishedCommits({
          backend: request.backend,
          threadId: request.threadId,
          worktreePath: request.worktreePath,
          maxCommits: request.maxCommits,
          maxFilesPerCommit: request.maxFilesPerCommit,
        });
    }
    return await getDesktopBackendRegistry().listWorktreeUnpublishedCommits(
      request.worktreePath,
      {
        acceptedPushedCommitShas: this.getPublishedPrCommitShasForWorktree(
          request.worktreePath,
        ),
        maxCommits: request.maxCommits,
        maxFilesPerCommit: request.maxFilesPerCommit,
      },
    );
  }

  async readWorktreeImage(
    request: ReadWorktreeImageRequest,
  ): Promise<ReadWorktreeImageResponse> {
    return await readWorktreeImage(request);
  }

  async getWorktreeUnpublishedCommitDiff(
    request: GetWorktreeUnpublishedCommitDiffRequest,
  ): Promise<GetWorktreeUnpublishedCommitDiffResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      if (!request.backend || !request.threadId?.trim()) {
        throw new Error(
          "Remote unpublished commit reads require an owning thread identity.",
        );
      }
      return await getThreadOwner()
        .remoteBackend(request.federationTarget)
        .getWorktreeUnpublishedCommitDiff({
          backend: request.backend,
          threadId: request.threadId,
          worktreePath: request.worktreePath,
          commitSha: request.commitSha,
          path: request.path,
          maxBytes: request.maxBytes,
        });
    }
    return await getDesktopBackendRegistry().getWorktreeUnpublishedCommitDiff(
      request.worktreePath,
      request.commitSha,
      request.path,
      {
        acceptedPushedCommitShas: this.getPublishedPrCommitShasForWorktree(
          request.worktreePath,
        ),
        maxBytes: request.maxBytes,
      },
    );
  }

  private rememberThreadWorktreePaths(
    threads: NavigationSnapshot["threads"],
  ): void {
    for (const thread of threads) {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const worktreePath = this.resolveThreadWorkingStatePath(thread);
      if (worktreePath) {
        this.worktreePathByThreadKey.set(threadKey, worktreePath);
      } else {
        this.worktreePathByThreadKey.delete(threadKey);
      }
    }
  }

  private rememberThreadPrRefreshContexts(
    threads: NavigationSnapshot["threads"],
  ): void {
    for (const thread of threads) {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const contexts = resolveThreadPullRequestContexts(thread);
      if (contexts.length === 0) {
        this.prRefreshContextByThreadKey.delete(threadKey);
        continue;
      }
      this.prRefreshContextByThreadKey.set(threadKey, contexts);
    }
  }

  /**
   * `pullRequestMatchesRepositoryKey` for a thread's primary repository. A
   * checkout whose remote still uses a renamed repository's old name holds the
   * repository the forge reports PRs under, so once the forge has named it,
   * both sides compare under its current name.
   */
  private matchesPrimaryRepository(pr: PrSummary, primaryRepoKey: string | undefined): boolean {
    if (pullRequestMatchesRepositoryKey(pr, primaryRepoKey)) return true;
    if (!primaryRepoKey || !this.prRepositoryAliases.hasRenames()) return false;
    return pullRequestMatchesRepositoryKey(
      this.prRepositoryAliases.canonicalize(pr),
      this.prRepositoryAliases.canonicalizeRepositoryKey(primaryRepoKey),
    );
  }

  /** A primary repository key under the forge's current name. */
  private canonicalPrimaryRepoKey(primaryRepoKey: string | undefined): string | undefined {
    return primaryRepoKey && this.prRepositoryAliases.canonicalizeRepositoryKey(primaryRepoKey);
  }

  private setThreadPrAttachment(
    threadKey: string,
    attachment: ThreadPrAttachment | undefined,
  ): void {
    const identity = parseThreadIdentityKey(threadKey);
    // An in-flight lookup can finish after archive removed the subscription.
    if (attachment && identity && getDesktopBackendRegistry().getThreadInfo(identity)?.archived === true) attachment = undefined;
    const statusKey = (pr: PrSummary) => this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(pr));
    this.attachedThreadsByPrKey.set(threadKey, (attachment?.prs ?? []).map(statusKey));
    this.primaryPrThreadsByKey.set(threadKey, (this.settledNavigationThreadKeys.has(threadKey) ? [] : attachment?.prs ?? [])
      .filter((pr) => this.matchesPrimaryRepository(pr, attachment?.primaryRepoKey))
      .map(statusKey));
    this.explicitGithubThreadsByKey.set(threadKey, (attachment?.prs ?? [])
      .filter(isExplicitGithubAttachment).map(statusKey));
    if (attachment) this.attachedPrsByThreadKey.set(threadKey, attachment);
    else this.attachedPrsByThreadKey.delete(threadKey);
  }

  private async rememberThreadPrAttachments(
    threads: NavigationSnapshot["threads"],
    options: { replace: boolean; isCurrent?: () => boolean; resolveUnattached?: boolean;
      inventoryDemand?: { reusable: PrMetadataDemand; checkout: PrMetadataDemand } },
  ): Promise<void> {
    const inventoryConfig = options.inventoryDemand && createInventoryRemoteConfigReader();
    const primaryRepoResolutionByPath = new Map<string, Promise<string | undefined>>();
    const freshPrimaryRepoResolutionByPath = new Map<string, Promise<string | undefined>>();
    const storedRepositories = options.inventoryDemand
      ? threads.map((thread) => thread.prs?.length ? readStoredPrimaryThreadRepository(thread) : undefined)
      : undefined;
    const resolvePrimaryRepo = (thread: NavigationThreadSummary, index: number) => {
      if (options.isCurrent?.() === false) return undefined;
      if (!thread.prs?.length && (options.inventoryDemand || !options.resolveUnattached)) return undefined;
      const key = buildThreadIdentityKey(thread.source, thread.id);
      const previous = this.attachedPrsByThreadKey.get(key)?.workspace;
      const checkout = primaryCheckoutKey(thread);
      const wasParked = this.parkedPrWorkspaceKeys.has(key);
      const workspaceChanged = wasParked ? this.parkedPrWorkspaceKeys.get(key) !== checkout
        : previous !== undefined && primaryCheckoutKey(previous) !== checkout;
      if (!options.inventoryDemand) {
        return workspaceChanged && wasParked
          ? resolvePrimaryThreadRepoKey(thread, freshPrimaryRepoResolutionByPath, { fresh: true })
          : resolvePrimaryThreadRepoKey(thread, primaryRepoResolutionByPath);
      }
      const stored = storedRepositories?.[index];
      if (!stored || !thread.prs?.length) return undefined;
      const live = thread.prs.filter((pr) => !isTerminalPullRequest(pr));
      // Terminal attachments still need primary identity to arbitrate status
      // from peers. A saved origin can also name an unexpanded SSH alias.
      const unresolved = !stored.key || (live.length > 0
        && !live.some((pr) => this.matchesPrimaryRepository(pr, stored.key)));
      const demand = workspaceChanged || !inventoryConfig ? options.inventoryDemand.checkout : options.inventoryDemand.reusable;
      return workspaceChanged || (stored.canProbe && unresolved)
        ? prGitSubprocessCaller.run("pr-owner-navigation-inventory", () =>
            resolvePrimaryThreadRepoKey(thread, workspaceChanged ? freshPrimaryRepoResolutionByPath : primaryRepoResolutionByPath, {
              demand, ...(workspaceChanged ? { fresh: true } : { inventoryConfig }),
            }))
        : stored.key;
    };
    let primaryRepoKeys: Array<string | undefined>;
    if (options.inventoryDemand) {
      // Keep a bounded number of checkout reads in the priority queue even
      // when the owner lists thousands of attached threads at startup.
      primaryRepoKeys = [];
      const reads = new IterableMapper(threads.entries(), async ([index, thread]) => ({
        index,
        key: await resolvePrimaryRepo(thread, index),
      }), { concurrency: 32, maxUnread: 32 });
      // Reads can finish out of order. Keep each result with its original thread.
      for await (const { index, key } of reads) primaryRepoKeys[index] = key;
    } else {
      primaryRepoKeys = await Promise.all(threads.map(resolvePrimaryRepo));
    }
    const liveThreadKeys = new Set<string>();
    const candidates: Array<{ backend: AppServerBackendKind; threadId: string; prKeys: string[] }> = [];
    let populatedAnyPrs = false;
    for (const [index, thread] of threads.entries()) {
      if (options.isCurrent && !options.isCurrent()) return;
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      liveThreadKeys.add(threadKey);
      const stored = storedRepositories?.[index];
      const current = stored && readStoredPrimaryThreadRepository(thread);
      // A checkout read can supersede inventory while the rest of the batch
      // is still running. A new conclusive absence also replaces an old key.
      const primaryRepoKey = current?.conclusiveSampleOrder !== undefined
        && current.conclusiveSampleOrder > (stored?.conclusiveSampleOrder ?? 0) ? current.key : primaryRepoKeys[index];
      if (thread.prs && thread.prs.length > 0) populatedAnyPrs = true;
      this.setThreadPrAttachment(threadKey, {
        backend: thread.source,
        workspace: { gitOriginUrl: thread.gitOriginUrl, linkedDirectories: thread.linkedDirectories },
        ...(primaryRepoKey ? { primaryRepoKey } : {}),
        prs: thread.prs ?? [],
      });
      if (!this.settledNavigationThreadKeys.has(threadKey)) this.parkedPrWorkspaceKeys.delete(threadKey);
      candidates.push({
        backend: thread.source,
        threadId: thread.id,
        prKeys: this.autoFixCandidatePrKeys(thread.prs ?? [], primaryRepoKey),
      });
    }
    if (options.replace) {
      for (const threadKey of this.attachedPrsByThreadKey.keys()) {
        if (options.isCurrent && !options.isCurrent()) return;
        if (!liveThreadKeys.has(threadKey)) {
          this.setThreadPrAttachment(threadKey, undefined);
          // Park existing durable election membership. It cannot win while
          // Settled, and reactivation reconciles it with the current checkout.
          if (this.settledNavigationThreadKeys.has(threadKey)) continue;
          const identity = parseThreadIdentityKey(threadKey);
          if (identity) {
            candidates.push({ ...identity, prKeys: [] });
          }
        }
      }
    }
    if (options.isCurrent && !options.isCurrent()) return;
    if (populatedAnyPrs) this.reconcileOpenMergeTodosWithKnownTerminalPrs();
    this.publishPrAutoFixCandidateChanges(
      await this.getOverlayStore().syncThreadPrAutoDispatchCandidatesBatch({ threads: candidates, now: Date.now() }),
    );
  }

  private async rememberThreadPrAttachmentUpdate(params: {
    backend: AppServerBackendKind;
    threadId: string;
    prs: PrSummary[];
    primaryRepoKey?: string;
  }): Promise<void> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const current = this.attachedPrsByThreadKey.get(threadKey);
    if (this.settledNavigationThreadKeys.has(threadKey)) return;
    const knownPrimaryRepoKey = params.primaryRepoKey ?? current?.primaryRepoKey;
    // Write the PR list before any await so overlapping updates keep their
    // arrival order.
    this.setThreadPrAttachment(
      threadKey,
      {
        ...current,
        backend: params.backend,
        prs: params.prs,
        ...(knownPrimaryRepoKey ? { primaryRepoKey: knownPrimaryRepoKey } : {}),
      },
    );
    if (params.prs.length > 0) this.reconcileOpenMergeTodosWithKnownTerminalPrs();
    if (params.prs.length > 0 && !knownPrimaryRepoKey) {
      const primaryRepoKey = (await this.resolveUncachedPrimaryRepository(params))?.key;
      // Patch only the key onto whatever list is now current. A refresh may
      // have supplied a key, or dropped the thread, while this resolved.
      const latest = this.attachedPrsByThreadKey.get(threadKey);
      if (primaryRepoKey && latest && latest.workspace === current?.workspace && !latest.primaryRepoKey) {
        this.setThreadPrAttachment(threadKey, { ...latest, primaryRepoKey });
      }
    }
    await this.syncThreadPrAutoDispatchCandidates(params);
  }

  /**
   * The owner navigation refresh normally supplies a thread's primary
   * repository. A thread created mid-session can attach and watch a PR before
   * that refresh lists it; without this, its PR would not count as primary
   * and the watch tool would refuse it until the next refresh.
   */
  private async resolveUncachedPrimaryRepository(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }, demand?: PrMetadataDemand, overlay?: ThreadOverlayState, fresh = false) {
    const registry = getDesktopBackendRegistry();
    const summary = registry.getCachedNavigationThread?.(params)
      ?? registry.getCachedThreadSummary?.(params)
      ?? this.attachedPrsByThreadKey.get(buildThreadIdentityKey(params.backend, params.threadId))?.workspace;
    overlay ??= await this.getOverlayStore().getThreadOverlayState(params);
    const linkedDirectories = mergeThreadLinkedDirectories([
      ...(summary?.linkedDirectories ?? []),
      ...(overlay?.extraLinkedDirectories ?? []),
    ]);
    if (!summary && linkedDirectories.length === 0) return undefined;
    const workspace = {
      gitOriginUrl: summary?.gitOriginUrl,
      linkedDirectories,
    };
    let sampleOrder: number | undefined;
    const key = await resolvePrimaryThreadRepoKey(workspace, undefined, demand ? {
      demand, confirmEmpty: true, ...(fresh ? { fresh } : {}),
      onOriginSample: (order) => { sampleOrder = order; },
    } : undefined);
    return { key, workspace, sampleOrder };
  }

  /** Repository authority for forge rules, resolved from the current workspace. */
  async resolvePrimaryGitRepository(backend: AppServerBackendKind, threadId: string): Promise<string | undefined> {
    return this.canonicalPrimaryRepoKey((await this.resolveUncachedPrimaryRepository(
      { backend, threadId }, { priority: () => PR_METADATA_PRIORITY.selected },
    ))?.key);
  }

  readPrimaryGitRepository(backend: AppServerBackendKind, threadId: string): string | undefined {
    return this.canonicalPrimaryRepoKey(
      this.attachedPrsByThreadKey.get(buildThreadIdentityKey(backend, threadId))?.primaryRepoKey,
    );
  }

  private applyPrimaryGitRepositories(
    threads: NavigationSnapshot["threads"],
  ): NavigationSnapshot["threads"] {
    return threads.map((thread) => {
      const primaryGitRepository = this.canonicalPrimaryRepoKey(this.attachedPrsByThreadKey.get(
        buildThreadIdentityKey(thread.source, thread.id),
      )?.primaryRepoKey);
      return primaryGitRepository
        ? { ...thread, primaryGitRepository }
        : thread;
    });
  }

  private rememberPublishedPrimaryGitRepositories(
    threads: NavigationSnapshot["threads"],
    options: { replace: boolean },
  ): boolean {
    const liveThreadKeys = new Set<string>();
    let changed = false;
    for (const thread of threads) {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const primaryGitRepository = thread.primaryGitRepository;
      liveThreadKeys.add(threadKey);
      if (
        !this.publishedPrimaryGitRepositoriesByThreadKey.has(threadKey)
        || this.publishedPrimaryGitRepositoriesByThreadKey.get(threadKey) !==
          primaryGitRepository
      ) {
        changed = true;
        this.publishedPrimaryGitRepositoriesByThreadKey.set(
          threadKey,
          primaryGitRepository,
        );
      }
    }
    if (options.replace) {
      for (const threadKey of this.publishedPrimaryGitRepositoriesByThreadKey.keys()) {
        if (!liveThreadKeys.has(threadKey)) {
          changed = true;
          this.publishedPrimaryGitRepositoriesByThreadKey.delete(threadKey);
        }
      }
    }
    return changed;
  }

  /**
   * The PRs a thread stands for in Auto-fix election: those of its primary
   * repository, less any the operator switched off for this thread alone.
   */
  private autoFixCandidatePrKeys(prs: PrSummary[], primaryRepoKey: string | undefined): string[] {
    return prs
      .filter((pr) => pr.autoFixOff !== true && this.matchesPrimaryRepository(pr, primaryRepoKey))
      .map(getPrStatusKey);
  }

  private async syncThreadPrAutoDispatchCandidates(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<PrAutoDispatchCandidateChange[]> {
    const attachment = this.attachedPrsByThreadKey.get(
      buildThreadIdentityKey(params.backend, params.threadId),
    );
    const prKeys = attachment
      ? this.autoFixCandidatePrKeys(attachment.prs, attachment.primaryRepoKey)
      : [];
    const changes = await this.getOverlayStore().syncThreadPrAutoDispatchCandidates({
      ...params,
      prKeys,
      now: Date.now(),
    });
    this.publishPrAutoFixCandidateChanges(changes);
    return changes;
  }

  /**
   * Auto-fix candidacy changed after a window may have listed it. Each
   * thread holding an affected PR re-lists: one thread's candidacy can move
   * another between active and handled by another thread.
   */
  private publishPrAutoFixCandidateChanges(
    changes: PrAutoDispatchCandidateChange[] | undefined,
  ): void {
    if (!changes?.length) return;
    void (async () => {
      const prKeys = new Set(changes.map((change) => change.prKey));
      const holders = (await this.getOverlayStore().listPrAutoDispatchCandidates())
        .filter((candidate) => prKeys.has(candidate.prKey));
      const threads = new Map<string, { backend: AppServerBackendKind; threadId: string }>();
      for (const thread of [...changes, ...holders]) {
        threads.set(buildThreadIdentityKey(thread.backend, thread.threadId), {
          backend: thread.backend,
          threadId: thread.threadId,
        });
      }
      await this.publishPrWatchesUpdated([...threads.values()], { ciWatchMarksChanged: false });
    })().catch((error: unknown) => {
      appServerLog.warn("failed to publish Auto-fix candidate change", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * These PRs merged, closed or reopened. Auto-fix on each one changes
   * between live and idle, so every thread holding it re-lists.
   */
  private publishPrAutoFixPrEndedChanges(prKeys: ReadonlySet<string>): void {
    if (prKeys.size === 0 || !this.backgroundPrPollingEnabled || !this.prAutoDispatchAllowed) return;
    void (async () => {
      const holders = (await this.getOverlayStore().listPrAutoDispatchCandidates())
        .filter((candidate) => prKeys.has(candidate.prKey));
      await this.publishPrWatchesUpdated(holders.map((holder) => ({
        backend: holder.backend,
        threadId: holder.threadId,
      })), { ciWatchMarksChanged: false });
    })().catch((error: unknown) => {
      appServerLog.warn("failed to publish Auto-fix PR end", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /** Recheck the checkout and its own attachments on the action path. */
  private async readPrimaryAttachedPrs(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }, fresh = true, includeExplicitGithub = false): Promise<{ overlay: ThreadOverlayState | undefined; prs: PrSummary[]; primaryRepoKey?: string }> {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const before = this.attachedPrsByThreadKey.get(threadKey);
    const overlay = await this.getOverlayStore().getThreadOverlayState(params);
    if (!overlay?.prs?.length) return { overlay, prs: [] };
    const demand = { priority: () => PR_METADATA_PRIORITY.selected };
    const repository = await this.resolveUncachedPrimaryRepository(params, demand, overlay, fresh);
    const primaryRepoKey = repository?.key;
    const prs = await this.canonicalizeStoredPullRequests(overlay.prs, demand);
    const latest = this.attachedPrsByThreadKey.get(threadKey);
    if (before && (!latest || (before.workspace && latest.workspace
      && primaryCheckoutKey(before.workspace) !== primaryCheckoutKey(latest.workspace)))) {
      return { overlay, prs: [] };
    }
    const updatedKeys = latest && latest !== before
      ? new Set(latest.prs.map((pr) => this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(pr))))
      : undefined;
    // The action uses its own checkout result. Polling may already have a
    // newer conclusive origin or a newer confirmation that origin is absent.
    let pollingRepoKey = primaryRepoKey;
    if (repository?.sampleOrder !== undefined) {
      const observed = readStoredPrimaryThreadRepository(repository.workspace);
      if ((observed.conclusiveSampleOrder ?? 0) > repository.sampleOrder) pollingRepoKey = observed.key;
    }
    this.setThreadPrAttachment(threadKey, {
      backend: params.backend, ...latest,
      // An explicit attach can precede navigation's next inventory. Publish
      // the owner read unless an attachment event overtook it during lookup.
      prs: latest && (latest !== before || !includeExplicitGithub) ? latest.prs : prs,
      primaryRepoKey: pollingRepoKey,
    });
    return { overlay, primaryRepoKey, prs: prs.filter((pr) =>
      (this.matchesPrimaryRepository(pr, primaryRepoKey) || (includeExplicitGithub && isExplicitGithubAttachment(pr)))
        && (!updatedKeys || updatedKeys.has(getPrStatusKey(pr))),
    ) };
  }

  /**
   * The thread's checkout head when it is past the PR head the status cache
   * holds, else undefined. Git failures read as undefined.
   */
  private async readPushedPrHeadSha(params: {
    backend: AppServerBackendKind;
    threadId: string;
    pr: PrSummary;
    headSha: string;
    overlay: ThreadOverlayState | undefined;
  }): Promise<string | undefined> {
    const summary = getDesktopBackendRegistry().getCachedThreadSummary(params);
    const directories = params.pr.linkedDirectoryPaths?.length
      ? params.pr.linkedDirectoryPaths
      : resolveThreadPullRequestDirectoryPaths({
          linkedDirectories: [
            ...(summary?.linkedDirectories ?? []),
            ...(params.overlay?.extraLinkedDirectories ?? []),
          ],
        });
    return await readLocalHeadPastPrHead({
      directories: directories.slice(0, 4),
      cachedHeadSha: params.headSha,
      ...(params.pr.headRefName ? { headRefName: params.pr.headRefName } : {}),
    });
  }

  private primaryAttachedPrsForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
    prs: PrSummary[];
  }): PrSummary[] {
    const attachment = this.attachedPrsByThreadKey.get(
      buildThreadIdentityKey(params.backend, params.threadId),
    );
    return params.prs.filter((pr) =>
      this.matchesPrimaryRepository(pr, attachment?.primaryRepoKey),
    );
  }

  private async isPrimaryPrAttached(params: {
    backend: AppServerBackendKind;
    threadId: string;
    prKey: string;
  }, fresh = true): Promise<boolean> {
    const { prs } = await this.readPrimaryAttachedPrs(params, fresh);
    return prs.some((pr) => getPrStatusKey(pr) === this.prRepositoryAliases.canonicalizeKey(params.prKey));
  }

  private applyPrStatusesToAttachments(prs: readonly PrSummary[]): void {
    const updates = new Map<string, PrSummary>();
    const threads = new Set<string>();
    for (const pr of prs) {
      const key = this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(pr));
      const status = this.prStatusRegistry.get(key)?.pr ?? this.prRepositoryAliases.canonicalize(pr);
      updates.set(key, status);
      for (const thread of this.attachedThreadsByPrKey.get(key) ?? []) threads.add(thread);
    }
    for (const thread of threads) {
      const attachment = this.attachedPrsByThreadKey.get(thread);
      if (!attachment) continue;
      const rows = attachment.prs.map((candidate) => {
        const pr = updates.get(this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(candidate)));
        return pr ? normalizePrSummary({
          ...pr,
          linkedDirectoryPaths: candidate.linkedDirectoryPaths,
          ...pullRequestAttachmentIntent(candidate),
        }) : candidate;
      });
      this.attachedPrsByThreadKey.set(thread, { ...attachment, prs: rows });
    }
  }

  private async readDetachedPrsByThreadKey(
    threads: NavigationSnapshot["threads"],
  ): Promise<Map<string, PrSummary[]>> {
    const threadIdsByBackend = new Map<AppServerBackendKind, Set<string>>();
    for (const thread of threads) {
      const threadIds = threadIdsByBackend.get(thread.source) ?? new Set<string>();
      threadIds.add(thread.id);
      threadIdsByBackend.set(thread.source, threadIds);
    }

    const detachedPrsByThreadKey = new Map<string, PrSummary[]>();
    await Promise.all(
      [...threadIdsByBackend.entries()].map(async ([backend, threadIds]) => {
        const detached = this.getOverlayStore().readDetachedThreadPullRequests({
          backend,
          threadIds: [...threadIds],
        });
        for (const [threadId, prs] of Object.entries(detached)) {
          if (prs.length) {
            detachedPrsByThreadKey.set(
              buildThreadIdentityKey(backend, threadId),
              prs,
            );
          }
        }
      }),
    );
    return detachedPrsByThreadKey;
  }

  private rememberPublishedPrCommitShas(
    threads: NavigationSnapshot["threads"],
    detachedPrsByThreadKey: Map<string, PrSummary[]> = new Map(),
  ): void {
    for (const thread of threads) {
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      this.rememberPublishedPrCommitShasForThread({
        backend: thread.source,
        threadId: thread.id,
        worktreePath: this.resolveThreadWorkingStatePath(thread),
        prs: thread.prs ?? [],
        detachedPrs: detachedPrsByThreadKey.get(threadKey) ?? [],
      });
    }
  }

  private removePublishedPrCommitsForThread(threadKey: string): void {
    const previous = this.publishedPrCommitsByThread.get(threadKey);
    if (!previous) {
      return;
    }
    this.publishedPrCommitsByThread.delete(threadKey);
    const keys = this.publishedPrThreadKeysByWorktree.get(previous.worktreePath);
    if (keys) {
      keys.delete(threadKey);
      if (keys.size === 0) {
        this.publishedPrThreadKeysByWorktree.delete(previous.worktreePath);
      }
    }
  }

  private rememberPublishedPrCommitShasForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
    worktreePath?: string;
    prs: PrSummary[];
    detachedPrs?: PrSummary[];
  }): string | undefined {
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const worktreePath = params.worktreePath?.trim()
      || this.worktreePathByThreadKey.get(threadKey);
    if (!worktreePath) {
      this.removePublishedPrCommitsForThread(threadKey);
      return undefined;
    }
    const attachedPrs = this.canonicalizePrs(params.prs);
    const detachedPrs = this.canonicalizePrs(params.detachedPrs ?? []);
    if (attachedPrs.length === 0 && detachedPrs.length === 0) {
      this.removePublishedPrCommitsForThread(threadKey);
      return worktreePath;
    }
    const previous = this.publishedPrCommitsByThread.get(threadKey);
    if (previous && previous.worktreePath !== worktreePath) {
      const prevKeys = this.publishedPrThreadKeysByWorktree.get(previous.worktreePath);
      if (prevKeys) {
        prevKeys.delete(threadKey);
        if (prevKeys.size === 0) {
          this.publishedPrThreadKeysByWorktree.delete(previous.worktreePath);
        }
      }
    }
    this.publishedPrCommitsByThread.set(threadKey, {
      worktreePath,
      attachedPrs,
      detachedPrs,
    });
    let keys = this.publishedPrThreadKeysByWorktree.get(worktreePath);
    if (!keys) {
      keys = new Set<string>();
      this.publishedPrThreadKeysByWorktree.set(worktreePath, keys);
    }
    keys.add(threadKey);
    return worktreePath;
  }

  private getWorktreePrHints(worktreePath: string): {
    acceptedPushedCommitShas: string[];
    openPrBaseHints: OpenPrBaseHint[];
  } {
    const accepted = new Set<string>();
    const attachedPrs: PrSummary[] = [];
    const normalizedWorktreePath = worktreePath.trim();
    const cachedHeadCommit = getDesktopBackendRegistry()
      .getThreadGitWorkingStateCache()
      .get(normalizedWorktreePath)
      ?.gitWorkingState
      ?.headCommit;
    if (cachedHeadCommit) {
      for (const sha of publishedPrCommitShas([
        ...this.prStatusRegistry.atHead(cachedHeadCommit),
      ])) {
        accepted.add(sha);
      }
    }
    const threadKeys = this.publishedPrThreadKeysByWorktree.get(normalizedWorktreePath);
    if (!threadKeys) {
      return { acceptedPushedCommitShas: [...accepted], openPrBaseHints: [] };
    }
    for (const threadKey of threadKeys) {
      const entry = this.publishedPrCommitsByThread.get(threadKey);
      if (!entry || entry.worktreePath !== normalizedWorktreePath) {
        continue;
      }
      const canonicalAttached = entry.attachedPrs.length > 0
        ? this.canonicalizePrs(entry.attachedPrs)
        : [];
      const canonicalDetached = entry.detachedPrs.length > 0
        ? this.canonicalizePrs(entry.detachedPrs)
        : [];
      for (const sha of publishedPrCommitShas([
        ...canonicalAttached,
        ...canonicalDetached,
      ])) {
        accepted.add(sha);
      }
      if (canonicalAttached.length > 0) {
        attachedPrs.push(...canonicalAttached);
      }
    }
    return {
      acceptedPushedCommitShas: [...accepted],
      openPrBaseHints: openPrBaseHints(attachedPrs),
    };
  }

  private getPublishedPrCommitShasForWorktree(worktreePath: string): string[] {
    return this.getWorktreePrHints(worktreePath).acceptedPushedCommitShas;
  }

  private applyCachedWorktreeWorkingState(
    thread: NavigationSnapshot["threads"][number],
  ): NavigationSnapshot["threads"][number] {
    const worktreePath = this.resolveThreadWorkingStatePath(thread);
    const cached = worktreePath
      ? getDesktopBackendRegistry()
          .getThreadGitWorkingStateCache()
          .get(worktreePath)
      : undefined;
    // Threads arrive without working state (the enricher no longer computes
    // it), so hydration only ever adds the cached value. A worktree the cache
    // doesn't know about yet shows no chips until the background probe lands.
    if (cached) {
      return {
        ...thread,
        gitWorkingStateFetchedAt: cached.fetchedAt,
        ...(cached.gitWorkingState
          ? { gitWorkingState: cached.gitWorkingState }
          : {}),
      };
    }
    return thread;
  }

  private resolveThreadWorkingStatePath(
    thread: Pick<
      NavigationSnapshot["threads"][number],
      "projectKey" | "linkedDirectories"
    >,
  ): string | undefined {
    const projectKey = thread.projectKey?.trim();
    if (projectKey) {
      return projectKey;
    }

    for (const directory of thread.linkedDirectories ?? []) {
      const worktreePath = directory.worktreePath?.trim();
      if (worktreePath) {
        return worktreePath;
      }
    }

    for (const directory of thread.linkedDirectories ?? []) {
      if (directory.kind !== "local") {
        continue;
      }
      const directoryPath = directory.path?.trim();
      if (directoryPath) {
        return directoryPath;
      }
    }

    return undefined;
  }

  refreshDirectoryGitStatusesForKeys(request: RefreshDirectoryGitStatusesRequest): Promise<RefreshDirectoryGitStatusesResponse> {
    return this.directoryGitStatus.refreshDirectoryGitStatusesForKeys(request);
  }

  writeDirectoryGitStatusEntry(
    params: Parameters<DesktopDirectoryGitStatus["writeDirectoryGitStatusEntry"]>[0],
  ): Promise<void> {
    return this.directoryGitStatus.writeDirectoryGitStatusEntry(params);
  }

  forgetDirectoryGitStatus(directoryKey: string): void {
    this.directoryGitStatus.forgetDirectoryStatus(directoryKey);
    this.lastDirectoriesByKey.delete(directoryKey);
  }

  /**
   * The registry owns the cache both refresh lanes read. This window's lane
   * used to keep a second copy, loaded exactly once and never re-read, so a
   * registry-lane probe landing after startup was invisible here: the stale
   * pre-stamp from `applyCachedWorktreeWorkingState` satisfied the registry's
   * own `if (thread.gitWorkingState)` short-circuit and the newer value was
   * dropped.
   */
  private async loadThreadGitWorkingStateCache(): Promise<void> {
    await getDesktopBackendRegistry().loadThreadGitWorkingStateCache();
  }

  /**
   * Schedule focused, user-triggered, and event-triggered probes through the
   * registry's shared per-worktree owner. Automatic and focused probes cannot
   * race, and one fresh focused follow-up queues behind an older fleet probe.
   */
  private startWorktreeWorkingStateRefresh(params: {
    worktreePaths: string[];
    force?: boolean;
    userAction?: boolean;
  }): number {
    const worktreePaths =
      this.selectWorktreeWorkingStateRefreshCandidates(params);
    if (worktreePaths.length === 0) {
      return 0;
    }

    const registry = getDesktopBackendRegistry();
    let scheduled = 0;
    for (const worktreePath of worktreePaths) {
      const { acceptedPushedCommitShas, openPrBaseHints } =
        this.getWorktreePrHints(worktreePath);
      if (registry.scheduleWorktreeGitWorkingStateRefresh({
        worktreePath,
        ...(params.userAction ? { userAction: true } : {}),
        acceptedPushedCommitShas,
        ...(openPrBaseHints.length > 0 ? { openPrBaseHints } : {}),
      })) {
        scheduled += 1;
      }
    }
    return scheduled;
  }

  async refreshThreadGitWorkingState(
    request: RefreshThreadGitWorkingStateRequest,
  ): Promise<RefreshThreadGitWorkingStateResponse> {
    return recorder ? recorder.refresh("git.status", "demand", () => this.observeRefreshThreadGitWorkingState(request))
      : this.observeRefreshThreadGitWorkingState(request);
  }

  private async observeRefreshThreadGitWorkingState(
    request: RefreshThreadGitWorkingStateRequest,
  ): Promise<RefreshThreadGitWorkingStateResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      return await this.refreshRemoteThreadGitWorkingState(
        request,
        request.federationTarget,
      );
    }
    await getDesktopBackendRegistry().refreshThreadDirectoryRelationship(request);
    const threadKey = buildThreadIdentityKey(request.backend, request.threadId);
    const worktreePath = this.worktreePathByThreadKey.get(threadKey);
    if (!worktreePath) {
      return { scheduled: false };
    }

    await this.loadThreadGitWorkingStateCache();
    const force = request.trigger === "user";
    return {
      scheduled: this.startWorktreeWorkingStateRefresh({
        worktreePaths: [worktreePath],
        force,
        userAction: request.trigger === "user",
      }) > 0,
    };
  }

  /**
   * The owner's Git info store decides whether a request probes: its cache,
   * focused-refresh coalescing, and user-refresh budget all live there. The
   * viewer learns the result from the owner's forwarded
   * `navigation/threadGitWorkingState/updated`, which fires only on change.
   */
  private async refreshRemoteThreadGitWorkingState(
    request: RefreshThreadGitWorkingStateRequest,
    federationTarget: FederationRemoteTarget,
  ): Promise<RefreshThreadGitWorkingStateResponse> {
    const federationRuntime = getThreadOwner();
    // Capabilities can survive a disconnect in remembered peer metadata.
    // Hover and scheduled refreshes stay silent until the owner reconnects.
    const connected = federationRuntime.connectedPeerTargets().some(
      (peer) => peer.target.instanceId === federationTarget.instanceId,
    );
    if (
      !connected
      || !federationRuntime.remoteTargetSupportsCapability(
        federationTarget,
        "thread_navigation",
      )
    ) {
      return { scheduled: false };
    }
    try {
      return await federationRuntime
        .remoteBackend(federationTarget)
        .refreshThreadGitWorkingState({
          backend: request.backend,
          threadId: request.threadId,
          trigger: request.trigger,
        });
    } catch (error) {
      // The route can disappear after the connected-peer check, and an owner
      // from before this method cannot take it.
      if (
        isFederationPeerUnavailableError(error)
        || isFederationMethodNotFoundError(error)
      ) {
        return { scheduled: false };
      }
      throw error;
    }
  }

  /**
   * Focused and user-triggered lanes name one worktree and want it now. The
   * registry owns automatic fleet selection and coalescing.
   */
  private selectWorktreeWorkingStateRefreshCandidates(params: {
    worktreePaths: string[];
    force?: boolean;
  }): string[] {
    return selectStaleWorktreeWorkingStatePaths({
      cache: getDesktopBackendRegistry().getThreadGitWorkingStateCache(),
      ...(params.force ? { force: true } : {}),
      worktreePaths: params.worktreePaths,
    });
  }

  /**
   * React to turn/command-completion events by refreshing the affected
   * thread's working-state chips, so a commit/edit made by the agent updates
   * the dirty/unpushed chips without waiting for the next snapshot re-fetch.
   * Filters out our own published notifications (and the directory-status
   * sibling) to avoid a publish→listen loop.
   */
  handleAgentEventForWorkingState(event: AgentEvent): void {
    const method = event.notification.method as string;
    if (
      method !== "turn/completed" &&
      method !== "turn/failed" &&
      method !== "turn/cancelled" &&
      method !== "item/completed" &&
      method !== "thread/branch/updated"
    ) {
      return;
    }

    const params = event.notification.params as {
      branch?: string;
      threadId?: string;
      item?: { command?: string };
    };
    const threadId = params.threadId?.trim();
    if (!threadId) {
      return;
    }

    // A command item only matters here when it mutated git state; a turn
    // ending or expected-branch adoption always warrants a re-probe.
    if (method === "item/completed") {
      const command = params.item?.command;
      if (!command || !commandLooksLikeGitMutation(command)) {
        return;
      }
    }

    const threadKey = buildThreadIdentityKey(event.backend, threadId);
    if (method === "thread/branch/updated") {
      const branch = params.branch?.trim();
      const existingContexts = this.prRefreshContextByThreadKey.get(threadKey);
      if (branch && existingContexts) {
        this.prRefreshContextByThreadKey.set(
          threadKey,
          existingContexts.map((context) =>
            context.branchScoped ? context : { ...context, branch },
          ),
        );
      }
    }

    const worktreePath = this.worktreePathByThreadKey.get(threadKey);
    if (worktreePath) {
      getDesktopBackendRegistry().invalidateWorktreeWorkingState(worktreePath);
      void this.loadThreadGitWorkingStateCache().then(() => {
        this.startWorktreeWorkingStateRefresh({
          worktreePaths: [worktreePath],
          force: true,
        });
      });
    }

    if (method === "turn/completed" || method === "thread/branch/updated") {
      if (method === "turn/completed") {
        // A finished turn is real activity on this thread even when it is off
        // screen — thaw its PRs if the poller had iceboxed them.
        this.prPollingScheduler?.noteThreadInteraction([threadKey]);
      }

      // Codex can publish turn/completed before its asynchronous branch
      // adoption finishes. Refresh again from the causally newer branch event
      // so a PR created on that branch does not wait for thread selection.
      const prContexts = this.prRefreshContextByThreadKey.get(threadKey);
      if (prContexts?.length) {
        for (const prContext of prContexts) {
          void this.refreshThreadPullRequests({
            ...prContext,
            provider: "github.com",
            trigger: "post-turn",
          }).catch((error) => {
            appServerLog.warn("turn-boundary PR refresh failed", {
              method,
              threadId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }
    }
  }

  handleAgentEventForPrAttachments(event: AgentEvent): void {
    if (event.notification.method === "thread/started" && event.notification.params.navigationChanged === false) return;
    if (event.federationTarget && isRemoteFederationTarget(event.federationTarget)) return;
    if (event.notification.method === "thread/archived") {
      const key = buildThreadIdentityKey(event.backend, event.notification.params.threadId);
      this.setThreadPrAttachment(key, undefined);
      this.parkedPrWorkspaceKeys.delete(key);
    }
    if (["navigation/providerThreads/refreshed", "thread/started", "thread/archived", "thread/unarchived",
      "thread/settled/updated", "thread/lock/updated", "thread/pin/added", "thread/snooze/updated",
      "navigation/threadDirectories/updated", "navigation/directory/removed", "thread/parent/set", "thread/parent/cleared",
      "thread/branch/updated"].includes(event.notification.method)) {
      if (this.ownerNavigationActive) void this.refreshOwnerNavigationMetadata().catch((error) => {
        appServerLog.warn("failed to refresh owner navigation metadata", { error: String(error) });
      });
      return;
    }
    if (event.notification.method !== "thread/pullRequests/updated") return;
    this.invalidateOwnerNavigationMetadata();
    const params = event.notification.params as {
      threadId: string;
      prs: PrSummary[];
    };
    void this.rememberThreadPrAttachmentUpdate({
      backend: event.backend,
      threadId: params.threadId,
      prs: params.prs,
    }).catch((error) => {
      appServerLog.warn("failed to reconcile PR automation candidates", {
        backend: event.backend,
        threadId: params.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private workflows?: WorkflowService;

  scriptWorkbench(request: import("@pwragent/shared/script-workbench").ScriptWorkbenchRequest) {
    if (!this.workflows) throw new Error("Scripts require an active profile.");
    return this.workflows.scriptWorkbench(request);
  }

  async workflow(request: import("@pwragent/shared/workflow-setup").WorkflowDesktopRequest) {
    if (!this.workflows) throw new Error("Workflows require an active profile.");
    if (request.operation === "workflow_forge_routing") {
      const attachments = new Map<string, Map<string, PrSummary>>();
      return readForgeRouting(request.args, {
        workflows: this.workflows,
        index: this.primaryPrThreadsByKey,
        registry: getDesktopBackendRegistry(),
        store: this.getOverlayStore(),
        polling: this.backgroundPrPollingEnabled,
        autoFix: this.prAutoDispatchAllowed,
        budgetPaused: this.prAutoDispatchBudgetPaused,
        ready: !this.ownerNavigationActive || this.ownerNavigationDemandReady,
        projectOf: thread => this.workflowProject(thread),
        automation: project => getProjectForgeAutomationIndex().get("directory:" + project),
        active: this.canUseAutomaticPrAttachment,
        hold: async thread => {
          await this.refreshRecoveryHold(thread);
          return this.recoveryHold(thread);
        },
        current: (key, owner) => {
          const current = this.prStatusRegistry.get(key);
          if (current) return current.pr;
          if (!attachments.has(owner)) {
            const prs = this.attachedPrsByThreadKey.get(owner)?.prs ?? [];
            attachments.set(owner, new Map(prs.map(pr => [getPrStatusKey(this.prRepositoryAliases.canonicalize(pr)), pr])));
          }
          return attachments.get(owner)?.get(key);
        },
      });
    }
    return this.workflows.desktop(request);
  }

  private async runMergeConflictWorkflow(input: MergeConflictDispatch): Promise<string | null> {
    if (!this.workflows) throw new Error("Workflow service unavailable");
    const pr = this.prStatusRegistry.get(input.prKey)?.pr;
    const event = pr && this.forgeDelivery(input, pr, "merge-conflict", input.canAdmit);
    if (!event) throw new Error("The conflict workflow binding changed.");
    const settings = getDesktopSettingsService().resolveMergeConflictWorkflow();
    return this.workflows.runConflict(input, settings, event);
  }

  async dreaming(request: import("@pwragent/shared/automation-savings").DreamingRequest, viewer?: "operator") {
    if (!this.workflows) throw new Error("Dreaming requires an active profile.");
    return this.workflows.dreaming(request, id => createThreadTodoStorage().get(id), viewer);
  }

  private startWorkflows() {
    if (this.workflows || getAppStateMode() !== "active-profile") return;
    const canonicalize = (url: string) => this.prRepositoryAliases.canonicalizeUrl(url);
    const registry = getDesktopBackendRegistry();
    registry.assignedAgents = new DesktopAssignedAgents(registry);
    void registry.reconcileRoleKnowledge().catch(() => {
      appServerLog.warn("Could not finish retired role knowledge cleanup. Will retry on owner restart.");
    });
    void registry.assignedAgents.recoverPendingDeliveries().catch(() => undefined);
    this.workflows = new WorkflowService(getDesktopBackendRegistry(), (actor, node) =>
      observeWorkflowCondition(actor, node,
        (condition) => this.readDependencyThread(condition),
        canonicalize,
        async () => {
          const cwd = await getDesktopBackendRegistry().resolveThreadWorkspaceCwd(actor.backend, actor.threadId);
          return cwd ? readFactoryContinuationWorktreeHead(cwd, (args) => defaultThreadGitRunner(cwd, args)) : undefined;
        }), (actor) => {
      const registry = getDesktopBackendRegistry();
      const key = this.threadForgeDirectoryKey(actor);
      return Boolean(key && !registry.resolvePausedThreadProject(actor)
        && getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld
        && hasFactoryAutomaticWorkflowGrant(key, getExistingDesktopConfigStore()?.read("factory")));
    }, canonicalize, undefined, undefined, listThreadTodoProjectCandidates);
    const automations = getDesktopAutomationService();
    const schedules = this.workflows.schedules;
    this.workflows.start({
      available: () => automations.getSchedulingStatus().state === "active",
      eventsEnabled: () => automations.workflowEventsEnabled(),
      legacyConflict: () => getDesktopConfigStore().read("git")?.mergeConflictWorkflow,
      inboundEnabled: () => getRbacPolicyService().isEnforcing(),
      changed: () => automations.setWorkflowSchedules(schedules),
    });
    automations.setWorkflowSchedules(schedules);
  }

  async startOwnerNavigation(): Promise<void> {
    if (this.prPollingShuttingDown) return;
    this.ownerNavigationActive = true;
    this.installCiDeploymentReviewer();
    this.ensureTerminalPullRequestTodoLookupInstalled();
    this.reconcileOpenMergeTodosWithKnownTerminalPrs();
    // Continue After waits while a quiet restart's continuations go first.
    this.unsubscribeRestartGate ??= getDesktopBackendRegistry().onRestartGateChanged?.((closed) => {
      if (!closed && this.ownerNavigationActive) {
        void this.reconcileThreadDependencies().catch((error: unknown) => {
          appServerLog.warn("dependency reconcile after restart gate failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
    // Gates read Forge Automation from memory; load it before polling starts.
    await this.hydrateProjectForgeAutomation();
    if (!this.ownerNavigationActive) return;
    this.startWorkflows();
    this.startFactoryLaunchScheduler();
    this.syncPrPollingSchedulerState();
    const state = getDesktopBackendRegistry().getStartupProviderRefreshStatus()?.state;
    if (state === "ready" || state === "degraded") {
      await this.refreshOwnerNavigationMetadata();
    }
  }

  private async hydrateProjectForgeAutomation(): Promise<void> {
    const index = getProjectForgeAutomationIndex();
    if (index.isHydrated()) return;
    try {
      index.hydrate(await this.getOverlayStore().readAllDirectoryOverlays());
    } catch (error) {
      appServerLog.warn("failed to load project Forge Automation", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private invalidateOwnerNavigationMetadata(): void {
    this.ownerNavigationMetadataVersion += 1;
    this.ownerNavigationPrInventory?.supersede();
  }

  private readonly canUseAutomaticPrAttachment = ({ backend, threadId }: { backend: AppServerBackendKind; threadId: string }): boolean =>
    !this.settledNavigationThreadKeys.has(buildThreadIdentityKey(backend, threadId));

  private readActiveOwnerNavigationThreads(index: NavigationQueryIndex, complete: boolean): NavigationSnapshot["threads"] {
    const inSettled = navigationSettledThreadResolver(index);
    const hasPartialPlacement = !complete && this.settledNavigationThreadKeys.size > 0;
    const readPlacement = hasPartialPlacement ? createThreadSettlementReader(this.getOverlayStore()) : undefined;
    const ancestryKnown = hasPartialPlacement ? navigationLocalAncestryKnown(index) : undefined;
    const settled = complete ? new Set<string>() : new Set(this.settledNavigationThreadKeys);
    const present = new Set<string>();
    const active = index.threads.filter((thread) => {
      const key = buildThreadIdentityKey(thread.source, thread.id);
      present.add(key);
      if (inSettled(thread)) {
        settled.add(key);
        return false;
      }
      if (settled.has(key) && (ancestryKnown?.(thread)
        || readPlacement?.({ backend: thread.source, threadId: thread.id }) === "active")) settled.delete(key);
      return !settled.has(key);
    });
    const previous = this.settledNavigationThreadKeys;
    this.settledNavigationThreadKeys = settled;
    const changed = previous.size !== settled.size || [...settled].some((key) => !previous.has(key));
    if (changed && this.ownerNavigationDemandReady) {
      for (const thread of index.threads) {
        if (!thread.prAutoDispatchEnabled) continue;
        const key = buildThreadIdentityKey(thread.source, thread.id);
        if (settled.has(key) !== previous.has(key)) this.autoFixPlacementNotifications.add(key);
      }
    }
    if (changed || !this.ownerNavigationDemandReady) {
      this.autoFixEligibilityChanged = true;
    }
    this.ownerNavigationDemandReady = true;
    for (const key of settled) {
      if (previous.has(key)) continue;
      const workspace = this.attachedPrsByThreadKey.get(key)?.workspace;
      if (!this.parkedPrWorkspaceKeys.has(key)) {
        this.parkedPrWorkspaceKeys.set(key, workspace && primaryCheckoutKey(workspace));
      }
      this.primaryPrThreadsByKey.set(key, []);
      this.worktreePathByThreadKey.delete(key);
      this.prRefreshContextByThreadKey.delete(key);
      this.prDiscoveryAccessByThreadKey.delete(key);
    }
    if (complete) {
      for (const key of this.parkedPrWorkspaceKeys.keys()) if (!present.has(key)) this.parkedPrWorkspaceKeys.delete(key);
    }
    return active;
  }

  private refreshOwnerNavigationMetadata(): Promise<void> {
    this.invalidateOwnerNavigationMetadata();
    if (this.ownerNavigationMetadataRead) {
      return this.ownerNavigationMetadataAbort?.signal.aborted
        ? this.ownerNavigationMetadataRead.then(() => this.ownerNavigationActive ? this.refreshOwnerNavigationMetadata() : undefined)
        : this.ownerNavigationMetadataRead;
    }
    const abort = new AbortController();
    this.ownerNavigationMetadataAbort = abort;
    const read = (async () => {
      // Registry event dispatch is synchronous. Let the shared index's
      // listener fence the old snapshot before this consumer joins a read.
      await Promise.resolve();
      while (this.ownerNavigationActive) {
        const version = this.ownerNavigationMetadataVersion;
        const isCurrent = () => this.ownerNavigationActive && this.ownerNavigationMetadataVersion === version;
        const index = await loadLocalNavigationQueryIndex({ backend: "all", callerReason: "owner-navigation-metadata",
          useSavedStartupInventory: true, signal: abort.signal });
        if (!this.ownerNavigationActive) return;
        if (!isCurrent()) continue;
        if (index.coverage?.state === "checking") return;
        if (!index.coverage || index.coverage.state === "complete") {
          getDesktopBackendRegistry().initializeNavigationUnreadBaseline?.(index.threads);
        }
        await Promise.all([this.loadPrStatusRegistry(), this.threadPullRequestLookup.loadPrLookupRegistry()]);
        if (!isCurrent()) continue;
        // Polls address stored attachments by forge repository and number.
        // Branch and default-ref validation belongs to demand-driven reads.
        const complete = !index.coverage || index.coverage.state === "complete";
        const active = this.readActiveOwnerNavigationThreads(index, complete);
        this.seedPrStatusRegistryFromThreads(active);
        const canonical = this.applyCanonicalPrStatuses(active);
        const previous = this.ownerNavigationPrInventory;
        const inventory = new AbortController();
        const checkout = new AbortController();
        const superseded = Promise.withResolvers<void>();
        this.ownerNavigationPrInventory = {
          abort: inventory,
          supersede: () => {
            superseded.resolve();
            checkout.abort();
          },
        };
        // Invalidation pauses queued work and lets the successor build its
        // snapshot. Register its readers before releasing the old ones so
        // required checkout reads and their existing evidence can carry over.
        const attachments = this.rememberThreadPrAttachments(canonical.threads, {
          replace: complete, isCurrent,
          inventoryDemand: {
            reusable: { signal: inventory.signal,
              priority: () => isCurrent() ? PR_METADATA_PRIORITY.background : PR_METADATA_PRIORITY.paused },
            // Re-read changed workspace authority for the current generation.
            checkout: { signal: AbortSignal.any([inventory.signal, checkout.signal]) },
          },
        });
        previous?.abort.abort();
        await Promise.race([attachments, superseded.promise]);
        if (!isCurrent()) continue;
        this.ownerNavigationPrInventory = undefined;
        const ownerThreads = this.applyPrimaryGitRepositories(canonical.threads);
        this.rememberPublishedPrimaryGitRepositories(ownerThreads, { replace: complete });
        await Promise.all([this.directoryGitStatus.loadDirectoryGitStatusCache(), this.loadThreadGitWorkingStateCache()]);
        if (!isCurrent()) continue;
        for (const directory of index.directories) this.lastDirectoriesByKey.set(directory.key, directory);
        this.directoryGitStatus.startDirectoryGitStatusRefresh({ automatic: true,
          directories: navigationDirectoriesWithActiveDemand(index.directories, this.settledNavigationThreadKeys), requestKey: "owner-navigation-metadata" });
        this.rememberThreadWorktreePaths(ownerThreads);
        this.rememberThreadPrRefreshContexts(ownerThreads);
        for (const thread of ownerThreads) {
          const seenAt = thread.inbox.lastSeenAt;
          if (seenAt) {
            const key = buildThreadIdentityKey(thread.source, thread.id);
            this.prDiscoveryAccessByThreadKey.set(key, Math.max(seenAt, this.prDiscoveryAccessByThreadKey.get(key) ?? 0));
          }
        }
        const detachedPrs = await this.readDetachedPrsByThreadKey(ownerThreads);
        if (!isCurrent()) continue;
        this.rememberPublishedPrCommitShas(ownerThreads, detachedPrs);
        this.syncPrPollingSchedulerState();
        void getDesktopBackendRegistry().refreshThreadGitWorkingStates(ownerThreads).catch((error: unknown) => {
          appServerLog.warn("owner worktree status refresh failed", { error: String(error) });
        });
        if (complete) {
          const live = new Set(canonical.threads.map((thread) => buildThreadIdentityKey(thread.source, thread.id)));
          for (const map of [this.prRefreshContextByThreadKey, this.worktreePathByThreadKey, this.prDiscoveryAccessByThreadKey]) {
            for (const key of map.keys()) if (!live.has(key)) map.delete(key);
          }
          for (const key of [...this.publishedPrCommitsByThread.keys()]) {
            if (!live.has(key)) this.removePublishedPrCommitsForThread(key);
          }
          const liveDirectories = new Set(index.directories.map((directory) => directory.key));
          for (const key of this.lastDirectoriesByKey.keys()) if (!liveDirectories.has(key)) this.lastDirectoriesByKey.delete(key);
        }
        const refreshAutoFixEligibility = this.autoFixEligibilityChanged;
        this.autoFixEligibilityChanged = false;
        if (this.autoFixPlacementNotifications.size) {
          const changed = [...this.autoFixPlacementNotifications];
          this.autoFixPlacementNotifications.clear();
          await this.publishPrAutoFixStatesChanged(changed);
        }
        await this.getPrAutoDispatchCoordinator().resume(refreshAutoFixEligibility);
        if (isCurrent()) return;
      }
    })().catch((error: unknown) => { if (!abort.signal.aborted) throw error; }).finally(() => {
      if (this.ownerNavigationMetadataRead === read) {
        this.ownerNavigationPrInventory?.abort.abort();
        this.ownerNavigationPrInventory = undefined;
        this.ownerNavigationMetadataRead = undefined;
      }
    });
    this.ownerNavigationMetadataRead = read;
    return read;
  }

  async markThreadSeen(
    request: MarkThreadSeenRequest,
  ): Promise<MarkThreadSeenResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .markThreadSeen(remoteRequest);
    }
    const backend = request.backend ?? "codex";
    const response = await markLocalThreadSeen({
      backend,
      seenAt: request.seenAt,
      seenUpdatedAt: request.seenUpdatedAt,
      threadId: request.threadId,
    });
    const threadKey = buildThreadIdentityKey(backend, request.threadId);
    this.prDiscoveryAccessByThreadKey.set(threadKey, Math.max(response.seenAt, this.prDiscoveryAccessByThreadKey.get(threadKey) ?? 0));
    // Opening a thread is the restore point when restore_on = "open". Fired
    // from this once-per-open signal, never from repeated detail reads.
    void getDesktopBackendRegistry().wakeHibernatedCheckoutOnOpen({ backend, threadId: request.threadId })
      .catch((error: unknown) => logDebug("hibernated checkout restore on open failed", {
        backend, threadId: request.threadId, error: error instanceof Error ? error.message : String(error),
      }));

    logDebug("markThreadSeen", {
      backend,
      threadId: request.threadId,
      seenUpdatedAt: request.seenUpdatedAt ?? null,
    });
    return response;
  }

  refreshThreadPullRequests(request: RefreshThreadPullRequestsRequest): Promise<RefreshThreadPullRequestsResponse> {
    if (recorder) return recorder.refresh("pull_requests.refresh", request.trigger ?? "scheduled",
      () => this.threadPullRequestLookup.refreshThreadPullRequests(request));
    return this.threadPullRequestLookup.refreshThreadPullRequests(request);
  }

  private evictThreadPullRequestRefreshTarget(threadKey: string): void {
    this.prRefreshContextByThreadKey.delete(threadKey);
    this.prDiscoveryAccessByThreadKey.delete(threadKey);
    this.prDiscoveryLastRefreshedAt.delete(threadKey);
  }

  async refreshOwnedThreadPullRequests(
    request: RefreshOwnedThreadPullRequestsRequest,
  ): Promise<RefreshThreadPullRequestsResponse> {
    const backend = request.backend ?? "codex";
    const provider = request.provider ?? DEFAULT_PULL_REQUEST_PROVIDER;
    const threadKey = buildThreadIdentityKey(backend, request.threadId);
    const [firstContext, ...remainingContexts] =
      this.prRefreshContextByThreadKey.get(threadKey) ?? [];
    if (!firstContext) {
      const threadInfo = getDesktopBackendRegistry().getThreadInfo({
        backend,
        threadId: request.threadId,
      });
      if (!threadInfo || threadInfo.archived) {
        this.evictThreadPullRequestRefreshTarget(threadKey);
        logDebug("refreshOwnedThreadPullRequests:skipped-missing-thread", {
          backend,
          threadId: request.threadId,
          archived: Boolean(threadInfo?.archived),
        });
        return {
          backend,
          threadId: request.threadId,
          provider,
          ghAvailable: false,
          prs: [],
          refreshStarted: false,
          skippedReason: "thread_not_found",
        };
      }
      logDebug("refreshOwnedThreadPullRequests:skipped-no-context", {
        backend,
        threadId: request.threadId,
      });
      return {
        backend,
        threadId: request.threadId,
        provider,
        ghAvailable: false,
        prs: [],
        refreshStarted: false,
        skippedReason: "no_refresh_context",
      };
    }
    const refreshContext = async (
      context: ThreadPrRefreshContext,
    ): Promise<RefreshThreadPullRequestsResponse> => {
      const { branchScoped: _branchScoped, ...lookupRequest } = context;
      return await this.refreshThreadPullRequests({
        ...lookupRequest,
        ...(request.provider ? { provider: request.provider } : {}),
        ...(request.trigger ? { trigger: request.trigger } : {}),
      });
    };

    let response = await refreshContext(firstContext);
    for (const context of remainingContexts) {
      response = await refreshContext(context);
    }
    return response;
  }

  private forgeCiClient?: ForgeCiClient;
  private workflowReads?: TranscriptWorkflowReads;
  private readonly workflowScopes = new Map<string, Promise<Set<string>>>();
  private githubPrToolClient?: GithubPrToolClient;
  private gitlabPrToolClient?: GitlabPrToolClient;
  private pullRequestArtifactsService?: PullRequestArtifactsService;

  getCachedPrStatus(prKey: string): Readonly<Pick<PrStatusRegistryEntry, "pr" | "fetchedAt">> | undefined {
    return this.prStatusRegistry.get(this.prRepositoryAliases.canonicalizeKey(prKey));
  }

  async readFactoryCachedPrStatus(prKey: string) {
    if (this.prStatusRegistryLoaded) return this.getCachedPrStatus(prKey);
    // Read one durable row without hydrating the registry or publishing status.
    const key = this.prRepositoryAliases.canonicalizeKey(prKey);
    const persisted = (await this.getOverlayStore().readPrStatusCache(key))[key];
    const current = this.getCachedPrStatus(prKey);
    if (this.prStatusRegistryLoaded || !persisted || key !== this.prRepositoryAliases.canonicalizeKey(prKey)
      || (current && isStalePrStatus(current, persisted.pr, persisted.fetchedAt))) return current;
    return persisted;
  }

  private async readFactoryCachedPrStatuses(prKeys: readonly string[]) {
    const keys = prKeys.map((key) => this.prRepositoryAliases.canonicalizeKey(key));
    const persisted = !this.prStatusRegistryLoaded && keys.length
      ? await this.getOverlayStore().readPrStatusCache(keys) : undefined;
    return new Map(prKeys.map((key, index) => {
      let best = this.getCachedPrStatus(key);
      const canonical = this.prRepositoryAliases.canonicalizeKey(key);
      const stored = !this.prStatusRegistryLoaded && canonical === keys[index] ? persisted?.[canonical] : undefined;
      if (stored && !(best && isStalePrStatus(best, stored.pr, stored.fetchedAt))) {
        best = stored;
      }
      const transcriptCached = this.transcriptPrSubscriptions.getCachedStatus(canonical)
        ?? (canonical !== key ? this.transcriptPrSubscriptions.getCachedStatus(key) : undefined);
      if (transcriptCached && !(best && isStalePrStatus(best, transcriptCached.pr, transcriptCached.fetchedAt))) {
        best = transcriptCached;
      }
      return [key, best];
    }));
  }

  private async resolveFactoryProject(
    directoryKey: string,
    resolveSsh?: (host: string) => Promise<string | undefined>,
    options?: { useCachedOrigin?: boolean; fallbackToCachedOriginOnThrottle?: boolean },
  ): Promise<{ path: string; origin?: FactoryOrigin; remoteOnly?: boolean } | undefined> {
    const tracked = getExistingDesktopConfigStore()?.read("factory").tracking?.[directoryKey];
    const remoteRepo = parseRemoteFactoryProjectKey(directoryKey);
    if (remoteRepo) {
      if (tracked !== true) return undefined;
      return {
        path: "",
        origin: { host: remoteRepo.host, owner: remoteRepo.owner, repo: remoteRepo.name },
        remoteOnly: true,
      };
    }
    const project = await this.getOverlayStore().getDirectoryLaunchpad({ directoryKey });
    const directory = trackedFactoryPath(directoryKey, tracked, project);
    if (!directory) return undefined;
    if (options?.useCachedOrigin) {
      return { path: directory, origin: await this.readCachedFactoryOrigin(directory, resolveSsh) };
    }
    try {
      const origin = await readFactoryDeliveryRemote(directory, resolveSsh);
      const previous = this.factoryOrigins.get(directory);
      this.setCachedFactoryOrigin(directory, {
        at: Date.now(),
        origin: Promise.resolve(origin),
        ...(previous?.linkedWorktree ? { linkedWorktree: previous.linkedWorktree } : {}),
      });
      return { path: directory, origin };
    } catch (error) {
      if (isGitLaunchCircuitOpenError(error) && options?.fallbackToCachedOriginOnThrottle) {
        const cached = this.getFreshFactoryOriginEntry(directory);
        if (cached) {
          const origin = await cached.origin.catch(() => undefined);
          if (origin) return { path: directory, origin };
        }
      }
      throw error;
    }
  }

  private factoryActionPorts() {
    const policyReader = this.factoryPolicyReader;
    return {
      enabled: () => getDesktopSettingsService().isForgeEnabled("github"),
      origin: async (key: string) => (await this.resolveFactoryProject(key))?.origin,
      alwaysHumanPatterns: async (key: string) => {
        const project = await this.resolveFactoryProject(key);
        if (!project?.path) return undefined;
        const { policy } = await policyReader.readDefaultBranchPolicy(project.path);
        return policy.seats.alwaysHuman;
      },
      requestGithub: (...args: Parameters<ReturnType<typeof this.getForgeCiClient>["requestGithub"]>) =>
        this.getForgeCiClient().requestGithub(...args),
      merge: mergeFactoryGithubHead,
      ready: (url: string) => new GithubPrFetcher().markPullRequestReady(url),
      invalidate: (origin: GitHubRepoRef, number: number) => this.factoryForgeCache.invalidatePullRequest(origin, number),
    };
  }

  async mergeFactoryPullRequest(request: FactoryMergeRequest) {
    const result = await performFactoryPullRequestAction("merge", request, this.factoryActionPorts());
    if (result.ok) {
      // Await the fast local prStatusRegistry update so immediate renderer refreshes
      // (`localRefreshNonce`) observe `lifecycleState: "merged"` without racing.
      await this.recordFactoryMergedPullRequestStatus({
        prUrl: request.prUrl,
        headSha: result.headOid,
      }).catch((error: unknown) => {
        appServerLog.warn("Factory local PR merge status update failed", {
          prNumber: result.prNumber,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      void this.handleFactoryMergedPullRequest({
        projectKey: request.projectKey,
        prNumber: result.prNumber,
        prUrl: request.prUrl,
        headSha: result.headOid,
        mergeCommitSha: result.mergeCommitSha,
        source: "factory_merge",
      }).catch((error: unknown) => {
        appServerLog.warn("Factory post-merge continuation hook failed after merge", {
          prNumber: result.prNumber,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return result;
  }

  markFactoryPullRequestReady(request: FactoryPullRequestAction) {
    return performFactoryPullRequestAction("ready", request, this.factoryActionPorts());
  }

  async listFactoryQueueSnoozes() {
    return createFactoryQueueSnoozeStorage().list(Date.now());
  }

  async snoozeFactoryPullRequest(request: FactoryQueueSnoozeRequest) {
    return createFactoryQueueSnoozeStorage().snooze({
      repositoryKey: request.repositoryKey,
      prNumber: request.prNumber,
      headOid: request.headOid,
      ...(request.snoozedUntil !== undefined ? { snoozedUntil: request.snoozedUntil } : {}),
    });
  }

  async unsnoozeFactoryPullRequest(request: FactoryQueueUnsnoozeRequest) {
    return {
      removed: createFactoryQueueSnoozeStorage().unsnooze({
        repositoryKey: request.repositoryKey,
        prNumber: request.prNumber,
      }),
    };
  }

  async readFactorySetupProject(projectKey: string) {
    const config = getDesktopConfigStore().read("factory");
    const entry = await this.getOverlayStore().getDirectoryLaunchpad({ directoryKey: projectKey });
    // Explicit untracking removes dispatch authority but not the ability to inspect a registered checkout.
    const directory = trackedFactoryPath(projectKey, isFactoryProjectTracked(projectKey, config) || undefined, entry);
    if (!directory || !projectKey.startsWith("directory:")
      || canonicalizeNavigationPath(projectKey.slice("directory:".length)) !== canonicalizeNavigationPath(directory)
      || !await readFactoryGitCheckout(directory)) {
      throw new Error("Select a registered local Git checkout in Factory.");
    }
    const origin = await readFactoryDeliveryRemote(directory);
    const selection = origin ? { remote: origin.remoteName ?? "origin" }
      : await readFactoryLocalBaseRef(localDeliveryGit, directory).catch(() => undefined);
    const parsed = await this.factoryPolicyReader.readDefaultBranchPolicy(directory, selection);
    const result = effectiveFactoryPolicy(parsed, config.projectPolicies?.[projectKey]);
    const policy = config.requireExactHeadReview
      ? { ...result.policy, review: { ...result.policy.review, coverage: "exact_head" as const } }
      : result.policy;
    return { directory, origin, ...result, policy };
  }

  async readFactorySetupEnvironment(projectKey: string, origin?: FactorySetupOrigin): Promise<FactorySetupEnvironment> {
    const store = getDesktopConfigStore();
    const identity = existingThreadOwner()?.factoryLocalIdentity();
    const label = store.read("federation").instanceLabel?.trim() || defaultInstanceLabel();
    const warnings: string[] = [];
    const notices: string[] = [];
    const heldThreads: Record<string, string> = {};
    const repositoryKey = origin && normalizeCanonicalRepositoryKey(`${origin.host}/${origin.owner}/${origin.repo}`);
    if (origin && !repositoryKey) warnings.push("Cannot verify the delivery repository for this project.");
    const [rows, summaries, bindings] = await Promise.all([
      this.factoryOwnershipInventory(projectKey, label, {
        warnings, notices, heldThreads, repositoryKey,
        members: factoryFleetMembers(store.read("factory").fleet, { projectKey, repositoryKey }),
      }).catch(() => {
        warnings.push("Local ownership inventory unavailable.");
        return [];
      }),
      getDesktopBackendRegistry().listBackends({ includeUnavailable: true }).catch(() => undefined),
      getDesktopSettingsService().readFactoryDecisionBindings().catch(() => undefined),
    ]);
    if (!identity?.instanceId || !getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld) {
      warnings.push("This instance does not hold the Factory owner lease.");
    }
    const decision = (model?: string) => model === OPENAI_DECISIONS_MODEL ? bindings?.openai : bindings?.jev;
    return {
      owner: { instanceId: identity?.instanceId ?? "", label },
      ownership: {
        complete: !warnings.length, warnings: [...warnings, ...notices],
        ...(warnings.length && notices.length ? { blockingWarningCount: warnings.length } : {}),
        ...(Object.keys(heldThreads).length ? { heldThreads } : {}),
      },
      localThreadRefs: rows.filter((row) => row.adoptionAllowed && !row.offlineHoldReason && !parseThreadUrl(row.threadRef)?.instanceId)
        .map((row) => row.threadRef),
      config: store.read("factory"), localOnly: !origin, repositoryKey,
      jevModel: bindings?.jev?.model,
      decisionRevision: (model) => model && decision(model)?.model === model ? decision(model)?.accountRevision : undefined,
      ...factorySetupModelCatalog(
        (summaries?.backends ?? [])
          .filter((entry) => entry.available)
          .map((entry) => entry.kind === "claude"
            ? { ...entry, claudeExtraUsage: getDesktopBackendRegistry().factoryClaudeExtraUsage?.() }
            : entry),
        [bindings?.jev, bindings?.openai],
      ),
      ...(summaries ? {
        // Dispatch also reads unavailable providers. One of them can make a model ID ambiguous.
        dispatchHolds: (setup: FactoryProjectSetupSnapshot) =>
          factoryProjectDispatchHolds(setup, getDesktopBackendRegistry(), summaries.backends, Date.now()),
      } : {}),
    };
  }

  async readFactoryReconciliationEnvironment(projectKey: string, origin?: FactorySetupOrigin): Promise<FactorySetupEnvironment> {
    const env = await this.readFactorySetupEnvironment(projectKey, origin);
    const rules = getProjectForgeAutomationIndex().get(projectKey);
    return {
      ...env,
      githubEnabled: getDesktopSettingsService().isForgeEnabled("github"),
      costToday: readOwnerFactoryCost(projectKey),
      recoveryEnabled: this.isPrAutoDispatchAvailable() && projectAllowsAutoFixKind(rules, "ci-failure")
        && projectAllowsAutoFixKind(rules, "merge-conflict")
        && !findHandsOffMatch(rules, { org: origin?.owner ?? "", repo: origin?.repo ?? "", labels: [] }),
    };
  }

  async saveFactorySetupAssignment(
    projectKey: string, assignment: FactoryProjectSetupSnapshot["assignment"], revision: string, operatorTracking?: boolean,
    decisionRevision?: string,
    operatorGrants?: readonly import("@pwragent/shared/setup-proposal").FactorySetupGrant[],
    fleetScope?: import("../settings/factory-project-automation").FactorySetupFleetScope,
  ) {
    if (!getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld) throw new Error("Factory owner changed.");
    const saved = await getDesktopSettingsService().saveFactoryProjectSetup(
      { projectKey, assignment }, revision, operatorTracking, decisionRevision, operatorGrants, fleetScope,
    );
    await this.reconcileFactoryPublicationHandbacks().catch(() => undefined);
    return saved;
  }

  async factoryProjectSetup(
    request: FactoryProjectSetupRequest, { explainDispatch = true } = {},
  ): Promise<FactoryProjectSetupSnapshot> {
    return operatorProjectSetup({
      explainDispatch,
      readRegisteredPolicy: (key) => this.readFactorySetupProject(key),
      environment: (key, origin) => this.readFactorySetupEnvironment(key, origin),
      saveAssignment: (...args) => this.saveFactorySetupAssignment(...args),
    }, request);
  }

  async readFactoryPortfolios() {
    if (getAppStateMode() !== "active-profile") throw new Error("Open Factory on the active profile owner.");
    return readDreamingPortfolios(portfolioStorage(), listThreadTodoProjectCandidates);
  }

  async readFactoryWorkflowLibrary(): Promise<FactoryWorkflowLibrarySnapshot> {
    const stored = getExistingDesktopConfigStore()?.read("factory").workflowLibrary;
    return stored ?? { workflows: [], snippets: [], assignments: {} };
  }

  async saveFactoryWorkflowLibrary(library: FactoryWorkflowLibrarySnapshot): Promise<FactoryWorkflowLibrarySnapshot> {
    await getDesktopSettingsService().writeConfigPatchTargeted({
      factory: { workflowLibrary: library },
    });
    await this.reconcileFactoryPublicationHandbacks().catch(() => undefined);
    return await this.readFactoryWorkflowLibrary();
  }

  async listFactoryProjectSkills(request: FactoryListProjectSkillsRequestPayload): Promise<FactoryProjectSkillsResponse> {
    const projectKey = request?.projectKey;
    if (!projectKey || !projectKey.startsWith("directory:")) {
      throw new Error("Select a local Factory project.");
    }
    const projectPath = projectKey.slice("directory:".length);
    let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
    try {
      registry = getDesktopBackendRegistry();
    } catch {
      registry = undefined;
    }
    const harnesses: AppServerBackendKind[] = ["codex", "claude", "acp:antigravity"];
    return await collectFactoryProjectSkills(
      {
        configuredHarnesses: () => harnesses,
        listBackendSkills: async (backend, cwd) => {
          if (!registry) return [];
          const response = await registry.listSkills({ backend, cwd, cwds: [cwd], catalog: "skills" });
          const rows = response.data.filter(entry => !entry.cwd || entry.cwd === cwd);
          return rows.some(entry => entry.errors?.length) ? [] : rows.flatMap(entry => entry.skills ?? []);
        },
      },
      projectKey,
      projectPath,
    );
  }

  private async hydrateFactoryLocalThreadSummaries(
    threads: AppServerThreadSummary[],
    registry: ReturnType<typeof getDesktopBackendRegistry> | undefined,
    includeFactoryTurnCwd = false,
  ): Promise<FactoryOwnershipThreadSummary[]> {
    if (threads.length === 0) return [];
    await this.loadPrStatusRegistry();
    const overlayStore = this.getOverlayStore();
    const threadIdsByBackend = new Map<AppServerBackendKind, Set<string>>();
    for (const thread of threads) {
      const ids = threadIdsByBackend.get(thread.source) ?? new Set<string>();
      ids.add(thread.id);
      threadIdsByBackend.set(thread.source, ids);
    }
    const overlayEntries = await Promise.all(
      [...threadIdsByBackend.entries()].map(async ([backend, ids]) => [
        backend,
        await overlayStore.getThreadOverlayStates({ backend, threadIds: [...ids] }),
      ] as const),
    );
    const overlaysByBackend = new Map(overlayEntries);
    return threads.map((thread) => {
      const overlay = overlaysByBackend.get(thread.source)?.[thread.id];
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      const rawPrs = this.attachedPrsByThreadKey.get(threadKey)?.prs ?? overlay?.prs;
      const prs = Array.isArray(rawPrs) && rawPrs.length > 0
        ? this.canonicalizePrs(rawPrs)
        : undefined;
      const linkedDirectories = overlay?.extraLinkedDirectories?.length
        ? mergeThreadLinkedDirectories([
            ...(thread.linkedDirectories ?? []),
            ...overlay.extraLinkedDirectories,
          ])
        : thread.linkedDirectories;
      const mergedThread = linkedDirectories === thread.linkedDirectories
        ? thread
        : { ...thread, linkedDirectories };
      const worktreePath = mergedThread.linkedDirectories[0]?.worktreePath
        ?? this.resolveThreadWorkingStatePath(mergedThread);
      const factoryTurnCwd = resolveThreadWorkspaceCwd(mergedThread, overlay?.extraLinkedDirectories);
      const workingStatePath = includeFactoryTurnCwd ? (factoryTurnCwd ?? worktreePath) : worktreePath;
      const rawExpected = includeFactoryTurnCwd ? resolveExpectedThreadBranch({ thread: mergedThread, overlay }) : undefined;
      const expected = rawExpected === "HEAD"
        && (thread.source !== "codex" || hasHandoffWorkspace(overlay?.extraLinkedDirectories))
        ? undefined
        : rawExpected;
      const cached = workingStatePath
        ? registry?.getThreadGitWorkingStateCache().get(workingStatePath)
        : undefined;
      return {
        ...mergedThread,
        ...(factoryTurnCwd ? { factoryTurnCwd } : {}),
        ...(includeFactoryTurnCwd ? { gitBranch: expected } : {}),
        ...(overlay?.handoffOrigin ? { handoffOrigin: overlay.handoffOrigin } : {}),
        ...(overlay?.settledAt !== undefined ? { settledAt: overlay.settledAt } : {}),
        ...(overlay?.snoozedUntil !== undefined ? { snoozedUntil: overlay.snoozedUntil } : {}),
        ...(overlay?.lock !== undefined ? { lock: overlay.lock } : {}),
        prs,
        ...(cached?.gitWorkingState ? { gitWorkingState: cached.gitWorkingState } : {}),
      } as FactoryOwnershipThreadSummary;
    });
  }

  private factoryOwnershipObservation?: Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
  private factoryCachedPeerOwnershipObservation?: Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;

  private readFactoryOwnershipObservation() {
    const registry = getDesktopBackendRegistry();
    return this.factoryOwnershipObservation ??= registry.listThreads({
      callerReason: "factory-delivery-ownership", archived: false, enrichDirectories: true,
      skipArchivedMetadataRefresh: true, requireComplete: true,
    }).then((threads) => this.hydrateFactoryLocalThreadSummaries(threads, registry, true))
      .then(indexFactoryOwnershipThreads)
      .finally(() => { this.factoryOwnershipObservation = undefined; });
  }

  private readFactoryCachedPeerOwnershipObservation() {
    return this.factoryCachedPeerOwnershipObservation ??= this.readFactoryFederatedThreads()
      .then(indexFactoryOwnershipThreads)
      .finally(() => { this.factoryCachedPeerOwnershipObservation = undefined; });
  }

  async readFactoryDeliveryRepoThreads(projectKey: string, localHostLabel: string) {
    return this.factoryOwnershipInventory(projectKey, localHostLabel);
  }

  private async factoryOwnershipInventory(
    projectKey: string, localHostLabel: string,
    setup?: {
      warnings: string[];
      notices: string[];
      heldThreads?: Record<string, string>;
      repositoryKey?: string;
      members: readonly string[];
    },
  ) {
    const warnings = setup?.warnings;
    const registry = getDesktopBackendRegistry();
    const [localIndex, cachedIndex, repositoryKey] = await Promise.all([
      this.readFactoryOwnershipObservation(),
      this.readFactoryCachedPeerOwnershipObservation(),
      setup ? setup.repositoryKey : this.resolveCanonicalRepositoryKeyForProject(projectKey),
    ]);
    const federation = existingThreadOwner();
    const connectedBefore = federation?.connectedPeerTargets() ?? [];
    const connectedBeforeIds = new Set(connectedBefore.map((peer) => peer.target.instanceId));
    // Reconnection alone cannot clear cached branch or PR holds without a fresh inventory.
    const { eligible: peers, skippedIds: unavailablePeerIds, notice } = factoryOwnershipPeers(repositoryKey ? connectedBefore : []);
    const answeredPeerIds = new Set<string>();
    const peerRows = federation && repositoryKey
      ? await Promise.all(peers.map(async (peer) => {
        const backend = federation.remoteBackend(peer.target);
        const response = await backend.readFactoryPeerLocalItems?.(
          { repositoryKeys: [repositoryKey], deliveryOwnership: true }, { deadlineAt: Date.now() + 8_000 },
        );
        const threads = checkedPeerInventory(response, repositoryKey, peer.label);
        answeredPeerIds.add(peer.target.instanceId);
        return threads.map((thread) => {
          const ref = parseThreadUrl(thread.threadRef);
          if (!ref?.backend || ref.instanceId) throw new Error("Invalid owner thread reference in Factory inventory.");
          return {
            ...thread,
            threadRef: buildThreadUrl({ backend: ref.backend, threadId: ref.threadId, instanceId: peer.target.instanceId }),
            hostLabel: peer.shortLabel ?? peer.label,
          };
        });
      }).map((pending, index) => pending.catch((error: unknown) => {
        unavailablePeerIds.add(peers[index]!.target.instanceId);
        if (!warnings) throw error;
        warnings.push(describeFactoryPeerInventoryError(peers[index]!.label, error));
        return [];
      }))) : [];
    const connectedAfterIds = federation
      ? new Set(federation.connectedPeerTargets().map((peer) => peer.target.instanceId))
      : undefined;
    const cachedRemote = cachedIndex(projectKey, repositoryKey).flatMap((thread) => {
      const target = thread.federation?.ref.target;
      if (!target || target.scope !== "remote") return [thread];
      if (repositoryKey && answeredPeerIds.has(target.instanceId)) return [];
      const stillConnected = Boolean(
        connectedAfterIds && connectedBeforeIds.has(target.instanceId) && connectedAfterIds.has(target.instanceId),
      );
      if (!stillConnected || unavailablePeerIds.has(target.instanceId)) {
        return [{
          ...thread,
          ...(thread.threadStatus === "active" ? { threadStatus: undefined } : {}),
          ...(thread.hasActiveSubAgent ? { hasActiveSubAgent: false } : {}),
          ...(thread.hasBackgroundTasks ? { hasBackgroundTasks: false } : {}),
          ...(thread.scheduledReturn ? { scheduledReturn: undefined } : {}),
          federation: {
            ...thread.federation!,
            peerStatus: "disconnected" as const,
          },
        }];
      }
      return [thread];
    });
    const localThreads = localIndex(projectKey, repositoryKey);
    const observedBranchByPath = await resolveFactoryOwnershipCheckoutBranches(localThreads);
    const visible = projectFactoryRepoThreads({
      projectKey, repositoryKey, localHostLabel,
      threads: [...localThreads, ...cachedRemote],
      observedBranchByPath,
      hasActiveTurn: (ref) => registry.getActiveTurnForThread(ref) !== undefined,
    });
    const rows = [...visible, ...peerRows.flat()];
    const held = holdAbsentMemberBranches(rows, setup?.members ?? [], {
      suppressNoticeInstanceIds: unavailablePeerIds,
      preserveAdoptionAllowed: !setup,
    });
    if (!setup) {
      if (held.unverified) {
        throw new Error(held.unverifiedReasons[0] ?? "An offline project thread has no identifiable machine.");
      }
      return held.rows;
    }
    if (held.unverified) setup.warnings.push(...held.unverifiedReasons);
    setup.notices.push(...held.notices);
    if (notice) setup.notices.push(notice);
    if (setup.heldThreads) Object.assign(setup.heldThreads, held.heldThreads);
    return held.rows;
  }

  private async readLocalOnlyFactoryItems(
    projectKeys: readonly string[],
    options?: {
      launch?: boolean;
      selected?: AppServerThreadSummary;
      repoKeyByProjectKey?: ReadonlyMap<string, string>;
      includeLegacyFederatedPeerIds?: ReadonlySet<string>;
      effectivePoliciesByProjectKey?: ReadonlyMap<string, import("@pwragent/shared/factory-autopilot").FactoryPolicy>;
    },
  ): Promise<FactoryLocalItem[]> {
    if (projectKeys.length === 0) return [];
    let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
    try {
      registry = getDesktopBackendRegistry();
    } catch {
      registry = undefined;
    }
    let reviews: ReturnType<typeof createThreadReviewStorage> | undefined;
    const workflowRunStore = createFactoryWorkflowRunStorage();
    let continuationByThreadKey = new Map<string, ReturnType<ReturnType<typeof createFactoryThreadContinuationStorage>["list"]>[number]>();
    try {
      const continuationStore = createFactoryThreadContinuationStorage();
      continuationByThreadKey = new Map(
        continuationStore.list(2000).map((record) => [`${record.backend}:${record.threadId}`, record]),
      );
    } catch {
      continuationByThreadKey = new Map();
    }
    const openTodosByThreadKey = new Map<string, ThreadTodo[]>();
    try {
      const todoStore = createThreadTodoStorage();
      for (const todo of todoStore.list({ status: "open", limit: 2000 })) {
        const key = `${todo.backend}:${todo.threadId}`;
        const bucket = openTodosByThreadKey.get(key);
        if (bucket) bucket.push(todo);
        else openTodosByThreadKey.set(key, [todo]);
      }
    } catch {
      // Storage may be unavailable before owner state initializes.
    }
    const factoryConfig = getExistingDesktopConfigStore()?.read("factory");
    const library = factoryConfig?.workflowLibrary ?? { workflows: [], snippets: [], assignments: {} };
    const effectivePolicies = options?.effectivePoliciesByProjectKey
      ?? await this.readEffectiveFactoryProjectPolicies(projectKeys, { allowUntrackedProjects: true });
    const localBases = new Map<string, string | undefined>();
    const localPaths = new Map<string, string>();
    const deliveryRemotes = new Map<string, string>();
    const repositoryKeys = new Map(options?.repoKeyByProjectKey);
    const landingWarnings = new Map<string, Promise<string | undefined>>();
    for (const projectKey of projectKeys) {
      const project = await this.resolveFactoryProject(projectKey, undefined, { useCachedOrigin: true }).catch(() => undefined);
      if (!project?.path) continue;
      if (project.origin) {
        deliveryRemotes.set(projectKey, project.origin.remoteName ?? "origin");
        const { host, owner, repo } = project.origin;
        if (!repositoryKeys.has(projectKey)) repositoryKeys.set(projectKey, `${host}/${owner}/${repo}`.toLowerCase());
        continue;
      }
      const ref = await readFactoryLocalBaseRef(localDeliveryGit, project.path).catch(() => undefined);
      localBases.set(projectKey, ref);
      localPaths.set(projectKey, project.path);
    }
    const deliveryBase = (projectKey: string) => {
      const remote = deliveryRemotes.get(projectKey);
      return remote ? factoryDeliveryPolicyBranch(effectivePolicies.get(projectKey)?.source, remote) : undefined;
    };
    const projectAutopilotMode = (projectKey: string) => {
      const mode = this.resolveContinuationPolicyFromMap(projectKey, effectivePolicies, factoryConfig).autopilotMode;
      if (mode !== "semi_auto" && mode !== "enforce") return mode;
      return hasFactoryAutomaticWorkflowGrant(projectKey, factoryConfig)
        && (localBases.has(projectKey) || deliveryBase(projectKey)) ? mode : "observe";
    };

    let observation: Awaited<ReturnType<typeof discoverFactoryLaunchThreads>> | undefined;
    const localItems = await collectFactoryLocalItems(
      {
        listThreads: async () => {
          const localThreads = options?.selected ? [options.selected] : registry
            ? await registry.listThreads({ callerReason: "factory-local-items", enrichDirectories: true })
            : [];
          const withGit = await this.hydrateFactoryLocalThreadSummaries(localThreads, registry, options?.launch);
          if (options?.launch) {
            const bases = new Map<string, LaunchBase>();
            for (const key of projectKeys) {
              const branch = deliveryBase(key);
              const oid = effectivePolicies.get(key)?.source.commitOid;
              if (branch && oid) bases.set(key, {
                branch, oid, excludedThreadRefs: new Set(library.assignments[key]?.automation?.excludedThreadRefs),
              });
            }
            observation = await discoverFactoryLaunchThreads(withGit.filter((thread) => {
              if (!threadHasOpenPr(thread)) return true;
              const running = workflowRunStore.get(thread.source, thread.id)?.running;
              return running?.stepId === "open_pr" && Boolean(running.claim);
            }), bases);
            return observation.candidates;
          }
          if (!options?.includeLegacyFederatedPeerIds || options.includeLegacyFederatedPeerIds.size === 0) {
            return withGit;
          }
          const legacyPeers = options.includeLegacyFederatedPeerIds;
          const federated = (await this.readFactoryFederatedThreads()).filter((thread) => {
            const target = thread.federation?.ref.target;
            return target?.scope === "remote" && legacyPeers.has(target.instanceId);
          });
          return [...withGit, ...federated];
        },
        // The only attached PR admitted above is an incomplete publication
        // receipt. Reconcile its existing claim instead of creating another PR.
        reconcilePublication: options?.launch ? (thread) => {
          const running = workflowRunStore.get(thread.source, thread.id)?.running;
          return running?.stepId === "open_pr" && Boolean(running.claim);
        } : undefined,
        currentPullRequests: (thread) => {
          const key = buildThreadIdentityKey(thread.source, thread.id);
          return this.canonicalizePrs(this.attachedPrsByThreadKey.get(key)?.prs ?? thread.prs ?? []);
        },
        hasActiveTurn: (identity) => registry?.getActiveTurnForThread(identity) !== undefined,
        stoppedTurn: (identity) => this.factoryStoppedTurns.waiting(buildThreadIdentityKey(identity.backend, identity.threadId)),
        hasUxState: !options?.launch && this.factoryLaunchOwner?.uxHasState
          ? (workspace) => this.factoryLaunchOwner!.uxHasState!(workspace)
          : undefined,
        inspectUx: !options?.launch && this.factoryLaunchOwner?.uxInspect
          ? (item) => this.factoryLaunchOwner!.uxInspect!(item)
          : undefined,
        isLiveReviewRunning: (identity) => {
          if (!registry) return false;
          for (const live of registry.reviewsInProgress()) {
            if (live.parentBackend === identity.backend && live.parentThreadId === identity.threadId) {
              return true;
            }
          }
          return false;
        },
        iterateThreadReviews: (identity) => {
          try {
            const store = (reviews ??= createThreadReviewStorage());
            return typeof store?.iterate === "function" ? store.iterate({ ...identity, status: "all" }) : [];
          } catch {
            return [];
          }
        },
        readWorkflowRun: (backend, threadId) => workflowRunStore.get(backend, threadId),
        readContinuationRecord: (backend, threadId) => continuationByThreadKey.get(`${backend}:${threadId}`),
        listOpenThreadTodos: (identity) => openTodosByThreadKey.get(`${identity.backend}:${identity.threadId}`) ?? [],
        readWorkflowLibrary: () => library,
        isLocalOnly: (projectKey) => localBases.has(projectKey),
        localBaseRef: (projectKey) => localBases.get(projectKey),
        readDeliveryBaseBranch: deliveryBase,
        readDeliveryRemoteName: (_cwd, projectKey) => deliveryRemotes.get(projectKey),
        readCheckoutHead: options?.launch ? (cwd) => observation?.readCheckoutHead(cwd) : undefined,
        readLaunchBase: options?.launch ? async (...args) => observation?.readLaunchBase(...args) : undefined,
        readLandingWarning: (projectKey, baseRef) => {
          const existing = landingWarnings.get(projectKey);
          if (existing) return existing;
          const pending = readLocalDeliveryTargetWarning(localPaths.get(projectKey)!, baseRef)
            .catch(() => "Factory could not confirm the local target checkout.");
          landingWarnings.set(projectKey, pending);
          return pending;
        },
        readRepoWorkflow: (projectKey) => {
          const workflow = effectivePolicies.get(projectKey)?.workflow;
          return workflow && workflow.steps.length > 0 ? workflow : undefined;
        },
        readProjectAutopilotMode: projectAutopilotMode,
        readProjectAutoContinueAfterMerge: (projectKey) =>
          this.resolveContinuationPolicyFromMap(projectKey, effectivePolicies, factoryConfig).autoContinueAfterMerge,
        projectLabel: (projectKey) => {
          const folder = projectKey.startsWith("directory:") ? projectKey.slice("directory:".length) : projectKey;
          return path.basename(folder) || folder;
        },
        repositoryKey: (projectKey) => repositoryKeys.get(projectKey),
      },
      projectKeys,
    );
    // Keep operator receipts out of the scheduler cursor. A fresh check at
    // confirm also fences a handback started after discovery.
    const directory = path.join(resolveActiveProfileDir(), "state", "factory-launch");
    return await Promise.all(localItems.map(async item => {
      if (item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || item.peer) return item;
      const pending = await operatorPublicationPending(directory, item);
      const dispatchHold = !options?.launch
        ? this.factoryLaunchScheduler?.lastDispatchHold(item)
        : undefined;
      if (!pending && !dispatchHold) return item;
      const disposition = disposeLocalThread({
        plan: item.plan,
        agentRunning: item.agentRunning,
        autopilotMode: projectAutopilotMode(item.projectKey),
        run: item.run,
        workflowId: item.workflowId,
        worktreePath: item.worktreePath,
        branch: item.branch,
        detached: item.detached,
        headOid: item.headOid,
        baseBranch: item.baseBranch,
        policyKey: item.policyKey,
        idleSinceAt: item.idleSinceAt,
        stoppedTurn: item.disposition.stoppedTurn,
        uxAction: item.uxAction,
        continuation: item.continuation,
        unconfirmedPr: pending || undefined,
        dispatchHold,
      });
      return {
        ...item,
        ...(pending ? { unconfirmedPr: true } : {}),
        ...(dispatchHold ? { dispatchHold } : {}),
        disposition,
      };
    }));
  }

  /** Hot path for selection and turn changes. No project scan, Git or scheduler wake without a Verify row. */
  private async readOwnedVerifyThread(ref: NonNullable<FactoryPeerLocalItemsRequest["verifyThread"]>) {
    const run = createFactoryWorkflowRunStorage().get(ref.backend, ref.threadId);
    if (!run || run.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID
      || (run.failed?.stepId !== "verify" && run.running?.stepId !== "verify")) return [];
    const selected = getDesktopBackendRegistry().getCachedNavigationThread(ref);
    if (!selected) return [];
    const key = normalizeFactoryLocalProjectKey(selected as NavigationThreadSummary);
    return key ? this.readLocalOnlyFactoryItems([key], { selected }) : [];
  }

  async readFactoryPeerLocalItemsForFederation(
    request: FactoryPeerLocalItemsRequest,
  ): Promise<FactoryPeerLocalItemsResponse> {
    if (!request.repositoryKeys.length) return { items: [], ...(request.deliveryOwnership ? { deliveryOwnership: {} } : {}) };
    const projectRead = request.verifyThread ? Promise.resolve([]) : this.listLocalFactoryProjects(true);
    const projects = await (request.deliveryOwnership ? projectRead : projectRead.catch(() => [] as FactoryProjectOption[]));
    const matched = matchOwnerProjectsByRepositoryKeys(projects, request.repositoryKeys);
    if (request.deliveryOwnership) {
      const localIndex = await this.readFactoryOwnershipObservation();
      const registry = getDesktopBackendRegistry();
      const matchedLocalThreads = [
        ...new Set([
          ...request.repositoryKeys.flatMap((repo) => localIndex(`repo:${repo}`, repo)),
          ...[...matched.entries()].flatMap(([projectKey, repo]) => localIndex(projectKey, repo)),
        ]),
      ];
      const observedBranchByPath = await resolveFactoryOwnershipCheckoutBranches(matchedLocalThreads);
      return projectFactoryPeerOwnership({
        repositoryKeys: request.repositoryKeys, matched, localIndex, observedBranchByPath,
        hasActiveTurn: (ref) => registry.getActiveTurnForThread(ref) !== undefined,
      });
    }
    const allItems = request.verifyThread
      ? (await this.readOwnedVerifyThread(request.verifyThread))
          .filter(item => item.repositoryKey && request.repositoryKeys.includes(item.repositoryKey) && !item.peer)
      : await this.readLocalOnlyFactoryItems([...matched.keys()], { repoKeyByProjectKey: matched });
    const truncated = allItems.length > FACTORY_PEER_LOCAL_ITEMS_LIMIT;
    // Only this machine can start steps, UX actions, or hold local handback/dispatch state.
    // Peers get the reason in the row's text; strip owner-only fields for PWF3 wire compatibility.
    const items = (truncated ? allItems.slice(0, FACTORY_PEER_LOCAL_ITEMS_LIMIT) : allItems).map((item) => {
      const stripDisposition = Boolean(item.disposition.stoppedTurn);
      const stripRun = Boolean(item.run?.handback);
      const stripItem = Boolean(item.uxAction || item.dispatchHold || item.unconfirmedPr);
      if (!stripDisposition && !stripRun && !stripItem) return item;
      const { uxAction: _ownerOnlyUx, dispatchHold: _dispatchHold, unconfirmedPr: _unconfirmedPr, ...restItem } = item;
      const disposition = stripDisposition
        ? (({ stoppedTurn: _ownerOnly, ...rest }) => rest)(item.disposition)
        : item.disposition;
      const run = stripRun && item.run
        ? (({ handback: _handback, ...rest }) => rest)(item.run)
        : item.run;
      return {
        ...restItem,
        disposition,
        ...(run ? { run } : {}),
      };
    });
    return {
      items,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  async readFactoryLocalItems(
    request: FactoryReadLocalItemsRequest,
    options?: { readOnly?: boolean },
  ): Promise<FactoryLocalItem[]> {
    if (request?.verifyThread) {
      const { instanceId, repositoryKey, backend, threadId } = request.verifyThread;
      if (!isAppServerBackendKind(backend) || !threadId) throw new Error("Select a thread to inspect Verify.");
      if (instanceId === undefined) return this.readOwnedVerifyThread({ backend, threadId });
      const federation = existingThreadOwner();
      const peer = federation?.connectedPeerTargets({ factory: true }).find(entry => entry.target.instanceId === instanceId);
      if (!federation || !peer) throw new Error("Reconnect to the owning machine to refresh Verify.");
      const repo = normalizeCanonicalRepositoryKey(repositoryKey);
      if (!repo || !peer.capabilities.includes(FACTORY_FEDERATION_CAPABILITY)
        || !peer.capabilities.includes("thread_navigation")) return [];
      const label = peer.shortLabel ?? peer.label;
      const response = await federation.remoteBackend(peer.target).readFactoryPeerLocalItems({
        repositoryKeys: [repo],
        ...(peer.capabilities.includes("factory_verify_retry") ? { verifyThread: { backend, threadId } } : {}),
      }, { deadlineAt: Date.now() + 8_000 });
      return remapPeerLocalItemsForViewer({
        items: response.items.filter(item => !item.peer && item.backend === backend && item.threadId === threadId),
        instanceId, instanceLabel: label, verifyRetryUnavailable: verifyRetryUnavailable(peer.capabilities, label, peer.factoryRoute),
        viewerProjectsByRepoKey: new Map([[repo, { projectKey: `repo:${repo}`, projectLabel: repo }]]),
      });
    }
    const projectKeys = Array.isArray(request?.projectKeys)
      ? request.projectKeys.filter((key): key is string => typeof key === "string" && isFactoryProjectKey(key))
      : [];
    const recoveryRepos = new Set((request?.recoveryRepositories ?? []).map(normalizeCanonicalRepositoryKey).filter(Boolean));
    if (!projectKeys.length && !recoveryRepos.size) return [];

    const localProjectKeys = projectKeys.filter((key) => key.startsWith("directory:"));
    const remoteProjectKeys = projectKeys.filter((key) => isRemoteFactoryProjectKey(key));
    const localProjectSet = new Set(localProjectKeys);
    const knownProjects = localProjectKeys.length > 0
      ? await this.listLocalFactoryProjects(true).catch(() => [] as FactoryProjectOption[])
      : [];
    const viewerProjectsByRepoKey = new Map<string, { projectKey: string; projectLabel: string }>();
    const repoKeyByProjectKey = new Map<string, string>();
    for (const project of knownProjects) {
      if (!localProjectSet.has(project.key)) continue;
      const canonicalKeys = collectCanonicalRepositoryKeys(project);
      if (canonicalKeys.length === 0) continue;
      repoKeyByProjectKey.set(project.key, canonicalKeys[0]!);
      for (const repoKey of canonicalKeys) {
        if (!viewerProjectsByRepoKey.has(repoKey)) {
          viewerProjectsByRepoKey.set(repoKey, {
            projectKey: project.key,
            projectLabel: project.label,
          });
        }
      }
    }
    // Resolve any requested local projectKey whose origin wasn't cached in listLocalFactoryProjects yet.
    const unresolvedKeys = localProjectKeys.filter((key) => !repoKeyByProjectKey.has(key));
    if (unresolvedKeys.length > 0) {
      await Promise.all(
        unresolvedKeys.map(async (projectKey) => {
          const resolved = await this.resolveFactoryProject(projectKey, undefined, {
            useCachedOrigin: true,
            fallbackToCachedOriginOnThrottle: true,
          }).catch(() => undefined);
          if (!resolved?.origin) return;
          const repoKey = normalizeCanonicalRepositoryKey(
            `${resolved.origin.host}/${resolved.origin.owner}/${resolved.origin.repo}`,
          );
          if (!repoKey) return;
          repoKeyByProjectKey.set(projectKey, repoKey);
          if (!viewerProjectsByRepoKey.has(repoKey)) {
            const folder = projectKey.slice("directory:".length);
            viewerProjectsByRepoKey.set(repoKey, {
              projectKey,
              projectLabel: path.basename(folder) || folder,
            });
          }
        }),
      );
    }
    for (const projectKey of remoteProjectKeys) {
      const parsed = parseRemoteFactoryProjectKey(projectKey);
      if (!parsed) continue;
      repoKeyByProjectKey.set(projectKey, parsed.repositoryKey);
      if (!viewerProjectsByRepoKey.has(parsed.repositoryKey)) {
        viewerProjectsByRepoKey.set(parsed.repositoryKey, {
          projectKey,
          projectLabel: parsed.name,
        });
      }
    }

    const federation = existingThreadOwner();
    const connectedPeers = federation?.connectedPeerTargets({ factory: true }) ?? [];
    const factoryPeers = connectedPeers.filter(
      (peer) =>
        peer.capabilities.includes(FACTORY_FEDERATION_CAPABILITY)
        && peer.capabilities.includes("thread_navigation"),
    );
    const legacyPeerIds = new Set(
      connectedPeers
        .filter((peer) => !peer.capabilities.includes(FACTORY_FEDERATION_CAPABILITY))
        .map((peer) => peer.target.instanceId),
    );
    const recoveryOnly = new Set<string>();
    for (const repo of recoveryRepos) {
      if (!repo || viewerProjectsByRepoKey.has(repo)) continue;
      const projectKey = "repo:" + repo;
      recoveryOnly.add(projectKey);
      viewerProjectsByRepoKey.set(repo, { projectKey, projectLabel: repo });
    }
    const requestedRepoKeys = [...viewerProjectsByRepoKey.keys()];
    const factoryConfig = getExistingDesktopConfigStore()?.read("factory");
    const effectivePolicies = await this.readEffectiveFactoryProjectPolicies(projectKeys, {
      allowUntrackedProjects: true,
    });
    const viewerContinuationPolicyByRepoKey = new Map<string, {
      autopilotMode: import("@pwragent/shared/factory-autopilot").FactoryAutopilotMode;
      autoContinueAfterMerge: boolean;
    }>();
    for (const [repoKey, viewerProject] of viewerProjectsByRepoKey.entries()) {
      viewerContinuationPolicyByRepoKey.set(
        repoKey,
        this.resolveContinuationPolicyFromMap(viewerProject.projectKey, effectivePolicies, factoryConfig),
      );
    }

    const [localItems, peerBuckets] = await Promise.all([
      localProjectKeys.length > 0
        ? this.readLocalOnlyFactoryItems(localProjectKeys, {
            repoKeyByProjectKey,
            effectivePoliciesByProjectKey: effectivePolicies,
            ...(legacyPeerIds.size > 0 ? { includeLegacyFederatedPeerIds: legacyPeerIds } : {}),
          })
        : Promise.resolve([] as FactoryLocalItem[]),
      federation && requestedRepoKeys.length > 0 && factoryPeers.length > 0
        ? Promise.all(
          factoryPeers.map(async (peer) => {
            try {
              const backend = federation.remoteBackend(peer.target);
              if (!backend.readFactoryPeerLocalItems) return [];
              const items: FactoryLocalItem[] = [];
              const deadlineAt = Date.now() + 8_000;
              for (let offset = 0; offset < requestedRepoKeys.length; offset += MAX_REPO_KEYS_PER_REQUEST) {
                const repositoryKeys = requestedRepoKeys.slice(offset, offset + MAX_REPO_KEYS_PER_REQUEST);
                const response = await backend.readFactoryPeerLocalItems({ repositoryKeys }, { deadlineAt });
                // The wire row limit applies to one response, not the union of all repository batches.
                const batch = remapPeerLocalItemsForViewer({
                  items: response.items,
                  verifyRetryUnavailable: verifyRetryUnavailable(peer.capabilities, peer.shortLabel ?? peer.label, peer.factoryRoute),
                  instanceId: peer.target.instanceId,
                  instanceLabel: peer.shortLabel ?? peer.label,
                  peerStatus: "connected",
                  viewerProjectsByRepoKey,
                  viewerContinuationPolicyByRepoKey,
                });
                items.push(...batch.filter(item => !recoveryOnly.has(item.projectKey)
                  || factoryVerifyRecovery(item) || isFactoryVerifyRunning(item)));
              }
              return items;
            } catch {
              return [];
            }
          }),
        )
        : Promise.resolve([] as FactoryLocalItem[][]),
    ]);

    const merged: FactoryLocalItem[] = [];
    const seen = new Set<string>();
    for (const item of [...localItems, ...peerBuckets.flat()]) {
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      merged.push(item);
    }
    if (!options?.readOnly) {
      this.scheduleAutoEligibleContinuationDispatches(merged.filter(item => !recoveryOnly.has(item.projectKey)));
      this.scheduleAutomaticFactorySteps(localItems);
    }
    return merged;
  }

  private async resolveOwnedFactoryProjectContext(
    directoryKey: string,
    fallbackWorktreePath?: string,
  ): Promise<{ path: string; origin?: FactoryOrigin } | undefined> {
    const tracked = await this.resolveFactoryProject(directoryKey).catch(() => undefined);
    if (tracked?.path && tracked.origin) {
      return tracked;
    }
    const knownProjects = await this.listLocalFactoryProjects(true).catch(() => [] as FactoryProjectOption[]);
    const matched = knownProjects.find((candidate) => candidate.key === directoryKey);
    const trustedPath = tracked?.path
      ?? matched?.path
      ?? (fallbackWorktreePath && path.isAbsolute(fallbackWorktreePath) ? fallbackWorktreePath : undefined);
    if (!trustedPath) return undefined;
    const origin = await readFactoryDeliveryRemote(trustedPath).catch(() => undefined);
    return { path: trustedPath, origin };
  }

  private resolveContinuationPolicyFromMap(
    projectKey: string,
    effectivePolicies: ReadonlyMap<string, import("@pwragent/shared/factory-autopilot").FactoryPolicy>,
    factoryConfig = getExistingDesktopConfigStore()?.read("factory"),
  ): {
    autopilotMode: import("@pwragent/shared/factory-autopilot").FactoryAutopilotMode;
    autoContinueAfterMerge: boolean;
  } {
    const localPolicy = factoryConfig?.projectPolicies?.[projectKey];
    const effective = effectivePolicies.get(projectKey);
    if (effective?.autopilot) {
      return {
        autopilotMode: effective.autopilot.mode,
        autoContinueAfterMerge: effective.autopilot.autoContinueAfterMerge === true,
      };
    }
    return {
      autopilotMode: localPolicy?.autopilotMode ?? "off",
      autoContinueAfterMerge: localPolicy?.autoContinueAfterMerge === true,
    };
  }

  private async readEffectiveFactoryProjectPolicies(
    projectKeys: readonly string[],
    options?: {
      allowUntrackedProjects?: boolean;
      pathByProjectKey?: ReadonlyMap<string, string>;
    },
  ): Promise<Map<string, import("@pwragent/shared/factory-autopilot").FactoryPolicy>> {
    const map = new Map<string, import("@pwragent/shared/factory-autopilot").FactoryPolicy>();
    const uniqueKeys = [...new Set(projectKeys)];
    if (uniqueKeys.length === 0) return map;
    const factoryConfig = getExistingDesktopConfigStore()?.read("factory");
    let knownProjectPaths: Map<string, string> | undefined;
    const resolveUntrackedPath = async (projectKey: string): Promise<string | undefined> => {
      const explicit = options?.pathByProjectKey?.get(projectKey);
      if (explicit) return explicit;
      if (!knownProjectPaths) {
        const known = await this.listLocalFactoryProjects(true).catch(() => [] as FactoryProjectOption[]);
        knownProjectPaths = new Map(known.map((candidate) => [candidate.key, candidate.path]));
      }
      return knownProjectPaths.get(projectKey);
    };
    await Promise.all(
      uniqueKeys.map(async (projectKey) => {
        try {
          const tracked = await this.resolveFactoryProject(projectKey).catch(() => undefined);
          const projectPath = tracked?.path
            ?? (options?.allowUntrackedProjects ? await resolveUntrackedPath(projectKey) : undefined);
          if (!projectPath) return;
          const localRef = tracked && !tracked.origin ? await readFactoryLocalBaseRef(localDeliveryGit, projectPath).catch(() => undefined) : undefined;
          const selection = tracked?.origin ? { remote: tracked.origin.remoteName ?? "origin" } : localRef;
          const parsed = selection
            ? await this.factoryPolicyReader.readDefaultBranchPolicy(projectPath, selection)
            : await this.factoryPolicyReader.readDefaultBranchPolicy(projectPath);
          const localPolicy = factoryConfig?.projectPolicies?.[projectKey];
          const resolved = parsed.policy?.source
            ? effectiveFactoryPolicy(parsed, localPolicy)
            : parsed;
          if (resolved.policy) {
            map.set(projectKey, resolved.policy);
          }
        } catch {
          // Ignore unreadable repo policies; profile-local config remains fallback.
        }
      }),
    );
    return map;
  }

  private async readEffectiveFactoryContinuationPolicy(projectKey: string): Promise<{
    autopilotMode: import("@pwragent/shared/factory-autopilot").FactoryAutopilotMode;
    autoContinueAfterMerge: boolean;
  }> {
    const policies = await this.readEffectiveFactoryProjectPolicies([projectKey], {
      allowUntrackedProjects: true,
    });
    return this.resolveContinuationPolicyFromMap(projectKey, policies);
  }

  private async settleFactoryWorkflowRunForThread(
    identity: { backend: AppServerBackendKind; threadId: string },
    options?: { turnFailed?: { message?: string } },
  ): Promise<void> {
    try {
      const workflowRunStore = createFactoryWorkflowRunStorage();
      const existing = workflowRunStore.get(identity.backend, identity.threadId);
      if (!existing?.running || existing.running.claim || existing.running.manualActionId) return;
      let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
      try {
        registry = getDesktopBackendRegistry();
      } catch {
        registry = undefined;
      }
      let reviews: ReturnType<typeof createThreadReviewStorage> | undefined;
      const factoryConfig = getExistingDesktopConfigStore()?.read("factory");
      const library = factoryConfig?.workflowLibrary ?? { workflows: [], snippets: [], assignments: {} };
      const localThreads = registry
        ? await registry.listThreads({ callerReason: "factory-local-settle", enrichDirectories: true })
        : [];
      const hydratedLocal = await hydrateRetainedThreadOverlayData(this.getOverlayStore(), localThreads);
      const threadSummaries = hydratedLocal.map((thread) => {
        const worktreePath = this.resolveThreadWorkingStatePath(thread);
        const cached = worktreePath
          ? registry?.getThreadGitWorkingStateCache().get(worktreePath)
          : undefined;
        return {
          ...thread,
          ...(cached?.gitWorkingState ? { gitWorkingState: cached.gitWorkingState } : {}),
        } as unknown as NavigationThreadSummary;
      });
      const settlingThread = threadSummaries.find(
        (candidate) => candidate.source === identity.backend && candidate.id === identity.threadId,
      );
      const settlingProjectKey = settlingThread ? normalizeFactoryLocalProjectKey(settlingThread) : undefined;
      const pathByProjectKey = new Map<string, string>();
      if (settlingProjectKey && settlingThread?.linkedDirectories[0]?.path) {
        pathByProjectKey.set(settlingProjectKey, settlingThread.linkedDirectories[0].path);
      }
      const workflowKeys = [
        ...Object.entries(factoryConfig?.tracking ?? {})
          .filter(([, tracked]) => Boolean(tracked))
          .map(([key]) => key),
        ...(settlingProjectKey ? [settlingProjectKey] : []),
      ];
      const effectivePolicies = await this.readEffectiveFactoryProjectPolicies(workflowKeys, {
        allowUntrackedProjects: true,
        pathByProjectKey,
      });

      await settleFactoryWorkflowRun(
        {
          listThreads: async () => threadSummaries,
          hasActiveTurn: (id) => registry?.getActiveTurnForThread(id) !== undefined,
          isLiveReviewRunning: (id) => {
            if (!registry) return false;
            for (const live of registry.reviewsInProgress()) {
              if (live.parentBackend === id.backend && live.parentThreadId === id.threadId) {
                return true;
              }
            }
            return false;
          },
          iterateThreadReviews: (id) => {
            try {
              const store = (reviews ??= createThreadReviewStorage());
              return typeof store?.iterate === "function" ? store.iterate({ ...id, status: "all" }) : [];
            } catch {
              return [];
            }
          },
          readWorkflowRun: () => existing,
          saveWorkflowRun: (run) => {
            workflowRunStore.compareAndSet(existing, run);
          },
          readWorkflowLibrary: () => library,
          readRepoWorkflow: (projectKey) => {
            const workflow = effectivePolicies.get(projectKey)?.workflow;
            return workflow && workflow.steps.length > 0 ? workflow : undefined;
          },
          readProjectAutopilotMode: (projectKey) =>
            this.resolveContinuationPolicyFromMap(projectKey, effectivePolicies, factoryConfig).autopilotMode,
          projectLabel: (projectKey) => {
            const folder = projectKey.startsWith("directory:") ? projectKey.slice("directory:".length) : projectKey;
            return path.basename(folder) || folder;
          },
        },
        identity,
        options,
      );
    } catch {
      // Never throw out of background turn/review settlement.
    }
  }

  private resolveRemoteFactoryPeer(instanceId: string) {
    const federation = existingThreadOwner();
    if (!federation) {
      throw new Error("Federation runtime is unavailable.");
    }
    const localId = federation.knownLocalInstanceId();
    if (localId && instanceId === localId) {
      return undefined;
    }
    const peer = federation.connectedPeerTargets({ factory: true }).find((candidate) => candidate.target.instanceId === instanceId);
    if (!peer) {
      throw new Error("The owning machine is offline. Reconnect it to run Factory workflow actions.");
    }
    if (!peer.capabilities.includes(FACTORY_FEDERATION_CAPABILITY)) {
      throw new Error(`${peer.shortLabel ?? peer.label} needs an update to support remote Factory workflow actions.`);
    }
    if (!peer.capabilities.includes("turn_control")) {
      throw new Error(`${peer.shortLabel ?? peer.label} does not allow turn control for remote Factory actions.`);
    }
    return { federation, peer };
  }

  private async resolveOwnedLocalItemForAction(
    candidateProjectKey: string,
    backend: AppServerBackendKind,
    threadId: string,
  ): Promise<FactoryLocalItem | undefined> {
    if (candidateProjectKey.startsWith("directory:")) {
      const direct = await this.readLocalOnlyFactoryItems([candidateProjectKey]);
      const found = direct.find((candidate) => candidate.backend === backend && candidate.threadId === threadId);
      if (found) return found;
    }
    // Security & cross-machine resilience: resolve the thread's real local project from our own registry.
    let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
    try {
      registry = getDesktopBackendRegistry();
    } catch {
      return undefined;
    }
    const threads = await registry.listThreads({ callerReason: "factory-local-action", enrichDirectories: true });
    const thread = threads.find((candidate) => candidate.source === backend && candidate.id === threadId);
    if (!thread) return undefined;
    const ownedProjectKey = normalizeFactoryLocalProjectKey(thread as unknown as NavigationThreadSummary);
    if (!ownedProjectKey) return undefined;
    const items = await this.readLocalOnlyFactoryItems([ownedProjectKey]);
    return items.find((candidate) => candidate.backend === backend && candidate.threadId === threadId);
  }

  factoryLaunchPublicationPorts(): FactoryLaunchPublicationPorts {
    return {
      resolveOrigin: async (input) => {
        const project = await this.resolveFactoryProject(input.ownerProjectKey);
        const origin = project?.origin;
        const checkout = await readFactoryDeliveryRemote(input.worktreePath);
        if (!origin || !checkout || origin.host !== "github.com" || checkout.host !== origin.host
          || checkout.owner.toLowerCase() !== origin.owner.toLowerCase()
          || checkout.repo.toLowerCase() !== origin.repo.toLowerCase()
          || (checkout.remoteName ?? "origin") !== (origin.remoteName ?? "origin")
          || !getDesktopSettingsService().isForgeEnabled("github")) {
          throw new Error("Confirm the project's GitHub delivery remote and enable GitHub before publication.");
        }
        if (input.step.kind !== "open_pr") return origin;
        const registry = getDesktopBackendRegistry();
        const repository = { ...origin, provider: "github" as const };
        const assertForge = input.approved
          ? await registry.prepareOperatorPullRequestPolicy(input.threadId, repository, input.backend)
          : await registry.prepareFactoryStandingForgePolicy(input.threadId, repository, "pull_requests", input.backend);
        assertForge();
        return { ...origin, assertForge };
      },
      requestGithub: (...args) => this.getForgeCiClient().requestGithub(...args),
      attach: async ({ backend, threadId }, url) => {
        if (this.getOverlayStore().readThreadPullRequestUrls({ backend, threadId }).includes(url)) return;
        const result = await getDesktopBackendRegistry().attachThreadPullRequest({ backend, threadId, url });
        if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) {
          throw new Error("The ready PR exists. Resume publication to attach it to this thread.");
        }
      },
    };
  }

  async openFactoryLocalPullRequestForOwner(
    request: Omit<FactoryOpenLocalPrRequestPayload, "instanceId">,
    authorize?: (headOid: string) => Promise<void>,
  ): Promise<FactoryOpenLocalPrResultPayload> {
    const key = buildThreadIdentityKey(request.backend, request.threadId);
    if (this.openingFactoryPullRequests.has(key)) throw new Error("Factory is already opening a pull request for this thread.");
    this.openingFactoryPullRequests.add(key);
    try {
      return await this.openFactoryPullRequestFromWorktree(request, authorize);
    } finally {
      this.openingFactoryPullRequests.delete(key);
    }
  }

  private async openFactoryPullRequestFromWorktree(
    request: Omit<FactoryOpenLocalPrRequestPayload, "instanceId">,
    authorize?: (headOid: string) => Promise<void>,
  ): Promise<FactoryOpenLocalPrResultPayload> {
    const candidateProjectKey = request.ownerProjectKey ?? request.projectKey;
    const item = await this.resolveOwnedLocalItemForAction(candidateProjectKey, request.backend, request.threadId);
    if (!item) {
      throw new Error("This local thread is no longer eligible in Factory.");
    }
    if (item.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && item.prMode === "late") {
      throw new Error("Complete the PR Late workflow and approve its verified commit in Factory.");
    }
    if (item.peer) {
      throw new Error(`This thread runs on ${item.peer.instanceLabel}. Open the pull request from that host.`);
    }
    if (!item.worktreePath) {
      throw new Error("This local thread has no local checkout path.");
    }
    guardFactoryLaunchLocalPr(getExistingDesktopConfigStore()?.read("factory"), item);
    const ownedProjectKey = item.ownerProjectKey ?? item.projectKey;
    const project = authorize ? await this.resolveFactoryProject(ownedProjectKey)
      : await this.resolveOwnedFactoryProjectContext(ownedProjectKey, item.worktreePath);
    const origin = project?.origin;
    if (!origin) {
      throw new Error("This project has no confirmed GitHub origin.");
    }
    const cwd = item.worktreePath;
    const rebaseRequired = Boolean(item.plan.some((entry) => entry.step.kind === "rebase" && entry.step.enabled !== false));

    return await openFactoryLocalPullRequest(
      {
        beforePublish: () => guardFactoryLaunchLocalPr(getExistingDesktopConfigStore()?.read("factory"), item),
        authorize: authorize ? async (headOid) => {
          await authorize(headOid);
          await this.assertFactoryPublicationPolicy(ownedProjectKey, cwd, origin, item.baseBranch, request.draft === true);
        } : undefined,
        resolveWorktree: async () => ({
          cwd,
          origin,
          remoteName: origin.remoteName,
          title: item.title,
          baseBranch: item.baseBranch,
          badges: item.badges,
          rebaseRequired,
        }),
        requestGithub: (...args) => this.getForgeCiClient().requestGithub(...args),
        attachPullRequest: async (attached) => {
          await getDesktopBackendRegistry().attachThreadPullRequest({
            backend: attached.backend,
            threadId: attached.threadId,
            url: attached.prUrl,
          });
        },
        clearWorkflowRun: (backend, threadId) => {
          const store = createFactoryWorkflowRunStorage();
          if (store.get(backend, threadId)) {
            store.delete(backend, threadId);
          }
        },
      },
      { ...request, projectKey: ownedProjectKey },
    );
  }

  async openFactoryLocalPullRequest(
    request: FactoryOpenLocalPrRequestPayload,
  ): Promise<FactoryOpenLocalPrResultPayload> {
    if (request.instanceId) {
      const remote = this.resolveRemoteFactoryPeer(request.instanceId);
      if (remote) {
        const remoteBackend = remote.federation.remoteBackend(remote.peer.target);
        if (!remoteBackend.openFactoryLocalPullRequest) {
          throw new Error(`${remote.peer.shortLabel ?? remote.peer.label} does not support remote Factory PR creation.`);
        }
        const { instanceId: _ignored, ...wireRequest } = request;
        return await remoteBackend.openFactoryLocalPullRequest({
          ...wireRequest,
          projectKey: request.ownerProjectKey ?? request.projectKey,
        });
      }
    }
    const { instanceId: _ignored, ...ownerRequest } = request;
    return await this.openFactoryLocalPullRequestForOwner(ownerRequest);
  }

  async advanceFactoryLocalStepForOwner(
    request: Omit<FactoryAdvanceLocalStepRequestPayload, "instanceId">,
    automatic?: { headOid: string; draft?: boolean },
  ): Promise<FactoryAdvanceLocalStepResultPayload> {
    if (request.approval) throw new Error("Only the local operator window can approve publication.");
    if (request.verifyRetry) {
      if (automatic || request.override !== undefined || request.landing || request.draft !== undefined
        || request.branchName !== undefined || request.commitMessage !== undefined) throw new Error("Select only Retry Verify.");
      const { headOid, baseOid, policyKey } = request.verifyRetry;
      return this.approveFactoryLaunch({ ...request, approval: { headOid, baseOid, policyKey } });
    }
    const key = buildThreadIdentityKey(request.backend, request.threadId);
    if (this.runningFactoryWorkflowSteps.has(key)) throw new Error("A Factory workflow step is already running for this thread.");
    this.runningFactoryWorkflowSteps.add(key);
    try {
      return await this.advanceOwnedWorkflowStep(request, automatic);
    } finally {
      this.runningFactoryWorkflowSteps.delete(key);
    }
  }

  private async assertFactoryPublicationPolicy(projectKey: string, cwd: string, expected: FactoryOrigin, baseBranch: string, draft: boolean) {
    const origin = await readFactoryDeliveryRemote(cwd);
    const remote = expected.remoteName ?? "origin";
    if (!origin || (origin.remoteName ?? "origin") !== remote || origin.host !== expected.host
      || origin.owner.toLowerCase() !== expected.owner.toLowerCase() || origin.repo.toLowerCase() !== expected.repo.toLowerCase()) {
      throw new FactoryWorkflowAuthorityChanged("The Factory delivery remote changed. Refresh the workflow before opening a pull request.");
    }
    const parsed = await this.factoryPolicyReader.readDefaultBranchPolicy(cwd, { remote });
    const config = getExistingDesktopConfigStore()?.read("factory");
    const policy = effectiveFactoryPolicy(parsed, config?.projectPolicies?.[projectKey]).policy;
    const library = config?.workflowLibrary ?? { workflows: [], snippets: [], assignments: {} };
    const { steps } = resolveEffectiveProjectWorkflow(projectKey, library, policy.workflow);
    const authority = factoryOpenPrAuthority(steps.find((step) => step.kind === "open_pr"));
    if (!getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld || !hasFactoryAutomaticWorkflowGrant(projectKey, config)
      || factoryDeliveryPolicyBranch(policy.source, remote) !== baseBranch
      || (policy.autopilot.mode !== "semi_auto" && policy.autopilot.mode !== "enforce")
      || authority !== (draft ? "auto_draft" : "auto_ready")) {
      throw new FactoryWorkflowAuthorityChanged("Factory publication authority changed. Refresh the workflow before opening a pull request.");
    }
  }

  private async advanceOwnedWorkflowStep(
    request: Omit<FactoryAdvanceLocalStepRequestPayload, "instanceId">,
    automatic?: { headOid: string; draft?: boolean },
  ): Promise<FactoryAdvanceLocalStepResultPayload> {
    const workflowRunStore = createFactoryWorkflowRunStorage();
    const candidateProjectKey = request.ownerProjectKey ?? request.projectKey;
    const resolvedItem = await this.resolveOwnedLocalItemForAction(candidateProjectKey, request.backend, request.threadId);
    if (!resolvedItem) throw new Error("This local thread is no longer eligible in Factory.");
    const ownedProjectKey = resolvedItem.ownerProjectKey ?? resolvedItem.projectKey;
    const late = resolvedItem.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && resolvedItem.prMode === "late";
    if (automatic && (!getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld
      || !hasFactoryAutomaticWorkflowGrant(ownedProjectKey, getExistingDesktopConfigStore()?.read("factory"))
      || !resolvedItem?.disposition.auto || resolvedItem.headOid !== automatic.headOid
      || resolvedItem.disposition.nextStep?.step.id !== request.stepId
      || (automatic.draft !== undefined && Boolean(resolvedItem.disposition.nextStep.step.draft) !== automatic.draft))) {
      throw new FactoryWorkflowAuthorityChanged("Factory workflow authority or the worktree head changed.");
    }
    const control = late ? reserveFactoryLaunchControl(resolvedItem, request, workflowRunStore) : undefined;
    return await advanceFactoryLocalStep(
      {
        readLocalItem: async (_projectKey, backend, threadId) =>
          resolvedItem.backend === backend && resolvedItem.threadId === threadId ? resolvedItem : undefined,
        readWorkflowLibrary: () => getExistingDesktopConfigStore()?.read("factory").workflowLibrary
          ?? { workflows: [], snippets: [], assignments: {} },
        readWorkflowRun: control?.readWorkflowRun ?? ((backend, threadId) => workflowRunStore.get(backend, threadId)),
        saveWorkflowRun: control?.saveWorkflowRun ?? ((run) => { workflowRunStore.upsert(run); }),
        listProjectSkills: (projectKey) => this.listFactoryProjectSkills({ projectKey }),
        submitThreadReply: async ({ backend, threadId, prompt }) => {
          const result = await getDesktopBackendRegistry().submitThreadReply(
            {
              backend,
              threadId,
              input: [{ type: "text", text: prompt }],
            },
            "desktop",
          );
          return { turnId: "turnId" in result && typeof result.turnId === "string" ? result.turnId : undefined };
        },
        startManagedReview: async ({ backend, threadId, baseBranch }) => {
          await getDesktopBackendRegistry().startReview({
            backend,
            threadId,
            target: { type: "baseBranch", branch: baseBranch },
            ...(resolvedItem?.prMode === "local" ? { runMode: "pwragent-sub-agent" as const, cwd: resolvedItem.worktreePath } : {}),
          });
        },
        declineOpenReviewFindings: async ({ backend, threadId, reviewId, reason }) => {
          const store = createThreadReviewStorage();
          store.runExclusive(() => {
            const targetReview = reviewId
              ? store.get(reviewId)
              : [...store.iterate({ backend, threadId, status: "open" })][0];
            if (!targetReview) return;
            const now = Date.now();
            const updatedItems = targetReview.items.map((finding) => (
              finding.status === "open"
                ? {
                  ...finding,
                  status: "declined" as const,
                  updatedAt: now,
                  resolution: { note: reason, actor: "user" as const, at: now },
                }
                : finding
            ));
            store.update({
              ...targetReview,
              status: "handled",
              updatedAt: now,
              items: updatedItems,
            });
          });
        },
        openLocalPullRequest: (openReq) => this.openFactoryLocalPullRequestForOwner(openReq, automatic ? async (headOid) => {
          const current = await this.resolveOwnedLocalItemForAction(ownedProjectKey, request.backend, request.threadId);
          const step = current?.disposition.nextStep?.step;
          if (!getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld
            || !hasFactoryAutomaticWorkflowGrant(ownedProjectKey, getExistingDesktopConfigStore()?.read("factory"))
            || !current?.disposition.auto || current.headOid !== automatic.headOid || headOid !== automatic.headOid
            || step?.id !== request.stepId || step.kind !== "open_pr" || Boolean(step.draft) !== automatic.draft) {
            throw new FactoryWorkflowAuthorityChanged("Factory workflow authority or the worktree head changed.");
          }
        } : undefined),
        verifyLocal: async (item) => {
          let parsed: ParsedFactoryPolicy | undefined;
          return await verifyFactoryLocalDelivery({
            cwd: item.worktreePath!, expectedBaseOid: item.git.baseTipCommit, expectedHeadOid: item.headOid,
            prepare: async () => {
              const { project, baseRef } = await this.resolveFactoryLocalDelivery(ownedProjectKey, item);
              parsed = await this.factoryPolicyReader.readDefaultBranchPolicy(project.path, baseRef);
              if (parsed.policy.source.commitOid !== item.git.baseTipCommit) {
                throw new Error("The local worktree or base moved. Refresh and run Verify again.");
              }
              return {
                baseRef, commands: parsed.policy.verify.commands,
                setup: await prepareVerifySetup(item.worktreePath!, parsed.policy.source.commitOid, parsed.policy.verify),
              };
            },
            authorize: automatic ? () => {
              const config = getExistingDesktopConfigStore()?.read("factory");
              // The lease and grant apply even if the first policy read fails.
              const policy = parsed && effectiveFactoryPolicy(parsed, config?.projectPolicies?.[ownedProjectKey]).policy;
              if (!getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld || !hasFactoryAutomaticWorkflowGrant(ownedProjectKey, config)
                || (policy && policy.autopilot.mode !== "semi_auto" && policy.autopilot.mode !== "enforce")) {
                throw new FactoryWorkflowAuthorityChanged("Factory Verify authority changed.");
              }
            } : undefined,
          });
        },
        rebaseLocal: async (item) => {
          const { baseRef } = await this.resolveFactoryLocalDelivery(ownedProjectKey, item);
          await localDeliveryGit(item.worktreePath!, ["rebase", "--no-autostash", baseRef], { timeoutMs: 120_000 });
        },
        landLocal: async (item, landing) => {
          const { project, baseRef } = await this.resolveFactoryLocalDelivery(ownedProjectKey, item);
          return await landFactoryLocalDelivery(localDeliveryGit, {
            ...landing, projectPath: project.path, cwd: item.worktreePath!, baseRef, title: item.title,
          });
        },
      },
      { ...request, projectKey: ownedProjectKey },
    ).catch((error: unknown) => {
      const step = resolvedItem?.disposition.nextStep?.step;
      if (!late && automatic && step && !(error instanceof FactoryWorkflowAuthorityChanged)) {
        recordFactoryAutomaticWorkflowFailure({
          readWorkflowRun: (backend, threadId) => workflowRunStore.get(backend, threadId),
          saveWorkflowRun: (run) => { workflowRunStore.upsert(run); },
        }, resolvedItem, step, Date.now());
      }
      throw error;
    }).finally(() => control?.finish());
  }

  private async resolveFactoryLocalDelivery(projectKey: string, item: FactoryLocalItem) {
    const project = await this.resolveFactoryProject(projectKey);
    if (!project?.path || project.origin || !item.worktreePath || item.prMode !== "local") {
      throw new Error("Local delivery requires a tracked local-only Git checkout.");
    }
    const baseRef = await readFactoryLocalBaseRef(localDeliveryGit, project.path);
    if (!baseRef || baseRef !== `refs/heads/${item.baseBranch}`) throw new Error("The local default branch changed. Refresh Factory.");
    return { project, baseRef };
  }

  installFactoryLaunchOwner(owner: FactoryLaunchOwner): void {
    if (this.prPollingShuttingDown || this.factoryLaunchOwner) throw new Error("Factory launch owner is unavailable or already installed.");
    this.factoryLaunchOwner = owner;
    this.startFactoryLaunchScheduler();
  }

  async requestFactoryLaunch(): Promise<void> {
    this.factoryLaunchScheduler?.request();
    await this.factoryLaunchScheduler?.drain();
  }

  private startFactoryLaunchScheduler() {
    const owner = this.factoryLaunchOwner;
    if (!owner || this.factoryLaunchScheduler || !this.ownerNavigationActive || this.prPollingShuttingDown) return;
    const scheduler = createFactoryAutomaticScheduler({
      owner,
      store: createFactoryWorkflowRunStorage(),
      discover: async () => {
        if (!this.factoryLaunchLeaseHeld()) return [];
        const config = getExistingDesktopConfigStore()?.read("factory");
        const keys = Object.keys(config?.workflowLibrary?.assignments ?? {})
          .filter((key) => hasFactoryLaunchGrant(key, config));
        return this.readLocalOnlyFactoryItems(keys, { launch: true });
      },
      ready: (item, setup, reservation) => this.factoryLaunchReady(item, setup, reservation),
      ownsClaim: () => this.factoryLaunchLeaseHeld(),
      acceptStoppedTurn: ({ backend, threadId }, turnId) =>
        this.factoryStoppedTurns.accept(buildThreadIdentityKey(backend, threadId), turnId),
      confirm: (item, selected, reservation) => this.confirmFactoryLaunch(item, selected, reservation),
      reconcileHandbacks: () => this.reconcileFactoryPublicationHandbacks({ checkWorktrees: true }),
      notifyFailure: notice => getThreadTodoService().raiseFactoryNotice(notice),
      failed: (error) => logDebug("Factory launch observation failed", { error: String(error) }),
    });
    this.factoryLaunchScheduler = scheduler;
    this.factoryLaunchConfigUnsubscribe?.();
    this.factoryLaunchConfigUnsubscribe = getExistingDesktopConfigStore()?.subscribe?.(["factory"], () => {
      void this.reconcileFactoryPublicationHandbacks().catch(() => undefined);
    });
    // Restart, lease handover, a saved grant or a completed review can all
    // make work eligible without a turn notification or an open window.
    this.factoryLaunchTimer = setInterval(scheduler.request, 60_000);
    this.factoryLaunchTimer.unref();
    scheduler.request();
  }

  private async reconcileFactoryPublicationHandbacks(options?: { checkWorktrees?: boolean }): Promise<void> {
    if (!this.factoryLaunchLeaseHeld()) return;
    let store: ReturnType<typeof createFactoryWorkflowRunStorage>;
    try {
      store = createFactoryWorkflowRunStorage();
    } catch {
      return;
    }
    await reconcileActivePublicationHandbacks({
      store,
      readConfig: () => getExistingDesktopConfigStore()?.read("factory"),
      evidenceDir: path.join(resolveActiveProfileDir(), "state", "factory-launch"),
      resolveOrigin: async (projectKey) => (await this.resolveFactoryProject(projectKey))?.origin,
      readCheckout: options?.checkWorktrees ? async (backend, threadId) => {
        let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
        try {
          registry = getDesktopBackendRegistry();
        } catch {
          return undefined;
        }
        const thread = registry.getCachedNavigationThread({ backend, threadId });
        if (!thread) return undefined;
        const projectKey = normalizeFactoryLocalProjectKey(thread as NavigationThreadSummary);
        if (!projectKey) return undefined;
        const items = await this.readLocalOnlyFactoryItems([projectKey], { selected: thread });
        const item = items.find((entry) => entry.backend === backend && entry.threadId === threadId);
        if (!item) return undefined;
        return {
          worktreePath: item.worktreePath,
          branch: item.branch,
          detached: item.detached,
          headOid: item.headOid,
          baseBranch: item.baseBranch,
          policyKey: item.policyKey,
        };
      } : undefined,
    });
  }

  private factoryLaunchLeaseHeld(): boolean {
    if (!this.ownerNavigationActive || this.prPollingShuttingDown
      || !getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld) return false;
    const registry = getDesktopBackendRegistry();
    return !registry.isRestartGateClosed() && registry.getStartupProviderRefreshStatus()?.state === "ready";
  }

  private factoryLaunchReady(
    item: FactoryLocalItem, setup?: Awaited<ReturnType<FactoryLaunchOwner["readSetup"]>>, reservation?: FactoryLaunchReservation,
  ): boolean {
    if (!this.factoryLaunchLeaseHeld()) return false;
    const config = getExistingDesktopConfigStore()?.read("factory");
    const library = config?.workflowLibrary;
    if (!library || !item.worktreePath || !hasFactoryLaunchGrant(item.projectKey, config, item.threadRef)) return false;
    if (setup) {
      // The repository can narrow publication to Ask even when the profile allows Ready.
      const plan = resolveFactoryLaunchPlan(item.projectKey, item.worktreePath, item.branch, item.baseBranch, library, setup.workflow);
      if (item.policyKey !== plan.policyKey) return false;
    }
    const registry = getDesktopBackendRegistry();
    const key = buildThreadIdentityKey(item.backend, item.threadId);
    return !this.runningFactoryWorkflowSteps.has(key) && !this.openingFactoryPullRequests.has(key)
      && !registry.resolvePausedThreadProject(item)
      && (reservation ? reservation.ownsReservation() : !registry.stackThreadActive(item) && !registry.threadSettleBusy(item));
  }

  private readonly factoryStoppedTurns = createFactoryStoppedTurns();

  private async confirmFactoryLaunch(
    item: FactoryLocalItem,
    selected: FactoryLaunchSelection,
    reservation?: FactoryLaunchReservation,
    allowHandbackId?: string,
  ) {
    const activeHandback = activeFactoryHandback(item);
    if (activeHandback && activeHandback.id !== allowHandbackId) {
      throw new Error("Publication is handed to the thread. Return it to PR Late first.");
    }
    const registry = getDesktopBackendRegistry();
    const { backend, threadId } = item;
    const [project, threads, activity, locked, cwd] = await Promise.all([
      this.resolveFactoryProject(item.projectKey),
      this.readFactoryDeliveryRepoThreads(item.projectKey, "local"),
      reservation ? undefined : this.readDependencyPrerequisiteActivity({ backend, threadId }),
      registry.isThreadLocked({ backend, threadId }),
      registry.resolveThreadWorkspaceCwd(backend, threadId),
    ]);
    const own = threads.filter((thread) => thread.threadRef === item.threadRef);
    const owner = own[0];
    const replay = selected.resume && selected.step.kind === "open_pr";
    // A reservation proves that its owner holds the thread, so it needs no turn history.
    const turn = reservation ? undefined
      : this.factoryStoppedTurns.decide(buildThreadIdentityKey(backend, threadId), item.run, selected, activity);
    if (!reservation && await operatorPublicationPending(path.join(resolveActiveProfileDir(), "state", "factory-launch"), item)) {
      throw new Error("PR unconfirmed. Check the existing PR in the owning thread.");
    }
    const uxChild = this.factoryLaunchOwner?.uxChildRef?.(item);
    const otherPublisherFlags = await Promise.all(threads.map(async (thread) => {
      if (thread.threadRef === item.threadRef) return false;
      const parsed = parseThreadUrl(thread.threadRef);
      let handoffOrigin: import("@pwragent/shared/contracts/thread-orchestration-tools").ThreadHandoffOrigin | undefined;
      if (parsed?.backend === "claude" && !parsed.instanceId && thread.status === "idle"
        && thread.worktreePath === item.worktreePath && item.branch && thread.branches.includes(item.branch)) {
        handoffOrigin = (await this.getOverlayStore().getThreadOverlayState({
          backend: parsed.backend, threadId: parsed.threadId,
        }).catch(() => undefined))?.handoffOrigin;
      }
      if (isIdleSameWorkspaceUxChild({
        owner: item,
        candidate: {
          backend: parsed?.backend,
          threadRef: thread.threadRef,
          handoffOrigin,
          worktreePath: thread.worktreePath,
          branches: thread.branches,
          idle: thread.status === "idle",
          hasPrs: thread.pullRequests.length > 0,
        },
        knownChildRef: uxChild,
      })) {
        return false;
      }
      return thread.pullRequests.some((pr) => pr.headBranch === item.branch
          || owner?.pullRequests.some((mine) => mine.number === pr.number))
        || (thread.branches.includes(item.branch!)
          && (thread.status === "active"
            || thread.adoptionAllowed
            || Boolean(thread.worktreePath)
            || (!isNonOwnedFactoryBranch(item.branch)
              && (thread.status === "offline" || Boolean(parsed?.instanceId)))));
    }));
    const otherPublisher = otherPublisherFlags.some(Boolean);
    if (!project?.path || !project.origin || !item.worktreePath || !item.branch || !cwd
      || own.length !== 1 || !owner?.adoptionAllowed || Boolean(owner.offlineHoldReason) || !owner.worktreePath
      || (owner.status !== "idle" && !(reservation && owner.status === "active"))
      || normalizeWorktreePathForComparison(cwd) !== normalizeWorktreePathForComparison(item.worktreePath)
      || normalizeWorktreePathForComparison(owner.worktreePath) !== normalizeWorktreePathForComparison(cwd)
      || !owner.branches.includes(item.branch) || otherPublisher || (!replay && owner.pullRequests.length)
      || locked || !(reservation ? reservation.ownsReservation() : turn?.ready)) {
      throw new Error("Factory could not confirm a single idle owner on the intended branch.");
    }
    const { host, owner: org, repo, remoteName } = project.origin;
    await confirmFactoryLaunchCheckout(item, project.path, `${host}/${org}/${repo}`, remoteName ?? "origin");
    const overlay = await this.getOverlayStore().getThreadOverlayState({ backend, threadId });
    if ((overlay?.snoozedUntil ?? 0) > Date.now()) throw new Error("The Factory thread is snoozed.");
    const attached = this.attachedPrsByThreadKey.get(buildThreadIdentityKey(backend, threadId))?.prs ?? overlay?.prs ?? [];
    assertFactoryLaunchUnpublished(item, `${host}/${org}/${repo}`, this.canonicalizePrs(attached), replay);
    if (turn?.failed) return turn.failed;
    if (!selected.reconcileOnly && (selected.step.kind === "verify" || selected.step.kind === "open_pr")) {
      const live = registry.reviewsInProgress();
      for (const review of live) {
        if (review.parentBackend === backend && review.parentThreadId === threadId) {
          throw new Error("Wait for the current review to finish.");
        }
      }
      for (const review of createThreadReviewStorage().iterate({ backend, threadId, status: "all" })) {
        if (review.status === "open" && review.items.some((finding) => finding.status === "open")) {
          throw new Error("Resolve open review findings before verification or publication.");
        }
      }
    }
  }

  async approveFactoryLaunch(request: FactoryAdvanceLocalStepRequestPayload): Promise<FactoryAdvanceLocalStepResultPayload> {
    if (!this.factoryLaunchScheduler) throw new Error("Wait for the local Factory owner to finish starting.");
    return await this.factoryLaunchScheduler.approve(request);
  }

  async runFactoryLaunchUxAction(
    request: FactoryLaunchUxActionRequestPayload,
  ): Promise<FactoryLaunchUxActionResultPayload> {
    if (request.instanceId) {
      throw new Error("Approve Factory UX actions on the owning machine.");
    }
    if (!this.factoryLaunchOwner?.runUxAction || !this.factoryLaunchLeaseHeld()) {
      throw new Error("Wait for the local Factory owner to finish starting.");
    }
    const items = await this.readLocalOnlyFactoryItems([request.projectKey]);
    const item = items.find((candidate) => (
      !candidate.peer
      && candidate.projectKey === request.projectKey
      && candidate.backend === request.backend
      && candidate.threadId === request.threadId
    ));
    if (!item) {
      throw new Error("Approval is stale or the thread is no longer eligible. Refresh Factory.");
    }
    if (activeFactoryHandback(item)) {
      throw new Error("Publication is handed to the thread. Return it to PR Late first.");
    }
    const result = await this.factoryLaunchOwner.runUxAction(item, request);
    this.factoryLaunchScheduler?.request();
    return result;
  }

  async factoryPublicationHandback(
    request: FactoryPublicationHandbackRequest,
  ): Promise<FactoryPublicationHandbackResponse> {
    const owner = this.factoryLaunchOwner;
    if (!owner) throw new Error("Wait for the local Factory owner to finish starting.");
    const registry = getDesktopBackendRegistry();
    const evidenceDir = path.join(resolveActiveProfileDir(), "state", "factory-launch");
    const response = await handleFactoryPublicationHandbackAction(
      {
        evidenceDir,
        leaseHeld: () => this.factoryLaunchLeaseHeld(),
        readConfig: () => getExistingDesktopConfigStore()?.read("factory"),
        readItem: (projectKey, backend, threadId) => this.resolveOwnedLocalItemForAction(projectKey, backend, threadId),
        readSetup: (projectKey) => owner.readSetup(projectKey),
        resolveOrigin: async (projectKey) => (await this.resolveFactoryProject(projectKey))?.origin,
        validateCheckout: async (item, origin) => {
          const project = await this.resolveFactoryProject(item.ownerProjectKey ?? item.projectKey);
          const cwd = await registry.resolveThreadWorkspaceCwd(item.backend, item.threadId).catch(() => undefined);
          if (!project?.path || !item.worktreePath || !cwd
            || canonicalCheckoutPathKey(cwd) !== canonicalCheckoutPathKey(item.worktreePath)) {
            return "The thread no longer owns this local worktree. Refresh Factory.";
          }
          const checkoutRemote = await readFactoryDeliveryRemote(item.worktreePath).catch(() => undefined);
          if (!checkoutRemote
            || checkoutRemote.host !== origin.host
            || checkoutRemote.owner.toLowerCase() !== origin.owner.toLowerCase()
            || checkoutRemote.repo.toLowerCase() !== origin.repo.toLowerCase()
            || (checkoutRemote.remoteName ?? "origin") !== (origin.remoteName ?? "origin")) {
            return "This worktree does not match the project's GitHub repository. Refresh Factory.";
          }
          try {
            await confirmFactoryLaunchCheckout(
              item,
              project.path,
              `${origin.host}/${origin.owner}/${origin.repo}`,
              origin.remoteName ?? "origin",
            );
          } catch (error) {
            return error instanceof Error
              ? error.message
              : "Check out a clean work branch with commits ahead of the base and refresh Factory.";
          }
          return undefined;
        },
        resolveForgeAccess: (backend, threadId, origin) =>
          registry.resolveOperatorPullRequestAccess(threadId, { ...origin, provider: "github" }, backend),
        isForgeEnabled: (provider) => getDesktopSettingsService().isForgeEnabled(provider),
        isOpeningPullRequest: (backend, threadId) =>
          this.openingFactoryPullRequests.has(buildThreadIdentityKey(backend, threadId)),
        isSchedulerBusy: (itemKey) => this.factoryLaunchScheduler?.isBusy(itemKey) ?? false,
        activeTurnId: (backend, threadId) => registry.getActiveTurnForThread({ backend, threadId })?.turnId,
        isLiveReviewRunning: (backend, threadId) => {
          for (const live of registry.reviewsInProgress()) {
            if (live.parentBackend === backend && live.parentThreadId === threadId) return true;
          }
          return false;
        },
        requestGithub: this.factoryLaunchPublicationPorts().requestGithub,
        store: createFactoryWorkflowRunStorage(),
      },
      request,
    );
    if (request.action === "return" && response.ok) {
      this.factoryLaunchScheduler?.request();
    }
    return response;
  }

  private scheduleAutomaticFactorySteps(items: readonly FactoryLocalItem[]) {
    if (!getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld) return;
    const config = getExistingDesktopConfigStore()?.read("factory");
    const now = Date.now();
    const exclusions = new Map<string, ReadonlySet<string>>();
    if (items.some((item) => item.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && item.prMode === "late"
      && !item.peer && !item.agentRunning && (!item.ownerProjectKey || item.ownerProjectKey === item.projectKey)
      && (item.run?.heldUntil ?? 0) <= now && (item.snoozedUntil ?? 0) <= now
      && (item.disposition.auto || item.disposition.stoppedTurn || item.run?.running?.claim)
      && hasFactoryLaunchGrant(item.projectKey, config, item.threadRef, exclusions))) this.factoryLaunchScheduler?.request();
    const item = items.find((candidate) => {
      const step = candidate.disposition.nextStep?.step;
      if (candidate.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && candidate.prMode === "late") return false;
      return !candidate.peer && candidate.headOid && candidate.disposition.auto && step
        && hasFactoryAutomaticWorkflowGrant(candidate.ownerProjectKey ?? candidate.projectKey, config)
        && !this.runningFactoryWorkflowSteps.has(buildThreadIdentityKey(candidate.backend, candidate.threadId))
        && (step.kind === "open_pr" || candidate.prMode === "local")
        && this.automaticFactorySteps.get(candidate.key) !== `${candidate.headOid}:${candidate.git.baseTipCommit}:${step.id}:${step.draft}`;
    });
    if (!item) return;
    const { step } = item.disposition.nextStep!;
    const signature = `${item.headOid}:${item.git.baseTipCommit}:${step.id}:${step.draft}`;
    if (this.automaticFactorySteps.size >= 500) this.automaticFactorySteps.delete(this.automaticFactorySteps.keys().next().value!);
    this.automaticFactorySteps.set(item.key, signature);
    void this.advanceFactoryLocalStepForOwner({
      projectKey: item.projectKey, backend: item.backend, threadId: item.threadId, stepId: step.id,
    }, { headOid: item.headOid!, ...(step.kind === "open_pr" ? { draft: Boolean(step.draft) } : {}) })
      .then((result) => result.action === "verified_locally" || result.action === "rebased_locally"
        ? this.advanceFactoryWorkflowAfterTurn(item) : undefined)
      .catch((error: unknown) => {
        if (error instanceof FactoryWorkflowAuthorityChanged && this.automaticFactorySteps.get(item.key) === signature) {
          this.automaticFactorySteps.delete(item.key);
        }
        logDebug("Factory automatic workflow action failed", {
          backend: item.backend, threadId: item.threadId, step: step.kind,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private readonly factoryDeliveryChecks = new Map<string, Promise<boolean>>();

  private async advanceFactoryWorkflowAfterTurn(identity: { backend: AppServerBackendKind; threadId: string }) {
    if (!getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld) return;
    const thread = getDesktopBackendRegistry().getCachedNavigationThread(identity);
    const projectKey = thread && normalizeFactoryLocalProjectKey(thread as NavigationThreadSummary);
    const config = getExistingDesktopConfigStore()?.read("factory");
    if (!projectKey || !hasFactoryAutomaticWorkflowGrant(projectKey, config)) return;
    if (config?.workflowLibrary?.assignments[projectKey]?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID) {
      let remote = this.factoryDeliveryChecks.get(projectKey);
      if (!remote) {
        remote = this.resolveFactoryProject(projectKey, undefined, { useCachedOrigin: true })
          .then((project) => Boolean(project?.origin))
          .finally(() => this.factoryDeliveryChecks.delete(projectKey));
        this.factoryDeliveryChecks.set(projectKey, remote);
      }
      if (await remote) return;
    }
    const items = await this.readLocalOnlyFactoryItems([projectKey]);
    this.scheduleAutomaticFactorySteps(items.filter((item) => item.backend === identity.backend && item.threadId === identity.threadId));
  }

  async advanceFactoryLocalStep(
    request: FactoryAdvanceLocalStepRequestPayload,
  ): Promise<FactoryAdvanceLocalStepResultPayload> {
    if (request.approval) throw new Error("Only the local operator window can approve publication.");
    if (request.instanceId) {
      const remote = this.resolveRemoteFactoryPeer(request.instanceId);
      if (remote) {
        const remoteBackend = remote.federation.remoteBackend(remote.peer.target);
        if (request.verifyRetry) {
          const reason = verifyRetryUnavailable(remote.peer.capabilities, remote.peer.shortLabel ?? remote.peer.label, remote.peer.factoryRoute);
          if (reason || !request.ownerProjectKey) throw new Error(reason ?? "Refresh the owning project in Factory.");
        }
        if (!remoteBackend.advanceFactoryLocalStep) {
          throw new Error(`${remote.peer.shortLabel ?? remote.peer.label} does not support remote Factory workflow actions.`);
        }
        const { instanceId: _ignored, ...wireRequest } = request;
        return await remoteBackend.advanceFactoryLocalStep({
          ...wireRequest,
          projectKey: request.ownerProjectKey ?? request.projectKey,
        });
      }
    }
    if (request.verifyRetry && request.instanceId !== undefined) throw new Error("The Verify owner changed. Refresh Factory.");
    const { instanceId: _ignored, ...ownerRequest } = request;
    return await this.advanceFactoryLocalStepForOwner(ownerRequest);
  }

  private getFactoryPostMergeContinuationCoordinator(): FactoryPostMergeContinuationCoordinator {
    if (this.factoryContinuationCoordinator) return this.factoryContinuationCoordinator;
    this.factoryContinuationCoordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: async () => {
        let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
        try {
          registry = getDesktopBackendRegistry();
        } catch {
          registry = undefined;
        }
        if (!registry) return [];
        const localThreads = await registry.listThreads({
          callerReason: "factory-post-merge-continuation",
          enrichDirectories: true,
        });
        return await this.hydrateFactoryLocalThreadSummaries(localThreads, registry);
      },
      listOpenThreadTodos: (identity) => {
        try {
          return createThreadTodoStorage().list({ status: "open", backend: identity.backend, threadId: identity.threadId });
        } catch {
          return [];
        }
      },
      readContinuation: (backend, threadId) => {
        try {
          return createFactoryThreadContinuationStorage().get(backend, threadId);
        } catch {
          return undefined;
        }
      },
      saveContinuation: (record) => createFactoryThreadContinuationStorage().upsert(record),
      hasActiveTurn: (identity) => {
        try {
          return getDesktopBackendRegistry().getActiveTurnForThread(identity) !== undefined;
        } catch {
          return false;
        }
      },
      isLiveReviewRunning: (identity) => {
        try {
          for (const live of getDesktopBackendRegistry().reviewsInProgress()) {
            if (live.parentBackend === identity.backend && live.parentThreadId === identity.threadId) {
              return true;
            }
          }
          return false;
        } catch {
          return false;
        }
      },
      readProjectPolicy: async (projectKey) => await this.readEffectiveFactoryContinuationPolicy(projectKey),
      // `git status` walks the worktree, so it keeps the runner's default read timeout.
      readWorktreeHead: async (cwd) => await readFactoryContinuationWorktreeHead(
        cwd,
        (args) => defaultThreadGitRunner(cwd, args),
      ),
      submitThreadReply: async ({ backend, threadId, prompt }) => {
        const result = await getDesktopBackendRegistry().submitThreadReply(
          {
            backend,
            threadId,
            input: [{ type: "text", text: prompt }],
          },
          "desktop",
        );
        return { turnId: "turnId" in result && typeof result.turnId === "string" ? result.turnId : undefined };
      },
      onContinuationChanged: (identity) => {
        const at = Date.now();
        try {
          getDesktopBackendRegistry().publishLocalEvent({
            backend: identity.backend,
            notification: {
              method: "thread/todos/changed",
              params: { backend: identity.backend, threadId: identity.threadId, at },
            },
          });
        } catch {
          // Registry may not be active in isolated unit tests.
        }
        try {
          existingThreadOwner()?.publishThreadTodosChanged({
            backend: identity.backend,
            threadId: identity.threadId,
            at,
          });
        } catch {
          // Federation runtime may not be active.
        }
      },
      onLog: (level, message, details) => {
        if (level === "warn") appServerLog.warn(message, details);
        else appServerLog.info(message, details);
      },
    });
    return this.factoryContinuationCoordinator;
  }

  async controlFactoryThreadContinuationForOwner(
    request: Omit<FactoryControlThreadContinuationRequest, "instanceId">,
  ): Promise<FactoryControlThreadContinuationResult> {
    const ownedProjectKey = request.ownerProjectKey ?? request.projectKey;
    return await this.getFactoryPostMergeContinuationCoordinator().controlThreadContinuation({
      ...request,
      projectKey: ownedProjectKey,
    });
  }

  async controlFactoryThreadContinuation(
    request: FactoryControlThreadContinuationRequest,
  ): Promise<FactoryControlThreadContinuationResult> {
    if (request.instanceId) {
      const remote = this.resolveRemoteFactoryPeer(request.instanceId);
      if (remote) {
        const remoteBackend = remote.federation.remoteBackend(remote.peer.target);
        if (!remoteBackend.controlFactoryThreadContinuation) {
          throw new Error(
            `${remote.peer.shortLabel ?? remote.peer.label} does not support remote Factory post-merge continuation.`,
          );
        }
        const { instanceId: _ignored, ...wireRequest } = request;
        return await remoteBackend.controlFactoryThreadContinuation({
          ...wireRequest,
          projectKey: request.ownerProjectKey ?? request.projectKey,
        });
      }
    }
    const { instanceId: _ignored, ...ownerRequest } = request;
    return await this.controlFactoryThreadContinuationForOwner(ownerRequest);
  }

  async observeMergedPrForFactoryContinuation(input: ObserveMergedPullRequestInput): Promise<void> {
    await this.getFactoryPostMergeContinuationCoordinator().observeMergedPullRequest(input);
  }

  async runFactoryStrandedContinuationSweep(options?: {
    autoDispatch?: boolean;
  }): Promise<void> {
    // Clear transient retry backoffs when an explicit sweep runs (e.g. startup or peer reconnect).
    for (const [key, entry] of this.viewerAutoContinuationAttempted.entries()) {
      if (entry.state === "retry_after") {
        this.viewerAutoContinuationAttempted.delete(key);
      }
    }
    const factoryConfig = getExistingDesktopConfigStore()?.read("factory");
    const trackedKeys = new Set(
      Object.entries(factoryConfig?.tracking ?? {})
        .filter(([, tracked]) => Boolean(tracked))
        .map(([key]) => key),
    );
    await this.getFactoryPostMergeContinuationCoordinator().runStrandedContinuationSweep({
      ...(trackedKeys.size > 0 ? { trackedProjectKeys: trackedKeys } : {}),
      autoDispatch: options?.autoDispatch ?? true,
    });
  }

  private scheduleAutoEligibleContinuationDispatches(items: readonly FactoryLocalItem[]): void {
    const eligible = items.filter((item) => item.continuation?.autoEligible === true);
    if (eligible.length === 0) return;
    const now = Date.now();
    const retryBackoffMs = 10_000;
    let queued = 0;
    for (const item of eligible) {
      if (queued >= FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP) break;
      const continuation = item.continuation!;
      const attemptKey = `${item.key}:${continuation.mergedPr.prKey}`;
      const existingAttempt = this.viewerAutoContinuationAttempted.get(attemptKey);
      if (existingAttempt?.state === "in_flight" || existingAttempt?.state === "settled") {
        continue;
      }
      if (existingAttempt?.state === "retry_after") {
        // Guard against backward wall-clock jumps (NTP/sleep): never wait longer than retryBackoffMs.
        const remainingMs = (existingAttempt.retryAfterAt ?? 0) - now;
        if (remainingMs > 0 && remainingMs <= retryBackoffMs) {
          continue;
        }
      }
      this.viewerAutoContinuationAttempted.set(attemptKey, { state: "in_flight" });
      if (this.viewerAutoContinuationAttempted.size > 500) {
        const first = this.viewerAutoContinuationAttempted.keys().next().value;
        if (first) this.viewerAutoContinuationAttempted.delete(first);
      }
      queued++;
      void this.controlFactoryThreadContinuation({
        projectKey: item.projectKey,
        backend: item.backend,
        threadId: item.threadId,
        action: "dispatch",
        prKey: continuation.mergedPr.prKey,
        prNumber: continuation.mergedPr.prNumber,
        prUrl: continuation.mergedPr.prUrl,
        automatic: true,
        ...(item.peer?.instanceId ? { instanceId: item.peer.instanceId } : {}),
        ...(item.ownerProjectKey ? { ownerProjectKey: item.ownerProjectKey } : {}),
      }).then((result) => {
        if (
          result.status === "dispatched"
          || result.status === "already_handled"
          || result.status === "dismissed"
        ) {
          this.viewerAutoContinuationAttempted.set(attemptKey, { state: "settled" });
        } else {
          // Transient thread_busy or temporary ineligibility: allow retry after a short backoff.
          this.viewerAutoContinuationAttempted.set(attemptKey, {
            state: "retry_after",
            retryAfterAt: Date.now() + retryBackoffMs,
          });
        }
      }).catch((error: unknown) => {
        // Transient RPC/transport error or peer disconnect: allow retry after backoff.
        this.viewerAutoContinuationAttempted.set(attemptKey, {
          state: "retry_after",
          retryAfterAt: Date.now() + retryBackoffMs,
        });
        appServerLog.warn("Automatic Factory post-merge continuation failed", {
          itemKey: item.key,
          prKey: continuation.mergedPr.prKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  private async recordFactoryMergedPullRequestStatus(input: {
    prUrl: string;
    headSha?: string;
  }): Promise<void> {
    const ref = parsePullRequestReferenceUrl(input.prUrl);
    if (!ref) return;
    await this.loadPrStatusRegistry();
    const identity = { provider: ref.provider, org: ref.org, repo: ref.repo, number: ref.number, url: ref.url };
    const statusKey = getPrStatusKey(identity);
    const current = this.prStatusRegistry.get(statusKey)?.pr;
    if (current?.lifecycleState === "merged") {
      this.dismissTerminalPullRequestTodos([current]);
      return;
    }
    const observedAt = this.nextPrObservationTimestamp();
    const mergedPr: PrSummary = {
      ...(current ?? { ...identity, state: "unknown" as const }),
      ...identity,
      lifecycleState: "merged",
      mergeQueue: undefined,
      mergedAt: Date.now(),
      ...(input.headSha ? { headSha: input.headSha } : {}),
    };
    const { changed } = this.rememberPrStatuses([mergedPr], observedAt, "factory-merge");
    if (changed.length === 0) return;
    void this.writePrStatusesToCache(changed, observedAt).catch(() => undefined);
    // Notify open windows so any locally attached PR thread immediately re-projects as merged.
    let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
    try {
      registry = getDesktopBackendRegistry();
    } catch {
      registry = undefined;
    }
    if (!registry) return;
    const affectedBackends = new Set<AppServerBackendKind>();
    for (const [threadKey, attachment] of this.attachedPrsByThreadKey.entries()) {
      if (!attachment.prs.some((candidate) => getPrStatusKey(candidate) === statusKey)) continue;
      const parsed = parseThreadIdentityKey(threadKey);
      if (!parsed) continue;
      affectedBackends.add(parsed.backend);
      void registry.publishLocalEvent({
        backend: parsed.backend,
        notification: {
          method: "thread/pullRequests/updated",
          params: {
            threadId: parsed.threadId,
            prs: attachment.prs,
          },
        },
      }).catch(() => undefined);
    }
    for (const backend of affectedBackends) {
      void this.publishPullRequestStatusUpdates({ backend, prs: changed }).catch(() => undefined);
    }
  }

  private async handleFactoryMergedPullRequest(input: {
    projectKey: string;
    prNumber: number;
    prUrl: string;
    headSha?: string;
    mergeCommitSha?: string;
    source: "factory_merge";
  }): Promise<void> {
    const prKey = canonicalContinuationPrKey({ url: input.prUrl, number: input.prNumber });
    if (!prKey) return;
    // Ensure local prStatusRegistry reflects the merge even if called outside mergeFactoryPullRequest.
    await this.recordFactoryMergedPullRequestStatus({
      prUrl: input.prUrl,
      headSha: input.headSha,
    });
    // 1. Check local owning threads immediately (idempotent with transition observer).
    await this.observeMergedPrForFactoryContinuation({
      prKey,
      prNumber: input.prNumber,
      prUrl: input.prUrl,
      headSha: input.headSha,
      mergeCommitSha: input.mergeCommitSha,
      mergedAt: Date.now(),
      source: input.source,
    });
    // 2. Prompt any connected remote owning peer to refresh the merged PR's status
    // so its own owner-side continuation observer catches up immediately.
    const federation = existingThreadOwner();
    if (federation) {
      const federatedThreads = await this.readFactoryFederatedThreads().catch(() => []);
      const remoteOwners = federatedThreads.filter((thread) =>
        thread.federation?.ref.target.scope === "remote"
        && (thread.prs ?? []).some((pr) => canonicalContinuationPrKey(pr) === prKey));
      const connectedPeersById = new Map(
        federation.connectedPeerTargets().map((peer) => [peer.target.instanceId, peer]),
      );
      await Promise.all(
        remoteOwners.slice(0, 4).map(async (thread) => {
          try {
            const target = thread.federation?.ref.target;
            if (target?.scope !== "remote") return;
            const peer = connectedPeersById.get(target.instanceId);
            if (!peer) return;
            const remoteBackend = federation.remoteBackend(peer.target);
            if (typeof remoteBackend.refreshThreadPullRequests !== "function") return;
            await remoteBackend.refreshThreadPullRequests({
              backend: thread.source,
              threadId: thread.id,
            });
          } catch {
            // Peer may be offline or older; stranded check will catch up on reconnect.
          }
        }),
      );
    }
    // 3. If this project has Semi-auto continuation enabled on this viewer (resolving
    // .pwragent/FACTORY.md + local profile overrides), also check connected federated peers.
    const policy = await this.readEffectiveFactoryContinuationPolicy(input.projectKey);
    if (!isSemiAutoContinuationPolicyEnabled(policy.autopilotMode, policy.autoContinueAfterMerge)) {
      return;
    }
    const items = await this.readFactoryLocalItems({ projectKeys: [input.projectKey] }).catch(() => []);
    const remoteMatches = items.filter(
      (item) => Boolean(item.peer?.instanceId) && item.continuation?.mergedPr.prKey === prKey,
    );
    if (remoteMatches.length > 0) {
      this.scheduleAutoEligibleContinuationDispatches(remoteMatches);
    }
  }

  /**
   * The branch Autopilot reads a project's policy from: Local delivery's local
   * base branch, the GitHub remote Factory delivers through when it is not
   * origin, or undefined for origin's default branch.
   */
  async resolveFactoryPolicySelection(projectKey: string): Promise<string | { remote: string } | undefined> {
    const project = await this.resolveFactoryProject(projectKey, undefined, { useCachedOrigin: true }).catch(() => undefined);
    if (!project?.path || project.remoteOnly) return undefined;
    if (project.origin) return project.origin.remoteName ? { remote: project.origin.remoteName } : undefined;
    return await readFactoryLocalBaseRef(localDeliveryGit, project.path).catch(() => undefined);
  }

  /**
   * The remote Factory delivers through: `origin` or another GitHub remote, or
   * null for Local delivery. Reads the checkout fresh so a pool base never comes
   * from a stale delivery mode, and rejects when the project cannot be read.
   */
  async resolveFactoryDeliveryRemoteName(projectKey: string): Promise<string | null> {
    const project = await this.resolveFactoryProject(projectKey, createScopedSshResolver(), {
      fallbackToCachedOriginOnThrottle: true,
    });
    if (!project?.path || project.remoteOnly) throw new Error("The Factory project has no local checkout.");
    return project.origin ? project.origin.remoteName ?? "origin" : null;
  }

  async resolveFactoryProjectOrigin(projectKey: string): Promise<string | undefined> {
    const project = await this.resolveFactoryProject(projectKey, undefined, {
      fallbackToCachedOriginOnThrottle: true,
    });
    const origin = project?.origin;
    return origin?.host === "github.com" && !origin.owner.includes("/")
      ? `${origin.owner}/${origin.repo}`
      : undefined;
  }

  readFactoryProjectsBatch(request: FactoryProjectsBatchRequest) {
    const activity = createFactoryActivitySnapshot();
    const resolveSsh = createScopedSshResolver();
    const refreshedRepos = new Set<string>();
    const batchProjectKeys = [...new Set(
      (Array.isArray(request?.projects) ? request.projects : [])
        .map((item) => item?.projectKey)
        .filter((key): key is string => typeof key === "string" && isFactoryProjectKey(key)),
    )];
    // Memoize federated thread discovery once across the entire batch so both
    // `linkedPullRequestNumbers` and `collectFactoryLocalPrStates` stay O(1).
    let sharedFederatedThreads: ReturnType<DesktopAppServerService["readFactoryFederatedThreads"]> | undefined;
    const readFederatedThreadsOnce = () => (sharedFederatedThreads ??= this.readFactoryFederatedThreads());
    // Pre-index explicitly imported PRs once across all batch projects (<= P SQLite reads,
    // O(1) lookup per project instead of 2P reads + O(P^2 * R) inner scans).
    let batchImportIndex: {
      byProjectAndRepo: Map<string, Map<string, number[]>>;
      byRepo: Map<string, number[]>;
    } | undefined;
    const ensureBatchImportIndex = () => {
      if (batchImportIndex) return batchImportIndex;
      const byProjectAndRepo = new Map<string, Map<string, number[]>>();
      const byRepo = new Map<string, number[]>();
      try {
        const store = createFactoryAutopilotStorage();
        for (const key of batchProjectKeys) {
          const perRepo = new Map<string, number[]>();
          byProjectAndRepo.set(key, perRepo);
          for (const run of store.listRuns(key, 200)) {
            if (run.source.kind !== "manual_pr" || run.source.importedAt === undefined) continue;
            if (run.status === "completed" || run.status === "cancelled") continue;
            const repoLower = run.source.repository.toLowerCase();
            let list = perRepo.get(repoLower);
            if (!list) {
              list = [];
              perRepo.set(repoLower, list);
            }
            list.push(run.source.prNumber);
            let shared = byRepo.get(repoLower);
            if (!shared) {
              shared = [];
              byRepo.set(repoLower, shared);
            }
            shared.push(run.source.prNumber);
          }
        }
      } catch {
        // No profile state yet: nothing explicitly imported.
      }
      batchImportIndex = { byProjectAndRepo, byRepo };
      return batchImportIndex;
    };
    const sharedImportPorts = this.factoryImportPorts({
      readFederatedThreads: readFederatedThreadsOnce,
      importedPullRequestNumbers: (projectKey, repository) =>
        ensureBatchImportIndex().byProjectAndRepo.get(projectKey)?.get(repository.toLowerCase()) ?? [],
      batchIndexLinked: true,
    });
    const extraPinnedNumbers = (repository: string): number[] => {
      if (batchProjectKeys.length <= 1) return [];
      return ensureBatchImportIndex().byRepo.get(repository.toLowerCase()) ?? [];
    };
    return readFactoryProjectsBatch(request, async (item, waitForReviewCoverage, refresh) => {
      let project: Awaited<ReturnType<DesktopAppServerService["resolveFactoryProject"]>>;
      try {
        project = await this.resolveFactoryProject(item.projectKey, resolveSsh, {
          useCachedOrigin: !refresh,
          fallbackToCachedOriginOnThrottle: true,
        });
      } catch (error) {
        rethrowFactoryGitThrottleError(error);
      }
      if (!project) throw new Error("Registered project unavailable.");
      if (!project.origin) {
        if (project.path && await readFactoryGitCheckout(project.path)) return { localOnly: true };
        throw new Error("Registered project Git checkout unavailable.");
      }
      const repository = item.repository ?? project.origin.repo;
      const repoKey = `${project.origin.host}/${project.origin.owner}/${project.origin.repo}`.toLowerCase();
      const shouldRefresh = refresh && !refreshedRepos.has(repoKey);
      const projection = await this.readFactoryProject(
        {
          projectKey: item.projectKey,
          repository,
          waitForReviewCoverage,
          ...(shouldRefresh ? { refresh: true } : {}),
        },
        {
          ...project,
          activity,
          extraPinnedNumbers,
          readFederatedThreads: readFederatedThreadsOnce,
          importPorts: sharedImportPorts,
        },
      );
      if (shouldRefresh && projection.inventory === "observed") refreshedRepos.add(repoKey);
      return projection;
    });
  }

  factoryNoticeThread(prUrl: string, available: (thread: { backend: AppServerBackendKind; threadId: string }) => boolean = () => true) {
    const ref = parsePrRefFromUrl(prUrl);
    if (!ref) return undefined;
    const key = getPrStatusKey({ provider: ref.host, org: ref.owner, repo: ref.repo, number: ref.number });
    const overlay = this.getOverlayStore();
    const pick = (prKey: string) => {
      let settled: { backend: AppServerBackendKind; threadId: string } | undefined;
      for (const row of overlay.readLocalThreadAttachmentsForPr?.(prKey) ?? []) {
        if (!available(row)) continue;
        const owner = { backend: row.backend, threadId: row.threadId };
        if (row.settledAt === undefined) return owner;
        settled ??= owner;
      }
      return settled;
    };
    const direct = pick(key);
    if (direct) return direct;
    for (const alias of this.prRepositoryAliases.equivalentStatusKeys(key)) {
      const owner = pick(alias);
      if (owner) return owner;
    }
    return undefined;
  }

  /**
   * What decides which open PRs are Factory items: the profile-local import
   * policy, the operator's explicit imports (marked manual-PR runs), and the
   * PRs this owner's threads have attached. All local reads; no writes.
   */
  private factoryImportPorts(options?: {
    readFederatedThreads?: () => ReturnType<DesktopAppServerService["readFactoryFederatedThreads"]>;
    importedPullRequestNumbers?: (projectKey: string, repository: string) => number[];
    batchIndexLinked?: boolean;
  }) {
    let autopilotStore: ReturnType<typeof createFactoryAutopilotStorage> | undefined;
    const readFederated = options?.readFederatedThreads ?? (() => this.readFactoryFederatedThreads());
    let linkedIndexPromise: Promise<Map<string, number[]>> | undefined;
    const buildLinkedIndex = async (): Promise<Map<string, number[]>> => {
      const byRepo = new Map<string, Set<number>>();
      const addNumber = (repoKey: string, number: number) => {
        if (!Number.isSafeInteger(number) || number <= 0) return;
        const canonical = this.prRepositoryAliases.canonicalizeRepositoryKey(repoKey).toLowerCase();
        let set = byRepo.get(canonical);
        if (!set) {
          set = new Set<number>();
          byRepo.set(canonical, set);
        }
        set.add(number);
      };
      for (const prKey of this.primaryPrThreadsByKey.prKeys()) {
        const hash = prKey.lastIndexOf("#");
        if (hash <= 0) continue;
        addNumber(prKey.slice(0, hash), Number(prKey.slice(hash + 1)));
      }
      try {
        const registry = getDesktopBackendRegistry();
        for (const record of registry.reviewsInProgress()) {
          const prs = record.context?.pullRequests?.length
            ? record.context.pullRequests
            : record.context?.pullRequest ? [record.context.pullRequest] : [];
          for (const pr of prs) {
            addNumber(`${pr.provider}/${pr.org}/${pr.repo}`, pr.number);
          }
        }
      } catch {
        // Backend registry may be uninitialized in isolated tests.
      }
      for (const thread of await readFederated()) {
        if (thread.archivedAt !== undefined || !thread.prs?.length) continue;
        const running = thread.threadStatus === "active"
          || thread.hasActiveSubAgent === true
          || thread.hasBackgroundTasks === true;
        if (thread.lock !== undefined && !running) continue;
        for (const pr of thread.prs) {
          if (pr.lifecycleState === "merged" || pr.lifecycleState === "closed") continue;
          addNumber(`${pr.provider}/${pr.org}/${pr.repo}`, pr.number);
        }
      }
      const sorted = new Map<string, number[]>();
      for (const [repo, set] of byRepo) {
        // Newest first: older attachments are the likeliest to be merged already.
        sorted.set(repo, [...set].sort((a, b) => b - a));
      }
      return sorted;
    };
    return {
      prImportPolicy: (projectKey: string) =>
        getExistingDesktopConfigStore()?.read("factory").projectPolicies?.[projectKey]?.prImport,
      importedPullRequestNumbers: options?.importedPullRequestNumbers ?? ((projectKey: string, repository: string) => {
        let runs: FactoryRun[];
        try {
          runs = (autopilotStore ??= createFactoryAutopilotStorage()).listRuns(projectKey, 200);
        } catch {
          // No profile state (a read before the owner opened it): nothing is imported yet.
          return [];
        }
        const numbers: number[] = [];
        for (const run of runs) {
          if (run.source.kind !== "manual_pr" || run.source.importedAt === undefined) continue;
          if (run.status === "completed" || run.status === "cancelled") continue;
          if (run.source.repository.toLowerCase() !== repository.toLowerCase()) continue;
          numbers.push(run.source.prNumber);
        }
        return numbers;
      }),
      linkedPullRequestNumbers: async (repositoryKey: string) => {
        if (options?.batchIndexLinked) {
          const index = await (linkedIndexPromise ??= buildLinkedIndex());
          const canonicalTarget = this.prRepositoryAliases.canonicalizeRepositoryKey(repositoryKey).toLowerCase();
          return index.get(canonicalTarget) ?? [];
        }
        const canonicalTarget = this.prRepositoryAliases.canonicalizeRepositoryKey(repositoryKey).toLowerCase();
        const matchesRepo = (candidateRepoKey: string) =>
          this.prRepositoryAliases.canonicalizeRepositoryKey(candidateRepoKey).toLowerCase() === canonicalTarget;
        const numbers = new Set<number>();
        for (const prKey of this.primaryPrThreadsByKey.prKeys()) {
          const hash = prKey.lastIndexOf("#");
          if (hash <= 0) continue;
          const repoPart = prKey.slice(0, hash);
          if (!matchesRepo(repoPart)) continue;
          const number = Number(prKey.slice(hash + 1));
          if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
        }
        try {
          const registry = getDesktopBackendRegistry();
          for (const record of registry.reviewsInProgress()) {
            const prs = record.context?.pullRequests?.length
              ? record.context.pullRequests
              : record.context?.pullRequest ? [record.context.pullRequest] : [];
            for (const pr of prs) {
              if (!matchesRepo(`${pr.provider}/${pr.org}/${pr.repo}`)) continue;
              if (Number.isSafeInteger(pr.number) && pr.number > 0) numbers.add(pr.number);
            }
          }
        } catch {
          // Backend registry may be uninitialized in isolated tests.
        }
        for (const thread of await readFederated()) {
          if (thread.archivedAt !== undefined || !thread.prs?.length) continue;
          const running = thread.threadStatus === "active"
            || thread.hasActiveSubAgent === true
            || thread.hasBackgroundTasks === true;
          if (thread.lock !== undefined && !running) continue;
          for (const pr of thread.prs) {
            if (pr.lifecycleState === "merged" || pr.lifecycleState === "closed") continue;
            if (!matchesRepo(`${pr.provider}/${pr.org}/${pr.repo}`)) continue;
            if (Number.isSafeInteger(pr.number) && pr.number > 0) numbers.add(pr.number);
          }
        }
        // Newest first: older attachments are the likeliest to be merged already.
        return [...numbers].sort((a, b) => b - a);
      },
    };
  }

  private async readFactoryLocalAndPeerPrStates(params: {
    repository: { host: "github.com"; owner: string; name: string };
    pullRequests: readonly { number: number; headOid?: string; baseOid?: string }[];
    now: number;
    projectPath?: string;
    projectKey?: string;
    coverageWaitUntil: number;
    readOnly: boolean;
    peerTimeoutMs: number;
    reviewsRef: { get: () => ReturnType<typeof createThreadReviewStorage> };
    fleetActivity?: ReturnType<typeof createFactoryActivitySnapshot>;
    readFederatedThreads?: () => ReturnType<DesktopAppServerService["readFactoryFederatedThreads"]>;
  }): Promise<Map<number, FactoryLocalPullRequestState>> {
    const localPromise = this.collectOwnedFactoryPrStates({
      repository: params.repository,
      pullRequests: params.pullRequests,
      now: params.now,
      projectPath: params.projectPath,
      projectKey: params.projectKey,
      coverageWaitUntil: params.coverageWaitUntil,
      readOnly: params.readOnly,
      includeFederatedThreads: true,
      reviewsRef: params.reviewsRef,
      fleetActivity: params.fleetActivity,
      readFederatedThreads: params.readFederatedThreads,
    });

    const federation = existingThreadOwner();
    const factoryPeers = (federation?.connectedPeerTargets() ?? []).filter(
      (peer) =>
        peer.capabilities.includes(FACTORY_FEDERATION_CAPABILITY)
        && peer.capabilities.includes("thread_navigation"),
    );
    const peerPromises = federation && params.pullRequests.length > 0 && factoryPeers.length > 0
      ? Promise.all(
        factoryPeers.map(async (peer) => {
          try {
            const backend = federation.remoteBackend(peer.target);
            if (!backend.readFactoryPeerPrStates) return undefined;
            const response = await backend.readFactoryPeerPrStates(
              {
                repository: params.repository,
                pullRequests: params.pullRequests.map((pr) => ({
                  number: pr.number,
                  ...(pr.headOid ? { headOid: pr.headOid } : {}),
                  ...(pr.baseOid ? { baseOid: pr.baseOid } : {}),
                })),
              },
              { deadlineAt: Date.now() + params.peerTimeoutMs },
            );
            return {
              peer: {
                instanceId: peer.target.instanceId,
                instanceLabel: peer.shortLabel ?? peer.label,
                peerStatus: "connected" as const,
              },
              states: response.states ?? {},
            };
          } catch {
            return undefined;
          }
        }),
      )
      : Promise.resolve([]);

    const [localMap, peerResults] = await Promise.all([localPromise, peerPromises]);
    const validPeers = peerResults.filter(
      (entry): entry is NonNullable<typeof entry> => entry !== undefined,
    );
    if (validPeers.length === 0) return localMap;

    const stampedPeerMaps = validPeers.map(({ peer, states }) => {
      const map = new Map<number, FactoryLocalPullRequestState>();
      for (const [key, raw] of Object.entries(states)) {
        const num = Number(key);
        if (!Number.isSafeInteger(num) || num <= 0 || !raw) continue;
        map.set(num, stampPeerPrStateForViewer(raw, peer));
      }
      return { instanceId: peer.instanceId, states: map };
    });
    return mergeViewerAndPeerPrStates(localMap, stampedPeerMaps);
  }

  /** The explicit remote PR lookup: reads GitHub, never persists. */
  async searchFactoryRemotePullRequests(request: unknown) {
    let reviews: ReturnType<typeof createThreadReviewStorage> | undefined;
    let sharedFederatedThreads: ReturnType<DesktopAppServerService["readFactoryFederatedThreads"]> | undefined;
    const readFederatedThreadsOnce = () => (sharedFederatedThreads ??= this.readFactoryFederatedThreads());
    return await searchFactoryRemotePullRequests(request, {
      resolveProject: async (key) => await this.resolveFactoryProject(key, undefined, {
        fallbackToCachedOriginOnThrottle: true,
      }),
      github: (...args) => this.getForgeCiClient().requestGithub(...args),
      readLocalPrStates: (repository, pullRequests, now, resolved) =>
        this.readFactoryLocalAndPeerPrStates({
          repository,
          pullRequests,
          now,
          projectPath: resolved.path,
          projectKey: resolved.projectKey,
          coverageWaitUntil: 0,
          readOnly: true,
          peerTimeoutMs: 2_500,
          reviewsRef: { get: () => (reviews ??= createThreadReviewStorage()) },
          readFederatedThreads: readFederatedThreadsOnce,
        }),
      ...this.factoryImportPorts({ readFederatedThreads: readFederatedThreadsOnce }),
    });
  }

  factoryAllowsBackgroundPolling(projectKey: string): boolean {
    return this.backgroundPrPollingEnabled && projectAllowsForgePolling(getProjectForgeAutomationIndex().get(projectKey));
  }

  /** Background observation reads forge facts and local/federated/peer thread ownership only. */
  async readFactoryInventory(projectKey: string, active = () => true) {
    const project = await this.resolveFactoryProject(projectKey);
    if (project?.origin?.host !== "github.com" || project.origin.owner.includes("/")) return undefined;
    let reviews: ReturnType<typeof createThreadReviewStorage> | undefined;
    let sharedFederatedThreads: ReturnType<DesktopAppServerService["readFactoryFederatedThreads"]> | undefined;
    const readFederatedThreadsOnce = () => (sharedFederatedThreads ??= this.readFactoryFederatedThreads());
    return collectFactoryProject({ projectKey, repository: project.origin.repo, refresh: true }, {
      forgeCache: this.factoryForgeCache,
      resolveProject: async () => project,
      cachedStatuses: (keys) => this.readFactoryCachedPrStatuses(keys),
      liveStatus: (key) => this.getCachedPrStatus(key),
      readLocalPrStates: (repository, pullRequests, now, resolved) =>
        this.readFactoryLocalAndPeerPrStates({
          repository,
          pullRequests,
          now,
          projectPath: resolved.path,
          projectKey: resolved.projectKey,
          coverageWaitUntil: 0,
          readOnly: true,
          peerTimeoutMs: 3_000,
          reviewsRef: { get: () => (reviews ??= createThreadReviewStorage()) },
          readFederatedThreads: readFederatedThreadsOnce,
        }),
      readReview: () => undefined,
      ...this.factoryImportPorts({ readFederatedThreads: readFederatedThreadsOnce }),
      github: (...args) => {
        if (!active()) throw new Error("Factory background polling paused.");
        return this.getForgeCiClient().requestGithub(...args);
      },
    });
  }

  readFactoryProject(
    request: unknown,
    fleetProject?: {
      path: string;
      origin?: GitHubRepoRef;
      remoteOnly?: boolean;
      activity: ReturnType<typeof createFactoryActivitySnapshot>;
      extraPinnedNumbers?: (repository: string) => Iterable<number>;
      readFederatedThreads?: () => ReturnType<DesktopAppServerService["readFactoryFederatedThreads"]>;
      importPorts?: ReturnType<DesktopAppServerService["factoryImportPorts"]>;
    },
  ) {
    let reviews: ReturnType<typeof createThreadReviewStorage> | undefined;
    let localFederatedThreads: ReturnType<DesktopAppServerService["readFactoryFederatedThreads"]> | undefined;
    const readFederatedThreadsOnce = fleetProject?.readFederatedThreads
      ?? (() => (localFederatedThreads ??= this.readFactoryFederatedThreads()));
    return collectFactoryProject(request, {
      ...(fleetProject?.importPorts ?? this.factoryImportPorts({ readFederatedThreads: readFederatedThreadsOnce })),
      ...(fleetProject?.extraPinnedNumbers ? { extraPinnedNumbers: fleetProject.extraPinnedNumbers } : {}),
      forgeCache: this.factoryForgeCache,
      resolveProject: async (key) => fleetProject ?? await this.resolveFactoryProject(key, undefined, {
        fallbackToCachedOriginOnThrottle: true,
      }),
      cachedStatuses: (keys) => this.readFactoryCachedPrStatuses(keys),
      liveStatus: (key) => this.getCachedPrStatus(key),
      readLocalPrStates: (repository, pullRequests, now, project) =>
        this.readFactoryLocalAndPeerPrStates({
          repository,
          pullRequests,
          now,
          projectPath: project.path,
          projectKey: project.projectKey,
          // One wait budget for Decision Model answers across the whole page;
          // coverage-update re-reads return immediately without stalling on other pending PRs.
          coverageWaitUntil: project.waitForReviewCoverage ? Date.now() + 6_000 : 0,
          readOnly: !!fleetProject,
          peerTimeoutMs: fleetProject ? 3_000 : 4_000,
          reviewsRef: { get: () => (reviews ??= createThreadReviewStorage()) },
          fleetActivity: fleetProject?.activity,
          readFederatedThreads: readFederatedThreadsOnce,
        }),
      readReview: (id) => (reviews ??= createThreadReviewStorage()).get(id),
      github: (...args) => {
        const client = this.getForgeCiClient();
        return typeof client.requestGithubForFactoryBoard === "function"
          ? client.requestGithubForFactoryBoard(...args)
          : client.requestGithub(...args);
      },
    });
  }

  private collectOwnedFactoryPrStates(params: {
    repository: { host: "github.com"; owner: string; name: string };
    pullRequests: readonly { number: number; headOid?: string; baseOid?: string }[];
    now: number;
    projectPath?: string;
    projectKey?: string;
    coverageWaitUntil: number;
    readOnly: boolean;
    includeFederatedThreads: boolean;
    reviewsRef: { get: () => ReturnType<typeof createThreadReviewStorage> };
    fleetActivity?: ReturnType<typeof createFactoryActivitySnapshot>;
    readFederatedThreads?: () => ReturnType<DesktopAppServerService["readFactoryFederatedThreads"]>;
  }): Promise<Map<number, FactoryLocalPullRequestState>> {
    let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
    try {
      registry = getDesktopBackendRegistry();
    } catch {
      registry = undefined;
    }
    const readPrivatePrReviews = createBatchedPrivatePrReviewReader(
      () => createFactoryPrivatePrReviewStorage(),
      params.pullRequests.map((pr) => pr.number),
    );
    return collectFactoryLocalPrStates(params.repository, params.pullRequests, params.now, {
      linkedThreadKeys: (prKey) =>
        this.primaryPrThreadsByKey.get(this.prRepositoryAliases.canonicalizeKey(prKey)),
      readOverlays: (backend, threadIds) =>
        this.getOverlayStore().getThreadOverlayStates({ backend, threadIds }),
      cachedThreadMeta: (identity) => {
        const cached = registry?.getCachedNavigationThread?.(identity) ?? registry?.getCachedThreadSummary?.(identity);
        const info = registry?.getThreadInfo?.(identity);
        const rawTitle = (cached?.titleSource !== "fallback" ? cached?.title : undefined)
          ?? (info?.titleSource !== "fallback" ? info?.title : undefined);
        const title = rawTitle?.trim() || undefined;
        const model = cached?.model?.trim() || undefined;
        if (!title && !model && !cached?.updatedAt) return undefined;
        return { updatedAt: cached?.updatedAt, ...(title ? { title } : {}), ...(model ? { model } : {}) };
      },
      isArchived: (identity) => registry?.getThreadInfo(identity)?.archived === true,
      hasActiveTurn: (identity) => registry?.getActiveTurnForThread(identity) !== undefined,
      activeTurnId: (identity) => registry?.getActiveTurnForThread(identity)?.turnId,
      isObserver: (prKey, key) => this.isFactoryPrObserver(prKey, key, registry),
      repairActive: async (identity) => await registry?.stackRepairActive?.(identity) ?? true,
      liveReviews: () => {
        if (!registry) return [];
        const live: FactoryLiveReviewRef[] = [];
        for (const record of registry.reviewsInProgress()) {
          const pullRequests = record.context?.pullRequests?.length
            ? record.context.pullRequests
            : record.context?.pullRequest ? [record.context.pullRequest] : undefined;
          live.push({
            parentBackend: record.parentBackend,
            parentThreadId: record.parentThreadId,
            ...(pullRequests ? { pullRequests } : {}),
            ...(record.context?.headCommit ? { headCommit: record.context.headCommit } : {}),
          });
        }
        return live;
      },
      iterateThreadReviews: (identity) => {
        try {
          const store = params.reviewsRef.get();
          return typeof store?.iterate === "function" ? store.iterate({ ...identity, status: "all" }) : [];
        } catch {
          return [];
        }
      },
      readPrivatePrReviews,
      ...(params.includeFederatedThreads
        ? { federatedThreads: () => (params.readFederatedThreads ? params.readFederatedThreads() : this.readFactoryFederatedThreads()) }
        : {}),
      ...(params.projectPath
        ? {
          evaluateReviewCoverage: (request) => this.factoryReviewCoverage().evaluate({
            prKey: request.prKey,
            projectDir: params.projectPath!,
            currentHead: request.headOid,
            ...(request.baseOid ? { baseSha: request.baseOid } : {}),
            anchor: request.anchor,
            agentRunning: request.agentRunning,
            waitUntil: params.coverageWaitUntil,
            readOnly: params.readOnly,
            ...(params.projectKey
              ? {
                onSettledKey: `factory:${params.projectKey}`,
                onSettled: () => this.notifyFactoryReviewCoverageUpdated({
                  projectKey: params.projectKey!,
                  prKey: request.prKey,
                  prNumber: request.prNumber,
                }),
              }
              : {}),
            ...this.reviewCoverageThreads(request.prKey, request.threads),
          }),
        }
        : {}),
    }, params.fleetActivity);
  }

  async readFactoryPeerPrStatesForFederation(
    request: FactoryPeerPrStatesRequest,
  ): Promise<FactoryPeerPrStatesResponse> {
    if (request.pullRequests.length === 0) return { states: {} };
    const canonicalKey = normalizeCanonicalRepositoryKey(
      `${request.repository.host}/${request.repository.owner}/${request.repository.name}`,
    );
    let projectPath: string | undefined;
    let projectKey: string | undefined;
    if (canonicalKey) {
      const projects = await this.listLocalFactoryProjects(true).catch(() => [] as FactoryProjectOption[]);
      const matched = matchOwnerProjectsByRepositoryKeys(projects, [canonicalKey]);
      const firstKey = matched.keys().next().value;
      if (firstKey) {
        projectKey = firstKey;
        projectPath = projects.find((candidate) => candidate.key === firstKey)?.path;
      }
    }
    let reviews: ReturnType<typeof createThreadReviewStorage> | undefined;
    const map = await this.collectOwnedFactoryPrStates({
      repository: request.repository,
      pullRequests: request.pullRequests,
      now: Date.now(),
      projectPath,
      projectKey,
      coverageWaitUntil: 0,
      readOnly: true,
      includeFederatedThreads: false,
      reviewsRef: { get: () => (reviews ??= createThreadReviewStorage()) },
    });
    const states: Record<string, FactoryLocalPullRequestState> = {};
    for (const [prNumber, state] of map.entries()) {
      states[String(prNumber)] = state;
    }
    return { states };
  }

  /**
   * Evaluates review coverage on the owner's shared runtime, reusing the same
   * thread list and turn cursor as the Factory board and PR review offer
   * coordinator so every surface shares one verdict and cache key.
   */
  async evaluateFactoryReviewCoverage(
    request: FactoryReviewCoverageEvaluationRequest,
  ): Promise<FactoryReviewCoverageSummary> {
    let projectDir = request.projectDir;
    if (!projectDir && request.projectKey) {
      const project = await this.getOverlayStore()
        .getDirectoryLaunchpad({ directoryKey: request.projectKey })
        .catch(() => undefined);
      if (project?.registeredAt && project.directoryPath && project.federationTarget?.scope !== "remote") {
        projectDir = project.directoryPath;
      }
    }
    return this.factoryReviewCoverage().evaluate({
      prKey: request.prKey,
      ...(projectDir ? { projectDir } : {}),
      currentHead: request.currentHead,
      ...(request.baseSha ? { baseSha: request.baseSha } : {}),
      ...(request.anchor ? { anchor: request.anchor } : {}),
      ...(request.agentRunning !== undefined ? { agentRunning: request.agentRunning } : {}),
      ...(request.waitUntil !== undefined ? { waitUntil: request.waitUntil } : {}),
      ...(request.waitForModel !== undefined ? { waitForModel: request.waitForModel } : {}),
      ...(request.onSettled ? { onSettled: request.onSettled } : {}),
      ...this.reviewCoverageThreads(request.prKey, request.threads),
    });
  }

  // A merge watch can explicitly attach a PR to a coordinator on a
  // different branch. Keep branch-discovered links, possible authors and
  // unknown placements conservative. A card alone says nothing about work.
  private isFactoryPrObserver(
    prKey: string,
    key: string,
    registry: ReturnType<typeof getDesktopBackendRegistry> | undefined,
  ): boolean {
    const canonical = this.prRepositoryAliases.canonicalizeKey(prKey);
    if (!this.explicitGithubThreadsByKey.get(canonical)?.has(key)) return false;
    const pr = this.prStatusRegistry.get(canonical)?.pr;
    const identity = parseThreadIdentityKey(key);
    const thread = identity && registry?.getCachedThreadSummary(identity);
    const branch = thread?.observedGitBranch?.trim();
    if (!branch || !pr?.headRefName || branch === "HEAD") return false;
    return branch !== pr.headRefName && thread?.gitBranch !== pr.headRefName
      && (!pr.headSha || thread?.gitWorkingState?.headCommit !== pr.headSha)
      && !thread?.gitWorkingState?.upstreamBranch?.endsWith("/" + pr.headRefName);
  }

  /** All readers use the same writer list. Timestamps only refresh the read. */
  private reviewCoverageThreads(
    prKey: string,
    fallback: ReadonlyArray<{ backend: AppServerBackendKind; threadId: string }>,
  ): { threads: ReviewCoverageThreadRef[]; turnCursor?: string } {
    const keys = [...(this.primaryPrThreadsByKey.get(this.prRepositoryAliases.canonicalizeKey(prKey)) ?? [])].sort();
    let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
    try {
      registry = getDesktopBackendRegistry();
    } catch {
      registry = undefined;
    }
    // A watcher can also have repaired this PR. Prefer writers within the
    // read budget, then include PR-specific automation from other branches.
    const writers: ReviewCoverageThreadRef[] = [];
    const watchers: ReviewCoverageThreadRef[] = [];
    for (const key of keys) {
      const identity = parseThreadIdentityKey(key);
      if (!identity) continue;
      const ref = { backend: identity.backend, threadId: identity.threadId };
      if (this.isFactoryPrObserver(prKey, key, registry)) {
        watchers.push({ ...ref, observerPrKey: prKey });
      } else {
        writers.push(ref);
      }
      if (writers.length === 4) break;
    }
    const threads = keys.length ? [...writers, ...watchers].slice(0, 4) : fallback.slice(0, 4);
    // A max timestamp misses a turn on any less recently updated thread.
    const cursors = threads.map((thread) => registry?.getCachedThreadSummary(thread)?.updatedAt ?? 0);
    return { threads, turnCursor: JSON.stringify(cursors) };
  }

  /**
   * One review-coverage runtime per owner: in-memory delta and verdict caches,
   * Decision Model verdicts persisted per PR. Turn text comes only from the
   * owning backend's protocol read and is never stored.
   */
  invalidateFactoryReviewPolicy(projectKey: string): void {
    this.factoryReviewCoverageRuntime?.invalidatePolicy(projectKey.slice("directory:".length));
  }

  private factoryReviewCoverage(): FactoryReviewCoverageRuntime {
    if (this.factoryReviewCoverageRuntime) return this.factoryReviewCoverageRuntime;
    const policyReader = createGitDefaultBranchPolicyReader();
    let verdicts: ReturnType<typeof createFactoryReviewCoverageStorage> | undefined;
    this.factoryReviewCoverageRuntime = new FactoryReviewCoverageRuntime({
      operatorRequiresExactHead: () => getDesktopSettingsService().resolveFactoryRequireExactHeadReview(),
      readRepositoryPolicy: async (projectDir) => {
        const repo = await policyReader.readDefaultBranchPolicy(projectDir);
        const local = getExistingDesktopConfigStore()?.read("factory").projectPolicies?.[`directory:${projectDir}`];
        const { policy } = effectiveFactoryPolicy(repo, local);
        return {
          ...(policy.review.coverage ? { coverage: policy.review.coverage } : {}),
          alwaysHuman: policy.seats.alwaysHuman,
        };
      },
      resolveDecisionPort: () => resolveReviewCoverageDecisionPort({
        settings: getDesktopSettingsService(),
        recordUsage: recordOpenAIDecisionsAttemptsUsage,
      }),
      readPostReviewTurns: async ({ threads, reviewId, since, limit }) => {
        const registry = getDesktopBackendRegistry();
        const turns = await Promise.all(threads.slice(0, 4).map(async (thread) => {
          const observer = thread.observerPrKey ? { prKey: thread.observerPrKey, reviewId } : undefined;
          const history: ReturnType<typeof summarizePostReviewTurns> = [];
          const seen = new Set<string>();
          let before: string | undefined;
          // A page of status messages must not evict a fix. Stop at the
          // review boundary, the substantive limit or the protocol budget.
          for (let page = 0; page < 4; page++) {
            const { replay } = await withAcpReplayReadScope(
              { caller: "internal-review-coverage", resource: "data" },
              () => registry.readThread({
                backend: thread.backend,
                threadId: thread.threadId,
                includeTurns: true,
                limit: limit * 2,
                ...(before ? { before } : {}),
                viewOnly: true,
                countsAsActivity: false,
                allowProviderWake: false,
              }),
              { overrideCaller: true },
            );
            history.unshift(...summarizePostReviewTurns(replay.messages, since, limit - history.length, observer));
            if (history.length >= limit || !replay.pagination?.hasPreviousPage
              || replay.messages.some((message) => message.createdAt !== undefined && message.createdAt < since)) {
              return history;
            }
            before = replay.pagination.previousCursor;
            if (!before || seen.has(before)) break;
            seen.add(before);
          }
          throw new Error("Incomplete post-review history");
        }));
        return turns.flat().slice(-limit);
      },
      verdicts: {
        read: (prKey, cacheKey) => (verdicts ??= createFactoryReviewCoverageStorage()).read(prKey, cacheKey),
        record: (row) => (verdicts ??= createFactoryReviewCoverageStorage()).record(row),
      },
      log: (message, fields) => appServerLog.debug(message, fields),
    });
    return this.factoryReviewCoverageRuntime;
  }

  async hasFactoryOwningThreadForPr(prKey: string): Promise<boolean> {
    const canonical = this.prRepositoryAliases.canonicalizeKey(prKey);
    const hasLocalOwner = (): boolean => {
      let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
      try {
        registry = getDesktopBackendRegistry();
      } catch {
        registry = undefined;
      }
      for (const threadKey of this.primaryPrThreadsByKey.get(canonical) ?? []) {
        const identity = parseThreadIdentityKey(threadKey);
        if (!identity) continue;
        if (registry?.getThreadInfo(identity)?.archived === true) continue;
        return true;
      }
      return false;
    };
    if (hasLocalOwner()) return true;
    const federated = await this.readFactoryFederatedThreads().catch(() => []);
    for (const thread of federated) {
      if (thread.archivedAt !== undefined || thread.settledAt !== undefined || !thread.prs?.length) continue;
      if (thread.prs.some((pr) => this.prRepositoryAliases.canonicalizeKey(buildPullRequestStatusKey(pr)) === canonical)) {
        return true;
      }
    }
    // Recheck local ownership after awaiting federated lookup so a thread that
    // attached this PR while remote pins were being read cannot be missed.
    return hasLocalOwner();
  }

  notifyFactoryReviewCoverageUpdated(
    params: {
      projectKey: string;
      prKey: string;
      prNumber: number;
    },
    options?: { allowWithoutRuntime?: boolean },
  ): void {
    const allowWithoutRuntime = options?.allowWithoutRuntime === true;
    if (!allowWithoutRuntime && !this.factoryReviewCoverageRuntime) return;
    const key = `${params.projectKey}\0${params.prKey}`;
    const existing = this.pendingFactoryReviewCoverageNotifications.get(key);
    this.pendingFactoryReviewCoverageNotifications.set(key, {
      ...params,
      ...(allowWithoutRuntime || existing?.allowWithoutRuntime ? { allowWithoutRuntime: true } : {}),
    });
    if (this.factoryReviewCoverageNotifyQueued) return;
    this.factoryReviewCoverageNotifyQueued = true;
    queueMicrotask(() => {
      this.factoryReviewCoverageNotifyQueued = false;
      const batch = [...this.pendingFactoryReviewCoverageNotifications.values()];
      this.pendingFactoryReviewCoverageNotifications.clear();
      if (batch.length === 0) return;
      let registry: ReturnType<typeof getDesktopBackendRegistry> | undefined;
      try {
        registry = getDesktopBackendRegistry();
      } catch {
        return;
      }
      for (const entry of batch) {
        if (!entry.allowWithoutRuntime && !this.factoryReviewCoverageRuntime) continue;
        void registry.publishLocalEvent({
          backend: "codex",
          notification: {
            method: "factory/reviewCoverage/updated",
            params: {
              projectKey: entry.projectKey,
              prKey: entry.prKey,
              prNumber: entry.prNumber,
            },
          },
        }).catch((error: unknown) => {
          appServerLog.debug("failed to publish factory review coverage update", {
            projectKey: entry.projectKey,
            prKey: entry.prKey,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
  }

  private async readFactoryFederatedThreads(): Promise<NavigationThreadSummary[]> {
    const seen = new Set<string>();
    const threads: NavigationThreadSummary[] = [];
    let connectedByInstanceId = new Map<string, string>();
    try {
      const federation = getThreadOwner();
      connectedByInstanceId = new Map(
        federation.connectedPeerTargets().map((peer) => [peer.target.instanceId, peer.label]),
      );
      for (const thread of federation.remoteThreadSummaries().cachedRemoteThreads()) {
        const key = thread.federation?.ref
          ? federatedThreadIdentityKey(thread.federation.ref)
          : buildThreadIdentityKey(thread.source, thread.id);
        if (seen.has(key)) continue;
        seen.add(key);
        threads.push(thread);
      }
    } catch {
      // Federation runtime may be uninitialized in isolated local tests.
    }
    try {
      const overlayStore = this.getOverlayStore();
      if (typeof overlayStore.listRemoteThreadPins === "function") {
        const pins = await overlayStore.listRemoteThreadPins();
        for (const pin of pins) {
          if (pin.ref.target.scope !== "remote" || !pin.summary) continue;
          const key = federatedThreadIdentityKey(pin.ref);
          if (seen.has(key)) continue;
          seen.add(key);
          const instanceId = pin.ref.target.instanceId;
          threads.push(projectPersistedRemotePinForFactory({
            pin: { ref: pin.ref, summary: pin.summary, instanceLabel: pin.instanceLabel },
            connectedLabel: connectedByInstanceId.get(instanceId),
          }));
        }
      }
    } catch {
      // Overlay pin reads are best-effort; cached remote threads still apply.
    }
    return threads;
  }

  private setCachedFactoryOrigin(folder: string, entry: FactoryOriginCacheEntry): void {
    this.factoryOrigins.delete(folder);
    this.factoryOrigins.set(folder, entry);
    while (this.factoryOrigins.size > FACTORY_ORIGIN_CACHE_LIMIT) {
      const oldest = this.factoryOrigins.keys().next().value;
      if (oldest === undefined) break;
      this.factoryOrigins.delete(oldest);
    }
  }

  private getFreshFactoryOriginEntry(folder: string, now = Date.now()): FactoryOriginCacheEntry | undefined {
    const cached = this.factoryOrigins.get(folder);
    if (!cached) return undefined;
    if (now - cached.at >= FACTORY_ORIGIN_TTL_MS) {
      this.factoryOrigins.delete(folder);
      return undefined;
    }
    this.factoryOrigins.delete(folder);
    this.factoryOrigins.set(folder, cached);
    return cached;
  }

  private readCachedFactoryOrigin(
    folder: string,
    resolveSsh?: (host: string) => Promise<string | undefined>,
    now = Date.now(),
  ): Promise<FactoryOrigin | undefined> {
    let cached = this.getFreshFactoryOriginEntry(folder, now);
    if (!cached) {
      const entry: FactoryOriginCacheEntry = {
        at: now,
        origin: readFactoryDeliveryRemote(folder, resolveSsh).catch((error) => {
          // Never poison the 30s origin cache when Git is temporarily throttled.
          if (this.factoryOrigins.get(folder) === entry) this.factoryOrigins.delete(folder);
          if (isGitLaunchCircuitOpenError(error)) throw error;
          return undefined;
        }),
      };
      this.setCachedFactoryOrigin(folder, entry);
      cached = entry;
    }
    return cached.origin;
  }

  async setFactoryProjectTracking(projectKey: string, tracked: boolean, requireOwner: () => void): Promise<void> {
    const config = getExistingDesktopConfigStore();
    const factoryConfig = config?.read("factory");
    const tracking = factoryConfig?.tracking;
    const remoteRepo = parseRemoteFactoryProjectKey(projectKey);
    if (remoteRepo) {
      const normalizedKey = `repo:${remoteRepo.repositoryKey}`;
      const currentTracked = tracking?.[normalizedKey] === true;
      if (currentTracked === tracked) return;
      requireOwner();
      await getDesktopSettingsService().writeConfigPatchTargeted({
        factory: { projectTracking: { projectKey: normalizedKey, tracked } },
      });
      return;
    }
    if (!projectKey.startsWith("directory:")) throw new Error("Select a Git checkout or a remote GitHub project.");
    const store = this.getOverlayStore();
    const launchpad = await store.getDirectoryLaunchpad({ directoryKey: projectKey });

    let candidatePath: string | undefined;
    let fromPinnedOnly = false;

    if (launchpad) {
      if (
        launchpad.directoryKind === "directory"
        && !launchpad.hiddenFromDirectoryList
        && launchpad.directoryPath
        && launchpad.federationTarget?.scope !== "remote"
      ) {
        candidatePath = launchpad.directoryPath;
      }
    }

    if (!candidatePath && !launchpad) {
      const sidebar = config
        ? await readLocalNavigationDirectoryIndex()
        : this.lastDirectoriesByKey.values();
      for (const row of sidebar) {
        if (row.key !== projectKey) continue;
        if (
          row.kind === "directory"
          && row.path
          && !("localAvailability" in row && row.localAvailability === "unconfigured")
        ) {
          candidatePath = row.path;
        }
        break;
      }
    }

    if (!candidatePath && isFactoryProjectTracked(projectKey, factoryConfig)) {
      candidatePath = trackedFactoryPath(projectKey, true);
    }

    if (!candidatePath) {
      const overlays = await store.readAllDirectoryOverlays();
      const pin = overlays[projectKey];
      if (
        pin?.pinnedRank
        && (!launchpad || (
          launchpad.registeredAt == null
          && !launchpad.hiddenFromDirectoryList
          && launchpad.directoryKind === "directory"
          && launchpad.federationTarget?.scope !== "remote"
        ))
      ) {
        const folder = projectKey.slice("directory:".length);
        if (path.isAbsolute(folder)) {
          candidatePath = folder;
          fromPinnedOnly = true;
        }
      }
    }

    if (!candidatePath) throw new Error("Select a local Git checkout.");

    const currentTracked = fromPinnedOnly ? false : isFactoryProjectTracked(projectKey, factoryConfig);
    if (currentTracked === tracked) return;
    if (tracked && !await readFactoryGitCheckout(candidatePath)) throw new Error("Select a local Git checkout.");
    requireOwner();
    await getDesktopSettingsService().writeConfigPatchTargeted({ factory: { projectTracking: { projectKey, tracked } } });
    await this.reconcileFactoryPublicationHandbacks().catch(() => undefined);
  }

  async listLocalFactoryProjects(includePinned = false): Promise<FactoryProjectOption[]> {
    return recorder ? recorder.refresh("projects.list", "owner", () => this.observeListLocalFactoryProjects(includePinned))
      : this.observeListLocalFactoryProjects(includePinned);
  }

  private async observeListLocalFactoryProjects(includePinned = false): Promise<FactoryProjectOption[]> {
    const store = this.getOverlayStore();
    const launchpads = await store.listDirectoryLaunchpads();
    const config = getExistingDesktopConfigStore();
    const factoryConfig = config?.read("factory");
    const tracking = factoryConfig?.tracking;
    const sidebarRows = config
      ? await readLocalNavigationDirectoryIndex().catch((error: unknown) => {
        if (!(error instanceof IncompleteNavigationDirectoryInventoryError)) throw error;
        // Startup coverage limits sidebar discovery, while profile projects remain authoritative.
        return [];
      })
      : [...this.lastDirectoriesByKey.values()];
    const sidebarByKey = new Map(sidebarRows.map((row) => [row.key, row]));
    const linkedPrCountsByRepo = new Map<string, number>();
    for (const prKey of this.primaryPrThreadsByKey.prKeys()) {
      const hash = prKey.lastIndexOf("#");
      if (hash <= 0) continue;
      const repoKey = prKey.slice(0, hash).toLowerCase();
      linkedPrCountsByRepo.set(repoKey, (linkedPrCountsByRepo.get(repoKey) ?? 0) + 1);
    }

    type ProjectCandidate = {
      key: string;
      label: string;
      path: string;
      registered: boolean;
      lastActivityAt?: number;
      recentThreadCount?: number;
      activeThreadCount?: number;
      pinned?: true;
    };
    const activityFor = (key: string, launchpadUpdatedAt?: number): Pick<
      ProjectCandidate,
      "lastActivityAt" | "recentThreadCount" | "activeThreadCount" | "pinned"
    > => {
      const sidebar = sidebarByKey.get(key);
      const sidebarUpdatedAt = typeof sidebar?.latestUpdatedAt === "number" && Number.isFinite(sidebar.latestUpdatedAt)
        ? sidebar.latestUpdatedAt
        : 0;
      const launchpadAt = typeof launchpadUpdatedAt === "number" && Number.isFinite(launchpadUpdatedAt)
        ? launchpadUpdatedAt
        : 0;
      const lastActivityAt = Math.max(sidebarUpdatedAt, launchpadAt) || undefined;
      const recentThreadCount = sidebar
        ? (("counts" in sidebar ? sidebar.counts.total : sidebar.threadKeys.length) || undefined)
        : undefined;
      const activeThreadCount = sidebar && "counts" in sidebar && sidebar.counts.active > 0
        ? sidebar.counts.active
        : undefined;
      const pinned = sidebar?.pinnedRank ? true as const : undefined;
      return {
        ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
        ...(recentThreadCount !== undefined ? { recentThreadCount } : {}),
        ...(activeThreadCount !== undefined ? { activeThreadCount } : {}),
        ...(pinned ? { pinned } : {}),
      };
    };

    const projects: ProjectCandidate[] = launchpads.flatMap((project) =>
      project.directoryKey.startsWith("directory:")
        && project.directoryKind === "directory" && !project.hiddenFromDirectoryList
        && project.directoryPath && project.federationTarget?.scope !== "remote"
        ? [{
          key: project.directoryKey,
          label: project.directoryLabel,
          path: project.directoryPath,
          registered: project.registeredAt !== undefined,
          ...activityFor(project.directoryKey, project.updatedAt),
        }]
        : [],
    );
    const seen = new Set(launchpads.map((project) => project.directoryKey));
    for (const row of sidebarRows) {
      if (row.kind !== "directory" || !row.path || ("localAvailability" in row && row.localAvailability === "unconfigured") || seen.has(row.key) || !row.key.startsWith("directory:")) continue;
      seen.add(row.key);
      projects.push({
        key: row.key,
        label: row.label,
        path: row.path,
        registered: false,
        ...activityFor(row.key),
      });
    }
    const configKeys = new Set([
      ...Object.keys(tracking ?? {}),
      ...Object.keys(factoryConfig?.projectPolicies ?? {}),
    ]);
    for (const key of configKeys) {
      const enabled = isFactoryProjectTracked(key, factoryConfig);
      const folder = enabled && !seen.has(key) ? trackedFactoryPath(key, true) : undefined;
      if (folder) {
        seen.add(key);
        projects.push({
          key,
          label: path.basename(folder),
          path: folder,
          registered: false,
          ...activityFor(key),
        });
      }
    }
    // The operator picks a project, not a repository name: origin names it.
    // Sort by real activity before inspecting origins so active projects always
    // claim Git and GitHub budgets ahead of dormant repositories.
    const now = Date.now();
    projects.sort((a, b) => compareFactoryProjectPriority(a, b, now));
    const resolveSsh = createScopedSshResolver();
    for (const [cachedPath, cached] of this.factoryOrigins) {
      if (now - cached.at >= FACTORY_ORIGIN_TTL_MS) this.factoryOrigins.delete(cachedPath);
    }
    let gitThrottled = false;
    const inspect = async (project: ProjectCandidate): Promise<FactoryProjectOption> => {
      const existingCached = this.getFreshFactoryOriginEntry(project.path, now);
      const originPromise = (existingCached
        ? existingCached.origin
        : gitThrottled
          ? Promise.resolve(undefined)
          : this.readCachedFactoryOrigin(project.path, resolveSsh, now)
      ).catch((error) => {
        if (isGitLaunchCircuitOpenError(error)) gitThrottled = true;
        return undefined;
      });
      const cached = existingCached ?? this.factoryOrigins.get(project.path);
      // A linked worktree's `.git` is a file naming the clone's Git directory.
      const linkedWorktreePromise = cached
        ? (cached.linkedWorktree ??= fs.promises.lstat(path.join(project.path, ".git"))
          .then((entry) => entry.isFile(), () => false))
        : fs.promises.lstat(path.join(project.path, ".git")).then((entry) => entry.isFile(), () => false);
      const [origin, linkedWorktree] = await Promise.all([originPromise, linkedWorktreePromise]);
      const githubOrigin = origin?.host === "github.com" && !origin.owner.includes("/")
        ? { owner: origin.owner, repository: origin.repo }
        : undefined;
      const cachedRepo = this.directoryGitStatus.getCachedRepositoryIdentity(project.key);
      const originKey = githubOrigin
        ? `github.com/${githubOrigin.owner}/${githubOrigin.repository}`.toLowerCase()
        : undefined;
      const repositoryKey = originKey ?? cachedRepo?.repositoryKey;
      const isGitRepository = Boolean(repositoryKey || linkedWorktree || (!gitThrottled
        && await readFactoryGitCheckout(project.path).catch(() => false)));
      const mergedRemoteKeys = [...new Set([
        ...(repositoryKey ? [repositoryKey] : []),
        ...(cachedRepo?.repositoryKeys ?? []),
      ])];
      const linkedPrCount = repositoryKey ? linkedPrCountsByRepo.get(repositoryKey) : undefined;
      const tracked = isFactoryProjectTracked(project.key, factoryConfig);
      const requiresRegistration = !project.registered && !tracked;
      return {
        key: project.key, label: project.label, path: project.path, tracked,
        ...(!githubOrigin ? { isGitRepository } : {}),
        ...(requiresRegistration ? { requiresRegistration: true as const } : {}),
        ...(githubOrigin ? { origin: githubOrigin } : {}),
        ...(repositoryKey ? { repositoryKey } : {}),
        ...(mergedRemoteKeys.length > 0 ? { repositoryKeys: mergedRemoteKeys } : {}),
        ...(linkedWorktree ? { linkedWorktree: true as const } : {}),
        ...(project.lastActivityAt !== undefined ? { lastActivityAt: project.lastActivityAt } : {}),
        ...(project.recentThreadCount !== undefined ? { recentThreadCount: project.recentThreadCount } : {}),
        ...(project.activeThreadCount !== undefined ? { activeThreadCount: project.activeThreadCount } : {}),
        ...(linkedPrCount !== undefined && linkedPrCount > 0 ? { linkedPrCount } : {}),
        ...(project.pinned ? { pinned: true as const } : {}),
      };
    };
    // Limit simultaneous Git subprocesses when a large sidebar opens cold.
    const available: FactoryProjectOption[] = [];
    for (let start = 0; start < projects.length; start += 4) {
      const batch = await Promise.all(projects.slice(start, start + 4).map(inspect));
      available.push(...batch.filter((row) => !row.requiresRegistration || row.origin || row.isGitRepository));
    }
    available.sort((a, b) => compareFactoryProjectPriority(a, b, now));
    if (!includePinned) return available;

    const byKey = new Map(launchpads.map((row) => [row.directoryKey, row]));
    const options: FactoryProjectOption[] = [...available];
    const listed = new Set(available.map((row) => row.key));
    const pinnedCandidates: ProjectCandidate[] = [];
    for (const pin of Object.values(await store.readAllDirectoryOverlays())) {
      if (listed.has(pin.directoryKey) || !pin.pinnedRank || !pin.directoryKey.startsWith("directory:")) continue;
      const row = byKey.get(pin.directoryKey);
      if (row && (row.registeredAt != null || row.hiddenFromDirectoryList
        || row.directoryKind !== "directory" || row.federationTarget?.scope === "remote")) continue;
      const folder = pin.directoryKey.slice("directory:".length);
      if (!path.isAbsolute(folder)) continue;
      pinnedCandidates.push({
        key: pin.directoryKey,
        label: row?.directoryLabel ?? path.basename(folder),
        path: folder,
        registered: false,
        ...activityFor(pin.directoryKey, row?.updatedAt),
        pinned: true,
      });
    }
    for (let start = 0; start < pinnedCandidates.length; start += 4) {
      const batch = await Promise.all(pinnedCandidates.slice(start, start + 4).map(inspect));
      for (const inspected of batch) {
        options.push({ ...inspected, tracked: false, requiresRegistration: true });
      }
    }
    options.sort((a, b) => compareFactoryProjectPriority(a, b, now));
    return options;
  }

  private localFactoryIdentity(): {
    instanceId: string;
    instanceLabel: string;
    isAlwaysOn: boolean;
    contained: boolean;
  } {
    const federation = existingThreadOwner();
    const config = getExistingDesktopConfigStore();
    const fedConfig = config?.read("federation");
    const instanceId = federation?.knownLocalInstanceId() ?? "local";
    const instanceLabel = fedConfig?.instanceLabel?.trim() || os.hostname() || "This machine";
    const isAlwaysOn = !process.versions.electron;
    const contained = fedConfig?.memberRole === "contained";
    return { instanceId, instanceLabel, isAlwaysOn, contained };
  }

  private recordPeerFactoryObservation(
    instanceId: string,
    update: {
      repoKeys?: Iterable<string>;
      absentRepoKeys?: Iterable<string>;
      repoListComplete?: boolean;
      refineryEligible?: boolean;
      isAlwaysOn?: boolean;
      assignments?: Iterable<FactoryRefineryAssignment>;
    },
  ): void {
    const existing = this.factoryPeerObservations.get(instanceId) ?? {
      repoKeys: new Set<string>(),
      absentRepoKeys: new Set<string>(),
      repoListComplete: false,
      refineryEligible: true,
      isAlwaysOn: false,
      observedAt: Date.now(),
      assignmentsByRepo: new Map<string, FactoryRefineryAssignment>(),
    };
    if (update.repoListComplete === true) {
      existing.repoKeys.clear();
      existing.absentRepoKeys.clear();
      existing.repoListComplete = true;
    } else if (update.repoListComplete === false) {
      existing.repoListComplete = false;
    }
    if (update.repoKeys) {
      for (const key of update.repoKeys) {
        const normalized = normalizeCanonicalRepositoryKey(key);
        if (normalized) {
          existing.repoKeys.add(normalized);
          existing.absentRepoKeys.delete(normalized);
        }
      }
    }
    if (update.absentRepoKeys) {
      for (const key of update.absentRepoKeys) {
        const normalized = normalizeCanonicalRepositoryKey(key);
        if (normalized && !existing.repoKeys.has(normalized)) {
          existing.absentRepoKeys.add(normalized);
        }
      }
    }
    if (update.refineryEligible !== undefined) {
      existing.refineryEligible = update.refineryEligible;
    }
    if (update.isAlwaysOn !== undefined) {
      existing.isAlwaysOn = update.isAlwaysOn;
    }
    if (update.assignments) {
      for (const assignment of update.assignments) {
        const normalized = normalizeCanonicalRepositoryKey(assignment.repositoryKey);
        if (!normalized) continue;
        const current = existing.assignmentsByRepo.get(normalized);
        const joined = reconcileFactoryRefineryAssignment(current, assignment).assignment;
        existing.assignmentsByRepo.set(normalized, joined);
      }
    }
    existing.observedAt = Date.now();
    this.factoryPeerObservations.set(instanceId, existing);
  }

  /**
   * Serialized, strictly monotonic persistence for `[[factory.refinery]]`.
   * Re-reads the latest stored assignment under a per-repository write chain so
   * concurrent handoffs or peer syncs can never downgrade a higher fencing epoch.
   */
  private async persistFactoryRefineryAssignmentMonotonic(
    incoming: FactoryRefineryAssignment,
  ): Promise<{ assignment: FactoryRefineryAssignment; changed: boolean }> {
    const repoKey = normalizeCanonicalRepositoryKey(incoming.repositoryKey);
    if (!repoKey) {
      throw new Error("Invalid Refinery repositoryKey.");
    }
    const normalizedIncoming: FactoryRefineryAssignment = {
      ...incoming,
      repositoryKey: repoKey,
    };
    const previous = this.refineryWriteChains.get(repoKey) ?? Promise.resolve();
    let result: { assignment: FactoryRefineryAssignment; changed: boolean } = {
      assignment: normalizedIncoming,
      changed: false,
    };
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const current = getExistingDesktopConfigStore()?.read("factory").refineryAssignments?.[repoKey];
        const reconciled = reconcileFactoryRefineryAssignment(current, normalizedIncoming);
        result = reconciled;
        if (reconciled.changed) {
          await getDesktopSettingsService().writeConfigPatchTargeted({
            factory: { refineryAssignment: reconciled.assignment },
          });
        }
      });
    this.refineryWriteChains.set(repoKey, next);
    try {
      await next;
    } finally {
      if (this.refineryWriteChains.get(repoKey) === next) {
        this.refineryWriteChains.delete(repoKey);
      }
    }
    if (result.changed) this.onFactoryRefineryChange?.(repoKey);
    return result;
  }

  async listFactoryPeerProjectsForFederation(
    request: FactoryPeerProjectsRequest = { includeUntracked: true },
  ): Promise<FactoryPeerProjectsResponse> {
    const includeUntracked = request.includeUntracked !== false;
    const localProjects = await this.listLocalFactoryProjects(includeUntracked).catch(
      () => [] as FactoryProjectOption[],
    );
    const byRepoKey = new Map<string, FactoryPeerProjectSummary>();
    for (const project of localProjects) {
      if (!project.origin) continue;
      const isTracked = project.tracked ?? !project.requiresRegistration;
      if (!includeUntracked && !isTracked) continue;
      const repoKey = normalizeCanonicalRepositoryKey(
        project.repositoryKey ?? `github.com/${project.origin.owner}/${project.origin.repository}`,
      );
      if (!repoKey) continue;
      const existing = byRepoKey.get(repoKey);
      if (existing) {
        // Prefer a tracked checkout, then non-worktree primary clone.
        if (!existing.tracked && isTracked) {
          byRepoKey.set(repoKey, {
            repositoryKey: repoKey,
            origin: { owner: project.origin.owner, repository: project.origin.repository },
            label: project.label,
            ownerProjectKey: project.key,
            tracked: isTracked,
            ...(project.lastActivityAt !== undefined ? { lastActivityAt: project.lastActivityAt } : {}),
            ...(project.recentThreadCount !== undefined ? { recentThreadCount: project.recentThreadCount } : {}),
            ...(project.activeThreadCount !== undefined ? { activeThreadCount: project.activeThreadCount } : {}),
            ...(project.linkedPrCount !== undefined ? { linkedPrCount: project.linkedPrCount } : {}),
          });
        }
        continue;
      }
      byRepoKey.set(repoKey, {
        repositoryKey: repoKey,
        origin: { owner: project.origin.owner, repository: project.origin.repository },
        label: project.label,
        ownerProjectKey: project.key,
        tracked: isTracked,
        ...(project.lastActivityAt !== undefined ? { lastActivityAt: project.lastActivityAt } : {}),
        ...(project.recentThreadCount !== undefined ? { recentThreadCount: project.recentThreadCount } : {}),
        ...(project.activeThreadCount !== undefined ? { activeThreadCount: project.activeThreadCount } : {}),
        ...(project.linkedPrCount !== undefined ? { linkedPrCount: project.linkedPrCount } : {}),
      });
    }
    const all = [...byRepoKey.values()];
    const truncated = all.length > FACTORY_PEER_PROJECTS_LIMIT;
    return {
      projects: truncated ? all.slice(0, FACTORY_PEER_PROJECTS_LIMIT) : all,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  async readFactoryStageHistory(backend: AppServerBackendKind, threadId: string) {
    return createFactoryWorkflowRunStorage().get(backend, threadId);
  }

  async listFactoryProjects(includePinned = false): Promise<FactoryProjectOption[]> {
    const localProjects = await this.listLocalFactoryProjects(includePinned);
    const config = getExistingDesktopConfigStore();
    const tracking = config?.read("factory").tracking;
    const federation = existingThreadOwner();
    const connectedPeers = federation?.connectedPeerTargets() ?? [];
    const v2Peers = connectedPeers.filter(
      (peer) =>
        peer.capabilities.includes(FACTORY_FEDERATION_V2_CAPABILITY)
        && peer.capabilities.includes("thread_navigation"),
    );

    const peerBuckets = federation && v2Peers.length > 0
      ? await Promise.all(
        v2Peers.map(async (peer) => {
          try {
            const backend = federation.remoteBackend(peer.target);
            if (!backend.listFactoryPeerProjects) return undefined;
            const response = await backend.listFactoryPeerProjects(
              { includeUntracked: true },
              { deadlineAt: Date.now() + 4_000 },
            );
            const projects = response.projects ?? [];
            this.recordPeerFactoryObservation(peer.target.instanceId, {
              repoKeys: projects.map((entry) => entry.repositoryKey),
              repoListComplete: !response.truncated,
            });
            return {
              instanceId: peer.target.instanceId,
              instanceLabel: peer.shortLabel ?? peer.label,
              status: "connected" as const,
              projects,
            };
          } catch {
            return undefined;
          }
        }),
      )
      : [];

    const validBuckets = peerBuckets.filter(
      (entry): entry is NonNullable<typeof entry> => entry !== undefined,
    );
    return mergeLocalAndPeerFactoryProjects({
      localProjects,
      peerBuckets: validBuckets,
      tracking,
      now: Date.now(),
    });
  }

  async resolveCanonicalRepositoryKeyForProject(projectKey: string): Promise<string | undefined> {
    const remote = parseRemoteFactoryProjectKey(projectKey);
    if (remote) return remote.repositoryKey;
    const direct = normalizeCanonicalRepositoryKey(projectKey);
    if (direct) return direct;
    if (!projectKey.startsWith("directory:")) return undefined;
    const cachedRepo = this.directoryGitStatus.getCachedRepositoryIdentity(projectKey);
    if (cachedRepo?.repositoryKey) {
      const normalized = normalizeCanonicalRepositoryKey(cachedRepo.repositoryKey);
      if (normalized) return normalized;
    }
    const resolved = await this.resolveFactoryProject(projectKey, undefined, {
      useCachedOrigin: true,
      fallbackToCachedOriginOnThrottle: true,
    }).catch(() => undefined);
    if (resolved?.origin) {
      return normalizeCanonicalRepositoryKey(
        `${resolved.origin.host}/${resolved.origin.owner}/${resolved.origin.repo}`,
      );
    }
    const localProjects = await this.listLocalFactoryProjects(true).catch(() => [] as FactoryProjectOption[]);
    const matched = localProjects.find((candidate) => candidate.key === projectKey);
    if (matched) {
      return collectCanonicalRepositoryKeys(matched)[0];
    }
    return undefined;
  }

  private buildRefineryPeerObservations(
    repositoryKey: string,
    liveOverrides?: ReadonlyMap<string, {
      hasRepository: "yes" | "no" | "unknown";
      refineryEligible: boolean;
      isAlwaysOn?: boolean;
      observedAssignment?: FactoryRefineryAssignment;
    }>,
  ): FactoryRefineryPeerObservation[] {
    const federation = existingThreadOwner();
    if (!federation) return [];
    const localId = federation.knownLocalInstanceId();
    const visible = typeof federation.listVisiblePeers === "function"
      ? federation.listVisiblePeers()
      : federation.connectedPeerTargets().map((peer) => ({
        instanceId: peer.target.instanceId,
        label: peer.shortLabel ?? peer.label,
        status: "connected" as const,
        capabilities: peer.capabilities,
      }));
    const observations: FactoryRefineryPeerObservation[] = [];
    for (const peer of visible) {
      if (!peer.instanceId || (localId && peer.instanceId === localId)) continue;
      const live = liveOverrides?.get(peer.instanceId);
      const cached = this.factoryPeerObservations.get(peer.instanceId);
      const hasRepository: "yes" | "no" | "unknown" = live
        ? live.hasRepository
        : cached
          ? (cached.repoKeys.has(repositoryKey)
            ? "yes"
            : (cached.repoListComplete || cached.absentRepoKeys.has(repositoryKey) ? "no" : "unknown"))
          : "unknown";
      const observedAssignment = live?.observedAssignment
        ?? cached?.assignmentsByRepo.get(repositoryKey);
      observations.push({
        instanceId: peer.instanceId,
        instanceLabel: peer.label,
        status: peer.status,
        supportsFactoryV2: peer.capabilities.includes(FACTORY_FEDERATION_V2_CAPABILITY),
        hasRepository,
        refineryEligible: live?.refineryEligible ?? cached?.refineryEligible ?? true,
        isAlwaysOn: live?.isAlwaysOn ?? cached?.isAlwaysOn ?? false,
        ...(observedAssignment ? { observedAssignment } : {}),
      });
    }
    return observations;
  }

  private async listLocalFactoryProjectsCoalesced(): Promise<FactoryProjectOption[]> {
    if (this.inFlightLocalFactoryProjects) {
      return await this.inFlightLocalFactoryProjects;
    }
    const pending = this.listLocalFactoryProjects(true).catch(() => [] as FactoryProjectOption[]);
    this.inFlightLocalFactoryProjects = pending;
    try {
      return await pending;
    } finally {
      if (this.inFlightLocalFactoryProjects === pending) {
        this.inFlightLocalFactoryProjects = undefined;
      }
    }
  }

  /**
   * Evaluates whether THIS instance currently holds singleton per-repo Refinery
   * authority for `repositoryKeyOrProjectKey`. Fails closed whenever another
   * host is pinned/elected, Refinery is disabled, or a known repo peer is
   * offline in `"auto"` mode.
   */
  async evaluateLocalFactoryRefineryAuthority(
    repositoryKeyOrProjectKey: string,
    options?: {
      hasLocalCheckout?: boolean;
      leaseHeld?: boolean;
      livePeerOverrides?: ReadonlyMap<string, {
        hasRepository: "yes" | "no" | "unknown";
        refineryEligible: boolean;
        isAlwaysOn?: boolean;
        observedAssignment?: FactoryRefineryAssignment;
      }>;
    },
  ): Promise<FactoryRefineryAuthorityDecision> {
    const canonicalKey = await this.resolveCanonicalRepositoryKeyForProject(repositoryKeyOrProjectKey);
    const repositoryKey = canonicalKey ?? repositoryKeyOrProjectKey.toLowerCase();
    const { instanceId, instanceLabel, isAlwaysOn, contained } = this.localFactoryIdentity();
    const config = getExistingDesktopConfigStore();
    const localAssignment = config?.read("factory").refineryAssignments?.[repositoryKey];

    if ((this.refineryHandoffInFlightCounts.get(repositoryKey) ?? 0) > 0) {
      return {
        repositoryKey,
        authorized: false,
        role: "standby",
        reason: "local_ineligible",
        mode: localAssignment?.mode ?? "auto",
        epoch: localAssignment?.epoch ?? 0,
        detail: "Refinery handoff is in progress for this repository; standing by until peers confirm.",
      };
    }

    let hasLocalCheckout = options?.hasLocalCheckout;
    if (hasLocalCheckout === undefined) {
      if (isRemoteFactoryProjectKey(repositoryKeyOrProjectKey)) {
        hasLocalCheckout = false;
      } else if (repositoryKeyOrProjectKey.startsWith("directory:")) {
        hasLocalCheckout = Boolean(
          await this.resolveFactoryProject(repositoryKeyOrProjectKey, undefined, {
            useCachedOrigin: true,
            fallbackToCachedOriginOnThrottle: true,
          }).catch(() => undefined),
        );
      } else {
        const localProjects = await this.listLocalFactoryProjectsCoalesced();
        hasLocalCheckout = matchOwnerProjectsByRepositoryKeys(localProjects, [repositoryKey]).size > 0;
      }
    }

    let githubEnabled = true;
    try {
      githubEnabled = getDesktopSettingsService().isForgeEnabled("github");
    } catch {
      githubEnabled = true;
    }
    const leaseHeld = options?.leaseHeld ?? getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld;
    const localOnly = !canonicalKey && repositoryKeyOrProjectKey.startsWith("directory:");
    const localEligible = Boolean(hasLocalCheckout && leaseHeld && (localOnly || githubEnabled) && !contained);
    const peers = this.buildRefineryPeerObservations(repositoryKey, options?.livePeerOverrides);

    return evaluateFactoryRefineryAuthority({
      repositoryKey,
      localInstanceId: instanceId,
      localInstanceLabel: instanceLabel,
      localEligible,
      localIsAlwaysOn: isAlwaysOn,
      localAssignment,
      peers,
    });
  }

  // Fleet inventory includes untracked checkouts. Resolving by tracked project key
  // would silently fall back to origin or local main for those directories.
  private async readFleetCheckoutPolicy(project: FactoryProjectOption, repositoryKey: string, fresh = false) {
    const resolveSsh = createScopedSshResolver();
    const origin = fresh
      ? await readFactoryDeliveryRemote(project.path, resolveSsh)
      : await this.readCachedFactoryOrigin(project.path, resolveSsh);
    if (!origin || normalizeCanonicalRepositoryKey(`${origin.host}/${origin.owner}/${origin.repo}`) !== repositoryKey) {
      return undefined;
    }
    return this.factoryPolicyReader.readDefaultBranchPolicy(project.path, { remote: origin.remoteName ?? "origin" });
  }

  private async readLocalProjectPolicyStatus(
    project: FactoryProjectOption,
    repositoryKey: string,
    verifiedPolicy?: ParsedFactoryPolicy,
  ): Promise<FactoryPeerProjectPolicyStatus> {
    const config = getExistingDesktopConfigStore();
    const factoryConfig = config?.read("factory");
    const localPolicy = factoryConfig?.projectPolicies?.[project.key];
    const localMode = localPolicy?.autopilotMode ?? "off";
    const parsedRepo = verifiedPolicy ?? await this.readFleetCheckoutPolicy(project, repositoryKey).catch(() => undefined);
    const effective = parsedRepo
      ? effectiveFactoryPolicy(parsedRepo, localPolicy)
      : undefined;
    const effectiveMode = effective?.policy.autopilot.mode ?? localMode;
    const repoPolicyFound = Boolean(effective?.policy.source.found);
    const policySource = effective?.policy.policySource ?? (localPolicy ? "local" : "default");
    const authority = await this.evaluateLocalFactoryRefineryAuthority(repositoryKey, {
      hasLocalCheckout: true,
    });
    const assignment = factoryConfig?.refineryAssignments?.[repositoryKey];

    return {
      repositoryKey,
      ownerProjectKey: project.key,
      projectLabel: project.label,
      effectiveMode,
      localMode,
      policySource,
      repoPolicyFound,
      tracked: Boolean(project.tracked ?? !project.requiresRegistration),
      refinery: {
        mode: authority.mode,
        role: authority.role,
        authorized: authority.authorized,
        reason: authority.reason,
        epoch: authority.epoch,
        ...(authority.activeHostInstanceId ? { activeHostInstanceId: authority.activeHostInstanceId } : {}),
        ...(authority.activeHostLabel ? { activeHostLabel: authority.activeHostLabel } : {}),
        ...(assignment ? { assignment } : {}),
      },
    };
  }

  /** One local checkout per repository, whichever paths this machine uses. */
  async resolveFactoryOwnerCheckouts(
    repositoryKeys: readonly string[], required = false,
  ): Promise<Map<string, FactoryProjectOption>> {
    const localProjects = await this.listLocalFactoryProjects(true).catch((error: unknown) => {
      if (required) throw error;
      return [] as FactoryProjectOption[];
    });
    const matched = matchOwnerProjectsByRepositoryKeys(localProjects, repositoryKeys);
    const projectByKey = new Map(localProjects.map((project) => [project.key, project]));
    // Pick one representative local checkout per canonical repositoryKey (prefer tracked, non-worktree).
    const bestByRepoKey = new Map<string, FactoryProjectOption>();
    for (const [projectKey, repoKey] of matched.entries()) {
      const candidate = projectByKey.get(projectKey);
      if (!candidate) continue;
      const existing = bestByRepoKey.get(repoKey);
      if (!existing) {
        bestByRepoKey.set(repoKey, candidate);
        continue;
      }
      const candTracked = Boolean(candidate.tracked ?? !candidate.requiresRegistration);
      const existingTracked = Boolean(existing.tracked ?? !existing.requiresRegistration);
      if (candTracked !== existingTracked) {
        if (candTracked) bestByRepoKey.set(repoKey, candidate);
      } else if (Boolean(candidate.linkedWorktree) !== Boolean(existing.linkedWorktree) && !candidate.linkedWorktree) {
        bestByRepoKey.set(repoKey, candidate);
      }
    }
    return bestByRepoKey;
  }

  /** The checkout a shared project uses here. Rejects when the inventory cannot be read. */
  async findFactoryFleetCheckout(
    repositoryKey: string, ownerProjectKey?: string,
  ): Promise<FactoryProjectOption | undefined> {
    if (!ownerProjectKey) return (await this.resolveFactoryOwnerCheckouts([repositoryKey], true)).get(repositoryKey);
    const projects = await this.listLocalFactoryProjects(true);
    const matched = matchOwnerProjectsByRepositoryKeys(projects, [repositoryKey]);
    return projects.find((project) => project.key === ownerProjectKey && matched.has(project.key));
  }

  /** Whether each peer has the repository, as last observed. */
  factoryRepositoryHosts(repositoryKey: string): Map<string, "yes" | "no" | "unknown"> {
    return new Map(this.buildRefineryPeerObservations(repositoryKey)
      .map((peer) => [peer.instanceId, peer.hasRepository]));
  }

  async readFactoryPeerPoliciesForFederation(
    request: FactoryPeerPoliciesRequest,
  ): Promise<FactoryPeerPoliciesResponse> {
    const { instanceId, instanceLabel, isAlwaysOn, contained } = this.localFactoryIdentity();
    const localPlacement = existingThreadOwner()?.localPlacementHostInfo?.();
    const isOutpost = localPlacement?.isOutpost ?? false;
    const effectiveRole = contained ? "contained" : (localPlacement?.effectiveRole ?? "full");
    const isContainedOutpost = isOutpost && effectiveRole === "contained";
    let githubEnabled = true;
    try {
      githubEnabled = getDesktopSettingsService().isForgeEnabled("github");
    } catch {
      githubEnabled = true;
    }
    const refineryEligible = githubEnabled && !contained;
    if (request.repositoryKeys.length === 0) {
      return {
        instanceId,
        instanceLabel,
        refineryEligible,
        isAlwaysOn,
        ...(localPlacement?.machineId ? { machineId: localPlacement.machineId } : {}),
        isOutpost,
        effectiveRole,
        isContainedOutpost,
        policies: [],
      };
    }
    const bestByRepoKey = await this.resolveFactoryOwnerCheckouts(request.repositoryKeys);
    const policies = await Promise.all(
      [...bestByRepoKey.entries()].map(([repoKey, project]) =>
        this.readLocalProjectPolicyStatus(project, repoKey),
      ),
    );
    return {
      instanceId,
      instanceLabel,
      refineryEligible,
      isAlwaysOn,
      ...(localPlacement?.machineId ? { machineId: localPlacement.machineId } : {}),
      isOutpost,
      effectiveRole,
      isContainedOutpost,
      policies,
    };
  }

  async setFactoryPeerAutopilotModeForFederation(
    request: FactorySetPeerAutopilotModeRequest,
  ): Promise<FactorySetPeerAutopilotModeResponse> {
    if (!request.ownerProjectKey) throw new Error("Select a checkout on the owning machine.");
    const targetProject = await this.findFactoryFleetCheckout(request.repositoryKey, request.ownerProjectKey);
    if (!targetProject) throw new Error("The selected Factory checkout is no longer available.");
    const parsed = await this.readFleetCheckoutPolicy(targetProject, request.repositoryKey, true);
    if (!parsed || parsed.policy.source.found || /^0+$/.test(parsed.policy.source.commitOid)) {
      throw new Error("Check repository policy on the owning machine before changing Autopilot there.");
    }
    if (!getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld) {
      throw new Error("Changing Autopilot requires the active Factory owner.");
    }
    await getDesktopSettingsService().writeConfigPatchTargeted({
      factory: {
        projectPolicy: {
          projectKey: targetProject.key,
          patch: { autopilotMode: request.mode },
        },
      },
    });
    this.invalidateFactoryReviewPolicy(targetProject.key);
    await this.reconcileFactoryPublicationHandbacks().catch(() => undefined);
    const policy = await this.readLocalProjectPolicyStatus(targetProject, request.repositoryKey, parsed);
    return { ok: true, policy };
  }

  async syncFactoryRefineryAssignmentForFederation(
    request: FactorySyncRefineryAssignmentRequest,
  ): Promise<FactorySyncRefineryAssignmentResponse> {
    const incoming = request.assignment;
    const repoKey = normalizeCanonicalRepositoryKey(incoming.repositoryKey);
    if (!repoKey) {
      throw new Error("Invalid Refinery repositoryKey.");
    }
    const { assignment: winner, changed } = await this.persistFactoryRefineryAssignmentMonotonic({
      ...incoming,
      repositoryKey: repoKey,
    });
    const authority = await this.evaluateLocalFactoryRefineryAuthority(repoKey);
    return {
      ok: true,
      accepted: changed,
      effectiveAssignment: winner,
      authority,
    };
  }

  async syncRefineryAssignmentsToPeer(instanceId: string): Promise<void> {
    const federation = existingThreadOwner();
    if (!federation) return;
    const peer = federation.connectedPeerTargets().find(
      (candidate) =>
        candidate.target.instanceId === instanceId
        && candidate.capabilities.includes(FACTORY_FEDERATION_V2_CAPABILITY)
        && candidate.capabilities.includes("turn_control"),
    );
    if (!peer) return;
    const assignments = getExistingDesktopConfigStore()?.read("factory").refineryAssignments;
    if (!assignments) return;
    const entries = Object.values(assignments);
    if (entries.length === 0) return;
    const backend = federation.remoteBackend(peer.target);
    if (!backend.syncFactoryRefineryAssignment) return;
    const SYNC_CONCURRENCY = 4;
    for (let offset = 0; offset < entries.length; offset += SYNC_CONCURRENCY) {
      const batch = entries.slice(offset, offset + SYNC_CONCURRENCY);
      await Promise.all(
        batch.map(async (assignment) => {
          try {
            const response = await backend.syncFactoryRefineryAssignment!(
              { assignment },
              { deadlineAt: Date.now() + 4_000 },
            );
            if (response.effectiveAssignment) {
              this.recordPeerFactoryObservation(instanceId, {
                assignments: [response.effectiveAssignment],
              });
              // If peer held a strictly higher epoch, converge locally too!
              await this.persistFactoryRefineryAssignmentMonotonic(response.effectiveAssignment);
            }
          } catch {
            // Non-fatal reconnect catchup error; peer remains fenced on next refresh.
          }
        }),
      );
    }
  }

  async readFactoryFederationPolicies(
    request: FactoryReadFederationPoliciesRequest,
  ): Promise<FactoryReadFederationPoliciesResponse> {
    const repoKeys = [...new Set(
      (request.repositoryKeys ?? [])
        .map((key) => normalizeCanonicalRepositoryKey(key))
        .filter((key): key is string => Boolean(key)),
    )].slice(0, 100);
    if (repoKeys.length === 0) return { repositories: {} };

    const localIdentity = this.localFactoryIdentity();
    const localPoliciesResponse = await this.readFactoryPeerPoliciesForFederation({
      repositoryKeys: repoKeys,
    });
    const localByRepo = new Map(localPoliciesResponse.policies.map((entry) => [entry.repositoryKey, entry]));

    const federation = existingThreadOwner();
    const connectedPeers = federation?.connectedPeerTargets() ?? [];
    const visiblePeers = federation && typeof federation.listVisiblePeers === "function"
      ? federation.listVisiblePeers()
      : connectedPeers.map((peer) => ({
        instanceId: peer.target.instanceId,
        label: peer.shortLabel ?? peer.label,
        status: "connected" as const,
        capabilities: peer.capabilities,
      }));
    const placementPeersById = new Map(
      (federation && typeof federation.listFactoryPlacementPeers === "function"
        ? federation.listFactoryPlacementPeers()
        : []).map((peer) => [peer.instanceId, peer]),
    );
    const localPlacement = federation?.localPlacementHostInfo?.();
    const connectedById = new Map(connectedPeers.map((peer) => [peer.target.instanceId, peer]));

    const peerResponses = federation
      ? await Promise.all(
        connectedPeers
          .filter(
            (peer) =>
              peer.capabilities.includes(FACTORY_FEDERATION_V2_CAPABILITY)
              && peer.capabilities.includes("thread_navigation"),
          )
          .map(async (peer) => {
            try {
              const backend = federation.remoteBackend(peer.target);
              if (!backend.readFactoryPeerPolicies) return undefined;
              const response = await backend.readFactoryPeerPolicies(
                { repositoryKeys: repoKeys },
                { deadlineAt: Date.now() + 5_000 },
              );
              const matchedKeys = response.policies.map((entry) => entry.repositoryKey);
              const matchedKeySet = new Set(
                matchedKeys
                  .map((key) => normalizeCanonicalRepositoryKey(key))
                  .filter((key): key is string => Boolean(key)),
              );
              const absentRepoKeys = repoKeys.filter((key) => !matchedKeySet.has(key));
              const assignments = response.policies
                .map((entry) => entry.refinery?.assignment)
                .filter((entry): entry is FactoryRefineryAssignment => Boolean(entry));
              this.recordPeerFactoryObservation(peer.target.instanceId, {
                repoKeys: matchedKeys,
                absentRepoKeys,
                refineryEligible: response.refineryEligible,
                isAlwaysOn: Boolean(response.isAlwaysOn),
                assignments,
              });
              const policiesByRepo = new Map(response.policies.map((entry) => [entry.repositoryKey, entry]));
              return {
                instanceId: peer.target.instanceId,
                instanceLabel: peer.shortLabel ?? peer.label,
                canTogglePolicy: peer.capabilities.includes("turn_control"),
                response,
                policiesByRepo,
              };
            } catch (error) {
              return {
                instanceId: peer.target.instanceId,
                instanceLabel: peer.shortLabel ?? peer.label,
                canTogglePolicy: peer.capabilities.includes("turn_control"),
                error: classifyFactoryPeerFailure(error).detail,
              };
            }
          }),
      )
      : [];

    const peerResponseById = new Map(
      peerResponses
        .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
        .map((entry) => [entry.instanceId, entry]),
    );

    const repositories: Record<string, FactoryFederationRepositoryPolicySummary> = {};
    const localAssignments = getExistingDesktopConfigStore()?.read("factory").refineryAssignments ?? {};

    for (const repoKey of repoKeys) {
      const localPolicy = localByRepo.get(repoKey);
      const livePeerOverrides = new Map<string, {
        hasRepository: "yes" | "no" | "unknown";
        refineryEligible: boolean;
        isAlwaysOn?: boolean;
        observedAssignment?: FactoryRefineryAssignment;
      }>();
      const observedAssignments: Array<FactoryRefineryAssignment | undefined> = [localAssignments[repoKey]];
      const hosts: FactoryFederationHostPolicyEntry[] = [
        {
          instanceId: localIdentity.instanceId,
          instanceLabel: localIdentity.instanceLabel,
          isLocal: true,
          status: "connected",
          supportsRemotePolicy: true,
          canTogglePolicy: Boolean(localPolicy),
          refineryEligible: localPoliciesResponse.refineryEligible && Boolean(localPolicy),
          isAlwaysOn: localIdentity.isAlwaysOn,
          ...(localPlacement?.machineId ? { machineId: localPlacement.machineId } : {}),
          isOutpost: localPlacement?.isOutpost ?? false,
          effectiveRole: localIdentity.contained ? "contained" : (localPlacement?.effectiveRole ?? "full"),
          isContainedOutpost: Boolean(
            (localPlacement?.isOutpost ?? false)
            && (localIdentity.contained || localPlacement?.effectiveRole === "contained"),
          ),
          hasCheckout: Boolean(localPolicy),
          ...(localPolicy ? {
            ownerProjectKey: localPolicy.ownerProjectKey,
            effectiveMode: localPolicy.effectiveMode,
            localMode: localPolicy.localMode,
            policySource: localPolicy.policySource,
            repoPolicyFound: localPolicy.repoPolicyFound,
            tracked: localPolicy.tracked,
            refineryRole: localPolicy.refinery?.role,
            refineryAuthorized: localPolicy.refinery?.authorized,
            refineryReason: localPolicy.refinery?.reason,
          } : {}),
        },
      ];

      for (const peer of visiblePeers) {
        if (!peer.instanceId || peer.instanceId === localIdentity.instanceId) continue;
        const connected = connectedById.get(peer.instanceId);
        const supportsV2 = peer.capabilities.includes(FACTORY_FEDERATION_V2_CAPABILITY);
        const fetched = peerResponseById.get(peer.instanceId);
        const fetchedPolicy = fetched && "policiesByRepo" in fetched && fetched.policiesByRepo
          ? fetched.policiesByRepo.get(repoKey)
          : undefined;
        const cached = this.factoryPeerObservations.get(peer.instanceId);
        const peerAssignment = fetchedPolicy?.refinery?.assignment ?? cached?.assignmentsByRepo.get(repoKey);
        if (peerAssignment) observedAssignments.push(peerAssignment);

        if (fetched && "response" in fetched && fetched.response) {
          livePeerOverrides.set(peer.instanceId, {
            hasRepository: fetchedPolicy ? "yes" : "no",
            refineryEligible: Boolean(fetched.response.refineryEligible && fetchedPolicy),
            isAlwaysOn: fetched.response.isAlwaysOn,
            ...(peerAssignment ? { observedAssignment: peerAssignment } : {}),
          });
        }

        const hasCheckout = fetched && "response" in fetched && fetched.response
          ? Boolean(fetchedPolicy)
          : Boolean(cached?.repoKeys.has(repoKey));
        const placementPeer = placementPeersById.get(peer.instanceId);
        const fetchedResponse = fetched && "response" in fetched ? fetched.response : undefined;
        const peerMachineId = placementPeer?.machineId ?? fetchedResponse?.machineId;
        const peerIsOutpost = Boolean(placementPeer?.isOutpost || fetchedResponse?.isOutpost);
        // Containment is strictly fail-closed: if either local gateway permission
        // role or the peer's own reported role is contained, effectiveRole is contained.
        const peerEffectiveRole = (
          placementPeer?.effectiveRole === "contained"
          || fetchedResponse?.effectiveRole === "contained"
        )
          ? "contained"
          : "full";
        const peerIsContainedOutpost = peerIsOutpost && peerEffectiveRole === "contained";

        hosts.push({
          instanceId: peer.instanceId,
          instanceLabel: connected?.shortLabel ?? connected?.label ?? peer.label,
          isLocal: false,
          status: peer.status,
          supportsRemotePolicy: supportsV2,
          canTogglePolicy: Boolean(
            peer.status === "connected"
            && supportsV2
            && fetchedPolicy?.ownerProjectKey
            && peer.capabilities.includes("turn_control")
            && !fetchedPolicy?.repoPolicyFound,
          ),
          refineryEligible: Boolean(
            (fetchedResponse ? fetchedResponse.refineryEligible : cached?.refineryEligible ?? true)
            && hasCheckout,
          ),
          isAlwaysOn: fetchedResponse ? fetchedResponse.isAlwaysOn : (placementPeer?.isAlwaysOn ?? cached?.isAlwaysOn),
          ...(peerMachineId ? { machineId: peerMachineId } : {}),
          isOutpost: peerIsOutpost,
          effectiveRole: peerEffectiveRole,
          isContainedOutpost: peerIsContainedOutpost,
          hasCheckout,
          ...(fetchedPolicy ? {
            ownerProjectKey: fetchedPolicy.ownerProjectKey,
            effectiveMode: fetchedPolicy.effectiveMode,
            localMode: fetchedPolicy.localMode,
            policySource: fetchedPolicy.policySource,
            repoPolicyFound: fetchedPolicy.repoPolicyFound,
            tracked: fetchedPolicy.tracked,
            refineryRole: fetchedPolicy.refinery?.role,
            refineryAuthorized: fetchedPolicy.refinery?.authorized,
            refineryReason: fetchedPolicy.refinery?.reason,
          } : {}),
          ...(fetched && "error" in fetched && fetched.error ? { error: fetched.error } : {}),
        });
      }

      const authority = await this.evaluateLocalFactoryRefineryAuthority(repoKey, {
        hasLocalCheckout: Boolean(localPolicy),
        livePeerOverrides,
      });
      const assignment = resolveHighestFactoryRefineryAssignment(observedAssignments);

      // Update local host's resolved Refinery role in the summary with live observations.
      if (hosts[0]) {
        hosts[0].refineryRole = authority.role;
        hosts[0].refineryAuthorized = authority.authorized;
        hosts[0].refineryReason = authority.reason;
      }

      repositories[repoKey] = {
        repositoryKey: repoKey,
        hosts,
        ...(assignment ? { assignment } : {}),
        authority,
      };
    }

    return { repositories };
  }

  async setFactoryPeerAutopilotMode(
    request: FactoryViewerSetPeerAutopilotModeRequest,
  ): Promise<FactorySetPeerAutopilotModeResponse> {
    const repoKey = normalizeCanonicalRepositoryKey(request.repositoryKey);
    if (!repoKey) {
      throw new Error("Invalid repositoryKey.");
    }
    const { instanceId: localId } = this.localFactoryIdentity();
    if (!request.instanceId || request.instanceId === localId) throw new Error("Select a remote machine.");
    const federation = existingThreadOwner();
    if (!federation) throw new Error("Federation runtime is unavailable.");
    const peer = federation.connectedPeerTargets().find(
      (candidate) => candidate.target.instanceId === request.instanceId,
    );
    if (!peer) {
      throw new Error("The selected machine is offline. Reconnect it to change its Semi-auto mode.");
    }
    if (!peer.capabilities.includes(FACTORY_FEDERATION_V2_CAPABILITY)) {
      throw new Error(`${peer.shortLabel ?? peer.label} needs an update to support remote Semi-auto policy control.`);
    }
    if (!peer.capabilities.includes("turn_control")) {
      throw new Error(`${peer.shortLabel ?? peer.label} does not grant turn control to this machine.`);
    }
    const backend = federation.remoteBackend(peer.target);
    if (!backend.setFactoryPeerAutopilotMode) {
      throw new Error(`${peer.shortLabel ?? peer.label} does not support remote Semi-auto policy control.`);
    }
    return await backend.setFactoryPeerAutopilotMode({
      repositoryKey: repoKey,
      mode: request.mode,
      ...(request.ownerProjectKey ? { ownerProjectKey: request.ownerProjectKey } : {}),
    });
  }

  async setFactoryRefineryHost(
    request: FactoryViewerSetRefineryHostRequest,
  ): Promise<FactoryViewerSetRefineryHostResponse> {
    const repoKey = normalizeCanonicalRepositoryKey(request.repositoryKey);
    if (!repoKey) throw new Error("Invalid repositoryKey for Refinery assignment.");
    if (request.mode === "pinned" && (!request.hostInstanceId || !request.hostInstanceId.trim())) {
      throw new Error("Select a host to pin as Refinery.");
    }

    // Serialize concurrent Refinery handoffs per repository so epochs increment
    // strictly monotonically and in-flight fencing is never cleared prematurely.
    const previous = this.refineryHandoffChains.get(repoKey) ?? Promise.resolve();
    const runHandoff = previous
      .catch(() => undefined)
      .then(async () => await this.executeFactoryRefineryHostHandoff(repoKey, request));
    this.refineryHandoffChains.set(repoKey, runHandoff);
    try {
      return await runHandoff;
    } finally {
      if (this.refineryHandoffChains.get(repoKey) === runHandoff) {
        this.refineryHandoffChains.delete(repoKey);
        // The coordinator refuses to act while its handoff runs, so tell it again now.
        this.onFactoryRefineryChange?.(repoKey);
      }
    }
  }

  private async executeFactoryRefineryHostHandoff(
    repoKey: string,
    request: FactoryViewerSetRefineryHostRequest,
  ): Promise<FactoryViewerSetRefineryHostResponse> {
    const { instanceId: localId, instanceLabel: localLabel } = this.localFactoryIdentity();
    const federation = existingThreadOwner();
    const connectedPeers = federation?.connectedPeerTargets() ?? [];
    const syncablePeers = connectedPeers.filter(
      (peer) =>
        peer.capabilities.includes(FACTORY_FEDERATION_V2_CAPABILITY)
        && peer.capabilities.includes("turn_control"),
    );
    const peerById = new Map(syncablePeers.map((peer) => [peer.target.instanceId, peer]));

    // Collect all known epochs across local config + cached peer observations.
    const knownAssignments: Array<FactoryRefineryAssignment | undefined> = [
      getExistingDesktopConfigStore()?.read("factory").refineryAssignments?.[repoKey],
    ];
    for (const obs of this.factoryPeerObservations.values()) {
      knownAssignments.push(obs.assignmentsByRepo.get(repoKey));
    }
    const epoch = nextFactoryRefineryEpoch(knownAssignments);
    const targetId = request.mode === "pinned" ? request.hostInstanceId!.trim() : undefined;
    const targetLabel = targetId
      ? (targetId === localId
        ? localLabel
        : (peerById.get(targetId)?.shortLabel ?? peerById.get(targetId)?.label ?? request.hostLabel?.trim() ?? targetId))
      : undefined;

    const assignment: FactoryRefineryAssignment = {
      repositoryKey: repoKey,
      mode: request.mode,
      epoch,
      updatedAt: Date.now(),
      updatedByInstanceId: localId,
      ...(targetId ? { hostInstanceId: targetId } : {}),
      ...(targetLabel ? { hostLabel: targetLabel } : {}),
    };

    // Two-phase demote-first handoff:
    // 1. Demote all non-target connected peers first (plus persist locally if local is NOT the new target).
    // 2. Promote the new target host last so two hosts never overlap as primary.
    const { demoteFirst, promoteLast } = planFactoryRefineryHandoffOrder({
      targetHostInstanceId: targetId,
      connectedPeerIds: syncablePeers.map((peer) => peer.target.instanceId),
    });

    const syncedPeerIds: string[] = [];
    const failedPeers: Array<{ instanceId: string; instanceLabel: string; error: string }> = [];
    let higherObserved: FactoryRefineryAssignment | undefined;

    const syncOnePeer = async (peerId: string) => {
      const peer = peerById.get(peerId);
      if (!peer || !federation) return;
      const peerLabel = peer.shortLabel ?? peer.label;
      try {
        const backend = federation.remoteBackend(peer.target);
        if (!backend.syncFactoryRefineryAssignment) return;
        const response = await backend.syncFactoryRefineryAssignment(
          { assignment },
          { deadlineAt: Date.now() + 5_000 },
        );
        if (response.effectiveAssignment) {
          this.recordPeerFactoryObservation(peerId, {
            assignments: [response.effectiveAssignment],
          });
          const cmp = compareFactoryRefineryAssignments(response.effectiveAssignment, assignment);
          if (cmp > 0) {
            higherObserved = reconcileFactoryRefineryAssignment(
              higherObserved,
              response.effectiveAssignment,
            ).assignment;
            failedPeers.push({
              instanceId: peerId,
              instanceLabel: peerLabel,
              error: `Peer holds a newer Refinery assignment (epoch ${response.effectiveAssignment.epoch}).`,
            });
            return;
          }
          if (!response.accepted && cmp < 0) {
            failedPeers.push({
              instanceId: peerId,
              instanceLabel: peerLabel,
              error: "Peer rejected Refinery assignment.",
            });
            return;
          }
        }
        syncedPeerIds.push(peerId);
      } catch (error) {
        failedPeers.push({
          instanceId: peerId,
          instanceLabel: peerLabel,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    let finalAssignment: FactoryRefineryAssignment = assignment;
    this.refineryHandoffInFlightCounts.set(
      repoKey,
      (this.refineryHandoffInFlightCounts.get(repoKey) ?? 0) + 1,
    );
    try {
      // Phase 1: demote all non-target connected peers first while local is fenced in-flight.
      await Promise.all(demoteFirst.map(syncOnePeer));

      // Reconcile any higher concurrent epoch from a peer or local config.toml before promoting.
      const currentLocal = getExistingDesktopConfigStore()?.read("factory").refineryAssignments?.[repoKey];
      const winningBeforePromote = resolveHighestFactoryRefineryAssignment([
        currentLocal,
        higherObserved,
      ]);
      if (
        winningBeforePromote
        && compareFactoryRefineryAssignments(winningBeforePromote, assignment) > 0
      ) {
        const converged = await this.persistFactoryRefineryAssignmentMonotonic(winningBeforePromote);
        finalAssignment = converged.assignment;
      } else if (request.mode === "pinned" && failedPeers.length > 0) {
        // Fail closed: never promote a new pinned host when a connected peer failed Phase 1 demotion.
        const names = failedPeers.map((peer) => peer.instanceLabel).join(", ");
        throw new Error(
          `Refinery handoff aborted before promotion because ${names} could not be demoted.`,
        );
      } else {
        // Phase 2: persist monotonically locally, then promote the designated target peer (if remote).
        const persisted = await this.persistFactoryRefineryAssignmentMonotonic(assignment);
        finalAssignment = persisted.assignment;
        if (compareFactoryRefineryAssignments(persisted.assignment, assignment) === 0) {
          await Promise.all(promoteLast.map(syncOnePeer));
          if (
            higherObserved
            && compareFactoryRefineryAssignments(higherObserved, finalAssignment) > 0
          ) {
            const converged = await this.persistFactoryRefineryAssignmentMonotonic(higherObserved);
            finalAssignment = converged.assignment;
          }
        }
      }
    } finally {
      const remaining = (this.refineryHandoffInFlightCounts.get(repoKey) ?? 1) - 1;
      if (remaining <= 0) {
        this.refineryHandoffInFlightCounts.delete(repoKey);
      } else {
        this.refineryHandoffInFlightCounts.set(repoKey, remaining);
      }
    }

    const authority = await this.evaluateLocalFactoryRefineryAuthority(repoKey);
    return {
      ok: true,
      assignment: finalAssignment,
      authority,
      syncedPeerIds,
      failedPeers,
    };
  }

  getForgeCiClient(): ForgeCiClient {
    this.forgeCiClient ??= new ForgeCiClient({
      gitlab: this.getPrFetcher().gitlab,
      enabled: (provider) => getDesktopSettingsService().isForgeEnabled(provider),
      refundToken: (key) => {
        const bucket = this.prStatusTokenBuckets.forKey(key);
        bucket.refund();
        this.prActivity.record({
          category: "budget", budget: "polling", source: "Forge request", prKeys: [], threadKeys: [],
          delta: 1, availableTokens: bucket.availableTokens,
          message: "Request budget returned after cache validation or skipped dispatch",
        });
      },
      takeToken: (source, bucketKey) => {
        if (source === "merge_offer") return this.takePrPollingToken("Review offer stack check", [], [], 4, bucketKey);
        const label = source === "operator_merge_preflight"
          ? "Operator merge preflight"
          : source === "factory_board"
            ? "Factory board read"
            : "Agent CI read";
        return this.takePrPollingToken(label, [], [], 0, bucketKey);
      },
    });
    return this.forgeCiClient;
  }

  private async findForgeToolThread(backend: AppServerBackendKind, threadId: string) {
    const active = await getDesktopBackendRegistry().listThreads({
      backend, callerReason: "forge-thread-scope", cacheOnlyArchivedMetadata: true,
    });
    const match = active.find(thread => thread.id === threadId);
    if (match) return (await hydrateRetainedThreadOverlayData(this.getOverlayStore(), [match]))[0];
    const archived = await this.listThreads({ backend, archived: true });
    return archived.threads.find(thread => thread.id === threadId);
  }

  private async resolveForgeThreadCheckoutScope(backend: string, threadId: string) {
    if (!isAppServerBackendKind(backend)) throw new ForgeReadError("invalid_arguments", "Unknown PwrAgent backend.");
    const thread = await this.findForgeToolThread(backend, threadId);
    if (!thread) throw new ForgeReadError("thread_not_found", "Thread is not owned by this instance.");
    const overlay = await this.getOverlayStore().getThreadOverlayState({ backend, threadId });
    const directories = resolveThreadPullRequestDirectoryPaths({ linkedDirectories: [...(thread.linkedDirectories ?? []), ...(overlay?.extraLinkedDirectories ?? [])] });
    if (directories.length > 20) throw new ForgeReadError("scope_too_large", "Forge reads support up to 20 linked directories per thread.");
    return { backend, thread, overlay, directories };
  }

  async readForgeThreadMergeDirectories(backend: AppServerBackendKind, threadId: string) {
    return (await this.resolveForgeThreadCheckoutScope(backend, threadId)).directories;
  }

  /** The repositories, PRs and branch a forge tool may act on for one local thread. */
  private async resolveForgeThreadScope(backend: string, threadId: string) {
    const { backend: kind, thread, overlay, directories } = await this.resolveForgeThreadCheckoutScope(backend, threadId);
    const remotes = (await Promise.all(directories.map((cwd) => readForgeRepositoryRemotes(cwd)))).flat();
    const primaryCwd = resolveThreadWorkspaceCwd(thread, overlay?.extraLinkedDirectories) ?? directories[0];
    let liveBranch: string | undefined;
    if (primaryCwd) {
      const info = await fs.promises.stat(primaryCwd).catch(() => undefined);
      if (info?.isDirectory()) {
        liveBranch = await readCurrentGitBranch(primaryCwd).catch(() => undefined);
      }
    }
    return {
      backend: kind,
      thread,
      overlay,
      directories,
      remotes,
      attached: overlay?.prs ?? [],
      branch: liveBranch ?? thread.observedGitBranch ?? thread.gitBranch,
    };
  }

  /** Share only outstanding inventory and remote reads. Every link must
   * still select a repository belonging to its own backend and thread. */
  async readTranscriptWorkflow(backend: string, threadId: string, url: string) {
    const ref = parseCiRunUrl(url);
    if (!ref || ref.repository.provider !== "github") throw new ForgeReadError("invalid_arguments", "Use a GitHub Actions run link.");
    const key = JSON.stringify([backend, threadId]);
    let scope = this.workflowScopes.get(key);
    if (!scope) {
      if (this.workflowScopes.size >= 8) throw new ForgeReadError("rate_limited", "Too many workflow lookups. Try again shortly.");
      scope = this.resolveForgeThreadScope(backend, threadId)
        .then((resolved) => new Set(resolveForgeRepositories({}, resolved).map(forgeRepositoryKey)))
        .finally(() => this.workflowScopes.delete(key));
      this.workflowScopes.set(key, scope);
    }
    if (!(await scope).has(forgeRepositoryKey(ref.repository))) {
      throw new ForgeReadError("forbidden", "Repository is outside the target thread's linked remotes and attached PR/MR repositories.");
    }
    this.workflowReads ??= new TranscriptWorkflowReads(this.getForgeCiClient());
    return this.workflowReads.read(url);
  }

  /** The owner has already selected one exact attachment. Its repository
   * alone is in scope, even if other threads share the same working tree. */
  async readAttachedReview(request: AttachedReviewRead, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    const { attachment, backend, threadId } = request;
    if (request.operation !== "get_commit_checks" && request.args.number !== attachment.number) {
      throw new ForgeReadError("permission_denied", "The requested review is not attached.");
    }
    const scope: ForgePrToolScope = {
      attached: [attachment], expectedReviewUrl: attachment.url, remotes: [], directories: [], privateRoots: [],
    };
    const tool = this.forgePrToolService();
    const result = request.operation === "get_commit_checks"
      ? await this.getForgeCiClient().execute(request.operation, tool.resolveRepository(request.args, scope), request.args, signal)
      : await tool.execute(request.operation, request.args, scope, signal);
    return { ...(result as Record<string, unknown>), backend, threadId };
  }

  /** The calling thread's repositories, PRs, branch and directories. */
  private async forgePrToolScope(context: AgentToolCallContext): Promise<ForgePrToolScope> {
    const scope = await this.resolveForgeThreadScope(context.backend, context.threadId);
    return {
      remotes: scope.remotes, attached: scope.attached, branch: scope.branch, directories: scope.directories,
      privateRoots: getDesktopBackendRegistry().getLocalFilePrivateStorageRoots(),
    };
  }

  private knownStackPullRequests(): PrSummary[] {
    return [...this.prStatusRegistry.values()].map(({ pr }) => pr);
  }

  async stackThreadActivity(key: string): Promise<StackThreadActivity> {
    const identity = parseThreadIdentityKey(key);
    if (!identity) return {};
    const registry = getDesktopBackendRegistry();
    if (registry.stackThreadHeld?.(identity)) return { held: true };
    const pending = await this.getOverlayStore().getThreadPrAutoDispatchPending(identity);
    return {
      repair: await registry.stackRepairActive?.(identity),
      pendingRepairPrKey: pending && this.prRepositoryAliases.canonicalizeKey(pending.pending.prKey),
    };
  }

  private prStackDirectories(pr: PrSummary): string[] {
    const key = getPrStatusKey(pr);
    return [...new Set([...this.primaryPrThreadsByKey.get(key) ?? []].flatMap((threadKey) => {
      const target = parseThreadIdentityKey(threadKey);
      return target ? this.prReviewOfferDirectories(target, pr) : [];
    }))];
  }

  private async listScopedStackThreads(source?: StackCheckoutSource): Promise<AppServerThreadSummary[]> {
    const threads = await getDesktopBackendRegistry().listThreads({
      callerReason: "stack-inventory",
      cacheOnlyArchivedMetadata: true,
    });
    // Auto-fix joins live PR attachments below and reads pending repairs per
    // bound layer. Its stack decision consumes no archive-retention fields.
    if (source === "auto-fix") return threads;
    return await hydrateRetainedThreadOverlayData(this.getOverlayStore(), threads);
  }

  private createPrStackScopeReader(
    source: StackCheckoutSource = "review-hold",
    demand: PrMetadataDemand = {},
    observeActivity?: ReviewStackHoldObservation["readActivity"],
  ) {
    const scopes = new Map<string, {
      catalogs: ReturnType<StackReader["preflightCatalogs"]>;
      project: () => ReturnType<StackReader["read"]>;
    }>();
    let listing: Promise<AppServerThreadSummary[]> | undefined;
    let inventory: ReturnType<DesktopAppServerService["readScopedStackInventory"]> | undefined;
    return (directories: readonly string[]) => {
      demand.signal?.throwIfAborted();
      if (!directories.length) return;
      const key = JSON.stringify(directories);
      const existing = scopes.get(key);
      if (existing) return existing;
      const observation = new StackReadObservation(demand, { source });
      let projection: ReturnType<StackReader["read"]> | undefined;
      const project = async () => {
        const threads = await (listing ??= this.listScopedStackThreads(source));
        await observation.revalidateAfterListing();
        return await this.projectScopedStackInventory(
          directories, observation, inventory ??= this.readScopedStackInventory(threads), undefined, observeActivity,
        );
      };
      const scope = {
        catalogs: this.stackReader.preflightCatalogs(directories, observation),
        project: () => projection ??= project(),
      };
      scopes.set(key, scope);
      return scope;
    };
  }

  private async readPrStacks(pr: PrSummary, readScope = this.createPrStackScopeReader()): Promise<readonly StackSummary[]> {
    const repository = `${pr.provider}:${pr.org}/${pr.repo}`.toLowerCase();
    const matches = (stack: StackSummary) => stack.repository === repository
      && stack.layers.some((layer) => layer.pullRequest?.number === pr.number);
    const scope = readScope(this.prStackDirectories(pr));
    if (!scope) return this.publishedStacks.filter(matches);
    const catalogs = await scope.catalogs;
    if (catalogs.some(({ status }) => status === "unavailable")) throw new Error("Stack catalog evidence is unavailable.");
    const tracked = catalogs.some((read) => read.status === "ok" && read.catalog.repository.toLowerCase() === repository
      && read.catalog.stacks.some((stack) => stack.branches.some((layer) =>
        layer.pullRequest?.number === pr.number || layer.branch === pr.headRefName)));
    if (!tracked && ![...this.prStatusRegistry.baseCandidates(pr)].some((lower) => isObservedStackParent(lower, pr))) return [];
    const scoped = await scope.project();
    if (scoped.catalogs.some(({ status }) => status === "unavailable")) throw new Error("Stack catalog evidence is unavailable.");
    return scoped.stacks.filter(matches);
  }

  private async prStackHoldEvidence(
    pr: PrSummary,
    readScope?: ReturnType<DesktopAppServerService["createPrStackScopeReader"]>,
    observation?: ReviewStackHoldObservation,
  ): Promise<{ reason: string; lowerKey?: string } | undefined> {
    try {
      for (const stack of await this.readPrStacks(pr, readScope)) {
        observation?.observeOperation?.(stack.layers.flatMap(({ thread }) => thread ? [thread.key] : []), stack.journalHeld === true);
        const layer = stack.layers.find((entry) => entry.pullRequest?.number === pr.number);
        const block = layer && stackDispatchBlock(layer);
        if (!block) continue;
        if (observation && block.reason === "repair in progress") {
          const lower = stack.layers.find(({ branch }) => branch === block.branch);
          if (lower?.thread) observation.heldBy(lower.thread.key);
        }
        return {
          reason: describeStackAutomationBlock(block),
          ...(layer?.heldBy?.number !== undefined && {
            lowerKey: getPrStatusKey({ provider: pr.provider, org: pr.org, repo: pr.repo, number: layer.heldBy.number }),
          }),
        };
      }
    } catch (error) {
      observation?.unavailable?.();
      appServerLog.debug("could not read stack automation gate", { pr: pr.url, error: String(error) });
      return { reason: "Held while stack settlement is unavailable" };
    }
  }

  private async prStackHold(
    pr: PrSummary,
    readScope?: ReturnType<DesktopAppServerService["createPrStackScopeReader"]>,
    observation?: ReviewStackHoldObservation,
  ): Promise<string | undefined> {
    return (await this.prStackHoldEvidence(pr, readScope, observation))?.reason;
  }

  async automationStackHold(
    review: Pick<ThreadReview, "backend" | "threadId" | "context">,
    observation?: ReviewStackHoldObservation,
  ): Promise<string | undefined> {
    const reviewed = reviewContextPullRequests(review.context);
    const reviewedKeys = new Set(reviewed.map((pr) => this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(pr))));
    const observed = review.context ? undefined : getDesktopBackendRegistry().getCachedThreadSummary(review);
    const branch = review.context?.gitBranch ?? observed?.observedGitBranch ?? observed?.gitBranch;
    if (!reviewedKeys.size && !branch) return;
    const attachment = this.attachedPrsByThreadKey.get(buildThreadIdentityKey(review.backend, review.threadId));
    const pathKey = (value: string) => navigationPathIdentity(value, process.platform === "win32");
    const workspacePaths = new Set<string>();
    if (!reviewedKeys.size && review.context) {
      workspacePaths.add(pathKey(review.context.workspacePath));
      if (review.context.repositoryPath) workspacePaths.add(pathKey(review.context.repositoryPath));
    }
    let threadPaths: string[] | undefined;
    // Share one observation per checkout scope within this admission. The
    // final admission guard creates a fresh reader and rechecks live state.
    const readScope = this.createPrStackScopeReader("auto-fix", {}, observation?.readActivity);
    for (const pr of this.canonicalizePrs(attachment?.prs ?? [])) {
      if (isTerminalPullRequest(pr) || !this.matchesPrimaryRepository(pr, attachment?.primaryRepoKey)) continue;
      if (reviewedKeys.size ? !reviewedKeys.has(getPrStatusKey(pr)) : branch && pr.headRefName !== branch) continue;
      if (workspacePaths.size) {
        const paths = pr.linkedDirectoryPaths?.length ? pr.linkedDirectoryPaths
          : threadPaths ??= resolveThreadPullRequestDirectoryPaths(attachment?.workspace
            ?? getDesktopBackendRegistry().getCachedThreadSummary(review) ?? { linkedDirectories: [] });
        if (!paths.some((value) => workspacePaths.has(pathKey(value)))) continue;
      }
      const hold = await this.prStackHold(pr, readScope, observation);
      if (hold) return hold;
    }
  }

  private async advanceStackFromObservation(pr: PrSummary, stack: StackSummary, next: StackLayer): Promise<void> {
    if (!this.ownerNavigationActive || !this.backgroundPrPollingEnabled || isTerminalPullRequest(pr) || !pr.headSha) return;
    const key = getPrStatusKey(pr);
    if (this.stackPublishActive.has(key)) return;
    // GraphQL can briefly return the old head after a successful leased
    // push. A local needs-push projection alone must not request it again.
    if (this.stackPublishAwaitingObservation.get(key) === pr.headSha) return;
    this.stackPublishAwaitingObservation.delete(key);
    if (next.role === "layer" && next.thread) {
      const actor = parseThreadIdentityKey(next.thread.key);
      if (!actor || !projectAllowsPrWatches(this.threadForgeAutomation(actor))) return;
      const registry = getDesktopBackendRegistry();
      if (registry.isRestartGateClosed?.() || registry.stackThreadActive(actor) || await registry.isThreadLocked(actor)) return;
      const attempt = this.stackPublishAttempts.get(key);
      if (this.stackPublishActive.has(key) || (attempt && "declinedHead" in attempt && attempt.declinedHead === pr.headSha)) return;
      const parent = stack.layers[stack.layers.indexOf(next) - 1]?.pullRequest;
      const parentHead = parent && this.prStatusRegistry.get(getPrStatusKey({
        provider: pr.provider, org: pr.org, repo: pr.repo, number: parent.number,
      }))?.pr.headSha;
      const signature = JSON.stringify([stack.key, next.unsettled, next.localHead, pr.headSha, pr.baseRefName, parent?.lifecycleState, parentHead]);
      if (attempt && "signature" in attempt && attempt.signature === signature && (attempt.retryAfter ?? Infinity) > Date.now()) return;
      const ref = parsePullRequestReferenceUrl(pr.url);
      if (!ref?.kind || this.prHandsOff(actor, pr)) return;
      const controller = new AbortController();
      this.stackPublishActive.set(key, controller);
      this.stackPublishAttempts.set(key, { signature });
      if (this.stackPublishAttempts.size > 1024) this.stackPublishAttempts.delete(this.stackPublishAttempts.keys().next().value!);
      let approvalDelivered = false;
      try {
        const result = await registry.publishStackLayer({
          number: pr.number, expectedHeadSha: pr.headSha,
          repository: { provider: ref.kind, host: ref.provider, owner: ref.org, repo: ref.repo },
        }, { ...actor, transport: "mcp", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]) },
        () => { approvalDelivered = true; });
        if (result && typeof result === "object" && "pushed" in result && result.pushed === true) {
          this.stackPublishAwaitingObservation.set(key, pr.headSha);
          if (this.stackPublishAwaitingObservation.size > 1024) {
            this.stackPublishAwaitingObservation.delete(this.stackPublishAwaitingObservation.keys().next().value!);
          }
        }
      } catch (error) {
        if (error instanceof ForgeReadError && error.code === "declined") {
          this.stackPublishAttempts.set(key, { declinedHead: pr.headSha });
        } else if (!approvalDelivered) {
          this.stackPublishAttempts.set(key, { signature, retryAfter: Date.now() + 30_000 });
        }
        // Once an approval was delivered, keep the attempt recorded until its
        // evidence changes, including when it timed out or the write failed.
        this.prActivity.record({
          category: "repair", source: "Stack publishing", tone: "warning", prKeys: [key], threadKeys: [next.thread.key],
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.stackPublishActive.delete(key);
      }
      return;
    }
  }

  private stackAdvanceCandidates(prs: readonly PrSummary[]): PrSummary[] {
    const parents = prs.filter((pr) => pr.lifecycleState === "merged");
    const candidates = new Map(prs.filter((pr) => !isTerminalPullRequest(pr) && pr.headSha)
      .map((pr) => [getPrStatusKey(pr), pr]));
    if (!parents.length) return [...candidates.values()];
    const repositoryKey = ({ provider, org, repo }: Pick<PrSummary, "provider" | "org" | "repo">) => `${provider}:${org}/${repo}`.toLowerCase();
    const merged = new Set<string>();
    const parentsByBranch = new Map<string, PrSummary[]>();
    for (const parent of parents) {
      const repository = repositoryKey(parent);
      merged.add(`${repository}#${parent.number}`);
      if (parent.headRefName === undefined || parent.mergedAt === undefined
        || (parent.sourceRepository && repositoryKey(parent.sourceRepository) !== repository)) continue;
      const key = `${repository}:${parent.headRefName}`;
      const latest = [...(parentsByBranch.get(key) ?? []), parent].sort((a, b) => b.mergedAt! - a.mergedAt!);
      const first = latest[0]!;
      // Keep one other MR so replayed observations cannot make a PR its own parent.
      const second = latest.find((entry) => entry.number !== first.number);
      parentsByBranch.set(key, second ? [first, second] : [first]);
    }
    const trackedChildren = new Set<string>();
    for (const { repository, layers } of this.publishedStacks) {
      for (let index = 1; index < layers.length; index++) {
        const parent = layers[index - 1]?.pullRequest?.number;
        const child = layers[index]?.pullRequest?.number;
        if (child !== undefined && parent !== undefined && merged.has(`${repository}#${parent}`)) {
          trackedChildren.add(`${repository}#${child}`);
        }
      }
    }
    for (const { pr } of this.prStatusRegistry.values()) {
      const key = getPrStatusKey(pr);
      if (candidates.has(key) || !this.primaryPrThreadsByKey.has(key) || isTerminalPullRequest(pr) || !pr.headSha) continue;
      const repository = repositoryKey(pr);
      const possibleParents = pr.baseRefName === undefined ? undefined : parentsByBranch.get(`${repository}:${pr.baseRefName}`);
      if (trackedChildren.has(`${repository}#${pr.number}`) || possibleParents?.some((parent) => isObservedStackParent(parent, pr))) {
        candidates.set(key, pr);
      }
    }
    return [...candidates.values()];
  }

  private queueStackAdvance(prs: readonly PrSummary[]): void {
    if (!this.ownerNavigationActive || !this.backgroundPrPollingEnabled || !prs.length) return;
    const candidates = this.stackAdvanceCandidates(prs);
    if (!candidates.length) return;
    void this.advanceObservedStacks(candidates).catch((error) => {
      appServerLog.debug("stack publishing evaluation failed", { error: String(error) });
    });
  }

  private async advanceObservedStacks(open: readonly PrSummary[]): Promise<void> {
    const byLayer = new Map(open.map((pr) => [`${pr.provider}:${pr.org}/${pr.repo}#${pr.number}`.toLowerCase(), pr]));
    // Publication requires a checkout with a local stack catalog.
    const observation = new StackReadObservation({}, { source: "publication" });
    const directories = await observation.hints.markerCandidates(open.flatMap((pr) => this.prStackDirectories(pr)));
    if (!directories.length) return;
    const { stacks } = await this.readScopedStacks(directories, undefined, observation, open);
    await Promise.all(stacks.flatMap((stack) => {
      const next = !stack.inferred && nextStackAdvance(stack.layers);
      const pr = next && next.pullRequest && byLayer.get(`${stack.repository}#${next.pullRequest.number}`);
      return pr && next ? [this.advanceStackFromObservation(pr, stack, next)] : [];
    }));
  }

  private async readStackMergeEvidence(thread: PrReviewOfferThread, pr: PrSummary) {
    const ref = parsePullRequestReferenceUrl(pr.url);
    if (!ref) return { blocked: false, lowerKeys: [] };
    if (ref.kind !== "github") {
      const parents = this.knownStackPullRequests().filter((parent) => isObservedStackParent(parent, pr));
      return { blocked: parents.length > 0, lowerKeys: parents.map(getPrStatusKey) };
    }
    const repository = { provider: "github" as const, host: ref.provider, owner: ref.org, repo: ref.repo };
    const preflight = await this.stackReader.preflightCatalogs(
      this.prReviewOfferDirectories(thread, pr), new StackReadObservation({}, { source: "merge-preflight" }),
    );
    const catalogs = preflight.flatMap((catalog) => catalog.status === "ok" ? [catalog.catalog] : []);
    const ci = this.getForgeCiClient();
    const path = `repos/${encodeURIComponent(ref.org)}/${encodeURIComponent(ref.repo)}`;
    const lowerKeys = new Set<string>();
    const request = (params: Parameters<ForgeCiClient["requestGithubForMergeOffer"]>[1]) =>
      ci.requestGithubForMergeOffer(repository, params);
    try {
      const base = await assertGithubStackMergeAllowed(repository, pr.number, catalogs,
        (route) => request({ path: path + route }),
        async (query, variables) => (await request({
          path: "", graphql: true, body: { query, variables },
        }) as { data?: unknown }).data,
        (number) => lowerKeys.add(getPrStatusKey({ provider: pr.provider, org: pr.org, repo: pr.repo, number })),
      );
      const retryOnObservation = (pr.baseRefName !== undefined && base !== pr.baseRefName)
        || preflight.some(({ status }) => status === "unavailable");
      return { blocked: retryOnObservation, lowerKeys: [...lowerKeys], retryOnObservation };
    } catch (error) {
      if (!(error instanceof ForgeReadError) || error.code !== "stack_parent_open") {
        appServerLog.debug("stack merge evidence unavailable", { pr: pr.url, error: String(error) });
        return { blocked: true, lowerKeys: [...lowerKeys], retryOnObservation: true };
      }
      return { blocked: true, lowerKeys: [...lowerKeys] };
    }
  }

  private readScopedStackInventory(
    threads: AppServerThreadSummary[],
    scope?: { backend: string; threadId: string; prs: PrSummary[] },
  ) {
    const attached = getDesktopOverlayStore().readNavigationPullRequests(threads.map((thread) => ({
      backend: thread.source, threadId: thread.id,
    })));
    const rows = threads.map((thread, index) => {
      const attachment = this.attachedPrsByThreadKey.get(buildThreadIdentityKey(thread.source, thread.id));
      const isScope = scope && thread.source === scope.backend && thread.id === scope.threadId;
      return {
        ...thread, linkedDirectories: attachment?.workspace?.linkedDirectories ?? thread.linkedDirectories,
        prs: this.canonicalizePrs(isScope ? scope.prs : attached[index] ?? []),
      };
    });
    return { rows, knownPrs: this.knownStackPullRequests() };
  }

  private async readScopedStacks(
    directories: readonly string[],
    scope?: { backend: string; threadId: string; prs: PrSummary[] },
    observation = new StackReadObservation(),
    publishingPrs?: readonly PrSummary[],
  ) {
    observation.demand.signal?.throwIfAborted();
    if (!directories.length) return { stacks: [], catalogs: [] };
    const threads = await this.listScopedStackThreads();
    await observation.revalidateAfterListing();
    return await this.projectScopedStackInventory(
      directories, observation, this.readScopedStackInventory(threads, scope), publishingPrs,
    );
  }

  private projectScopedStackInventory(
    directories: readonly string[], observation: StackReadObservation,
    inventory: ReturnType<DesktopAppServerService["readScopedStackInventory"]>,
    publishingPrs?: readonly PrSummary[],
    observeActivity?: ReviewStackHoldObservation["readActivity"],
  ) {
    const { rows, knownPrs } = inventory;
    return this.stackReader.read(rows, knownPrs, directories,
      (key) => {
        observeActivity?.(key);
        return this.stackThreadActivity(key);
      }, observation, undefined, publishingPrs);
  }

  private getPullRequestArtifactsService(): PullRequestArtifactsService {
    this.pullRequestArtifactsService ??= new PullRequestArtifactsService({
      isGithubEnabled: () => getDesktopSettingsService().isForgeEnabled("github"),
      isHostAllowed: (host) => getForgeHostRegistry().isTranscriptHostAllowed("github", host),
      getGithubPrToolClient: () => {
        this.githubPrToolClient ??= new GithubPrToolClient({ ci: this.getForgeCiClient() });
        return this.githubPrToolClient;
      },
      defaultMergeMethod: () => getDesktopSettingsService().resolveDefaultMergeMethod(),
    });
    return this.pullRequestArtifactsService;
  }

  async listPullRequestArtifacts(
    request: ListPullRequestArtifactsRequest,
  ): Promise<ListPullRequestArtifactsResponse> {
    return await this.getPullRequestArtifactsService().listPullRequestArtifacts(request);
  }

  async publishPullRequestReviewArtifact(
    request: PublishReviewArtifactRequest,
  ): Promise<PublishReviewArtifactResponse> {
    return await this.getPullRequestArtifactsService().publishPullRequestReviewArtifact(request);
  }

  private forgePrToolService(context?: AgentToolCallContext, handback?: Parameters<OperatorPublication["execute"]>[0]): ForgePrToolService {
    this.githubPrToolClient ??= new GithubPrToolClient({ ci: this.getForgeCiClient() });
    this.gitlabPrToolClient ??= new GitlabPrToolClient({ gitlab: this.getPrFetcher().gitlab });
    return new ForgePrToolService({
      enabled: (provider) => getDesktopSettingsService().isForgeEnabled(provider),
      clients: { github: this.githubPrToolClient, gitlab: this.gitlabPrToolClient },
      prepareCreate: handback ?? (context ? (repository, head) => prepareFactoryLaunchCreate(
        () => getExistingDesktopConfigStore()?.read("factory"),
        { repository, head, backend: context.backend, threadId: context.threadId },
        (project) => this.resolveCanonicalRepositoryKeyForProject(project),
        (projects) => this.readLocalOnlyFactoryItems(projects),
      ) : undefined),
      defaultMergeMethod: () => getDesktopSettingsService().resolveDefaultMergeMethod(),
      assertCanMerge: (repository, number) => {
        const marker = repository.provider === "gitlab" ? "-/merge_requests" : "pull";
        try {
          const overlay = getDesktopOverlayStore();
          assertMergeNotHeld(createThreadDependencyStorage().active(), {
            backend: context?.backend ?? "", threadId: context?.threadId ?? "",
            pullRequest: `https://${repository.host}/${repository.owner}/${repository.repo}/${marker}/${number}`,
          }, (thread) => overlay.readThreadPullRequestUrls(thread));
        } catch (error) {
          throw new ForgeReadError("merge_held", error instanceof Error ? error.message : String(error));
        }
      },
    });
  }

  /**
   * A merge from a thread whose project never merges is refused before any
   * forge call, unless the PR's base, as this owner last read it, is one the
   * project still merges into.
   */
  private assertProjectMerges(
    context: AgentToolCallContext,
    args: ForgePrToolArgs,
    scope: Awaited<ReturnType<DesktopAppServerService["forgePrToolScope"]>>,
  ): void {
    if (!isAppServerBackendKind(context.backend)) return;
    const ref = { backend: context.backend, threadId: context.threadId };
    const project = this.resolveThreadForgeProject(ref);
    if (!project || !projectNeverMerges(project.automation)) return;
    const number = typeof args.number === "number" ? args.number : undefined;
    const refusal = this.projectNeverMergeRefusal(ref, number === undefined ? undefined : {
      number,
      baseRefName: this.forgePrToolBaseRef(args, scope, number),
    });
    if (refusal) throw new ForgeReadError("forbidden", refusal);
  }

  /** The base this owner last read for the PR a merge call names; undefined when unknown. */
  private forgePrToolBaseRef(
    args: ForgePrToolArgs,
    scope: Awaited<ReturnType<DesktopAppServerService["forgePrToolScope"]>>,
    number: number,
  ): string | undefined {
    try {
      const repository = this.forgePrToolService().resolveRepository(args, scope);
      return this.prStatusRegistry.get(getPrStatusKey({
        provider: repository.host, org: repository.owner, repo: repository.repo, number,
      }))?.pr?.baseRefName;
    } catch {
      // The merge itself reports an unresolvable repository; here it is unknown.
      return undefined;
    }
  }

  /**
   * The base branch this owner last read for one of a thread's PRs, named
   * by URL or number; undefined when it has read none.
   */
  readThreadPullRequestBaseRef(
    thread: { backend: AppServerBackendKind; threadId: string },
    pullRequest: string,
  ): string | undefined {
    const attached = this.findPrimaryAttachedPr(thread, pullRequest);
    if (attached) return (this.prStatusRegistry.get(getPrStatusKey(attached))?.pr ?? attached).baseRefName;
    const ref = parsePullRequestReferenceUrl(pullRequest);
    return ref
      ? this.prStatusRegistry.get(getPrStatusKey({ provider: ref.provider, org: ref.org, repo: ref.repo, number: ref.number }))?.pr?.baseRefName
      : undefined;
  }

  private async guardFactoryPrCreation(
    args: ForgePrToolArgs, scope: ForgePrToolScope, context: AgentToolCallContext, offer = false,
  ) {
    const repository = this.forgePrToolService().resolveRepository(args, scope);
    let handoffOrigins = new Map<string, import("@pwragent/shared/contracts/thread-orchestration-tools").ThreadHandoffOrigin>();
    const readItems = async (projects: string[]) => {
      const items = await this.readLocalOnlyFactoryItems(projects);
      const claudeCandidates = items.filter((entry) => entry.backend === "claude" && !entry.peer && !entry.agentRunning);
      if (claudeCandidates.length > 0) {
        const states = await this.getOverlayStore().getThreadOverlayStates({
          backend: "claude",
          threadIds: claudeCandidates.map((entry) => entry.threadId),
        }).catch(() => ({} as Record<string, { handoffOrigin?: import("@pwragent/shared/contracts/thread-orchestration-tools").ThreadHandoffOrigin }>));
        handoffOrigins = new Map();
        for (const candidate of claudeCandidates) {
          const origin = states[candidate.threadId]?.handoffOrigin;
          if (origin) handoffOrigins.set(candidate.threadId, origin);
        }
      }
      return items;
    };
    const isUxChild = (owner: FactoryLocalItem, candidate: FactoryLocalItem): boolean =>
      isIdleSameWorkspaceUxChild({
        owner,
        candidate: {
          backend: candidate.backend,
          threadRef: candidate.threadRef,
          handoffOrigin: candidate.backend === "claude" ? handoffOrigins.get(candidate.threadId) : undefined,
          worktreePath: candidate.worktreePath,
          branch: candidate.branch,
          idle: !candidate.agentRunning,
          hasRun: Boolean(candidate.run?.running),
        },
        knownChildRef: this.factoryLaunchOwner?.uxChildRef?.(owner),
      });
    return await guardFactoryLaunchCreatePullRequest(
      getExistingDesktopConfigStore()?.read("factory"),
      { repository, head: args.head, backend: context.backend, threadId: context.threadId },
      (project) => this.resolveCanonicalRepositoryKeyForProject(project),
      readItems,
      offer && context.turnId
        ? { base: args.base, draft: args.draft === true, uxChildRef: item => this.factoryLaunchOwner?.uxChildRef?.(item), isUxChild }
        : undefined,
    );
  }

  private async operatorFactoryCreate(item: FactoryLocalItem, args: ForgePrToolArgs, context: AgentToolCallContext, preview = false, reconcileOnly = false) {
    const { backend, threadId, projectKey } = item;
    const key = buildThreadIdentityKey(backend, threadId);
    const { turnId, signal } = context;
    const registry = getDesktopBackendRegistry();
    const owner = this.factoryLaunchOwner;
    const project = await this.resolveFactoryProject(projectKey);
    const origin = project?.origin;
    const repository = args.repository;
    const step = item.plan.find(entry => entry.step.kind === "open_pr")?.step;
    const changed = () => new ForgeReadError("cancelled", "PR Late ownership, policy or branch changed. Refresh Factory and request confirmation again.");
    if (!owner || !origin || !repository || !step || !turnId || this.openingFactoryPullRequests.has(key)
      || repository.host !== origin.host || repository.owner.toLowerCase() !== origin.owner.toLowerCase()
      || repository.repo.toLowerCase() !== origin.repo.toLowerCase()) throw changed();
    const directory = path.join(resolveActiveProfileDir(), "state", "factory-launch");
    const store = createFactoryWorkflowRunStorage();
    const initialRun = store.get(backend, threadId);
    if (initialRun?.handback?.state === "publishing") {
      await recoverUnreservedPublishingHandback({ directory, store, run: initialRun, origin, now: Date.now() });
    }
    const initialHandback = activeFactoryHandback(item);
    const releaseInFlight = initialHandback && !preview
      ? acquireHandbackPublishInFlight(backend, threadId)
      : undefined;
    if (initialHandback && !preview && !releaseInFlight) {
      throw new ForgeReadError("cancelled", "Another pull request creation is already running for this handback.");
    }
    try {
      const attemptToken = initialHandback ? randomUUID() : undefined;
      const reservation = {
        kind: "turn" as const, turnId,
        ownsReservation: () => registry.getActiveTurnForThread({ backend, threadId })?.turnId === turnId && !signal?.aborted,
      };
      const scope = await this.forgePrToolScope(context);
      const authorize = async () => {
        const current = await this.guardFactoryPrCreation(args, scope, context, true);
        if (!current || handbackIdentity(item) !== handbackIdentity(current)) throw changed();
        const setup = await owner.readSetup(projectKey);
        if (setup.automation.paused) throw new ForgeReadError("forbidden", "Automation is paused. Check the project grant in Factory.");
        if (!["semi_auto", "enforce"].includes(setup.effectiveMode)) {
          throw new ForgeReadError("forbidden", "Factory policy is " + setup.effectiveMode + ". Check project grants in Factory.");
        }
        if (setup.openPrAuthority === "auto_draft" && !args.draft) {
          throw new ForgeReadError("invalid_arguments", "This project opens draft PRs. Call create_pull_request with draft: true.");
        }
        if (!setup.ownership.complete || !setup.tracked || !setup.eligibleThreadRefs.includes(item.threadRef)) throw changed();
        const currentHandback = activeFactoryHandback(current);
        if (initialHandback) {
          const config = getExistingDesktopConfigStore()?.read("factory");
          const enrolled = isThreadEnrolledInPrLate(projectKey, config, item.threadRef);
          const enrollment = factoryHandbackEnrollmentDigest(projectKey, config, item.threadRef);
          const mismatch = !currentHandback || currentHandback.id !== initialHandback.id
            ? "the handback changed"
            : factoryHandbackMismatchReason(currentHandback, {
              projectKey: current.ownerProjectKey ?? current.projectKey,
              worktreePath: current.worktreePath,
              branch: current.branch,
              detached: current.detached,
              headOid: current.headOid,
              baseBranch: current.baseBranch,
              policyKey: current.policyKey,
              enrolled,
              enrollment,
              requireCheckout: true,
            });
          if (mismatch) {
            const liveRun = store.get(backend, threadId);
            if (liveRun?.handback?.id === initialHandback.id && liveRun.handback.state === "active") {
              endFactoryPublicationHandback(store, liveRun, mismatch, Date.now());
            }
            throw new ForgeReadError(
              "forbidden",
              `The handback for ${initialHandback.headOid.slice(0, 10)} ended because ${mismatch}. PR Late owns publication again. Check Factory.`,
            );
          }
        }
        await this.confirmFactoryLaunch(
          current,
          { step, resume: false, reconcileOnly: false, gate: false, operator: true },
          reservation,
          initialHandback?.id,
        );
        const checkForge = await registry.prepareOperatorPullRequestPolicy(threadId, repository, backend);
        return () => {
          checkForge();
          if (!getDesktopSettingsService().isForgeEnabled("github") || !this.factoryLaunchReady(current, setup, reservation)) {
            throw changed();
          }
          const liveRun = store.get(backend, threadId);
          const liveRunning = liveRun?.running;
          if (initialHandback) {
            const liveHandback = liveRun?.handback;
            if (!liveHandback || liveHandback.id !== initialHandback.id
              || (liveHandback.state !== "active" && liveHandback.state !== "publishing")) {
              throw changed();
            }
            const heldOk = !liveRunning || Boolean(
              initialHandback.heldClaim
              && liveRunning.uxHold
              && !liveRunning.quotaHold
              && !liveRunning.manualActionId
              && liveRunning.stepId === initialHandback.heldClaim.stepId
              && liveRunning.claim?.claimId === initialHandback.heldClaim.claimId,
            );
            if (!heldOk) throw changed();
          } else if (liveRunning) {
            throw changed();
          }
        };
      };
      const ports = this.factoryLaunchPublicationPorts();
      return await publishOperatorPullRequest({
        item, directory,
        draft: args.draft === true, origin, git: defaultThreadGitRunner, request: ports.requestGithub, authorize,
        execute: prepare => this.forgePrToolService(context, prepare).execute("create_pull_request", args, scope, signal),
        attach: async url => {
          const result = await registry.attachThreadPullRequest({ backend, threadId, url });
          if (!result || typeof result !== "object" || !("ok" in result) || !result.ok) {
            throw new ForgeReadError("cancelled", "The PR exists. Refresh Factory and attach " + url + " to this thread.");
          }
        },
        ...(initialHandback && attemptToken ? {
          beforeReserve: () => {
            const moved = transitionHandbackToPublishing(store, backend, threadId, initialHandback.id, Date.now(), attemptToken);
            if (!moved) {
              throw new ForgeReadError("cancelled", "Publication handback changed or another create is already running.");
            }
          },
          onUnsent: () => {
            revertHandbackToActive(store, backend, threadId, initialHandback.id, Date.now(), attemptToken);
          },
          onDelivered: (prNumber, prUrl) => {
            completeHandbackPublished(store, backend, threadId, initialHandback.id, prNumber, prUrl, Date.now());
          },
        } : {}),
      }, preview, reconcileOnly);
    } finally {
      releaseInFlight?.();
    }
  }

  /** The repository and settled arguments of a call, so an approval prompt names them and a bad call fails first. */
  async prepareForgePrToolForAgent(operation: ForgePrToolOperation, args: ForgePrToolArgs, context: AgentToolCallContext): Promise<ForgePrToolPreflightResult> {
    const scope = await this.forgePrToolScope(context);
    if (operation === "create_pull_request") {
      const item = await this.guardFactoryPrCreation(args, scope, context, true);
      if (item) {
        const settled = { ...args, base: item.baseBranch, head: item.branch };
        const prepared = await this.forgePrToolService().prepare(operation, settled, scope, context.signal);
        const request = { ...settled, repository: prepared.repository };
        const preview = await this.operatorFactoryCreate(item, request, context, true);
        const reconcile = "reconcile" in preview && preview.reconcile;
        const hasReceipt = Boolean(activeFactoryHandback(item));
        const message = reconcile
          ? "Attach the existing PR for " + item.branch + " at " + item.headOid + "? No new PR will be created."
          : handbackMessage(item, args.draft === true);
        return { ...prepared, args: settled, factoryHandback: {
          message,
          ...(hasReceipt ? { requireApproval: false } : {}),
          run: () => this.operatorFactoryCreate(item, request, context, false, reconcile),
        } };
      }
    }
    if (operation === "publish_stack_layer") {
      const prepared = await this.forgePrToolService().prepare(operation, args, scope, context.signal);
      const { repository } = prepared;
      const pr = this.stackPublishAttachment(args, scope, repository);
      if (repository.provider === "gitlab") {
        const gitlab = this.gitLabStackPublisher(repository, context);
        const current = await gitlab.read(pr.number);
        if (current.state !== "open" || current.branch !== pr.headRefName
          || (args.expectedHeadSha && current.head !== args.expectedHeadSha)) {
          throw new ForgeReadError("stale_plan", "The open GitLab MR head changed. Read it again before publishing.");
        }
        const link = args.parentNumber === undefined ? undefined : await gitlab.readLink(current, args.parentNumber);
        await this.stackOperations.verifyPublishHead({ repository, directories: scope.directories,
          automated: !context.turnId, signal: context.signal }, current.branch, current.head, link);
        return { ...prepared, args: { ...prepared.args, expectedHeadSha: current.head, ...(link && { stackLink: link }) } };
      }
      if (args.parentNumber !== undefined) throw new ForgeReadError("unsupported_provider", "Use parentNumber to link GitLab merge requests.");
      const head = args.expectedHeadSha ?? await readGithubStackPublishHead(repository, pr.number,
        (...params) => this.getForgeCiClient().requestGithub(...params), context.signal);
      if (pr.headRefName) {
        await this.stackOperations.verifyPublishHead({ repository, directories: scope.directories,
          automated: !context.turnId, signal: context.signal }, pr.headRefName, head);
      }
      return { ...prepared, args: { ...prepared.args, expectedHeadSha: head } };
    }
    if (operation !== "merge_pull_request") {
      return await this.forgePrToolService().prepare(operation, args, scope, context.signal);
    }
    this.assertProjectMerges(context, args, scope);
    // A merge reads and keeps the project's merge-method pick, the one a
    // to-do merge card for this project would use.
    const preference = await readProjectMergeMethodPreference(getDesktopBackendRegistry(), context);
    const prepared = await this.forgePrToolService().prepare(operation, args, scope, context.signal, {
      rememberedMergeMethod: preference.remembered,
    });
    if (!prepared.mergeMethods || !preference.remember) return prepared;
    return { ...prepared, mergeMethods: { ...prepared.mergeMethods, remember: preference.remember } };
  }

  private stackPublishAttachment(args: ForgePrToolArgs, scope: Awaited<ReturnType<DesktopAppServerService["forgePrToolScope"]>>, repository: ForgeRepository) {
    const pr = this.canonicalizePrs(scope.attached).find((entry) =>
      entry.number === args.number && !isTerminalPullRequest(entry)
      && `${entry.provider}:${entry.org}/${entry.repo}`.toLowerCase() === stackRepositoryKey(repository));
    if (!pr) throw new ForgeReadError("not_found", "Select a live PR attached to this layer thread.");
    return pr;
  }

  private gitLabStackPublisher(repository: ForgeRepository, context: AgentToolCallContext) {
    return new GitLabStackPublisher(repository, this.getPrFetcher().gitlab, context.signal, (mr) => {
      const project = this.threadForgeAutomation(context);
      if (findHandsOffMatch(project, { org: repository.owner, repo: repository.repo, labels: mr.labels })) {
        throw new ForgeReadError("forbidden", `Merge request !${mr.number} is hands-off in this project's Forge Automation settings.`);
      }
    });
  }

  private stackPublishTarget(repository: ForgeRepository, context: AgentToolCallContext, link?: ForgePrToolArgs["stackLink"]): ReadStackPublishTarget {
    if (repository.provider === "gitlab") return this.gitLabStackPublisher(repository, context).target(link);
    return (stack, index, number, observedParent, expectedHead) => readGithubStackPublishTarget(repository, stack, index, number,
      (...params) => this.getForgeCiClient().requestGithub(...params), context.signal, observedParent, expectedHead);
  }

  private async publishStackLayer(args: ForgePrToolArgs, context: AgentToolCallContext,
    scope: Awaited<ReturnType<DesktopAppServerService["forgePrToolScope"]>>) {
    const repository = this.forgePrToolService().resolveRepository(args, scope);
    const pr = this.stackPublishAttachment(args, scope, repository);
    if (!args.expectedHeadSha) throw new ForgeReadError("invalid_arguments", "Stack publishing requires a verified PR head.");
    const link = args.parentNumber !== undefined && args.stackLink && repository.provider === "gitlab"
      ? { ...args.stackLink, parentNumber: args.parentNumber } : undefined;
    if (args.parentNumber !== undefined && (!link || !context.turnId || link.childBranch !== pr.headRefName)) {
      throw new ForgeReadError("stale_plan", "Stacking an existing GitLab MR requires a verified upper branch and lower MR in this turn.");
    }
    const readGate = async () => {
      const live = this.prStatusRegistry.get(getPrStatusKey(pr))?.pr ?? pr;
      if (isTerminalPullRequest(live)) throw new ForgeReadError("stale_plan", "The PR closed before publishing.");
      if (this.prHandsOff(context, live)) throw new ForgeReadError("forbidden", "This layer is hands-off in the project's Forge Automation settings.");
      if (!context.turnId && (!this.ownerNavigationActive || !projectAllowsPrWatches(this.threadForgeAutomation(context)))) {
        throw new ForgeReadError("tools_disabled", "Project automation is paused.");
      }
      if (link) {
        if (live.headRefName !== link.childBranch) throw new ForgeReadError("stale_plan", "The GitLab MR changed its source branch.");
        return undefined;
      }
      const stacks = (await this.readPrStacks(live, this.createPrStackScopeReader("publish-action", {
        signal: context.signal,
        priority: () => context.turnId ? PR_METADATA_PRIORITY.selected : PR_METADATA_PRIORITY.background,
      }))).filter((stack) => !stack.inferred);
      const stack = stacks.length === 1 ? stacks[0] : undefined;
      const layer = stack?.layers.find((entry) => entry.pullRequest?.number === pr.number);
      if (!stack || !layer || layer.role !== "layer" || layer.thread?.key !== buildThreadIdentityKey(context.backend, context.threadId)) {
        throw new ForgeReadError("ambiguous_layer", "The PR needs one tracked stack and one local layer owner.");
      }
      if (layer.heldBy) throw new ForgeReadError("stack_parent_open", describeStackAutomationBlock(layer.heldBy));
      if (layer.health === "drift" || layer.health === "remote_ahead") {
        throw new ForgeReadError("stale_plan", "The PR base or remote branch changed.");
      }
      return { stack, layer };
    };
    return await this.stackOperations.publish({
      actor: { backend: context.backend, threadId: context.threadId }, number: pr.number, repository, directories: scope.directories,
      expectedHead: args.expectedHeadSha, signal: context.signal, automated: !context.turnId,
      readGate, link, readTarget: this.stackPublishTarget(repository, context, link),
    }, getDesktopBackendRegistry());
  }

  /** Pull request and issue tools act only in the calling thread's own repositories. */
  async runForgePrToolForAgent(operation: ForgePrToolOperation, args: ForgePrToolArgs, context: AgentToolCallContext): Promise<unknown> {
    const scope = await this.forgePrToolScope(context);
    if (operation === "create_pull_request") await this.guardFactoryPrCreation(args, scope, context);
    if (operation === "merge_pull_request") this.assertProjectMerges(context, args, scope);
    const stackDemand = { signal: context.signal, priority: () => PR_METADATA_PRIORITY.selected };
    if (operation === "publish_stack_layer") return await this.publishStackLayer(args, context, scope);
    if (operation === "plan_stack_operation" || operation === "apply_stack_operation" || operation === "manage_stack_operation") {
      if (!isAppServerBackendKind(context.backend)) throw new ForgeReadError("invalid_arguments", "Unknown PwrAgent backend.");
      const repository = this.forgePrToolService().resolveRepository(args, scope);
      const actor = { backend: context.backend, threadId: context.threadId };
      try {
        return await this.stackOperations.call(operation, args, actor, {
          directories: scope.directories, repository: stackRepositoryKey(repository), branch: scope.branch,
          ...(args.operation === "sync" ? {
            sync: { repository, readTarget: this.stackPublishTarget(repository, context) },
          } : {}),
          infer: async () => (await this.readScopedStacks(
            scope.directories, { ...actor, prs: this.canonicalizePrs(scope.attached) },
            new StackReadObservation(stackDemand, { source: "selected-stack" }),
          )).stacks,
        }, getDesktopBackendRegistry());
      } catch (error) {
        if (error instanceof StackOperationError) throw new ForgeReadError(error.code, error.message);
        throw error;
      }
    }
    if (operation === "list_stacks") {
      const repository = args.repository && this.forgePrToolService().resolveRepository(args, scope);
      const { stacks, catalogs } = await this.readScopedStacks(scope.directories, {
        backend: context.backend, threadId: context.threadId, prs: this.canonicalizePrs(scope.attached),
      }, new StackReadObservation(stackDemand, { source: "selected-stack" }));
      return {
        stacks: repository ? stacks.filter((stack) => stack.repository === stackRepositoryKey(repository)) : stacks,
        catalogIssues: catalogs.flatMap((catalog) => ["ok", "missing"].includes(catalog.status) ? [] : [catalog]),
        backend: context.backend, threadId: context.threadId,
      };
    }
    const result = await this.forgePrToolService(context).execute(operation, args, scope, context.signal);
    if (operation === "rerun_failed_ci_jobs") {
      // The re-run already happened; failing to remember it must not fail the call.
      await this.recordCiRerun(result, context).catch((error: unknown) => {
        appServerLog.warn("failed to record a CI re-run", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return { ...(result as Record<string, unknown>), backend: context.backend, threadId: context.threadId };
  }

  /**
   * A re-run keeps the head, so the cached failure it replaces still looks
   * current. Record it for the calling thread's open PRs at that head, then
   * refresh those PRs once through the shared poll budget.
   */
  private async recordCiRerun(result: unknown, context: AgentToolCallContext): Promise<void> {
    const rerun = result as {
      requested?: unknown;
      runId?: unknown;
      runAttempt?: unknown;
      headSha?: unknown;
      repository?: { host?: unknown; owner?: unknown; repo?: unknown };
    } | undefined;
    if (rerun?.requested !== true || typeof rerun.runId !== "number") return;
    const repository = rerun.repository;
    const fold = (value: unknown) => typeof value === "string" ? value.toLowerCase() : undefined;
    const headSha = typeof rerun.headSha === "string" && rerun.headSha.trim()
      ? rerun.headSha.trim()
      : undefined;
    const requestedAt = Date.now();
    // Read the overlay, as the watch tool does: a thread no navigation
    // refresh has listed yet has no in-memory attachment.
    const { prs: attachedPrs } = await this.readPrimaryAttachedPrs({
      backend: context.backend,
      threadId: context.threadId,
    });
    const prKeys = new Set<string>();
    for (const attached of attachedPrs) {
      const prKey = getPrStatusKey(attached);
      const pr = this.prStatusRegistry.get(prKey)?.pr ?? attached;
      if (isTerminalPullRequest(pr)) continue;
      const prRepository = repositoryFromPr(pr.url);
      if (
        !prRepository
        || fold(prRepository.host) !== fold(repository?.host)
        || fold(prRepository.owner) !== fold(repository?.owner)
        || fold(prRepository.repo) !== fold(repository?.repo)
      ) {
        continue;
      }
      if (headSha && pr.headSha && pr.headSha.trim() !== headSha) continue;
      prKeys.add(prKey);
    }
    for (const [prKey, entry] of this.ciRerunsByPrKey) {
      if (requestedAt - entry.requestedAt > RERUN_RECORD_MAX_AGE_MS) this.ciRerunsByPrKey.delete(prKey);
    }
    for (const prKey of prKeys) {
      this.ciRerunsByPrKey.set(prKey, {
        ...(headSha ? { headSha } : {}),
        runId: rerun.runId,
        ...(typeof rerun.runAttempt === "number" ? { runAttempt: rerun.runAttempt } : {}),
        requestedAt,
      });
    }
    this.requestPriorityPrRefresh(prKeys);
  }

  /** Poll these PRs on the next pass whatever their cadence, within the shared token budget. */
  private requestPriorityPrRefresh(prKeys: ReadonlySet<string>): void {
    const scheduler = this.prPollingScheduler;
    if (!scheduler || prKeys.size === 0 || !this.backgroundPrPollingEnabled) return;
    const targets = this.collectPrPollTargets()
      .filter((target) => prKeys.has(target.prKey))
      .map(({ fetchedAt: _fetchedAt, ...target }) => target);
    if (targets.length === 0) return;
    for (const target of targets) scheduler.forgetTarget(target.prKey);
    void scheduler.tick(() => targets);
  }

  async readForgeForTool(operation: ForgeReadOperation, args: ForgeReadArgs, context: AgentToolCallContext): Promise<unknown> {
    const { backend, thread, overlay, directories, remotes, attached } = await this.resolveForgeThreadScope(args.backend ?? context.backend, args.threadId ?? context.threadId);
    const threadId = thread.id;
    // Snapshot reads must not call rememberPrStatuses: it publishes transitions.
    const observations = new Map<string, { pr: PrSummary; fetchedAt: number }>();
    // Only a cached status lookup consumes observations. A single commit
    // check goes straight to the selected provider even without refresh.
    if (operation === "get_forge_status" && !args.refresh) {
      const persisted = this.prStatusRegistryLoaded ? [] : Object.values(await this.getOverlayStore().readPrStatusCache());
      for (const entry of [...attached.map((pr) => ({ pr, fetchedAt: overlay?.prsFetchedAt ?? 0 })), ...persisted, ...this.prStatusRegistry.values()]) {
        const key = getPrStatusKey(entry.pr);
        if (!observations.has(key) || observations.get(key)!.fetchedAt < entry.fetchedAt) observations.set(key, { pr: entry.pr, fetchedAt: entry.fetchedAt });
      }
    }
    const enabled = (provider: "github" | "gitlab") => getDesktopSettingsService().isForgeEnabled(provider);
    const service = new ForgeReadService({
      enabled, ci: this.getForgeCiClient(),
      refresh: async (request, repositories) => {
        context.signal?.throwIfAborted();
        const urls = request.url ? [request.url] : attached.filter((pr) => {
          const r = repositoryFromPr(pr.url);
          return r && repositories.some((selected) => selected.provider === r.provider && selected.host === r.host && selected.owner === r.owner && selected.repo === r.repo)
            && (!request.branch || pr.headRefName === request.branch);
        }).map((pr) => pr.url);
        if (urls.length > 20) throw new ForgeReadError("scope_too_large", "Select a PR/MR URL or branch to refresh at most 20 requests.");
        const fetcher = this.getPrFetcher();
        const availability = await fetcher.getProviderAvailability(directories, urls);
        if (repositories.some((r) => !availability.some((a) => a.provider === r.host && a.available))) throw new ForgeReadError("unavailable", "A selected forge provider is unavailable. Check its CLI installation and host login in Settings → Git.");
        let failed = false;
        const results: PrSummary[] = [];
        if (urls.length) {
          for (const url of urls) {
            context.signal?.throwIfAborted();
            const parsedRef = parsePrRefFromUrl(url);
            const parsedRepo = parsedRef ? undefined : repositoryFromPr(url);
            const bucketKey = parsedRef
              ? forgeHostBucketKey(parsedRef.kind, parsedRef.host)
              : parsedRepo
                ? forgeHostBucketKey(parsedRepo.provider, parsedRepo.host)
                : undefined;
            if (!this.takePrPollingToken("Agent explicit forge refresh", [], [], 0, bucketKey)) throw new ForgeReadError("rate_limited", "The shared PR refresh budget is exhausted.");
            const pr = await fetcher.fetchPullRequestByUrl({ cwd: directories[0] ?? os.homedir(), url, onProviderFailure: () => { failed = true; } });
            this.learnPullRequestRepository(url, pr);
            if (!pr) failed = true;
            else results.push(pr);
          }
        } else {
          const branchBucketKeys = [...new Set(repositories.map((r) => forgeHostBucketKey(r.provider, r.host)))];
          for (const cwd of directories) {
            context.signal?.throwIfAborted();
            for (const bucketKey of branchBucketKeys.length ? branchBucketKeys : [undefined]) {
              if (!this.takePrPollingToken("Agent branch forge refresh", [], [], 0, bucketKey)) throw new ForgeReadError("rate_limited", "The shared PR refresh budget is exhausted.");
            }
            results.push(...await fetcher.fetchAllPullRequestsForBranch({ allowPrimed: false, providers: [...new Set(repositories.map((r) => r.provider))], cwd, branch: request.branch ?? thread.observedGitBranch ?? thread.gitBranch ?? "HEAD", onProviderFailure: () => { failed = true; } }));
          }
        }
        if (failed) throw new ForgeReadError("provider_error", "PR/MR refresh failed or was unavailable. Check the host's CLI login, read permissions and provider settings. Cached observations were not changed.");
        return results;
      },
    });
    const result = await service.execute(operation, args, {
      remotes,
      attached,
      observations: [...observations.values()],
      branch: thread.observedGitBranch ?? thread.gitBranch,
      artifactDirectory: threadArtifactDirectory({ backend, threadId }),
    }, context.signal);
    const snapshots = operation === "get_forge_status"
      ? (result as { observations: Array<{ pr: PrSummary }> }).observations.map(({ pr }) => pr)
      : undefined;
    const prAutomation = await this.getThreadPullRequestAutomationStatus(
      { backend, threadId }, { backend: context.backend, threadId: context.threadId }, "selected-stack", snapshots,
    );
    return { ...(result as Record<string, unknown>), backend, threadId, prAutomation };
  }

  async checkThreadPullRequestStatusForTool(
    args: CheckThreadPullRequestStatusToolArgs,
    context?: PwrAgentThreadInspectionContext,
  ): Promise<PwrAgentThreadInspectionResponse> {
    if (!args.backend || !isAppServerBackendKind(args.backend)) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "backend must be a known PwrAgent backend.",
        },
      };
    }
    const threadId = args.threadId?.trim();
    if (!threadId) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "threadId is required.",
        },
      };
    }

    const thread = await this.findForgeToolThread(args.backend, threadId);
    if (!thread) {
      return {
        ok: false,
        error: {
          code: "not_found",
          message: `Thread ${args.backend}:${threadId} was not found.`,
        },
      };
    }

    const overlay = await this.getOverlayStore().getThreadOverlayState({
      backend: args.backend,
      threadId,
    });
    const branch = args.branch?.trim()
      || thread.observedGitBranch?.trim()
      || thread.gitBranch?.trim()
      || "HEAD";
    const directoryPaths = normalizePrLookupDirectoryPaths(
      args.directoryPaths?.length
        ? args.directoryPaths
        : resolveThreadPullRequestDirectoryPaths({
            linkedDirectories: [
              ...(thread.linkedDirectories ?? []),
              ...(overlay?.extraLinkedDirectories ?? []),
            ],
          }),
    );
    const lookupDirectoryPaths = directoryPaths.length > 0
      ? directoryPaths
      : (overlay?.prs?.length ? [os.homedir()] : []);
    const requestedAt = Date.now();
    const response = await this.refreshThreadPullRequests({
      backend: args.backend,
      threadId,
      provider: args.provider,
      trigger: "user",
      branch,
      directoryPaths: lookupDirectoryPaths,
      includeStatusFreshness: true,
    });
    const prAutomation = await this.getThreadPullRequestAutomationStatus(
      {
        backend: args.backend,
        threadId,
      },
      context,
      "selected-stack",
      response.prs,
    );

    return {
      ok: true,
      data: {
        pullRequestStatus: {
          ...response,
          requestedAt,
          branch,
          directoryPaths: lookupDirectoryPaths,
          prAutomation,
        },
      },
    };
  }

  async watchThreadPullRequestForTool(
    args: WatchThreadPullRequestToolArgs,
    provenance?: import("@pwragent/shared/messaging-causal-context").CausalMessagingContext,
  ): Promise<PwrAgentThreadInspectionResponse> {
    const action = args.action ?? "watch";
    if (action === "list" || action === "cancel") {
      return await this.listOrCancelThreadPrWatchesForTool({ ...args, action });
    }
    if (action !== "watch") {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "action must be watch, list, or cancel.",
        },
      };
    }
    const armed = await this.armThreadPrWatch({ ...args, createdBy: "agent" }, provenance);
    return armed.ok
      ? { ok: true, data: { pullRequestWatch: armed.result } }
      : { ok: false, error: armed.error };
  }

  /** The agent's own list and cancel, scoped to one thread's waiting watches. */
  private async listOrCancelThreadPrWatchesForTool(
    args: WatchThreadPullRequestToolArgs & { action: "list" | "cancel" },
  ): Promise<PwrAgentThreadInspectionResponse> {
    const invalid = (message: string): PwrAgentThreadInspectionResponse => ({
      ok: false,
      error: { code: "invalid_arguments", message },
    });
    if (!args.backend || !isAppServerBackendKind(args.backend)) {
      return invalid("backend must be a known PwrAgent backend.");
    }
    const threadId = args.threadId?.trim();
    if (!threadId) return invalid("threadId is required.");
    const backend = args.backend;
    const store = this.getOverlayStore();
    const waiting = await store.listActiveThreadPrStatusWatches({ backend, threadId });
    const respond = (result: ThreadPullRequestWatchListResult): PwrAgentThreadInspectionResponse => ({
      ok: true,
      data: { pullRequestWatches: result },
    });
    if (args.action === "list") {
      const trimmedUrl = args.url?.trim();
      const parsedUrl = trimmedUrl ? parsePullRequestReferenceUrl(trimmedUrl) : undefined;
      if (trimmedUrl && !parsedUrl) {
        return invalid("url must look like a GitHub/GHE /pull/<number> URL or a GitLab /merge_requests/<number> URL.");
      }
      const requestedNumber = args.number === undefined
        ? undefined
        : (Number.isInteger(args.number) && args.number > 0 ? args.number : null);
      if (requestedNumber === null) {
        return invalid("number must be a positive integer.");
      }
      if (parsedUrl && requestedNumber !== undefined && parsedUrl.number !== requestedNumber) {
        return invalid("url and number refer to different pull requests.");
      }
      const requestedUrl = normalizePrWatchUrl(
        trimmedUrl && this.prRepositoryAliases.canonicalizeUrl(trimmedUrl),
      );
      const watches = waiting.filter((watch) => {
        if (requestedUrl) {
          const watchUrl = normalizePrWatchUrl(this.prRepositoryAliases.canonicalizeUrl(watch.prUrl));
          if (watchUrl !== requestedUrl) return false;
        }
        if (requestedNumber !== undefined && watch.prNumber !== requestedNumber) return false;
        return true;
      });
      return respond({ action: "list", watches, message: describePrWatchList(watches) });
    }
    const watchId = args.watchId?.trim();
    if (!watchId) {
      return invalid("watchId is required to cancel. Call with action list to find it.");
    }
    const target = waiting.find((watch) => watch.watchId === watchId);
    const cancelled = target
      ? await store.cancelThreadPrStatusWatch({
          backend,
          threadId,
          watchId,
          now: Date.now(),
          endedReason: "cancelled_by_agent",
        })
      : undefined;
    if (!target || !cancelled) {
      return {
        ok: false,
        error: {
          code: "not_found",
          message: target
            ? "That watch is waking the thread now, so it can no longer be cancelled."
            : "No waiting watch on this thread has that watchId. Call with action list to see them.",
        },
      };
    }
    await this.publishPrWatchesUpdated([cancelled]);
    const watches = waiting.filter((watch) => watch.watchId !== watchId);
    return respond({
      action: "cancel",
      watches,
      cancelled: target,
      message: describePrWatchCancel(target, watches),
    });
  }

  private async withThreadPrWatchAutoAttachLock<T>(
    threadKey: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const previous = this.prWatchAutoAttachLocks.get(threadKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.prWatchAutoAttachLocks.set(threadKey, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.prWatchAutoAttachLocks.get(threadKey) === tail) {
        this.prWatchAutoAttachLocks.delete(threadKey);
      }
    }
  }

  /**
   * Arms the watches `watch_thread_pull_request` and the operator's Watch CI
   * create. Both run this, so a watch means the same thing whoever asked.
   */
  private async armThreadPrWatch(
    args: WatchThreadPullRequestToolArgs & { createdBy: "agent" | "operator" },
    provenance?: import("@pwragent/shared/messaging-causal-context").CausalMessagingContext,
  ): Promise<
    | { ok: true; result: WatchThreadPullRequestResult }
    | {
        ok: false;
        error: {
          code: "invalid_arguments" | "not_found" | "forbidden" | typeof PROJECT_PAUSED_ERROR_CODE;
          message: string;
        };
      }
  > {
    if (!args.backend || !isAppServerBackendKind(args.backend)) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "backend must be a known PwrAgent backend.",
        },
      };
    }
    const threadId = args.threadId?.trim();
    if (!threadId) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "threadId is required.",
        },
      };
    }
    if (!this.backgroundPrPollingEnabled) {
      return {
        ok: false,
        error: {
          code: "forbidden",
          message:
            "Background pull request polling is off. Enable it before asking PwrAgent to watch a PR.",
        },
      };
    }
    const project = this.resolveThreadForgeProject({ backend: args.backend, threadId });
    if (project && !projectAllowsPrWatches(project.automation)) {
      const pullRequest = args.url?.trim().match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1]
        ?? (Number.isInteger(args.number) && (args.number ?? 0) > 0 ? String(args.number) : undefined);
      return {
        ok: false,
        error: {
          code: project.automation.paused ? PROJECT_PAUSED_ERROR_CODE : "forbidden",
          message: buildProjectPrWatchRefusal({
            projectLabel: project.label,
            ...(pullRequest ? { pullRequest: `PR #${pullRequest}` } : {}),
            paused: project.automation.paused,
          }),
        },
      };
    }
    const requestedEvents = normalizePrStatusWatchEvents(args.notifyOn);
    if (!requestedEvents) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "notifyOn must contain one or more of success, failure, merged, and closed.",
        },
      };
    }

    const trimmedUrl = args.url?.trim();
    const parsedUrl = trimmedUrl ? parsePullRequestReferenceUrl(trimmedUrl) : undefined;
    if (trimmedUrl && !parsedUrl) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message:
            "url must look like a GitHub/GHE /pull/<number> URL or a GitLab /merge_requests/<number> URL.",
        },
      };
    }
    const requestedNumber = args.number === undefined
      ? undefined
      : (Number.isInteger(args.number) && args.number > 0 ? args.number : null);
    if (requestedNumber === null) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "number must be a positive integer.",
        },
      };
    }
    if (parsedUrl && requestedNumber !== undefined && parsedUrl.number !== requestedNumber) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "url and number refer to different pull requests.",
        },
      };
    }

    let { overlay, prs: attachedPrs, primaryRepoKey } = await this.readPrimaryAttachedPrs({
      backend: args.backend,
      threadId,
    });
    const matchesUrl = (url: string | undefined) => {
      const requested = normalizePrWatchUrl(url);
      return requested
        ? attachedPrs.filter((pr) => normalizePrWatchUrl(pr.url) === requested)
        : attachedPrs;
    };
    const requestedUrl = normalizePrWatchUrl(trimmedUrl);
    let matches = requestedUrl
      ? matchesUrl(trimmedUrl && this.prRepositoryAliases.canonicalizeUrl(trimmedUrl))
      : requestedNumber !== undefined
        ? attachedPrs.filter((pr) => pr.number === requestedNumber)
        : attachedPrs;
    let autoAttached: WatchThreadPullRequestAutoAttached | undefined;
    let repoMismatchMessage: string | undefined;

    if ((requestedUrl || requestedNumber !== undefined) && matches.length === 0) {
      // Resolve the primary checkout even when the thread has zero attached
      // PRs yet (`readPrimaryAttachedPrs` short-circuits when `overlay.prs` is empty).
      let primaryWorkspaceCwd = attachedPrs[0]?.linkedDirectoryPaths?.[0];
      if (!primaryRepoKey || !primaryWorkspaceCwd) {
        const primary = await this.resolveUncachedPrimaryRepository(
          { backend: args.backend, threadId },
          { priority: () => PR_METADATA_PRIORITY.selected },
          overlay,
          true,
        );
        primaryRepoKey = primaryRepoKey ?? primary?.key;
        const primaryDir = primary?.workspace.linkedDirectories[0];
        primaryWorkspaceCwd = primaryWorkspaceCwd
          ?? primaryDir?.worktreePath?.trim()
          ?? primaryDir?.path.trim();
      }
      const canonicalPrimaryKey = this.canonicalPrimaryRepoKey(primaryRepoKey) ?? primaryRepoKey;
      const primaryRepoRef = parseRepositoryKey(canonicalPrimaryKey);
      const canonicalHost = (provider: string) => {
        const normalized = provider.trim().toLowerCase();
        return normalized === "github" ? "github.com" : normalized;
      };
      let candidateUrl = trimmedUrl;
      let skipForgeFetch = false;
      if (!candidateUrl && requestedNumber !== undefined) {
        if (!primaryRepoRef) {
          return {
            ok: false,
            error: {
              code: "not_found",
              message: `Could not infer this thread's primary workspace repository for PR #${requestedNumber}. Pass the full PR url, or attach it with attach_thread_pull_request first.`,
            },
          };
        }
        const kind = getForgeHostRegistry().resolveHostKind(primaryRepoRef.provider);
        candidateUrl = buildPullRequestReferenceUrl({
          ...primaryRepoRef,
          ...(kind ? { kind } : {}),
          number: requestedNumber,
        });
      } else if (parsedUrl) {
        // Neither a missing primary repository nor a cross-host URL can ever
        // match `primaryRepoKey` (renames and fork PRs stay on one forge host).
        // Skip the live forge fetch and shared polling token spend up front.
        if (!primaryRepoRef) {
          const prRepo = `${parsedUrl.provider}/${parsedUrl.org}/${parsedUrl.repo}`;
          repoMismatchMessage = `PR #${parsedUrl.number} (${prRepo}) cannot be watched because this thread does not have a primary workspace repository.`;
          skipForgeFetch = true;
        } else if (canonicalHost(parsedUrl.provider) !== canonicalHost(primaryRepoRef.provider)) {
          const prRepo = `${parsedUrl.provider}/${parsedUrl.org}/${parsedUrl.repo}`;
          repoMismatchMessage = `PR #${parsedUrl.number} (${prRepo}) does not belong to this thread's primary workspace repository (${canonicalPrimaryKey}). Watch it from a thread in ${prRepo}, or attach it explicitly with attach_thread_pull_request if needed.`;
          skipForgeFetch = true;
        }
      }
      const fetched = !skipForgeFetch && candidateUrl
        ? await this.fetchPullRequestByUrlForAttach({
            url: candidateUrl,
            ...(primaryWorkspaceCwd ? { cwd: primaryWorkspaceCwd } : {}),
          })
        : undefined;
      if (fetched) {
        const backend = args.backend;
        const threadKey = buildThreadIdentityKey(backend, threadId);
        await this.withThreadPrWatchAutoAttachLock(threadKey, async () => {
          // Re-read the overlay inside the per-thread lock so concurrent watch
          // calls for the same unattached PR cannot both observe an empty match
          // and double-attach or double-report `autoAttached`.
          overlay = await this.getOverlayStore().getThreadOverlayState({
            backend,
            threadId,
          }) ?? overlay;
          // The forge answer can teach a repository rename, which changes both
          // the stored rows and which of them belong to the primary repository.
          attachedPrs = (await this.canonicalizeStoredPullRequests(overlay?.prs ?? []))
            .filter((pr) => this.matchesPrimaryRepository(pr, primaryRepoKey));
          matches = requestedUrl
            ? matchesUrl(fetched.url)
            : attachedPrs.filter((pr) => pr.number === fetched.number);
          if (matches.length === 0 && args.createdBy === "agent") {
            const linkedDirs = Array.from(new Set([
              ...(fetched.linkedDirectoryPaths ?? []),
              ...(primaryWorkspaceCwd ? [primaryWorkspaceCwd] : []),
            ].filter(Boolean)));
            const candidatePr = this.prRepositoryAliases.canonicalize(normalizePrSummary({
              ...fetched,
              explicitlyAttached: true,
              ...(linkedDirs.length > 0 ? { linkedDirectoryPaths: linkedDirs } : {}),
            }));
            if (!this.matchesPrimaryRepository(candidatePr, primaryRepoKey)) {
              const prRepo = `${candidatePr.provider}/${candidatePr.org}/${candidatePr.repo}`;
              const primaryLabel = this.canonicalPrimaryRepoKey(primaryRepoKey) ?? primaryRepoKey;
              repoMismatchMessage = primaryLabel
                ? `PR #${candidatePr.number} (${prRepo}) does not belong to this thread's primary workspace repository (${primaryLabel}). Watch it from a thread in ${prRepo}, or attach it explicitly with attach_thread_pull_request if needed.`
                : `PR #${candidatePr.number} (${prRepo}) cannot be watched because this thread does not have a primary workspace repository.`;
            } else {
              const fetchedAt = this.nextPrObservationTimestamp();
              const { accepted } = this.rememberPrStatuses([candidatePr], fetchedAt, "pr-watch-auto-attach", { liveRead: true });
              void this.writePrStatusesToCache(accepted, fetchedAt).catch(() => undefined);
              overlay = await this.getOverlayStore().addThreadPullRequestReference({
                backend,
                threadId,
                pr: candidatePr,
              });
              const canonicalOverlayPrs = await this.canonicalizeStoredPullRequests(overlay.prs ?? []);
              await this.publishThreadPullRequestsUpdated({
                backend,
                threadId,
                prs: canonicalOverlayPrs,
                detachedPrs: overlay.detachedPrs ?? [],
                ...(primaryRepoKey ? { primaryRepoKey } : {}),
              });
              attachedPrs = canonicalOverlayPrs.filter((pr) => this.matchesPrimaryRepository(pr, primaryRepoKey));
              const candidateKey = getPrStatusKey(candidatePr);
              matches = [attachedPrs.find((pr) => getPrStatusKey(pr) === candidateKey) ?? candidatePr];
              autoAttached = {
                prKey: candidateKey,
                prUrl: candidatePr.url,
                prNumber: candidatePr.number,
                provider: candidatePr.provider,
                org: candidatePr.org,
                repo: candidatePr.repo,
              };
            }
          }
        });
      }
    }
    if (matches.length !== 1) {
      let message: string;
      if (matches.length > 1) {
        if (requestedNumber !== undefined) {
          const labels = matches
            .map((pr) => `${pr.provider}/${pr.org}/${pr.repo}#${pr.number}`)
            .join(", ");
          message = `Multiple attached pull requests match #${requestedNumber} (${labels}). Pass url to disambiguate.`;
        } else {
          message = "url or number is required when a thread has more than one attached pull request.";
        }
      } else {
        message = repoMismatchMessage
          ?? (requestedUrl || requestedNumber !== undefined
            ? "The requested pull request is not attached to this thread's primary workspace and could not be verified on its forge. Check the URL or PR number, or attach it with attach_thread_pull_request first."
            : "This thread's primary workspace does not have an attached pull request to watch. Pass url or number to watch_thread_pull_request to attach and watch a primary-repo PR, or call attach_thread_pull_request first.");
      }
      return {
        ok: false,
        error: {
          code: matches.length === 0 ? "not_found" : "invalid_arguments",
          message,
        },
      };
    }

    const attachedPr = matches[0]!;
    let prKey = getPrStatusKey(attachedPr);
    let currentPrEntry = this.prStatusRegistry.get(prKey);
    let pr = currentPrEntry?.pr ?? attachedPr;
    let headSha = pr.headSha?.trim();
    const ciEvents = requestedEvents.filter((event) =>
      event === "success" || event === "failure"
    );
    const terminalEvents = requestedEvents.filter((event) =>
      event === "merged" || event === "closed"
    );
    // An explicitly attached stub has no head SHA until the first forge read.
    if (!headSha && ciEvents.length > 0 && !isTerminalPullRequest(pr)) {
      const summary = getDesktopBackendRegistry().getCachedThreadSummary({
        backend: args.backend,
        threadId,
      });
      const fallbackCwd = attachedPr.linkedDirectoryPaths?.[0]
        ?? summary?.linkedDirectories?.[0]?.worktreePath?.trim()
        ?? summary?.linkedDirectories?.[0]?.path.trim();
      const hydrated = await this.fetchPullRequestByUrlForAttach({
        url: pr.url,
        ...(fallbackCwd ? { cwd: fallbackCwd } : {}),
      });
      if (hydrated) {
        const fetchedAt = this.nextPrObservationTimestamp();
        const canonicalHydrated = this.prRepositoryAliases.canonicalize(normalizePrSummary({
          ...hydrated,
          ...(attachedPr.explicitlyAttached ? { explicitlyAttached: true } : {}),
          ...(attachedPr.linkedDirectoryPaths?.length ? { linkedDirectoryPaths: attachedPr.linkedDirectoryPaths } : {}),
        }));
        const { accepted } = this.rememberPrStatuses([canonicalHydrated], fetchedAt, "pr-watch-hydrate", { liveRead: true });
        void this.writePrStatusesToCache(accepted, fetchedAt).catch(() => undefined);
        const canonicalKey = getPrStatusKey(canonicalHydrated);
        currentPrEntry = this.prStatusRegistry.get(canonicalKey) ?? currentPrEntry;
        pr = currentPrEntry?.pr ?? canonicalHydrated;
        prKey = getPrStatusKey(pr);
        headSha = pr.headSha?.trim();
      }
    }
    const prAutomation = await this.getThreadPullRequestAutomationStatus({
      backend: args.backend,
      threadId,
    }, undefined, "pr-watch");
    // A held failure starts no repair turn, so the watch has to wake for it.
    const failureCoveredByAutoFix = prAutomation.autoFixActive
      && !prAutomation.autoFixHold
      && ciEvents.includes("failure");
    if (isTerminalPullRequest(pr)) {
      // A merged or closed PR has nothing left to watch. Report it now, with
      // the same merge details a merge/close wake would carry.
      const terminal = await this.getPrStatusWatchCoordinator()
        .resolveTerminalDetails(pr);
      const terminalOutcome = pr.lifecycleState === "merged" ? "merged" : "closed";
      const currentOutcome = terminalEvents.length > 0 || ciEvents.length === 0
        ? terminalOutcome
        : getPrStatusWatchOutcome(pr);
      const terminalMessage = `No watch was created: PR #${pr.number} is already ${
        terminalOutcome === "merged" ? "merged" : "closed without merge"
      }.`;
      return {
        ok: true,
        result: {
          ...(autoAttached ? { autoAttached } : {}),
          ...(currentOutcome ? { currentOutcome } : {}),
          ...(terminal ? { terminal } : {}),
          coveredByAutoFix: failureCoveredByAutoFix ? ["failure"] : [],
          prAutomation,
          armed: false,
          reason: "pr_terminal",
          message: autoAttached
            ? `${describePrWatchAutoAttach({ autoAttached, watchIds: [] })} ${terminalMessage}`
            : terminalMessage,
        },
      };
    }
    // A terminal PR is answered above without a head; a CI watch needs one.
    if (!headSha && ciEvents.length > 0) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message:
            "The attached pull request does not have a known head SHA yet. Check its status once, then create the watch.",
        },
      };
    }
    const createdAt = Date.now();
    const currentOutcome = getPrStatusWatchOutcome(pr);
    const observedAt = currentPrEntry?.fetchedAt;
    const currentOutcomeIsFresh = observedAt !== undefined
      && createdAt - observedAt <= PR_STATUS_WATCH_CURRENT_OUTCOME_MAX_AGE_MS;
    // A re-run keeps the head, so neither the head nor the cache's age can
    // tell its result from the attempt it replaced. A status read before the
    // re-run settled is the old attempt, fresh or not.
    const recordedRerun = this.ciRerunsByPrKey.get(prKey);
    const rerun = recordedRerun && (!recordedRerun.headSha || recordedRerun.headSha === headSha)
      ? recordedRerun
      : undefined;
    const staleAfterRerun = Boolean(
      rerun && (observedAt ?? 0) <= rerun.requestedAt + RERUN_SETTLE_MS,
    );
    // Right after a push the cache can still hold the previous head's final
    // outcome, fresh or not. A checkout past that head makes it stale: the
    // watch waits at the cached head with it as the baseline, and the next
    // poll moves the watch to the pushed head.
    const pushedHeadSha = currentOutcome && ciEvents.length > 0 && headSha
      ? await this.readPushedPrHeadSha({
          backend: args.backend,
          threadId,
          pr: pr.linkedDirectoryPaths?.length
            ? pr
            : { ...pr, ...(attachedPr.linkedDirectoryPaths?.length ? { linkedDirectoryPaths: attachedPr.linkedDirectoryPaths } : {}) },
          headSha,
          overlay,
        })
      : undefined;
    const baseline: ThreadPullRequestWatchBaseline | undefined = currentOutcome
      && ciEvents.length > 0
      && (staleAfterRerun || pushedHeadSha !== undefined || args.waitForNextResult === true)
      ? {
          outcome: currentOutcome,
          observedAt: observedAt ?? createdAt,
          ...(currentOutcome === "failure" && pr.failedCheckUrl
            ? { failedCheckUrl: pr.failedCheckUrl }
            : {}),
          ...(rerun ? { rerunRequestedAt: rerun.requestedAt } : {}),
          ...(rerun?.runAttempt !== undefined ? { runAttempt: rerun.runAttempt } : {}),
        }
      : undefined;
    const ciOutcomeAlreadyKnown = Boolean(
      currentOutcome
      && ciEvents.includes(currentOutcome)
      && currentOutcomeIsFresh
      && !baseline,
    );
    // Auto-fix dedupes a repeat failure at the same head, so it will not wake
    // the thread for a failure that follows a baseline failure there. A
    // pushed head is a new head, where Auto-fix sees any failure.
    const coversFailure = (watchBaseline: ThreadPullRequestWatchBaseline | undefined) =>
      failureCoveredByAutoFix
      && (pushedHeadSha !== undefined || watchBaseline?.outcome !== "failure");
    // The re-run's attempt is what this watch waits for while its result is
    // not known yet. Kept beside the baseline, which clears once checks run.
    const watchRun = rerun && pushedHeadSha === undefined && (staleAfterRerun || !currentOutcome)
      ? {
          ...(rerun.runAttempt !== undefined ? { runAttempt: rerun.runAttempt } : {}),
          runId: rerun.runId,
        }
      : {};
    const baseWatch = {
      backend: args.backend,
      threadId,
      prKey,
      prUrl: pr.url,
      prNumber: pr.number,
      ...(pr.title ? { prTitle: pr.title } : {}),
      createdAt,
      createdBy: args.createdBy,
      ...(provenance?.causalMessagingSource ? { causalMessagingSource: provenance.causalMessagingSource } : {}),
      ...(provenance?.causalMessagingAmbiguous ? { causalMessagingAmbiguous: true } : {}),
    };
    let watch: ThreadPullRequestWatchSummary | undefined;
    let watchExisted = false;
    if (ciEvents.length > 0 && headSha && !ciOutcomeAlreadyKnown) {
      const registration = await this.getOverlayStore().registerThreadPrStatusWatch({
        watch: {
          ...baseWatch,
          watchId: randomUUID(),
          headSha,
          notifyOn: ciEvents,
          failureHandledByAutoFix: coversFailure(baseline),
          kind: "checks",
          ...watchRun,
          ...(baseline ? { baseline } : {}),
        },
        now: createdAt,
      });
      watch = registration.watch;
      watchExisted = registration.existed;
    }
    let terminalWatch: ThreadPullRequestWatchSummary | undefined;
    let terminalWatchExisted = false;
    if (terminalEvents.length > 0) {
      // Not bound to a head: pushes and CI results leave it in place until
      // the PR merges or closes, and it survives restarts in sqlite.
      const registration = await this.getOverlayStore().registerThreadPrStatusWatch({
        watch: {
          ...baseWatch,
          watchId: randomUUID(),
          headSha: headSha ?? "",
          notifyOn: terminalEvents,
          failureHandledByAutoFix: false,
          kind: "terminal",
        },
        now: createdAt,
      });
      terminalWatch = registration.watch;
      terminalWatchExisted = registration.existed;
    }
    if (watch || terminalWatch) {
      await this.publishPrWatchesUpdated([{ backend: args.backend, threadId, prKey }]);
    }
    if (watch) {
      // The last poll can publish a terminal status before it can see the
      // new watch. Replay canonical evidence after the registration commits.
      const latest = this.prStatusRegistry.get(this.prRepositoryAliases.canonicalizeKey(prKey));
      if (latest && (isTerminalPullRequest(latest.pr)
        || (!watch.baseline && Date.now() - latest.fetchedAt <= PR_STATUS_WATCH_CURRENT_OUTCOME_MAX_AGE_MS))) {
        await this.getPrStatusWatchCoordinator().handleStatusSnapshot(latest.pr, latest.fetchedAt);
      }
    }

    const coveredByAutoFix: ThreadPullRequestWatchEvent[] =
      ciEvents.includes("failure") && coversFailure(watch?.baseline ?? baseline)
        ? ["failure"]
        : [];
    // Armed only when every requested event has a waiting watch. A merge
    // watch alone must not read as a wait for a CI result that already came.
    const armed = (ciEvents.length === 0 || Boolean(watch))
      && (terminalEvents.length === 0 || Boolean(terminalWatch));
    const reason: WatchThreadPullRequestReason = !armed
      ? "outcome_already_final"
      : (!watch || watchExisted) && (!terminalWatch || terminalWatchExisted)
        ? "already_armed"
        : "armed";
    const armingMessage = describePrWatchArming({
      prNumber: pr.number,
      headSha: headSha ?? "",
      ciEvents,
      watch,
      watchExisted,
      terminalWatch,
      terminalWatchExisted,
      knownOutcome: ciOutcomeAlreadyKnown ? currentOutcome : undefined,
      knownAgeMs: observedAt !== undefined ? createdAt - observedAt : undefined,
      pushedHeadSha,
      audience: args.createdBy,
    });
    const armedWatchIds = [watch?.watchId, terminalWatch?.watchId].filter(
      (id): id is string => Boolean(id),
    );
    return {
      ok: true,
      result: {
        ...(watch ? { watch } : {}),
        ...(terminalWatch ? { terminalWatch } : {}),
        ...(autoAttached ? { autoAttached } : {}),
        ...(ciOutcomeAlreadyKnown && currentOutcome ? { currentOutcome } : {}),
        coveredByAutoFix,
        prAutomation: await this.getThreadPullRequestAutomationStatus({
          backend: args.backend,
          threadId,
        }, undefined, "pr-watch"),
        armed,
        reason,
        message: autoAttached
          ? `${describePrWatchAutoAttach({ autoAttached, watchIds: armedWatchIds })} ${armingMessage}`
          : armingMessage,
      },
    };
  }

  /** The operator's list, history, and Stop for PR watches on local threads. */
  async manageThreadPrWatches(
    request: ThreadPrWatchesRequest,
  ): Promise<ThreadPrWatchesResponse> {
    const invalid = (message: string): ThreadPrWatchesResponse => ({
      ok: false,
      error: { code: "invalid_arguments", message },
    });
    if (request?.action === "active") {
      // Before a profile's state opens there is nothing to list, not an error.
      if (!getAppStateMode()) return { ok: true, active: [], autoFix: [] };
      return {
        ok: true,
        active: await this.getOverlayStore().listAllActivePrStatusWatches(),
        autoFix: await this.listThreadPrAutoFixStates(),
      };
    }
    if (
      request?.action !== "history"
      && request?.action !== "cancel"
      && request?.action !== "watch"
    ) {
      return invalid("action must be active, history, cancel, or watch.");
    }
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      return {
        ok: false,
        error: {
          code: "federation_unsupported",
          message: "PR watches run on the instance that owns the thread. Stop them there.",
        },
      };
    }
    if (!isAppServerBackendKind(request.backend) || !request.threadId?.trim()) {
      return invalid("backend and threadId are required.");
    }
    if (request.action === "history") {
      const limit = Math.min(
        THREAD_PR_WATCH_HISTORY_MAX_LIMIT,
        Math.max(1, Math.floor(request.limit ?? 10)),
      );
      return {
        ok: true,
        history: await this.getOverlayStore().listThreadPrStatusWatchHistory({
          backend: request.backend,
          threadId: request.threadId,
          limit: Number.isFinite(limit) ? limit : 10,
        }),
      };
    }
    if (request.action === "watch") {
      if (!request.prUrl?.trim()) return invalid("prUrl is required.");
      // Watch CI asks for the next pass or failure, as an agent's default does.
      const armed = await this.armThreadPrWatch({
        backend: request.backend,
        threadId: request.threadId,
        url: request.prUrl,
        notifyOn: ["success", "failure"],
        createdBy: "operator",
      });
      return armed.ok ? { ok: true, watch: armed.result } : { ok: false, error: armed.error };
    }
    if (!request.watchId?.trim()) return invalid("watchId is required.");
    const cancelled = await this.getOverlayStore().cancelThreadPrStatusWatch({
      backend: request.backend,
      threadId: request.threadId,
      watchId: request.watchId,
      now: Date.now(),
    });
    if (!cancelled) {
      return {
        ok: false,
        error: {
          code: "not_found",
          message: "That watch is no longer waiting, or it is waking the thread now.",
        },
      };
    }
    await this.publishPrWatchesUpdated([cancelled]);
    return { ok: true, cancelled: true };
  }

  /** The readers the Waiting for list draws on, all reads of existing state. */
  private pendingWakeReaders(): ThreadPendingWakeReaders {
    const registry = getDesktopBackendRegistry();
    return {
      prWatches: async (thread) => await this.getOverlayStore().listActiveThreadPrStatusWatches(thread),
      prWatchHistory: async (thread, limit) => limit === 0 ? []
        : await this.getOverlayStore().listThreadPrStatusWatchHistory({
          ...thread, limit: Math.min(limit, THREAD_PR_WATCH_HISTORY_MAX_LIMIT),
        }),
      autoFix: async (thread) => await this.listThreadPrAutoFixStates(thread),
      // A plain store read: the coordinator's list waits behind evaluations,
      // and selected detail reads this list.
      dependencies: async (thread, endedLimit) => {
        const dependencies = createThreadDependencyStorage().listPendingWakes(thread.backend, thread.threadId, endedLimit);
        // A waiting CI run shows its latest check, held in memory.
        return this.threadDependencyCoordinator?.withLiveObservations(dependencies) ?? dependencies;
      },
      scheduledActions: (thread, endedLimit) => getAppScheduledThreadActionStore().listPendingWakes({ ...thread, endedLimit }),
      monitors: (thread) => registry.listPendingTaskMonitorWakes(thread),
      monitorWakesTripped: (thread) => registry.taskMonitorWakesTripped(thread),
      recentSubAgents: async (thread, limit) => limit === 0 ? []
        : await this.getOverlayStore().listEndedThreadTaskMonitors({ ...thread, limit }),
      // Only Claude continues a thread when a background task ends.
      backendTasks: async (thread) => registry.listBackendTaskWakes(thread),
      backendWakes: (thread) => registry.listBackendWakes(thread),
      hold: async (thread) => await registry.readThreadWakeHold(thread),
      heldEntries: (thread) => registry.listHeldThreadQueueEntries(thread),
    };
  }

  /** The thread's pending wakes, for its owner's windows and its detail. */
  async listThreadPendingWakes(
    thread: { backend: AppServerBackendKind; threadId: string },
    endedLimit?: number,
    activePrWatches?: readonly ThreadPullRequestWatchSummary[],
  ): Promise<ThreadPendingWakesList> {
    // Before a profile's state opens nothing can wake a thread.
    if (!getAppStateMode()) return { wakes: [], ended: [] };
    return await this.pendingWakesCache.read(thread, { endedLimit, activePrWatches });
  }

  invalidateThreadPendingWakes(event: AgentEvent): void {
    if (event.federationTarget?.scope === "remote"
      || !isThreadPendingWakeInvalidation(event.notification.method, event.notification.params)) return;
    const params = event.notification.params as { threadId?: unknown; action?: { threadId?: unknown } } | undefined;
    const threadId = params?.threadId ?? params?.action?.threadId;
    this.pendingWakesCache.invalidate(typeof threadId === "string" ? { backend: event.backend, threadId } : undefined);
  }

  /** The Waiting for list and its Stop, for a thread this instance owns. */
  async manageThreadPendingWakes(
    request: ThreadPendingWakesRequest,
  ): Promise<ThreadPendingWakesResponse> {
    if (request?.action === "list_monitor_wake_alerts") {
      return { ok: true, monitorWakeAlerts: getAppStateMode() ? getDesktopBackendRegistry().listTaskMonitorWakeAlerts() : [] };
    }
    if (
      !request
      || (request.action !== "list" && request.action !== "stop"
        && request.action !== "rearm_follow_ups" && request.action !== "rearm_monitor_wakes"
        && request.action !== "acknowledge_monitor_wake_alert")
      || !isAppServerBackendKind(request.backend)
      || typeof request.threadId !== "string"
      || !request.threadId.trim()
    ) {
      return { ok: false, error: { code: "invalid_arguments", message: "action, backend and threadId are required." } };
    }
    const thread = { backend: request.backend, threadId: request.threadId.trim() };
    if (request.action === "list") {
      return { ok: true, ...await this.listThreadPendingWakes(thread, request.endedLimit) };
    }
    if (request.action === "rearm_follow_ups" || request.action === "rearm_monitor_wakes" || request.action === "acknowledge_monitor_wake_alert") {
      // Reached only from this instance's own window; the IPC handler refuses
      // a peer target and a federation window before calling here.
      try {
        if (request.action === "acknowledge_monitor_wake_alert") {
          if (typeof request.generation !== "number" || !Number.isSafeInteger(request.generation)) {
            return { ok: false, error: { code: "invalid_arguments", message: "A Job Monitor alert generation is required." } };
          }
          getDesktopBackendRegistry().acknowledgeTaskMonitorWakeAlert(thread, request.generation);
          return { ok: true };
        }
        if (request.action === "rearm_monitor_wakes") {
          return { ok: true, rearmed: getDesktopBackendRegistry().rearmTaskMonitorWakes(thread, request.generation) };
        }
        await getScheduledThreadActionService().rearmAgentFollowUps(thread);
        return { ok: true, rearmed: true };
      } catch (error) {
        return { ok: false, error: { code: "failed", message: error instanceof Error ? error.message : String(error) } };
      } finally {
        this.pendingWakesCache.invalidate(thread);
      }
    }
    if (request.action !== "stop" || typeof request.key !== "string") {
      return { ok: false, error: { code: "invalid_arguments", message: "key is required." } };
    }
    try {
      return await stopThreadPendingWake(this.pendingWakeStoppers(), thread, request.key);
    } finally {
      this.pendingWakesCache.invalidate(thread);
    }
  }

  /**
   * Settle files these threads away. Each one's own wakes stop through
   * their sources' cancel paths, so nothing automatic starts a turn that
   * would un-settle it. Then every wait condition naming one of them is
   * decided as on an ended prerequisite, which may wake its thread.
   * Undo Settle does not bring the stopped wakes back.
   */
  async releaseSettledThreads(requested: readonly { backend: AppServerBackendKind; threadId: string }[]): Promise<void> {
    if (!requested.length || !getAppStateMode()) return;
    // The release runs after Settle answers. An Undo, Unsettle or turn start
    // since then un-settled the tray, and that tray keeps everything.
    const threads: Array<{ backend: AppServerBackendKind; threadId: string }> = [];
    for (const thread of requested) {
      if (await this.isFiledAway(thread)) threads.push(thread);
    }
    if (!threads.length) return;
    const readers = this.pendingWakeReaders();
    const stoppers = this.pendingWakeStoppers();
    for (const thread of threads) {
      try {
        // Read past the cache: a wake armed since its last read must stop too.
        for (const failure of await stopSettledThreadWakes(readers, stoppers, thread)) {
          appServerLog.warn("settle could not stop a pending wake", { ...thread, key: failure.key, error: failure.message });
        }
      } catch (error) {
        appServerLog.warn("settle could not list pending wakes", {
          ...thread, error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.pendingWakesCache.invalidate(thread);
      }
    }
    try {
      await this.threadDependencyCoordinator?.markSettledPrerequisitesDone(threads);
    } catch (error) {
      appServerLog.warn("settle could not mark its prerequisites done", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const settled = new Set(threads.map((thread) => buildThreadIdentityKey(thread.backend, thread.threadId)));
    await this.markPeerWaitsOnEndedThreadsDone((thread) =>
      isAppServerBackendKind(thread.backend) && settled.has(buildThreadIdentityKey(thread.backend, thread.threadId)),
    THREAD_DEPENDENCY_SETTLED_REASON);
  }

  /**
   * A peer that was offline at Settle or Archive catches up when it
   * connects: its `marked_done` waits on a thread this owner has filed away
   * or archived are marked done.
   */
  async catchUpPeerWaitsOnSettledThreads(instanceId: string): Promise<void> {
    if (!getAppStateMode()) return;
    const local = (thread: { backend: string; threadId: string }) => isAppServerBackendKind(thread.backend)
      ? { backend: thread.backend, threadId: thread.threadId } : undefined;
    const archived = async (thread: { backend: string; threadId: string }) => {
      const target = local(thread);
      const overlay = target && await this.getOverlayStore().getThreadOverlayState(target);
      return overlay ? overlay.archiveRetentionStartedAt !== undefined || overlay.archiveTombstonedAt !== undefined : false;
    };
    // One listing of the peer: its waits on archived and settled threads together.
    await this.markPeerWaitsOnEndedThreadsDone(async (thread) => {
      const target = local(thread);
      return target !== undefined && (await archived(thread) || await this.isFiledAway(target));
    }, async (thread) => await archived(thread) ? THREAD_DEPENDENCY_ARCHIVED_REASON : THREAD_DEPENDENCY_SETTLED_REASON, instanceId);
  }

  /**
   * A peer that was offline when it registered a wait, or when this owner's
   * thread finished, catches up when it connects: each of this owner's
   * threads its untold `marked_done` waits name is checked once, and told
   * if it is idle and still warm.
   */
  async catchUpPeerPrerequisiteNotices(instanceId: string): Promise<void> {
    if (!getAppStateMode()) return;
    const runtime = getThreadOwner();
    const threads = await untoldThreadsNamedByPeer(runtime, instanceId, runtime.knownLocalInstanceId()).catch(() => []);
    for (const thread of threads) {
      if (!isAppServerBackendKind(thread.backend)) continue;
      this.peerNamedThreads.note(thread);
      await this.getThreadDependencyCoordinator().checkPrerequisiteNotices({ backend: thread.backend, threadId: thread.threadId })
        .catch((error) => appServerLog.warn("prerequisite notice catch-up failed", { error: String(error) }));
    }
  }

  /**
   * Archive Settled and provider listings archive threads in bursts, one
   * event each. Gather a burst and list each peer once for all of it, as
   * Settle does for its tray.
   */
  private markPeerWaitsOnArchivedThread(thread: { backend: string; threadId: string }): Promise<void> {
    this.pendingArchivedPeerThreads.add(JSON.stringify([thread.backend, thread.threadId]));
    this.pendingArchivedPeerFlush ??= new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
      const archived = new Set(this.pendingArchivedPeerThreads);
      this.pendingArchivedPeerThreads.clear();
      this.pendingArchivedPeerFlush = undefined;
      await this.markPeerWaitsOnEndedThreadsDone((candidate) =>
        archived.has(JSON.stringify([candidate.backend, candidate.threadId])), THREAD_DEPENDENCY_ARCHIVED_REASON);
    });
    return this.pendingArchivedPeerFlush;
  }

  /** Settle or Archive on this owner marks done the peers' `marked_done` waits on those threads. */
  private async markPeerWaitsOnEndedThreadsDone(
    isEnded: (thread: { backend: string; threadId: string }) => boolean | Promise<boolean>,
    note: string | ((thread: { backend: string; threadId: string }) => string | Promise<string>),
    onlyInstanceId?: string,
  ): Promise<void> {
    try {
      const runtime = getThreadOwner();
      const { marked, failed } = await markPeerWaitsOnSettledThreadsDone({
        runtime, localInstanceId: runtime.knownLocalInstanceId(), isSettled: isEnded, note,
        ...(onlyInstanceId !== undefined ? { onlyInstanceId } : {}),
      });
      if (marked || failed) appServerLog.info("settle marked peer waits done", { marked, failed, peer: onlyInstanceId ?? null });
    } catch (error) {
      appServerLog.warn("settle could not reach peer waits", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Whether the thread itself is settled. Settlement lives on each thread;
   * optionally records local ancestors when requested for peer compatibility.
   */
  private async isFiledAway(thread: { backend: AppServerBackendKind; threadId: string },
    ancestors?: DependencyTurnSnapshot["ancestors"]): Promise<boolean> {
    const store = this.getOverlayStore();
    const overlay = await store.getThreadOverlayState(thread);
    const settled = overlay?.settledAt !== undefined && overlay.pinnedRank === undefined;
    if (ancestors && overlay?.parentThreadId && !overlay.parentThreadInstanceId) {
      const seen = new Set<string>([buildThreadIdentityKey(thread.backend, thread.threadId)]);
      let current: { backend: AppServerBackendKind; threadId: string } | undefined = {
        backend: overlay.parentThreadBackend ?? thread.backend,
        threadId: overlay.parentThreadId,
      };
      while (current && seen.size < 32 && !seen.has(buildThreadIdentityKey(current.backend, current.threadId))) {
        ancestors.push(current);
        seen.add(buildThreadIdentityKey(current.backend, current.threadId));
        const parentOverlay = await store.getThreadOverlayState(current);
        current = parentOverlay?.parentThreadId && !parentOverlay.parentThreadInstanceId
          ? { backend: parentOverlay.parentThreadBackend ?? current.backend, threadId: parentOverlay.parentThreadId }
          : undefined;
      }
    }
    return settled;
  }

  /** Each wake source's own stop, for a thread this instance owns. */
  private pendingWakeStoppers(): ThreadPendingWakeStoppers {
    const registry = getDesktopBackendRegistry();
    return {
      cancelPrWatch: async (owner, watchId) => {
        const response = await this.manageThreadPrWatches({ action: "cancel", ...owner, watchId });
        return response.ok ? { ok: true } : { ok: false, code: response.error.code === "not_found" ? "not_found" : "failed", message: response.error.message };
      },
      cancelDependency: async (owner, dependencyId) => {
        await this.manageThreadDependencies({ action: "cancel", ...owner, dependencyId });
      },
      stopMonitor: async (owner, monitorId) => {
        await registry.stopSubAgent({ ...owner, monitorId });
      },
      cancelScheduledAction: async (owner, actionId) => {
        const service = getScheduledThreadActionService();
        // Cancel takes a bare id; a stop names this thread's wake only.
        if (!getAppScheduledThreadActionStore().ownsPendingWake(owner, actionId)) {
          throw new Error("That scheduled action is no longer waiting on this thread.");
        }
        await service.cancel({ id: actionId });
      },
      stopBackendTask: async (owner, processId) => {
        const { terminated } = await registry.terminateBackgroundTerminal({ ...owner, processId });
        if (!terminated) throw new Error("The task has already ended.");
      },
      discardHeldMessage: async (owner, entryId) => {
        // The queue cancels by bare id; a stop names this thread's entry only.
        // Cancelling a project-held entry also drops its stored copy.
        if (!registry.listHeldThreadQueueEntries(owner).some((entry) => entry.entryId === entryId)
          || !registry.cancelQueuedTurn(entryId, "Discarded from Waiting for.")) {
          throw new Error("That message is no longer held on this thread.");
        }
      },
    };
  }

  /**
   * What Auto-fix does on each opted-in thread for each of its PRs. It runs
   * on the elected thread only, and not while the repair budget is paused.
   * Nothing when Git settings stop it, which the windows already know.
   */
  private async listThreadPrAutoFixStates(thread?: { backend: AppServerBackendKind; threadId: string }): Promise<ThreadPrAutoFixState[]> {
    if (!this.backgroundPrPollingEnabled || !this.prAutoDispatchAllowed) return [];
    if (thread && !this.canUseAutomaticPrAttachment(thread)) return [];
    const store = this.getOverlayStore();
    const candidates = this.settledNavigationThreadKeys.size
      ? await store.listPrAutoDispatchCandidates(thread, this.canUseAutomaticPrAttachment)
      : await store.listPrAutoDispatchCandidates(thread);
    const winners = new Map<string, (typeof candidates)[number]>();
    for (const candidate of candidates) {
      if (!winners.has(candidate.prKey)) winners.set(candidate.prKey, candidate);
    }
    const selected = thread ? candidates.filter((candidate) => candidate.backend === thread.backend && candidate.threadId === thread.threadId) : candidates;
    const holds = this.showRecoveryHolds();
    return selected.map((candidate): ThreadPrAutoFixState => {
      const lifecycle = this.prStatusRegistry.get(candidate.prKey)?.pr.lifecycleState;
      const base = {
        backend: candidate.backend,
        threadId: candidate.threadId,
        prKey: candidate.prKey,
        // A merged or closed PR has nothing left to repair.
        ...(lifecycle === "merged" || lifecycle === "closed" ? { prEnded: lifecycle } : {}),
      };
      if (this.prAutoDispatchBudgetPaused) return { ...base, state: "paused" };
      const winner = winners.get(candidate.prKey)!;
      if (winner.backend === candidate.backend && winner.threadId === candidate.threadId) {
        const hold = holds(candidate);
        return { ...base, state: "active", ...(hold ? { hold } : {}) };
      }
      const title = getDesktopBackendRegistry().getCachedThreadSummary({
        backend: winner.backend,
        threadId: winner.threadId,
      })?.title;
      return {
        ...base,
        state: "handled_by_other_thread",
        handledBy: {
          backend: winner.backend,
          threadId: winner.threadId,
          ...(title ? { title } : {}),
        },
      };
    });
  }

  /** Auto-fix's states changed: opted-in threads' windows re-list them. */
  private async publishPrAutoFixStatesChanged(changed: readonly string[] = []): Promise<void> {
    const candidates = await this.getOverlayStore().listPrAutoDispatchCandidates(undefined, this.canUseAutomaticPrAttachment);
    const threads = new Map(candidates.map((candidate) => [
      buildThreadIdentityKey(candidate.backend, candidate.threadId),
      { backend: candidate.backend, threadId: candidate.threadId },
    ]));
    for (const key of changed) {
      const ref = parseThreadIdentityKey(key);
      if (ref) threads.set(key, ref);
    }
    await this.publishPrWatchesUpdated([...threads.values()], { ciWatchMarksChanged: false });
  }

  /** Tell windows a thread's PR watches changed; they re-list them. */
  private async publishPrWatchesUpdated(
    threads: Array<{ backend: AppServerBackendKind; threadId: string; prKey?: string }>,
    options?: { ciWatchMarksChanged: false },
  ): Promise<void> {
    for (const thread of threads) {
      await getDesktopBackendRegistry().publishLocalEvent({
        backend: thread.backend,
        notification: {
          method: "thread/prWatches/updated",
          params: {
            backend: thread.backend,
            threadId: thread.threadId,
            ...(thread.prKey ? { prKey: thread.prKey } : {}),
            ...options,
          },
        },
      });
    }
  }

  async getThreadPullRequestAutomationStatus(
    params: {
      backend: AppServerBackendKind;
      threadId: string;
    },
    context?: PwrAgentThreadInspectionContext,
    stackCheckoutSource: "selected-stack" | "pr-watch" = "selected-stack",
    snapshots?: readonly PrSummary[],
  ): Promise<ThreadPullRequestAutomationStatus> {
    const overlay = await this.getOverlayStore().getThreadOverlayState(params);
    const autoFixEnabled = overlay?.prAutoDispatchEnabled === true;
    const attachment = this.attachedPrsByThreadKey.get(
      buildThreadIdentityKey(params.backend, params.threadId),
    );
    const hasPrimaryRepo = Boolean(attachment?.primaryRepoKey);
    const primaryPrs = this.primaryAttachedPrsForThread({
      ...params,
      prs: this.canonicalizePrs(overlay?.prs ?? []),
    });
    const winners = await Promise.all(
      primaryPrs.map(async (pr) =>
        await this.getOverlayStore().getPrAutoDispatchCandidateWinner({
          prKey: getPrStatusKey(pr),
        }),
      ),
    );
    const ownsAttachedPr = winners.some((winner) =>
      winner?.backend === params.backend && winner.threadId === params.threadId,
    );
    const waitingForPr = hasPrimaryRepo && primaryPrs.length === 0;
    // The thread's project can narrow Auto-fix, never widen it.
    const forgeProject = this.resolveThreadForgeProject(params);
    const projectSkipsMergeConflicts = !projectAllowsAutoFixKind(forgeProject?.automation, "merge-conflict");
    const projectSkipsCiFailures = !projectAllowsAutoFixKind(forgeProject?.automation, "ci-failure");
    const projectBlocksAutoFix = projectSkipsMergeConflicts && projectSkipsCiFailures;
    const autoFixActive =
      autoFixEnabled
      && !projectBlocksAutoFix
      && this.isPrAutoDispatchAvailable()
      && (waitingForPr || ownsAttachedPr);
    const isInvokingThread =
      context?.backend === params.backend
      && context.threadId === params.threadId;
    const watches = await this.getOverlayStore().listActiveThreadPrStatusWatches(
      params,
    );
    // Owning the monitoring is not enough: the scheduler refuses every repair
    // under a Factory hold, so the status must not promise one.
    if (autoFixActive) await this.refreshRecoveryHold(params);
    const autoFixHold = autoFixActive ? this.recoveryHold(params) : undefined;
    const factoryHoldGuidance = autoFixHold
      ? `Auto-fix PR monitoring is ${waitingForPr ? "armed" : "active"} ${isInvokingThread ? "for this thread" : "for the inspected thread"}, but PwrAgent will not start a repair turn for a CI failure or merge conflict here. ${autoFixHold} This hold comes from Factory${forgeProject ? ` in ${forgeProject.label}` : ""}, not from another agent's repair. Do not poll CI or create a monitor in its place. Use watch_thread_pull_request to be woken by the next CI result. Tell the operator, who can change it in the project's Factory setup.`
      : undefined;
    const factoryRecovery = autoFixActive && !autoFixHold ? this.recoveryAssignment(params) : undefined;
    const factoryRecoveryGuidance = factoryRecovery
      ? ` Factory's PR Late recovery takes new failures in this project under its saved limits.${factoryRecovery.assignment.automation?.repairAuthority === "auto_push" ? "" : " Its repair authority is Ask, so recovery stops for the operator instead of pushing a fix."}${this.ownsLaunchRecovery(factoryRecovery.project) ? "" : " This PwrAgent instance does not own Factory now, so a repair retries every 30 seconds until it does."}`
      : "";
    const baseGuidance = autoFixActive && waitingForPr
      ? "Auto-fix PR monitoring is armed. This is monitoring state, not a repair-turn event. This primary workspace has no linked PR yet; PwrAgent will begin monitoring when one is linked. Do not poll CI or create a monitor thread after a PR is linked."
      : autoFixActive
      ? isInvokingThread
        ? "Auto-fix PR monitoring is active. Reading this status did not start or convert the current turn into a repair turn. autoFixActive only means this thread owns automatic monitoring. Monitoring ownership does not mean another agent is repairing the PR. The current turn is a repair turn only if PwrAgent started it with an Auto-fix PR event. In that repair turn, investigate and fix only the reported failure or conflict, then validate, commit, and push the fix to the PR branch. Do not fix anything else from prior conversation context, including review findings the user did not ask this turn to address. If the current turn has no Auto-fix PR event, do not poll CI or create a monitor; end the turn and PwrAgent will start a repair turn when a new failure or conflict appears. Use watch_thread_pull_request before ending when the thread should also wake on successful completion."
        : "Auto-fix PR monitoring is active for the inspected thread. Reading this status did not start or convert the current turn into a repair turn. autoFixActive only reports the inspected thread's monitoring ownership. This result never authorizes the current turn to repair that thread's PR. Monitoring ownership does not mean another agent is already repairing it. The inspected thread will receive its own repair turn for a new CI failure or merge conflict."
      : autoFixEnabled
        ? this.backgroundPrPollingEnabled
          ? this.prAutoDispatchAllowed
            ? this.prAutoDispatchBudgetPaused
              ? "Auto-fix PR is paused because the profile's automatic repair budget is empty. Thread-level preferences were left unchanged; resume it from the safety notice when you are ready."
              : hasPrimaryRepo
                ? "Auto-fix PR is enabled, but an older eligible thread owns monitoring for this PR. Do not poll CI or create another monitor; the elected thread receives the PR event."
                : "Auto-fix PR is enabled, but this thread has no GitHub primary workspace. PwrAgent cannot monitor PR automation for it; check the PR directly until the thread is attached to a Git workspace."
            : "Auto-fix PR is saved but disabled globally in Git settings. Do not assume PwrAgent will wake this thread until automatic PR repair is allowed again."
          : "Auto-fix PR is saved but paused because background PR polling is off. Do not assume PwrAgent will wake this thread until polling is enabled."
        : this.backgroundPrPollingEnabled
          ? this.prAutoDispatchAllowed
            ? this.prAutoDispatchBudgetPaused
              ? "Background PR polling is active, but Auto-fix PR is paused because the profile's automatic repair budget is empty. Resume it from the safety notice when you are ready."
              : "Background PR polling is active, but Auto-fix PR is off for this thread. Use watch_thread_pull_request for a bounded one-shot success, failure, merge, or close notification instead of polling or creating a monitor thread."
            : "Background PR polling is active, but automatic PR repair is disabled globally in Git settings. Use watch_thread_pull_request for a bounded one-shot success, failure, merge, or close notification instead of polling or creating a monitor thread."
          : "Background PR polling and Auto-fix PR are off. PwrAgent will not wake this thread for PR status changes.";
    const projectSkippedKind = projectSkipsMergeConflicts ? "merge conflicts" : "failing CI";
    const handsOffPrs = forgeProject?.automation.handsOff
      ? primaryPrs.flatMap((pr) => {
        const match = this.prHandsOff(params, pr);
        return match ? [{ pr, match }] : [];
      })
      : [];
    const handsOffGuidance = handsOffPrs.map(({ pr, match }) => buildHandsOffGuidance({
      projectLabel: forgeProject!.label,
      pullRequest: `${pr.org}/${pr.repo}#${pr.number}`,
      match,
    }));
    // By URL: a fork and its upstream number their PRs independently.
    const handsOffUrls = new Set(handsOffPrs.map(({ pr }) => pr.url));
    // A PR switched off here left this thread's candidacy, so no election
    // explains it; say so rather than blame an older thread.
    const switchedOffPrs = autoFixEnabled
      ? primaryPrs.filter((pr) => pr.autoFixOff === true && !handsOffUrls.has(pr.url))
      : [];
    const switchedOffGuidance = switchedOffPrs.map((pr) =>
      `Auto-fix is switched off for ${pr.org}/${pr.repo}#${pr.number} in this thread, so PwrAgent will not start a repair turn for it here. Do not poll its CI or create a monitor in its place; the operator can switch it back on in the thread's Pull requests panel or the composer's Auto-fix menu.`);
    const everyPrSwitchedOff = primaryPrs.length > 0
      && primaryPrs.every((pr) => pr.autoFixOff === true || handsOffUrls.has(pr.url));
    const assessments = (await this.readPrReviewReadiness(params, primaryPrs, snapshots))
      .filter((entry) => !handsOffUrls.has(entry.prUrl));
    const reviewReadiness = assessments.map(({ coveragePending: _pending, ...entry }) => entry);
    const neverMerge = forgeProject && projectNeverMerges(forgeProject.automation) ? forgeProject.label : undefined;
    const mergeBranches = projectMergeBranches(forgeProject?.automation);
    const readinessGuidance = assessments
      .filter((entry) => entry.readiness !== "closed")
      .map((entry) => {
        const matchedPr = primaryPrs.find((pr) => pr.url === entry.prUrl);
        // A PR into a branch the project still merges into reads as in any project.
        const blocked = neverMerge && !projectMergesPullRequest(
          forgeProject?.automation,
          matchedPr?.baseRefName,
        );
        return describePrReviewReadiness({
          prNumber: entry.prNumber,
          readiness: entry.coveragePending ? "coverage_pending" : entry.readiness as Parameters<typeof describePrReviewReadiness>[0]["readiness"],
          ...(entry.headSha ? { headSha: entry.headSha } : {}),
          reviewed: entry.reviewed,
          ...(entry.openFindings !== undefined ? { openFindings: entry.openFindings } : {}),
          ...(blocked ? { neverMergeProject: neverMerge } : {}),
          ...(blocked && mergeBranches.length ? { mergeBranches } : {}),
          ...(matchedPr?.viewerCanMerge === false ? { noMergePermission: true } : {}),
        });
      });
    const automationGuidance = autoFixEnabled && forgeProject && projectBlocksAutoFix
      ? `Auto-fix PR is saved for this thread, but it is in ${forgeProject.label}, where ${forgeProject.automation.paused ? "forge activity is paused" : "Auto-fix is turned off in Forge Automation"}. PwrAgent will not start a repair turn. Do not poll CI or create a monitor in its place. Tell the operator, who can change it from the project menu: Forge Automation.`
      : factoryHoldGuidance ? factoryHoldGuidance
      : autoFixActive && forgeProject && (projectSkipsMergeConflicts || projectSkipsCiFailures)
        ? `${baseGuidance} ${forgeProject.label} skips ${projectSkippedKind} in Forge Automation, so PwrAgent will not start a repair turn for ${projectSkippedKind}.`
        : `${baseGuidance}${factoryRecoveryGuidance}`;
    // Readiness lines name the project only for PRs this thread owns offers
    // for; any other thread in a never-merge project still hears it, unless
    // every PR it shows targets a branch the project still merges into.
    const showsOnlyMergeablePrs = primaryPrs.length > 0
      && primaryPrs.every((pr) => projectMergesPullRequest(forgeProject?.automation, pr.baseRefName));
    const neverMergeGuidance = neverMerge && readinessGuidance.length === 0 && !showsOnlyMergeablePrs
      ? [buildProjectNeverMergeRefusal({ projectLabel: neverMerge, mergeBranches })]
      : [];
    const stackGuidance = await this.threadStackGuidance(primaryPrs, stackCheckoutSource);
    const stackLines = stackGuidance.map(({ text }) => text);
    const guidance = (stackGuidance.some(({ held }) => held)
      // Settling the stack would not lift a Factory hold, so name both.
      ? [...stackLines, ...(factoryHoldGuidance ? [factoryHoldGuidance] : []), ...handsOffGuidance, ...switchedOffGuidance, ...neverMergeGuidance]
      : [
        ...stackLines,
        ...handsOffGuidance,
        ...switchedOffGuidance,
        ...(everyPrSwitchedOff && !autoFixActive && switchedOffPrs.length > 0 ? [] : [automationGuidance]),
        ...readinessGuidance,
        ...neverMergeGuidance,
      ]).join(" ");
    return {
      backgroundPollingEnabled: this.backgroundPrPollingEnabled,
      autoFixAllowed: this.prAutoDispatchAllowed,
      autoFixEnabled,
      autoFixActive,
      ...(autoFixHold ? { autoFixHold } : {}),
      ...(overlay?.prAutoDispatchPending
        ? { autoFixPending: overlay.prAutoDispatchPending }
        : {}),
      ...(watches.length > 0 ? { watches } : {}),
      ...(reviewReadiness.length > 0 ? { reviewReadiness } : {}),
      ...this.readThreadForgeAutomationGates(params, primaryPrs),
      guidance,
    };
  }

  /** `prAutomation.forgeAutomation`: the rules, and what they make of each PR. */
  private readThreadForgeAutomationGates(
    ref: { backend: AppServerBackendKind; threadId: string },
    prs: PrSummary[],
  ): { forgeAutomation?: ThreadForgeAutomationGates } {
    const index = getProjectForgeAutomationIndex();
    const directoryKey = this.threadForgeDirectoryKey(ref);
    if (!directoryKey) return {};
    const automation = resolveProjectForgeAutomation(index.get(directoryKey));
    return {
      forgeAutomation: {
        project: index.label(directoryKey),
        handsOff: (automation.handsOff ?? []).map((rule) => ({ ...rule })),
        pullRequests: prs.map((pr) => {
          const match = findHandsOffMatch(automation, pr);
          return {
            url: pr.url,
            ...(pr.labels ? { labels: [...pr.labels] } : {}),
            ...(match ? {
              handsOff: {
                repository: match.rule.repository,
                ...(match.rule.label ? { label: match.rule.label } : {}),
                ...(match.label !== undefined ? { matchedLabel: match.label } : {}),
              },
            } : {}),
            ...(pr.autoFixOff ? { autoFixOff: true as const } : {}),
          };
        }),
      },
    };
  }

  private async threadStackGuidance(
    prs: PrSummary[], source: StackCheckoutSource,
  ): Promise<Array<{ text: string; held?: boolean }>> {
    if (!prs.length) return [];
    const readScope = this.createPrStackScopeReader(source);
    const scoped = await Promise.allSettled(prs.map((pr) => this.readPrStacks(pr, readScope)));
    return prs.flatMap((pr, offset) => {
      const result = scoped[offset]!;
      if (result.status === "rejected") {
        appServerLog.debug("could not read PR stack guidance", { pr: pr.url, error: String(result.reason) });
        return [{ text: `#${pr.number} is held while stack settlement is unavailable.`, held: true }];
      }
      const candidates = result.value;
      const stack = candidates.find((entry) => entry.layers.some((layer) => layer.pullRequest?.number === pr.number
        && stackDispatchBlock(layer))) ?? candidates[0];
      if (!stack) return [];
      const index = stack.layers.findIndex((layer) => layer.pullRequest?.number === pr.number);
      const layer = stack.layers[index]!;
      const hold = stackDispatchBlock(layer);
      if (hold) {
        const lower = hold.number === undefined ? hold.branch : `#${hold.number}`;
        const next = layer.heldBy
          ? `PwrAgent advances this layer after ${lower} settles and publishing is authorized.`
          : "PwrAgent checks the replacement head before acting on CI.";
        return [{ text: `#${pr.number} is held. ${describeStackAutomationBlock(hold)}. Don't rebase, fix CI, or push this layer now. ${next}`, held: true }];
      }
      const parent = layer.activeBase ? undefined : stack.layers[index - 1]?.pullRequest?.number;
      return [{ text: `#${pr.number} is layer ${index + 1} of ${stack.layers.length} in ${stack.inferred ? "inferred " : ""}stack ${stack.name}, with expected base ${layer.activeBase ?? layer.parent}${parent === undefined ? "" : ` (#${parent})`} and health ${layer.health.replaceAll("_", " ")}. Merge or enable auto-merge only after all lower layers have merged and the PR targets ${stack.trunk}.` }];
    });
  }

  async detachThreadPullRequest(
    request: DetachThreadPullRequestRequest,
  ): Promise<DetachThreadPullRequestResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      // PR attachments live on the owning instance; detaching locally
      // would only write a phantom row into the viewer's overlay store
      // that the next remote snapshot reverts.
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .detachThreadPullRequest(remoteRequest);
    }
    const backend = request.backend ?? "codex";
    const prKey = getPrStatusKey(request.pr);
    const currentPr = this.prStatusRegistry.get(prKey)?.pr;
    let overlay = await this.getOverlayStore().detachThreadPullRequest({
      backend,
      threadId: request.threadId,
      pr: request.pr,
    });
    // A row still stored under a renamed repository's old name is the same
    // PR; the client only saw its canonical chip.
    let cancelledWatches = 0;
    for (const alias of (overlay.prs ?? []).filter((pr) =>
      getPrStatusKey(pr) !== prKey
      && getPrStatusKey(this.prRepositoryAliases.canonicalize(normalizePrSummary(pr))) === prKey
    )) {
      overlay = await this.getOverlayStore().detachThreadPullRequest({
        backend,
        threadId: request.threadId,
        pr: alias,
      });
      cancelledWatches += await this.getOverlayStore().cancelThreadPrStatusWatchesForPr({
        backend,
        threadId: request.threadId,
        prKey: getPrStatusKey(alias),
        now: Date.now(),
      });
    }
    cancelledWatches += await this.getOverlayStore().cancelThreadPrStatusWatchesForPr({
      backend,
      threadId: request.threadId,
      prKey,
      now: Date.now(),
    });
    if (cancelledWatches > 0) {
      await this.publishPrWatchesUpdated([{ backend, threadId: request.threadId, prKey }]);
    }
    const prs = overlay.prs ?? [];
    await this.publishThreadPullRequestsUpdated({
      backend,
      threadId: request.threadId,
      prs,
      detachedPrs: overlay.detachedPrs ?? [],
    });
    await this.getPrAutoDispatchCoordinator().cancelPendingForPr({
      backend,
      threadId: request.threadId,
      prKey,
    });
    if (currentPr && this.backgroundPrPollingEnabled) {
      await this.handlePrAutoDispatchSnapshots(
        [currentPr],
        this.nextPrObservationTimestamp(),
        true,
      );
    }
    return {
      backend,
      threadId: request.threadId,
      detachedPrKeys: overlay.detachedPrKeys ?? [],
      prs,
    };
  }

  /**
   * Switch Auto-fix off, or back on, for one PR of a thread whose Auto-fix
   * stays on. The PR leaves the thread's candidacy, so the election either
   * hands it to another thread that holds it or leaves it unrepaired.
   */
  async setThreadPullRequestAutoFix(request: {
    backend: AppServerBackendKind;
    threadId: string;
    prKey: string;
    enabled: boolean;
  }): Promise<void> {
    const prKey = this.prRepositoryAliases.canonicalizeKey(request.prKey);
    const { state, changed } = await this.getOverlayStore().setThreadPullRequestAutoFixOff({
      backend: request.backend,
      threadId: request.threadId,
      matchesPrKey: (storedKey) => this.prRepositoryAliases.canonicalizeKey(storedKey) === prKey,
      off: !request.enabled,
    });
    if (!changed || !state) return;
    await this.publishThreadPullRequestsUpdated({
      backend: request.backend,
      threadId: request.threadId,
      prs: state.prs ?? [],
      detachedPrs: state.detachedPrs ?? [],
    });
    if (!request.enabled) {
      await this.getPrAutoDispatchCoordinator().cancelPendingForPr({
        backend: request.backend,
        threadId: request.threadId,
        prKey,
      });
    }
    const currentPr = this.prStatusRegistry.get(prKey)?.pr;
    if (currentPr && this.backgroundPrPollingEnabled) {
      await this.handlePrAutoDispatchSnapshots([currentPr], this.nextPrObservationTimestamp(), true);
    }
  }

  /** Hold watch election while a merge button's forge write is still in flight. */
  async runObservedThreadPullRequestMerge(
    thread: { backend: AppServerBackendKind; threadId: string },
    url: string,
    run: () => Promise<ThreadPullRequestMergeResult>,
  ): Promise<ThreadPullRequestMergeResult> {
    const ref = parsePullRequestReferenceUrl(url);
    if (!ref) throw new Error("That is not a pull request URL.");
    const key = this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(ref));
    if (this.prCardMerges.has(key)) throw new Error("A merge is already in progress for this pull request.");
    const pending: { transition?: PrStatusTransition } = {};
    this.prCardMerges.set(key, pending);
    let merged = false;
    try {
      const result = await run();
      if (result.mergedUrl) {
        merged = !result.alreadyMerged;
        await this.recordThreadPullRequestMerge(thread, url, result).catch((error: unknown) => {
          appServerLog.warn("could not record confirmed pull request merge", {
            prKey: key, error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      return result;
    } finally {
      this.prCardMerges.delete(key);
      if (pending.transition) {
        this.startMergeBuildWatch(pending.transition, merged ? buildThreadIdentityKey(thread.backend, thread.threadId) : undefined);
      }
    }
  }

  private async recordThreadPullRequestMerge(
    thread: { backend: AppServerBackendKind; threadId: string },
    requestedUrl: string,
    merge: Extract<ThreadPullRequestMergeResult, { mergedUrl: string }>,
  ): Promise<void> {
    await this.loadPrStatusRegistry();
    const overlay = await this.getOverlayStore().getThreadOverlayState(thread);
    const ref = parsePullRequestReferenceUrl(merge.mergedUrl)!;
    const identity = { provider: ref.provider, org: ref.org, repo: ref.repo, number: ref.number, url: ref.url };
    const key = getPrStatusKey(identity);
    const requested = parsePullRequestReferenceUrl(requestedUrl)!;
    const requestedKey = this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(requested));
    const current = this.prStatusRegistry.get(key)?.pr;
    const previous = current ?? this.prStatusRegistry.get(requestedKey)?.pr
      ?? this.canonicalizePrs(overlay?.prs ?? []).find((pr) => getPrStatusKey(pr) === requestedKey)
      ?? { ...identity, state: "unknown" as const };
    if (requestedKey !== key) this.learnPullRequestRepository(requestedUrl, { ...previous, ...identity });
    if (current?.lifecycleState === "merged") {
      this.dismissTerminalPullRequestTodos([current]);
      return;
    }
    if (!current) this.rememberPrStatuses([{ ...previous, ...identity }], 0, "merge-card-attachment");
    const observedAt = this.nextPrObservationTimestamp();
    const { changed } = this.rememberPrStatuses([{
      ...previous, ...identity, lifecycleState: "merged", mergeQueue: undefined,
      ...(!merge.alreadyMerged ? { mergedAt: Date.now() } : {}),
    }], observedAt, "in-app-merge", { skipMergeBuildWatch: merge.alreadyMerged });
    if (!changed.length) return;
    // Other forge consumers can do their own follow-up reads after the
    // mutation. The status event and cache need only the successful write.
    void this.handlePrAutoDispatchSnapshots(changed, observedAt).catch((error: unknown) => {
      appServerLog.warn("pull request merge follow-up failed", { prKey: key, error: String(error) });
    });
    void this.threadDependencyCoordinator?.handlePrEvent([ref.url])
      .catch((error: unknown) => appServerLog.warn("thread dependency evaluation failed", { error: String(error) }));
    await Promise.all([
      this.writePrStatusesToCache(changed, observedAt),
      this.publishPullRequestStatusUpdates({ backend: thread.backend, prs: changed }),
    ]);
  }

  private rememberPrStatuses(
    prs: PrSummary[],
    fetchedAt: number,
    source: string,
    options: {
      skipMergeBuildWatch?: boolean;
      fetchedAtByKey?: ReadonlyMap<string, number>;
      transcriptOnlyPrs?: PrSummary[];
      deferTerminalTodoDismissal?: boolean;
      liveRead?: boolean;
    } = {},
  ): PrStatusObservations {
    const accepted: PrSummary[] = [];
    const stackObservations: PrSummary[] = [];
    const changed: PrSummary[] = [];
    const cacheChanged: PrSummary[] = [];
    const stackBaseChanged: PrSummary[] = [];
    const transitions: PrStatusTransition[] = [];
    let terminal: Map<string, DependencyThreadSnapshot["prs"][number]> | undefined;
    const staleKeys: string[] = [];
    const labelChangedKeys: string[] = [];
    const endedChanged = new Set<string>();
    let outageCheckedAtAdvanced = false;
    for (const observed of prs) {
      const normalized = stripPrLinkedDirectoryPaths(observed);
      const key = getPrStatusKey(normalized);
      const prFetchedAt = options.fetchedAtByKey?.get(key) ?? fetchedAt;
      const current = this.prStatusRegistry.get(key);
      if (current && isStalePrStatus(current, normalized, prFetchedAt)) {
        staleKeys.push(key);
        continue;
      }
      // Inspect the original hint for changes in size or order even while
      // serving the last complete list. Rejected stale polls cannot refresh it.
      stackObservations.push(normalized);
      const pr = withGithubForgeStack(stabilizeGithubPrMergeState(current?.pr, normalized));
      const summaryChanged = !current || !prSummariesEqual([current.pr], [pr]);
      if (summaryChanged || pr.baseSha !== current.pr.baseSha) {
        const transition = computePrStatusTransition(current?.pr, pr);
        if (transition) {
          if (!isBaseOnlyTransition(transition)) transition.threadKeys = this.findThreadKeysForPrKey(key);
          transitions.push(transition);
        }
      }
      if (summaryChanged) {
        changed.push(pr);
        // Capture accepted terminal edges before a later observation can reopen the PR.
        if (this.threadDependencyCoordinator && prFetchedAt > 0) {
          const lifecycle = resolveLifecycleState(pr);
          if (lifecycle !== "open" && (!current || resolveLifecycleState(current.pr) !== lifecycle)) {
            terminal ??= new Map();
            terminal.set(this.prRepositoryAliases.canonicalizeUrl(pr.url), { pr, fetchedAt: prFetchedAt });
          }
        }
        cacheChanged.push(pr);
        // Labels move no readiness field, but they can make a PR hands-off,
        // which withdraws its offer cards or lets them return.
        if (current && JSON.stringify(current.pr.labels ?? null) !== JSON.stringify(pr.labels ?? null)) {
          labelChangedKeys.push(key);
        }
        if (current && isTerminalPullRequest(current.pr) !== isTerminalPullRequest(pr)) {
          endedChanged.add(key);
        }
      } else if (pr.baseSha !== current.pr.baseSha) {
        // A confirmed result applies to this base tip after a restart too.
        if (confirmedGithubPrMergeState(pr)) cacheChanged.push(pr);
        // The cached ancestry proof for native stacks uses the exact base.
        if (pr.lifecycleState === "open" && pr.githubStack) stackBaseChanged.push(pr);
      }
      const checkedAt = options.liveRead && prFetchedAt > 0
        ? Math.max(current?.checkedAt ?? 0, prFetchedAt)
        : current?.checkedAt;
      if (
        options.liveRead
        && prFetchedAt > 0
        && checkedAt !== current?.checkedAt
        && this.prGraphqlClient?.getHostOutage(pr.provider)
      ) {
        outageCheckedAtAdvanced = true;
      }
      this.prStatusRegistry.set(key, {
        ...current,
        pr,
        fetchedAt: prFetchedAt,
        ...(checkedAt !== undefined ? { checkedAt } : {}),
      });
      accepted.push(pr);
    }
    this.applyPrStatusesToAttachments(accepted);
    if (terminal) {
      void this.threadDependencyCoordinator?.handleTerminalPrObservations(terminal)
        .catch((error: unknown) => appServerLog.warn("thread dependency evaluation failed", { error: String(error) }));
    }
    const transcriptPrs = options.transcriptOnlyPrs ? [...accepted, ...options.transcriptOnlyPrs] : accepted;
    if (options.liveRead && !outageCheckedAtAdvanced && options.transcriptOnlyPrs?.length) {
      for (const pr of options.transcriptOnlyPrs) {
        const key = getPrStatusKey(pr);
        const prFetchedAt = options.fetchedAtByKey?.get(key) ?? fetchedAt;
        if (
          prFetchedAt > 0
          && prFetchedAt > (this.transcriptPrSubscriptions.getCachedCheckedAt(key) ?? 0)
          && this.prGraphqlClient?.getHostOutage(pr.provider)
        ) {
          outageCheckedAtAdvanced = true;
          break;
        }
      }
    }
    this.transcriptPrSubscriptions.observe(transcriptPrs, fetchedAt, options.fetchedAtByKey, {
      liveRead: options.liveRead,
    });
    if (outageCheckedAtAdvanced) {
      // A poll that partially succeeded (for example batch 1 succeeded and batch 2
      // or a status-context follow-up failed) triggers onOutageStateChange before
      // rememberPrStatuses updates checkedAt. Republish once with the new times.
      this.publishPullRequestPollingHealth();
    }
    if (!options.deferTerminalTodoDismissal) {
      this.dismissTerminalPullRequestTodos(transcriptPrs);
    }
    this.githubForgeStackDiscovery.observe(stackObservations);
    if (staleKeys.length > 0) {
      // Losing to a newer registry entry is ordinary bookkeeping: cache loads
      // and overlay seeds observe at timestamp 0, so every known PR reports one.
      // A single bounded debug line keeps the detail reachable through
      // Help -> Logs without burying the startup log under a line per PR.
      appServerLog.debug("pr status observations ignored as stale", {
        source,
        observedAt: fetchedAt,
        staleCount: staleKeys.length,
        prKeys: staleKeys.slice(0, STALE_PR_OBSERVATION_LOG_SAMPLE),
      });
    }
    if (transitions.length > 0) {
      this.emitPrStatusTransitions(transitions, { observedAt: fetchedAt, source }, options.fetchedAtByKey);
      if (!options.skipMergeBuildWatch) this.armMergeBuildWatches(transitions);
    }
    if (labelChangedKeys.length > 0) this.prReviewOfferCoordinator?.reevaluate(labelChangedKeys);
    this.publishPrAutoFixPrEndedChanges(endedChanged);
    return { accepted, changed, cacheChanged, ...(stackBaseChanged.length ? { stackBaseChanged } : {}) };
  }

  /**
   * `[git] watch_merge_builds`: a PR this instance watched just merged, so
   * one eligible local thread watches the build of its merge commit and
   * wakes only if that build fails. Only a merge seen happening arms one. A
   * merged PR loaded from cache or found later has no transition, and a
   * merge older than a few hours is left alone.
   */
  private armMergeBuildWatches(transitions: readonly PrStatusTransition[]): void {
    const merged = transitions.filter((transition) => transition.changed.lifecycleState?.to === "merged"
      && (transition.pr.mergedAt === undefined || Date.now() - transition.pr.mergedAt < MERGE_BUILD_ARM_MAX_AGE_MS));
    if (!merged.length || !getAppStateMode() || !this.ownerNavigationActive) return;
    for (const transition of merged) {
      const pending = this.prCardMerges.get(transition.prKey)
        ?? this.prRepositoryAliases.equivalentStatusKeys(transition.prKey)
          .map((key) => this.prCardMerges.get(key)).find(Boolean);
      if (pending) pending.transition = transition;
      else this.startMergeBuildWatch(transition);
    }
  }

  private startMergeBuildWatch(transition: PrStatusTransition, preferredThreadKey?: string): void {
    void this.electMergeBuildWatch(transition, preferredThreadKey).catch((error: unknown) =>
      appServerLog.warn("merge build watch could not be armed", {
        prKey: transition.prKey, error: error instanceof Error ? error.message : String(error),
      }));
  }

  private async electMergeBuildWatch(transition: PrStatusTransition, preferredThreadKey?: string): Promise<void> {
    const ordered = new Set([...(preferredThreadKey ? [preferredThreadKey] : []), ...transition.threadKeys.toSorted()]);
    const globalDefault = getDesktopSettingsService().resolveWatchMergeBuilds();
    const registry = getDesktopBackendRegistry();
    for (const threadKey of ordered) {
      const identity = parseThreadIdentityKey(threadKey);
      if (!identity || registry.getThreadInfo(identity)?.archived === true) continue;
      if (!projectWatchesMergeBuilds(this.threadKeyForgeAutomation(threadKey), globalDefault)) continue;
      const result = await this.getThreadDependencyCoordinator().armMergeBuild(
        identity, { url: transition.url, title: transition.title });
      if (result === "armed") appServerLog.info("merge build watch armed", { prKey: transition.prKey, threadId: identity.threadId });
      if (result !== "ineligible") return;
    }
  }

  private nextPrObservationTimestamp(): number {
    const observedAt = Math.max(
      Date.now(),
      this.lastPrObservationTimestamp + 1,
    );
    this.lastPrObservationTimestamp = observedAt;
    return observedAt;
  }

  /**
   * Subscribe to PR status transitions without coupling consumers to polling.
   * Returns an unsubscribe function.
   */
  onPrStatusTransition(listener: PrStatusTransitionListener, options?: { includeBaseOnly?: boolean }): () => void {
    this.prStatusTransitionListeners.set(listener, options?.includeBaseOnly === true);
    return () => {
      this.prStatusTransitionListeners.delete(listener);
    };
  }

  private emitPrStatusTransitions(
    transitions: PrStatusTransition[],
    observation: { observedAt: number; source: string },
    fetchedAtByKey?: ReadonlyMap<string, number>,
  ): void {
    for (const transition of transitions) {
      const baseOnly = isBaseOnlyTransition(transition);
      if (!baseOnly) {
        appServerLog.info(
          "pr status transition",
          {
            ...summarizePrStatusTransition(transition),
            ...observation,
            observedAt: fetchedAtByKey?.get(transition.prKey) ?? observation.observedAt,
          },
        );
        this.prReviewOfferCoordinator?.handleTransition(transition);
      }
      for (const [listener, includeBaseOnly] of this.prStatusTransitionListeners) {
        if (baseOnly && !includeBaseOnly) continue;
        try {
          listener(transition);
        } catch (error) {
          appServerLog.warn("pr status transition listener failed", {
            prKey: transition.prKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  /** Resolve only primary visible attachments; detached and informational links never qualify. */
  private findThreadKeysForPrKey(prKey: string): string[] {
    return [...(this.primaryPrThreadsByKey.get(prKey) ?? [])];
  }

  /**
   * Primary attachments retain authority even after the PR becomes terminal.
   * A secondary attachment owns status only during its explicit merge wait,
   * including the interval between merge and build completion.
   */
  isPullRequestLocallyMonitored(prKey: string): boolean {
    if (this.primaryPrThreadsByKey.has(prKey)) return true;
    if (!this.backgroundPrPollingEnabled) return false;
    for (const threadKey of this.explicitGithubThreadsByKey.get(prKey) ?? []) {
      this.secondaryMergeWaits ??= this.secondaryMergeBuildKeys();
      if (this.secondaryMergeWaits.get(threadKey)?.has(prKey) && this.canMonitorSecondaryPr(threadKey)) return true;
    }
    return false;
  }

  private canMonitorSecondaryPr(threadKey: string, project = this.threadKeyForgeAutomation(threadKey)): boolean {
    const identity = parseThreadIdentityKey(threadKey);
    return !!identity && !this.settledNavigationThreadKeys.has(threadKey)
      && projectAllowsForgePolling(project) && projectAllowsPrWatches(project)
      && getDesktopBackendRegistry().getThreadInfo(identity)?.archived !== true;
  }

  private async loadPrStatusRegistry(): Promise<void> {
    if (this.prStatusRegistryLoaded) {
      return;
    }
    if (!this.prStatusRegistryLoadPromise) {
      this.prStatusRegistryLoadPromise = (async () => {
        const entries = await this.getOverlayStore().readPrStatusCache();
        for (const entry of Object.values(entries)) {
          this.rememberPrStatuses([entry.pr], entry.fetchedAt, "pr-status-cache", { deferTerminalTodoDismissal: true });
        }
        this.prStatusRegistryLoaded = true;
        this.reconcileOpenMergeTodosWithKnownTerminalPrs();
      })();
    }
    const loadPromise = this.prStatusRegistryLoadPromise;
    try {
      await loadPromise;
    } finally {
      if (this.prStatusRegistryLoadPromise === loadPromise) {
        this.prStatusRegistryLoadPromise = undefined;
      }
    }
  }

  /** Identical observations can advance freshness while a changed status is awaiting delivery. */
  private matchingPrStatus(pr: PrSummary): PrStatusRegistryEntry | undefined {
    const key = this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(pr));
    const current = this.prStatusRegistry.get(key);
    return current && prSummariesEqual([current.pr], [withGithubForgeStack(stripPrLinkedDirectoryPaths(pr))]) ? current : undefined;
  }

  private async writePrStatusesToCache(
    prs: PrSummary[],
    fetchedAt: number,
    fetchedAtByKey?: ReadonlyMap<string, number>,
  ): Promise<void> {
    const entries: PrStatusCacheEntry[] = prs.flatMap((pr) => {
      const current = this.matchingPrStatus(pr);
      const prFetchedAt = fetchedAtByKey?.get(getPrStatusKey(pr)) ?? fetchedAt;
      if (!current || current.fetchedAt < prFetchedAt) return [];
      // Keep this observation's timestamp. The cache's own ordering guard
      // drops the write if an agreeing, fresher result is already durable.
      return [{ provider: current.pr.provider, prKey: getPrStatusKey(current.pr), fetchedAt: prFetchedAt, pr: current.pr }];
    });
    if (entries.length) await this.getOverlayStore().writePrStatusCacheEntries(entries);
  }

  /**
   * Rows under the forge's repository name with the registry's status, one per
   * PR. A row stored under a renamed repository's old name and the same PR
   * under the new name share one key here, so they merge: the first keeps its
   * position, attachment intent and directory provenance are united.
   */
  private canonicalizePrs(prs: PrSummary[]): PrSummary[] {
    const merged: PrSummary[] = [];
    const renamed: boolean[] = [];
    const indexes = new Map<string, number>();
    for (const pr of prs) {
      const stored = normalizePrSummary(pr);
      const aliased = this.prRepositoryAliases.canonicalize(stored);
      const normalized = aliased === stored ? stored : normalizePrSummary(aliased);
      const key = getPrStatusKey(normalized);
      const status = this.prStatusRegistry.get(key)?.pr;
      const row = status
        ? normalizePrSummary({
            ...status,
            linkedDirectoryPaths: normalized.linkedDirectoryPaths,
            ...pullRequestAttachmentIntent(normalized),
          })
        : withGithubForgeStack(normalized);
      const existingIndex = indexes.get(key);
      if (existingIndex === undefined) {
        indexes.set(key, merged.length);
        merged.push(row);
        renamed.push(aliased !== stored);
        continue;
      }
      const existing = merged[existingIndex]!;
      // Without a registry status, a row the forge stored under the current
      // name is fresher than one rewritten from an old name.
      const base = renamed[existingIndex] && aliased === stored ? row : existing;
      renamed[existingIndex] = renamed[existingIndex]! && aliased !== stored;
      merged[existingIndex] = normalizePrSummary({
        ...base,
        linkedDirectoryPaths: mergeLinkedDirectoryPaths(
          existing.linkedDirectoryPaths,
          row.linkedDirectoryPaths,
        ),
        ...pullRequestAttachmentIntent(existing, row),
      });
    }
    return merged;
  }

  /**
   * Whether a write would move a thread's stored rows or detached keys to the
   * forge's repository names. Detached rows are left out: they keep the name
   * they were detached under, and their keys carry the decision.
   */
  private storedPrsNeedRename(state: ThreadOverlayState | undefined): boolean {
    if (!state || !this.prRepositoryAliases.hasRenames()) return false;
    return (state.prs ?? []).some((pr) =>
      getPrStatusKey(this.prRepositoryAliases.canonicalize(normalizePrSummary(pr))) !== getPrStatusKey(pr)
    ) || (state.detachedPrKeys ?? []).some((key) => {
      const folded = key.trim().toLowerCase();
      return this.prRepositoryAliases.canonicalizeKey(folded) !== folded;
    });
  }

  /** Store option that keeps detachments recorded under a renamed repository's old name. */
  private detachedPrKeyCanonicalizer(): { canonicalizePrKey?: (key: string) => string } {
    return this.prRepositoryAliases.hasRenames()
      ? { canonicalizePrKey: (key) => this.prRepositoryAliases.canonicalizeKey(key) }
      : {};
  }

  /** Record what the forge answered for a by-URL fetch. */
  private learnPullRequestRepository(requestedUrl: string, returned: PrSummary | undefined): void {
    if (!this.prRepositoryAliases.learn(requestedUrl, returned)) return;
    this.prRepositoryAliasGeneration += 1;
    // A thread's primary PRs can now include rows under either name.
    for (const [threadKey, attachment] of this.attachedPrsByThreadKey) {
      this.setThreadPrAttachment(threadKey, attachment);
    }
    // The poller no longer fetches a merged or closed PR, so a merge watch
    // saved under the old name needs its cached status offered again. A poll
    // can learn several renames at once; one retry scan covers them all.
    if (!this.prRenameRetryQueued) {
      this.prRenameRetryQueued = true;
      queueMicrotask(() => {
        this.prRenameRetryQueued = false;
        this.reconcileOpenMergeTodosWithKnownTerminalPrs();
        void this.retryPendingPrTerminalWatches().catch((error) => {
          appServerLog.warn("pr terminal watch retry after a repository rename failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      });
    }
    const requested = parsePullRequestReferenceUrl(requestedUrl);
    appServerLog.info("forge answered a pull request under another repository name", {
      requested: requested ? `${requested.provider}/${requested.org}/${requested.repo}` : requestedUrl,
      canonical: returned?.url,
    });
  }

  /**
   * Fetch a single PR by URL from its forge for auto-attaching or hydrating a
   * watch. Uses the shared forge budget and teaches any learned repository rename.
   */
  private async fetchPullRequestByUrlForAttach(params: {
    url: string;
    cwd?: string;
  }): Promise<PrSummary | undefined> {
    const requested = parsePullRequestReferenceUrl(params.url);
    if (!requested) return undefined;
    const requestedKind = requested.kind ?? getForgeHostRegistry().resolveHostKind(requested.provider) ?? "github";
    const attachBucketKey = forgeHostBucketKey(requestedKind, requested.provider);
    if (!this.takePrPollingToken("Agent PR attach", [], [], 0, attachBucketKey)) return undefined;
    const pr = await this.getPrFetcher().fetchPullRequestByUrl({
      cwd: params.cwd ?? os.homedir(),
      url: params.url,
    });
    this.learnPullRequestRepository(params.url, pr);
    return pr;
  }

  /**
   * Ask the forge which repository a PR URL names now, for an attach. One
   * by-URL fetch from the shared budget; undefined when it cannot answer.
   */
  async resolvePullRequestReference(params: {
    url: string;
    cwd?: string;
  }): Promise<PullRequestReferenceIdentity | undefined> {
    const requested = parsePullRequestReferenceUrl(params.url);
    if (!requested) return undefined;
    const known = parsePullRequestReferenceUrl(this.prRepositoryAliases.canonicalizeUrl(params.url));
    if (known && (known.org !== requested.org || known.repo !== requested.repo)) {
      return known;
    }
    const pr = await this.fetchPullRequestByUrlForAttach(params);
    const answered = parsePullRequestReferenceUrl(pr?.url);
    return answered
      && answered.provider === requested.provider
      && answered.number === requested.number
      ? answered
      : undefined;
  }

  /**
   * A stored PR URL under the repository name the forge reports now. Asks the
   * forge at most once per URL per session, or again after a failed answer,
   * because learned names live in memory and a reference saved under an old
   * name has nothing else to learn it from after a restart.
   */
  private async resolveCurrentPullRequestUrl(url: string, cwd?: string): Promise<string | undefined> {
    const known = this.prRepositoryAliases.canonicalizeUrl(url);
    if (known !== url) return known;
    const now = Date.now();
    const cached = this.prReferenceResolutions.get(url);
    if (cached && (cached.answered || now - cached.askedAt < PR_REFERENCE_RETRY_MS)) {
      return await cached.result;
    }
    const entry = {
      askedAt: now,
      answered: false,
      result: this.resolvePullRequestReference({ url, ...(cwd ? { cwd } : {}) })
        .then((identity) => identity ? this.prRepositoryAliases.canonicalizeUrl(url) : undefined)
        .catch(() => undefined),
    };
    this.prReferenceResolutions.set(url, entry);
    const result = await entry.result;
    entry.answered = result !== undefined;
    return result;
  }

  /**
   * Move stored watch keys to the repository names the forge has answered
   * with, once per learned rename. Status snapshots carry the new name and a
   * claim matches its key exactly.
   */
  private syncPrStatusWatchKeys(): Promise<void> {
    const run = this.prWatchKeySync.then(async () => {
      const generation = this.prRepositoryAliasGeneration;
      if (generation === this.prWatchKeysGeneration) return;
      try {
        const moved = await this.getOverlayStore().canonicalizeThreadPrStatusWatchKeys({
          canonicalizePrKey: (key) => this.prRepositoryAliases.canonicalizeKey(key),
          canonicalizePrUrl: (url) => this.prRepositoryAliases.canonicalizeUrl(url),
          now: Date.now(),
        });
        this.prWatchKeysGeneration = generation;
        if (moved > 0) {
          appServerLog.info("pr status watches moved to a renamed repository", { watchCount: moved });
        }
      } catch (error) {
        // Claims still run; the next one tries the move again.
        appServerLog.warn("pr status watch rename failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    this.prWatchKeySync = run;
    return run;
  }

  /**
   * Ask the forge about watches whose PR is attached to their thread only
   * under another repository name. Stored rows and status snapshots already
   * use a renamed repository's new name, so after a restart a watch saved
   * under the old one has nothing else to learn the rename from.
   */
  private async resolveRenamedPrWatchRepositories(): Promise<void> {
    if (!this.backgroundPrPollingEnabled) return;
    const store = this.getOverlayStore();
    const watches = await store.listAllActiveThreadPrStatusWatches();
    if (watches.length === 0) return;
    await this.loadPrStatusRegistry();
    const asked = new Set<string>();
    // A thread usually holds a CI watch and a merge watch for the same PR.
    const rowsByThread = new Map<string, PrSummary[]>();
    for (const watch of watches) {
      if (asked.has(watch.prUrl)) continue;
      const prKey = this.prRepositoryAliases.canonicalizeKey(watch.prKey);
      const threadKey = buildThreadIdentityKey(watch.backend, watch.threadId);
      let rows = rowsByThread.get(threadKey);
      if (!rows) {
        const overlay = await store.getThreadOverlayState({ backend: watch.backend, threadId: watch.threadId });
        rows = this.canonicalizePrs(overlay?.prs ?? []);
        rowsByThread.set(threadKey, rows);
      }
      if (rows.some((pr) => getPrStatusKey(pr) === prKey)) continue;
      const renamed = rows.find((pr) =>
        isSameNumberInAnotherRepository(pr.url, this.prRepositoryAliases.canonicalizeUrl(watch.prUrl))
      );
      if (!renamed) continue;
      asked.add(watch.prUrl);
      await this.resolveCurrentPullRequestUrl(watch.prUrl, renamed.linkedDirectoryPaths?.[0]);
    }
  }

  /**
   * Project stored PR rows through the canonical status registry,
   * loading it from `pr_status_cache` first so this works even when no
   * window has driven a lookup yet. Injected into the backend registry,
   * which serves both thread inspection and the navigation snapshot the
   * federation/messaging bridge hands to remote viewers.
   */
  async canonicalizeStoredPullRequests(
    prs: PrSummary[],
    demand?: PrAttachmentDemand,
    verifyAttachments = true,
  ): Promise<PrSummary[]> {
    await this.loadPrStatusRegistry();
    const canonical = this.canonicalizePrs(prs);
    return verifyAttachments ? await this.filterStoredDiscoveredPrs(canonical, demand) : canonical;
  }

  private mergePrHistory(
    existingPrs: PrSummary[],
    discoveredPrs: PrSummary[],
  ): PrSummary[] {
    const merged = this.canonicalizePrs(existingPrs);
    const indexes = new Map<string, number>();
    merged.forEach((pr, index) => {
      indexes.set(getPrStatusKey(pr), index);
    });

    for (const pr of this.canonicalizePrs(discoveredPrs)) {
      const key = getPrStatusKey(pr);
      const existingIndex = indexes.get(key);
      if (existingIndex === undefined) {
        indexes.set(key, merged.length);
        merged.push(pr);
      } else {
        const existing = merged[existingIndex];
        merged[existingIndex] = normalizePrSummary({
          ...pr,
          linkedDirectoryPaths: mergeLinkedDirectoryPaths(
            existing?.linkedDirectoryPaths,
            pr.linkedDirectoryPaths,
          ),
          ...pullRequestAttachmentIntent(existing, pr),
        });
      }
    }

    return merged;
  }

  private seedPrStatusRegistryFromThreads(
    threads: NavigationSnapshot["threads"],
  ): void {
    let seeded = false;
    for (const thread of threads) {
      if (!thread.prs?.length) {
        continue;
      }
      seeded = true;
      this.rememberPrStatuses(thread.prs, 0, "navigation-overlay", { deferTerminalTodoDismissal: true });
    }
    if (seeded) this.reconcileOpenMergeTodosWithKnownTerminalPrs();
  }

  private applyCanonicalPrStatuses(
    threads: NavigationSnapshot["threads"],
  ): { threads: NavigationSnapshot["threads"]; changed: boolean } {
    let changed = false;
    const canonicalThreads = threads.map((thread) => {
      if (!thread.prs?.length) {
        return thread;
      }
      const prs = this.canonicalizePrs(thread.prs);
      if (prSummariesEqual(thread.prs, prs)) {
        return thread;
      }
      changed = true;
      return { ...thread, prs };
    });

    return { threads: canonicalThreads, changed };
  }

  private async publishThreadPullRequestsUpdated(params: {
    backend: AppServerBackendKind;
    threadId: string;
    prs: PrSummary[];
    detachedPrs?: PrSummary[];
    primaryRepoKey?: string;
  }): Promise<void> {
    await this.rememberThreadPrAttachmentUpdate(params);
    const worktreePath = this.rememberPublishedPrCommitShasForThread({
      ...params,
      prs: params.prs,
      detachedPrs: params.detachedPrs,
    });
    if (worktreePath) {
      getDesktopBackendRegistry().invalidateWorktreeWorkingState(worktreePath);
      void this.loadThreadGitWorkingStateCache().then(() => {
        this.startWorktreeWorkingStateRefresh({
          worktreePaths: [worktreePath],
          force: true,
        });
      });
    }
    await getDesktopBackendRegistry().publishLocalEvent({
      backend: params.backend,
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: params.threadId,
          prs: params.prs,
        },
      },
    });
  }

  /**
   * A GitHub stack's member list arrived. Its members' rows project the stack
   * from it, so tell the windows showing them to read their stacks again.
   */
  private publishGithubForgeStackLearned(stack: GithubForgeStack, previous?: GithubForgeStack): void {
    // Stack keys use host:owner/repo, status keys use host/owner/repo.
    const separator = stack.repository.lastIndexOf(":");
    const repository = stack.repository.slice(0, separator) + "/" + stack.repository.slice(separator + 1);
    const members = new Set(stack.layers.map((layer) => layer.number));
    for (const layer of previous?.layers ?? []) members.add(layer.number);
    const byBackend = new Map<AppServerBackendKind, PrSummary[]>();
    const invalidate = new Set<AppServerBackendKind>();
    const updates: PrSummary[] = [];
    for (const number of members) {
      const key = `${repository}#${number}`;
      const entry = this.prStatusRegistry.get(key);
      if (!entry) continue;
      const pr = withGithubForgeStack(entry.pr);
      // Membership is independent of checks, freshness and lifecycle. Install
      // every position before any subscriber can read the registry.
      if (pr !== entry.pr) {
        this.prStatusRegistry.set(key, { ...entry, pr });
        updates.push(pr);
      }
      const backends = new Set<AppServerBackendKind>();
      for (const threadKey of this.attachedThreadsByPrKey.get(key) ?? []) {
        const backend = this.attachedPrsByThreadKey.get(threadKey)?.backend;
        if (backend) backends.add(backend);
      }
      const monitored = this.isPullRequestLocallyMonitored(key);
      for (const backend of backends) {
        if (!monitored) {
          invalidate.add(backend);
          continue;
        }
        const prs = byBackend.get(backend) ?? [];
        prs.push(pr);
        byBackend.set(backend, prs);
      }
    }
    this.applyPrStatusesToAttachments(updates);
    // A status event replaces matching peer chips too. Invalidate only the
    // stack projection when the peer owns status, once per affected backend.
    for (const backend of invalidate) {
      void getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: { method: "navigation/invalidated", params: { sourceMethod: NAVIGATION_STACK_MEMBERSHIP_UPDATED_METHOD } },
      }).catch((error: unknown) => appServerLog.warn("could not invalidate stack membership", {
        stack: stack.number, error: String(error),
      }));
    }
    for (const [backend, prs] of byBackend) {
      void this.publishPullRequestStatusUpdates({ backend, prs }).catch((error: unknown) =>
        appServerLog.warn("could not publish a GitHub stack's members", {
          stack: stack.number, error: error instanceof Error ? error.message : String(error),
        }));
    }
  }

  private async publishPullRequestStatusUpdates(params: {
    backend: AppServerBackendKind;
    prs: PrSummary[];
    stackAlreadyObserved?: boolean;
  }): Promise<void> {
    // Persistence may have yielded to a newer status observation.
    const current = params.prs.flatMap((pr) => this.matchingPrStatus(pr)?.pr ?? []);
    // A poll evaluates the open layers and merged parents as one batch before
    // publishing its status events. Other status sources enter here.
    if (!params.stackAlreadyObserved) this.queueStackAdvance(current.filter((pr) => pr.lifecycleState === "merged"));
    await Promise.all(
      current.map(async (pr) => {
        const prKey = getPrStatusKey(pr);
        const aliases = this.prRepositoryAliases.equivalentStatusKeys(prKey);
        await getDesktopBackendRegistry().publishLocalEvent({
          backend: params.backend,
          ...(aliases.length ? { navigationPullRequestKeyAliases: aliases } : {}),
          notification: {
            method: "pullRequest/status/updated",
            params: {
              prKey,
              pr,
            },
          },
        });
      }),
    );
  }

  /**
   * Renderer tells us which threads are selected / on screen. Their PRs move to
   * the poller's fast tier; everything else backs off. Cheap and idempotent —
   * the renderer debounces, and this only swaps a Set. Each window's focus is
   * tracked under its webContents id so windows don't clobber each other.
   */
  setPullRequestPollingFocus(
    request: SetPullRequestPollingFocusRequest,
    senderKey = 0,
  ): void {
    this.prPollingFocus.set(senderKey, request.threadKeys);
    const now = Date.now();
    for (const key of request.threadKeys) {
      this.prDiscoveryAccessByThreadKey.set(key, Math.max(now, this.prDiscoveryAccessByThreadKey.get(key) ?? 0));
    }
  }

  /** Drop a closed window's focus so its threads leave the fast tier. */
  clearPullRequestPollingFocusForSender(senderKey: number): void {
    this.prPollingFocus.clearSender(senderKey);
  }

  setTranscriptPullRequests(
    request: SetTranscriptPullRequestsRequest,
    senderKey: number,
    publish: (statuses: TranscriptPullRequestStatuses) => void,
  ): TranscriptPullRequestStatuses {
    const snapshot = this.transcriptPrSubscriptions.set(senderKey, request, publish);
    this.transcriptPrSubscriptions.requestRefresh(this.refreshTranscriptPrTargets);
    return snapshot;
  }

  private readonly refreshTranscriptPrTargets = async (): Promise<void> => {
    await Promise.all([this.loadPrStatusRegistry(), this.threadPullRequestLookup.loadPrLookupRegistry()]);
    if (!this.transcriptPrSubscriptions.hasSubscribers) return;
    this.ensurePrPollingSchedulerStarted();
    await this.prPollingScheduler?.tick(this.pendingTranscriptPrTargets);
  };

  private readonly pendingTranscriptPrTargets = (): PrPollTarget[] =>
    this.transcriptPrSubscriptions.pendingTargets().map((target) => this.hydrateTranscriptPrTarget(target));

  private hydrateTranscriptPrTarget(target: PrPollTarget): PrPollTarget {
    const threadKey = this.primaryPrThreadsByKey.get(target.prKey)?.values().next().value;
    const attachment = threadKey ? this.attachedPrsByThreadKey.get(threadKey) : undefined;
    if (attachment) this.prPollBackendByKey.set(target.prKey, attachment.backend);
    const known = this.prStatusRegistry.get(target.prKey);
    if (known && known.fetchedAt > (target.fetchedAt ?? 0)) {
      this.transcriptPrSubscriptions.observe([known.pr], known.fetchedAt, undefined, {
        checkedAt: known.checkedAt,
      });
      return { ...target, pr: known.pr, fetchedAt: known.fetchedAt };
    }
    return target;
  }

  clearTranscriptPullRequestsForSender(senderKey: number): void {
    this.transcriptPrSubscriptions.clearSender(senderKey);
    this.transcriptForgeReferences.clearSender(senderKey);
  }

  setTranscriptForgeReferences(
    request: SetTranscriptForgeReferencesRequest,
    senderKey: number,
    publish: (statuses: TranscriptForgeReferenceStatuses) => void,
  ): TranscriptForgeReferenceStatuses {
    if (this.prPollingShuttingDown) return { statuses: [] };
    return this.transcriptForgeReferences.set(senderKey, request, publish);
  }

  async probePullRequestPollingAfterReconnect(): Promise<void> {
    // Arm the shared client even when background polling is disabled or has no
    // eligible target; the next foreground lookup can consume the bypass.
    if (!this.getPrGraphqlClient().noteNetworkReconnect()) {
      return;
    }
    await this.prPollingScheduler?.probeAfterNetworkReconnect();
  }

  acknowledgeGithubPrAuthenticationNotice(): void {
    this.githubPrAuthenticationNotice.acknowledge();
  }

  /** PwrAgent set Git LFS up where the operator's own Git cannot push. */
  publishBundledGitLfsAdvisory(repositoryPath: string): void {
    const event = { occurredAt: Date.now(), repositoryPath };
    this.bundledGitLfsNotice.publish(
      subscribersForChannel(BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL)
        .filter((webContents) => !webContents.isDestroyed())
        .map((webContents) => () => webContents.send(
          BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL,
          event,
        )),
    );
  }

  acknowledgeBundledGitLfsAdvisory(): void {
    this.bundledGitLfsNotice.acknowledge();
  }

  /**
   * Repair stored automatic attachments. A renamed repository's remote can
   * still carry the old name, so a stored PR no remote names asks GitHub what
   * that remote is called now before it is dropped.
   */
  private async filterStoredDiscoveredPrs(prs: PrSummary[], demand?: PrAttachmentDemand): Promise<PrSummary[]> {
    return await filterStoredDiscoveredPullRequests(prs, {
      demand,
      resolveRepositoryNames: demand?.allowForgeLookup === false ? undefined : async (repos) => {
        if (!getDesktopSettingsService().isForgeEnabled("github")) return;
        await this.getPrGraphqlClient().resolveRepositoryNames(repos);
      },
    });
  }

  private getPrGraphqlClient(): GithubGraphqlPrClient {
    if (!this.prGraphqlClient) {
      this.prGraphqlClient = new GithubGraphqlPrClient({
        getConfiguredGhCommand: () =>
          getDesktopSettingsService().resolveGhCommandPreference(),
        onAuthenticationFailure: (event) => {
          const notice = {
            occurredAt: Date.now(),
            ...(event.detail ? { detail: event.detail } : {}),
          };
          this.githubPrAuthenticationNotice.publish(
            subscribersForChannel(GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL)
              .filter((webContents) => !webContents.isDestroyed())
              .map((webContents) => () => webContents.send(
                GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL,
                notice,
              )),
          );
        },
        onOutageStateChange: () => {
          this.publishPullRequestPollingHealth();
        },
        onRepositoryAccess: (event) => {
          const target = {
            kind: "github-repository" as const,
            owner: event.owner,
            repo: event.repo,
          };
          const key = githubPrAccessTargetKey(target);
          if (event.status === "available") {
            this.githubSamlBlockedRepositories.delete(key);
            return;
          }
          if (this.githubSamlBlockedRepositories.has(key)) {
            return;
          }
          this.githubSamlBlockedRepositories.add(key);
          const notice = {
            branch: event.branch,
            occurredAt: Date.now(),
            target,
          };
          for (const webContents of subscribersForChannel(
            GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL,
          )) {
            if (!webContents.isDestroyed()) {
              webContents.send(GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL, notice);
            }
          }
        },
      });
    }
    return this.prGraphqlClient;
  }

  getPullRequestPollingHealth(): PullRequestPollingHealthSnapshot {
    const outages = this.prGraphqlClient?.getActiveOutages() ?? [];
    if (outages.length === 0) {
      return { outagesByHost: {}, checkedAtByPrKey: {} };
    }
    const outagesByHost: PullRequestPollingHealthSnapshot["outagesByHost"] = {};
    const affectedHosts = new Set<string>();
    for (const outage of outages) {
      const host = outage.host.toLowerCase();
      outagesByHost[host] = outage;
      affectedHosts.add(host);
    }
    const checkedAtByPrKey: Record<string, number> = this.transcriptPrSubscriptions.getCheckedAtByPrKey(
      affectedHosts,
    );
    for (const [key, entry] of this.prStatusRegistry.entries()) {
      if (entry.checkedAt === undefined || entry.checkedAt <= 0) continue;
      const host = normalizePullRequestProvider(entry.pr.provider);
      if (!affectedHosts.has(host)) continue;
      const existing = checkedAtByPrKey[key] ?? 0;
      if (entry.checkedAt > existing) {
        checkedAtByPrKey[key] = entry.checkedAt;
      }
    }
    return { outagesByHost, checkedAtByPrKey };
  }

  private publishPullRequestPollingHealth(): void {
    const snapshot = this.getPullRequestPollingHealth();
    for (const webContents of subscribersForChannel(GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL)) {
      if (!webContents.isDestroyed()) {
        webContents.send(GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL, snapshot);
      }
    }
  }

  private async readPrAutoDispatchBudgetConfig(): Promise<PrAutoDispatchBudgetConfig> {
    return resolvePrAutomationConfig(getDesktopConfigStore().read("git")).budget;
  }

  /**
   * Start or stop background PR polling and automatic repair dispatch to match
   * the Git settings. Called at owner startup and after settings writes, so
   * both gates take effect independently of renderer navigation demand.
   */
  syncPrPollingSchedulerState(): void {
    if (this.prPollingShuttingDown) return;
    const settingsSyncGeneration = ++this.prPollingSettingsSyncGeneration;
    void (async () => {
      let backgroundPollingEnabled = DEFAULT_BACKGROUND_PR_POLLING;
      let prAutoDispatchAllowed = DEFAULT_PR_AUTO_DISPATCH_ALLOWED;
      let budgetConfig: PrAutoDispatchBudgetConfig = {
        capacity: DEFAULT_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
        refillPerMinute: DEFAULT_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
        pauseWhenEmpty: DEFAULT_PAUSE_PR_AUTO_DISPATCH_WHEN_BUDGET_EMPTY,
      };
      let budgetStatus: PrAutoDispatchBudgetStatus | undefined;
      try {
        // Owner startup establishes this subscription even when no renderer
        // opens a navigation collection.
        if (!this.prPollingSettingsUnsubscribe) {
          this.prPollingSettingsUnsubscribe = getDesktopConfigStore().subscribe(
            ["git"],
            () => {
              // Pause dispatch pessimistically while the new snapshot is read.
              // This closes settings-write races for both global kill switches.
              this.backgroundPrPollingEnabled = false;
              this.prAutoDispatchAllowed = false;
              this.prAutoDispatchCoordinator?.pause();
              this.syncPrPollingSchedulerState();
            },
          );
        }
        const config = resolvePrAutomationConfig(
          getDesktopConfigStore().read("git"),
        );
        backgroundPollingEnabled = config.backgroundPollingEnabled;
        prAutoDispatchAllowed = config.prAutoDispatchAllowed;
        budgetConfig = config.budget;
        budgetStatus = await this.getOverlayStore().peekPrAutoDispatchBudgetStatus({
          config: budgetConfig,
          now: Date.now(),
        });
      } catch (error) {
        appServerLog.warn("failed to read GitHub PR automation settings", {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      if (settingsSyncGeneration !== this.prPollingSettingsSyncGeneration) {
        return;
      }

      this.backgroundPrPollingEnabled = backgroundPollingEnabled;
      const pollingChanged = this.settledBackgroundPrPolling !== undefined
        && this.settledBackgroundPrPolling !== backgroundPollingEnabled;
      this.settledBackgroundPrPolling = backgroundPollingEnabled;
      if (pollingChanged) {
        this.dependencyPollSnapshot = undefined;
        this.secondaryMergeWaits = undefined;
      }
      if (pollingChanged && this.threadDependencyCoordinator && getAppStateMode()) {
        // Turning polling off sends no PR event: re-evaluate, so a held
        // Continue After wait says why instead of claiming a recheck.
        void this.threadDependencyCoordinator.handlePrEvent().catch((error: unknown) => {
          appServerLog.warn("dependency re-evaluation after PR polling change failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      // CI run and merge build waits are checked under the same switch as PR polling.
      this.threadDependencyCiRunPoller?.sync();
      this.threadDependencyMergeBuildPoller?.sync();
      this.ciApprovalPoller?.sync();
      this.prAutoDispatchAllowed = prAutoDispatchAllowed;
      this.prAutoDispatchBudgetConfig = budgetConfig;
      if (budgetStatus?.paused) {
        this.updatePrAutoDispatchBudgetStatus(budgetStatus);
      }

      if (!backgroundPollingEnabled) {
        this.prAutoDispatchCoordinator?.pause();
        this.stopPrPollingScheduler();
        return;
      }
      this.ensurePrPollingSchedulerStarted();
      if (!this.isPrAutoDispatchAvailable()) {
        this.prAutoDispatchCoordinator?.pause();
        return;
      }
      void this.getPrAutoDispatchCoordinator().resume();
    })();
  }

  private isPrAutoDispatchAvailable(): boolean {
    return (
      this.backgroundPrPollingEnabled
      && this.prAutoDispatchAllowed
      && !this.prAutoDispatchBudgetPaused
    );
  }

  private inferPrTokenBucketKey(prKeys: string[], explicitBucketKey?: string): string {
    if (explicitBucketKey) return explicitBucketKey;
    const firstKey = prKeys[0];
    if (firstKey) {
      const host = firstKey.split("/")[0]?.toLowerCase();
      if (host) {
        const kind = getForgeHostRegistry().resolveHostKind(host) ?? "github";
        return forgeHostBucketKey(kind, host);
      }
    }
    return forgeHostBucketKey("github", "github.com");
  }

  private takePrPollingToken(
    source: string,
    prKeys: string[] = [],
    threadKeys: string[] = [],
    minimumRemaining = 0,
    explicitBucketKey?: string,
  ): boolean {
    const bucketKey = this.inferPrTokenBucketKey(prKeys, explicitBucketKey);
    const admitted = this.prStatusTokenBuckets.tryTake(bucketKey, undefined, minimumRemaining);
    this.prActivity.record({
      category: "budget",
      budget: "polling",
      source,
      prKeys,
      threadKeys,
      delta: admitted ? -1 : 0,
      availableTokens: this.prStatusTokenBuckets.availableTokens(bucketKey),
      ...(admitted ? {} : { tone: "warning" as const }),
      message: admitted ? "PR check allowed" : minimumRemaining > 0
        ? "PR check postponed: preserving foreground request budget"
        : "PR check postponed: request budget empty",
    });
    return admitted;
  }

  getPrActivity(): PrActivitySnapshot {
    return {
      ...this.prActivity.snapshot({
        threadTitle: (key) => {
          const identity = parseThreadIdentityKey(key);
          return identity ? getDesktopBackendRegistry().getCachedThreadSummary(identity)?.title : undefined;
        },
        prUrl: (key) => this.prStatusRegistry.get(key)?.pr.url,
      }),
      monitoring: {
        backgroundPollingEnabled: this.backgroundPrPollingEnabled,
        autoFixAllowed: this.prAutoDispatchAllowed,
        repairBudgetPaused: this.prAutoDispatchBudgetPaused,
        pollingBudget: {
          availableTokens: this.prStatusTokenBuckets.peekMinimum(),
          capacity: PR_STATUS_TOKEN_BUCKET_CAPACITY,
          refillPerMinute: PR_STATUS_TOKEN_BUCKET_REFILL_PER_MINUTE,
        },
        repairBudget: {
          capacity: this.prAutoDispatchBudgetConfig.capacity,
          refillPerMinute: this.prAutoDispatchBudgetConfig.refillPerMinute,
        },
      },
    };
  }

  async getPrAutoDispatchBudgetStatus(): Promise<PrAutoDispatchBudgetStatus> {
    // The renderer requests this while mounting, before a navigation snapshot
    // necessarily synchronizes the cached config. Reading bucket status applies
    // refill durably, so it must use the profile settings rather than defaults.
    const budgetConfig = await this.readPrAutoDispatchBudgetConfig();
    this.prAutoDispatchBudgetConfig = budgetConfig;
    const status = await this.getOverlayStore().getPrAutoDispatchBudgetStatus({
      config: budgetConfig,
      now: Date.now(),
    });
    if (status.paused) {
      this.updatePrAutoDispatchBudgetStatus(status);
    }
    return status;
  }

  async resumePrAutoDispatchBudget(): Promise<PrAutoDispatchBudgetStatus> {
    const budgetConfig = await this.readPrAutoDispatchBudgetConfig();
    this.prAutoDispatchBudgetConfig = budgetConfig;
    const status = await this.getOverlayStore().resumePrAutoDispatchBudget({
      config: budgetConfig,
      now: Date.now(),
    });
    this.updatePrAutoDispatchBudgetStatus(status, { allowResume: true });
    if (this.isPrAutoDispatchAvailable()) {
      void this.getPrAutoDispatchCoordinator().resume();
    }
    return status;
  }

  private async refreshPrAutoDispatchBudgetSafetyStop(): Promise<void> {
    if (!this.prAutoDispatchBudgetPaused) return;
    try {
      const status = await this.getOverlayStore().peekPrAutoDispatchBudgetStatus({
        config: this.prAutoDispatchBudgetConfig,
        now: Date.now(),
      });
      if (status.paused) return;
      this.updatePrAutoDispatchBudgetStatus(status, { allowResume: true });
      if (this.isPrAutoDispatchAvailable()) {
        void this.getPrAutoDispatchCoordinator().resume();
      }
    } catch (error) {
      appServerLog.warn("failed to refresh automatic PR repair budget", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private updatePrAutoDispatchBudgetStatus(
    status: PrAutoDispatchBudgetStatus,
    options?: { allowResume?: boolean },
  ): void {
    const previousPaused = this.prAutoDispatchBudgetPaused;
    const previousPausedAt = this.prAutoDispatchBudgetPausedAt;
    if (status.paused) {
      this.prAutoDispatchBudgetPaused = true;
      this.prAutoDispatchBudgetPausedAt = status.pausedAt;
      this.prAutoDispatchCoordinator?.pause();
    } else if (options?.allowResume) {
      this.prAutoDispatchBudgetPaused = false;
      this.prAutoDispatchBudgetPausedAt = undefined;
    }
    const pauseStateChanged = previousPaused !== this.prAutoDispatchBudgetPaused;
    const pauseEventChanged =
      status.paused && status.pausedAt !== previousPausedAt;
    if (pauseStateChanged || pauseEventChanged) {
      this.broadcastPrAutoDispatchBudgetStatus(status);
    }
    if (pauseStateChanged) {
      // Auto-fix rows read "paused" from the PR watch list.
      this.refreshPrAutoFixStates();
    }
  }

  /** The repair budget or a project's Factory policy changed what Auto-fix does. */
  refreshPrAutoFixStates(): void {
    void this.publishPrAutoFixStatesChanged().catch((error: unknown) => {
      appServerLog.warn("failed to publish Auto-fix state change", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private broadcastPrAutoDispatchBudgetStatus(
    status: PrAutoDispatchBudgetStatus,
  ): void {
    for (const webContents of subscribersForChannel(
      PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
    )) {
      if (!webContents.isDestroyed()) {
        webContents.send(PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL, status);
      }
    }
  }

  preparePrPollingShutdown(): void {
    if (this.prPollingShuttingDown) return;
    this.prPollingShuttingDown = true;
    this.ownerNavigationActive = false;
    if (this.factoryLaunchTimer) clearInterval(this.factoryLaunchTimer);
    this.factoryLaunchTimer = undefined;
    this.factoryLaunchConfigUnsubscribe?.();
    this.factoryLaunchConfigUnsubscribe = undefined;
    this.factoryLaunchScheduler?.dispose();
    this.factoryLaunchScheduler = undefined;
    this.factoryLaunchOwner = undefined;
    this.invalidateOwnerNavigationMetadata();
    this.ownerNavigationPrInventory?.abort.abort();
    this.ownerNavigationMetadataAbort?.abort();
    this.prPollingSettingsSyncGeneration += 1;
    this.backgroundPrPollingEnabled = false;
    this.prAutoDispatchAllowed = false;
    this.stopPrPollingScheduler();
  }

  private stopPrPollingScheduler(): void {
    const wasRunning = this.prPollingScheduler !== undefined;
    this.prPollingStartup = undefined;
    if (this.prPollingScheduler) {
      this.prPollingScheduler.stop();
      this.prPollingScheduler = undefined;
    }
    if (this.prDiscoveryTimer) {
      clearInterval(this.prDiscoveryTimer);
      this.prDiscoveryTimer = undefined;
    }
    this.prDiscoveryLastRefreshedAt.clear();
    if (wasRunning) {
      // Info, not debug: an operator toggling the experimental flag should see
      // it take effect in the normal log without turning on debug collection.
      appServerLog.info("background PR polling disabled");
    }
  }

  /**
   * Prepare a scheduler for transcript requests and start background polling
   * once the owner's PR registries and forge discovery are ready.
   */
  private ensurePrPollingSchedulerStarted(): void {
    if (this.prPollingShuttingDown) return;
    this.ensurePrReviewOfferCoordinator();
    if (this.prPollingScheduler) {
      this.startReadyPrPollingScheduler(this.prPollingScheduler);
      return;
    }
    appServerLog.debug("creating PR polling scheduler");
    const scheduler = new PrPollingScheduler({
      listTargets: async () => await this.collectPrPollTargetsWithWatches(),
      getFocusedThreadKeys: () => this.prPollingFocus.union(),
      isWindowVisible: () =>
        getOwnerHostServices().ui.isWindowVisible(),
      // GitLab takes this token when its first request actually starts.
      onPollUnavailable: (targets, failed) => {
        // A transcript link whose number GitHub says is an issue or a stack
        // is not an unavailable provider; it leaves the poll here.
        const notPullRequests = failed
          ? new Set<string>()
          : this.transcriptPrSubscriptions.applyKnownKinds(targets.map((target) => target.prKey));
        for (const target of targets) if (!notPullRequests.has(target.prKey)) this.prActivity.record({
          category: "check", source: "background poll", threadKeys: target.threadKeys, prKeys: [target.prKey],
          tone: failed ? "error" : "warning",
          message: failed ? "PR check failed; retry on next poll" : "No fresh status returned; provider may be unavailable or cooling down",
        });
      },
      tryTakeToken: (targets = []) => {
        const firstRef = targets[0] ? parsePrRefFromUrl(targets[0].pr.url) : undefined;
        const bucketKey = firstRef ? forgeHostBucketKey(firstRef.kind, firstRef.host) : undefined;
        return this.takePrPollingToken(
          "background poll",
          targets.map((t) => t.prKey),
          targets.flatMap((t) => t.threadKeys),
          0,
          bucketKey,
        );
      },
      fetchPullRequests: async (refs, gitlabPoll) =>
        await this.fetchForgePullRequests(refs, { gitlabPoll }),
      fetchPullRequestsAfterReconnect: async (refs, gitlabPoll) =>
        await this.fetchForgePullRequests(refs, { reconnect: true, gitlabPoll }),
      getCooldown: (target) => {
        const ref = parsePrRefFromUrl(target.pr.url);
        return ref?.kind === "github" ? this.getPrGraphqlClient().getCooldown(ref.host) : undefined;
      },
      getObservationTimestamp: () => this.nextPrObservationTimestamp(),
      onTargetsHandled: (keys) => this.transcriptPrSubscriptions.markHandled(keys),
      applyResults: async (prs, fetchedAt, fetchedAtByKey, watchKeys) => {
        // Mention-only results must never enter persistence, transitions, or
        // automatic repair. The registry supplies the status for attached PRs.
        const attached: PrSummary[] = [];
        const mentions: PrSummary[] = [];
        const watched = new Set<string>();
        for (const pr of prs) {
          const key = getPrStatusKey(pr);
          const hasWatch = watchKeys && (watchKeys.has(key)
            || this.prRepositoryAliases.equivalentStatusKeys(key).some((alias) => watchKeys.has(alias)));
          if (hasWatch) watched.add(key);
          (hasWatch || this.primaryPrThreadsByKey.has(key) ? attached : mentions).push(pr);
        }
        if (!attached.length) {
          this.observeTranscriptPullRequests(mentions, fetchedAt, fetchedAtByKey);
          return [];
        }
        return await this.applyPolledPrStatuses(attached, fetchedAt, fetchedAtByKey, mentions, watched);
      },
    });
    this.prPollingScheduler = scheduler;
    this.prPollingStartup = undefined;

    // The registries are lazily hydrated from sqlite; polling before they load
    // would see an empty target list and idle for a tick. Also discover
    // configured gh/glab hosts so secondary GHE and GitLab remotes classify
    // before the first poll tick.
    void Promise.all([
      this.loadPrStatusRegistry(),
      this.threadPullRequestLookup.loadPrLookupRegistry(),
      getForgeHostRegistry().discoverAll().catch(() => undefined),
    ])
      .then(() => {
        // Toggling off or beginning shutdown can retire the scheduler while
        // the registries are loading and forge discovery is settling.
        if (this.prPollingScheduler !== scheduler) {
          return;
        }
        this.prPollingStartup = "ready";
        this.startReadyPrPollingScheduler(scheduler);
      })
      .catch((error) => {
        if (this.prPollingScheduler === scheduler) this.stopPrPollingScheduler();
        appServerLog.warn("failed to start PR polling scheduler", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private startReadyPrPollingScheduler(scheduler: PrPollingScheduler): void {
    if (this.prPollingStartup !== "ready" || !this.backgroundPrPollingEnabled) return;
    this.prPollingStartup = "started";
    scheduler.start();
    this.startPrDiscoveryRefresh();
    appServerLog.info("background PR polling started", {
      trackedPrCount: this.collectPrPollTargets().length,
    });
    void this.retryPendingPrTerminalWatches()
      .then(() => this.resolveRenamedPrWatchRepositories())
      .catch((error) => {
        appServerLog.warn("pr watch repository resolve failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .then(() => this.retryPendingPrTerminalWatches())
      .catch((error) => {
        appServerLog.warn("pr terminal watch startup retry failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    void this.retryPendingSandboxCleanups().catch((error) => {
      appServerLog.warn("sandbox cleanup startup retry failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * Start the slow discovery rotation (Layer B). Idempotent. See
   * `pr-discovery.ts` for why this re-runs the branch lookup rather than a
   * search/`since` crawl.
   */
  private startPrDiscoveryRefresh(): void {
    if (this.prDiscoveryTimer) {
      return;
    }
    this.prDiscoveryTimer = setInterval(() => {
      this.runPrDiscoveryTick();
    }, PR_DISCOVERY_TICK_INTERVAL_MS);
    // Discovery must never hold the process open.
    this.prDiscoveryTimer.unref?.();
  }

  private runPrDiscoveryTick(): void {
    // Discovery is a background nicety; skip it entirely while hidden rather
    // than spend `gh` subprocesses and tokens no one will see.
    const visible = getOwnerHostServices().ui.isWindowVisible();
    if (!visible) {
      return;
    }

    const now = Date.now();
    const registry = getDesktopBackendRegistry();
    for (const threadKey of [...this.prRefreshContextByThreadKey.keys()]) {
      const identity = parseThreadIdentityKey(threadKey);
      if (!identity) continue;
      const info = registry.getThreadInfo(identity);
      if (info?.archived) {
        this.evictThreadPullRequestRefreshTarget(threadKey);
      }
    }
    const threadKeys = [...this.prRefreshContextByThreadKey.keys()];
    this.prunePrDiscoveryState(threadKeys);

    const due = selectDiscoveryDueThreadKeys({
      // A paused project discovers no PRs; its clocks are kept for resume.
      threadKeys: selectRecentPrDiscoveryThreads(
        threadKeys.filter((threadKey) => projectAllowsForgePolling(this.threadKeyForgeAutomation(threadKey))),
        this.prDiscoveryAccessByThreadKey,
        now,
      ),
      lastRefreshedAt: this.prDiscoveryLastRefreshedAt,
      now,
      cadenceMs: PR_DISCOVERY_CADENCE_MS,
      maxPerTick: PR_DISCOVERY_MAX_PER_TICK,
      // The selected / on-screen threads already get a fast branch-lookup from
      // the renderer — re-doing it here would just burn budget.
      skipThreadKeys: this.prPollingFocus.union(),
    });

    const dueContexts: ThreadPrRefreshContext[] = [];
    for (const threadKey of due) {
      // Mark before firing so a slow refresh cannot keep re-selecting the same
      // thread on the next tick.
      this.prDiscoveryLastRefreshedAt.set(threadKey, now);
      dueContexts.push(...(this.prRefreshContextByThreadKey.get(threadKey) ?? []));
    }
    if (dueContexts.length === 0) {
      return;
    }

    // Answer every due branch lookup in one batched in-process request, then
    // let the normal refresh path consume those answers. Anything not primed
    // gets a fresh in-process request through the normal refresh path.
    void this.primeDiscoveryBranchLookups(dueContexts)
      .catch((error) => {
        appServerLog.debug("pr discovery prefetch failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.startDiscoveryRefreshes(dueContexts);
      });
  }

  /**
   * Resolve each due (directory, branch) to a GitHub repo and look them all up
   * in one batched GraphQL request, priming the fetcher with the results.
   *
   * This keeps discovery to one batched request instead of one request per
   * branch. Only directory/branch pairs whose every configured GitHub repo
   * answered are primed; a missing answer is not recorded as "no PRs".
   */
  private async primeDiscoveryBranchLookups(
    contexts: ThreadPrRefreshContext[],
  ): Promise<void> {
    if (!this.getPrFetcher().isProviderEnabled("github")) return;
    const resolvePrefetchRepos = createScheduledPrPrefetchRepoResolver();
    const candidates: { cwd: string; branch: string }[] = [];
    const branchesByCheckout = new Map<string, Set<string>>();
    for (const context of contexts) {
      const branch = context.branch.trim();
      // "HEAD" contexts are not branch lookups, and the detection path skips
      // default branches entirely — priming either would be wasted work.
      if (!branch || branch === "HEAD") {
        continue;
      }
      for (const cwd of context.directoryPaths) {
        const branches = branchesByCheckout.get(cwd) ?? new Set<string>();
        if (branches.has(branch)) continue;
        branches.add(branch);
        branchesByCheckout.set(cwd, branches);
        candidates.push({ cwd, branch });
      }
    }

    const entries: { cwd: string; branch: string; repos: GitHubRepoRef[]; refs: BranchRef[] }[] = [];
    for (const { cwd, branch } of candidates) {
      const branchCount = branchesByCheckout.get(cwd)!.size;
      const repos = branchCount > 1
        ? await resolvePrefetchRepos(cwd, branch, branchCount)
        : await resolveScheduledPrPrefetchRepos(cwd, branch);
      if (repos.length === 0) continue;
      entries.push({
        cwd,
        branch,
        repos,
        refs: repos.map(({ owner, repo }) => ({ owner, repo, branch })),
      });
    }
    if (entries.length === 0) {
      return;
    }

    const refs = entries.flatMap((entry) => entry.refs);
    const graphqlClient = this.getPrGraphqlClient();
    const byRefKey = await graphqlClient.fetchPullRequestsForBranches(
      refs,
    );
    const unanswered = new Set(entries
      .filter((entry) => entry.refs.some((ref) => !byRefKey.has(branchRefKey(ref))))
      .map((entry) => `${entry.cwd}\0${entry.branch}`));
    if (unanswered.size > 0 && graphqlClient.getCooldown()?.unanswered) {
      // A dropped connection discovered nothing, so the next tick tries these
      // threads again instead of a full cadence later.
      for (const context of contexts) {
        if (context.directoryPaths.some((cwd) => unanswered.has(`${cwd}\0${context.branch.trim()}`))) {
          this.prDiscoveryLastRefreshedAt.delete(buildThreadIdentityKey(context.backend, context.threadId));
        }
      }
    }
    const primed = entries
      .map((entry) => {
        const answers = entry.refs.map((ref) => byRefKey.get(branchRefKey(ref)));
        return {
          cwd: entry.cwd,
          branch: entry.branch,
          repos: entry.repos,
          prs: answers.some((answer) => answer === undefined)
            ? undefined
            : dedupePrsByStatusKey(answers.flatMap((answer) => answer ?? [])),
        };
      })
      .filter(
        (entry): entry is { cwd: string; branch: string; repos: GitHubRepoRef[]; prs: PrSummary[] } =>
          entry.prs !== undefined,
      );
    if (primed.length === 0) {
      return;
    }
    this.getPrFetcher().github.primeBranchLookup(primed);
    appServerLog.debug("pr discovery primed branch lookups", {
      requested: refs.length,
      primed: primed.length,
    });
  }

  private startDiscoveryRefreshes(contexts: ThreadPrRefreshContext[]): void {
    for (const context of contexts) {
      // `trigger: "scheduled"` routes through the existing per-lookup cooldown
      // and the shared token bucket, so discovery self-limits against the
      // fast poller and the terminal short-circuit still applies.
      void this.refreshThreadPullRequests({
        backend: context.backend,
        threadId: context.threadId,
        provider: DEFAULT_PULL_REQUEST_PROVIDER,
        trigger: "scheduled",
        branch: context.branch,
        directoryPaths: context.directoryPaths,
      }).catch((error) => {
        appServerLog.debug("pr discovery refresh failed", {
          threadId: context.threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  private prunePrDiscoveryState(threadKeys: string[]): void {
    if (this.prDiscoveryLastRefreshedAt.size === 0) {
      return;
    }
    const live = new Set(threadKeys);
    for (const threadKey of this.prDiscoveryLastRefreshedAt.keys()) {
      if (!live.has(threadKey)) {
        this.prDiscoveryLastRefreshedAt.delete(threadKey);
      }
    }
  }

  /**
   * Every tracked, non-terminal PR the poller should keep fresh, with the
   * threads that display it.
   *
   * Uses the owner attachment set populated at startup/provider completion and
   * attachment events. This includes explicit PRs on directoryless threads
   * and excludes detached PRs even though lookup history retains them for
   * non-UI bookkeeping.
   */
  private collectPrPollTargets(mergeWaits?: Map<string, Set<string>>): PrPollTarget[] {
    const byKey = new Map<string, PrPollTarget>();
    this.prPollBackendByKey.clear();

    for (const [threadKey, attachment] of this.attachedPrsByThreadKey) {
      if (!this.backgroundPrPollingEnabled) break;
      if (this.settledNavigationThreadKeys.has(threadKey)) continue;
      // A paused project's PRs are not polled; their chips keep the last
      // status. Another project's thread on the same PR still polls it.
      const project = this.threadKeyForgeAutomation(threadKey);
      if (!projectAllowsForgePolling(project)) continue;
      const wanted = mergeWaits?.get(threadKey);
      const eligible = wanted && this.canMonitorSecondaryPr(threadKey, project);
      for (const pr of attachment.prs) {
        const secondary = !this.matchesPrimaryRepository(pr, attachment.primaryRepoKey);
        if (secondary && !(eligible && isExplicitGithubAttachment(pr))) continue;
        const prKey = getPrStatusKey(pr);
        if (secondary && !wanted?.has(prKey)) continue;
        const status = this.prStatusRegistry.get(prKey);
        const latest = status?.pr ?? pr;
        if (isTerminalPullRequest(latest)) continue;
        this.prPollBackendByKey.set(prKey, attachment.backend);
        const existing = byKey.get(prKey);
        if (existing) {
          if (secondary) existing.durableWatch = true;
          // Each thread's attachments are contiguous, including duplicates.
          if (existing.threadKeys.at(-1) !== threadKey) {
            existing.threadKeys.push(threadKey);
          }
          continue;
        }
        // A lookup that fetched this PR, or is fetching it, counts as a poll.
        // Without it, selecting a thread fetched each of its PRs twice: once
        // for the renderer's lookup and once for the poller's focused tier.
        const fetchedAt = Math.max(
          status?.fetchedAt ?? 0,
          this.threadPullRequestLookup.startedAt(prKey) ?? 0,
        );
        byKey.set(prKey, {
          prKey,
          pr: latest,
          ...(secondary ? { durableWatch: true } : {}),
          threadKeys: [threadKey],
          ...(fetchedAt > 0 ? { fetchedAt } : {}),
        });
      }
    }
    for (const candidate of this.transcriptPrSubscriptions.targets()) {
      const target = this.hydrateTranscriptPrTarget(candidate);
      const existing = byKey.get(target.prKey);
      const fetchedAt = Math.max(existing?.fetchedAt ?? 0, target.fetchedAt ?? 0);
      byKey.set(target.prKey, existing ? {
        ...existing,
        subscriptionTier: target.subscriptionTier,
        ...(fetchedAt > 0 ? { fetchedAt } : {}),
      } : target);
    }
    return [...byKey.values()];
  }

  // Secondary attachments have no primary checkout poller. Only subscribe
  // while an explicit wait on that very thread still needs the PR to merge.
  private secondaryMergeBuildKeys(): Map<string, Set<string>> {
    const wanted = new Map<string, Set<string>>();
    for (const dependency of this.threadDependencyCoordinator?.active() ?? []) {
      if (dependency.automatic || dependency.status !== "waiting") continue;
      let allowed: boolean | undefined;
      for (const { condition, state, prUrl } of dependency.evidence) {
        if (condition.when !== "merge_build" || !condition.prUrl || state !== "waiting" || !prUrl) continue;
        allowed ??= projectAllowsPrWatches(this.threadForgeAutomation(dependency));
        if (!allowed) break;
        const threadKey = buildThreadIdentityKey(condition.backend, condition.threadId);
        const ref = parsePrRefFromUrl(prUrl);
        if (ref?.host !== "github.com") continue;
        let keys = wanted.get(threadKey);
        if (!keys) {
          keys = new Set();
          wanted.set(threadKey, keys);
        }
        keys.add(getPrStatusKey({ provider: ref.host, org: ref.owner, repo: ref.repo, number: ref.number }));
      }
    }
    return wanted;
  }

  private async collectPrPollTargetsWithWatches(): Promise<PrPollTarget[]> {
    const watches = this.backgroundPrPollingEnabled
      ? await this.getOverlayStore().listAllActiveThreadPrStatusWatches() : [];
    if (this.prPollingShuttingDown) return [];
    this.secondaryMergeWaits = this.backgroundPrPollingEnabled ? this.secondaryMergeBuildKeys() : undefined;
    const targets = this.collectPrPollTargets(this.secondaryMergeWaits);
    if (!this.backgroundPrPollingEnabled) return targets;
    const byKey = new Map(targets.map((target) => [target.prKey, target]));
    for (const watch of watches) {
      if (getDesktopBackendRegistry().getThreadInfo(watch)?.archived === true) continue;
      const project = this.threadForgeAutomation(watch);
      if (!projectAllowsForgePolling(project) || !projectAllowsPrWatches(project)) continue;
      const url = this.prRepositoryAliases.canonicalizeUrl(watch.prUrl);
      const ref = parsePrRefFromUrl(url);
      if (!ref) continue;
      const key = this.prRepositoryAliases.canonicalizeKey(watch.prKey);
      const known = this.prStatusRegistry.get(key);
      if (known && isTerminalPullRequest(known.pr)) continue;
      const existing = byKey.get(key);
      if (existing) {
        existing.durableWatch = true;
        continue;
      }
      if (!this.settledNavigationThreadKeys.has(buildThreadIdentityKey(watch.backend, watch.threadId))) continue;
      this.prPollBackendByKey.set(key, watch.backend);
      byKey.set(key, { prKey: key, durableWatch: true, subscriptionTier: "cold",
        threadKeys: [buildThreadIdentityKey(watch.backend, watch.threadId)],
        pr: known?.pr ?? { provider: ref.host, org: ref.owner, repo: ref.repo, number: ref.number, url, state: "pending" },
        fetchedAt: known?.fetchedAt,
      });
    }
    return [...byKey.values()];
  }

  /**
   * The stored Forge Automation of a thread's project, from the in-memory
   * index. The registry is read only for a thread the last navigation scan
   * did not list, and only while some project stores a setting.
   */
  private threadForgeAutomation(ref: {
    backend: AppServerBackendKind;
    threadId: string;
  }): ProjectForgeAutomation | undefined {
    return getProjectForgeAutomationIndex().automationForThread(
      ref,
      () => getDesktopBackendRegistry().getCachedThreadSummary(ref),
    );
  }

  /**
   * The hands-off rule in the thread's project that leaves this PR to its
   * maintainers, read against the registry's latest status (its labels).
   */
  private prHandsOff(
    ref: { backend: AppServerBackendKind; threadId: string },
    pr: PrSummary,
  ): HandsOffMatch | undefined {
    const automation = this.threadForgeAutomation(ref);
    if (!automation?.handsOff) return undefined;
    return findHandsOffMatch(automation, this.prStatusRegistry.get(getPrStatusKey(pr))?.pr ?? pr);
  }

  private threadKeyForgeAutomation(threadKey: string): ProjectForgeAutomation | undefined {
    if (!getProjectForgeAutomationIndex().hasAny()) return undefined;
    const identity = parseThreadIdentityKey(threadKey);
    return identity ? this.threadForgeAutomation(identity) : undefined;
  }

  /**
   * The refusal for a merge of `pr` in the thread's project when its Forge
   * Automation never merges into the PR's base; undefined when it merges.
   * Without a PR, or with a base not read yet, a never-merge project refuses.
   */
  private projectNeverMergeRefusal(
    ref: { backend: AppServerBackendKind; threadId: string },
    pr?: { number: number; baseRefName?: string },
  ): string | undefined {
    const project = this.resolveThreadForgeProject(ref);
    if (!project || projectMergesPullRequest(project.automation, pr?.baseRefName)) return undefined;
    const mergeBranches = projectMergeBranches(project.automation);
    return buildProjectNeverMergeRefusal({
      projectLabel: project.label,
      ...(pr ? { pullRequest: `#${pr.number}` } : {}),
      ...(mergeBranches.length ? { mergeBranches } : {}),
      ...(pr && !pr.baseRefName?.trim() ? { baseUnknown: true } : {}),
    });
  }

  /**
   * The Directories project a thread files under, whether or not it stores
   * a Forge Automation setting (`resolveThreadForgeProject` needs one).
   */
  private threadForgeDirectoryKey(ref: { backend: AppServerBackendKind; threadId: string }): string | undefined {
    const thread = { backend: ref.backend, threadId: ref.threadId };
    return getProjectForgeAutomationIndex().directoryKeyForThread(
      thread,
      () => getDesktopBackendRegistry().getCachedThreadSummary(thread),
    );
  }

  private resolveThreadForgeProject(ref: {
    backend: AppServerBackendKind;
    threadId: string;
  }): ProjectForgeAutomationResolution | undefined {
    return getProjectForgeAutomationIndex().resolveThread(
      ref,
      () => getDesktopBackendRegistry().getCachedThreadSummary(ref),
    );
  }

  private recordPrCheck(
    prs: PrSummary[],
    source: string,
    incomplete = false,
    requestingThreadKeys: string[] = [],
  ): void {
    for (const pr of prs) {
      const prKey = getPrStatusKey(pr);
      const threadKeys = [...new Set([
        ...(this.primaryPrThreadsByKey.get(prKey) ?? []),
        ...requestingThreadKeys,
      ])];
      this.prActivity.record({
        category: "check",
        source,
        threadKeys,
        prKeys: [prKey],
        tone: prCheckTone(pr),
        message: describePrCheck(pr, incomplete),
      });
    }
  }

  /**
   * The thread that owns Auto-fix for a PR. A project switch narrows only its
   * own threads, so the oldest thread whose project allows one of the PR's
   * current incidents wins. When none does, the plain winner stands and its
   * outcome reports the project setting.
   */
  private async getPrAutoDispatchWinner(pr: PrSummary, prKey: string) {
    const store = this.getOverlayStore();
    const eventKinds = getPrAutoDispatchEventKinds(pr);
    const hasProjectRules = getProjectForgeAutomationIndex().hasAny();
    const validate = this.isPrAutoDispatchAvailable() && Boolean(pr.headSha) && eventKinds.length > 0;
    const active = (candidate: { backend: AppServerBackendKind; threadId: string }) =>
      this.canUseAutomaticPrAttachment(candidate) && this.isThreadPlacementEligibleForAutoFix(candidate);
    if (eventKinds.length === 0 || (!validate && !hasProjectRules)) {
      return await store.getPrAutoDispatchCandidateWinner({ prKey, accepts: active });
    }
    // A thread whose project leaves this PR hands-off cannot claim it ahead
    // of a thread in a project that repairs it.
    const allowsRepair = (candidate: { backend: AppServerBackendKind; threadId: string }) => {
      const automation = this.threadForgeAutomation(candidate);
      return allowsForgeRepair(automation, pr, eventKinds, () => this.mergeConflictWorkflowEnabled(candidate));
    };
    const winner = await store.getPrAutoDispatchCandidateWinner({
      prKey,
      // Attachment verification can yield while the owner commits Settle.
      accepts: async (candidate) => active(candidate) && allowsRepair(candidate)
        && (!validate || (await this.isPrimaryPrAttached({ ...candidate, prKey }, false) && active(candidate))),
    });
    if (winner) return winner;
    // A project-blocked candidate can still report the gate and cancel a
    // pending repair. It cannot claim the same incident ahead of a valid one.
    return hasProjectRules ? await store.getPrAutoDispatchCandidateWinner({
      prKey, accepts: (candidate) => active(candidate) && !allowsRepair(candidate),
    }) : undefined;
  }

  private async handlePrAutoDispatchSnapshots(
    prs: PrSummary[],
    observedAt: number,
    operatorInitiated = false,
    fetchedAtByKey?: ReadonlyMap<string, number>,
    watchedPrKeys?: ReadonlySet<string>,
  ): Promise<void> {
    await this.refreshPrAutoDispatchBudgetSafetyStop();
    const coordinator = this.getPrAutoDispatchCoordinator();
    await this.refreshRecoveryHolds(prs);
    for (const pr of prs) {
      const prKey = getPrStatusKey(pr);
      const prObservedAt = fetchedAtByKey?.get(prKey) ?? observedAt;
      const hasWatch = watchedPrKeys?.has(prKey);
      const watchOnly = hasWatch && !this.primaryPrThreadsByKey.has(prKey);
      const winner = watchOnly ? undefined : await this.getPrAutoDispatchWinner(pr, prKey);
      if (!watchOnly && this.backgroundPrPollingEnabled && this.workflows) {
        this.observeWorkflowPr(pr, prKey, winner);
      }
      const threadKeys = winner
        ? [buildThreadIdentityKey(winner.backend, winner.threadId)]
        : [];
      const recovery = this.launchRecovery;
      const receipt = recovery && pr.headSha && !isTerminalPullRequest(pr) ? recovery.receipt(pr) : undefined;
      const recoveryProject = winner && this.recoveryProject(winner);
      const recoveryWinner = recoveryProject && recovery && this.isPrAutoDispatchAvailable()
        && !isTerminalPullRequest(pr) && this.ownsLaunchRecovery(recoveryProject);
      // Only the owner can offer a waiting head again. `recoveryHold` then says whether its setup allows that now.
      const waitOver = Boolean(recoveryWinner && receipt?.wait && recovery.resumable(pr, recoveryProject));
      if (receipt && recovery && this.backgroundPrPollingEnabled) {
        const owner = parseThreadUrl(receipt.threadRef);
        // A claim outlives the setting that admitted it, so follow the thread's
        // project rather than its current recovery assignment.
        if (owner?.backend && owner.threadId && this.threadForgeDirectoryKey({ backend: owner.backend, threadId: owner.threadId }) === receipt.projectKey) {
          void recovery.observe({
            backend: owner.backend, threadId: owner.threadId, pr, projectKey: receipt.projectKey,
            threadRef: receipt.threadRef, canAdmit: async () => false,
          }).catch(() => appServerLog.warn("Could not reconcile PR Late recovery", { prKey }));
        }
      }
      if (winner && recoveryWinner && (!receipt || waitOver) && getPrAutoDispatchEventKinds(pr).length) await this.refreshRecoveryHold(winner);
      const outcomes = threadKeys.length > 0 && (!receipt || waitOver || !getPrAutoDispatchEventKinds(pr).length)
        ? await coordinator.handleStatusSnapshot({
            pr,
            threadKeys,
            observedAt: prObservedAt,
            backgroundPollingEnabled: this.isPrAutoDispatchAvailable(),
            operatorInitiated,
          })
        : [];
      if (!winner && !watchOnly) {
        this.prActivity.record({
          category: "repair",
          source: "Auto-fix",
          prKeys: [prKey],
          threadKeys: [...(this.primaryPrThreadsByKey.get(prKey) ?? [])],
          tone: "warning",
          message: "Not scheduled: no eligible thread owns Auto-fix for this PR",
        });
      }
      for (const outcome of outcomes) {
        const budgetBlocked = outcome.status === "gate-off" && this.prAutoDispatchBudgetPaused;
        const reason = outcome.status === "gate-off"
          ? budgetBlocked ? "Repair blocked: budget paused"
            : !this.backgroundPrPollingEnabled ? "Background polling is off" : "Auto-fix is disabled globally"
          : describePrRepairOutcome(outcome);
        this.prActivity.record({
          category: budgetBlocked ? "budget" : "repair",
          source: "Auto-fix",
          prKeys: [prKey],
          threadKeys: [outcome.threadKey],
          tone: prRepairDecisionTone(outcome.status),
          message: reason,
          ...(budgetBlocked ? { budget: "repair" as const, delta: 0 } : {}),
        });
        logPrAutoDispatchOutcome(appServerLog, prKey, outcome);
      }
      // Every thread showing this PR is in a project whose PR watches are
      // off: skip the claim-and-release a watch would cost on each poll.
      const watchThreadKeys = this.primaryPrThreadsByKey.get(prKey);
      const watchesHeld = Boolean(watchThreadKeys?.size)
        && [...watchThreadKeys!].every((threadKey) =>
          !projectAllowsPrWatches(this.threadKeyForgeAutomation(threadKey))
        );
      if (this.backgroundPrPollingEnabled && (hasWatch || !watchesHeld)) {
        const failureCoveredThreadKeys = new Set<string>(
          recoveryProject && !recoveryWinner ? [] : outcomes.flatMap((outcome) =>
            outcome.status === "scheduled"
            || outcome.status === "pending"
            || (outcome.status === "duplicate" && pr.mergeState === "conflicting"
              && winner && this.mergeConflictWorkflowEnabled(winner))
              ? [outcome.threadKey]
              : [],
          ),
        );
        // A repeated failure can arrive after the Auto-fix lease was consumed,
        // or during startup before its pending row has been restored.
        if (receipt || (recoveryWinner && outcomes.some(outcome =>
          outcome.status === "scheduled" || outcome.status === "pending"))) {
          for (const key of watchThreadKeys ?? []) failureCoveredThreadKeys.add(key);
          if (receipt) {
            const owner = parseThreadUrl(receipt.threadRef);
            if (owner?.backend && owner.threadId) failureCoveredThreadKeys.add(buildThreadIdentityKey(owner.backend, owner.threadId));
          }
        }
        const dispatched = await this.getPrStatusWatchCoordinator()
          .handleStatusSnapshot(pr, prObservedAt, failureCoveredThreadKeys);
        if (dispatched > 0) {
          appServerLog.info("pr status watch completed", {
            prKey,
            watchCount: dispatched,
          });
        }
      }
      if (!watchOnly && isTerminalPullRequest(pr)) {
        this.startSandboxCleanupForPr(prKey);
      }
    }
  }

  /**
   * A PR reached merged or closed: release the sandboxes of each thread it is
   * attached to, once all of that thread's PRs are terminal. Never awaited by
   * the poll; a merge/close wake waits for it separately, with a bound.
   */
  private startSandboxCleanupForPr(prKey: string): void {
    for (const [threadKey, attachment] of this.attachedPrsByThreadKey) {
      if (this.settledNavigationThreadKeys.has(threadKey)) continue;
      if (!attachment.prs.some((candidate) => getPrStatusKey(candidate) === prKey)) continue;
      const identity = parseThreadIdentityKey(threadKey);
      if (!identity) continue;
      void this.cleanupThreadSandboxesIfDone(identity.backend, identity.threadId)
        .catch((error) => appServerLog.warn("sandbox cleanup failed", {
          threadKey,
          error: error instanceof Error ? error.message : String(error),
        }));
    }
  }

  /**
   * Release the compute sandboxes this thread created, but only once every
   * PR attached to it has merged or closed. A thread with several PRs may
   * still be testing the open ones, and a thread with no attached PR has
   * nothing to say its work is done, so neither is touched. Detached PRs do
   * not count.
   */
  private async cleanupThreadSandboxesIfDone(
    backend: AppServerBackendKind,
    threadId: string,
    watchPrKey?: string,
  ): Promise<SandboxCleanupReport | undefined> {
    const service = this.getSandboxPrCleanup();
    if (!service) return undefined;
    const threadKey = buildThreadIdentityKey(backend, threadId);
    const attachment = this.attachedPrsByThreadKey.get(threadKey);
    const ref = { backend, threadId };
    const readSaved = async () => {
      const overlay = await this.getOverlayStore().getThreadOverlayState(ref);
      return overlay?.archiveRetentionStartedAt === undefined && overlay?.archiveTombstonedAt === undefined ? overlay?.prs : undefined;
    };
    const saved = watchPrKey ? await readSaved() : attachment?.prs;
    if (!saved || !this.canonicalizePrs(saved).some(isTerminalPullRequest)) return undefined;
    // Cached membership can nominate a thread for cleanup. Verify its
    // automatic attachments and abandon the decision if membership changed.
    const prs = await this.canonicalizeStoredPullRequests(saved);
    if (prs.length === 0 || !prs.every(isTerminalPullRequest)) return undefined;
    if (watchPrKey) {
      if (!prs.some((pr) => getPrStatusKey(pr) === this.prRepositoryAliases.canonicalizeKey(watchPrKey))
        || !isDeepStrictEqual(await readSaved(), saved)) return undefined;
    } else if (this.settledNavigationThreadKeys.has(threadKey)
      || this.attachedPrsByThreadKey.get(threadKey) !== attachment) return undefined;
    // A sandbox created after the last PR closed is for later work on this
    // thread. Without a forge timestamp, everything recorded so far counts.
    const closedAt = prs.map((pr) => pr.mergedAt ?? pr.closedAt);
    const createdBefore = closedAt.every((value) => typeof value === "number")
      ? Math.max(...(closedAt as number[]))
      : undefined;
    return await service.cleanupThread({
      backend,
      threadId,
      ...(createdBefore !== undefined ? { createdBefore } : {}),
    });
  }

  /** Startup: threads whose PRs all closed while a cleanup was pending. */
  private async retryPendingSandboxCleanups(): Promise<void> {
    const service = this.getSandboxPrCleanup();
    if (!service) return;
    const pendingThreadIds = new Set(service.threadIdsWithPending());
    if (pendingThreadIds.size === 0) return;
    await this.loadPrStatusRegistry();
    for (const threadKey of this.attachedPrsByThreadKey.keys()) {
      const identity = parseThreadIdentityKey(threadKey);
      if (!identity || !pendingThreadIds.has(identity.threadId)) continue;
      await this.cleanupThreadSandboxesIfDone(identity.backend, identity.threadId);
    }
  }

  private getSandboxPrCleanup(): SandboxPrCleanupService | undefined {
    if (!getAppStateMode()) return undefined;
    if (!this.sandboxPrCleanup) {
      const store = createThreadSandboxStorage();
      this.sandboxPrCleanup = new SandboxPrCleanupService({
        store,
        openTransport: async (params) =>
          await getMcpConnectionGatewayService().openPwrAgentToolSession({
            connectionId: params.connectionId,
            scopeKey: JSON.stringify([
              "pwragent-cleanup",
              params.backend,
              params.threadId,
            ]),
            signal: params.signal,
          }),
        isSupportedConnection: (connectionId) =>
          getMcpConnectionGatewayService().isSandboxCleanupSupported(connectionId),
        isEnabled: (connectionId) =>
          getMcpConnectionGatewayService().isSandboxCleanupOnPrCloseEnabled(connectionId),
        onReport: (report) => this.recordSandboxCleanup(report),
      });
    }
    return this.sandboxPrCleanup;
  }

  private recordSandboxCleanup(report: SandboxCleanupReport): void {
    if (report.entries.length === 0) return;
    const threadKey = buildThreadIdentityKey(
      report.backend as AppServerBackendKind,
      report.threadId,
    );
    const prKeys = (this.attachedPrsByThreadKey.get(threadKey)?.prs ?? [])
      .map((pr) => getPrStatusKey(pr));
    const failed = report.entries.some((entry) => entry.action === "failed");
    const skipped = report.entries.every((entry) => entry.action === "skipped");
    this.prActivity.record({
      category: "cleanup",
      source: "Sandbox cleanup",
      threadKeys: [threadKey],
      prKeys,
      tone: failed ? "error" : skipped ? "warning" : "ok",
      message: report.entries.map((entry) =>
        `${entry.sandboxId}: ${entry.action}${entry.detail ? ` (${entry.detail})` : ""}`
      ).join("; "),
    });
    appServerLog.info("sandbox cleanup", {
      threadKey,
      summary: summarizeSandboxCleanup(report),
      sandboxes: report.entries.map((entry) => ({
        sandboxId: entry.sandboxId,
        action: entry.action,
      })),
    });
  }

  async handleThreadPrAutoDispatchPreference(
    request: ThreadPrAutoDispatchPreferenceChange,
  ): Promise<void> {
    await this.handleThreadPrAutoDispatchPreferences([request]);
  }

  /**
   * Coalesce an operator's bulk preference change before reading provider
   * state. Several threads can attach the same PR; evaluating the final
   * candidate set once keeps the first eligible thread authoritative and
   * avoids a GraphQL request per thread.
   */
  async handleThreadPrAutoDispatchPreferences(
    requests: ThreadPrAutoDispatchPreferenceChange[],
  ): Promise<void> {
    if (requests.length === 0) {
      return;
    }
    try {
      await this.applyThreadPrAutoDispatchPreferences(requests);
    } finally {
      // The registry already published the preference change. This notice
      // refreshes the Auto-fix projection after the election is updated.
      await this.publishPrWatchesUpdated(requests, { ciWatchMarksChanged: false });
    }
  }

  /**
   * A lock hands the thread's PRs to another agent, so the thread leaves the
   * Auto-fix election as if its PRs were not attached, and its pending repair
   * is cancelled. The next eligible thread is elected now rather than at the
   * next poll. An unlock re-enters the election behind the threads that hold
   * the PRs by then, so it never takes a repair back from the agent that
   * picked it up. The lock has already landed when this runs, so a failure
   * here is logged rather than failing the lock; the next poll re-elects.
   */
  async handleThreadLockChanged(request: {
    backend: AppServerBackendKind;
    threadId: string;
    locked: boolean;
  }): Promise<void> {
    try {
      await this.applyThreadLockToPrAutoDispatch(request);
    } catch (error) {
      appServerLog.warn("failed to move Auto-fix after a thread lock change", {
        threadKey: buildThreadIdentityKey(request.backend, request.threadId),
        locked: request.locked,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async applyThreadLockToPrAutoDispatch(request: {
    backend: AppServerBackendKind;
    threadId: string;
    locked: boolean;
  }): Promise<void> {
    const identity = { backend: request.backend, threadId: request.threadId };
    if (request.locked) {
      await this.getPrAutoDispatchCoordinator().cancelAllPendingForThread(identity);
    }
    const changes = await this.syncThreadPrAutoDispatchCandidates(identity);
    if (changes.length === 0 || !this.isPrAutoDispatchAvailable()) return;
    const attachment = this.attachedPrsByThreadKey.get(
      buildThreadIdentityKey(request.backend, request.threadId),
    );
    const changedPrKeys = new Set(changes.map((change) => change.prKey));
    const prs = this.canonicalizePrs(attachment?.prs ?? [])
      .filter((pr) => changedPrKeys.has(getPrStatusKey(pr)));
    if (prs.length === 0) return;
    // Not operator-initiated: a repair the operator cancelled on the newly
    // elected thread stays cancelled.
    await this.handlePrAutoDispatchSnapshots(
      dedupePrsByStatusKey(prs),
      this.nextPrObservationTimestamp(),
    );
  }

  private async applyThreadPrAutoDispatchPreferences(
    requests: ThreadPrAutoDispatchPreferenceChange[],
  ): Promise<void> {

    const coordinator = this.getPrAutoDispatchCoordinator();
    const disabledRequests = requests.filter((request) => !request.enabled);
    const enabledRequests = requests.filter((request) => request.enabled);

    const previouslyEligiblePrs: PrSummary[] = [];
    for (const request of disabledRequests) {
      const attachment = this.attachedPrsByThreadKey.get(
        buildThreadIdentityKey(request.backend, request.threadId),
      );
      // Only a thread that was on hands its PRs to the next eligible thread.
      // That election is operator-initiated, so a repeated `enabled: false`
      // must not run it: it would re-arm a repair the operator cancelled on
      // the thread that wins.
      if (request.previouslyEnabled) {
        previouslyEligiblePrs.push(
          ...(attachment?.prs ?? []).filter((pr) =>
            this.matchesPrimaryRepository(pr, attachment?.primaryRepoKey),
          ),
        );
      }
      await coordinator.cancelAllPendingForThread(request);
      await this.syncThreadPrAutoDispatchCandidates(request);
    }
    if (this.isPrAutoDispatchAvailable() && previouslyEligiblePrs.length > 0) {
      await this.handlePrAutoDispatchSnapshots(
        dedupePrsByStatusKey(previouslyEligiblePrs),
        this.nextPrObservationTimestamp(),
        true,
      );
    }

    if (enabledRequests.length === 0) {
      return;
    }

    const primaryPrs: PrSummary[] = [];
    for (const request of enabledRequests) {
      const { prs } = await this.readPrimaryAttachedPrs(request);
      await this.syncThreadPrAutoDispatchCandidates(request);
      // Only an off -> on change refills the incident's attempts. A repeated
      // `enabled: true` must not, or each one buys another round of repairs.
      await coordinator.resetIfTurnedOn(request);
      primaryPrs.push(...prs);
    }
    if (!this.isPrAutoDispatchAvailable()) {
      return;
    }

    // Re-arming a repair the operator cancelled is for a request that turned
    // Auto-fix on, not one that repeated the current setting.
    const operatorInitiated = enabledRequests.some(isPrAutoDispatchTurnedOn);
    const uniquePrimaryPrs = dedupePrsByStatusKey(primaryPrs);
    await this.handlePrAutoDispatchSnapshots(
      uniquePrimaryPrs,
      this.nextPrObservationTimestamp(),
      operatorInitiated,
    );

    const refs = [
      ...new Map(
        uniquePrimaryPrs.flatMap((pr) => {
          const ref = parsePrRefFromUrl(pr.url);
          return ref ? [[`${ref.host}/${ref.owner}/${ref.repo}#${ref.number}`, ref] as const] : [];
        }),
      ).values(),
    ];
    if (refs.length === 0) {
      return;
    }
    const refreshed = await this.fetchForgePullRequests(refs);
    if (refreshed.length === 0) {
      return;
    }
    const fetchedAt = this.nextPrObservationTimestamp();
    const { accepted, changed, stackBaseChanged } = this.rememberPrStatuses(
      refreshed,
      fetchedAt,
      "auto-fix-enable",
      { liveRead: true },
    );
    await this.writePrStatusesToCache(accepted, fetchedAt);
    await this.publishPullRequestStatusUpdates({
      backend: enabledRequests[0]!.backend,
      prs: [...changed, ...(stackBaseChanged ?? [])],
    });
    await this.handlePrAutoDispatchSnapshots(
      accepted,
      fetchedAt,
      operatorInitiated,
    );
  }

  /**
   * The Settings bulk action refreshes the complete attachment view before it
   * decides which saved preferences to change. Detached and informational PR
   * links are never eligible because primary-workspace matching happens here
   * in the main process.
   */
  async setEligibleThreadsPrAutoDispatch(
    request: SetEligibleThreadsPrAutoDispatchRequest,
  ): Promise<SetEligibleThreadsPrAutoDispatchResponse> {
    const index = await loadLocalNavigationQueryIndex({
      backend: "all",
      callerReason: "settings-bulk-pr-auto-dispatch",
      requireVerifiedDirectories: true,
    });
    if (index.coverage && index.coverage.state !== "complete") {
      throw new Error("Thread discovery is incomplete. Wait for providers to finish loading before changing Auto-fix for all eligible threads.");
    }
    await this.loadPrStatusRegistry();
    await this.threadPullRequestLookup.loadPrLookupRegistry();
    const verified = await getDesktopBackendRegistry().canonicalizeNavigationThreadPullRequests(index.threads);
    this.seedPrStatusRegistryFromThreads(verified);
    const canonical = this.applyCanonicalPrStatuses(verified);
    await this.rememberThreadPrAttachments(canonical.threads, { replace: true });
    const eligibleThreads = canonical.threads.filter((thread) => {
      const attachment = this.attachedPrsByThreadKey.get(
        buildThreadIdentityKey(thread.source, thread.id),
      );
      return Boolean(
        attachment?.primaryRepoKey
        && attachment.prs.some((pr) =>
          this.matchesPrimaryRepository(pr, attachment.primaryRepoKey)
          && !isTerminalPullRequest(pr)
        ),
      );
    });
    const updates = eligibleThreads
      .filter((thread) => thread.prAutoDispatchEnabled !== request.enabled)
      .map((thread) => ({
        backend: thread.source,
        threadId: thread.id,
        enabled: request.enabled,
      }));

    if (!request.dryRun && updates.length > 0) {
      await getDesktopBackendRegistry().setThreadPrAutoDispatchBatch(updates);
    }

    return {
      enabled: request.enabled,
      eligibleThreadCount: eligibleThreads.length,
      updatedThreadCount: updates.length,
    };
  }

  async cancelThreadPrAutoDispatch(
    request: CancelThreadPrAutoDispatchRequest,
  ): Promise<boolean> {
    return await this.getPrAutoDispatchCoordinator().cancelPending(request);
  }

  async sendThreadPrAutoDispatchNow(
    request: SendThreadPrAutoDispatchNowRequest,
  ): Promise<boolean> {
    return await this.getPrAutoDispatchCoordinator().sendPendingNow(request);
  }

  /**
   * Fold a poll result into the registry + cache, and publish only what
   * actually changed. Returns the changed prKeys so the scheduler can keep its
   * quiet-demotion clock.
   */
  private async applyPolledPrStatuses(
    prs: PrSummary[],
    fetchedAt: number,
    fetchedAtByKey?: ReadonlyMap<string, number>,
    transcriptOnlyPrs?: PrSummary[],
    watchedPrKeys?: ReadonlySet<string>,
  ): Promise<string[]> {
    // The GraphQL client fetches only the PR's head commit (see the cost note
    // in github-graphql-client). Union forward so a status poll does not
    // overwrite a richer commit set retained from an older snapshot.
    const merged = prs.map((pr) => {
      const previous = this.prStatusRegistry.get(getPrStatusKey(pr))?.pr;
      const commitShas = mergeCommitShas(previous?.commitShas, pr.commitShas);
      return commitShas.length > 0 ? { ...pr, commitShas } : pr;
    });

    const { changed, cacheChanged, stackBaseChanged } = this.rememberPrStatuses(merged, fetchedAt, "background-poll", { fetchedAtByKey, transcriptOnlyPrs, liveRead: true });
    const canonical = this.canonicalizePrs(merged);
    const changedKeys = new Set(changed.map(getPrStatusKey));
    const hasCurrentObservation = (pr: PrSummary) => {
      const key = getPrStatusKey(pr);
      return this.prStatusRegistry.get(key)?.fetchedAt === (fetchedAtByKey?.get(key) ?? fetchedAt);
    };
    this.prReviewOfferCoordinator?.handleObservations(canonical.filter((pr) =>
      this.primaryPrThreadsByKey.has(getPrStatusKey(pr))
      && !changedKeys.has(getPrStatusKey(pr))
      && hasCurrentObservation(pr)));
    this.recordPrCheck(canonical, "background poll");
    await this.handlePrAutoDispatchSnapshots(canonical, fetchedAt, false, fetchedAtByKey, watchedPrKeys);
    // An unchanged accepted poll refreshes CI freshness without publishing a
    // field-change event. Dependencies still need that observation for admission.
    const fresh = canonical.filter(hasCurrentObservation);
    // A newer identical read can advance a merge's timestamp while the
    // watch handler waits. Its still-current transition needs a stack read.
    const currentMergeChanges = changed.flatMap((pr) =>
      pr.lifecycleState === "merged" && !hasCurrentObservation(pr) ? this.matchingPrStatus(pr)?.pr ?? [] : []);
    this.queueStackAdvance([...fresh, ...currentMergeChanges].filter((pr) => {
      const key = getPrStatusKey(pr);
      return !watchedPrKeys?.has(key) || this.primaryPrThreadsByKey.has(key);
    }));
    const freshPrUrls = fresh.map((pr) => pr.url);
    // Evaluation can start a continuation turn; the poll must not wait on it.
    if (freshPrUrls.length > 0) {
      void this.threadDependencyCoordinator?.handlePrEvent(freshPrUrls)
        .catch((error) => appServerLog.warn("thread dependency evaluation failed", { error: String(error) }));
    }
    if (cacheChanged.length > 0) await this.writePrStatusesToCache(cacheChanged, fetchedAt, fetchedAtByKey);
    const published = stackBaseChanged ? [...changed, ...stackBaseChanged] : changed;
    if (published.length === 0) {
      return [];
    }

    // Publish on the backend that owns each PR's thread. Group so we emit one
    // batch per backend rather than one call per PR.
    const changedByBackend = new Map<AppServerBackendKind, PrSummary[]>();
    for (const pr of published) {
      const backend = this.prPollBackendByKey.get(getPrStatusKey(pr)) ?? "codex";
      const bucket = changedByBackend.get(backend);
      if (bucket) {
        bucket.push(pr);
      } else {
        changedByBackend.set(backend, [pr]);
      }
    }
    await Promise.all(
      [...changedByBackend].map(async ([backend, prs]) =>
        await this.publishPullRequestStatusUpdates({ backend, prs, stackAlreadyObserved: true }),
      ),
    );
    return published.map((pr) => getPrStatusKey(pr));
  }

  private async refreshPendingPrAutoDispatches(
    pending: ThreadPrAutoDispatchPending[],
  ): Promise<ReadonlySet<string>> {
    const refsByPrKey = new Map(
      pending.flatMap((item) => {
        const ref = parsePrRefFromUrl(item.prUrl);
        return ref ? [[item.prKey, ref] as const] : [];
      }),
    );
    if (refsByPrKey.size === 0) {
      return new Set();
    }
    const refsByBucket = new Map<string, Array<[string, ForgePrRef]>>();
    for (const entry of refsByPrKey.entries()) {
      const bucketKey = forgeHostBucketKey(entry[1].kind, entry[1].host);
      const list = refsByBucket.get(bucketKey);
      if (list) list.push(entry);
      else refsByBucket.set(bucketKey, [entry]);
    }
    const admittedRefs: ForgePrRef[] = [];
    for (const [bucketKey, entries] of refsByBucket) {
      if (this.takePrPollingToken("recovery refresh", entries.map(([prKey]) => prKey), [], 0, bucketKey)) {
        admittedRefs.push(...entries.map(([, ref]) => ref));
      }
    }
    if (admittedRefs.length === 0) {
      throw new Error("PR status refresh budget is temporarily exhausted");
    }
    const refreshed = await this.fetchForgePullRequests(admittedRefs);
    if (refreshed.length > 0) {
      await this.applyPolledPrStatuses(
        refreshed,
        this.nextPrObservationTimestamp(),
      );
    }
    return new Set(refreshed.map((pr) => getPrStatusKey(pr)));
  }

  /** Explicit PR reviews currently support github.com only. Charge the shared
   * polling bucket once per GraphQL batch, including unsuccessful requests. */
  private async fetchReviewPullRequests(urls: readonly string[]): Promise<PrSummary[]> {
    const refs: ForgePrRef[] = [];
    for (const url of urls) {
      const ref = parsePrRefFromUrl(url);
      if (ref?.kind !== "github" || ref.host !== "github.com") return [];
      refs.push(ref);
    }
    const results: PrSummary[] = [];
    const bucket = forgeHostBucketKey("github", "github.com");
    for (let index = 0; index < refs.length; index += GITHUB_PR_BATCH_SIZE) {
      if (!this.getPrFetcher().isProviderEnabled("github")
        || !getForgeHostRegistry().isHostEnabled("github", "github.com")) return [];
      const batch = refs.slice(index, index + GITHUB_PR_BATCH_SIZE);
      const keys = batch.map((ref) => getPrStatusKey({ provider: ref.host, org: ref.owner, repo: ref.repo, number: ref.number }));
      if (!this.takePrPollingToken("Agent review verification", keys, [], 0, bucket)) return [];
      try {
        const fresh = await this.fetchForgePullRequests(batch);
        if (fresh.length !== batch.length) return [];
        results.push(...fresh);
      } catch (error) {
        logDebug("fetchReviewPullRequests:failed", { count: batch.length, error: String(error) });
        return [];
      }
    }
    return results;
  }

  private async fetchForgePullRequests(refs: ForgePrRef[], options?: Parameters<ForgePrFetcher["fetchPullRequests"]>[1]): Promise<PrSummary[]> {
    const prs = await this.getPrFetcher().fetchPullRequests(refs, options);
    this.learnPolledPullRequestRepositories(refs, prs);
    return prs;
  }

  /**
   * A forge answers a renamed or transferred repository's old name with the
   * PR under its current name. A poll result under another repository than
   * any ref asked for is that answer: pair it with the one ref of the same
   * host and number, and learn the rename before the result is matched to
   * the threads that attached the PR under the old name.
   */
  private learnPolledPullRequestRepositories(refs: readonly ForgePrRef[], prs: readonly PrSummary[]): void {
    const requested = refs.map((ref) => ({
      host: normalizePullRequestProvider(ref.host),
      key: getPrStatusKey({ provider: ref.host, org: ref.owner, repo: ref.repo, number: ref.number }),
      url: buildPullRequestReferenceUrl({
        kind: ref.kind, provider: ref.host, org: ref.owner, repo: ref.repo, number: ref.number,
      }),
      number: ref.number,
    }));
    const requestedKeys = new Set(requested.map((ref) => ref.key));
    const answeredKeys = new Set(prs.map((pr) => getPrStatusKey(pr)));
    for (const pr of prs) {
      if (requestedKeys.has(getPrStatusKey(pr))) continue;
      const host = normalizePullRequestProvider(pr.provider);
      // A ref that got its own answer is not the one this result renames.
      const matches = requested.filter((ref) =>
        ref.number === pr.number && ref.host === host && !answeredKeys.has(ref.key)
      );
      if (matches.length === 1) this.learnPullRequestRepository(matches[0]!.url, pr);
    }
  }

  async getGlabStatus(request: GetGlabStatusRequest): Promise<GlabStatus> {
    return await this.getPrFetcher().gitlab.getAuthStatus(request.host, request.recheck);
  }

  async getGhStatus(request: GetGhStatusRequest): Promise<GhStatus> {
    const fetcher = this.getPrFetcher();
    if (request.recheck) {
      fetcher.github.invalidateGhCaches();
      this.getPrGraphqlClient().invalidateToken();
    }
    // The fetcher logs once per fresh probe (cache + in-flight dedup
    // keep StrictMode mount duplicates silent). The IPC layer just
    // returns the parsed status.
    return await fetcher.github.getAuthStatus();
  }

  async setThreadToolIncidentNotice(
    request: SetThreadToolIncidentNoticeRequest,
  ): Promise<SetThreadToolIncidentNoticeResponse> {
    /* Deliberately not federated. Dismissing or muting a cost warning is the
       viewer's own preference about what it wants to be told, the same
       reasoning that keeps composer drafts machine-local — a peer should not
       inherit this operator's decision to stop being warned. */
    const backend = request.backend ?? "codex";
    const overlay = await this.getOverlayStore().setThreadToolIncidentNotice({
      backend,
      ...(request.dismissedSeverity
        ? { dismissedSeverity: request.dismissedSeverity }
        : {}),
      ...(request.firstWarningAt !== undefined
        ? { firstWarningAt: request.firstWarningAt }
        : {}),
      ...(request.mutedSeverity ? { mutedSeverity: request.mutedSeverity } : {}),
      ...(request.reset ? { reset: request.reset } : {}),
      threadId: request.threadId,
    });
    logDebug("setThreadToolIncidentNotice", {
      backend,
      dismissedSeverity: request.dismissedSeverity,
      mutedSeverity: request.mutedSeverity,
      reset: request.reset === true,
      threadId: request.threadId,
    });
    return {
      backend,
      state: overlay.toolIncidentNotice ?? {},
      threadId: request.threadId,
    };
  }

  async listPendingThreadSpendAlerts(request: ListPendingThreadSpendAlertsRequest): Promise<ListPendingThreadSpendAlertsResponse> {
    if (!getDesktopSettingsService().resolveSpendAlertPolicy().threadSpendEnabled) {
      return { alerts: [], hasMore: false };
    }
    return this.getOverlayStore().listPendingThreadSpendAlerts(request);
  }

  async acknowledgeThreadSpendAlert(
    request: AcknowledgeThreadSpendAlertRequest,
  ): Promise<AcknowledgeThreadSpendAlertResponse> {
    const backend = request.backend ?? "codex";
    const acknowledged = await this.getOverlayStore()
      .acknowledgeThreadSpendAlert({
        alertId: request.alertId,
        backend,
        threadId: request.threadId,
      });
    logDebug("acknowledgeThreadSpendAlert", {
      acknowledged,
      alertId: request.alertId,
      backend,
      threadId: request.threadId,
    });
    return {
      acknowledged,
      backend,
      threadId: request.threadId,
    };
  }

  async continueThreadEnvironmentStartup(
    request: ContinueThreadEnvironmentStartupRequest,
  ): Promise<ContinueThreadEnvironmentStartupResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget)
        .continueThreadEnvironmentStartup(remoteRequest);
    }
    return await getDesktopBackendRegistry().continueThreadEnvironmentStartup(request, "desktop");
  }

  async acknowledgeThreadEnvironmentFailure(
    request: AcknowledgeThreadEnvironmentFailureRequest,
  ): Promise<AcknowledgeThreadEnvironmentFailureResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget)
        .acknowledgeThreadEnvironmentFailure(remoteRequest);
    }
    return await getDesktopBackendRegistry().acknowledgeThreadEnvironmentFailure(request);
  }

  async setThreadReaction(
    request: SetThreadReactionRequest,
  ): Promise<SetThreadReactionResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .setThreadReaction(remoteRequest);
    }
    const backend = request.backend ?? "codex";

    const overlay = await this.getOverlayStore().setThreadReaction({
      backend,
      threadId: request.threadId,
      emoji: request.emoji,
      present: request.present,
    });

    logDebug("setThreadReaction", {
      backend,
      threadId: request.threadId,
      emoji: request.emoji,
      present: request.present,
      reactionCount: overlay.reactions?.length ?? 0,
    });

    const reactions = overlay.reactions ?? [];
    await getDesktopBackendRegistry().publishLocalEvent({
      backend,
      notification: {
        method: "thread/reactions/updated",
        params: {
          threadId: request.threadId,
          reactions,
        },
      },
    });

    return {
      backend,
      threadId: request.threadId,
      reactions,
    };
  }

  async mutateThreadReactions(request: {
    backend?: AppServerBackendKind;
    threadId: string;
    mutation: ThreadReactionMutation;
    dryRun?: boolean;
    maxReactions?: number;
  }): Promise<
    | {
        ok: true;
        backend: AppServerBackendKind;
        threadId: string;
        previousReactions: string[];
        reactions: string[];
        changed: boolean;
        added: string[];
        removed: string[];
      }
    | {
        ok: false;
        code: "max_reactions_exceeded";
        message: string;
      }
  > {
    const backend = request.backend ?? "codex";
    const store = this.getOverlayStore();
    if (request.dryRun) {
      const overlay = await store.getThreadOverlayState({
        backend,
        threadId: request.threadId,
      });
      const preview = applyThreadReactionMutation(overlay?.reactions, request.mutation, {
        maxReactions: request.maxReactions,
      });
      if (!preview.ok) {
        return {
          ok: false,
          code: preview.code,
          message: preview.message,
        };
      }
      return {
        ok: true,
        backend,
        threadId: request.threadId,
        previousReactions: preview.previousReactions,
        reactions: preview.reactions,
        changed: preview.changed,
        added: preview.added,
        removed: preview.removed,
      };
    }

    let previousReactions: string[];
    let reactions: string[];
    let changed: boolean;
    let added: string[];
    let removed: string[];

    if (store.mutateThreadReactions) {
      const applied = await store.mutateThreadReactions({
        backend,
        threadId: request.threadId,
        mutation: request.mutation,
        maxReactions: request.maxReactions,
      });
      if (!applied.ok) {
        return {
          ok: false,
          code: applied.code,
          message: applied.message,
        };
      }
      previousReactions = applied.previousReactions;
      reactions = applied.reactions;
      changed = applied.changed;
      added = applied.added;
      removed = applied.removed;
    } else {
      const overlay = await store.getThreadOverlayState({
        backend,
        threadId: request.threadId,
      });
      const planned = applyThreadReactionMutation(overlay?.reactions, request.mutation, {
        maxReactions: request.maxReactions,
      });
      if (!planned.ok) {
        return {
          ok: false,
          code: planned.code,
          message: planned.message,
        };
      }
      previousReactions = planned.previousReactions;
      reactions = planned.reactions;
      changed = planned.changed;
      added = planned.added;
      removed = planned.removed;
      if (changed) {
        const steps = diffThreadReactionsForRemoteSync(previousReactions, reactions);
        for (const step of steps) {
          const updated = await store.setThreadReaction({
            backend,
            threadId: request.threadId,
            emoji: step.emoji,
            present: step.present,
          });
          reactions = updated.reactions ?? [];
        }
      }
    }

    if (changed) {
      logDebug("mutateThreadReactions", {
        backend,
        threadId: request.threadId,
        action: request.mutation.action,
        reactionCount: reactions.length,
      });

      await getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: {
          method: "thread/reactions/updated",
          params: {
            threadId: request.threadId,
            reactions,
          },
        },
      });
    }

    return {
      ok: true,
      backend,
      threadId: request.threadId,
      previousReactions,
      reactions,
      changed,
      added,
      removed,
    };
  }

  async setThreadLock(
    request: SetThreadLockRequest,
  ): Promise<SetThreadLockResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .setThreadLock(remoteRequest);
    }
    return await getDesktopBackendRegistry().setThreadLock({
      backend: request.backend ?? "codex",
      threadId: request.threadId,
      locked: request.locked,
      ...(request.note !== undefined ? { note: request.note } : {}),
    }, { source: "operator" });
  }

  async setThreadCheckoutHibernation(
    request: SetThreadCheckoutHibernationRequest,
  ): Promise<SetThreadCheckoutHibernationResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .setThreadCheckoutHibernation(remoteRequest);
    }
    return await getDesktopBackendRegistry().setThreadCheckoutHibernation({
      backend: request.backend ?? "codex",
      threadId: request.threadId,
      ...(request.restore !== undefined ? { restore: request.restore } : {}),
      ...(request.keepAwake !== undefined ? { keepAwake: request.keepAwake } : {}),
    });
  }

  async setThreadPin(
    request: SetThreadPinRequest,
  ): Promise<SetThreadPinResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      // Pin state lives in the owning instance's overlay store; writing
      // it locally would only create a phantom pin on the viewer machine
      // that the next remote snapshot overwrites.
      const { federationTarget, ...remoteRequest } = request;
      if (request.pinned !== undefined) {
        getThreadOwner().assertRemoteNavigationQueryProtocol(federationTarget);
      }
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .setThreadPin(remoteRequest);
    }
    const backend = request.backend ?? "codex";

    const setPin = async () => await this.getOverlayStore().setThreadPin({
      backend,
      threadId: request.threadId,
      pinned: request.pinned,
      pinnedRank: request.pinnedRank,
    });
    const registry = getExistingDesktopBackendRegistry();
    const overlay = registry
      ? await registry.withThreadLifecycleMutation({ backend, threadId: request.threadId }, setPin)
      : await setPin();

    logDebug("setThreadPin", {
      backend,
      threadId: request.threadId,
      pinnedRank: overlay.pinnedRank ?? null,
    });

    await getDesktopBackendRegistry().publishLocalEvent({
      backend,
      notification: overlay.pinnedRank
        ? {
            method: "thread/pin/added",
            params: {
              threadId: request.threadId,
              pinnedRank: overlay.pinnedRank,
            },
          }
        : {
            method: "thread/pin/removed",
            params: {
              threadId: request.threadId,
            },
          },
    });

    return {
      backend,
      threadId: request.threadId,
      pinnedRank: overlay.pinnedRank,
    };
  }

  async markThreadsSeen(request: {
    threads: readonly { backend: AppServerBackendKind; threadId: string; seenAt?: number; seenUpdatedAt?: number }[];
  }): Promise<Array<MarkThreadSeenResponse & { changed: boolean; error?: string }>> {
    const responses = await markLocalThreadsSeen(request.threads);
    logDebug("markThreadsSeen", {
      count: request.threads.length,
      changedCount: responses.filter((response) => response.changed).length,
      failedCount: responses.filter((response) => response.error).length,
    });
    return responses;
  }

  async setThreadsPin(request: {
    threads: readonly { backend: AppServerBackendKind; threadId: string }[];
    pinned: boolean;
  }): Promise<Array<{ backend: AppServerBackendKind; threadId: string; pinnedRank?: string; changed: boolean; error?: string }>> {
    if (!request.threads.length) return [];
    const overlayStore = this.getOverlayStore();
    const registry = getExistingDesktopBackendRegistry();
    const admittedIndices: number[] = [];
    const { result: committed, errorsByKey } = await withIsolatedThreadsLifecycleMutations(
      registry,
      request.threads,
      async (admittedKeys) => {
        admittedIndices.length = 0;
        const admitted: Array<{ backend: AppServerBackendKind; threadId: string }> = [];
        for (let i = 0; i < request.threads.length; i += 1) {
          const thread = request.threads[i]!;
          if (!admittedKeys.has(buildThreadIdentityKey(thread.backend, thread.threadId))) continue;
          admittedIndices.push(i);
          admitted.push(thread);
        }
        if (!admitted.length) return [];
        if (overlayStore.setThreadsPin) {
          return overlayStore.setThreadsPin({ threads: admitted, pinned: request.pinned });
        }
        const fallback: Array<{ state: { backend: AppServerBackendKind; threadId: string; pinnedRank?: string }; changed: boolean }> = [];
        for (const thread of admitted) {
          const state = await overlayStore.setThreadPin({ ...thread, pinned: request.pinned });
          fallback.push({ state, changed: true });
        }
        return fallback;
      },
    );
    const committedByIndex = new Map<number, { state: { backend: AppServerBackendKind; threadId: string; pinnedRank?: string }; changed: boolean }>();
    for (let i = 0; i < admittedIndices.length; i += 1) {
      const entry = committed[i];
      if (entry) committedByIndex.set(admittedIndices[i]!, entry);
    }
    const eventRegistry = getDesktopBackendRegistry();
    for (const entry of committed) {
      if (!entry.changed) continue;
      await eventRegistry.publishLocalEvent({
        backend: entry.state.backend,
        notification: entry.state.pinnedRank
          ? {
              method: "thread/pin/added",
              params: {
                threadId: entry.state.threadId,
                pinnedRank: entry.state.pinnedRank,
              },
            }
          : {
              method: "thread/pin/removed",
              params: {
                threadId: entry.state.threadId,
              },
            },
      });
    }
    logDebug("setThreadsPin", {
      count: request.threads.length,
      pinned: request.pinned,
      changedCount: committed.filter((entry) => entry.changed).length,
      failedCount: errorsByKey.size,
    });
    return request.threads.map((thread, index) => {
      const key = buildThreadIdentityKey(thread.backend, thread.threadId);
      const error = errorsByKey.get(key);
      if (error) {
        return {
          backend: thread.backend,
          threadId: thread.threadId,
          changed: false,
          error: error.message,
        };
      }
      const entry = committedByIndex.get(index);
      return {
        backend: thread.backend,
        threadId: thread.threadId,
        ...(entry?.state.pinnedRank ? { pinnedRank: entry.state.pinnedRank } : {}),
        changed: entry?.changed === true,
      };
    });
  }

  async setThreadsSettled(request: {
    threads: readonly { backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number }[];
    settled: boolean;
  }) {
    const responses = await setLocalThreadsSettled(request);
    logDebug("setThreadsSettled", {
      count: request.threads.length,
      settled: request.settled,
      changedCount: responses.filter((entry) => entry.changed).length,
      refusedCount: responses.filter((entry) => entry.refusal).length,
    });
    return responses;
  }

  /**
   * Settle or Unsettle one thread on its owner. A peer's thread goes to its
   * owner, which must advertise Settle; this machine never writes a phantom
   * settle that the owner's next page would overwrite.
   */
  async setThreadSettled(request: SetThreadSettledRequest): Promise<SetThreadSettledResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, captureViewerMount, ...remoteRequest } = request;
      const backend = request.backend ?? "codex";
      const ref = { backend, threadId: request.threadId, target: federationTarget };
      const store = captureViewerMount && request.settled ? this.getOverlayStore() : undefined;
      const original = await store?.readRemoteThreadPin(ref);
      const response = await remoteSettleOwner(federationTarget).setThreadSettledV1(remoteRequest);
      if (response.refusal || response.settledAt === undefined) return response;
      if (request.settled) {
        await getDesktopBackendRegistry().cleanupMessagingForSettledThreads(
          [{ backend, threadId: request.threadId }],
          federationTarget,
        );
      }
      if (!store) return response;
      if (!original?.mountToken) return { ...response, viewerMount: null };
      const { mountToken, ...originalMount } = original;
      const removed = await store.takeRemoteThreadPin(ref, mountToken);
      if (removed) await this.publishRemovedRemoteThreadPin(ref, federationTarget.instanceId);
      // The navigation projection can observe the same settle first and
      // retire the original mount. A live replacement belongs to the viewer.
      const viewerMount = removed ?? (await store.hasRemoteThreadPin({ ref }) ? null : originalMount);
      return { ...response, viewerMount };
    }
    const response = await setLocalThreadSettled(request);
    logDebug("setThreadSettled", {
      backend: response.backend,
      threadId: response.threadId,
      settled: response.settledAt !== undefined,
      refusal: response.refusal ?? null,
    });
    return response;
  }

  /**
   * Snooze or unsnooze one thread on its owner. A peer's thread goes to its
   * owner, which must advertise the Settle/Snooze capability.
   */
  async setThreadSnooze(request: SetThreadSnoozeRequest): Promise<SetThreadSnoozeResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await remoteSettleOwner(federationTarget).setThreadSnoozeV1(remoteRequest);
    }
    const response = await setLocalThreadSnooze(request);
    logDebug("setThreadSnooze", {
      backend: response.backend,
      threadId: response.threadId,
      snoozedUntil: response.snoozedUntil ?? null,
      refusal: response.refusal ?? null,
    });
    return response;
  }

  async undoThreadPlacement(request: UndoThreadPlacementRequest): Promise<UndoThreadPlacementResponse> {
    const tokens = readUndoThreadPlacementTokens(request?.tokens);
    if (!tokens) throw new Error("Invalid thread Undo request.");
    const { federationTarget } = request;
    if (federationTarget && isRemoteFederationTarget(federationTarget)) {
      return await remoteSettleOwner(federationTarget).undoThreadPlacementV1(tokens);
    }
    return await undoLocalThreadPlacement(tokens);
  }

  /** Settle Unpinned…: preview, then settle the confirmed list, on the project's owner. */
  async settleDirectoryUnpinned(request: SettleDirectoryUnpinnedRequest): Promise<SettleDirectoryUnpinnedResponse> {
    rejectNonUserDirectoryKey(request.directoryKey);
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await remoteSettleOwner(federationTarget).settleDirectoryUnpinnedV1(remoteRequest);
    }
    const response = await settleLocalDirectoryUnpinned(request);
    if (request.threads) {
      logDebug("settleDirectoryUnpinned", {
        directoryKey: request.directoryKey,
        confirmed: request.threads.length,
        settled: response.settled ?? 0,
      });
    }
    return response;
  }

  async accessAgentMemory(request: AgentMemoryRequest): Promise<AgentMemoryResult> {
    const { federationTarget, ...ownerRequest } = request;
    if (federationTarget && isRemoteFederationTarget(federationTarget)) {
      return await getThreadOwner().remoteBackend(federationTarget).accessAgentMemory(ownerRequest);
    }
    return await getDesktopBackendRegistry().accessAgentMemorySettings(ownerRequest);
  }

  async setThreadAgent(
    request: SetThreadAgentRequest,
  ): Promise<SetThreadAgentResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget)
        .setThreadAgent(remoteRequest);
    }
    const backend = request.backend ?? "codex";

    const overlay = await getDesktopBackendRegistry().setThreadAgent({
      backend,
      threadId: request.threadId,
      agent: request.agent,
    });

    return {
      backend,
      threadId: request.threadId,
      agent: overlay.agent,
      agentChange: summarizeThreadAgentChange(overlay.queuedAgentChange),
    };
  }

  async setThreadTokenMiser(
    request: SetThreadTokenMiserRequest,
  ): Promise<SetThreadTokenMiserResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget)
        .setThreadTokenMiser(remoteRequest);
    }
    return await getDesktopBackendRegistry().setThreadTokenMiser(request);
  }

  async setThreadMonitorJobSuggestions(
    request: SetThreadMonitorJobSuggestionsRequest,
  ): Promise<SetThreadMonitorJobSuggestionsResponse> {
    const backend = request.backend ?? "codex";
    const overlay = await this.getOverlayStore().setThreadMonitorJobSuggestions({
      backend,
      threadId: request.threadId,
      enabled: request.enabled,
    });
    logDebug("setThreadMonitorJobSuggestions", {
      backend,
      threadId: request.threadId,
      monitorJobSuggestionsEnabled: overlay.monitorJobSuggestionsEnabled ?? null,
    });
    // Reuse the thread-agent notification path: it already tells every window
    // to re-read this thread's summary, and the override lives on the same
    // overlay row.
    await getDesktopBackendRegistry().publishLocalEvent({
      backend,
      notification: {
        method: "thread/agent/updated",
        params: {
          threadId: request.threadId,
        },
      },
    });
    return {
      backend,
      threadId: request.threadId,
      ...(overlay.monitorJobSuggestionsEnabled !== undefined
        ? { monitorJobSuggestionsEnabled: overlay.monitorJobSuggestionsEnabled }
        : {}),
    };
  }

  async setThreadJobMonitorCreation(
    request: SetThreadJobMonitorCreationRequest,
  ): Promise<SetThreadJobMonitorCreationResponse> {
    const { federationTarget, ...ownerRequest } = request;
    if (federationTarget && isRemoteFederationTarget(federationTarget)) {
      if (ownerRequest.backend !== undefined && ownerRequest.backend !== "codex") {
        throw new Error("Federated Job Monitor controls require a Codex thread.");
      }
      const runtime = getThreadOwner();
      if (!runtime.remoteTargetSupportsCapability(federationTarget, "thread_job_monitor_control")
        || !runtime.remoteTargetSupportsCapability(federationTarget, "turn_control")) {
        throw new Error("The owning instance does not offer Job Monitor controls over Federation.");
      }
      return await runtime.remoteBackend(federationTarget).setThreadJobMonitorCreation(ownerRequest);
    }
    return await getDesktopBackendRegistry().setThreadJobMonitorCreation(ownerRequest);
  }

  async reorderThreadPins(
    request: ReorderThreadPinsRequest,
  ): Promise<ReorderThreadPinsResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...remoteRequest } = request;
      if (request.move) {
        getThreadOwner().assertRemoteNavigationQueryProtocol(federationTarget);
      }
      const ownerPrefix = `remote:${federationTarget.instanceId}:`;
      const ownerKey = (key: string): string => key.startsWith(ownerPrefix) ? key.slice(ownerPrefix.length) : key;
      const result = await getThreadOwner()
        .remoteBackend(federationTarget)
        .reorderThreadPins({
          ...remoteRequest,
          threadKeys: remoteRequest.threadKeys?.map(ownerKey),
          move: remoteRequest.move ? (remoteRequest.move.direction
            ? { key: ownerKey(remoteRequest.move.key), direction: remoteRequest.move.direction }
            : remoteRequest.move.keepAtTop !== undefined
              ? { key: ownerKey(remoteRequest.move.key), keepAtTop: remoteRequest.move.keepAtTop }
              : { key: ownerKey(remoteRequest.move.key), anchorKey: ownerKey(remoteRequest.move.anchorKey), placement: remoteRequest.move.placement })
            : undefined,
        });
      return { pinnedRanks: Object.fromEntries(Object.entries(result.pinnedRanks).map(([key, rank]) => [
        key.startsWith("remote:") ? key : `${ownerPrefix}${key}`, rank,
      ])) };
    }
    // The pinned section interleaves local pins and viewer-owned remote
    // pins. The store assigns ranks from the FULL requested order in one
    // transaction, routing each key to its own storage — local thread
    // overlay vs the remote pin row — so remote ranks never reach the owner
    // and a mixed reorder is atomic.
    const overlayStore = this.getOverlayStore();
    const remotePins =
      !request.move && typeof overlayStore.listRemoteThreadPins === "function"
        ? await overlayStore.listRemoteThreadPins()
        : [];
    const remoteRefsByKey = Object.fromEntries(
      remotePins.map((pin) => [
        federatedThreadIdentityKey(pin.ref),
        pin.ref,
      ]),
    );
    const pinnedRanks = await overlayStore.reorderThreadPins({
      threadKeys: request.threadKeys,
      ...(request.move ? { move: request.move } : {}),
      remoteRefsByKey,
    });

    logDebug("reorderThreadPins", {
      pinCount: request.threadKeys?.length ?? 1,
      remotePinCount: Object.keys(remoteRefsByKey).length,
    });

    // Pin order is global across backends, so this is a global notification.
    // `backend` is required by publishLocalEvent but irrelevant here — use a
    // fixed value (matches the directory/pin/reordered handler).
    await getDesktopBackendRegistry().publishLocalEvent({
      backend: "codex",
      notification: {
        method: "thread/pin/reordered",
        params: {
          pinnedRanks,
        },
      },
    });

    return { pinnedRanks };
  }

  async hasRemoteThreadPin(request: HasRemoteThreadPinRequest): Promise<boolean> {
    validateRemoteThreadPinRef(request.ref);
    return await this.getOverlayStore().hasRemoteThreadPin({ ref: request.ref });
  }

  async addRemoteThreadPin(
    request: AddRemoteThreadPinRequest,
  ): Promise<AddRemoteThreadPinResponse> {
    const instanceId = validateRemoteThreadPinRef(request.ref);
    if (request.restoreArchivedMount) {
      const mount = request.restoreArchivedMount;
      if (federatedThreadIdentityKey(mount.ref) !== federatedThreadIdentityKey(request.ref)) {
        throw new Error("Archived viewer mount does not match the restored thread.");
      }
      const store = this.getOverlayStore();
      if (await store.restoreRemoteThreadPin(mount)) {
        await getDesktopBackendRegistry().publishLocalEvent({
          backend: mount.ref.backend,
          notification: { method: "navigation/remoteThreadPins/changed", params: {
            instanceId, threadId: mount.ref.threadId, pinned: Boolean(mount.localPinnedRank), membershipChanged: true,
          } },
        });
      }
      return { pin: await store.readRemoteThreadPin(request.ref) ?? mount };
    }
    const instanceLabel =
      request.instanceLabel
      ?? request.summary?.federation?.instanceLabel
      ?? instanceId;
    let localInstanceId: string | undefined;
    try {
      localInstanceId = getThreadOwner().localFederationInstanceId();
    } catch {
      // Without a federation identity no remote child can match a local parent.
    }
    const updatedParentOrders: Array<{ backend: AppServerBackendKind; parentThreadId: string }> = [];
    const pin = await this.getOverlayStore().addRemoteThreadPin({
      ref: request.ref,
      summary: request.summary,
      instanceLabel,
      pinnedVia: "explicit",
      localInstanceId,
      onLocalParentSubthreadOrderUpdated: (parent) => updatedParentOrders.push(parent),
    });
    for (const parent of updatedParentOrders) {
      await getDesktopBackendRegistry().publishLocalEvent({
        backend: parent.backend,
        notification: {
          method: "thread/subthreadOrder/updated",
          params: { parentThreadId: parent.parentThreadId },
        },
      });
    }
    const companionParentRef = await this.pinCompanionParent(
      request,
      instanceId,
      instanceLabel,
    );
    const rankedRef = await this.rankRemotePinForVisibility(request, companionParentRef);

    logDebug("addRemoteThreadPin", {
      backend: request.ref.backend,
      instanceId,
      threadId: request.ref.threadId,
    });

    // Publish the mount after both rows and any visibility rank are written.
    // The ranked companion moves sections and the previously orphaned child
    // can leave the roots altogether. Retire either unpinned anchor.
    const changedRef = rankedRef ?? request.ref;
    const changedInstanceId = isRemoteFederationTarget(changedRef.target) ? changedRef.target.instanceId : instanceId;
    const publication = {
      publicationId: randomUUID(),
      backend: changedRef.backend,
      instanceId: changedInstanceId,
      threadId: changedRef.threadId,
      pinned: true as const,
      ...(rankedRef && companionParentRef ? { anchorChanges: [
        { backend: rankedRef.backend, threadId: rankedRef.threadId, ownerInstanceId: changedInstanceId },
        { backend: request.ref.backend, threadId: request.ref.threadId, ownerInstanceId: instanceId },
      ] } : {}),
    };
    await getDesktopBackendRegistry().publishLocalEvent({
      backend: publication.backend,
      notification: {
        method: "navigation/remoteThreadPins/changed",
        params: publication,
      },
    });

    return { pin, publication };
  }

  /**
   * Deliberate opinion: pinning a remote sub-thread also pins its parent —
   * an orphan child renders as a bare top-level row, losing the nesting and
   * the parent's PR context that make it legible. One hop only (sub-threads
   * are one level deep), best-effort (the parent must exist in its owning
   * instance's current snapshot — an archived parent must not resurrect as a
   * phantom row), and never downgrades an existing explicit pin. Removal stays
   * per-row: companion pins are ordinary independent pins, tagged
   * `pinnedVia: "companion"` for future group-removal UX.
   */
  private async pinCompanionParent(
    request: AddRemoteThreadPinRequest,
    instanceId: string,
    instanceLabel: string,
  ): Promise<FederatedThreadRef | undefined> {
    const parentThreadId = request.summary?.parentThreadId;
    const parentBackend =
      request.summary?.parentThreadBackend ?? request.ref.backend;
    const parentInstanceId =
      request.summary?.parentThreadInstanceId ?? instanceId;
    if (
      !parentThreadId
      || (
        parentThreadId === request.ref.threadId
        && parentBackend === request.ref.backend
      )
    ) {
      return undefined;
    }
    try {
      const localInstanceId = (await getThreadOwner().health()).instanceId;
      if (parentInstanceId === localInstanceId) {
        return undefined;
      }
      const parentRef = buildFederatedThreadRef({
        backend: parentBackend,
        instanceId: parentInstanceId,
        threadId: parentThreadId,
      });
      const overlayStore = this.getOverlayStore();
      if (await overlayStore.hasRemoteThreadPin({ ref: parentRef })) {
        return parentRef;
      }
      const consumer = `pin-parent:${randomUUID()}`;
      let page: NavigationQueryPage;
      try {
        page = await this.getNavigationQueryPage({
          protocol: 2,
          consumer: "remote-window",
          inventory: "owner",
          federationTarget: { scope: "remote", instanceId: parentInstanceId },
          query: {
            kind: "exact",
            identities: [{ backend: parentBackend, threadId: parentThreadId, ownerInstanceId: parentInstanceId }],
            includeAncestry: false,
          },
          pageSize: 1,
        }, consumer);
      } finally {
        getDesktopNavigationQueryPool().release(consumer);
      }
      if (page.protocol !== 2 || page.coverage.state !== "complete" || !page.complete || page.nextCursor || page.unchanged) {
        return undefined;
      }
      const parentSummary = page.entries.find(({ row }) => row.ref.backend === parentBackend
        && row.ref.threadId === parentThreadId && row.ref.ownerInstanceId === parentInstanceId
        && row.source === parentBackend && row.id === parentThreadId)?.row;
      if (!parentSummary || parentSummary.archivedAt !== undefined) {
        return undefined;
      }
      const updatedParentOrders: Array<{ backend: AppServerBackendKind; parentThreadId: string }> = [];
      await overlayStore.addRemoteThreadPin({
        ref: parentRef,
        summary: parentSummary,
        instanceLabel:
          parentSummary.federation?.instanceLabel ?? instanceLabel,
        pinnedVia: "companion",
        localInstanceId,
        onLocalParentSubthreadOrderUpdated: (parent) => updatedParentOrders.push(parent),
      });
      for (const parent of updatedParentOrders) {
        await getDesktopBackendRegistry().publishLocalEvent({
          backend: parent.backend,
          notification: {
            method: "thread/subthreadOrder/updated",
            params: { parentThreadId: parent.parentThreadId },
          },
        });
      }
      logDebug("addRemoteThreadPin:companion-parent", {
        backend: parentBackend,
        instanceId: parentInstanceId,
        threadId: parentThreadId,
        childThreadId: request.ref.threadId,
      });
      return parentRef;
    } catch (error) {
      // Companion pinning is a convenience — the explicit pin must succeed
      // regardless.
      appServerLog.warn("Companion parent pin failed.", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * Mirror of the created-thread visibility auto-pin (backend-registry):
   * when the freshly pinned remote thread's home directory group has its
   * Unpinned section collapsed and the pinned section is in use,
   * the row would be invisible — give its top-level row a VIEWER-owned rank
   * so it surfaces at the top of Pins. The top-level row is the companion
   * parent when one is pinned; otherwise the thread itself, since a child
   * whose parent is absent from the list renders top-level. Reads
   * overlay-store scans and
   * the cached directory summaries from the last snapshot build — never a
   * fresh snapshot, so pin latency stays independent of backends and peers.
   * Best-effort; the pin itself must succeed regardless.
   */
  private async rankRemotePinForVisibility(
    request: AddRemoteThreadPinRequest,
    companionParentRef: FederatedThreadRef | undefined,
  ): Promise<FederatedThreadRef | undefined> {
    try {
      const targetRef = companionParentRef ?? request.ref;
      const overlayStore = this.getOverlayStore();
      const pins =
        typeof overlayStore.listRemoteThreadPins === "function"
          ? await overlayStore.listRemoteThreadPins()
          : [];
      const targetPin = pins.find(
        (pin) =>
          pin.ref.backend === targetRef.backend
          && pin.ref.threadId === targetRef.threadId
          && isRemoteFederationTarget(pin.ref.target)
          && isRemoteFederationTarget(targetRef.target)
          && pin.ref.target.instanceId === targetRef.target.instanceId,
      );
      // An already-ranked row needs nothing.
      if (!targetPin || targetPin.localPinnedRank) {
        return;
      }
      const targetSummary = targetPin.summary ?? request.summary;
      // Cached from the last snapshot build — always warm in a running
      // window; a cold cache just skips this best-effort step.
      const directories = [...this.lastDirectoriesByKey.values()];
      const homeIndex = findRemoteHomeDirectoryIndex(
        directories,
        targetSummary ?? { linkedDirectories: [] },
      );
      const home = homeIndex === undefined ? undefined : directories[homeIndex];
      if (!home?.directoryThreadsCollapsed) {
        return;
      }
      const localRanks = await overlayStore.listPinnedThreadOverlayRanks();
      // Mirror the created-thread rule: only when the pinned section is in
      // use would the row otherwise be invisible.
      const hasPinnedTopLevelThread =
        localRanks.some((entry) => !entry.parentThreadId)
        || pins.some(
          (pin) => pin.localPinnedRank && !pin.summary?.parentThreadId,
        );
      if (!hasPinnedTopLevelThread) {
        return;
      }
      const pinnedRank = buildPrependPinRank([
        ...localRanks.map((entry) => entry.pinnedRank),
        ...pins.map((pin) => pin.localPinnedRank),
      ]);
      await overlayStore.setRemoteThreadLocalPin({
        ref: targetRef,
        pinnedRank,
      });
      logDebug("addRemoteThreadPin:visibility-rank", {
        backend: targetRef.backend,
        threadId: targetRef.threadId,
        directoryKey: home.key,
      });
      return targetRef;
    } catch (error) {
      appServerLog.warn("Remote pin visibility rank failed.", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  async removeRemoteThreadPin(
    request: RemoveRemoteThreadPinRequest,
  ): Promise<RemoveRemoteThreadPinResponse> {
    const instanceId = validateRemoteThreadPinRef(request.ref);
    // Local DELETE only — removal must keep working while the owning
    // instance is unreachable, and the owner's thread is untouched.
    const removed = await this.getOverlayStore().removeRemoteThreadPin({
      ref: request.ref,
    });

    logDebug("removeRemoteThreadPin", {
      backend: request.ref.backend,
      instanceId,
      threadId: request.ref.threadId,
      removed,
    });

    if (removed) await this.publishRemovedRemoteThreadPin(request.ref, instanceId);
    return { removed };
  }

  private async publishRemovedRemoteThreadPin(ref: FederatedThreadRef, instanceId: string): Promise<void> {
    await getDesktopBackendRegistry().publishLocalEvent({
      backend: ref.backend,
      notification: {
        method: "navigation/remoteThreadPins/changed",
        params: { instanceId, threadId: ref.threadId, pinned: false },
      },
    });
  }

  /**
   * VIEWER-owned pin rank for a remote thread in the main window's list.
   * Never routed to the owner: pin or unpin here and only the viewer knows.
   * (Remote-viewer windows keep the existing setThreadPin owner routing —
   * operating the owner's pinned section is intended there.)
   */
  async setRemoteThreadLocalPin(
    request: SetRemoteThreadLocalPinRequest,
  ): Promise<SetRemoteThreadLocalPinResponse> {
    const instanceId = validateRemoteThreadPinRef(request.ref);
    const result = await this.getOverlayStore().setRemoteThreadLocalPin({
      ref: request.ref,
      pinned: request.pinned,
      pinnedRank: request.pinnedRank,
      expectedPinnedRank: request.expectedPinnedRank,
    });
    if (result.applied === false) return { ref: request.ref, ...result };
    await getDesktopBackendRegistry().publishLocalEvent({
      backend: request.ref.backend,
      notification: {
        method: "navigation/remoteThreadPins/changed",
        params: {
          instanceId,
          threadId: request.ref.threadId,
          pinned: Boolean(result.pinnedRank),
          membershipChanged: false,
        },
      },
    });
    return {
      ref: request.ref, pinnedRank: result.pinnedRank,
      ...(result.applied === true ? { applied: true } : {}),
    };
  }

  async jumpSearchRemoteThreads(
    request: FederationJumpSearchRequest,
    onProgress?: (progress: FederationJumpSearchProgress) => void,
  ): Promise<FederationJumpSearchResponse> {
    return await searchNavigationOwners({ request, onProgress,
      owners: getThreadOwner().connectedPeerTargets().filter((peer) => peer.capabilities.includes("thread_navigation")),
      readPage: async (query) => {
        const consumer = `jump-search:${randomUUID()}`;
        try { return await this.getNavigationQueryPage(query, consumer); }
        finally { getDesktopNavigationQueryPool().release(consumer); }
      },
    });
  }

  async setThreadParent(
    request: SetThreadParentRequest,
  ): Promise<SetThreadParentResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...ownerRequest } = request;
      const federationRuntime = getThreadOwner();
      if (request.expectedParent !== undefined) {
        federationRuntime.assertRemoteNavigationQueryProtocol(federationTarget);
      }
      const response = await federationRuntime
        .remoteBackend(federationTarget)
        .setThreadParent(ownerRequest);
      try {
        const pins = await this.getOverlayStore().listRemoteThreadPins();
        const pin = pins.find(
          (candidate) =>
            candidate.ref.backend === response.backend
            && candidate.ref.threadId === response.threadId
            && isRemoteFederationTarget(candidate.ref.target)
            && candidate.ref.target.instanceId === federationTarget.instanceId,
        );
        if (pin?.summary) {
          const summary = { ...pin.summary };
          if (response.parentThreadId) {
            summary.parentThreadId = response.parentThreadId;
            summary.parentThreadBackend = response.parentThreadBackend;
            summary.parentThreadInstanceId = response.parentThreadInstanceId;
          } else {
            delete summary.parentThreadId;
            delete summary.parentThreadBackend;
            delete summary.parentThreadInstanceId;
          }
          await this.getOverlayStore().updateRemoteThreadPinSnapshots([{
            ref: pin.ref,
            summary,
            instanceLabel: pin.instanceLabel,
          }]);
        }
        // Nesting unpins, as a local thread's link does. This viewer's own
        // rank would otherwise bring the row back to its pins on refresh.
        if (pin?.localPinnedRank && response.parentThreadId) {
          await this.getOverlayStore().setRemoteThreadLocalPin({ ref: pin.ref, pinned: false });
        }
      } catch (error) {
        // The relationship mutation already committed on the owner. Keep that
        // success authoritative even if this viewer's cached pin cannot patch.
        appServerLog.warn("Remote parent change cache update failed.", {
          error: error instanceof Error ? error.message : String(error),
          instanceId: federationTarget.instanceId,
          threadId: response.threadId,
        });
      }
      federationRuntime.remoteThreadSummaries().invalidate(
        federationTarget.instanceId,
      );
      return response;
    }
    const backend = request.backend ?? "codex";
    const overlay = await this.getOverlayStore().setThreadParent({
      backend,
      threadId: request.threadId,
      parentThreadId: request.parentThreadId,
      parentThreadBackend: request.parentThreadBackend,
      parentThreadInstanceId: request.parentThreadInstanceId,
      expectedParent: request.expectedParent,
    });

    // A working thread moved into a settled tray brings that tray back.
    await afterLocalThreadParentChanged({ backend, threadId: request.threadId });

    logDebug("setThreadParent", {
      backend,
      threadId: request.threadId,
      parentThreadId: overlay.parentThreadId ?? null,
      parentThreadBackend: overlay.parentThreadBackend ?? null,
      parentThreadInstanceId: overlay.parentThreadInstanceId ?? null,
    });

    await getDesktopBackendRegistry().publishLocalEvent({
      backend,
      notification: overlay.parentThreadId
        ? {
            method: "thread/parent/set",
            params: {
              threadId: request.threadId,
              parentThreadId: overlay.parentThreadId,
              parentThreadBackend: overlay.parentThreadBackend,
              parentThreadInstanceId: overlay.parentThreadInstanceId,
            },
          }
        : {
            method: "thread/parent/cleared",
            params: {
              threadId: request.threadId,
            },
          },
    });

    return {
      backend,
      threadId: request.threadId,
      parentThreadId: overlay.parentThreadId,
      parentThreadBackend: overlay.parentThreadBackend,
      parentThreadInstanceId: overlay.parentThreadInstanceId,
    };
  }

  async updateSubthreadOrder(
    request: UpdateSubthreadOrderRequest,
  ): Promise<UpdateSubthreadOrderResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...ownerRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .updateSubthreadOrder(ownerRequest);
    }
    const response = await updateLocalSubthreadOrder(request, {
      peers: getThreadOwner().peerChildSource(),
    });
    logDebug("updateSubthreadOrder", {
      backend: response.backend,
      parentThreadId: request.parentThreadId,
      // A relative move answers no order; name what moved instead.
      ...(response.threadIds
        ? { childCount: response.threadIds.length }
        : { movedThreadId: request.move?.threadId ?? request.insertAfter?.threadId }),
    });
    return response;
  }

  async setSubthreadsCollapsed(
    request: SetSubthreadsCollapsedRequest,
  ): Promise<SetSubthreadsCollapsedResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...ownerRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .setSubthreadsCollapsed(ownerRequest);
    }
    const backend = request.backend ?? "codex";
    const overlay = await this.getOverlayStore().setSubthreadsCollapsed({
      backend,
      parentThreadId: request.parentThreadId,
      collapsed: request.collapsed,
    });

    logDebug("setSubthreadsCollapsed", {
      backend,
      parentThreadId: request.parentThreadId,
      collapsed: overlay.subthreadsCollapsed === true,
    });

    await getDesktopBackendRegistry().publishLocalEvent({
      backend,
      notification: {
        method: "thread/subthreadsCollapsed/updated",
        params: {
          parentThreadId: request.parentThreadId,
          collapsed: overlay.subthreadsCollapsed === true,
        },
      },
    });

    return {
      backend,
      parentThreadId: request.parentThreadId,
      collapsed: overlay.subthreadsCollapsed === true,
    };
  }

  async setDirectoryPin(
    request: SetDirectoryPinRequest,
  ): Promise<SetDirectoryPinResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget).setDirectoryPin(remoteRequest);
    }
    return await setLocalDirectoryPin(request);
  }

  async reorderDirectoryPins(
    request: ReorderDirectoryPinsRequest,
  ): Promise<ReorderDirectoryPinsResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      const { federationTarget, ...remoteRequest } = request;
      return await getThreadOwner().remoteBackend(federationTarget).reorderDirectoryPins(remoteRequest);
    }
    return await reorderLocalDirectoryPins(request);
  }

  async setDirectoryThreadsCollapsed(
    request: SetDirectoryThreadsCollapsedRequest,
  ): Promise<SetDirectoryThreadsCollapsedResponse> {
    rejectNonUserDirectoryKey(request.directoryKey);

    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const overlay = await this.getOverlayStore()
        .setRemoteDirectoryThreadsCollapsed({
          instanceId: request.federationTarget.instanceId,
          directoryKey: request.directoryKey,
          collapsed: request.collapsed,
          ...(request.section ? { section: request.section } : {}),
        });
      const collapsed = request.section === "settled"
        ? overlay.settledCollapsed === true
        : request.section === "snoozed"
          ? overlay.snoozedCollapsed !== false
          : overlay.directoryThreadsCollapsed === true;
      logDebug("setDirectoryThreadsCollapsed:remote-viewer", {
        instanceId: request.federationTarget.instanceId,
        directoryKey: request.directoryKey,
        section: request.section ?? "unpinned",
        collapsed,
      });
      return {
        directoryKey: request.directoryKey,
        collapsed,
        ...(request.section ? { section: request.section } : {}),
      };
    }

    const overlay = await this.getOverlayStore().setDirectoryThreadsCollapsed({
      directoryKey: request.directoryKey,
      collapsed: request.collapsed,
      ...(request.section ? { section: request.section } : {}),
    });
    const collapsed = request.section === "settled"
      ? overlay.settledCollapsed === true
      : request.section === "snoozed"
        ? overlay.snoozedCollapsed !== false
        : overlay.directoryThreadsCollapsed === true;

    logDebug("setDirectoryThreadsCollapsed", {
      directoryKey: request.directoryKey,
      section: request.section ?? "unpinned",
      collapsed,
    });

    await getDesktopBackendRegistry().publishLocalEvent({
      backend: "codex",
      notification: request.section === "settled"
        ? { method: "directory/settledCollapsed/updated", params: { directoryKey: request.directoryKey, collapsed } }
        : request.section === "snoozed"
          ? { method: "directory/snoozedCollapsed/updated", params: { directoryKey: request.directoryKey, collapsed } }
          : { method: "directory/threadsCollapsed/updated", params: { directoryKey: request.directoryKey, collapsed } },
    });

    return {
      directoryKey: request.directoryKey,
      collapsed,
      ...(request.section ? { section: request.section } : {}),
    };
  }

  /**
   * A Waiting on you card's Release wait: the operator marks the held
   * prerequisite done on this thread's own wait. The coordinator refuses one
   * that is no longer open, and the card keeps that error.
   */
  async markHeldDependencyDone(request: {
    backend: AppServerBackendKind;
    threadId: string;
    dependencyId: string;
    conditionIndex: number;
  }): Promise<{ summary: string }> {
    await this.manageLocalThreadDependencies({
      action: "mark_done", backend: request.backend, threadId: request.threadId,
      dependencyId: request.dependencyId, conditionIndex: request.conditionIndex,
      note: "Released by the operator from its Waiting on you card", brief: true,
    }, undefined, "operator");
    return { summary: "Wait released" };
  }

  /** What navigation rows read about peers; see `thread-dependency-operator-requests.ts`. */
  operatorRequestScope(): OperatorRequestScope {
    return this.operatorRequests.scope();
  }

  async catchUpPeerOperatorRequests(instanceId: string): Promise<void> {
    if (getAppStateMode()) await this.operatorRequests.peerConnected(instanceId);
  }

  /** Call before the federation runtime goes away; it ends before this service does. */
  stopPeerOperatorRequests(): void {
    this.operatorRequests.stop();
  }

  async forgetPeerOperatorRequests(instanceId: string): Promise<void> {
    if (getAppStateMode()) await this.operatorRequests.peerRevoked(instanceId);
  }

  /**
   * Add one hands-off rule to the thread's project, as the operator's click
   * on an agent's proposal card. A rule already there is a no-op; the list's
   * cap is a refusal, not a silent drop.
   */
  async addThreadProjectHandsOffRule(request: {
    backend: AppServerBackendKind;
    threadId: string;
    repository: string;
    label?: string;
  }): Promise<{ summary: string }> {
    const [rule] = normalizeHandsOffRules([{ repository: request.repository, label: request.label }]);
    if (!rule) throw new Error("That hands-off rule needs a repository as owner/name.");
    const index = getProjectForgeAutomationIndex();
    const directoryKey = this.threadForgeDirectoryKey(request);
    if (!directoryKey) throw new Error("This thread is in no Directories project, so it has no Forge Automation to add the rule to.");
    const label = index.label(directoryKey);
    const current = resolveProjectForgeAutomation(index.get(directoryKey));
    const existing = current.handsOff ?? [];
    const described = rule.label ? `PRs into ${rule.repository} labeled ${rule.label}` : `PRs into ${rule.repository}`;
    const key = (entry: { repository: string; label?: string }) => `${entry.repository}\n${entry.label ?? ""}`.toLowerCase();
    if (existing.some((entry) => key(entry) === key(rule))) {
      return { summary: `${label} already leaves ${described} hands-off` };
    }
    if (existing.length >= MAX_HANDS_OFF_RULES) {
      throw new Error(`${label} already has ${MAX_HANDS_OFF_RULES} hands-off rules. Remove one in Forge Automation first.`);
    }
    await this.setProjectForgeAutomation({ directoryKey, automation: { ...current, handsOff: [...existing, rule] } });
    return { summary: `${label} now leaves ${described} hands-off` };
  }

  /**
   * Save a local Directories project's Forge Automation in one commit, then
   * apply it: repairs the project no longer allows are cancelled, and a
   * resume re-checks its PRs and PR prerequisites at once. Polling follows
   * on its next tick, since every tick reads the index.
   */
  async setProjectForgeAutomation(
    request: SetProjectForgeAutomationRequest,
  ): Promise<SetProjectForgeAutomationResponse> {
    const directoryKey = readProjectForgeDirectoryKey(request);
    if (!request.automation || typeof request.automation !== "object") {
      throw new Error("Forge Automation settings are required.");
    }
    const owner = remoteProjectForgeOwner(request);
    if (owner) {
      return await owner.setProjectForgeAutomation({
        directoryKey,
        automation: resolveProjectForgeAutomation(request.automation),
      });
    }
    const index = getProjectForgeAutomationIndex();
    const previous = index.get(directoryKey);
    const overlay = await this.getOverlayStore().setDirectoryForgeAutomation({
      directoryKey,
      automation: resolveProjectForgeAutomation(request.automation),
      now: Date.now(),
    });
    const automation = resolveProjectForgeAutomation(overlay.forgeAutomation);
    const stored = isDefaultProjectForgeAutomation(automation) ? undefined : automation;
    index.set(directoryKey, stored ?? null);

    logDebug("setProjectForgeAutomation", {
      directoryKey,
      paused: automation.paused,
      autoFixMergeConflicts: automation.autoFixMergeConflicts,
      autoFixCiFailures: automation.autoFixCiFailures,
      prWatches: automation.prWatches,
    });

    await getDesktopBackendRegistry().publishLocalEvent({
      backend: "codex",
      notification: {
        method: "directory/forgeAutomation/updated",
        params: { directoryKey, automation: stored ?? null },
      },
    });
    await this.applyProjectForgeAutomationChange(directoryKey, previous, stored)
      .catch((error: unknown) => {
        appServerLog.warn("failed to apply project Forge Automation", {
          directoryKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return { directoryKey, automation };
  }

  /** Wake-ups the project's paused threads hold, for the resume dialog. */
  async listProjectHeldWakeups(
    request: ListProjectHeldWakeupsRequest,
  ): Promise<ListProjectHeldWakeupsResponse> {
    const directoryKey = readProjectForgeDirectoryKey(request);
    const owner = remoteProjectForgeOwner(request);
    if (owner) return await owner.listProjectHeldWakeups({ directoryKey });
    return {
      directoryKey,
      wakeups: getDesktopBackendRegistry().listProjectHeldWakeups(directoryKey),
    };
  }

  /** Send or discard held wake-ups; an operator action, allowed while paused. */
  async resolveProjectHeldWakeups(
    request: ResolveProjectHeldWakeupsRequest,
  ): Promise<ResolveProjectHeldWakeupsResponse> {
    const directoryKey = readProjectForgeDirectoryKey(request);
    assertProjectHeldWakeupResolutions(request.resolutions);
    const owner = remoteProjectForgeOwner(request);
    if (owner) {
      return await owner.resolveProjectHeldWakeups({
        directoryKey,
        resolutions: request.resolutions,
      });
    }
    return await getDesktopBackendRegistry().resolveProjectHeldWakeups({
      directoryKey,
      resolutions: request.resolutions,
    });
  }

  /** Threads filed under a project: the last scan's, plus any newer ones. */
  private projectThreadKeys(directoryKey: string): string[] {
    const index = getProjectForgeAutomationIndex();
    const threadKeys = new Set(index.threadKeysForDirectory(directoryKey));
    for (const threadKey of this.attachedPrsByThreadKey.keys()) {
      if (threadKeys.has(threadKey)) continue;
      const identity = parseThreadIdentityKey(threadKey);
      if (identity && index.directoryKeyForThread(
        identity,
        () => getDesktopBackendRegistry().getCachedThreadSummary(identity),
      ) === directoryKey) {
        threadKeys.add(threadKey);
      }
    }
    return [...threadKeys];
  }

  private async applyProjectForgeAutomationChange(
    directoryKey: string,
    previous: ProjectForgeAutomation | undefined,
    next: ProjectForgeAutomation | undefined,
  ): Promise<void> {
    this.secondaryMergeWaits = undefined;
    const threadKeys = this.projectThreadKeys(directoryKey);
    if (threadKeys.length === 0) return;
    const narrowsAutoFix = Boolean(next)
      && (!projectAllowsAutoFixKind(next, "merge-conflict") || !projectAllowsAutoFixKind(next, "ci-failure"));
    if (narrowsAutoFix && getAppStateMode()) {
      const coordinator = this.getPrAutoDispatchCoordinator();
      for (const threadKey of threadKeys) {
        const identity = parseThreadIdentityKey(threadKey);
        if (identity) await coordinator.cancelPendingDisallowedByProject(identity);
      }
    }
    const handsOffChanged = JSON.stringify(previous?.handsOff ?? [])
      !== JSON.stringify(next?.handsOff ?? []);
    if (handsOffChanged && getAppStateMode()) {
      // Poll now, so a new label rule's labels arrive before a pending
      // repair dispatches; that repair is cancelled at dispatch.
      this.prPollingScheduler?.noteThreadInteraction(threadKeys);
      void this.prPollingScheduler?.tick().catch((error: unknown) => {
        appServerLog.debug("hands-off PR poll failed", {
          directoryKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    if (projectNeverMerges(previous) !== projectNeverMerges(next)
      || projectMergeBranches(previous).join("\n") !== projectMergeBranches(next).join("\n")
      || projectAllowsPrOffers(previous) !== projectAllowsPrOffers(next)
      || handsOffChanged) {
      // Withdraw an open offer now (a merge offer in a never-merge project,
      // any offer the project no longer allows), or offer it again: a
      // reviewed, green PR may see no further transition to re-evaluate it.
      this.prReviewOfferCoordinator?.reevaluate(threadKeys.flatMap((threadKey) => {
        const attachment = this.attachedPrsByThreadKey.get(threadKey);
        return (attachment?.prs ?? [])
          .filter((pr) => this.matchesPrimaryRepository(pr, attachment?.primaryRepoKey))
          .map(getPrStatusKey);
      }));
    }
    const resumedPolling = !projectAllowsForgePolling(previous) && projectAllowsForgePolling(next);
    if (resumedPolling) {
      // Thaw and poll the project's PRs now rather than on their next slot.
      // Nothing missed while paused is replayed: only current status counts.
      this.prPollingScheduler?.noteThreadInteraction(threadKeys);
      void this.prPollingScheduler?.tick().catch((error: unknown) => {
        appServerLog.debug("resume PR poll failed", {
          directoryKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    // CI run waits are checked only while their project allows PR watches.
    if (projectAllowsPrWatches(previous) !== projectAllowsPrWatches(next)) {
      this.threadDependencyCiRunPoller?.sync();
      this.threadDependencyMergeBuildPoller?.sync();
      this.ciApprovalPoller?.sync();
    }
    if (!projectAllowsPrWatches(previous) && projectAllowsPrWatches(next) && getAppStateMode()) {
      this.dependencyPollSnapshot = undefined;
      await this.getThreadDependencyCoordinator().handlePrEvent();
      // A merge or close seen while watches were held left its watch
      // pending, and the poller no longer fetches a terminal PR. Re-offer it.
      for (const threadKey of threadKeys) {
        const identity = parseThreadIdentityKey(threadKey);
        if (identity) await this.retryPendingPrTerminalWatches(identity);
      }
    } else if (projectAllowsPrWatches(previous) && !projectAllowsPrWatches(next) && getAppStateMode()) {
      // Pausing sends no PR event, and a paused project's PRs send none
      // after it. Re-evaluate now, so a wait whose read was just dropped
      // says it is not being checked instead of claiming a recheck.
      this.dependencyPollSnapshot = undefined;
      await this.getThreadDependencyCoordinator().handlePrEvent();
    }
  }

  async ensureDirectoryLaunchpad(
    request: EnsureDirectoryLaunchpadRequest,
  ): Promise<EnsureDirectoryLaunchpadResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const {
        federationTarget,
        gitStatus: snapshotGitStatus,
        ...ownerRequest
      } = request;
      const federationRuntime = getThreadOwner();
      const ownerResponse =
        federationRuntime.remoteTargetSupportsCapability(
          federationTarget,
          "launchpad_metadata",
        )
          ? await federationRuntime
              .remoteBackend(federationTarget)
              .ensureDirectoryLaunchpad(ownerRequest)
          : undefined;
      const ownerGitStatus =
        ownerResponse?.gitStatus
        ?? snapshotGitStatus
        ?? (request.currentBranch
          ? { currentBranch: request.currentBranch }
          : undefined);
      const registry = getDesktopBackendRegistry();
      const resolvedDirectoryKind =
        ownerResponse?.launchpad.directoryKind ?? request.directoryKind;
      const resolvedDirectoryLabel =
        ownerResponse?.launchpad.directoryLabel ?? request.directoryLabel;
      const resolvedDirectoryPath =
        ownerResponse?.launchpad.directoryPath ?? request.directoryPath;
      const localResponse = await registry.ensureDirectoryLaunchpad(
        {
          ...ownerRequest,
          directoryKind: resolvedDirectoryKind,
          directoryLabel: resolvedDirectoryLabel,
          directoryPath: resolvedDirectoryPath,
          currentBranch: undefined,
        },
        {
          skipFilesystemInspection: true,
          skipMcpConnectionDefaults: true,
          owner: federationTarget,
        },
      );
      const resolved = ownerResponse
        ? await resolveRemoteLaunchpadSettings({
            directoryKey: request.directoryKey,
            directoryKind: resolvedDirectoryKind,
            directoryPath: resolvedDirectoryPath,
            localResponse,
            ownerResponse,
            ownerGitStatus,
            preferredBackend: request.preferredBackend,
            updateDraftSettings: async (patch, ownerProviderSettings, options) =>
              (await registry.updateDirectoryLaunchpad(
                { directoryKey: request.directoryKey, patch },
                {
                  skipFilesystemInspection: true,
                  ...(ownerProviderSettings ? { ownerProviderSettings } : {}),
                  ...(options.clearSettingsTouched ? { clearSettingsTouched: true } : {}),
                  onlyIf: options.onlyIf,
                  owner: federationTarget,
                },
              )).launchpad,
          })
        : { response: localResponse, ownerSettingsKey: undefined };
      const resolvedLocalResponse = resolved.response;
      const branchName = reconcileRemoteLaunchpadBranch(
        resolvedLocalResponse.launchpad.branchName,
        ownerGitStatus,
      );
      return {
        ...resolvedLocalResponse,
        defaults: ownerResponse?.defaults ?? resolvedLocalResponse.defaults,
        launchpad: {
          ...resolvedLocalResponse.launchpad,
          federationTarget,
          directoryKind: resolvedDirectoryKind,
          directoryLabel: resolvedDirectoryLabel,
          directoryPath: resolvedDirectoryPath,
          codexEnvironmentOptions:
            ownerResponse?.launchpad.codexEnvironmentOptions,
          branchName,
          ...(resolved.ownerSettingsKey !== undefined
            && resolvedLocalResponse.launchpad.syncedOwnerSettingsKey === undefined
            ? { syncedOwnerSettingsKey: resolved.ownerSettingsKey }
            : {}),
        },
        gitStatus: ownerGitStatus,
        // The owner resolved its defaults from `preferredBackend` against its
        // own providers; the local draft above used this instance's.
        ...preferredBackendFallback(
          request.preferredBackend,
          ownerResponse?.defaults.backend,
        ),
      };
    }

    const refreshed = await this.directoryGitStatus.refreshLaunchpadDirectoryGitStatus(request);
    const response = await getDesktopBackendRegistry().ensureDirectoryLaunchpad(
      refreshed.request,
    );
    return {
      ...response,
      ...(refreshed.gitStatus !== undefined
        ? { gitStatus: refreshed.gitStatus }
        : {}),
      ...(refreshed.gitStatusFetchedAt !== undefined ? { gitStatusFetchedAt: refreshed.gitStatusFetchedAt } : {}),
      ...preferredBackendFallback(request.preferredBackend, response.defaults.backend),
    };
  }

  async updateDirectoryLaunchpad(
    request: UpdateDirectoryLaunchpadRequest,
  ): Promise<UpdateDirectoryLaunchpadResponse> {
    // A peer's draft is stored apart from this machine's draft for its key.
    return await getDesktopBackendRegistry().updateDirectoryLaunchpad(request, {
      owner: request.federationTarget,
    });
  }

  async resetDirectoryLaunchpad(
    request: ResetDirectoryLaunchpadRequest,
  ): Promise<ResetDirectoryLaunchpadResponse> {
    return await getDesktopBackendRegistry().resetDirectoryLaunchpad(request, {
      owner: request.federationTarget,
    });
  }

  async pickDirectoryFromDisk(
    parentWindow?: unknown,
  ): Promise<PickDirectoryFromDiskResponse> {
    const e2ePickPath = process.env.PWRAGENT_REPLAY_FIXTURE_PATH
      ? process.env.PWRAGENT_E2E_PICK_DIRECTORY_PATH?.trim()
      : undefined;
    if (e2ePickPath) {
      return { canceled: false, path: e2ePickPath };
    }

    // Anchor the dialog to whichever window dispatched the IPC so it
    // appears as a sheet on macOS (the renderer's expectation) instead
    // of floating free. `dialog.showOpenDialog` accepts an optional
    // `BrowserWindow` first arg for exactly this; if the caller didn't
    // pass one we fall back to the focused window.
    // Open where the user last browsed (the parent of their last pick), else the
    // home folder — much friendlier than the OS default, which is Documents on a
    // fresh Windows profile and looks like you can't escape it.
    const defaultPath = this.lastPickedDirectoryParent ?? os.homedir();
    const result = await getOwnerHostServices().ui.pickFiles({
      title: "Add directory",
      buttonLabel: "Add directory",
      defaultPath,
      properties: ["openDirectory", "createDirectory"],
    }, parentWindow);
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    this.lastPickedDirectoryParent = path.dirname(result.filePaths[0]);
    return { canceled: false, path: result.filePaths[0] };
  }

  async pickFileFromDisk(
    parentWindow?: unknown,
  ): Promise<PickFileFromDiskResponse> {
    const e2ePickPaths = process.env.PWRAGENT_REPLAY_FIXTURE_PATH
      ? process.env.PWRAGENT_E2E_PICK_FILE_PATHS?.trim()
      : undefined;
    if (e2ePickPaths) {
      return {
        canceled: false,
        paths: e2ePickPaths.split(":").filter(Boolean),
      };
    }

    const defaultPath = this.lastPickedDirectoryParent ?? os.homedir();
    const options = {
      title: "Add file",
      buttonLabel: "Add file",
      defaultPath,
      properties: ["openFile", "multiSelections"] as Array<
        "openFile" | "multiSelections"
      >,
    };
    const result = await getOwnerHostServices().ui.pickFiles(options, parentWindow);
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    this.lastPickedDirectoryParent = path.dirname(result.filePaths[0]);
    return { canceled: false, paths: result.filePaths };
  }

  /**
   * Combined file-or-directory reference picker. Only macOS can combine
   * `openFile` + `openDirectory` in one dialog (Electron limitation on
   * Windows/Linux — which is why the composer's reference picker keeps
   * separate "Add directory…" / "Add file…" actions off-macOS). Each
   * pick is classified via `fs.stat`; unreadable paths are skipped.
   */
  async pickReferenceFromDisk(
    parentWindow?: unknown,
  ): Promise<PickReferenceFromDiskResponse> {
    const e2ePickPaths = process.env.PWRAGENT_REPLAY_FIXTURE_PATH
      ? process.env.PWRAGENT_E2E_PICK_REFERENCE_PATHS?.trim()
      : undefined;
    if (e2ePickPaths) {
      return {
        canceled: false,
        entries: classifyReferencePaths(e2ePickPaths.split(":").filter(Boolean)),
      };
    }

    const defaultPath = this.lastPickedDirectoryParent ?? os.homedir();
    const options = {
      title: "Add reference",
      buttonLabel: "Add reference",
      defaultPath,
      properties: (process.platform === "darwin"
        ? ["openFile", "openDirectory", "multiSelections"]
        : ["openFile", "multiSelections"]) as Array<
        "openFile" | "openDirectory" | "multiSelections"
      >,
    };
    const result = await getOwnerHostServices().ui.pickFiles(options, parentWindow);
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    this.lastPickedDirectoryParent = path.dirname(result.filePaths[0]);
    return { canceled: false, entries: classifyReferencePaths(result.filePaths) };
  }

  async listRecentFileReferences(
    request: ListRecentFileReferencesRequest = {},
  ): Promise<ListRecentFileReferencesResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      return await getThreadOwner()
        .remoteBackend(request.federationTarget)
        .listRecentFileReferences();
    }
    return {
      files: listRecentFileReferencePaths().map((filePath) => ({
        label: path.basename(filePath),
        path: filePath,
      })),
    };
  }

  async recordRecentFileReferences(
    request: RecordRecentFileReferencesRequest,
  ): Promise<void> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...ownerRequest } = request;
      await getThreadOwner()
        .remoteBackend(federationTarget)
        .recordRecentFileReferences(ownerRequest);
      return;
    }
    recordRecentFileReferencePaths(request.paths ?? []);
  }

  async listModelSettingsRecents(
    request: ListModelSettingsRecentsRequest,
  ): Promise<ListModelSettingsRecentsResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...ownerRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .listModelSettingsRecents(ownerRequest);
    }
    return {
      recents: listModelSettingsRecents(request.scope),
    };
  }

  async recordModelSettingsRecent(
    request: RecordModelSettingsRecentRequest,
  ): Promise<void> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...ownerRequest } = request;
      await getThreadOwner()
        .remoteBackend(federationTarget)
        .recordModelSettingsRecent(ownerRequest);
      return;
    }
    recordModelSettingsRecent(request.scope, request.recent);
  }

  async withDirectoryRegistrationBatch<T>(
    run: (
      register: (
        request: RegisterDirectoryFromDiskRequest,
      ) => Promise<RegisterDirectoryFromDiskResponse>,
    ) => Promise<T>,
  ): Promise<T> {
    let cachedLaunchpads:
      | Array<{ directoryKey: string; directoryKind: string; registeredAt?: number }>
      | undefined;
    let cachedLaunchpadsPromise:
      | Promise<Array<{ directoryKey: string; directoryKind: string; registeredAt?: number }>>
      | undefined;
    const knownKeys = new Set<string>();
    const macRegisteredPaths = new Set<string>();
    const macPathsByInode = new Map<string, string[]>();
    let macIndexPromise: Promise<void> | undefined;
    let macIndexReady = false;
    let registeredAny = false;

    const loadCachedLaunchpads = async () => {
      if (cachedLaunchpads) {
        return cachedLaunchpads;
      }
      if (!cachedLaunchpadsPromise) {
        cachedLaunchpadsPromise = this.getOverlayStore()
          .listDirectoryLaunchpads()
          .then((rows) => {
            const loaded = rows.map(({ directoryKey, directoryKind, registeredAt }) => ({
              directoryKey,
              directoryKind,
              registeredAt,
            }));
            for (const row of loaded) {
              knownKeys.add(row.directoryKey);
            }
            cachedLaunchpads = loaded;
            return loaded;
          })
          .catch((error) => {
            cachedLaunchpadsPromise = undefined;
            throw error;
          });
      }
      return await cachedLaunchpadsPromise;
    };

    const ensureMacIndex = async () => {
      if (!macIndexPromise) {
        macIndexPromise = (async () => {
          const launchpads = await loadCachedLaunchpads();
          for (const { directoryKey, directoryKind, registeredAt } of launchpads) {
            if (
              directoryKind !== "directory"
              || registeredAt === undefined
              || !directoryKey.startsWith("directory:/")
            ) {
              continue;
            }
            const registeredPath = directoryKey.slice("directory:".length);
            macRegisteredPaths.add(registeredPath);
            const stat = await fs.promises.stat(registeredPath, { bigint: true }).catch(() => undefined);
            if (stat) {
              const inodeKey = `${stat.dev}:${stat.ino}`;
              const bucket = macPathsByInode.get(inodeKey);
              if (bucket) bucket.push(registeredPath);
              else macPathsByInode.set(inodeKey, [registeredPath]);
            }
          }
          macIndexReady = true;
        })().catch((error) => {
          macIndexPromise = undefined;
          throw error;
        });
      }
      await macIndexPromise;
    };

    const macRegisteredProjectLookup =
      process.platform === "darwin"
        ? {
            hasPath: async (candidate: string) => {
              await ensureMacIndex();
              return macRegisteredPaths.has(candidate);
            },
            findByInode: async (dev: bigint, ino: bigint) => {
              await ensureMacIndex();
              return macPathsByInode.get(`${dev}:${ino}`) ?? [];
            },
            rememberPath: (registeredPath: string, stat?: { dev: bigint; ino: bigint }) => {
              if (!macIndexReady) return;
              if (!macRegisteredPaths.has(registeredPath)) {
                macRegisteredPaths.add(registeredPath);
                if (stat) {
                  const inodeKey = `${stat.dev}:${stat.ino}`;
                  const bucket = macPathsByInode.get(inodeKey);
                  if (bucket) bucket.push(registeredPath);
                  else macPathsByInode.set(inodeKey, [registeredPath]);
                }
              }
            },
          }
        : undefined;

    const registerInBatch = async (
      request: RegisterDirectoryFromDiskRequest,
    ): Promise<RegisterDirectoryFromDiskResponse> => {
      const response = await registerDirectoryFromDisk(request, {
        ensureDirectoryLaunchpad: (req) => this.ensureDirectoryLaunchpad(req),
        listDirectoryLaunchpads: loadCachedLaunchpads,
        macRegisteredProjectLookup,
      });
      if (response.ok) {
        registeredAny = true;
        if (cachedLaunchpads && !knownKeys.has(response.directoryKey)) {
          knownKeys.add(response.directoryKey);
          cachedLaunchpads.push({
            directoryKey: response.directoryKey,
            directoryKind: "directory",
            registeredAt: response.launchpad.registeredAt,
          });
        }
        this.lastDirectoriesByKey.set(response.directoryKey, {
          key: response.directoryKey,
          kind: "directory",
          label: response.directoryLabel,
          path: response.directoryPath,
          threadKeys: [],
          needsAttentionCount: 0,
        });
      }
      return response;
    };

    try {
      return await run(registerInBatch);
    } finally {
      if (registeredAny) {
        for (const webContents of subscribersForChannel(
          NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
        )) {
          webContents.send(NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL);
        }
      }
    }
  }

  async registerDirectoryFromDisk(
    request: RegisterDirectoryFromDiskRequest,
  ): Promise<RegisterDirectoryFromDiskResponse> {
    const listDirectoryLaunchpads = () => this.getOverlayStore().listDirectoryLaunchpads();
    const response = await registerDirectoryFromDisk(request, {
      ensureDirectoryLaunchpad: (req) => this.ensureDirectoryLaunchpad(req),
      listDirectoryLaunchpads,
      listRegisteredProjectPaths: process.platform === "darwin" ? async () => {
        const launchpads = await listDirectoryLaunchpads();
        return launchpads.flatMap(({ directoryKey, directoryKind, registeredAt }) =>
          directoryKind === "directory" && registeredAt !== undefined && directoryKey.startsWith("directory:/")
            ? [directoryKey.slice("directory:".length)]
            : []);
      } : undefined,
    });
    if (response.ok) {
      this.lastDirectoriesByKey.set(response.directoryKey, {
        key: response.directoryKey,
        kind: "directory",
        label: response.directoryLabel,
        path: response.directoryPath,
        threadKeys: [],
        needsAttentionCount: 0,
      });
      for (const webContents of subscribersForChannel(
        NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
      )) {
        webContents.send(NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL);
      }
    }
    return response;
  }

  async attachDirectoryToThread(
    request: AttachDirectoryToThreadRequest,
  ): Promise<AttachDirectoryToThreadResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...ownerRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .attachDirectoryToThread(ownerRequest);
    }
    const backend = request.backend ?? "codex";
    return await getDesktopBackendRegistry().withThreadWorkspaceMutation({ backend, threadId: request.threadId }, async () => {
      const registered = await this.registerDirectoryFromDisk({
        path: request.path,
        preferredBackend: request.preferredBackend ?? backend,
      });
      if (!registered.ok) {
        return {
          ok: false,
          backend,
          threadId: request.threadId,
          reason: registered.reason,
          message: registered.message,
        };
      }

      const directory = linkedDirectoryForRegistration(registered);
      const updatedOverlay = await getDesktopBackendRegistry().withArchiveWorkspaceWrite([directory.worktreePath ?? directory.path], async () => await this.getOverlayStore().addLinkedDirectory({
        backend,
        threadId: request.threadId,
        directory,
      }));
      await getDesktopBackendRegistry().syncThreadAdditionalDirectories?.({
        backend,
        threadId: request.threadId,
        directories: updatedOverlay?.extraLinkedDirectories ?? [directory],
      });

      await getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: {
          method: "navigation/threadDirectories/updated",
          params: {
            reason: "selected-thread",
            threadIds: [request.threadId],
          },
        },
      });

      return {
        ok: true,
        backend,
        threadId: request.threadId,
        directory,
      };
    }, [request.path]);
  }

  async detachDirectoryFromThread(
    request: DetachDirectoryFromThreadRequest,
  ): Promise<DetachDirectoryFromThreadResponse> {
    if (
      request.federationTarget
      && isRemoteFederationTarget(request.federationTarget)
    ) {
      const { federationTarget, ...ownerRequest } = request;
      return await getThreadOwner()
        .remoteBackend(federationTarget)
        .detachDirectoryFromThread(ownerRequest);
    }
    return await detachOwnedThreadDirectory(request, {
      overlayStore: this.getOverlayStore(),
      registry: getDesktopBackendRegistry(),
    });
  }

  async close(): Promise<void> {
    this.stopPeerOperatorRequests();
    this.stopStackUpdates();
    this.preparePrPollingShutdown();
    this.workflows?.stop();
    if (this.workflows) getDesktopBackendRegistry().assignedAgents?.stop();
    this.workflows = undefined;
    this.unsubscribeRestartGate?.();
    this.unsubscribeRestartGate = undefined;
    this.pendingWakesCache.clear();
    for (const pending of this.stackPublishActive.values()) pending.abort();
    this.stackPublishAttempts.clear();
    this.stackPublishAwaitingObservation.clear();
    this.prFetcher = undefined;
    this.forgeCiClient = undefined;
    this.localFilePoller?.dispose();
    this.localFilePoller = undefined;
    this.resourceCheckoutPoller?.dispose();
    this.resourceCheckoutPoller = undefined;
    this.unsubscribeResourceCheckouts?.();
    this.unsubscribeResourceCheckouts = undefined;
    this.threadDependencyCiRunPoller?.dispose();
    this.threadDependencyCiRunPoller = undefined;
    this.threadDependencyCoordinator?.dispose();
    this.threadDependencyCoordinator = undefined;
    this.onDependencyAgentWaitRegistered = undefined;
    this.threadDependencyMergeBuildPoller?.dispose();
    this.threadDependencyMergeBuildPoller = undefined;
    this.mergeBuildReadCache.clear();
    this.ciApprovalPoller?.dispose();
    this.ciApprovalPoller = undefined;
    this.ciApprovalRuns.clear();
    try {
      getThreadTodoService().setCiDeploymentReviewer(undefined);
    } catch {
      // Profile state never opened; nothing was installed.
    }
    this.installedTerminalTodoService?.setTerminalPullRequestLookup(undefined);
    this.installedTerminalTodoService = undefined;
    this.prAutoDispatchBudgetPaused = false;
    this.prAutoDispatchBudgetPausedAt = undefined;
    this.prPollingSettingsUnsubscribe?.();
    this.prPollingSettingsUnsubscribe = undefined;
    this.prGraphqlClient = undefined;
    this.githubSamlBlockedRepositories.clear();
    this.prPollingFocus.clear();
    this.transcriptPrSubscriptions.clear();
    this.transcriptForgeReferences.clear();
    this.prPollBackendByKey.clear();
    this.prStatusTransitionListeners.clear();
    this.factoryContinuationCoordinator = undefined;
    this.viewerAutoContinuationAttempted.clear();
    this.prAutoDispatchCoordinator?.close();
    this.prAutoDispatchCoordinator = undefined;
    this.prReviewOfferUnsubscribe?.();
    this.prReviewOfferUnsubscribe = undefined;
    this.prReviewOfferCoordinator?.close();
    this.prReviewOfferCoordinator = undefined;
    this.pendingFactoryReviewCoverageNotifications.clear();
    this.factoryReviewCoverageRuntime = undefined;
    this.factoryPeerObservations.clear();
    this.refineryHandoffInFlightCounts.clear();
    this.refineryHandoffChains.clear();
    this.refineryWriteChains.clear();
    this.inFlightLocalFactoryProjects = undefined;
    this.prStatusWatchCoordinator = undefined;
    this.sandboxPrCleanup = undefined;
    this.attachedPrsByThreadKey.clear();
    this.settledNavigationThreadKeys.clear();
    this.parkedPrWorkspaceKeys.clear();
    this.autoFixPlacementNotifications.clear();
    this.prDiscoveryAccessByThreadKey.clear();
    this.primaryPrThreadsByKey.clear();
    this.attachedThreadsByPrKey.clear();
    this.explicitGithubThreadsByKey.clear();
    this.secondaryMergeWaits = undefined;
    this.publishedPrimaryGitRepositoriesByThreadKey.clear();
    this.pendingNavigationSnapshots.clear();
    this.remoteNavigationSnapshotCache.clear();
    this.pendingEditCommitResolves.clear();
    this.prStatusRegistry.clear();
    this.prRepositoryAliases.clear();
    this.prRepositoryAliasGeneration = 0;
    this.prWatchKeysGeneration = 0;
    this.prWatchKeySync = Promise.resolve();
    this.prRenameRetryQueued = false;
    this.prReferenceResolutions.clear();
    this.lastPrObservationTimestamp = 0;
    this.threadPullRequestLookup.clear();
    this.prStatusRegistryLoaded = false;
    this.prStatusRegistryLoadPromise = undefined;
    this.directoryGitStatus.clear();
    this.previousDirectoriesByBackend.clear();
    this.lastDirectoriesByKey.clear();
    this.worktreePathByThreadKey.clear();
    this.prRefreshContextByThreadKey.clear();
    this.publishedPrCommitsByThread.clear();
    this.publishedPrThreadKeysByWorktree.clear();
    await disposeDesktopBackendRegistry();
    await this.threadMigrationService?.dispose();
    this.threadMigrationService = null;
  }

  getGitLabPrFetcher(): GitLabPrFetcher {
    return this.getPrFetcher().gitlab;
  }

  private getPrFetcher(): ForgePrFetcher {
    if (!this.prFetcher) {
      this.prFetcher = new ForgePrFetcher({
        graphqlClient: this.getPrGraphqlClient(),
        // Read per call, not captured: the operator can toggle a forge
        // while the app runs and the very next poll must respect it.
        isProviderEnabled: (provider) =>
          getDesktopSettingsService().isForgeEnabled(provider),
      }, new GitLabPrFetcher({
        isEnabled: () => getDesktopSettingsService().isForgeEnabled("gitlab"),
        tryTakeRequestToken: (host) => this.takePrPollingToken(
          "GitLab additional request",
          [],
          [],
          0,
          host ? forgeHostBucketKey("gitlab", host) : undefined,
        ),
        getObservationTimestamp: () => this.nextPrObservationTimestamp(),
      }));
    }
    return this.prFetcher;
  }

  private getOverlayStore(): AppServerOverlayStoreLike {
    return getDesktopOverlayStore();
  }

  private isThreadPlacementEligibleForAutoFix(thread: { backend: AppServerBackendKind; threadId: string }): boolean {
    const placement = createThreadSettlementReader(this.getOverlayStore())(thread);
    return placement !== "settled" && placement !== "unknown";
  }

  private workflowProject(thread: ForgeDelivery["context"]["owner"]) {
    const key = this.threadForgeDirectoryKey(thread);
    return key?.startsWith("directory:") ? key.slice("directory:".length) : undefined;
  }

  private mergeConflictWorkflowEnabled(thread: ForgeDelivery["context"]["owner"]): boolean {
    const project = this.workflows && this.workflowProject(thread);
    return Boolean(project && this.lookupWorkflowBinding(thread, "merge-conflict", project));
  }

  private lookupWorkflowBinding(
    thread: ForgeDelivery["context"]["owner"], event: WorkflowForgeEvent, project: string, prKey?: string,
  ) {
    try {
      return this.workflows?.matchForge(event, project);
    } catch {
      // A damaged setup file belongs to this binding, not the polling batch.
      this.prActivity.record({
        category: "repair", source: "Auto-fix", prKeys: prKey ? [prKey] : [],
        threadKeys: [buildThreadIdentityKey(thread.backend, thread.threadId)], tone: "warning",
        message: "Cannot read the " + event + " workflow setup. Check the Agent’s saved binding.",
      });
      return undefined;
    }
  }

  private forgeDelivery(
    thread: ForgeDelivery["context"]["owner"], pr: PrSummary, event: WorkflowForgeEvent, canAdmit: () => Promise<boolean>,
  ): ForgeDelivery | undefined {
    const owner = { backend: thread.backend, threadId: thread.threadId };
    const project = this.workflows && this.workflowProject(owner);
    if (!project) return;
    const prKey = getPrStatusKey(pr);
    const match = this.lookupWorkflowBinding(owner, event, project, prKey);
    if (!match) return;
    const repository = repositoryFromPr(pr.url);
    if (!repository) return;
    return {
      pr, match, context: { event, owner, project, repository, prKey },
      canAdmit: async () => await canAdmit() && this.workflowProject(owner) === project,
    };
  }

  // Feedback and lifecycle transitions are read-only observations. They do
  // not require Auto-fix, but still belong to a live, attached PR project.
  private observeWorkflowPr(pr: PrSummary, prKey: string, winner?: ForgeDelivery["context"]["owner"]) {
    const workflows = this.workflows;
    if (!workflows || pr.lifecycleState === "closed") return;
    const merged = pr.lifecycleState === "merged";
    const event = merged ? "pr-merged" : "pr-review";
    const keys = this.primaryPrThreadsByKey.get(prKey);
    if (!keys?.size) return;
    const preferred = winner && buildThreadIdentityKey(winner.backend, winner.threadId);
    for (const key of forgeObserverOrder(keys, preferred)) {
      const thread = parseThreadIdentityKey(key);
      if (!thread) continue;
      const allowed = () => {
        const current = this.prStatusRegistry.get(prKey)?.pr;
        return this.workflows === workflows && this.backgroundPrPollingEnabled
          && this.primaryPrThreadsByKey.get(prKey)?.has(key) === true
          && this.canUseAutomaticPrAttachment(thread) && this.isThreadPlacementEligibleForAutoFix(thread)
          && projectAllowsForgePolling(this.threadForgeAutomation(thread)) && !this.prHandsOff(thread, pr)
          && current?.lifecycleState === pr.lifecycleState && current?.headSha === pr.headSha;
      };
      const delivery = this.forgeDelivery(thread, pr, event, async () => allowed()
        && await this.isPrimaryPrAttached({ ...thread, prKey }, false) && allowed());
      if (!delivery || !allowed()) continue;
      if (merged && pr.mergedAt !== undefined && pr.mergedAt < delivery.match.since) return;
      const job = merged ? workflows.dispatchForge(delivery) : workflows.observeFeedback(delivery);
      void job.catch(() => {
        this.prActivity.record({
          category: "repair", source: "Auto-fix", prKeys: [prKey], threadKeys: [key],
          tone: "warning", message: "Forge workflow was not admitted. Check the Agent’s access and workflow setup.",
        });
      });
      return;
    }
  }

  private launchRecovery?: ReturnType<typeof createFactoryLaunchRecovery>;
  private recoveryAdmission?: ReturnType<typeof createFactoryRecoveryAdmission>;

  private ownsLaunchRecovery(projectKey: string) {
    return getExistingRuntimeLeaseManager()?.snapshot("factory").leaseHeld
      && hasFactoryAutomaticWorkflowGrant(projectKey, getExistingDesktopConfigStore()?.read("factory"));
  }

  installFactoryLaunchRecovery({ readRecoveryHolds, ...ports }: FactoryRecoveryOwnerPorts & {
    readRecoveryHolds(this: void, projectKey: string): Promise<FactoryThreadHold | undefined>;
  }) {
    const registry = getDesktopBackendRegistry();
    const failed = (error: unknown) => appServerLog.warn("Could not read Factory setup for PR Late recovery", {
      error: error instanceof Error ? error.message : String(error),
    });
    const admission = createFactoryRecoveryAdmission({
      read: readRecoveryHolds,
      owns: (projectKey) => Boolean(this.ownsLaunchRecovery(projectKey)),
      settings: () => getExistingDesktopConfigStore()?.read("factory"),
      changed: (threadRefs) => {
        const threads = threadRefs.flatMap((threadRef) => {
          const thread = parseThreadUrl(threadRef);
          return thread?.backend && thread.threadId ? [{ backend: thread.backend, threadId: thread.threadId }] : [];
        });
        void this.publishPrWatchesUpdated(threads, { ciWatchMarksChanged: false }).catch((error: unknown) => {
          appServerLog.warn("failed to publish a Factory hold change", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
      failed,
    });
    const engine = createFactoryLaunchRecovery({
      ...ports, ...recoveryWorktree(registry),
      store: createFactoryRecoveryStorage(),
      ci: createRecoveryCi(this.getForgeCiClient()),
      now: Date.now,
      costs: (projectKey) => resolveFactoryProjectAutomation(
        getExistingDesktopConfigStore()?.read("factory")?.workflowLibrary?.assignments[projectKey]),
      readAutomation: async (projectKey, threadRef) => {
        // A failed read refuses this repair without spending its head. The
        // refresh below reports it, and the next poll can try again.
        const current = await ports.readAutomation(projectKey, threadRef).catch((error: unknown) => {
          failed(error);
          return undefined;
        });
        if (this.launchRecovery !== engine || !this.ownsLaunchRecovery(projectKey)) return;
        // Learn the reason now, so the refund stops instead of retrying into the same refusal.
        if (!current) await admission.refresh(projectKey, true);
        return current;
      },
      conflict: input => this.runMergeConflictWorkflow(input),
      report: ({ backend, threadId, pr }, receipt) => {
        const url = receipt.runId ? pr.url.replace(/\/pull\/\d+.*$/, "/actions/runs/" + receipt.runId) : pr.failedCheckUrl;
        const counts = receipt.counters;
        this.prActivity.record({
          category: "repair", source: "Auto-fix", prKeys: [getPrStatusKey(pr)],
          threadKeys: [buildThreadIdentityKey(backend, threadId)],
          tone: receipt.phase === "held" ? "warning" : "ok",
          message: ["PR Late", receipt.detail, url, receipt.baseRunId && "base run " + receipt.baseRunId,
            receipt.jobIds?.length && "jobs " + receipt.jobIds.join(", "), ...receipt.models,
            "retries " + counts.failedJobRetries + ", turns " + counts.repairTurns + ", pushes " + counts.pushes
              + ", reserved $" + counts.reservedUsd + (counts.estimatedUsd === undefined ? "" : ", estimated $" + counts.estimatedUsd),
          ].filter(Boolean).join(" · "),
        });
      },
    });
    this.launchRecovery = engine;
    this.recoveryAdmission = admission;
    return () => {
      if (this.launchRecovery !== engine) return;
      this.launchRecovery = undefined;
      this.recoveryAdmission = undefined;
    };
  }

  private recoveryAssignment(owner: ForgeDelivery["context"]["owner"]) {
    const project = this.threadForgeDirectoryKey(owner);
    if (!project) return;
    const assignment = factoryRecoveryAssignment(project, getExistingDesktopConfigStore()?.read("factory"));
    return assignment && { project, assignment };
  }

  private recoveryProject(owner: ForgeDelivery["context"]["owner"]) {
    return this.recoveryAssignment(owner)?.project;
  }

  private recoveryHold(owner: ForgeDelivery["context"]["owner"]) {
    const project = this.threadForgeDirectoryKey(owner);
    return project ? this.projectRecoveryHold(project, this.recoveryAdmission?.holds(project))(owner) : undefined;
  }

  /** Why PR Late recovery holds each of a project's threads. `live` is what the owner's setup last said. */
  private projectRecoveryHold(project: string, live: FactoryThreadHold | undefined) {
    const factory = getExistingDesktopConfigStore()?.read("factory");
    const recovers = Boolean(factoryRecoveryAssignment(project, factory));
    return (owner: ForgeDelivery["context"]["owner"]) => {
      const threadRef = buildThreadUrl(owner);
      const saved = factoryRecoveryHold(project, factory, threadRef);
      if (saved || !recovers) return saved;
      // The saved policy allows recovery. The owner's live setup can still
      // refuse it. Another process owning Factory is temporary, so that
      // retries instead.
      const hold = live?.(threadRef);
      return hold && `PR Late recovery held. ${hold}`;
    };
  }

  /** `recoveryHold` for a window's list. Each project's settings and ownership are read once. */
  private showRecoveryHolds() {
    const projects = new Map<string, ReturnType<typeof this.projectRecoveryHold>>();
    return (owner: ForgeDelivery["context"]["owner"]) => {
      const project = this.threadForgeDirectoryKey(owner);
      if (!project) return;
      let hold = projects.get(project);
      if (!hold) projects.set(project, hold = this.projectRecoveryHold(project, this.recoveryAdmission?.show(project)));
      return hold(owner);
    };
  }

  /** The thread's project, when only the owner's live setup can say whether recovery would take it. */
  private liveRecoveryProject(owner: ForgeDelivery["context"]["owner"]) {
    const project = this.recoveryProject(owner);
    return project && !factoryRecoveryHold(project, getExistingDesktopConfigStore()?.read("factory"), buildThreadUrl(owner))
      ? project : undefined;
  }

  /** Bring `recoveryHold` up to date. At most one setup read a minute per project. */
  private async refreshRecoveryHold(owner: ForgeDelivery["context"]["owner"]) {
    const project = this.liveRecoveryProject(owner);
    if (project) await this.recoveryAdmission?.refresh(project);
  }

  /** One poll's setup reads, together: reads that overlap share one listing of threads and peers. */
  private async refreshRecoveryHolds(prs: PrSummary[]) {
    const { recoveryAdmission } = this;
    if (!recoveryAdmission || !this.isPrAutoDispatchAvailable()) return;
    const projects = new Set<string>();
    for (const pr of prs) {
      if (!getPrAutoDispatchEventKinds(pr).length || this.launchRecovery?.receipt(pr)) continue;
      for (const threadKey of this.primaryPrThreadsByKey.get(getPrStatusKey(pr)) ?? []) {
        const owner = parseThreadIdentityKey(threadKey);
        const project = owner && this.liveRecoveryProject(owner);
        if (project) projects.add(project);
      }
    }
    await Promise.all([...projects].map(async (project) => await recoveryAdmission.refresh(project)));
  }

  private recoveryRoute(owner: ForgeDelivery["context"]["owner"], pr: PrSummary) {
    const recovery = this.launchRecovery;
    const projectKey = this.recoveryProject(owner);
    const receipt = recovery?.receipt(pr);
    const prKey = getPrStatusKey(pr);
    if (!projectKey && !receipt) return;
    return async (canAdmit: () => Promise<boolean>, claimWorkspace: () => Promise<boolean>) => {
      if (receipt && !receipt.wait) return "PR Late already claimed this head.";
      if (!projectKey) return;
      const hold = this.recoveryHold(owner);
      if (hold) return hold;
      if (!recovery) return;
      const event = {
        backend: owner.backend, threadId: owner.threadId, projectKey, threadRef: buildThreadUrl(owner), pr, claimWorkspace,
        canAdmit: async () => await canAdmit() && this.recoveryProject(owner) === projectKey
          && !getDesktopBackendRegistry().resolvePausedThreadProject(owner)
          && this.prStatusRegistry.get(prKey)?.pr.baseSha === pr.baseSha
          && this.prStatusRegistry.get(prKey)?.pr.baseRefName === pr.baseRefName,
      };
      const result = await recovery.handle(event);
      if (result?.wait) return { waiting: "PR Late recovery is waiting for its daily limit. Repair refunded." };
      return result && "PR Late recovery · " + result.phase;
    };
  }

  private getPrAutoDispatchCoordinator(): PrAutoDispatchCoordinator {
    if (!this.prAutoDispatchCoordinator) {
      const registry = getDesktopBackendRegistry();
      this.prAutoDispatchCoordinator = new PrAutoDispatchCoordinator({
        store: this.getOverlayStore(),
        registry,
        providerConcurrency: registry.getProviderConcurrencyScheduler?.(),
        onProviderConcurrencyAdmitted: registry.onProviderConcurrencyAdmitted
          ? (listener) => registry.onProviderConcurrencyAdmitted(listener)
          : undefined,
        isBackgroundPollingEnabled: () => this.isPrAutoDispatchAvailable(),
        isThreadEligible: (thread) =>
          (!this.ownerNavigationActive || this.ownerNavigationDemandReady)
          && this.canUseAutomaticPrAttachment(thread),
        isThreadEligibleNow: (thread) => this.isThreadPlacementEligibleForAutoFix(thread),
        isCurrentWinner: async (thread, pr) => {
          const winner = await this.getPrAutoDispatchWinner(pr, getPrStatusKey(pr));
          return winner?.backend === thread.backend && winner.threadId === thread.threadId;
        },
        getBudgetConfig: () => this.prAutoDispatchBudgetConfig,
        recovery: (owner, pr) => this.recoveryRoute(owner, pr),
        ciWorkflow: (thread, pr) => {
          const workflows = this.workflows;
          if (!workflows) return;
          const delivery = this.forgeDelivery(thread, pr, "ci-failure", async () => true);
          if (!delivery) return;
          return async canAdmit => {
            const run = await workflows.dispatchForge({ ...delivery, canAdmit: async () => await canAdmit() && await delivery.canAdmit() });
            return run ? "CI workflow · " + delivery.match.slug + " · " + run.id : undefined;
          };
        },
        mergeConflictWorkflow: {
          enabled: (thread) => this.mergeConflictWorkflowEnabled(thread),
          directory: (thread) => registry.resolveThreadWorkspaceCwd(thread.backend, thread.threadId),
          isIdle: (thread) => !registry.hasActiveTurn(thread.threadId, thread.backend),
          run: (input: MergeConflictDispatch) => this.runMergeConflictWorkflow(input),
        },
        onActivity: (event) => this.prActivity.record(event),
        stackHold: (pr) => this.prStackHold(pr, this.createPrStackScopeReader("auto-fix")),
        getCurrentPr: (prKey) => this.prStatusRegistry.get(prKey)?.pr,
        allowsEventKind: (identity, kind) =>
          projectAllowsAutoFixKind(this.threadForgeAutomation(identity), kind),
        handsOff: (identity, pr) => {
          const match = this.prHandsOff(identity, pr);
          return match ? describeHandsOffMatch(match) : this.recoveryHold(identity);
        },
        refreshHandsOff: async (identity) => await this.refreshRecoveryHold(identity),
        providerAutomationBlockedReason: forgeProviderBlock,
        refreshPendingPrs: async (pending) =>
          await this.refreshPendingPrAutoDispatches(pending),
        isPrAttached: ({ backend, threadId, prKey }) =>
          this.isPrimaryPrAttached({ backend, threadId, prKey }),
        onPendingChanged: async ({ backend, threadId, pending }) => {
          await getDesktopBackendRegistry().publishLocalEvent({
            backend,
            notification: {
              method: "thread/prAutoDispatch/pendingUpdated",
              params: { threadId, pending },
            },
          });
        },
        onBudgetStatusChanged: (status) => {
          this.updatePrAutoDispatchBudgetStatus(status);
        },
      });
    }
    return this.prAutoDispatchCoordinator;
  }

  /**
   * Review and merge offers for PRs that live threads own; see
   * docs/pr-review-readiness.md. Created with the PR poller, because only its
   * transitions and review changes drive it.
   */
  private ensureTerminalPullRequestTodoLookupInstalled(): ThreadTodoService | undefined {
    let todos: ThreadTodoService;
    try {
      todos = getThreadTodoService();
    } catch {
      // Profile state is not open yet; later observations retry automatically.
      return undefined;
    }
    if (this.installedTerminalTodoService !== todos) {
      todos.setTerminalPullRequestLookup((card) => this.lookupTerminalPullRequestForTodo(card));
      this.installedTerminalTodoService = todos;
    }
    return todos;
  }

  private readAuthoritativePullRequestLifecycle(
    prKey: string,
  ): "open" | TerminalPullRequestLifecycle | undefined {
    const canonical = this.prRepositoryAliases.canonicalizeKey(prKey).toLowerCase();
    const candidates = new Set<string>([canonical]);
    const folded = prKey.trim().toLowerCase();
    if (folded) candidates.add(folded);
    for (const alias of this.prRepositoryAliases.equivalentStatusKeys(canonical)) {
      candidates.add(alias.toLowerCase());
    }
    let freshest: {
      lifecycle: "open" | "closed";
      fetchedAt: number;
      isCanonical: boolean;
    } | undefined;
    const consider = (pr: PrSummary, fetchedAt: number, isCanonical: boolean): "merged" | undefined => {
      const lifecycle = resolveLifecycleState(pr);
      if (lifecycle === "merged") return "merged";
      if (
        !freshest
        || fetchedAt > freshest.fetchedAt
        || (fetchedAt === freshest.fetchedAt && isCanonical && !freshest.isCanonical)
        || (fetchedAt === freshest.fetchedAt && isCanonical === freshest.isCanonical && lifecycle === "open" && freshest.lifecycle === "closed")
      ) {
        freshest = { lifecycle, fetchedAt, isCanonical };
      }
      return undefined;
    };
    for (const candidate of candidates) {
      const isCanonical = candidate === canonical;
      const registryEntry = this.prStatusRegistry.get(candidate);
      if (registryEntry && consider(registryEntry.pr, registryEntry.fetchedAt, isCanonical) === "merged") {
        return "merged";
      }
      const transcriptEntry = this.transcriptPrSubscriptions.getCachedStatus(candidate);
      if (transcriptEntry && consider(transcriptEntry.pr, transcriptEntry.fetchedAt, isCanonical) === "merged") {
        return "merged";
      }
    }
    return freshest?.lifecycle;
  }

  private lookupTerminalPullRequestForTodo(
    card: PullRequestCardIdentity,
  ): TerminalPullRequestLifecycle | undefined {
    const toTerminal = (lifecycle: "open" | TerminalPullRequestLifecycle | undefined): TerminalPullRequestLifecycle | undefined =>
      lifecycle === "merged" || lifecycle === "closed" ? lifecycle : undefined;
    if (card.prKey) {
      return toTerminal(this.readAuthoritativePullRequestLifecycle(card.prKey));
    }
    if (card.bareNumber === undefined) return undefined;
    const attachment = this.attachedPrsByThreadKey.get(buildThreadIdentityKey(card.backend, card.threadId));
    const matches = (attachment?.prs ?? []).filter((pr) => pr.number === card.bareNumber);
    if (matches.length === 1) {
      const pr = matches[0]!;
      const known = this.readAuthoritativePullRequestLifecycle(getPrStatusKey(pr));
      if (known !== undefined) return toTerminal(known);
      return toTerminal(resolveLifecycleState(pr));
    }
    for (const repoKey of card.projectRepoKeys) {
      const lifecycle = this.readAuthoritativePullRequestLifecycle(`${repoKey}#${card.bareNumber}`);
      if (lifecycle !== undefined) return toTerminal(lifecycle);
    }
    return undefined;
  }

  private threadHasPullRequestForTerminalTodo(
    thread: { backend: AppServerBackendKind; threadId: string },
    observation: TerminalPullRequestObservation,
  ): boolean {
    const attachment = this.attachedPrsByThreadKey.get(buildThreadIdentityKey(thread.backend, thread.threadId));
    const matches = (attachment?.prs ?? []).filter((pr) => pr.number === observation.number);
    if (matches.length !== 1) return false;
    const key = this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(matches[0]!)).toLowerCase();
    return key === observation.prKey || Boolean(observation.aliasPrKeys?.includes(key));
  }

  private observeTranscriptPullRequests(
    prs: PrSummary[],
    fetchedAt: number,
    fetchedAtByKey?: ReadonlyMap<string, number>,
  ): void {
    let outageCheckedAtAdvanced = false;
    for (const pr of prs) {
      const key = getPrStatusKey(pr);
      const prFetchedAt = fetchedAtByKey?.get(key) ?? fetchedAt;
      if (
        prFetchedAt > 0
        && prFetchedAt > (this.transcriptPrSubscriptions.getCachedCheckedAt(key) ?? 0)
        && this.prGraphqlClient?.getHostOutage(pr.provider)
      ) {
        outageCheckedAtAdvanced = true;
        break;
      }
    }
    this.transcriptPrSubscriptions.observe(prs, fetchedAt, fetchedAtByKey, { liveRead: true });
    if (outageCheckedAtAdvanced) {
      this.publishPullRequestPollingHealth();
    }
    this.dismissTerminalPullRequestTodos(prs);
  }

  private dismissTerminalPullRequestTodos(prs: readonly PrSummary[]): void {
    if (prs.length === 0) return;
    let observations: TerminalPullRequestObservation[] | undefined;
    for (const pr of prs) {
      const observation = buildTerminalPullRequestObservation(pr, {
        canonicalizeKey: (key) => this.prRepositoryAliases.canonicalizeKey(key),
        equivalentStatusKeys: (key) => this.prRepositoryAliases.equivalentStatusKeys(key),
      });
      if (!observation) continue;
      observations ??= [];
      observations.push(observation);
    }
    if (!observations || observations.length === 0) return;
    const todos = this.ensureTerminalPullRequestTodoLookupInstalled();
    if (!todos) return;
    try {
      todos.dismissForTerminalPullRequests(observations, {
        threadHasPullRequest: (thread, observation) =>
          this.threadHasPullRequestForTerminalTodo(thread, observation),
      });
    } catch (error) {
      appServerLog.warn("could not dismiss merge to-dos for terminal pull requests", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private reconcileOpenMergeTodosWithKnownTerminalPrs(): void {
    const todos = this.ensureTerminalPullRequestTodoLookupInstalled();
    if (!todos) return;
    try {
      todos.reconcileOpenPullRequestCardsWithTerminalLookup();
    } catch (error) {
      appServerLog.warn("could not reconcile open merge to-dos against terminal pull requests", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private ensurePrReviewOfferCoordinator(): void {
    this.ensureTerminalPullRequestTodoLookupInstalled();
    if (this.prReviewOfferCoordinator || !this.backgroundPrPollingEnabled) return;
    let reviews: ReturnType<typeof getThreadReviewService>;
    let todos: ReturnType<typeof getThreadTodoService>;
    try {
      reviews = getThreadReviewService();
      todos = getThreadTodoService();
    } catch (error) {
      // Profile state is not open yet; the next snapshot tries again.
      appServerLog.debug("pr review offers unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const registry = getDesktopBackendRegistry();
    const coordinator = new PrReviewOfferCoordinator({
      liveReviews: () => registry.reviewsInProgress(),
      ownerThread: async (prKey) => await this.prReviewOfferOwner(prKey),
      ineligibleThreads: async (prKey) => ineligiblePrReviewOfferThreads(this.prReviewOfferCandidates(prKey)),
      threadPrKeys: (thread) => {
        const attachment = this.attachedPrsByThreadKey.get(
          buildThreadIdentityKey(thread.backend, thread.threadId),
        );
        return (attachment?.prs ?? [])
          .filter((pr) => this.matchesPrimaryRepository(pr, attachment?.primaryRepoKey))
          .map(getPrStatusKey);
      },
      getPr: (prKey) => this.prStatusRegistry.get(prKey)?.pr,
      neverMergeRefusal: (thread, pr) => this.projectNeverMergeRefusal(thread, pr),
      stackHold: (pr) => this.prStackHoldEvidence(pr),
      stackMergeEvidence: (thread, pr) => this.readStackMergeEvidence(thread, pr),
      isLowerPolled: (key) => this.prPollBackendByKey.has(key) || this.transcriptPrSubscriptions.hasTarget(key),
      directories: (thread, pr) => this.prReviewOfferDirectories(thread, pr),
      listReviews: (thread, pr) => {
        // The owner and every other thread showing the PR, such as a
        // sub-thread the review ran in. Bounded by that PR's thread index.
        const threads = new Map([[buildThreadIdentityKey(thread.backend, thread.threadId), thread]]);
        for (const threadKey of this.primaryPrThreadsByKey.get(getPrStatusKey(pr)) ?? []) {
          const identity = parseThreadIdentityKey(threadKey);
          if (identity) threads.set(threadKey, { backend: identity.backend, threadId: identity.threadId });
        }
        return [...threads.values()].flatMap((candidate) =>
          reviews.list({ ...candidate, status: "all" }, { includeDetached: true })
        );
      },
      recordFixedThrough: (reviewId, commit, settledAt) => {
        reviews.recordFixedThrough(reviewId, commit, settledAt);
      },
      substantialCoverage: async (thread, pr, review, reviewedTreeMatches, listener) => {
        const anchor = selectReviewCoverageAnchor([review]);
        if (!anchor || !pr.headSha) return false;
        const prKey = getPrStatusKey(pr);
        const projectDir = this.prReviewOfferDirectories(thread, pr)[0];
        const runtime = this.factoryReviewCoverage();
        if (reviewedTreeMatches) return await runtime.coverageMode(projectDir) !== "exact_head";
        const coverage = await runtime.evaluate({
          prKey,
          ...(projectDir ? { projectDir } : {}),
          currentHead: pr.headSha,
          ...(pr.baseSha ? { baseSha: pr.baseSha } : {}),
          anchor,
          // The coordinator judges a concrete head, mid-turn or not. It never
          // blocks a reconcile on the model: a slow answer reads as pending,
          // which leaves the PR's cards alone, and lands as a re-evaluation.
          agentRunning: false,
          waitUntil: Date.now(),
          ...listener,
          ...this.reviewCoverageThreads(prKey, [thread]),
        });
        if (coverage.judgedBy === "pending") return "pending";
        if (coverage.reasonCode === "diff_unavailable" || coverage.reasonCode === "decision_model_unavailable"
          || coverage.reasonCode === "decision_model_pending") return "unavailable";
        return coverage.verdict === "covered";
      },
      cards: todos,
      identity: new PrChangeIdentityReader(),
      log: (message, fields) => appServerLog.debug(message, fields),
    });
    const unsubscribeReviews = reviews.addChangeListener((review, previousStatus) => {
      coordinator.handleReviewChanged(review, previousStatus);
    });
    const unsubscribeLiveReviews = registry.onLiveReviewChanged((context) => coordinator.handleLiveReviewChanged(context));
    setThreadTodoMergeOfferGate(async (thread, pullRequest) =>
      await this.prMergeOfferRefusal(thread, pullRequest)
    );
    this.prReviewOfferUnsubscribe = () => {
      unsubscribeReviews();
      unsubscribeLiveReviews();
      setThreadTodoMergeOfferGate(undefined);
    };
    this.prReviewOfferCoordinator = coordinator;
  }

  /** The thread's primary attached PR a card's `pullRequest` names, by URL or number. */
  private findPrimaryAttachedPr(
    thread: PrReviewOfferThread,
    pullRequest: string,
  ): PrSummary | undefined {
    const attachment = this.attachedPrsByThreadKey.get(
      buildThreadIdentityKey(thread.backend, thread.threadId),
    );
    const wanted = pullRequest.trim().replace(/\/+$/, "").toLowerCase();
    const number = /^#?(\d+)$/.exec(wanted)?.[1];
    return attachment?.prs.find((pr) =>
      this.matchesPrimaryRepository(pr, attachment.primaryRepoKey)
      && (number ? String(pr.number) === number : pr.url.replace(/\/+$/, "").toLowerCase() === wanted)
    );
  }

  /**
   * Why a thread may not raise a merge card for its PR yet: no review covers
   * the head, or the covering review has unsettled findings. The direct
   * merge_pull_request tool is not gated; the operator approves it.
   */
  private async prMergeOfferRefusal(
    thread: PrReviewOfferThread,
    pullRequest: string,
  ): Promise<string | undefined> {
    const pr = this.findPrimaryAttachedPr(thread, pullRequest);
    // Before the owner and coordinator gates: a never-merge project or
    // read-only repository refuses every merge card, whoever owns the PR's
    // offers. Fall back to URL lookup in the status registry when the PR is
    // not in the thread's primary repository.
    const ref = !pr ? parsePullRequestReferenceUrl(pullRequest) : undefined;
    const live = pr
      ? (this.prStatusRegistry.get(getPrStatusKey(pr))?.pr ?? pr)
      : ref
        ? this.prStatusRegistry.get(getPrStatusKey({ provider: ref.provider, org: ref.org, repo: ref.repo, number: ref.number }))?.pr
        : undefined;
    const neverMerge = this.projectNeverMergeRefusal(thread, live);
    if (neverMerge) return `${neverMerge} This card was not raised.`;
    if (live?.viewerCanMerge === false) {
      return `You do not have permission to merge #${live.number}. This card was not raised.`;
    }
    const coordinator = this.prReviewOfferCoordinator;
    if (!coordinator || !pr) return undefined;
    const hold = await this.prStackHold(pr);
    if (hold) return hold;
    const prKey = getPrStatusKey(pr);
    const owner = await this.prReviewOfferOwner(prKey);
    if (owner?.backend !== thread.backend || owner.threadId !== thread.threadId) return undefined;
    return await coordinator.mergeOfferRefusal(thread, prKey);
  }

  /**
   * Readiness for at most three PRs this thread owns offers for, for its
   * automation status. A thread that does not own a PR's offers gets none,
   * so its guidance never promises an offer.
   */
  private async readPrReviewReadiness(
    thread: PrReviewOfferThread,
    prs: PrSummary[],
    snapshots?: readonly PrSummary[],
  ): Promise<Array<ThreadPullRequestReviewReadiness & { coveragePending?: boolean }>> {
    const coordinator = this.prReviewOfferCoordinator;
    if (!coordinator) return [];
    const readiness: Array<ThreadPullRequestReviewReadiness & { coveragePending?: boolean }> = [];
    for (const pr of prs.slice(0, 3)) {
      const prKey = getPrStatusKey(pr);
      const owner = await this.prReviewOfferOwner(prKey);
      if (owner?.backend !== thread.backend || owner.threadId !== thread.threadId) continue;
      // A forge snapshot is read-only. Never pair it with a different
      // head's review or publish it as a polling transition.
      const observed = snapshots?.find((candidate) => getPrStatusKey(candidate) === prKey);
      const snapshot = observed && stabilizeGithubPrMergeState(this.prStatusRegistry.get(prKey)?.pr, observed);
      const assessment = await coordinator.assess(thread, prKey, { coverage: true, snapshot })
        .catch(() => undefined);
      if (!assessment) continue;
      readiness.push({
        prUrl: pr.url,
        prNumber: pr.number,
        readiness: assessment.readiness,
        ...(assessment.headSha ? { headSha: assessment.headSha } : {}),
        reviewed: assessment.headCovered,
        ...(assessment.coveragePending ? { coveragePending: true } : {}),
        ...(assessment.reviewId ? { reviewId: assessment.reviewId } : {}),
        ...(assessment.openFindings !== undefined ? { openFindings: assessment.openFindings } : {}),
      });
    }
    return readiness;
  }

  /**
   * The one thread a PR's offers go to (`selectPrReviewOfferOwner`): the
   * elected Auto-fix owner when it qualifies, else the first live primary
   * thread. Archived threads, paused projects, and projects with PR offers
   * off get none, and nothing happens while polling is off. Every offer path
   * asks here: cards, the merge-card gate, and readiness guidance.
   */
  private async prReviewOfferOwner(prKey: string): Promise<PrReviewOfferThread | undefined> {
    if (!this.backgroundPrPollingEnabled) return undefined;
    return await selectPrReviewOfferOwner({
      candidates: this.prReviewOfferCandidates(prKey),
      readWinner: async () => await this.getOverlayStore().getPrAutoDispatchCandidateWinner({ prKey }),
    });
  }

  /** Every thread whose primary PR this is, with what decides its offers. */
  private prReviewOfferCandidates(prKey: string): PrReviewOfferCandidate[] {
    const current = this.prStatusRegistry.get(prKey)?.pr;
    const candidates: PrReviewOfferCandidate[] = [];
    for (const threadKey of this.primaryPrThreadsByKey.get(prKey) ?? []) {
      const identity = parseThreadIdentityKey(threadKey);
      if (!identity) continue;
      candidates.push({
        backend: identity.backend,
        threadId: identity.threadId,
        archived: getDesktopBackendRegistry().getThreadInfo(identity)?.archived === true,
        automation: this.threadKeyForgeAutomation(threadKey),
        ...(current && this.prHandsOff(identity, current) ? { handsOff: true } : {}),
      });
    }
    return candidates;
  }

  private prReviewOfferDirectories(thread: PrReviewOfferThread, pr: PrSummary): string[] {
    const prKey = getPrStatusKey(pr);
    const attached = this.attachedPrsByThreadKey
      .get(buildThreadIdentityKey(thread.backend, thread.threadId))
      ?.prs.find((candidate) => getPrStatusKey(candidate) === prKey);
    if (attached?.linkedDirectoryPaths?.length) return attached.linkedDirectoryPaths.slice(0, 4);
    const summary = getDesktopBackendRegistry().getCachedThreadSummary(thread);
    return resolveThreadPullRequestDirectoryPaths({
      linkedDirectories: summary?.linkedDirectories ?? [],
    }).slice(0, 4);
  }

  private async readWatchStackDirectories(watch: ThreadPullRequestWatchSummary, pr: PrSummary): Promise<string[]> {
    const overlay = await this.getOverlayStore().getThreadOverlayState(watch);
    const key = getPrStatusKey(pr);
    const saved = overlay?.prs?.find((candidate) => this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(candidate)) === key);
    if (saved?.linkedDirectoryPaths?.length) return saved.linkedDirectoryPaths.slice(0, 4);
    return [...new Set([...this.prReviewOfferDirectories(watch, pr),
      ...resolveThreadPullRequestDirectoryPaths({ linkedDirectories: overlay?.extraLinkedDirectories ?? [] })])].slice(0, 4);
  }

  private async readPrWatchStackHold(pr: PrSummary, watch?: ThreadPullRequestWatchSummary): Promise<string | undefined> {
    const primary = this.prStackDirectories(pr);
    const key = getPrStatusKey(pr);
    const watches = watch ? [watch] : primary.length ? []
      : await this.getOverlayStore().listAllActiveThreadPrStatusWatches(key);
    const scopes = await Promise.all(watches.filter((item) =>
      this.prRepositoryAliases.canonicalizeKey(item.prKey) === key).map((item) => this.readWatchStackDirectories(item, pr)));
    const read = this.createPrStackScopeReader("pr-watch");
    return await this.prStackHold(pr, (directories) => read([...new Set([...directories, ...scopes.flat()])]));
  }

  private getPrStatusWatchCoordinator(): PrStatusWatchCoordinator {
    if (!this.prStatusWatchCoordinator) {
      let archivedSubscriptionsRetired = false;
      this.prStatusWatchCoordinator = new PrStatusWatchCoordinator({
        store: this.getOverlayStore(),
        registry: getDesktopBackendRegistry(),
        isBackgroundPollingEnabled: () => this.backgroundPrPollingEnabled,
        currentPr: (key) => this.prStatusRegistry.get(key)?.pr,
        canStartChecksWake: (thread) => getDesktopBackendRegistry().canStartThreadTurnImmediately(thread),
        stackHold: async (pr, watch) => {
          const hold = await this.readPrWatchStackHold(pr, watch);
          if (hold) this.prActivity.record({
            category: "repair", source: "PR watch", tone: "warning", message: hold,
            prKeys: [getPrStatusKey(pr)], threadKeys: watch
              ? [buildThreadIdentityKey(watch.backend, watch.threadId)]
              : [...this.primaryPrThreadsByKey.get(getPrStatusKey(pr)) ?? []],
          });
          return hold;
        },
        allowsWatchDispatch: (watch) =>
          getDesktopBackendRegistry().getThreadInfo(watch)?.archived !== true
          && projectAllowsPrWatches(this.threadForgeAutomation(watch)),
        fetchTerminalDetails: async (pr) =>
          await this.getPrFetcher().fetchPullRequestTerminalDetails(pr),
        prepareTerminalWake: async ({ watch }) => {
          const report = await withTimeout(
            this.cleanupThreadSandboxesIfDone(watch.backend, watch.threadId, watch.prKey),
            SANDBOX_CLEANUP_WAKE_WAIT_MS,
          );
          if (report === "timeout") {
            return [
              "",
              "Sandbox cleanup by PwrAgent is still running; its result will appear in PR activity.",
            ];
          }
          return formatSandboxCleanupLines(report);
        },
        onWatchesChanged: async (threads) => await this.publishPrWatchesUpdated(threads),
        prepareClaims: async () => {
          if (!archivedSubscriptionsRetired) {
            const retired = await this.getOverlayStore().retireArchivedThreadPrAutomation(Date.now());
            await getDesktopBackendRegistry().publishArchivedThreadAutomationRetirements(retired);
            archivedSubscriptionsRetired = true;
          }
          await this.syncPrStatusWatchKeys();
        },
      });
    }
    return this.prStatusWatchCoordinator;
  }

  setThreadDependencyWaitRegisteredHook(
    listener: ((target: { backend: AppServerBackendKind; threadId: string }) => void) | undefined,
  ): void {
    this.onDependencyAgentWaitRegistered = listener;
  }

  private getThreadDependencyCoordinator(): ThreadDependencyCoordinator {
    if (!this.threadDependencyCoordinator) {
      const store = createThreadDependencyStorage();
      this.operatorRequests.seed(store.active());
      this.threadDependencyCoordinator = new ThreadDependencyCoordinator({
        store,
        coalesceWindowMs: DEFAULT_DEPENDENCY_COALESCE_WINDOW_MS,
        onAgentWaitRegistered: (target) => {
          this.onDependencyAgentWaitRegistered?.(target);
        },
        hasDeliveryReceipt: (dependency) => store.hasDeliveryReceipt(dependency),
        operatorTodos: {
          prepare: (dependency) => readThreadTodoPlacement(getDesktopBackendRegistry(), dependency),
          raise: (card, placement) => getThreadTodoService().raiseForDependency({ ...card, ...placement }).todo,
          publish: (todo) => getThreadTodoService().publish(todo),
        },
        readThread: (condition, mergeBuildRead) => this.readDependencyThread(condition, mergeBuildRead),
        readRemoteTurn: (condition, brief, compare) => readRemoteDependencyTurn(getThreadOwner(), condition, brief, compare),
        subscribeRemoteTurns: (subscriptions) => {
          getThreadOwner().setEventSubscriptions("continue-after-turns", subscriptions);
        },
        authorizeLocalFile: async ({ backend, threadId }, file) => authorizeLocalFile(
          await getDesktopBackendRegistry().resolveThreadWorkspaceCwd(backend, threadId), file),
        readLocalFile,
        observeResourceCheckout: async (dependency) => {
          const service = getResourceCheckoutService();
          const checkout = dependency.conditions[0]?.resourceCheckout;
          if (!service || !checkout) return undefined;
          const actor = service.threadActor(dependency.backend, dependency.threadId);
          const status = await service.status(actor, checkout.resourceId, checkout.requestKey).catch(() => undefined);
          if (!status || status.receipt.outcome !== "queued" || status.state === "queued") return undefined;
          if (status.state === "granted") return {
            state: "satisfied",
            reason: `Allocation ${status.allocationId}, generation ${status.generation}, authority epoch ${status.authorityEpoch}.`,
          };
          return { state: "failed", reason: "The promoted checkout is no longer available to this thread." };
        },
        canClaimLocalFileWake: () => getDesktopBackendRegistry().tryAcquireThreadOwnership(),
        readCiRun: async (url) => await this.readDependencyCiRun(url),
        ciRunUrlOptions: () => this.ciRunUrlOptions(),
        ciRunChecked: (url) => this.getThreadDependencyCiRunPoller().checked(url),
        canonicalizePrUrl: (url) => this.prRepositoryAliases.canonicalizeUrl(url),
        resolvePrUrl: async (url) => await this.resolveCurrentPullRequestUrl(url),
        submit: async (request) => await this.submitDependencyWakeup(request),
        stackHold: async (dependency, endedCi) => {
          const hold = await this.dependencyCiHold(dependency, endedCi);
          if (hold) appServerLog.debug("Continue After CI held", { threadId: dependency.threadId, reason: hold });
          return hold;
        },
        currentCiHold: (dependency, endedCi) => this.currentDependencyCiHold(dependency, endedCi),
        recoverCompaction: async (dependency, prompt, canSubmit, admit) => {
          const registry = getDesktopBackendRegistry();
          return await registry.steerCompactionRecovery({
            backend: dependency.backend, threadId: dependency.threadId,
            expectedTurnId: dependency.compaction!.turnId,
            requestId: threadDependencyDeliveryKey(dependency),
            input: [{ type: "text", text: prompt }],
          }, { kind: "pwragent", systemReason: "compaction-recovery",
            dependencyId: threadDependencyDeliveryKey(dependency),
            causalMessagingSource: dependency.causalMessagingSource, causalMessagingAmbiguous: dependency.causalMessagingAmbiguous },
          () => canSubmit() && !this.resolveThreadForgeProject(dependency)?.automation.paused, admit);
        },
        confirmConsumerIdle: async (target) => await this.confirmDependencyConsumerIdle(target),
        isPrerequisiteSettled: async (target) => await this.isFiledAway(target),
        readPullRequest: async (prUrl) => {
          // An archived thread's PR is no longer polled: its last status lives in the cache.
          await this.loadPrStatusRegistry();
          return this.cachedDependencyPr(prUrl);
        },
        notifyPrerequisite: async (target, waits, context) => await this.notifyDependencyPrerequisite(target, waits, context),
        peerMayNameThread: (target) => this.peerNamedThreads.has(target) && hasPeerNoticeOwners(getThreadOwner()),
        hintPeerPrerequisites: (dependency) => {
          const runtime = getThreadOwner();
          void hintPeerPrerequisiteOwners(runtime, dependency, runtime.knownLocalInstanceId()).catch(() => undefined);
        },
        readPrerequisiteActivity: async (target) => {
          const activity = await this.readDependencyPrerequisiteActivity(target);
          return activity && { working: activity.working, ...activity.lastTurnEndedAt !== undefined ? { lastTurnEndedAt: activity.lastTurnEndedAt } : {} };
        },
        // PR conditions also wait while the consumer's project holds PR
        // watches. A paused project's turn-only wake is held or discarded
        // in submit, by its wake-up policy.
        // A quiet restart's continuations go first; the gate opening
        // reconciles again (see `startAppServerOwnerNavigation`).
        canDispatch: (dependency) => this.describeDependencyDispatchBlock(dependency) === undefined,
        describeDispatchBlock: (dependency) => this.describeDependencyDispatchBlock(dependency),
        refreshPrStatus: (request) => this.refreshDependencyPrStatus(request),
        changed: async (dependency) => {
          // A wait that starts, fires or ends changes which runs need checks.
          // After close() the poller is gone; a late change must not rebuild it.
          if (dependency.conditions.some((condition) => condition.ciRun)) {
            this.threadDependencyCiRunPoller?.sync();
            // A delivered approval gate raised a card whose run the owner now follows.
            this.ciApprovalPoller?.sync();
          }
          if (dependency.conditions.some((condition) => condition.when === "merge_build")) {
            this.secondaryMergeWaits = undefined;
            this.threadDependencyMergeBuildPoller?.sync();
          }
          if (dependency.conditions.some((condition) => condition.localFile)) this.syncLocalFileChecks();
          if (dependency.conditions.some((condition) => condition.resourceCheckout)) {
            this.syncResourceCheckoutChecks(dependency.status === "waiting" ? 0 : undefined);
          }
          // A hold on the operator raises its card; a lifted hold, a mark or an ended wait withdraws it.
          if (dependency.conditions.some((condition) => condition.when === "marked_done")) {
            await this.operatorRequests.dependencyChanged(dependency);
          }
          // Prerequisite threads list their dependents, so they refresh too.
          const targets = new Map<string, { backend: AppServerBackendKind; threadId: string }>();
          for (const target of [dependency, ...dependency.conditions.filter(isThreadDependencyLocalThreadCondition)]) {
            targets.set(JSON.stringify([target.backend, target.threadId]), { backend: target.backend, threadId: target.threadId });
          }
          for (const target of targets.values()) {
            await getDesktopBackendRegistry().publishLocalEvent({
              backend: target.backend,
              notification: { method: "thread/dependencies/updated", params: { threadId: target.threadId, dependencyId: dependency.id } },
            });
          }
        },
      });
    }
    return this.threadDependencyCoordinator;
  }

  async prepareResourceCheckoutWakeup(entry: {
    backend: AppServerBackendKind;
    threadId: string;
    input: AppServerTurnInputItem[];
  }, id: string): Promise<AppServerTurnInputItem[]> {
    const text = await this.getThreadDependencyCoordinator().resourceCheckoutDeliveryText(entry, id);
    return text ? [{ type: "text", text }] : entry.input;
  }

  beginResourceCheckoutWithdrawal(
    target: { backend: AppServerBackendKind; threadId: string },
    resourceId: string,
  ): () => void {
    return this.getThreadDependencyCoordinator().beginResourceCheckoutWithdrawal(target, resourceId);
  }

  async withdrawEndedResourceCheckoutContinuations(
    target: { backend: AppServerBackendKind; threadId: string },
    resourceId: string,
  ): Promise<void> {
    await this.getThreadDependencyCoordinator().withdrawEndedResourceCheckouts(target, resourceId);
  }

  hasResourceCheckoutContinuation(
    target: { backend: AppServerBackendKind; threadId: string },
    resourceId: string,
    requestKey: string,
  ): boolean {
    return this.getThreadDependencyCoordinator().hasResourceCheckoutContinuation(target, resourceId, requestKey);
  }

  async registerResourceCheckoutContinuation(
    context: { backend: AppServerBackendKind; threadId: string; turnId?: string },
    resourceId: string,
    requestKey: string,
    continuation: string,
  ): Promise<ManageThreadDependenciesResponse> {
    return await this.getThreadDependencyCoordinator().manage({
      action: "create", backend: context.backend, threadId: context.threadId, continuation, brief: true,
      conditions: [{ backend: context.backend, threadId: "", when: "resource_checkout", resourceCheckout: { resourceId, requestKey } }],
    }, await getDesktopBackendRegistry().readCausalMessagingContext(context), "owner:resource-checkout");
  }

  private syncLocalFileChecks(delay?: number): void {
    if (!this.ownerNavigationActive) return;
    const coordinator = this.getThreadDependencyCoordinator();
    this.localFilePoller ??= new LocalFilePoller({
      hasPending: () => coordinator.hasPendingLocalFiles(),
      check: () => coordinator.checkLocalFiles(),
      onError: (error) => appServerLog.warn("Local watcher check failed", { error: String(error) }),
    });
    this.localFilePoller.sync(delay);
  }

  private syncResourceCheckoutChecks(delay?: number): void {
    if (!this.ownerNavigationActive) return;
    const coordinator = this.getThreadDependencyCoordinator();
    this.resourceCheckoutPoller ??= new LocalFilePoller({
      // Every checkout revision checks at once (below); this interval only
      // bounds a missed one. Each check reads one status per pending wait.
      intervalMs: 5_000,
      hasPending: () => coordinator.hasPendingResourceCheckouts(),
      check: () => coordinator.checkResourceCheckouts(),
      onError: (error) => appServerLog.warn("Resource checkout check failed", { error: String(error) }),
    });
    this.unsubscribeResourceCheckouts ??= getResourceCheckoutService()?.subscribe(() => this.syncResourceCheckoutChecks(0));
    this.resourceCheckoutPoller.sync(delay);
  }

  /**
   * GitHub sends PwrAgent no event for a workflow run until a PwrAgent GitHub
   * App can receive webhooks, so the owner checks each run a wait needs. Runs
   * are read only while PR polling is on and the waiting thread's project
   * allows PR watches, the same gate that holds PR prerequisites.
   */
  private getThreadDependencyCiRunPoller(): ThreadDependencyCiRunPoller {
    this.threadDependencyCiRunPoller ??= new ThreadDependencyCiRunPoller({
      urls: () => this.getThreadDependencyCoordinator().ciRunUrls((dependency) => this.backgroundPrPollingEnabled
        && projectAllowsPrWatches(this.threadForgeAutomation(dependency))),
      read: async (url) => await this.readDependencyCiRun(url),
      observe: async (url, observation) => await this.getThreadDependencyCoordinator().handleCiRunObservation(url, observation),
    });
    return this.threadDependencyCiRunPoller;
  }

  /**
   * A merged PR's build, for `merge_build` waits: the merge commit the forge
   * reports, then every check on it. Read under the same gate as CI runs.
   */
  private getThreadDependencyMergeBuildPoller(): ThreadDependencyCiRunPoller<ThreadDependencyMergeBuildObservation> {
    this.threadDependencyMergeBuildPoller ??= new ThreadDependencyCiRunPoller<ThreadDependencyMergeBuildObservation>({
      urls: () => this.getThreadDependencyCoordinator().mergeBuildUrls((dependency) => this.backgroundPrPollingEnabled
        && projectAllowsPrWatches(this.threadForgeAutomation(dependency))),
      read: async (prUrl) => await this.readDependencyMergeBuild(prUrl),
      failed: (_prUrl, error, code, now) => ({ status: "unknown", error, ...code ? { errorCode: code } : {}, checkedAt: now }),
      enrichObservation: (prUrl, observation) => {
        const repository = repositoryFromPr(prUrl);
        if (!repository) return undefined;
        const client = this.getForgeCiClient();
        const get = this.mergeBuildReadCache.wrap((target, path, options) =>
          client.requestGithubWorkflowMetadata(target, path, options?.signal));
        return readMergeBuildWorkflowDetails(get, repository, observation,
          this.getThreadDependencyCoordinator().mergeBuildObservation(prUrl));
      },
      observe: async (prUrl, observation) => await this.getThreadDependencyCoordinator().handleMergeBuildObservation(prUrl, observation),
      pollDelay: mergeBuildPollDelay,
    });
    return this.threadDependencyMergeBuildPoller;
  }

  private async readDependencyMergeBuild(prUrl: string): Promise<ThreadDependencyMergeBuildObservation> {
    const pr = this.getThreadDependencyCoordinator().mergeBuildPullRequest(prUrl);
    const repository = pr && repositoryFromPr(pr.url);
    if (!pr || !repository) throw Object.assign(new Error("The merged PR is no longer known."), { code: "not_found" });
    // Cached per merge, so the forge is asked for the merge commit once.
    const details = await this.getPrStatusWatchCoordinator().resolveTerminalDetails(pr);
    const mergeCommitSha = mergeCommitOf(details);
    const mergedAt = details?.mergedAt ? Date.parse(details.mergedAt) : pr.mergedAt ?? Number.NaN;
    const client = this.getForgeCiClient();
    const get = this.mergeBuildReadCache.wrap(async (target, path) => target.provider === "gitlab"
      ? await client.readGitlab(target, path)
      : await client.requestGithub(target, { path, conditional: true }));
    return await readMergeBuild(get, {
      repository, mergeCommitSha,
      ...details?.baseBranch ?? pr.baseRefName ? { baseBranch: details?.baseBranch ?? pr.baseRefName } : {},
      ...Number.isFinite(mergedAt) ? { mergedAt } : {},
      // A build followed past a cancellation is read where it was left.
    }, Date.now(), this.getThreadDependencyCoordinator().mergeBuildObservation(prUrl));
  }

  /**
   * Reconciles CI approval cards with GitHub. A card raised at a deployment
   * gate stays open until the owner sees the gate cleared or the run end,
   * whoever reviewed it and wherever: PwrAgent, GitHub, or another reviewer.
   * Read under the same gate as CI waits; a check that still waits writes
   * nothing.
   */
  private getCiApprovalPoller(): ThreadDependencyCiRunPoller {
    this.ciApprovalPoller ??= new ThreadDependencyCiRunPoller({
      urls: () => {
        if (!this.backgroundPrPollingEnabled) return [];
        const urls = getThreadTodoService().ciApprovalUrls((todo) => projectAllowsPrWatches(this.threadForgeAutomation(todo)));
        for (const url of this.ciApprovalRuns.keys()) if (!urls.includes(url)) this.ciApprovalRuns.delete(url);
        return urls;
      },
      read: async (url) => await this.readCiApprovalRun(url),
      observe: async (url, observation) => this.observeCiApprovalRun(url, observation),
    });
    return this.ciApprovalPoller;
  }

  private observeCiApprovalRun(url: string, observation: ThreadDependencyCiRunObservation): void {
    // A failed check keeps the last good one: it shows nothing settled.
    if (observation.error) return;
    this.ciApprovalRuns.set(url, observation);
    // The poll syncs its runs when it ends, so a settled card drops out then.
    getThreadTodoService().settleCiApprovals((approval) => {
      const run = this.ciApprovalRuns.get(approval.url);
      return run ? ciApprovalSettled(approval, run) : undefined;
    });
  }

  /** The run and its gates only: an approval card needs no job counts. */
  private async readCiApprovalRun(url: string): Promise<ThreadDependencyCiRunObservation> {
    const ref = parseCiRunUrl(url, this.ciRunUrlOptions());
    if (!ref || ref.repository.provider !== "github") throw new Error(`Not a GitHub Actions run PwrAgent may read: ${CI_RUN_URL_FORMS}.`);
    const client = this.getForgeCiClient();
    return await readGithubRunGates(async (repository, path) => await client.requestGithub(repository, { path, enterpriseCi: true, conditional: true }), ref, Date.now());
  }

  /** Lets CI approval cards approve their gates on this owner's GitHub sign-in. */
  private installCiDeploymentReviewer(): void {
    let todos: ReturnType<typeof getThreadTodoService>;
    try {
      todos = getThreadTodoService();
    } catch (error) {
      appServerLog.debug("deployment reviews unavailable", { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    todos.setCiDeploymentReviewer(async (reviewed) => await this.approveCiDeployment(reviewed));
  }

  /**
   * The operator's Approve, on this owner. The click is the operator's
   * consent, so Ask and Auto need no further card, but the forge policy
   * still binds: forge tools off, or Approve and merge off, refuses it, and
   * GitHub off in Settings → Git refuses it at admission. The run is read
   * again on the same client and sign-in that will write.
   */
  private async approveCiDeployment(reviewed: ReviewThreadTodoCiDeploymentRequest): Promise<{ environments: string[] }> {
    let resolution: ReturnType<typeof resolveForgeAgentToolAccess> | undefined;
    try {
      resolution = resolveForgeAgentToolAccess(getDesktopSettingsService().resolveForgeAgentToolPolicy(), "approve_merge", undefined, undefined);
    } catch (error) {
      // An unreadable policy must not widen access.
      appServerLog.warn("could not read forge policy for a deployment review", { error: String(error) });
    }
    if (!resolution || resolution.level === "off") {
      const setting = resolution?.source === "default"
        ? `${FORGE_AGENT_TOOL_GROUP_LABELS.approve_merge} is Off`
        : resolution ? "Forge tools are off" : "The forge tool setting could not be read";
      throw new CiDeploymentReviewRefusal("not_allowed", `${setting} in Settings → Git → Agent forge tools, so PwrAgent does not approve deployments. Review it on GitHub, or change the setting.`);
    }
    const client = this.getForgeCiClient();
    const approved = await client.withCiDeploymentCredential((request) => approveGithubCiDeployment({
      request,
      reviewed,
      urls: this.ciRunUrlOptions(),
    }));
    appServerLog.info("approved a GitHub deployment gate from a card", {
      repository: reviewed.repository, runId: reviewed.runId, attempt: reviewed.attempt, environments: approved.environments,
    });
    return approved;
  }

  private async readDependencyCiRun(url: string) {
    // Parsed again at every check, so a host the operator removed is no longer read.
    const ref = parseCiRunUrl(url, this.ciRunUrlOptions());
    if (!ref) throw new Error(`Not a CI run PwrAgent may read: ${CI_RUN_URL_FORMS}.`);
    const client = this.getForgeCiClient();
    return await readCiRun(async (repository, path) => repository.provider === "gitlab"
      ? await client.readGitlab(repository, path)
      : await client.requestGithub(repository, { path, enterpriseCi: true, conditional: true }), ref, Date.now());
  }

  private ciRunUrlOptions(): CiRunUrlOptions {
    return { githubEnterpriseHosts: getDesktopSettingsService().resolveGithubEnterpriseHosts() };
  }

  private cachedDependencyPr(prUrl: string): PrStatusRegistryEntry | undefined {
    const ref = parsePullRequestReferenceUrl(this.prRepositoryAliases.canonicalizeUrl(prUrl));
    return ref ? this.prStatusRegistry.get(this.prRepositoryAliases.canonicalizeKey(
      getPrStatusKey({ provider: ref.provider, org: ref.org, repo: ref.repo, number: ref.number }))) : undefined;
  }

  /** One synchronous pass after all stack reads, including those of later conditions. */
  private currentDependencyCiHold(dependency: ThreadDependency, endedCi: EndedCiPrerequisites): string | undefined {
    const state = dependency.outcome === "success" ? "satisfied" : "failed";
    for (const [index, entry] of dependency.evidence.entries()) {
      if (entry.state !== state || !entry.prUrl) continue;
      const end = endedCi.get(index);
      if (!end) {
        const { condition } = entry;
        if (condition.when !== "ci_passed" && condition.when !== "merge_build") continue;
        const fresh = this.cachedDependencyPr(entry.prUrl);
        if (!fresh) return "Waiting for fresh CI status for the prerequisite PR";
        if (entry.headSha !== fresh.pr.headSha) return "Waiting for CI evidence for the prerequisite PR's current head";
        if (condition.when === "ci_passed") {
          const current = evaluateCondition(condition, { turns: [], prs: [fresh] }, Date.now(),
            undefined, (url) => this.prRepositoryAliases.canonicalizeUrl(url));
          if (current.state !== entry.state || current.reason !== entry.reason) {
            return "Waiting for fresh CI status for the prerequisite PR";
          }
        }
        continue;
      }
      const current = evaluateEndedPr(entry, end, entry.prUrl, this.cachedDependencyPr(entry.prUrl), Date.now());
      if (current?.state !== entry.state || current.reason !== entry.reason || current.headSha !== entry.headSha) {
        return "Waiting for current CI evidence for the ended prerequisite";
      }
    }
  }

  private async dependencyCiHold(dependency: ThreadDependency, endedCi: EndedCiPrerequisites): Promise<string | undefined> {
    const state = dependency.outcome === "success" ? "satisfied" : "failed";
    const readScope = this.createPrStackScopeReader("dependency");
    for (const [index, entry] of dependency.evidence.entries()) {
      if (entry.state !== state) continue;
      const { condition } = entry;
      if (condition.when === "ci_run" && condition.ciRun && entry.ciRun?.headSha) {
        const ref = parseCiRunUrl(condition.ciRun.url, this.ciRunUrlOptions());
        if (!ref) continue;
        const repo = stackRepositoryKey(ref.repository);
        for (const pr of this.prStatusRegistry.atHead(entry.ciRun.headSha)) {
          if (isTerminalPullRequest(pr)
            || (entry.ciRun.branch !== undefined && pr.headRefName !== entry.ciRun.branch)
            || `${pr.provider}:${pr.org}/${pr.repo}`.toLowerCase() !== repo) continue;
          const hold = await this.prStackHold(pr, readScope);
          if (hold) return hold;
        }
      } else if ((condition.when === "ci_passed" || condition.when === "merge_build") && entry.prUrl) {
        const fresh = this.cachedDependencyPr(entry.prUrl);
        if (!fresh) {
          // An ended prerequisite can have a final failure with no cached PR.
          if (endedCi.has(index)) continue;
          return "Waiting for fresh CI status for the prerequisite PR";
        }
        if (!isTerminalPullRequest(fresh.pr)) {
          const hold = await this.prStackHold(fresh.pr, readScope);
          if (hold) return hold;
        }
      }
    }
    return this.currentDependencyCiHold(dependency, endedCi);
  }

  /**
   * A dependency's wake. When the consumer's project is paused, its wake-up
   * policy holds it as a project-held message or discards it with a note;
   * the dependency counts as delivered either way.
   */
  private async submitDependencyWakeup(request: {
    backend: AppServerBackendKind;
    threadId: string;
    input: { type: "text"; text: string }[];
    origin: "automation";
    messageOrigin: import("@pwragent/shared/contracts/normalized-app-server").AppServerThreadMessageOrigin;
    canAdmit?: () => Promise<boolean>;
    stillCurrent?: () => boolean;
  }): Promise<{ status: "started" | "queued" | "busy" | "held" | "discarded"; turnId?: string }> {
    const registry = getDesktopBackendRegistry();
    const project = this.resolveThreadForgeProject(request);
    if (request.canAdmit && (!this.backgroundPrPollingEnabled || !projectAllowsPrWatches(this.threadForgeAutomation(request)))) {
      // Let canAdmit record per-claim PR dispatch blocks so mixed coalesced batches
      // isolate only the blocked CI wait(s) instead of latching busyConsumers.
      await request.canAdmit();
      return { status: "busy" };
    }
    // A lock already holds every source, so it wins: the dependency waits
    // for unlock exactly as it does in an active project.
    if (!project?.automation.paused || await registry.isThreadLocked(request)) {
      const submitted = await registry.submitTurnIfIdle({ ...request, joinRunningTurn: true });
      return submitted.status === "started" ? { status: "started", turnId: submitted.turnId } : { status: submitted.status };
    }
    // The prompt's first evidence line names the prerequisite that fired.
    const evidence = (request.input[0]?.text ?? "").split("\n")
      .find((line) => line.startsWith("- "))?.slice(2);
    const delivered = await registry.deliverProjectPausedWakeup({
      ...request,
      project,
      queueEntryId: `dependency:${request.messageOrigin.dependencyId ?? randomUUID()}`,
      source: "dependency",
      summary: summarizeProjectHeldWakeup(`Continue After: ${evidence ?? "prerequisites met"}`),
    });
    return { status: delivered.status === "discarded" ? "discarded" : "held" };
  }

  /**
   * Owner-confirmed idle for a consumer whose busy refusal outlived its idle
   * notification: no turn the registry started, no lock, and no turn in
   * progress in the provider's own latest page of the thread.
   */
  /**
   * Why a met wait cannot start its turn now, or undefined when it can. PR
   * conditions also wait while background PR status is off or the waiting
   * thread's project holds PR watches.
   */
  private describeDependencyDispatchBlock(dependency: ThreadDependency): string | undefined {
    if (!this.ownerNavigationActive) return "Waiting for PwrAgent to finish starting.";
    if (getDesktopBackendRegistry().isRestartGateClosed?.()) return "Waiting for PwrAgent to finish restarting.";
    const prConditions = !dependency.conditions.every((condition) => condition.when === "turn_completed" || condition.when === "marked_done"
      || condition.when === "compaction_completed" || condition.when === "local_file" || condition.when === "resource_checkout");
    if (!prConditions) return undefined;
    if (!this.backgroundPrPollingEnabled) {
      return "Background pull request status is off in Settings → Git, so PR prerequisites can't resume this thread.";
    }
    const project = this.threadForgeAutomation(dependency);
    if (!projectAllowsPrWatches(project)) {
      return project?.paused
        ? "This thread's project is paused in Forge Automation."
        : "PR watches are off in this thread's project Forge Automation.";
    }
    return undefined;
  }

  /**
   * Continue After needs the `read` PRs read together now: one batched poll
   * of the ones the poller lists. `refreshNow` silently drops a PR its full
   * pass does not list, so each `check` PR it does not list is returned with
   * why, for the wait's note.
   */
  private async refreshDependencyPrStatus({ check, read }: { check: readonly string[]; read: readonly string[] }):
    Promise<ThreadDependencyUnreadablePr[]> {
    const scheduler = this.prPollingScheduler;
    const unreadable = (reason: string) => check.map((prUrl) => ({ prUrl, reason }));
    if (!this.backgroundPrPollingEnabled) return unreadable("background pull request status is off in Settings → Git.");
    if (!scheduler) return unreadable("PwrAgent's pull request poller is not running.");
    const snapshot = this.readDependencyPollSnapshot();
    const listed = await snapshot.listed;
    const keys: string[] = [];
    const unlisted: { prUrl: string; prKey: string }[] = [];
    const result: ThreadDependencyUnreadablePr[] = [];
    const wanted = new Set(read);
    for (const prUrl of check) {
      const ref = parsePullRequestReferenceUrl(this.prRepositoryAliases.canonicalizeUrl(prUrl));
      if (!ref) {
        result.push({ prUrl, reason: "PwrAgent cannot read a pull request from its URL." });
        continue;
      }
      const prKey = this.prRepositoryAliases.canonicalizeKey(getPrStatusKey({ provider: ref.provider, org: ref.org, repo: ref.repo, number: ref.number }));
      const targetKey = listed.get(prKey);
      if (!targetKey) unlisted.push({ prUrl, prKey });
      else if (wanted.has(prUrl)) keys.push(targetKey);
    }
    if (keys.length) {
      void scheduler.refreshNow(keys).catch((error: unknown) => {
        appServerLog.debug("Continue After PR refresh failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }
    if (!unlisted.length) return result;
    // The reads above have started; a failed watch read only loses the cause.
    snapshot.watches ??= this.getOverlayStore().listAllActiveThreadPrStatusWatches().catch(() => []);
    const watches = await snapshot.watches;
    for (const { prUrl, prKey } of unlisted) result.push({ prUrl, reason: this.describeUnpolledPr(prKey, watches) });
    return result;
  }

  private readDependencyPollSnapshot(): NonNullable<typeof this.dependencyPollSnapshot> {
    const now = Date.now();
    const current = this.dependencyPollSnapshot;
    if (current && now >= current.takenAt && now - current.takenAt < DEPENDENCY_POLL_SNAPSHOT_MAX_AGE_MS) return current;
    // Attachment targets keep the key they were attached under, which can name
    // a renamed repository's old path. Match on the canonical key, and ask the
    // poller for the target's own key: `refreshNow` matches that exactly.
    const listed = this.collectPrPollTargetsWithWatches().then((targets) =>
      new Map(targets.map((target) => [this.prRepositoryAliases.canonicalizeKey(target.prKey), target.prKey])));
    const snapshot = { takenAt: now, listed };
    this.dependencyPollSnapshot = snapshot;
    listed.catch(() => {
      if (this.dependencyPollSnapshot === snapshot) this.dependencyPollSnapshot = undefined;
    });
    return snapshot;
  }

  /** Why the PR poller's full pass does not list this PR, completing "is not being checked: ". */
  private describeUnpolledPr(prKey: string, watches: readonly ThreadPullRequestWatchSummary[]): string {
    const known = this.prStatusRegistry.get(prKey);
    if (known && isTerminalPullRequest(known.pr)) return "it is merged or closed.";
    const projects = [
      ...[...this.attachedPrsByThreadKey].flatMap(([threadKey, attachment]) =>
        attachment.prs.some((pr) => this.prRepositoryAliases.canonicalizeKey(getPrStatusKey(pr)) === prKey)
          ? [this.threadKeyForgeAutomation(threadKey)] : []),
      ...watches.flatMap((watch) => this.prRepositoryAliases.canonicalizeKey(watch.prKey) === prKey
        ? [this.threadForgeAutomation(watch)] : []),
    ];
    if (projects.length && projects.every((project) => !projectAllowsForgePolling(project))) {
      return "its project is paused in Forge Automation.";
    }
    if (projects.length && projects.every((project) => !projectAllowsPrWatches(project))) {
      return "PR watches are off in its project's Forge Automation.";
    }
    return "no active thread tracks it, so PwrAgent does not poll it.";
  }

  private async confirmDependencyConsumerIdle(target: { backend: AppServerBackendKind; threadId: string }): Promise<boolean> {
    const registry = getDesktopBackendRegistry();
    if (registry.getActiveTurnForThread(target) || await registry.isThreadLocked(target)) return false;
    const response = await withAcpReplayReadScope(
      { caller: "internal-dependency", resource: "data" },
      () => registry.readThread({
        ...target, includeTurns: true, limit: 20, viewOnly: true, countsAsActivity: false, allowProviderWake: false, preserveAutomaticArchive: true,
      }),
      { overrideCaller: true },
    );
    return !response.replay.entries.some((entry) => entry.turn?.status === "in_progress");
  }

  /**
   * A `marked_done` prerequisite thread's latest turn, from this owner's
   * registry and the provider's own latest page of the thread.
   */
  private async readDependencyPrerequisiteActivity(target: { backend: AppServerBackendKind; threadId: string }):
    Promise<(ThreadDependencyPrerequisiteActivity & { requestedTurnId?: string; latestTurnId?: string; latestStatus?: AppServerThreadTurnMetadata["status"] }) | undefined> {
    const registry = getDesktopBackendRegistry();
    const response = await withAcpReplayReadScope(
      { caller: "internal-dependency", resource: "data" },
      () => registry.readThread({
        ...target, includeTurns: true, limit: 20, viewOnly: true, countsAsActivity: false, allowProviderWake: false, preserveAutomaticArchive: true,
      }),
      { overrideCaller: true },
    );
    // Entries arrive oldest first; a turn's latest metadata wins.
    const turns = new Map<string, AppServerThreadTurnMetadata>();
    for (const entry of response.replay.entries) {
      if (entry.turn) turns.set(entry.turn.id, { ...turns.get(entry.turn.id), ...entry.turn });
    }
    const latest = [...turns.values()].at(-1);
    const working = Boolean(registry.getActiveTurnForThread(target)) || latest?.status === "in_progress";
    const ended = [...turns.values()].reverse().find((turn) => turn.status !== "in_progress" && turn.completedAt !== undefined);
    const requestedTurnId = latestRequestedTurnId(response.replay.entries);
    return {
      working,
      ...requestedTurnId ? { requestedTurnId } : {},
      ...ended?.completedAt !== undefined ? { lastTurnEndedAt: ended.completedAt } : {},
      ...latest?.status ? { latestTurnId: latest.id, latestStatus: latest.status } : {},
    };
  }

  /**
   * Tells an idle prerequisite thread which `marked_done` waits name it:
   * this instance's `waits`, and after a turn that just ended, the untold
   * waits connected peers keep on it. Only after a turn that completed: an
   * interrupted or failed turn is the operator's to resume, and a thread
   * that never finished a turn has not started its work. Only while its
   * prompt cache is warm: right after that turn, or within
   * `DEPENDENCY_NOTICE_WARM_MS` of it. A cold notice would replay the whole
   * thread uncached, so it waits for the thread's next turn. A lock, a
   * running turn, an archive or a closed restart gate answers busy. A paused
   * project holds or drops the notice by its wake-up policy, as it does a
   * Continue After wake. The notice never joins a running turn.
   */
  private async notifyDependencyPrerequisite(target: { backend: AppServerBackendKind; threadId: string },
    waits: DependencyPrerequisiteNoticeWait[], context: { justEnded: boolean; lookupPeers: boolean }): Promise<"told" | "busy"> {
    const registry = getDesktopBackendRegistry();
    if (!this.ownerNavigationActive || registry.isRestartGateClosed?.()) return "busy";
    if (registry.getActiveTurnForThread(target) || await registry.isThreadLocked(target)) return "busy";
    // Peer waits first: with none and no local wait, the thread is not read.
    const runtime = getThreadOwner();
    const localInstanceId = context.lookupPeers ? runtime.knownLocalInstanceId() : undefined;
    const peerWaits = localInstanceId
      ? await peerNoticeWaitsToTell(runtime, this.sentPeerNotices, target, localInstanceId)
      : [];
    if (context.lookupPeers && !peerWaits.length) this.peerNamedThreads.forget(target);
    if (!waits.length && !peerWaits.length) return "busy";
    const activity = await this.readDependencyPrerequisiteActivity(target).catch(() => undefined);
    if (!canTellPrerequisiteNow(activity, context.justEnded, Date.now())) return "busy";
    const text = buildDependencyPrerequisiteNotice([...waits, ...peerWaits].map((wait) => {
      const title = registry.getThreadInfo({
        backend: wait.backend as AppServerBackendKind, threadId: wait.threadId, ...wait.instanceId ? { instanceId: wait.instanceId } : {},
      })?.title?.trim();
      return title ? { ...wait, title } : wait;
    }));
    const request = {
      ...target,
      input: [{ type: "text" as const, text }],
      origin: "automation" as const,
      // The notice asks the thread about its own work, so it acts for whoever that work was for.
      messageOrigin: await registry.continuationMessageOrigin(
        { kind: "pwragent", systemReason: "dependency-notice" },
        { ...target, turnId: activity?.requestedTurnId },
      ),
    };
    const project = this.resolveThreadForgeProject(target);
    if (!project?.automation.paused) {
      const submitted = await registry.submitTurnIfIdle(request);
      if (submitted.status === "busy") return "busy";
    } else {
      await registry.deliverProjectPausedWakeup({
        ...request,
        project,
        queueEntryId: `dependency-notice:${[...waits, ...peerWaits].map((wait) => wait.dependencyId).join(",")}`,
        source: "dependency",
        summary: summarizeProjectHeldWakeup("Continue After: a thread waits for this work to be marked done"),
      });
    }
    // Recorded outside the coordinator's queue: a slow peer must not hold
    // up other dependency events. A lost record is covered by sentPeerNotices.
    if (peerWaits.length && localInstanceId) void notePeerNoticesSent(runtime, this.sentPeerNotices, peerWaits, localInstanceId);
    return "told";
  }

  private async readDependencyThread(
    condition: Pick<ThreadDependencyCondition, "backend" | "threadId"> & Partial<ThreadDependencyCondition>,
    mergeBuildRead?: "recover" | "verified" | "explicit",
    compareTurnIds?: string[],
  ): Promise<DependencyThreadSnapshot> {
    const registry = getDesktopBackendRegistry();
    const turns = new Map<string, AppServerThreadTurnMetadata>();
    // Use the provider protocol for validation and turn catch-up. PR event
    // evaluation reads only PwrAgent's attachment/status stores.
    if (!condition.when || condition.when === "turn_completed") {
      let before: string | undefined;
      // Pages arrive newest first; keep the turns in provider order.
      const pages: AppServerThreadTurnMetadata[][] = [];
      const missing = new Set(compareTurnIds);
      if (condition.turnId) missing.add(condition.turnId);
      for (let page = 0; page < 50; page++) {
        const response = await withAcpReplayReadScope(
          { caller: "internal-dependency", resource: "data" },
          () => registry.readThread({
            backend: condition.backend, threadId: condition.threadId,
            includeTurns: true, limit: 100, viewOnly: true, preserveAutomaticArchive: true, ...(before ? { before } : {}),
          }),
          { overrideCaller: true },
        );
        const entries = response.replay.entries.flatMap((entry) => entry.turn ? [entry.turn] : []);
        pages.push(entries);
        for (const turn of entries) missing.delete(turn.id);
        const pagination = response.replay.pagination;
        if (!missing.size
          || !pagination.hasPreviousPage || !pagination.previousCursor || pagination.previousCursor === before) break;
        before = pagination.previousCursor;
      }
      // A turn's latest metadata wins; its first position keeps the order.
      for (const page of pages.reverse()) for (const turn of page) {
        // Usage and other trailing rows can repeat the turn without its error.
        if (!turns.get(turn.id)?.error || turn.error) turns.set(turn.id, turn);
      }
    }
    let prs: PrSummary[] = [];
    if (mergeBuildRead && mergeBuildRead !== "explicit" && condition.when === "merge_build" && condition.prUrl) {
      // A watch already following a merged PR can outlive a checkout move.
      // A legacy wait that never saw its merge still checks its stored attachment.
      const overlay = await this.getOverlayStore().getThreadOverlayState(condition);
      prs = await this.canonicalizeStoredPullRequests(overlay?.prs ?? [], undefined, mergeBuildRead === "recover");
    } else if (!condition.when || isPrDependencyCondition({ when: condition.when })) {
      prs = (await this.readPrimaryAttachedPrs(condition, false, mergeBuildRead === "explicit")).prs;
    }
    return {
      activeTurnId: registry.getActiveTurnForThread(condition)?.turnId,
      turns: [...turns.values()],
      prs: prs.map((pr) => {
        const current = this.prStatusRegistry.get(getPrStatusKey(pr));
        return { pr: current?.pr ?? pr, fetchedAt: current?.fetchedAt ?? 0 };
      }),
    };
  }

  /** This instance's active registrations, plus connected peers' for their rows. */
  async listActiveThreadDependencies(): Promise<ManageThreadDependenciesResponse> {
    // Before a profile's state opens there is nothing to list, not an error.
    if (!getAppStateMode()) return { dependencies: [] };
    const dependencies = this.getThreadDependencyCoordinator().active();
    const peerActive = await collectPeerActiveDependencies(getThreadOwner(), undefined,
      this.operatorRequests.lastSeen);
    return peerActive.length ? { dependencies, peerActive } : { dependencies };
  }

  /**
   * `actor` names who marks a prerequisite done. A request naming a peer's
   * thread goes to that peer; a local `list` also gathers the waits other
   * machines keep on this thread.
   */
  async manageThreadDependencies(request: ManageThreadDependenciesRequest,
    provenance?: Pick<import("@pwragent/shared/contracts/normalized-app-server").AppServerThreadMessageOrigin, "causalMessagingSource" | "causalMessagingAmbiguous">,
    actor = "operator"): Promise<ManageThreadDependenciesResponse> {
    // A peer's window reads its owner's registrations, not this machine's.
    if (request?.action === "active" && request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      return await manageRemoteThreadDependencies({ action: "active" }, request.federationTarget,
        (await getThreadOwner().health().catch(() => undefined))?.instanceId, getThreadOwner());
    }
    if (!request || typeof request.backend !== "string" || !isAppServerBackendKind(request.backend) || typeof request.threadId !== "string" || !request.threadId.trim()) {
      throw new Error("A local backend and waiting threadId are required.");
    }
    if (Object.keys(request).some((key) => ![
      "action", "backend", "threadId", "conditions", "mode", "onFailure", "continuation", "deliver", "handoff",
      "steps", "holdMerge", "dependencyId", "dependencyIds", "conditionIndex", "note", "blockedOn", "pullRequest", "federationTarget", "repeat",
      "wakeOn", "coalesceWindowMs", "includeActivity", "includeHistory", "limit", "brief",
    ].includes(key))) throw new Error("Unknown dependency request field.");
    if (request.includeHistory !== undefined && typeof request.includeHistory !== "boolean") {
      throw new Error("includeHistory must be true or false.");
    }
    if (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 100)) {
      throw new Error("limit must be an integer from 1 to 100.");
    }
    // Reviewed cleanup is the operator's: an agent dismisses one claim it was told about.
    if (request.dependencyIds !== undefined && actor.startsWith("agent:")) {
      throw new Error("dependencyIds is for the operator's reviewed cleanup. Dismiss one reviewed delivery with dependencyId.");
    }
    const { federationTarget, ...owned } = request;
    const isAgent = actor.startsWith("agent:");
    const runtime = getThreadOwner();
    const localInstanceId = (await runtime.health().catch(() => undefined))?.instanceId ?? runtime.localFederationInstanceId();
    if (federationTarget && isRemoteFederationTarget(federationTarget) && federationTarget.instanceId !== localInstanceId) {
      // The owner sends the contact's tool calls back here for authorization.
      const source = provenance?.causalMessagingSource;
      const remoteOwned: ManageThreadDependenciesRequest = isAgent
        ? owned.action === "list"
          ? { ...owned, includeHistory: owned.includeHistory ?? false }
          : owned.action === "create" || owned.action === "cancel" || owned.action === "dismiss" || owned.action === "mark_done"
            || owned.action === "hold"
            ? { ...owned, brief: true }
            : owned
        : owned;
      const remoteResponse = await manageRemoteThreadDependencies(remoteOwned, federationTarget, localInstanceId, runtime, {
        ...provenance,
        ...(source ? { causalMessagingSource: { ...source, instanceId: source.instanceId ?? runtime.localFederationInstanceId() } } : {}),
      }, actor);
      if (owned.action === "hold" || owned.action === "mark_done") {
        // The wait may name a thread here; read what its owner says now.
        invalidatePeerActiveDependencies(runtime, federationTarget.instanceId);
        void this.operatorRequests.refresh(federationTarget.instanceId);
      }
      return isAgent ? compactAgentDependencyResponse(remoteResponse, remoteOwned) : remoteResponse;
    }
    const response = await this.manageLocalThreadDependencies(owned, provenance, actor);
    if (owned.action !== "list") return response;
    const withPeers = await appendPeerDependents(response, owned as { backend: string; threadId: string }, localInstanceId, runtime,
      this.operatorRequests.lastSeen);
    if ((owned.brief === true || isAgent) && withPeers.peerDependents?.length) {
      return {
        ...withPeers,
        peerDependents: withPeers.peerDependents.map((entry) => ({
          ...entry,
          dependency: stripContinuationField(entry.dependency),
        })),
      };
    }
    return withPeers;
  }

  private async readDependencyTurnForPeer(request: ManageThreadDependenciesRequest): Promise<ManageThreadDependenciesResponse> {
    const { backend, threadId, turnId, compareTurnIds } = request;
    if (typeof backend !== "string" || !isAppServerBackendKind(backend) || typeof threadId !== "string" || !threadId.trim()
      || (turnId !== undefined && (typeof turnId !== "string" || !turnId.trim() || turnId.length > 2000))) {
      throw new Error("A turn read requires a backend, threadId and optional turnId.");
    }
    if (compareTurnIds !== undefined && (!Array.isArray(compareTurnIds) || compareTurnIds.length > 512
      || compareTurnIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 2000))) {
      throw new Error("A turn comparison requires at most 512 valid prior turn IDs.");
    }
    const thread = { backend, threadId };
    // A terminal can arrive during the replay read. Only append it when the
    // provider has not placed it in history yet. A newer active turn still wins.
    const observed = () => turnId
      ? this.dependencyTerminals.get(JSON.stringify([backend, threadId, turnId]))?.turn
      : this.latestDependencyTerminal.get(buildThreadIdentityKey(backend, threadId));
    const known = observed();
    if (turnId && known && request.brief === true) {
      return { dependencies: [], turnSnapshot: dependencyTurnSnapshot({ turns: [known] }) };
    }
    const ancestors: NonNullable<DependencyTurnSnapshot["ancestors"]> = [];
    const overlay = await this.getOverlayStore().getThreadOverlayState(thread);
    const ended = overlay?.archiveRetentionStartedAt !== undefined || overlay?.archiveTombstonedAt !== undefined
      ? "archived" : await this.isFiledAway(thread, ancestors) ? "settled" : undefined;
    const snapshot = await this.readDependencyThread({ ...thread, when: "turn_completed", turnId }, undefined, compareTurnIds).catch((error) => {
      if (!(turnId && observed()) && !ended) throw error;
      return { turns: [], activeTurnId: undefined };
    });
    const turns = request.brief && turnId ? snapshot.turns.filter((turn) => turn.id === turnId) : [...snapshot.turns];
    const terminal = observed();
    if (terminal) {
      const index = turns.findIndex((turn) => turn.id === terminal.id);
      if (index < 0) turns.push(terminal);
      else turns[index] = terminal;
    }
    const activeTurnId = snapshot.activeTurnId;
    if (!request.brief && activeTurnId && !turns.some((entry) => entry.id === activeTurnId)) turns.push({ id: activeTurnId });
    return { dependencies: [], turnSnapshot: dependencyTurnSnapshot({ activeTurnId, turns, ended, ancestors }) };
  }

  /**
   * A peer's Continue After request about this machine's threads. The router
   * already required its turn_control grant, which can read every thread's
   * waits anyway; `active` leaves continuations out, as it does for a window.
   */
  async manageThreadDependenciesForPeer(request: unknown, requesterInstanceId: string | undefined,
    provenance?: import("@pwragent/shared/messaging-causal-context").CausalMessagingContext): Promise<ManageThreadDependenciesResponse> {
    const owned = readFederationThreadDependenciesRequest(request);
    if (!owned) throw new Error("Unknown Continue After action.");
    if (owned.action === "active") {
      return getAppStateMode() ? { dependencies: this.getThreadDependencyCoordinator().active() } : { dependencies: [] };
    }
    if (owned.action === "read_turn") return await this.readDependencyTurnForPeer(owned);
    if (owned.action === "check_notices") {
      // The requester just registered a wait naming this thread, or a hold on
      // the operator there changed. Its listing
      // is read fresh, and the check runs after this answer: a notice is a
      // turn start, longer than the peer waits for a reply.
      if (!requesterInstanceId || !getAppStateMode() || typeof owned.backend !== "string" || !isAppServerBackendKind(owned.backend)
        || typeof owned.threadId !== "string" || !owned.threadId.trim()) return { dependencies: [] };
      invalidatePeerActiveDependencies(getThreadOwner(), requesterInstanceId);
      const thread = { backend: owned.backend, threadId: owned.threadId.trim() };
      this.peerNamedThreads.note(thread);
      void this.operatorRequests.refresh(requesterInstanceId);
      void this.getThreadDependencyCoordinator().checkPrerequisiteNotices(thread)
        .catch((error) => appServerLog.warn("prerequisite notice check failed", { error: String(error) }));
      return { dependencies: [] };
    }
    const response = await this.manageLocalThreadDependencies(owned, provenance, requesterInstanceId ? `peer:${requesterInstanceId}` : "peer");
    if (owned.action !== "list") return response;
    // Relay the waits other machines, the requester included, keep on this
    // thread; the requester names its own as local.
    const runtime = getThreadOwner();
    const localInstanceId = (await runtime.health().catch(() => undefined))?.instanceId;
    return await appendPeerDependents(response, owned as { backend: string; threadId: string }, localInstanceId, runtime,
      this.operatorRequests.lastSeen);
  }

  private async manageLocalThreadDependencies(request: ManageThreadDependenciesRequest,
    provenance: Pick<import("@pwragent/shared/contracts/normalized-app-server").AppServerThreadMessageOrigin, "causalMessagingSource" | "causalMessagingAmbiguous"> | undefined,
    actor: string): Promise<ManageThreadDependenciesResponse> {
    if (typeof request.backend !== "string" || !isAppServerBackendKind(request.backend) || typeof request.threadId !== "string" || !request.threadId.trim()) {
      throw new Error("A local backend and waiting threadId are required.");
    }
    let normalizedRequest = request;
    if (request.action === "create") {
      validateDependencyCreate(request, () => this.ciRunUrlOptions());
      // The resumed turn starts from this text alone, for the operator's
      // dialog as for an agent's tool call. Accept an operator/peer single
      // self merge_build watch without continuation for older viewers.
      const legacySelfMergeBuild = !actor.startsWith("agent:")
        && request.continuation === undefined
        && (request.deliver === undefined || request.deliver === "agent")
        && request.conditions?.length === 1
        && request.conditions[0]?.when === "merge_build"
        && request.conditions[0].backend === request.backend
        && request.conditions[0].threadId === request.threadId
        && request.conditions[0].target === undefined;
      if (typeof request.continuation !== "string" || !request.continuation.trim()) {
        if (!legacySelfMergeBuild) {
          throw new Error("Write what this thread should do when the prerequisites are met.");
        }
        normalizedRequest = { ...request, continuation: "Report the merge build result." };
      }
      if (request.conditions?.some((condition) => !isAppServerBackendKind(condition?.backend))) throw new Error("Prerequisites must use known local backends.");
      // Validate PR-only prerequisites through the protocol before
      // registration; the coordinator already reads turn and done ones.
      for (const condition of request.conditions ?? []) {
        if (isPrDependencyCondition(condition)) await this.readDependencyThread({ backend: condition.backend, threadId: condition.threadId });
      }
      if (request.conditions?.some(isPrDependencyCondition) && !this.backgroundPrPollingEnabled) {
        throw new Error("Enable background PR polling before waiting for a PR prerequisite.");
      }
      // CI runs are checked under the same switch, so a wait would never fire.
      if (request.conditions?.some((condition) => condition?.when === "ci_run") && !this.backgroundPrPollingEnabled) {
        throw new Error("Enable background PR polling before waiting for a CI run.");
      }
    }
    const { pullRequest, ...managed } = normalizedRequest;
    if (pullRequest !== undefined && (managed.action !== "list" || typeof pullRequest !== "string" || !pullRequest.trim())) {
      throw new Error("pullRequest is a PR number or URL, and only list takes it.");
    }
    const threadId = managed.threadId!.trim();
    const response = await this.getThreadDependencyCoordinator().manage({ ...managed, backend: request.backend, threadId }, provenance, actor);
    if (pullRequest === undefined) return response;
    // The same check a merge from this thread runs, so the card agrees with it.
    const overlay = this.getOverlayStore();
    const readUrls = (thread: { backend: string; threadId: string }) => overlay.readThreadPullRequestUrls(thread as { backend: AppServerBackendKind; threadId: string });
    return {
      ...response,
      mergeHolds: blockingMergeDependencies(createThreadDependencyStorage().active(), {
        backend: request.backend, threadId,
        pullRequest: resolveMergePullRequest(pullRequest, readUrls({ backend: request.backend, threadId })),
      }, readUrls),
    };
  }

  /**
   * An agent's PR prerequisite is stored while the waiting thread's project
   * holds PR watches, and `canDispatch` keeps it waiting until they return.
   * The agent is told why. Turn prerequisites need no notice: their wake is
   * held or discarded by the project's wake-up policy.
   */
  dependencyProjectNotice(request: ManageThreadDependenciesRequest): string | undefined {
    if (
      request?.action !== "create"
      || !request.conditions?.some((condition) => condition && isPrDependencyCondition(condition))
      || typeof request.backend !== "string"
      || !isAppServerBackendKind(request.backend)
      || typeof request.threadId !== "string"
      || !request.threadId.trim()
    ) {
      return undefined;
    }
    const project = this.resolveThreadForgeProject({
      backend: request.backend,
      threadId: request.threadId.trim(),
    });
    if (!project || projectAllowsPrWatches(project.automation)) return undefined;
    return buildProjectPrDependencyNotice({
      projectLabel: project.label,
      paused: project.automation.paused,
    });
  }

  async reconcileThreadDependencies(): Promise<void> {
    if (!getAppStateMode()) return;
    await this.getThreadDependencyCoordinator().reconcile();
    this.getThreadDependencyCiRunPoller().sync();
    this.getThreadDependencyMergeBuildPoller().sync();
    this.getCiApprovalPoller().sync();
    this.syncLocalFileChecks(0);
    this.syncResourceCheckoutChecks(0);
  }

  /**
   * A merge/close wake that found its thread busy is retried when the thread
   * goes idle. The poller no longer fetches the PR, so nothing else would.
   */
  handleAgentEventForPrWatches(event: AgentEvent): void {
    if (!getAppStateMode()) return;
    if (event.federationTarget && isRemoteFederationTarget(event.federationTarget)) return;
    const notification = event.notification as AppServerNotification;
    if (notification.method === "thread/archived") {
      void this.prAutoDispatchCoordinator?.cancelAllPendingForThread({ backend: event.backend, threadId: notification.params.threadId })
        .catch((error) => appServerLog.warn("archived thread repair cancellation failed", { error: String(error) }));
      return;
    }
    const settled = (notification.method === "thread/lock/updated" && !notification.params.lock)
      || notification.method === "turn/completed"
      || notification.method === "turn/failed"
      || notification.method === "turn/cancelled"
      || (
        notification.method === "thread/status/changed"
        && typeof notification.params.status === "object"
        && notification.params.status !== null
        && "type" in notification.params.status
        && notification.params.status.type === "idle"
      );
    if (!settled) return;
    const threadId = (notification.params as { threadId?: string }).threadId?.trim();
    if (!threadId) return;
    void this.retryPendingPrTerminalWatches({ backend: event.backend, threadId })
      .catch((error) => appServerLog.warn("pr terminal watch retry failed", {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      }));
  }

  /**
   * Re-offer cached terminal status to undelivered merge/close watches: for
   * one thread when it goes idle, or for all at startup. A wake interrupted by
   * a busy thread or a quit has no later poll to deliver it, because
   * `collectPrPollTargets` drops a PR once it is merged or closed. A watch
   * whose PR is still open in the cache waits for the poller instead.
   */
  private async retryPendingPrTerminalWatches(
    thread?: { backend: AppServerBackendKind; threadId: string },
  ): Promise<void> {
    if (!this.backgroundPrPollingEnabled) return;
    await this.syncPrStatusWatchKeys();
    // An undelivered event owns its observation. Cache eviction or reopening
    // the PR must not erase a terminal notification held by a thread lock.
    const saved = await this.getOverlayStore().listPendingPrTerminalWatchObservations(thread ?? {});
    const coordinator = this.getPrStatusWatchCoordinator();
    for (const observation of saved) {
      await coordinator.handleTerminalSnapshot(observation.pr, observation.observedAt, { fromSavedObservation: true, pendingOnly: true });
    }
    const prKeys = await this.getOverlayStore()
      .listPendingPrTerminalWatchPrKeys({ ...thread, unobservedOnly: true });
    if (prKeys.length === 0) return;
    await this.loadPrStatusRegistry();
    // Old attachments can predate the durable status registry. Use their
    // saved lifecycle only when no authoritative status observation exists.
    const fallbacks = new Map<string, { pr: PrSummary; fetchedAt: number }>();
    if (prKeys.some((key) => !this.prStatusRegistry.has(key))) {
      const watches = await this.getOverlayStore().listAllActiveThreadPrStatusWatches();
      for (const watch of watches) {
        if (!prKeys.includes(watch.prKey) || this.prStatusRegistry.has(watch.prKey)) continue;
        const overlay = await this.getOverlayStore().getThreadOverlayState(watch);
        const fetchedAt = overlay?.prsFetchedAt ?? 0;
        const pr = this.canonicalizePrs(overlay?.prs ?? []).find((row) => getPrStatusKey(row) === watch.prKey);
        if (pr && (!fallbacks.has(watch.prKey) || fetchedAt > fallbacks.get(watch.prKey)!.fetchedAt)) {
          fallbacks.set(watch.prKey, { pr, fetchedAt });
        }
      }
    }
    for (const prKey of prKeys) {
      const cached = this.prStatusRegistry.get(prKey) ?? fallbacks.get(prKey);
      if (!cached || !isTerminalPullRequest(cached.pr)) continue;
      const dispatched = await coordinator.handleTerminalSnapshot(cached.pr, cached.fetchedAt, { fromSavedObservation: true });
      if (dispatched > 0) {
        appServerLog.info("pr terminal watch completed", {
          prKey,
          watchCount: dispatched,
        });
      }
    }
  }

  async catchUpPeerTurns(instanceId: string, selection?: RemoteTurnSelection): Promise<void> {
    if (!getAppStateMode()) return;
    await this.threadDependencyCoordinator?.handleRemoteTurnEvent(instanceId, selection)
      .catch((error) => appServerLog.warn("Continue After peer turn catch-up failed", { instanceId, error: String(error) }));
  }

  async handlePeerEventForDependencies(event: AgentEvent): Promise<void> {
    this.operatorRequests.handlePeerEvent(event);
    const hint = remoteTurnHint(event);
    if (hint) await this.catchUpPeerTurns(hint.instanceId, hint.selection);
  }

  handleAgentEventForDependencies(event: AgentEvent): void {
    if (!getAppStateMode()) return;
    if (event.federationTarget && isRemoteFederationTarget(event.federationTarget)) return;
    const notification = event.notification as AppServerNotification;
    let task: Promise<void> | undefined;
    if (notification.method === "thread/dependencies/updated") {
      const { threadId, dependencyId } = notification.params;
      if (typeof dependencyId === "string") {
        this.threadDependencyCoordinator?.refreshRemoteTurnWatch({ backend: event.backend, threadId, id: dependencyId });
      }
    } else if (event.backend === "codex" && (notification.method === "item/started" || notification.method === "item/completed")) {
      task = this.getThreadDependencyCoordinator().handleCompactionNotification(notification);
    } else if (notification.method === "turn/completed" || notification.method === "turn/failed" || notification.method === "turn/cancelled") {
      // Codex also completes interrupted turns through this method. Missing
      // terminal metadata must reconcile through provider history, not imply success.
      const turn = notification.params.turn;
      const observedStatus = turn && typeof turn === "object" && "status" in turn ? turn.status : undefined;
      const status = typeof observedStatus === "string" && ["completed", "failed", "cancelled", "interrupted"].includes(observedStatus)
        ? observedStatus as AppServerThreadTurnMetadata["status"]
        : notification.method === "turn/failed" ? "failed" : notification.method === "turn/cancelled" ? "cancelled" : undefined;
      const turnId = notification.params.turnId;
      const error = terminalTurnError(notification, Date.now());
      const terminal = turnId && status ? { id: turnId, status, ...(error ? { error } : {}) } : undefined;
      if (terminal) {
        const thread = buildThreadIdentityKey(event.backend, notification.params.threadId);
        const key = JSON.stringify([event.backend, notification.params.threadId, turnId]);
        // Repeated notifications must not move an older turn ahead of a newer one.
        if (!this.dependencyTerminals.has(key) || this.latestDependencyTerminal.get(thread)?.id === turnId) {
          this.latestDependencyTerminal.set(thread, terminal);
          if (this.factoryLaunchOwner) {
            this.factoryStoppedTurns.observe(thread, turnId ?? undefined, status);
          }
        }
        this.dependencyTerminals.set(key, { thread, turn: terminal });
        if (this.dependencyTerminals.size > 512) {
          const [oldest, entry] = this.dependencyTerminals.entries().next().value!;
          this.dependencyTerminals.delete(oldest);
          if (this.latestDependencyTerminal.get(entry.thread) === entry.turn) this.latestDependencyTerminal.delete(entry.thread);
        }
      }
      const didFail = status === "failed" || status === "cancelled" || status === "interrupted";
      const identity = { backend: event.backend, threadId: notification.params.threadId };
      if (terminal && this.factoryLaunchOwner) {
        try {
          this.factoryLaunchOwner.onTerminal({ ...identity, turnId: terminal.id, status: terminal.status });
        } catch (error) {
          logDebug("Factory could not record the turn result", { error: String(error) });
        }
        this.factoryLaunchScheduler?.request();
        void this.reconcileFactoryPublicationHandbacks({ checkWorktrees: true }).catch(() => undefined);
      }
      void this.settleFactoryWorkflowRunForThread(
        identity,
        didFail ? { turnFailed: { message: error ? describeTurnError(error) : `Turn ${status}` } } : undefined,
      ).then(() => didFail ? undefined : this.advanceFactoryWorkflowAfterTurn(identity)).catch(() => undefined);
      task = this.getThreadDependencyCoordinator().handleThreadEvent(
        { backend: event.backend, threadId: notification.params.threadId },
        terminal,
        true,
      );
    } else if (notification.method === "thread/pullRequests/updated") {
      task = this.getThreadDependencyCoordinator().handleThreadEvent({ backend: event.backend, threadId: notification.params.threadId });
    } else if (notification.method === "thread/status/changed") {
      const status = notification.params.status;
      if (status && typeof status === "object" && "type" in status && status.type === "idle") {
        task = this.getThreadDependencyCoordinator().handleThreadEvent({ backend: event.backend, threadId: notification.params.threadId }, undefined, true);
      }
    } else if (notification.method === "thread/turnQueue/updated" && typeof notification.params.status === "string"
      && ["started", "cancelled", "terminal"].includes(notification.params.status)) {
      // Keep every receipt, but only the final one signals availability.
      if (notification.params.status === "terminal" && notification.params.moreMembers) return;
      const coordinator = this.getThreadDependencyCoordinator();
      const { status, threadId, turnId } = notification.params;
      const dependencyIds = extractDeliveryDependencyIds(
        notification.params.messageOrigin as import("@pwragent/shared/contracts/normalized-app-server").AppServerThreadMessageOrigin | undefined,
      );
      // A continuation that waited in the queue is delivered by its own event.
      if (dependencyIds.length && status === "cancelled" && notification.params.recheck) {
        // The queue never sent these members. Re-evaluate them together so unheld siblings re-coalesce.
        task = coordinator.handleDeliveryRecheck({ backend: event.backend, threadId }, dependencyIds);
      } else {
        const progress = dependencyIds.length && (status === "started" || status === "cancelled")
          ? Promise.all(dependencyIds.map((dependencyId) =>
              coordinator.handleDeliveryProgress({
                backend: event.backend, threadId, dependencyId, status,
                ...(typeof turnId === "string" ? { turnId } : {}),
              }),
            )).then(() => undefined)
          : Promise.resolve();
        task = status === "started" ? progress
          : progress.then(async () => await coordinator.handleThreadEvent({ backend: event.backend, threadId }, undefined, true));
      }
    } else if (notification.method === "pullRequest/status/updated") {
      const pr = notification.params.pr;
      if (pr && typeof pr === "object" && "url" in pr && typeof pr.url === "string") {
        task = this.getThreadDependencyCoordinator().handlePrEvent(pr.url);
      }
    } else if (notification.method === "thread/lock/updated" && !notification.params.lock) {
      // A lock reads as busy at admission. Unlocking is the consumer's only
      // availability signal when it stays idle.
      task = this.getThreadDependencyCoordinator().handleThreadEvent({ backend: event.backend, threadId: notification.params.threadId }, undefined, true);
    } else if (notification.method === "thread/archived") {
      // Archive ends the thread as a prerequisite: waits naming it resolve
      // here, and peers' marked_done waits on it are marked done.
      const archived = { backend: event.backend, threadId: notification.params.threadId };
      task = this.getThreadDependencyCoordinator().handleThreadEvent(archived)
        .then(async () => await this.markPeerWaitsOnArchivedThread(archived));
    } else if (notification.method === "navigation/providerThreads/refreshed") {
      task = this.getThreadDependencyCoordinator().reconcile();
    }
    void task?.catch((error) => appServerLog.warn("thread dependency evaluation failed", { error: String(error) }));
  }
}

function resolveThreadPullRequestContexts(
  thread: Pick<
    NavigationSnapshot["threads"][number],
    | "gitBranch"
    | "id"
    | "linkedDirectories"
    | "observedGitBranch"
    | "prs"
    | "source"
  >,
): ThreadPrRefreshContext[] {
  const contexts: ThreadPrRefreshContext[] = [];
  const threadBranch =
    thread.observedGitBranch?.trim() || thread.gitBranch?.trim() || "";
  const hasRetainedPrs = (thread.prs?.length ?? 0) > 0;
  const unscopedDirectoryPaths = resolveThreadPullRequestDirectoryPaths({
    linkedDirectories: (thread.linkedDirectories ?? []).filter(
      (directory) => {
        const branch = directory.gitBranch?.trim();
        return !branch || branch === "HEAD";
      },
    ),
  });
  if (threadBranch && unscopedDirectoryPaths.length > 0) {
    contexts.push({
      backend: thread.source,
      threadId: thread.id,
      branch: threadBranch,
      directoryPaths: unscopedDirectoryPaths,
      branchScoped: false,
    });
  }
  const headDirectoryPaths = resolveThreadPullRequestDirectoryPaths({
    linkedDirectories: (thread.linkedDirectories ?? []).filter(
      (directory) => directory.gitBranch?.trim() === "HEAD",
    ),
  });
  if (!threadBranch && hasRetainedPrs && headDirectoryPaths.length > 0) {
    contexts.push({
      backend: thread.source,
      threadId: thread.id,
      branch: "HEAD",
      directoryPaths: headDirectoryPaths,
      branchScoped: false,
    });
  }

  const seenScopedKeys = new Set<string>();
  for (const directory of thread.linkedDirectories ?? []) {
    const branch = directory.gitBranch?.trim();
    const directoryPath = resolvePullRequestDirectoryPath(directory);
    if (!branch || branch === "HEAD" || !directoryPath) {
      continue;
    }
    const key = `${branch}\0${directoryPath}`;
    if (seenScopedKeys.has(key)) {
      continue;
    }
    seenScopedKeys.add(key);
    contexts.push({
      backend: thread.source,
      threadId: thread.id,
      branch,
      directoryPaths: [directoryPath],
      branchScoped: true,
    });
  }

  return contexts;
}

function resolveThreadPullRequestDirectoryPaths(
  thread: Pick<AppServerThreadSummary, "linkedDirectories">,
): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const directory of thread.linkedDirectories ?? []) {
    const normalized = resolvePullRequestDirectoryPath(directory);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    paths.push(normalized);
  }
  return paths;
}

/**
 * True when a command string runs a git subcommand that can change the
 * working tree, the index, or local commits (and therefore the
 * dirty/unpushed chips). Mirrors the option-skipping shape of the
 * edited-file-groups commit matcher so `git -C <path> commit` still
 * matches, while a command that merely mentions "commit" later does not.
 */
function commandLooksLikeGitMutation(command: string): boolean {
  return GIT_MUTATION_COMMAND.test(command);
}

const GIT_MUTATION_COMMAND =
  /(?:^|[;&|]\s*)git\s+(?:-{1,2}[\w-]+(?:[= ]\S+)?\s+)*(?:commit|merge|rebase|reset|revert|stash|checkout|switch|restore|cherry-pick|pull|push|am|apply|clean)\b/;

/** Internal owner service; legacy materialization is retained only for unit regression coverage. */
export let appServerService: DesktopAppServerService;

export function initializeDesktopAppServerService(): DesktopAppServerService {
  // Reads the live binding, so a service swapped in by a test answers too.
  setPullRequestBaseLookup((thread, pullRequest) => appServerService?.readThreadPullRequestBaseRef(thread, pullRequest));
  setSharedGitLabPrFetcher(() => appServerService?.getGitLabPrFetcher(),
    async ({ backend, threadId }) => await appServerService?.readForgeThreadMergeDirectories(backend, threadId));
  return appServerService ??= new DesktopAppServerService();
}

export function getDesktopAppServerService(): DesktopAppServerService {
  if (!appServerService) throw new Error("getDesktopAppServerService is unavailable before startOwnerServices().");
  return appServerService;
}

export function disposeDesktopAppServerService(): void {
  appServerService = undefined as unknown as DesktopAppServerService;
}

/**
 * Test seam: swap in a fresh owner service so no test sees PR registries,
 * caches or budgets an earlier test left behind. Run
 * `disposeAppServerIpcHandlers` first; it closes the outgoing instance.
 * Importers read the live binding, so the IPC handlers use the new instance.
 */
export function resetAppServerServiceForTests(): void {
  appServerService = new DesktopAppServerService();
}

export async function startAppServerOwnerNavigation(): Promise<void> {
  await appServerService.startOwnerNavigation();
  await appServerService.reconcileThreadDependencies();
}
