import type { FederationCapability } from "@pwragent/shared/contracts/federation";

// The owner contract: every `backend.*` request method and the capability a
// peer needs to call it. Desktop and the Outpost both read this table, so a
// grant means the same thing on every owner. An owner may implement fewer
// methods, never assign a different capability.
export const FEDERATION_BACKEND_METHODS = {
  getNavigationQueryPage: "backend.getNavigationQueryPage",
  listRemoteProjectRoots: "backend.listRemoteProjectRoots",
  browseRemoteProjectFolders: "backend.browseRemoteProjectFolders",
  registerRemoteProjectFolder: "backend.registerRemoteProjectFolder",
  cloneRemoteProjectRepository: "backend.cloneRemoteProjectRepository",
  cancelRemoteProjectClone: "backend.cancelRemoteProjectClone",
  removeNavigationDirectory: "backend.removeNavigationDirectory",
  archiveNavigationDirectory: "backend.archiveNavigationDirectory",
  markNavigationDirectorySeen: "backend.markNavigationDirectorySeen",
  releaseNavigationAttentionView: "backend.releaseNavigationAttentionView",
  getNavigationLaunchpadConfig: "backend.getNavigationLaunchpadConfig",
  getNavigationSelectedDetail: "backend.getNavigationSelectedDetail",
  getNavigationThreadLinkDetail: "backend.getNavigationThreadLinkDetail",
  getNavigationQueueProjection: "backend.getNavigationQueueProjection",
  getProjectPage: "backend.getProjectPage",
  getNavigationDescendantPage: "backend.getNavigationDescendantPage",
  lookupArchivedThreads: "backend.lookupArchivedThreads",
  /** @deprecated Alpha collection contract; migrate per docs/federation-navigation-v2.md before removal. */
  getNavigationSnapshot: "backend.getNavigationSnapshot",
  searchNavigationThreads: "backend.searchNavigationThreads",
  searchFederatedThreads: "backend.searchFederatedThreads",
  searchThreadContent: "backend.searchThreadContent",
  cancelThreadContentSearch: "backend.cancelThreadContentSearch",
  /** @deprecated Collection enumeration; use bounded queries or exact-ID archive lookup. */
  listThreads: "backend.listThreads",
  resolveThread: "backend.resolveThread",
  resolveThreadAdmissionState: "backend.resolveThreadAdmissionState",
  readThread: "backend.readThread",
  readTurnAssistantReply: "backend.readTurnAssistantReply",
  readUsageActivity: "backend.readUsageActivity",
  readThreadFamilyPricing: "backend.readThreadFamilyPricing",
  analyzeUsageActivity: "backend.analyzeUsageActivity",
  inspectTokenMiserOutput: "backend.inspectTokenMiserOutput",
  analyzeThreadToolHistory: "backend.analyzeThreadToolHistory",
  readTranscriptAudio: "backend.readTranscriptAudio",
  readTranscriptImage: "backend.readTranscriptImage",
  // Separate so an owner that predates covers answers method_not_found and
  // the viewer keeps the plain file chip.
  renderTranscriptPdfCover: "backend.renderTranscriptPdfCover",
  // Separate so an owner that predates PDF viewing answers method_not_found.
  readTranscriptPdf: "backend.readTranscriptPdf",
  listSkills: "backend.listSkills",
  supportsMessagingPdfTools: "backend.supportsMessagingPdfTools",
  listBackends: "backend.listBackends",
  markThreadSeen: "backend.markThreadSeen",
  continueThreadEnvironmentStartup: "backend.continueThreadEnvironmentStartup",
  acknowledgeThreadEnvironmentFailure: "backend.acknowledgeThreadEnvironmentFailure",
  setThreadReaction: "backend.setThreadReaction",
  setThreadLock: "backend.setThreadLock",
  setThreadCheckoutHibernation: "backend.setThreadCheckoutHibernation",
  /** Wait Until Done, before v1.3.15. Answered so older peers fail clearly; see `legacyManageThreadMergeHolds`. */
  manageThreadMergeHolds: "backend.manageThreadMergeHolds",
  manageThreadDependencies: "backend.manageThreadDependencies",
  setThreadPin: "backend.setThreadPin",
  /** Owners advertising `thread_settle_snooze`. */
  setThreadSettledV1: "backend.setThreadSettledV1",
  settleDirectoryUnpinnedV1: "backend.settleDirectoryUnpinnedV1",
  setThreadSnoozeV1: "backend.setThreadSnoozeV1",
  undoThreadPlacementV1: "backend.undoThreadPlacementV1",
  reorderThreadPins: "backend.reorderThreadPins",
  setDirectoryPin: "backend.setDirectoryPin",
  reorderDirectoryPins: "backend.reorderDirectoryPins",
  mountRemoteChild: "backend.mountRemoteChild",
  setThreadParent: "backend.setThreadParent",
  mutateThreadParentV1: "backend.mutateThreadParentV1",
  updateSubthreadOrder: "backend.updateSubthreadOrder",
  setSubthreadsCollapsed: "backend.setSubthreadsCollapsed",
  readForge: "backend.readForge",
  detachThreadPullRequest: "backend.detachThreadPullRequest",
  setThreadPrAutoDispatch: "backend.setThreadPrAutoDispatch",
  cancelThreadPrAutoDispatch: "backend.cancelThreadPrAutoDispatch",
  sendThreadPrAutoDispatchNow: "backend.sendThreadPrAutoDispatchNow",
  // A new method, so an owner that predates it answers method_not_found.
  manageThreadPrWatchesV1: "backend.manageThreadPrWatchesV1",
  // New methods, so an owner that predates them answers method_not_found.
  readThreadPullRequestMergeV1: "backend.readThreadPullRequestMergeV1",
  mergeThreadPullRequestV1: "backend.mergeThreadPullRequestV1",
  setProjectForgeAutomation: "backend.setProjectForgeAutomation",
  listProjectHeldWakeups: "backend.listProjectHeldWakeups",
  resolveProjectHeldWakeups: "backend.resolveProjectHeldWakeups",
  archiveThread: "backend.archiveThread",
  restoreThread: "backend.restoreThread",
  undoArchiveThreadV1: "backend.undoArchiveThreadV1",
  startThread: "backend.startThread",
  forkThread: "backend.forkThread",
  startTurn: "backend.startTurn",
  submitTurnRequest: "backend.submitTurnRequest",
  getTurnRequest: "backend.getTurnRequest",
  submitSteerRequest: "backend.submitSteerRequest",
  getSteerRequest: "backend.getSteerRequest",
  replaceQueuedMessage: "backend.replaceQueuedMessage",
  readQueuedTurn: "backend.readQueuedTurn",
  cancelQueuedTurn: "backend.cancelQueuedTurn",
  releaseQueuedTurn: "backend.releaseQueuedTurn",
  controlThreadTurnRecovery: "backend.controlThreadTurnRecovery",
  moveQueuedTurn: "backend.moveQueuedTurn",
  setQueuedTurnPaused: "backend.setQueuedTurnPaused",
  startReview: "backend.startReview",
  startPullRequestReview: "backend.startPullRequestReview",
  listScheduledThreadActions: "backend.listScheduledThreadActions",
  createScheduledThreadAction: "backend.createScheduledThreadAction",
  createMessagingReviewTodo: "backend.createMessagingReviewTodo",
  createScheduledPullRequestReview: "backend.createScheduledPullRequestReview",
  updateScheduledThreadAction: "backend.updateScheduledThreadAction",
  updateScheduledPullRequestReview: "backend.updateScheduledPullRequestReview",
  // A combined pull request target, a branch or path target, or Claude Code's
  // run mode. Separate routes make an owner that predates them answer
  // method_not_found instead of reviewing something else.
  startExtendedReview: "backend.startExtendedReview",
  startMessagingClaudeReview: "backend.startMessagingClaudeReview",
  createScheduledExtendedReview: "backend.createScheduledExtendedReview",
  updateScheduledExtendedReview: "backend.updateScheduledExtendedReview",
  cancelScheduledThreadAction: "backend.cancelScheduledThreadAction",
  sendScheduledThreadActionNow: "backend.sendScheduledThreadActionNow",
  compactThread: "backend.compactThread",
  rewindThread: "backend.rewindThread",
  previewThreadRewind: "backend.previewThreadRewind",
  undoThreadRewind: "backend.undoThreadRewind",
  listMcpConnections: "backend.listMcpConnections",
  readThreadMcpConnections: "backend.readThreadMcpConnections",
  setThreadMcpConnections: "backend.setThreadMcpConnections",
  describeThreadMcpConnections: "backend.describeThreadMcpConnections",
  readMcpApp: "backend.readMcpApp",
  callMcpAppTool: "backend.callMcpAppTool",
  listThreadMcpServers: "backend.listThreadMcpServers",
  reloadCodexMcpConfig: "backend.reloadCodexMcpConfig",
  controlActiveTurn: "backend.controlActiveTurn",
  resolveActiveTurn: "backend.resolveActiveTurn",
  interruptTurn: "backend.interruptTurn",
  stopSubAgent: "backend.stopSubAgent",
  dismissFailedSubAgents: "backend.dismissFailedSubAgents",
  steerTurn: "backend.steerTurn",
  setThreadExecutionMode: "backend.setThreadExecutionMode",
  queueThreadExecutionMode: "backend.queueThreadExecutionMode",
  cancelThreadExecutionModeQueue: "backend.cancelThreadExecutionModeQueue",
  setAcpSessionRuntimeOption: "backend.setAcpSessionRuntimeOption",
  setThreadAgent: "backend.setThreadAgent",
  readAgentMemory: "backend.readAgentMemory",
  writeAgentMemory: "backend.writeAgentMemory",
  setThreadTokenMiser: "backend.setThreadTokenMiser",
  setThreadJobMonitorCreation: "backend.setThreadJobMonitorCreation",
  setThreadModelSettings: "backend.setThreadModelSettings",
  checkThreadBranchDrift: "backend.checkThreadBranchDrift",
  updateThreadExpectedBranch: "backend.updateThreadExpectedBranch",
  retainThreadBranchDrift: "backend.retainThreadBranchDrift",
  // Owners advertising `thread_git_actions_v1`: Details › Folders & git.
  switchThreadBranch: "backend.switchThreadBranch",
  readThreadCommitPushPlan: "backend.readThreadCommitPushPlan",
  draftThreadCommitMessage: "backend.draftThreadCommitMessage",
  commitAndPushThread: "backend.commitAndPushThread",
  submitServerRequest: "backend.submitServerRequest",
  approveGuardianDeniedAction: "backend.approveGuardianDeniedAction",
  runCodexEnvironmentAction: "backend.runCodexEnvironmentAction",
  stopCodexEnvironmentAction: "backend.stopCodexEnvironmentAction",
  listBackgroundTerminals: "backend.listBackgroundTerminals",
  terminateBackgroundTerminal: "backend.terminateBackgroundTerminal",
  setCodexThreadEnvironment: "backend.setCodexThreadEnvironment",
  refreshThreadPullRequests: "backend.refreshThreadPullRequests",
  refreshDirectoryGitStatuses: "backend.refreshDirectoryGitStatuses",
  refreshThreadGitWorkingState: "backend.refreshThreadGitWorkingState",
  ensureDirectoryLaunchpad: "backend.ensureDirectoryLaunchpad",
  listRecentFileReferences: "backend.listRecentFileReferences",
  recordRecentFileReferences: "backend.recordRecentFileReferences",
  listModelSettingsRecents: "backend.listModelSettingsRecents",
  recordModelSettingsRecent: "backend.recordModelSettingsRecent",
  attachDirectoryToThread: "backend.attachDirectoryToThread",
  detachDirectoryFromThread: "backend.detachDirectoryFromThread",
  listWorktreeUnpublishedCommits: "backend.listWorktreeUnpublishedCommits",
  getWorktreeUnpublishedCommitDiff: "backend.getWorktreeUnpublishedCommitDiff",
  materializeDirectoryLaunchpad: "backend.materializeDirectoryLaunchpad",
  manageLaunchpadCreation: "backend.manageLaunchpadCreation",
  handoffThreadWorkspace: "backend.handoffThreadWorkspace",
  // Separate so an owner that predates these moves answers method_not_found.
  // It would read an unknown direction as Handoff to Local and ignore baseRef.
  handoffThreadWorkspaceToNewWorktree: "backend.handoffThreadWorkspaceToNewWorktree",
  recreateThreadWorktree: "backend.recreateThreadWorktree",
  moveThreadToMainCheckout: "backend.moveThreadToMainCheckout",
  readThreadWorktreeLock: "backend.readThreadWorktreeLock",
  removeLockedThreadWorktrees: "backend.removeLockedThreadWorktrees",
  renameThread: "backend.renameThread",
  applicationWorkspaceExists: "backend.applicationWorkspaceExists",
  readApplications: "backend.readApplications",
  openApplication: "backend.openApplication",
  readMessagingPlatformStatuses: "backend.readMessagingPlatformStatuses",
  // Owners advertising `messaging_binding_revoke_v1`. A new method, so an
  // owner that predates it answers method_not_found.
  revokeThreadMessagingBindingV1: "backend.revokeThreadMessagingBindingV1",
  readPwrSnapConnectionStatus: "backend.readPwrSnapConnectionStatus",
  getLoadStatus: "backend.getLoadStatus",
  trustCodexProject: "backend.trustCodexProject",
  setCelestialIcon: "backend.setCelestialIcon",
  setFederationShortName: "backend.setFederationShortName",
  starMapIntake: "backend.starMapIntake",
  // Owners advertising `factory_federation_v1`: Federated Factory reads & step execution.
  readFactoryPeerLocalItems: "backend.readFactoryPeerLocalItems",
  readFactoryPeerPrStates: "backend.readFactoryPeerPrStates",
  advanceFactoryLocalStep: "backend.advanceFactoryLocalStep",
  openFactoryLocalPullRequest: "backend.openFactoryLocalPullRequest",
  controlFactoryThreadContinuation: "backend.controlFactoryThreadContinuation",
  // Owners advertising `factory_federation_v2`: remote-only repo discovery,
  // cross-machine Semi-auto policy control, and singleton Refinery fencing.
  listFactoryPeerProjects: "backend.listFactoryPeerProjects",
  readFactoryPeerPolicies: "backend.readFactoryPeerPolicies",
  setFactoryPeerAutopilotMode: "backend.setFactoryPeerAutopilotMode",
  syncFactoryRefineryAssignment: "backend.syncFactoryRefineryAssignment",
  // Owners advertising `factory_federation_v3`: availability and project status,
  // dispatch that starts at most once, and management within the owner's enrollment.
  readFactoryPeerStatus: "backend.readFactoryPeerStatus",
  dispatchFactoryPeerThread: "backend.dispatchFactoryPeerThread",
  configureFactoryPeer: "backend.configureFactoryPeer",
} as const;

export type FederationBackendMethod =
  (typeof FEDERATION_BACKEND_METHODS)[keyof typeof FEDERATION_BACKEND_METHODS];

export const FEDERATION_BACKEND_METHOD_CAPABILITIES: Record<
  FederationBackendMethod,
  FederationCapability
> = {
  [FEDERATION_BACKEND_METHODS.getNavigationQueryPage]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.listRemoteProjectRoots]: "remote_project_management_v1",
  [FEDERATION_BACKEND_METHODS.browseRemoteProjectFolders]: "remote_project_management_v1",
  [FEDERATION_BACKEND_METHODS.registerRemoteProjectFolder]: "remote_project_management_v1",
  [FEDERATION_BACKEND_METHODS.cloneRemoteProjectRepository]: "remote_project_management_v1",
  [FEDERATION_BACKEND_METHODS.cancelRemoteProjectClone]: "remote_project_management_v1",
  [FEDERATION_BACKEND_METHODS.removeNavigationDirectory]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.archiveNavigationDirectory]: "turn_control",
  [FEDERATION_BACKEND_METHODS.markNavigationDirectorySeen]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.releaseNavigationAttentionView]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.getNavigationLaunchpadConfig]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.getNavigationSelectedDetail]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.getNavigationThreadLinkDetail]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.getNavigationQueueProjection]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.getProjectPage]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.getNavigationDescendantPage]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.lookupArchivedThreads]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.getNavigationSnapshot]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.searchNavigationThreads]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.searchFederatedThreads]: "federated_search",
  [FEDERATION_BACKEND_METHODS.searchThreadContent]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.cancelThreadContentSearch]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.listThreads]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.resolveThread]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.resolveThreadAdmissionState]: "messaging_route",
  [FEDERATION_BACKEND_METHODS.readThread]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.readTurnAssistantReply]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.readForge]: "thread_detail",
  /* Reads the thread's own transcript history; same data class as reading it. */
  [FEDERATION_BACKEND_METHODS.readUsageActivity]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.readThreadFamilyPricing]: "thread_detail",
  // Starts a paid helper turn on the owner; transcript-read permission is insufficient.
  [FEDERATION_BACKEND_METHODS.analyzeUsageActivity]: "turn_control",
  [FEDERATION_BACKEND_METHODS.inspectTokenMiserOutput]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.analyzeThreadToolHistory]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.readTranscriptAudio]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.readTranscriptImage]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.renderTranscriptPdfCover]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.readTranscriptPdf]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.listSkills]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.supportsMessagingPdfTools]: "messaging_route",
  [FEDERATION_BACKEND_METHODS.listBackends]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.markThreadSeen]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.continueThreadEnvironmentStartup]: "turn_control",
  [FEDERATION_BACKEND_METHODS.acknowledgeThreadEnvironmentFailure]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.setThreadReaction]: "thread_navigation",
  // A lock refuses every turn on the owner's thread, so it takes the same
  // capability as starting one.
  [FEDERATION_BACKEND_METHODS.setThreadLock]: "turn_control",
  // Restoring writes the owner's checkout and can start setup, and Keep it
  // awake changes what the owner's housekeeping may remove.
  [FEDERATION_BACKEND_METHODS.setThreadCheckoutHibernation]: "turn_control",
  [FEDERATION_BACKEND_METHODS.manageThreadMergeHolds]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setThreadPin]: "thread_navigation",
  // Settle files a thread away and marks it read, as Mark Read and Unpin do.
  [FEDERATION_BACKEND_METHODS.setThreadSettledV1]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.settleDirectoryUnpinnedV1]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.setThreadSnoozeV1]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.undoThreadPlacementV1]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.reorderThreadPins]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.setDirectoryPin]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.reorderDirectoryPins]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.mountRemoteChild]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.setThreadParent]: "thread_grouping",
  [FEDERATION_BACKEND_METHODS.mutateThreadParentV1]: "thread_grouping",
  [FEDERATION_BACKEND_METHODS.updateSubthreadOrder]: "thread_grouping",
  [FEDERATION_BACKEND_METHODS.setSubthreadsCollapsed]: "thread_grouping",
  // PR detach cancels pending auto-dispatch work and auto-dispatch arms
  // automatic repair turns, so both sit with the turn-control grants
  // (like archiveThread) rather than the browse-level navigation grants.
  [FEDERATION_BACKEND_METHODS.detachThreadPullRequest]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setThreadPrAutoDispatch]: "turn_control",
  [FEDERATION_BACKEND_METHODS.cancelThreadPrAutoDispatch]: "turn_control",
  [FEDERATION_BACKEND_METHODS.sendThreadPrAutoDispatchNow]: "turn_control",
  // A watch wakes the thread with an agent turn, and stopping one cancels
  // that wake, so both sit with Auto-fix under turn control.
  [FEDERATION_BACKEND_METHODS.manageThreadPrWatchesV1]: "turn_control",
  // A merge acts on the PR as a to-do card's merge does, which sits with
  // turn control; reading the method it starts on only serves that merge.
  [FEDERATION_BACKEND_METHODS.readThreadPullRequestMergeV1]: "turn_control",
  [FEDERATION_BACKEND_METHODS.mergeThreadPullRequestV1]: "turn_control",
  [FEDERATION_BACKEND_METHODS.manageThreadDependencies]: "turn_control",
  // A project's Forge Automation decides which turns the owner starts on its
  // own, and a held wake-up's Send starts one, so all three take the
  // turn-control grant. Listing rides with them: only the resume flow asks.
  [FEDERATION_BACKEND_METHODS.setProjectForgeAutomation]: "turn_control",
  [FEDERATION_BACKEND_METHODS.listProjectHeldWakeups]: "turn_control",
  [FEDERATION_BACKEND_METHODS.resolveProjectHeldWakeups]: "turn_control",
  [FEDERATION_BACKEND_METHODS.archiveThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.restoreThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.undoArchiveThreadV1]: "turn_control",
  [FEDERATION_BACKEND_METHODS.startThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.forkThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.startTurn]: "turn_control",
  [FEDERATION_BACKEND_METHODS.submitTurnRequest]: "turn_control",
  [FEDERATION_BACKEND_METHODS.getTurnRequest]: "turn_control",
  [FEDERATION_BACKEND_METHODS.submitSteerRequest]: "turn_control",
  [FEDERATION_BACKEND_METHODS.getSteerRequest]: "turn_control",
  [FEDERATION_BACKEND_METHODS.replaceQueuedMessage]: "turn_control",
  [FEDERATION_BACKEND_METHODS.readQueuedTurn]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.cancelQueuedTurn]: "turn_control",
  [FEDERATION_BACKEND_METHODS.releaseQueuedTurn]: "turn_control",
  [FEDERATION_BACKEND_METHODS.controlThreadTurnRecovery]: "turn_control",
  [FEDERATION_BACKEND_METHODS.moveQueuedTurn]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setQueuedTurnPaused]: "turn_control",
  [FEDERATION_BACKEND_METHODS.startReview]: "turn_control",
  [FEDERATION_BACKEND_METHODS.startPullRequestReview]: "turn_control",
  [FEDERATION_BACKEND_METHODS.listScheduledThreadActions]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.createScheduledThreadAction]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.createMessagingReviewTodo]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.createScheduledPullRequestReview]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.updateScheduledThreadAction]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.updateScheduledPullRequestReview]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.startExtendedReview]: "turn_control",
  [FEDERATION_BACKEND_METHODS.startMessagingClaudeReview]: "turn_control",
  [FEDERATION_BACKEND_METHODS.createScheduledExtendedReview]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.updateScheduledExtendedReview]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.cancelScheduledThreadAction]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.sendScheduledThreadActionNow]: "scheduled_actions",
  [FEDERATION_BACKEND_METHODS.compactThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.rewindThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.previewThreadRewind]: "turn_control",
  [FEDERATION_BACKEND_METHODS.undoThreadRewind]: "turn_control",
  [FEDERATION_BACKEND_METHODS.listMcpConnections]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.readThreadMcpConnections]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.setThreadMcpConnections]: "turn_control",
  [FEDERATION_BACKEND_METHODS.describeThreadMcpConnections]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.readMcpApp]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.callMcpAppTool]: "turn_control",
  [FEDERATION_BACKEND_METHODS.listThreadMcpServers]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.reloadCodexMcpConfig]: "turn_control",
  [FEDERATION_BACKEND_METHODS.controlActiveTurn]: "turn_control",
  [FEDERATION_BACKEND_METHODS.resolveActiveTurn]: "turn_control",
  [FEDERATION_BACKEND_METHODS.interruptTurn]: "turn_control",
  [FEDERATION_BACKEND_METHODS.stopSubAgent]: "turn_control",
  [FEDERATION_BACKEND_METHODS.dismissFailedSubAgents]: "turn_control",
  [FEDERATION_BACKEND_METHODS.steerTurn]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setThreadExecutionMode]: "turn_control",
  [FEDERATION_BACKEND_METHODS.queueThreadExecutionMode]: "turn_control",
  [FEDERATION_BACKEND_METHODS.cancelThreadExecutionModeQueue]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setAcpSessionRuntimeOption]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setThreadAgent]: "turn_control",
  [FEDERATION_BACKEND_METHODS.readAgentMemory]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.writeAgentMemory]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setThreadTokenMiser]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setThreadJobMonitorCreation]: "thread_job_monitor_control",
  [FEDERATION_BACKEND_METHODS.setThreadModelSettings]: "turn_control",
  [FEDERATION_BACKEND_METHODS.checkThreadBranchDrift]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.updateThreadExpectedBranch]: "turn_control",
  [FEDERATION_BACKEND_METHODS.retainThreadBranchDrift]: "turn_control",
  // A branch switch rewrites the thread's expected branch, as
  // updateThreadExpectedBranch does. Commit & push writes and pushes the
  // owner's checkout: no stricter grant exists to give it, because
  // turn_control already lets a peer run an agent turn there that commits
  // and pushes, and it is the grant mergeThreadPullRequestV1 rides. The plan
  // and the drafted message exist only to feed that push, and the draft
  // spends the owner's helper model.
  [FEDERATION_BACKEND_METHODS.switchThreadBranch]: "turn_control",
  [FEDERATION_BACKEND_METHODS.readThreadCommitPushPlan]: "turn_control",
  [FEDERATION_BACKEND_METHODS.draftThreadCommitMessage]: "turn_control",
  [FEDERATION_BACKEND_METHODS.commitAndPushThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.submitServerRequest]: "pending_request_control",
  [FEDERATION_BACKEND_METHODS.approveGuardianDeniedAction]: "pending_request_control",
  [FEDERATION_BACKEND_METHODS.runCodexEnvironmentAction]: "environment_actions",
  [FEDERATION_BACKEND_METHODS.stopCodexEnvironmentAction]: "environment_actions",
  [FEDERATION_BACKEND_METHODS.listBackgroundTerminals]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.terminateBackgroundTerminal]: "turn_control",
  [FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment]: "environment_actions",
  [FEDERATION_BACKEND_METHODS.refreshThreadPullRequests]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.refreshDirectoryGitStatuses]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.refreshThreadGitWorkingState]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.ensureDirectoryLaunchpad]: "launchpad_metadata",
  [FEDERATION_BACKEND_METHODS.listRecentFileReferences]: "remote_window",
  [FEDERATION_BACKEND_METHODS.recordRecentFileReferences]: "remote_window",
  // Reviewer/composer model-settings history is read-only preference data at
  // the same sensitivity tier as the recent-file list it sits beside.
  [FEDERATION_BACKEND_METHODS.listModelSettingsRecents]: "remote_window",
  [FEDERATION_BACKEND_METHODS.recordModelSettingsRecent]: "remote_window",
  [FEDERATION_BACKEND_METHODS.attachDirectoryToThread]: "environment_actions",
  [FEDERATION_BACKEND_METHODS.detachDirectoryFromThread]: "environment_actions",
  [FEDERATION_BACKEND_METHODS.listWorktreeUnpublishedCommits]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.getWorktreeUnpublishedCommitDiff]: "thread_detail",
  [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad]: "environment_actions",
  [FEDERATION_BACKEND_METHODS.manageLaunchpadCreation]: "environment_actions",
  [FEDERATION_BACKEND_METHODS.handoffThreadWorkspace]: "turn_control",
  [FEDERATION_BACKEND_METHODS.handoffThreadWorkspaceToNewWorktree]: "turn_control",
  [FEDERATION_BACKEND_METHODS.recreateThreadWorktree]: "turn_control",
  [FEDERATION_BACKEND_METHODS.moveThreadToMainCheckout]: "turn_control",
  [FEDERATION_BACKEND_METHODS.readThreadWorktreeLock]: "thread_detail",
  // Unlocks and removes a worktree on the owner's disk: as strict as a handoff.
  [FEDERATION_BACKEND_METHODS.removeLockedThreadWorktrees]: "turn_control",
  [FEDERATION_BACKEND_METHODS.renameThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.applicationWorkspaceExists]: "remote_window",
  [FEDERATION_BACKEND_METHODS.readApplications]: "remote_window",
  [FEDERATION_BACKEND_METHODS.openApplication]: "remote_window",
  // Read-only peer messaging health for the remote window's MSG chip.
  // messaging_route stays reserved for messaging-originated remote control.
  [FEDERATION_BACKEND_METHODS.readMessagingPlatformStatuses]: "remote_window",
  // Unbinding ends a conversation's control of the owner's thread and posts
  // to the owner's chat. Archiving revokes the same bindings under
  // turn_control, so Unbind takes that grant, not the remote window's.
  [FEDERATION_BACKEND_METHODS.revokeThreadMessagingBindingV1]: "turn_control",
  [FEDERATION_BACKEND_METHODS.readPwrSnapConnectionStatus]: "pwrsnap_connection",
  // On-demand load readings (CPU load averages, available RAM, free
  // disk) are read-only health facts at the same sensitivity tier as
  // the browse-level grants, and the Star Map surface that polls them
  // already rides thread_navigation for its event class. A dedicated
  // capability would buy no isolation and cost every peer a handshake
  // re-advertisement.
  [FEDERATION_BACKEND_METHODS.getLoadStatus]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.trustCodexProject]: "environment_actions",
  // Celestial icon overrides are directed at the gateway (the assignment
  // coordinator). No dedicated capability exists for federation-level
  // cosmetic state; thread_navigation is the least-privileged grant every
  // browsing peer already holds.
  [FEDERATION_BACKEND_METHODS.setCelestialIcon]: "thread_navigation",
  // Short-name overrides go to the gateway for the same reason, under the
  // same least-privileged grant.
  [FEDERATION_BACKEND_METHODS.setFederationShortName]: "thread_navigation",
  // Intake creates a thread and starts its first turn on the owning
  // instance — the same trust the materialize-launchpad path carries.
  [FEDERATION_BACKEND_METHODS.starMapIntake]: "environment_actions",
  // Federated Factory projections are read-only summaries scoped by canonical repository key.
  [FEDERATION_BACKEND_METHODS.readFactoryPeerLocalItems]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.readFactoryPeerPrStates]: "thread_navigation",
  // Advancing a pre-PR step, opening a PR, or dispatching post-merge continuation runs turns and Git/GitHub actions on the owner.
  [FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep]: "turn_control",
  [FEDERATION_BACKEND_METHODS.openFactoryLocalPullRequest]: "turn_control",
  [FEDERATION_BACKEND_METHODS.controlFactoryThreadContinuation]: "turn_control",
  // Peer repo discovery and Autopilot/Refinery policy inspection are read-only navigation metadata.
  [FEDERATION_BACKEND_METHODS.listFactoryPeerProjects]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.readFactoryPeerPolicies]: "thread_navigation",
  // Toggling a peer's Semi-auto mode or syncing a Refinery host assignment authorizes automated turns/merges.
  [FEDERATION_BACKEND_METHODS.setFactoryPeerAutopilotMode]: "turn_control",
  [FEDERATION_BACKEND_METHODS.syncFactoryRefineryAssignment]: "turn_control",
  [FEDERATION_BACKEND_METHODS.readFactoryPeerStatus]: "thread_navigation",
  [FEDERATION_BACKEND_METHODS.dispatchFactoryPeerThread]: "turn_control",
  [FEDERATION_BACKEND_METHODS.configureFactoryPeer]: "turn_control",
};

// Explicit deny decisions are exhaustive over the owner contract. Adding a new
// owner method requires a security decision here, even though unknowns fail closed.
export const FEDERATION_BACKEND_CONTAINED_DECISIONS = {
  [FEDERATION_BACKEND_METHODS.getNavigationQueryPage]: "deny",
  [FEDERATION_BACKEND_METHODS.listRemoteProjectRoots]: "deny",
  [FEDERATION_BACKEND_METHODS.browseRemoteProjectFolders]: "deny",
  [FEDERATION_BACKEND_METHODS.registerRemoteProjectFolder]: "deny",
  [FEDERATION_BACKEND_METHODS.cloneRemoteProjectRepository]: "deny",
  [FEDERATION_BACKEND_METHODS.cancelRemoteProjectClone]: "deny",
  [FEDERATION_BACKEND_METHODS.removeNavigationDirectory]: "deny",
  [FEDERATION_BACKEND_METHODS.archiveNavigationDirectory]: "deny",
  [FEDERATION_BACKEND_METHODS.markNavigationDirectorySeen]: "deny",
  [FEDERATION_BACKEND_METHODS.releaseNavigationAttentionView]: "deny",
  [FEDERATION_BACKEND_METHODS.getNavigationLaunchpadConfig]: "deny",
  [FEDERATION_BACKEND_METHODS.getNavigationSelectedDetail]: "deny",
  [FEDERATION_BACKEND_METHODS.getNavigationThreadLinkDetail]: "deny",
  [FEDERATION_BACKEND_METHODS.getNavigationQueueProjection]: "deny",
  [FEDERATION_BACKEND_METHODS.getProjectPage]: "deny",
  [FEDERATION_BACKEND_METHODS.getNavigationDescendantPage]: "deny",
  [FEDERATION_BACKEND_METHODS.lookupArchivedThreads]: "deny",
  [FEDERATION_BACKEND_METHODS.getNavigationSnapshot]: "deny",
  [FEDERATION_BACKEND_METHODS.searchNavigationThreads]: "deny",
  [FEDERATION_BACKEND_METHODS.searchFederatedThreads]: "deny",
  [FEDERATION_BACKEND_METHODS.searchThreadContent]: "deny",
  [FEDERATION_BACKEND_METHODS.cancelThreadContentSearch]: "deny",
  [FEDERATION_BACKEND_METHODS.listThreads]: "deny",
  [FEDERATION_BACKEND_METHODS.resolveThread]: "deny",
  [FEDERATION_BACKEND_METHODS.resolveThreadAdmissionState]: "deny",
  [FEDERATION_BACKEND_METHODS.readThread]: "deny",
  [FEDERATION_BACKEND_METHODS.readTurnAssistantReply]: "deny",
  [FEDERATION_BACKEND_METHODS.readUsageActivity]: "deny",
  [FEDERATION_BACKEND_METHODS.readThreadFamilyPricing]: "deny",
  [FEDERATION_BACKEND_METHODS.analyzeUsageActivity]: "deny",
  [FEDERATION_BACKEND_METHODS.inspectTokenMiserOutput]: "deny",
  [FEDERATION_BACKEND_METHODS.analyzeThreadToolHistory]: "deny",
  [FEDERATION_BACKEND_METHODS.readTranscriptAudio]: "deny",
  [FEDERATION_BACKEND_METHODS.readTranscriptImage]: "deny",
  [FEDERATION_BACKEND_METHODS.renderTranscriptPdfCover]: "deny",
  [FEDERATION_BACKEND_METHODS.readTranscriptPdf]: "deny",
  [FEDERATION_BACKEND_METHODS.listSkills]: "deny",
  [FEDERATION_BACKEND_METHODS.supportsMessagingPdfTools]: "deny",
  [FEDERATION_BACKEND_METHODS.listBackends]: "deny",
  [FEDERATION_BACKEND_METHODS.markThreadSeen]: "deny",
  [FEDERATION_BACKEND_METHODS.continueThreadEnvironmentStartup]: "deny",
  [FEDERATION_BACKEND_METHODS.acknowledgeThreadEnvironmentFailure]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadReaction]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadLock]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadCheckoutHibernation]: "deny",
  [FEDERATION_BACKEND_METHODS.manageThreadMergeHolds]: "deny",
  [FEDERATION_BACKEND_METHODS.manageThreadDependencies]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadPin]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadSettledV1]: "deny",
  [FEDERATION_BACKEND_METHODS.settleDirectoryUnpinnedV1]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadSnoozeV1]: "deny",
  [FEDERATION_BACKEND_METHODS.undoThreadPlacementV1]: "deny",
  [FEDERATION_BACKEND_METHODS.reorderThreadPins]: "deny",
  [FEDERATION_BACKEND_METHODS.setDirectoryPin]: "deny",
  [FEDERATION_BACKEND_METHODS.reorderDirectoryPins]: "deny",
  [FEDERATION_BACKEND_METHODS.mountRemoteChild]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadParent]: "deny",
  [FEDERATION_BACKEND_METHODS.mutateThreadParentV1]: "deny",
  [FEDERATION_BACKEND_METHODS.updateSubthreadOrder]: "deny",
  [FEDERATION_BACKEND_METHODS.setSubthreadsCollapsed]: "deny",
  [FEDERATION_BACKEND_METHODS.readForge]: "deny",
  [FEDERATION_BACKEND_METHODS.detachThreadPullRequest]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadPrAutoDispatch]: "deny",
  [FEDERATION_BACKEND_METHODS.cancelThreadPrAutoDispatch]: "deny",
  [FEDERATION_BACKEND_METHODS.sendThreadPrAutoDispatchNow]: "deny",
  [FEDERATION_BACKEND_METHODS.manageThreadPrWatchesV1]: "deny",
  [FEDERATION_BACKEND_METHODS.readThreadPullRequestMergeV1]: "deny",
  [FEDERATION_BACKEND_METHODS.mergeThreadPullRequestV1]: "deny",
  [FEDERATION_BACKEND_METHODS.setProjectForgeAutomation]: "deny",
  [FEDERATION_BACKEND_METHODS.listProjectHeldWakeups]: "deny",
  [FEDERATION_BACKEND_METHODS.resolveProjectHeldWakeups]: "deny",
  [FEDERATION_BACKEND_METHODS.archiveThread]: "deny",
  [FEDERATION_BACKEND_METHODS.restoreThread]: "deny",
  [FEDERATION_BACKEND_METHODS.undoArchiveThreadV1]: "deny",
  [FEDERATION_BACKEND_METHODS.startThread]: "deny",
  [FEDERATION_BACKEND_METHODS.forkThread]: "deny",
  [FEDERATION_BACKEND_METHODS.startTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.submitTurnRequest]: "deny",
  [FEDERATION_BACKEND_METHODS.getTurnRequest]: "deny",
  [FEDERATION_BACKEND_METHODS.submitSteerRequest]: "deny",
  [FEDERATION_BACKEND_METHODS.getSteerRequest]: "deny",
  [FEDERATION_BACKEND_METHODS.replaceQueuedMessage]: "deny",
  [FEDERATION_BACKEND_METHODS.readQueuedTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.cancelQueuedTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.releaseQueuedTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.controlThreadTurnRecovery]: "deny",
  [FEDERATION_BACKEND_METHODS.moveQueuedTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.setQueuedTurnPaused]: "deny",
  [FEDERATION_BACKEND_METHODS.startReview]: "deny",
  [FEDERATION_BACKEND_METHODS.startPullRequestReview]: "deny",
  [FEDERATION_BACKEND_METHODS.listScheduledThreadActions]: "deny",
  [FEDERATION_BACKEND_METHODS.createScheduledThreadAction]: "deny",
  [FEDERATION_BACKEND_METHODS.createMessagingReviewTodo]: "deny",
  [FEDERATION_BACKEND_METHODS.createScheduledPullRequestReview]: "deny",
  [FEDERATION_BACKEND_METHODS.updateScheduledThreadAction]: "deny",
  [FEDERATION_BACKEND_METHODS.updateScheduledPullRequestReview]: "deny",
  [FEDERATION_BACKEND_METHODS.startExtendedReview]: "deny",
  [FEDERATION_BACKEND_METHODS.startMessagingClaudeReview]: "deny",
  [FEDERATION_BACKEND_METHODS.createScheduledExtendedReview]: "deny",
  [FEDERATION_BACKEND_METHODS.updateScheduledExtendedReview]: "deny",
  [FEDERATION_BACKEND_METHODS.cancelScheduledThreadAction]: "deny",
  [FEDERATION_BACKEND_METHODS.sendScheduledThreadActionNow]: "deny",
  [FEDERATION_BACKEND_METHODS.compactThread]: "deny",
  [FEDERATION_BACKEND_METHODS.rewindThread]: "deny",
  [FEDERATION_BACKEND_METHODS.previewThreadRewind]: "deny",
  [FEDERATION_BACKEND_METHODS.undoThreadRewind]: "deny",
  [FEDERATION_BACKEND_METHODS.listMcpConnections]: "deny",
  [FEDERATION_BACKEND_METHODS.readThreadMcpConnections]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadMcpConnections]: "deny",
  [FEDERATION_BACKEND_METHODS.describeThreadMcpConnections]: "deny",
  [FEDERATION_BACKEND_METHODS.readMcpApp]: "deny",
  [FEDERATION_BACKEND_METHODS.callMcpAppTool]: "deny",
  [FEDERATION_BACKEND_METHODS.listThreadMcpServers]: "deny",
  [FEDERATION_BACKEND_METHODS.reloadCodexMcpConfig]: "deny",
  [FEDERATION_BACKEND_METHODS.controlActiveTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.resolveActiveTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.interruptTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.stopSubAgent]: "deny",
  [FEDERATION_BACKEND_METHODS.dismissFailedSubAgents]: "deny",
  [FEDERATION_BACKEND_METHODS.steerTurn]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadExecutionMode]: "deny",
  [FEDERATION_BACKEND_METHODS.queueThreadExecutionMode]: "deny",
  [FEDERATION_BACKEND_METHODS.cancelThreadExecutionModeQueue]: "deny",
  [FEDERATION_BACKEND_METHODS.setAcpSessionRuntimeOption]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadAgent]: "deny",
  [FEDERATION_BACKEND_METHODS.readAgentMemory]: "deny",
  [FEDERATION_BACKEND_METHODS.writeAgentMemory]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadTokenMiser]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadJobMonitorCreation]: "deny",
  [FEDERATION_BACKEND_METHODS.setThreadModelSettings]: "deny",
  [FEDERATION_BACKEND_METHODS.checkThreadBranchDrift]: "deny",
  [FEDERATION_BACKEND_METHODS.updateThreadExpectedBranch]: "deny",
  [FEDERATION_BACKEND_METHODS.retainThreadBranchDrift]: "deny",
  [FEDERATION_BACKEND_METHODS.switchThreadBranch]: "deny",
  [FEDERATION_BACKEND_METHODS.readThreadCommitPushPlan]: "deny",
  [FEDERATION_BACKEND_METHODS.draftThreadCommitMessage]: "deny",
  [FEDERATION_BACKEND_METHODS.commitAndPushThread]: "deny",
  [FEDERATION_BACKEND_METHODS.submitServerRequest]: "deny",
  [FEDERATION_BACKEND_METHODS.approveGuardianDeniedAction]: "deny",
  [FEDERATION_BACKEND_METHODS.runCodexEnvironmentAction]: "deny",
  [FEDERATION_BACKEND_METHODS.stopCodexEnvironmentAction]: "deny",
  [FEDERATION_BACKEND_METHODS.listBackgroundTerminals]: "deny",
  [FEDERATION_BACKEND_METHODS.terminateBackgroundTerminal]: "deny",
  [FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment]: "deny",
  [FEDERATION_BACKEND_METHODS.refreshThreadPullRequests]: "deny",
  [FEDERATION_BACKEND_METHODS.refreshDirectoryGitStatuses]: "deny",
  [FEDERATION_BACKEND_METHODS.refreshThreadGitWorkingState]: "deny",
  [FEDERATION_BACKEND_METHODS.ensureDirectoryLaunchpad]: "deny",
  [FEDERATION_BACKEND_METHODS.listRecentFileReferences]: "deny",
  [FEDERATION_BACKEND_METHODS.recordRecentFileReferences]: "deny",
  [FEDERATION_BACKEND_METHODS.listModelSettingsRecents]: "deny",
  [FEDERATION_BACKEND_METHODS.recordModelSettingsRecent]: "deny",
  [FEDERATION_BACKEND_METHODS.attachDirectoryToThread]: "deny",
  [FEDERATION_BACKEND_METHODS.detachDirectoryFromThread]: "deny",
  [FEDERATION_BACKEND_METHODS.listWorktreeUnpublishedCommits]: "deny",
  [FEDERATION_BACKEND_METHODS.getWorktreeUnpublishedCommitDiff]: "deny",
  [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad]: "deny",
  [FEDERATION_BACKEND_METHODS.manageLaunchpadCreation]: "deny",
  [FEDERATION_BACKEND_METHODS.handoffThreadWorkspace]: "deny",
  [FEDERATION_BACKEND_METHODS.handoffThreadWorkspaceToNewWorktree]: "deny",
  [FEDERATION_BACKEND_METHODS.recreateThreadWorktree]: "deny",
  [FEDERATION_BACKEND_METHODS.moveThreadToMainCheckout]: "deny",
  [FEDERATION_BACKEND_METHODS.readThreadWorktreeLock]: "deny",
  [FEDERATION_BACKEND_METHODS.removeLockedThreadWorktrees]: "deny",
  [FEDERATION_BACKEND_METHODS.renameThread]: "deny",
  [FEDERATION_BACKEND_METHODS.applicationWorkspaceExists]: "deny",
  [FEDERATION_BACKEND_METHODS.readApplications]: "deny",
  [FEDERATION_BACKEND_METHODS.openApplication]: "deny",
  [FEDERATION_BACKEND_METHODS.readMessagingPlatformStatuses]: "deny",
  [FEDERATION_BACKEND_METHODS.revokeThreadMessagingBindingV1]: "deny",
  [FEDERATION_BACKEND_METHODS.readPwrSnapConnectionStatus]: "deny",
  [FEDERATION_BACKEND_METHODS.getLoadStatus]: "deny",
  [FEDERATION_BACKEND_METHODS.trustCodexProject]: "deny",
  [FEDERATION_BACKEND_METHODS.setCelestialIcon]: "deny",
  [FEDERATION_BACKEND_METHODS.setFederationShortName]: "deny",
  [FEDERATION_BACKEND_METHODS.starMapIntake]: "deny",
  [FEDERATION_BACKEND_METHODS.readFactoryPeerLocalItems]: "deny",
  [FEDERATION_BACKEND_METHODS.readFactoryPeerPrStates]: "deny",
  [FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep]: "deny",
  [FEDERATION_BACKEND_METHODS.openFactoryLocalPullRequest]: "deny",
  [FEDERATION_BACKEND_METHODS.controlFactoryThreadContinuation]: "deny",
  [FEDERATION_BACKEND_METHODS.listFactoryPeerProjects]: "deny",
  [FEDERATION_BACKEND_METHODS.readFactoryPeerPolicies]: "deny",
  [FEDERATION_BACKEND_METHODS.setFactoryPeerAutopilotMode]: "deny",
  [FEDERATION_BACKEND_METHODS.syncFactoryRefineryAssignment]: "deny",
  [FEDERATION_BACKEND_METHODS.readFactoryPeerStatus]: "deny",
  [FEDERATION_BACKEND_METHODS.dispatchFactoryPeerThread]: "deny",
  [FEDERATION_BACKEND_METHODS.configureFactoryPeer]: "deny",
} satisfies Record<(typeof FEDERATION_BACKEND_METHODS)[keyof typeof FEDERATION_BACKEND_METHODS], "deny" | "allow">;

export const FEDERATION_PEER_ROLE_METHOD = "federation.peerRole.v1";
/**
 * A peer tells a directly connected member the role it now assigns that
 * member, as `{ role }`, whenever its operator changes it (setPeerRole).
 * Peers with `peer_roles_v1` send it; a member that does not handle it
 * ignores it.
 */
export const FEDERATION_PEER_ROLE_CHANGED_METHOD = "federation.peerRole.changed.v1";
/**
 * A member tells a peer the containment its own operator set, as `{ role }`.
 * The peer records a `contained` declaration as the role it assigns, and
 * never relaxes a role because a member asked: only the peer's operator can.
 * The reply is the role the peer now assigns.
 */
export const FEDERATION_MEMBER_ROLE_DECLARE_METHOD = "federation.memberRole.declare.v1";
/**
 * A gateway asks a directly connected peer to verify reachability of the
 * gateway's own configured route URLs using an armed `X-PwrAgent-Security-Probe`
 * challenge. The peer strictly constrains target origins to its known gateway
 * endpoints (never loopback or arbitrary hosts) and returns only the status and
 * echoed `X-PwrAgent-Probe-Proof` header so the gateway can verify off-host
 * reachability cryptographically.
 */
export const FEDERATION_PROBE_ROUTE_METHOD = "federation.probeRoute.v1";

// Replies and subscription events are envelopes, not new owner requests.
export function containedFederationMethodAllowed(method: string): boolean {
  return method === "messaging.destination" || method === "messaging.destination.v2"
    || method === "messaging.originals.v1"
    || method === FEDERATION_PEER_ROLE_METHOD || method === FEDERATION_MEMBER_ROLE_DECLARE_METHOD;
}

export const CONTAINED_OUTPOST_MESSAGING_OPERATIONS = [
  "get_current_location", "get_current_messaging_surface", "send_private_response",
  "rename_current_messaging_conversation", "send_messaging_file", "inspect_messaging_pdfs",
  "search_messaging_pdf_text", "render_messaging_pdf_pages",
  // Original-file operations remain bound to this peer's source binding.
  "list_messaging_attachments", "export_messaging_attachment",
] as const;

export function containedFederationNotificationAllowed(method: string): boolean {
  return ["backend.event", "backend.eventStream", "backend.environmentSetupProgress",
    "pty.output", "pty.state", "pty.exit", "pty.error", "federation/shutdown",
    // It reports only how the sender treats the receiver, so a contained
    // instance's operator can still change a peer's role, and a contained
    // gateway can still tell its member.
    FEDERATION_PEER_ROLE_CHANGED_METHOD].includes(method);
}

/**
 * Which review route family a request travels on. Each family exists so an
 * owner that predates its targets fails closed (method_not_found) instead of
 * running them as an older target: a pull request as a generic review, or a
 * combined review as one pull request.
 */
export function federationReviewRoute(review: {
  target: { type: string };
  runMode?: string;
}): "review" | "pullRequest" | "extended" {
  if (review.runMode === "claude-code-review"
    || review.target.type === "pullRequests"
    || review.target.type === "branch"
    || review.target.type === "path") {
    return "extended";
  }
  return review.target.type === "pullRequest" ? "pullRequest" : "review";
}
