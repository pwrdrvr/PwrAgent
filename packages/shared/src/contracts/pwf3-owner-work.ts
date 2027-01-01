import { REVIEW_STEP_BYTES } from "./review-continuation";
import {
  array, bool, bytes, enumeration as one, literal as lit, optional as opt, pair,
  SchemaError, struct as row, tagged, text, union, type Schema,
} from "./pwf3-schema";
import { decimal, nil, providerValue } from "./pwf3-history-entry";
import { backend } from "./pwf3-navigation-fields";
import { inboxLimits } from "../action-inbox";

// Desktop owner controls. Keys are positional and each operation has its
// own closed request and reply, including the different empty results.
const token = bytes(32, 16);
const valueText = text(262144);

// Only provider-defined approval parameters have variable fields. Promise
// callbacks never cross the link.
const approvalParams: Schema<{ threadId: string; requestId: string; [key: string]: unknown }> = {
  describe: providerValue.describe,
  parse(input, mode, path) {
    const { value, wire } = providerValue.parse(input, mode, path);
    if (!value || typeof value !== "object" || !("threadId" in value) || typeof value.threadId !== "string"
      || !("requestId" in value) || typeof value.requestId !== "string") throw new SchemaError("type", path, "approval");
    return { value: { ...value, threadId: value.threadId, requestId: value.requestId }, wire };
  },
};

function keyed<T>(item: Schema<T>): Schema<Record<string, T>> {
  const entries = array(pair(text(4096, 1), item), 4096);
  return {
    describe: () => entries.describe(),
    parse(input, mode, path) {
      if (mode === "encode" && (!input || typeof input !== "object" || Array.isArray(input))) {
        throw new SchemaError("type", path, "dictionary");
      }
      const { value, wire } = entries.parse(mode === "encode" ? Object.keys(Object(input)).sort()
        .map(key => [key, Reflect.get(Object(input), key)]) : input, mode, path);
      if (value.some(([key], i) => i && key <= value[i - 1]![0])) throw new SchemaError("canonical", path, "ordered keys");
      return { value: Object.fromEntries(value), wire };
    },
  };
}

const listThreadTodosRequest = row({
  status: opt(one("open", "dismissed", "all", "done")),
  backend: opt(backend),
  threadId: opt(valueText),
  includeConnectedPeers: opt(bool),
});
const todoUnavailableInstance = row({ instanceId: valueText, label: valueText, reason: one("disconnected", "unsupported") });
const federationRemoteTarget = row({ instanceId: valueText, scope: lit("remote") });
const todoBusyThread = row({ federationTarget: federationRemoteTarget, backend, threadId: valueText });
const threadTodoModelSettings = row({ backend, model: opt(valueText), reasoningEffort: opt(valueText) });
const threadTodoDispatchDefaultsThreadSpeed = row({ serviceTier: opt(valueText), fastMode: opt(bool) });
const threadTodoParentThread = row({ backend, threadId: valueText, instanceId: opt(valueText) });
const threadTodoDispatchDefaults = row({
  startThroughViewer: opt(lit(true)),
  thread: threadTodoModelSettings,
  lastDispatch: opt(threadTodoModelSettings),
  threadSpeed: opt(threadTodoDispatchDefaultsThreadSpeed),
  threadExecutionMode: opt(one("default", "auto", "full-access")),
  threadParent: opt(threadTodoParentThread),
});
const threadTodoCiApproval = row({
  url: valueText,
  repository: valueText,
  runId: decimal,
  environments: array(valueText, 4096),
  environmentIds: opt(array(decimal, 4096)),
  attempt: opt(decimal),
  ref: opt(valueText),
  headSha: opt(valueText),
});
const threadTodoItem = row({ id: valueText, text: valueText, checked: bool, prerequisite: opt(lit(true)) });
const threadTodoActionStartReview = row({ type: lit("start_review"), pullRequest: opt(valueText) });
const threadTodoMessageTarget = row({
  backend,
  threadId: valueText,
  instanceId: opt(valueText),
  title: opt(valueText),
  instanceLabel: opt(valueText),
});
const threadTodoActionSendMessage = row({ type: lit("send_message"), prompt: valueText, target: threadTodoMessageTarget });
const threadTodoActionMergePullRequest = row({
  type: lit("merge_pull_request"),
  pullRequest: valueText,
  expectedHeadSha: opt(valueText),
  commitTitle: opt(valueText),
  commitMessage: opt(valueText),
});
const threadTodoActionMarkDependencyDone = row({ type: lit("mark_dependency_done"), dependencyId: valueText, conditionIndex: decimal });
const threadTodoActionAddForgeHandsOffRule = row({ type: lit("add_forge_hands_off_rule"), repository: valueText, label: opt(valueText) });
const threadTodoNativeAccessMode = row({ backend, id: valueText });
const directorTodoDestination = row({ instanceId: valueText, instanceLabel: valueText, isLocal: bool });
const threadDependencyCiRun = row({
  url: valueText,
  on: opt(array(one("finished", "approval_gate", "job_failed"), 4096)),
  environments: opt(array(valueText, 4096)),
});
const resolvedInitialThreadDependencyCondition = row({
  backend,
  threadId: valueText,
  when: one("turn_completed", "pr_attached", "ci_passed", "pr_merged", "pr_terminal", "merge_build", "marked_done", "ci_run"),
  turnId: opt(valueText),
  prUrl: opt(valueText),
  headSha: opt(valueText),
  title: opt(valueText),
  subject: opt(valueText),
  target: opt(federationRemoteTarget),
  ciRun: opt(threadDependencyCiRun),
});
const resolvedInitialThreadContinueAfter = row({
  handoff: opt(bool),
  mode: opt(one("all", "any")),
  onFailure: opt(one("notify", "wait")),
  continuation: valueText,
  deliver: opt(one("agent", "operator")),
  steps: opt(array(valueText, 4096)),
  holdMerge: opt(bool),
  wakeOn: opt(lit("failure")),
  coalesceWindowMs: opt(decimal),
  conditions: array(resolvedInitialThreadDependencyCondition, 4096),
});
const threadTodoActionStartThread = row({
  type: lit("start_thread"),
  prompt: valueText,
  title: opt(valueText),
  backend: opt(backend),
  model: opt(valueText),
  reasoningEffort: opt(valueText),
  executionMode: opt(one("default", "auto", "full-access")),
  nativeAccessMode: opt(threadTodoNativeAccessMode),
  directorDestination: opt(directorTodoDestination),
  workMode: opt(one("local", "worktree")),
  placement: opt(one("sibling", "sub_thread", "top_level")),
  continueAfter: opt(resolvedInitialThreadContinueAfter),
});
const threadTodoAction = union(
  threadTodoActionStartReview,
  threadTodoActionSendMessage,
  threadTodoActionMergePullRequest,
  threadTodoActionMarkDependencyDone,
  threadTodoActionAddForgeHandsOffRule,
  threadTodoActionStartThread,
);
const repositoryKeys: Schema<readonly string[]> = array(valueText, 4096);
const threadTodoProject = row({
  key: valueText,
  label: valueText,
  path: valueText,
  repositoryKey: opt(valueText),
  repositoryKeys: opt(repositoryKeys),
});
const threadTodoStartedThread = row({
  backend,
  threadId: valueText,
  instanceId: opt(valueText),
  instanceLabel: opt(valueText),
  setupFailure: opt(valueText),
});
const threadTodo = row({
  id: valueText,
  ownerKind: opt(lit("project")),
  reviewId: opt(valueText),
  federationTarget: opt(federationRemoteTarget),
  mergeMethod: opt(one("squash", "rebase", "merge")),
  dispatchDefaults: opt(threadTodoDispatchDefaults),
  backend,
  threadId: valueText,
  threadTitle: opt(valueText),
  key: opt(valueText),
  dependencyId: opt(valueText),
  ciApprovals: opt(array(threadTodoCiApproval, 4096)),
  kind: one("merge", "reminder", "review", "handoff"),
  status: one("open", "dismissed", "done"),
  title: valueText,
  detail: opt(valueText),
  items: opt(array(threadTodoItem, 4096)),
  action: opt(threadTodoAction),
  cwd: opt(valueText),
  sourceProject: opt(threadTodoProject),
  targetProject: opt(threadTodoProject),
  result: opt(valueText),
  startedThread: opt(threadTodoStartedThread),
  error: opt(valueText),
  createdAt: decimal,
  updatedAt: decimal,
  resolvedAt: opt(decimal),
});
const threadTodoMergeMethodPreferences = row({ defaultMethod: one("squash", "rebase", "merge"), byProject: keyed(one("squash", "rebase", "merge")) });
const listThreadTodosResponse = row({
  errors: opt(array(valueText, 4096)),
  unavailableInstances: opt(array(todoUnavailableInstance, 4096)),
  busyThreads: opt(array(todoBusyThread, 4096)),
  todos: array(threadTodo, 4096),
  mergeMethods: opt(threadTodoMergeMethodPreferences),
});
const listThreadReviewsRequest = row({
  backend: opt(backend),
  threadId: opt(valueText),
  status: opt(one("open", "handled", "dismissed", "all")),
});
const appServerReviewPullRequest = row({
  provider: valueText,
  org: valueText,
  repo: valueText,
  number: decimal,
  url: valueText,
  title: opt(valueText),
  headRefName: opt(valueText),
  baseRefName: opt(valueText),
});
const appServerReviewPullRequestSnapshot = row({
  pullRequest: appServerReviewPullRequest,
  baseCommit: valueText,
  headCommit: valueText,
  mergeBaseCommit: valueText,
  capturedAt: decimal,
  changedPaths: opt(array(valueText, 4096)),
});
const appServerReviewContextPullRequest = union(nil, appServerReviewPullRequest);
const appServerReviewContext = row({
  workspacePath: valueText,
  projectLabel: opt(valueText),
  repositoryPath: opt(valueText),
  gitBranch: opt(valueText),
  baseBranch: opt(valueText),
  headCommit: opt(valueText),
  reviewedTree: opt(valueText),
  baseCommit: opt(valueText),
  pullRequestSnapshot: opt(appServerReviewPullRequestSnapshot),
  pullRequest: opt(appServerReviewContextPullRequest),
  pullRequests: opt(array(appServerReviewPullRequest, 4096)),
  pullRequestSnapshots: opt(array(appServerReviewPullRequestSnapshot, 4096)),
});
const appServerReviewCouldNotRun = row({
  reason: one("access_denied", "sandbox", "missing_context", "other", "no_verdict"),
  explanation: valueText,
});
const threadReviewItemCodeLocationLine_range = row({ start: decimal, end: decimal });
const threadReviewItemCodeLocation = row({ absolute_file_path: valueText, line_range: threadReviewItemCodeLocationLine_range });
const threadReviewResolutionTodo = row({ id: valueText, title: valueText });
const threadReviewResolution = row({
  note: valueText,
  url: opt(valueText),
  todo: opt(threadReviewResolutionTodo),
  actor: one("agent", "user", "system"),
  at: decimal,
});
const threadReviewItem = row({
  id: valueText,
  title: valueText,
  body: opt(valueText),
  priority: opt(decimal),
  category: opt(valueText),
  codeLocation: opt(threadReviewItemCodeLocation),
  sourceIndex: opt(decimal),
  status: one("open", "addressed", "declined", "deferred"),
  createdAt: decimal,
  updatedAt: decimal,
  resolution: opt(threadReviewResolution),
});
const threadReview = row({
  backend,
  threadId: valueText,
  federationTarget: opt(federationRemoteTarget),
  id: valueText,
  origin: opt(one("automatic", "explicit")),
  sourceKey: valueText,
  sourceUrl: opt(valueText),
  title: valueText,
  summary: opt(valueText),
  context: opt(appServerReviewContext),
  couldNotRun: opt(appServerReviewCouldNotRun),
  status: one("open", "handled", "dismissed"),
  items: array(threadReviewItem, 4096),
  createdAt: decimal,
  updatedAt: decimal,
  resolution: opt(threadReviewResolution),
  fixedThroughCommit: opt(valueText),
  fixedThroughAt: opt(decimal),
});
const listReviewsResult = row({ reviews: array(threadReview, 4096) });
const threadTodoFeedSnapshot = row({
  epoch: valueText,
  revision: decimal,
  todos: array(threadTodo, 4096),
  mergeMethods: opt(threadTodoMergeMethodPreferences),
  errors: opt(array(valueText, 4096)),
  unavailableInstances: opt(array(todoUnavailableInstance, 4096)),
});
const listThreadTodoProjectsRequest = row({});
const listThreadTodoProjectsResponse = row({ projects: array(threadTodoProject, 4096) });
const listThreadTodoDispatchEnvironmentsRequestProject = row({
  key: valueText,
  label: valueText,
  path: valueText,
  repositoryKey: opt(valueText),
  repositoryKeys: opt(repositoryKeys),
});
const listThreadTodoDispatchEnvironmentsRequest = row({
  id: opt(valueText),
  projectKey: opt(valueText),
  project: opt(listThreadTodoDispatchEnvironmentsRequestProject),
  repositoryOnly: opt(bool),
});
const threadTodoDispatchEnvironment = row({ id: valueText, name: valueText });
const listThreadTodoDispatchEnvironmentsResponse = row({
  projectFound: bool,
  projectLabel: opt(valueText),
  environments: array(threadTodoDispatchEnvironment, 4096),
  defaultEnvironmentId: opt(valueText),
  defaultSource: one("project", "thread", "none"),
  repositoryKey: opt(valueText),
  repositoryKeys: opt(repositoryKeys),
});
const threadReviewIdentity = row({ backend, threadId: valueText });
const reviewAutoFixRunQueued = row({ phase: lit("queued"), at: decimal, hold: opt(valueText) });
const reviewAutoFixRunRunning = row({ phase: lit("running"), at: decimal });
const reviewAutoFixRunFinished = row({ phase: lit("finished"), at: decimal });
const reviewAutoFixRunFailed = row({ phase: lit("failed"), at: decimal, reason: valueText });
const reviewAutoFixRun = union(reviewAutoFixRunQueued, reviewAutoFixRunRunning, reviewAutoFixRunFinished, reviewAutoFixRunFailed);
const autoFixFields = { armedTurnIds: array(valueText, 4096), runs: keyed(reviewAutoFixRun) };
const previousAutoFixStatus = row(autoFixFields);
const reviewAutoFixStatus = row({ ...autoFixFields, nextSteps: opt(keyed(valueText)) });

export const todoCardsRequest = tagged("kind", 1, [
  ["listTodos", row({ kind: lit("listTodos"), value: listThreadTodosRequest, cursor: opt(token) })],
  ["listReviews", row({ kind: lit("listReviews"), value: listThreadReviewsRequest, cursor: opt(token) })],
  ["snapshotFeed", row({ kind: lit("snapshotFeed"), value: row({}), cursor: opt(token) })],
  ["listProjects", row({ kind: lit("listProjects"), value: listThreadTodoProjectsRequest })],
  ["listDispatchEnvironments", row({ kind: lit("listDispatchEnvironments"), value: listThreadTodoDispatchEnvironmentsRequest })],
  ["readReviewAutoFix", row({ kind: lit("readReviewAutoFix"), value: threadReviewIdentity, nextSteps: opt(lit(true)) })],
]);
const todoCardsResult = (status: typeof reviewAutoFixStatus) => tagged("kind", 1, [
  ["listTodos", row({ kind: lit("listTodos"), value: listThreadTodosResponse, cursor: opt(token) })],
  ["listReviews", row({ kind: lit("listReviews"), value: listReviewsResult, cursor: opt(token) })],
  ["snapshotFeed", row({ kind: lit("snapshotFeed"), value: threadTodoFeedSnapshot, cursor: opt(token) })],
  ["listProjects", row({ kind: lit("listProjects"), value: listThreadTodoProjectsResponse })],
  ["listDispatchEnvironments", row({ kind: lit("listDispatchEnvironments"), value: listThreadTodoDispatchEnvironmentsResponse })],
  ["readReviewAutoFix", row({ kind: lit("readReviewAutoFix"), value: row({ status }) })],
]);
export const previousTodoCardsReply = todoCardsResult(previousAutoFixStatus);
export const todoCardsReply = todoCardsResult(reviewAutoFixStatus);
const operatorRequestThread = row({ backend, threadId: valueText });
const federationOperatorQueueRead = row({
  refreshOwners: opt(array(valueText, 4096)),
  backend: opt(backend),
  threadId: opt(valueText),
  additionalThreads: opt(array(operatorRequestThread, 4096)),
});
const codexAsyncQuestionOptions = union(nil, array(valueText, 4096));
const codexAsyncQuestion = row({ title: valueText, options: codexAsyncQuestionOptions });
const operatorAsyncQuestion = row({
  federationTarget: opt(federationRemoteTarget),
  backend,
  threadTitle: opt(valueText),
  threadId: valueText,
  messageId: valueText,
  questions: array(codexAsyncQuestion, 4096),
  createdAt: decimal,
});
const listResult = row({
  serverRequests: array(row({}), 0),
  refreshedOwners: opt(array(valueText, 4096)),
  errors: opt(array(valueText, 4096)),
  unavailableInstances: opt(array(todoUnavailableInstance, 4096)),
  questions: array(operatorAsyncQuestion, 4096),
  seenKeys: array(valueText, 4096),
});
const appServerPendingRequestNotification = row({ method: valueText, params: approvalParams });
const operatorServerRequest = row({
  federationTarget: opt(federationRemoteTarget),
  backend,
  threadTitle: opt(valueText),
  notification: appServerPendingRequestNotification,
  createdAt: decimal,
});
const operatorQuestionThreadRequest = row({ backend, threadId: valueText });

export const operatorQueueRequest = tagged("kind", 1, [
  ["list", row({ kind: lit("list"), value: federationOperatorQueueRead })],
  ["listPending", row({ kind: lit("listPending"), value: federationOperatorQueueRead })],
  ["listDismissed", row({ kind: lit("listDismissed"), value: operatorQuestionThreadRequest })],
]);
export const operatorQueueReply = tagged("kind", 1, [
  ["list", row({ kind: lit("list"), value: listResult })],
  ["listPending", row({ kind: lit("listPending"), value: array(operatorServerRequest, 4096) })],
  ["listDismissed", row({ kind: lit("listDismissed"), value: array(valueText, 4096) })],
]);
const researchSnapshotRequest = row({ backend, threadId: valueText, runId: opt(valueText) });
const researchThread = row({ backend, threadId: valueText });
const researchHarnessPhase = row({
  mode: one("execute", "import"),
  state: one("running", "stopping", "stopped", "pending", "imported", "unknown", "ended", "reconciling"),
  source: opt(one("swarm", "discovery")),
});
const researchRunSummary = row({
  status: one("running", "stopping", "stopped", "deadline", "completed", "interrupted", "exhausted"),
  objective: valueText,
  turnMinutes: opt(decimal),
  totalWorkerMinutes: opt(decimal),
  workspaceMode: one("none", "new_worktree"),
  id: valueText,
  revision: decimal,
  coordinator: researchThread,
  ownerId: valueText,
  ownerPid: decimal,
  ownerStartedAt: opt(decimal),
  createdAt: decimal,
  deadlineAt: opt(decimal),
  reason: opt(valueText),
  workerLimit: decimal,
  activeWorkers: decimal,
  unreviewed: decimal,
  accepted: decimal,
  harness: opt(researchHarnessPhase),
});
const researchPendingRequest = row({
  federationTarget: opt(federationRemoteTarget),
  objective: valueText,
  minutes: opt(decimal),
  turnMinutes: opt(decimal),
  totalWorkerMinutes: opt(decimal),
  workspaceMode: one("none", "new_worktree"),
  workers: decimal,
  preparedAt: decimal,
  expiresAt: decimal,
});
const researchSnapshot = row({
  runs: array(researchRunSummary, 4096),
  writableRunIds: array(valueText, 4096),
  pending: opt(researchPendingRequest),
});
const researchChangesCursor = row({ version: decimal, id: valueText });
const researchChangesRequest = row({
  backend,
  threadId: valueText,
  runId: valueText,
  sinceRevision: opt(decimal),
  after: opt(researchChangesCursor),
});
const researchDiscoverySnapshotProblemsItem = row({ id: valueText, state: valueText, nodes: decimal, rounds: decimal, solved: bool, stop: opt(valueText) });
const researchDiscoverySnapshotTreeNodesItemParent = union(nil, decimal);
const researchDiscoverySnapshotTreeNodesItemSourceVerified = union(nil, lit(false), lit(true));
const researchDiscoverySnapshotTreeNodesItem = row({
  id: decimal,
  parent: researchDiscoverySnapshotTreeNodesItemParent,
  round: decimal,
  score: decimal,
  sourceVerified: researchDiscoverySnapshotTreeNodesItemSourceVerified,
  excerpt: valueText,
  elapsedMs: decimal,
});
const researchDiscoverySnapshotTree = row({
  problem: valueText,
  state: valueText,
  truncated: bool,
  nodes: array(researchDiscoverySnapshotTreeNodesItem, 4096),
});
const researchDiscoverySnapshot = row({
  observedAt: decimal,
  state: valueText,
  finished: decimal,
  solved: decimal,
  tokensIn: decimal,
  tokensOut: decimal,
  usd: opt(decimal),
  problems: array(researchDiscoverySnapshotProblemsItem, 4096),
  tree: opt(researchDiscoverySnapshotTree),
});
const researchHarnessState = row({
  version: lit(1),
  mode: one("execute", "import"),
  project: valueText,
  session: valueText,
  swarm: valueText,
  workspace: valueText,
  upstreamRevision: valueText,
  state: one("running", "stopping", "stopped", "pending", "imported", "unknown", "ended", "reconciling"),
  cursor: decimal,
  sourceKey: opt(valueText),
  observedAt: opt(decimal),
  unresolved: opt(lit("cancel")),
  members: array(valueText, 4096),
  cancelSupported: bool,
  model: opt(valueText),
  endpointOrigin: opt(valueText),
  calls: opt(decimal),
  note: valueText,
  source: opt(one("swarm", "discovery")),
  problem: opt(valueText),
  discovery: opt(researchDiscoverySnapshot),
});
const researchRunState = row({
  status: one("running", "stopping", "stopped", "deadline", "completed", "interrupted", "exhausted"),
  turnMinutes: opt(decimal),
  totalWorkerMinutes: opt(decimal),
  revision: decimal,
  deadlineAt: opt(decimal),
  reason: opt(valueText),
  workerLimit: decimal,
  activeWorkers: decimal,
  harness: opt(researchHarnessState),
  unreviewed: decimal,
  accepted: decimal,
  findings: decimal,
  candidates: decimal,
});
const researchProvenance = row({
  adapter: lit("open-math-harness"),
  version: lit(1),
  upstreamRevision: valueText,
  project: valueText,
  session: valueText,
  swarm: valueText,
  seq: decimal,
  at: decimal,
  member: opt(valueText),
  direction: opt(valueText),
  digest: valueText,
  source: opt(one("swarm", "discovery")),
  sequenceKind: opt(lit("observation")),
  problem: opt(valueText),
});
const researchItemWork = row({
  state: one("open", "completed", "assigned", "claimed", "in_progress", "blocked", "cancel_requested", "cancelled"),
  assignee: opt(researchThread),
  assignmentId: opt(valueText),
  note: opt(valueText),
});
const researchApproachWorker = row({ backend, threadId: valueText, turnId: opt(valueText) });
const researchApproach = row({
  id: valueText,
  title: valueText,
  task: valueText,
  state: one("running", "failed", "stopped", "pending", "unknown", "ended", "starting"),
  worker: opt(researchApproachWorker),
  note: opt(valueText),
  interrupted: opt(lit(true)),
  directionState: opt(one("active", "abandoned")),
  overlapsApproachId: opt(valueText),
  itemId: opt(valueText),
  revisionDeliveryIds: opt(array(valueText, 4096)),
  turnSince: opt(decimal),
  turnMs: opt(decimal),
  workedMs: opt(decimal),
});
const researchItemApproach = row({
  provenance: opt(researchProvenance),
  id: valueText,
  approachId: valueText,
  version: decimal,
  createdSeq: decimal,
  updatedAt: decimal,
  work: researchItemWork,
  type: lit("approach"),
  record: researchApproach,
});
const researchFinding = row({
  id: valueText,
  author: opt(researchThread),
  approachId: valueText,
  kind: one("file", "lemma", "partial", "counterexample", "dead_end", "experiment", "note"),
  text: valueText,
  paths: array(valueText, 4096),
  relatesTo: opt(valueText),
  relation: opt(one("supports", "contradicts", "supersedes")),
});
const researchItemFinding = row({
  provenance: opt(researchProvenance),
  id: valueText,
  approachId: valueText,
  version: decimal,
  createdSeq: decimal,
  updatedAt: decimal,
  work: researchItemWork,
  type: lit("finding"),
  record: researchFinding,
});
const researchActor = row({
  backend,
  threadId: valueText,
  kind: one("agent", "operator"),
  turnId: opt(valueText),
  callId: opt(valueText),
});
const researchSubmissionReview = row({ decision: one("accepted", "revision_requested", "rejected"), reason: valueText, actor: researchActor });
const researchSubmission = row({
  id: valueText,
  author: opt(researchThread),
  approachId: valueText,
  text: valueText,
  paths: array(valueText, 4096),
  review: opt(researchSubmissionReview),
});
const researchItemSubmission = row({
  provenance: opt(researchProvenance),
  id: valueText,
  approachId: valueText,
  version: decimal,
  createdSeq: decimal,
  updatedAt: decimal,
  work: researchItemWork,
  type: lit("submission"),
  record: researchSubmission,
});
const researchItem = union(researchItemApproach, researchItemFinding, researchItemSubmission);
const researchApproachLeaves = row({ approachId: valueText, findings: decimal, candidates: decimal, leafIds: array(valueText, 4096) });
const researchChanges = row({
  runId: valueText,
  revision: decimal,
  state: researchRunState,
  items: array(researchItem, 4096),
  next: opt(researchChangesCursor),
  approaches: opt(array(researchApproachLeaves, 4096)),
  reset: opt(bool),
  writable: bool,
});
const researchEventRange = row({ beforeSeq: opt(decimal), afterSeq: opt(decimal), limit: opt(decimal) });
const researchEventsRequest = row({ backend, threadId: valueText, runId: valueText, range: researchEventRange });
const researchEventDataCreated = row({
  type: lit("created"),
  objective: valueText,
  coordinator: researchThread,
  ownerId: valueText,
  ownerPid: decimal,
  ownerStartedAt: opt(decimal),
  deadlineAt: opt(decimal),
  workspaceMode: one("none", "new_worktree"),
  approaches: array(researchApproach, 4096),
  harness: opt(researchHarnessState),
  workerLimit: opt(decimal),
  turnMinutes: opt(decimal),
  totalWorkerMinutes: opt(decimal),
});
const researchEventDataBounds = row({
  type: lit("bounds"),
  workerLimit: decimal,
  deadlineAt: opt(decimal),
  turnMinutes: opt(decimal),
  totalWorkerMinutes: opt(decimal),
});
const researchEventDataHarness = row({ type: lit("harness"), state: researchHarnessState });
const researchEventDataHarnessObservation = row({ type: lit("harness_observation"), event: valueText, text: valueText });
const researchEventDataMembers = row({ type: lit("members"), approaches: array(researchApproach, 4096) });
const researchEventDataWorker = row({
  type: lit("worker"),
  approachId: valueText,
  state: one("running", "failed", "stopped", "pending", "unknown", "ended", "starting"),
  worker: opt(researchApproachWorker),
  note: opt(valueText),
  interrupted: opt(lit(true)),
});
const researchEventDataAdopted = row({
  type: lit("adopted"),
  ownerId: valueText,
  ownerPid: decimal,
  ownerStartedAt: opt(decimal),
  approachIds: array(valueText, 4096),
});
const researchEventDataResumed = row({ type: lit("resumed"), approachIds: array(valueText, 4096) });
const researchEventDataFinding = row({ type: lit("finding"), finding: researchFinding });
const researchEventDataSubmission = row({ type: lit("submission"), submission: researchSubmission });
const researchEventDataReview = row({
  type: lit("review"),
  submissionId: valueText,
  decision: one("accepted", "revision_requested", "rejected"),
  reason: valueText,
});
const researchEventDataAbandoned = row({ type: lit("abandoned"), approachId: valueText, reason: valueText });
const researchEventDataDirection = row({
  type: lit("direction"),
  approachId: valueText,
  title: valueText,
  task: valueText,
  reason: valueText,
  overlapsApproachId: opt(valueText),
});
const researchEventDataStatus = row({
  type: lit("status"),
  status: one("running", "stopping", "stopped", "deadline", "completed", "interrupted", "exhausted"),
  reason: valueText,
});
const researchEventDataDeliveryFailed = row({ type: lit("delivery_failed"), reason: valueText });
const researchDelivery = row({
  id: valueText,
  target: researchThread,
  approachId: opt(valueText),
  state: one("queued", "started", "pending", "unknown", "ended", "cancelled"),
  queueEntryId: opt(valueText),
  turnId: opt(valueText),
});
const researchEventDataDelivery = row({ type: lit("delivery"), delivery: researchDelivery });
const researchEventDataAssignment = row({ type: lit("assignment"), itemId: valueText, approach: researchApproach, task: valueText });
const researchEventDataItemWork = row({ type: lit("item_work"), itemId: valueText, work: researchItemWork });
const researchEventData = union(
  researchEventDataCreated,
  researchEventDataBounds,
  researchEventDataHarness,
  researchEventDataHarnessObservation,
  researchEventDataMembers,
  researchEventDataWorker,
  researchEventDataAdopted,
  researchEventDataResumed,
  researchEventDataFinding,
  researchEventDataSubmission,
  researchEventDataReview,
  researchEventDataAbandoned,
  researchEventDataDirection,
  researchEventDataStatus,
  researchEventDataDeliveryFailed,
  researchEventDataDelivery,
  researchEventDataAssignment,
  researchEventDataItemWork,
);
const researchEvent = row({
  seq: decimal,
  commandId: valueText,
  signature: valueText,
  at: decimal,
  actor: researchActor,
  data: researchEventData,
  provenance: opt(researchProvenance),
});
const researchEventPage = row({ runId: valueText, revision: decimal, events: array(researchEvent, 4096), nextBeforeSeq: opt(decimal) });
const researchSearchQueryCursor = row({ revision: decimal, seq: decimal, id: valueText, filters: valueText });
const researchSearchQuery = row({
  query: opt(valueText),
  type: opt(one("approach", "finding", "submission")),
  approachId: opt(valueText),
  kind: opt(one("file", "lemma", "partial", "counterexample", "dead_end", "experiment", "note")),
  review: opt(one("accepted", "revision_requested", "rejected", "unreviewed")),
  state: opt(one("open", "completed", "assigned", "claimed", "in_progress", "blocked", "cancel_requested", "cancelled")),
  assignee: opt(researchThread),
  limit: opt(decimal),
  cursor: opt(researchSearchQueryCursor),
});
const researchSearchRequest = row({ backend, threadId: valueText, runId: valueText, query: researchSearchQuery });
const researchSearchHit = row({
  id: valueText,
  type: one("approach", "finding", "submission"),
  approachId: valueText,
  version: decimal,
  excerpt: valueText,
  state: one("open", "completed", "assigned", "claimed", "in_progress", "blocked", "cancel_requested", "cancelled"),
  kind: opt(one("file", "lemma", "partial", "counterexample", "dead_end", "experiment", "note")),
  review: opt(valueText),
  assignee: opt(researchThread),
  assignmentId: opt(valueText),
  executionState: opt(one("running", "failed", "stopped", "pending", "unknown", "ended", "starting")),
});
const researchSearchPage = row({
  runId: valueText,
  revision: decimal,
  total: decimal,
  items: array(researchSearchHit, 4096),
  nextCursor: opt(researchSearchQueryCursor),
});
const researchItemReadRequest = row({ backend, threadId: valueText, runId: valueText, itemId: valueText });
const researchItemRun = row({
  status: one("running", "stopping", "stopped", "deadline", "completed", "interrupted", "exhausted"),
  objective: valueText,
  workspaceMode: one("none", "new_worktree"),
  id: valueText,
  revision: decimal,
  coordinator: researchThread,
  deadlineAt: opt(decimal),
  workerLimit: decimal,
  activeWorkers: decimal,
});
const researchItemContext = row({ run: researchItemRun, item: researchItem, approach: opt(researchApproach), assignment: opt(researchApproach) });
const researchHarnessStatus = row({
  configured: bool,
  source: opt(one("mathos", "bridge")),
  bridge: opt(valueText),
  platformOrigin: opt(valueText),
  platformTeam: opt(valueText),
  configError: opt(valueText),
  model: opt(valueText),
  endpointOrigin: opt(valueText),
  endpointError: opt(valueText),
  credentialEnv: opt(valueText),
  credentialSet: opt(bool),
  platformKeyStored: opt(bool),
  workspace: opt(valueText),
});
const researchHarnessCheckOptionCapabilities = row({ import: bool, execute: bool, cancel: bool, discovery: bool, researchFunctions: bool });
const researchHarnessCheckTrue = row({ ok: lit(true), checkedAt: decimal, capabilities: researchHarnessCheckOptionCapabilities });
const researchHarnessCheckFalse = row({ ok: lit(false), checkedAt: decimal, error: valueText });
const researchHarnessCheck = union(researchHarnessCheckTrue, researchHarnessCheckFalse);
const mathosSwarm = row({
  project: valueText,
  session: valueText,
  swarm: valueText,
  state: valueText,
  task: valueText,
  members: decimal,
  running: bool,
});
const mathosSwarmsResultTrue = row({ ok: lit(true), swarms: array(mathosSwarm, 4096), sessions: decimal, truncated: bool });
const mathosSwarmsResultFalse = row({ ok: lit(false), error: valueText });
const mathosSwarmsResult = union(mathosSwarmsResultTrue, mathosSwarmsResultFalse);

export const researchRecordsRequest = tagged("kind", 1, [
  ["snapshot", row({ kind: lit("snapshot"), value: researchSnapshotRequest })],
  ["changes", row({ kind: lit("changes"), value: researchChangesRequest })],
  ["events", row({ kind: lit("events"), value: researchEventsRequest })],
  ["search", row({ kind: lit("search"), value: researchSearchRequest })],
  ["readItem", row({ kind: lit("readItem"), value: researchItemReadRequest })],
  ["harnessStatus", row({ kind: lit("harnessStatus"), value: researchThread })],
  ["harnessCheck", row({ kind: lit("harnessCheck"), value: researchThread })],
  ["listMathosSwarms", row({ kind: lit("listMathosSwarms"), value: row({}) })],
]);
export const researchRecordsReply = tagged("kind", 1, [
  ["snapshot", row({ kind: lit("snapshot"), value: researchSnapshot })],
  ["changes", row({ kind: lit("changes"), value: researchChanges })],
  ["events", row({ kind: lit("events"), value: researchEventPage })],
  ["search", row({ kind: lit("search"), value: researchSearchPage })],
  ["readItem", row({ kind: lit("readItem"), value: researchItemContext })],
  ["harnessStatus", row({ kind: lit("harnessStatus"), value: researchHarnessStatus })],
  ["harnessCheck", row({ kind: lit("harnessCheck"), value: researchHarnessCheck })],
  ["listMathosSwarms", row({ kind: lit("listMathosSwarms"), value: mathosSwarmsResult })],
]);
const snapshotInput = row({ action: lit("snapshot") });
const agentNotificationItemLinkUrl = row({ kind: lit("url"), url: valueText });
const agentNotificationItemLinkFile = row({ kind: lit("file"), path: valueText });
const agentNotificationItemLink = union(agentNotificationItemLinkUrl, agentNotificationItemLinkFile);
const agentNotificationItem = row({
  id: valueText,
  backend,
  threadId: valueText,
  title: valueText,
  body: valueText,
  urgency: one("high", "normal"),
  link: opt(agentNotificationItemLink),
  status: one("queued", "failed", "started", "cancelled", "held", "scheduled", "dispatching"),
  scheduledFor: decimal,
  deliveredAt: opt(decimal),
  threadTitle: opt(valueText),
  federationTarget: opt(federationRemoteTarget),
  ownerLabel: opt(valueText),
});
const agentNotificationsSnapshot = row({
  unread: array(agentNotificationItem, 4096),
  scheduled: array(agentNotificationItem, 4096),
  earlier: array(agentNotificationItem, 4096),
});
const manageAgentNotificationsResponseTrue = row({ ok: lit(true), snapshot: agentNotificationsSnapshot });
const manageAgentNotificationsResponseOption2Error = row({ code: one("unavailable", "not_found", "invalid_request"), message: valueText });
const manageAgentNotificationsResponseFalse = row({ ok: lit(false), error: manageAgentNotificationsResponseOption2Error });
const manageAgentNotificationsResponse = union(manageAgentNotificationsResponseTrue, manageAgentNotificationsResponseFalse);

export const notificationsInboxRequest = tagged("kind", 1, [
  ["snapshot", row({ kind: lit("snapshot"), value: snapshotInput })],
]);
export const notificationsInboxReply = tagged("kind", 1, [
  ["snapshot", row({ kind: lit("snapshot"), value: manageAgentNotificationsResponse })],
]);
const updateThreadReviewRequest = row({
  id: valueText,
  itemId: opt(valueText),
  status: one("open", "handled", "dismissed", "addressed", "declined", "deferred"),
  note: opt(valueText),
  url: opt(valueText),
  todoId: opt(valueText),
});
const updateReviewResult = row({ review: threadReview });
const resolveThreadTodoRequest = row({
  id: valueText,
  status: one("open", "dismissed", "done"),
  resolution: opt(one("handled_elsewhere", "sent_here")),
  allowOpenItems: opt(bool),
});
const threadTodoMutationResponse = row({ todo: threadTodo });
const resolveThreadTodoBatchItem = row({
  id: valueText,
  status: one("dismissed", "done"),
  resolution: opt(one("handled_elsewhere", "sent_here")),
  allowOpenItems: opt(bool),
});
const resolveThreadTodoBatchRequest = row({ items: array(resolveThreadTodoBatchItem, 4096) });
const resolveThreadTodoBatchResponseFailedItem = row({ id: valueText, error: valueText });
const resolveThreadTodoBatchResponse = row({ todos: array(threadTodo, 4096), failed: opt(array(resolveThreadTodoBatchResponseFailedItem, 4096)) });
const setThreadTodoItemCheckedRequestPrerequisiteAcknowledgement = row({ text: valueText, updatedAt: decimal });
const setThreadTodoItemCheckedRequest = row({
  prerequisiteAcknowledgement: opt(setThreadTodoItemCheckedRequestPrerequisiteAcknowledgement),
  id: valueText,
  itemId: valueText,
  checked: bool,
});
const setThreadTodoProjectRequestProjectKey = union(nil, valueText);
const setThreadTodoProjectRequest = row({ id: valueText, projectKey: setThreadTodoProjectRequestProjectKey });
const setThreadTodoAccessRequest = row({
  id: valueText,
  executionMode: one("default", "auto", "full-access"),
  nativeAccessMode: opt(threadTodoNativeAccessMode),
});
const runThreadTodoActionRequest = row({
  seenPrompt: opt(valueText),
  seenSourceExecutionMode: opt(one("default", "auto", "full-access")),
  startThroughViewer: opt(lit(true)),
  id: valueText,
  startNewThread: opt(bool),
  messageTarget: opt(threadTodoMessageTarget),
  mergeMethod: opt(one("squash", "rebase", "merge")),
  rememberMergeMethod: opt(bool),
  startOnInstanceId: opt(valueText),
  modelSettings: opt(threadTodoModelSettings),
  workMode: opt(one("local", "worktree")),
  placement: opt(one("sibling", "sub_thread", "top_level")),
  environment: opt(valueText),
  speed: opt(one("standard", "fast", "ultrafast")),
  allowOpenItems: opt(bool),
  seenExecutionMode: opt(one("default", "auto", "full-access", "inherit")),
  seenNativeAccessMode: opt(valueText),
});
const raiseThreadTodoPlanRequest = row({ backend, threadId: valueText, title: valueText, items: array(valueText, 4096) });
const disarmReviewAutoFixRequest = row({ backend, threadId: valueText, turnId: valueText, displayedStep: opt(text(REVIEW_STEP_BYTES)) });
const reviewThreadTodoCiDeploymentRequest = row({
  id: valueText,
  url: valueText,
  repository: valueText,
  runId: decimal,
  attempt: decimal,
  headSha: valueText,
  environments: array(valueText, 4096),
  environmentIds: array(decimal, 4096),
});
const viewerStartRequestClaim = row({
  seenPrompt: opt(valueText),
  seenSourceExecutionMode: opt(one("default", "auto", "full-access")),
  startThroughViewer: opt(lit(true)),
  id: valueText,
  startNewThread: opt(bool),
  messageTarget: opt(threadTodoMessageTarget),
  mergeMethod: opt(one("squash", "rebase", "merge")),
  rememberMergeMethod: opt(bool),
  startOnInstanceId: opt(valueText),
  modelSettings: opt(threadTodoModelSettings),
  workMode: opt(one("local", "worktree")),
  placement: opt(one("sibling", "sub_thread", "top_level")),
  environment: opt(valueText),
  speed: opt(one("standard", "fast", "ultrafast")),
  allowOpenItems: opt(bool),
  seenExecutionMode: opt(one("default", "auto", "full-access", "inherit")),
  seenNativeAccessMode: opt(valueText),
  phase: lit("claim"),
});
const threadTodoInstanceStartedThread = row({
  backend,
  threadId: valueText,
  instanceId: opt(valueText),
  instanceLabel: opt(valueText),
  setupFailure: opt(valueText),
  notice: opt(valueText),
});
const viewerStartRequestComplete = row({
  id: valueText,
  phase: lit("complete"),
  token: valueText,
  started: opt(threadTodoInstanceStartedThread),
  error: opt(valueText),
});
const viewerStartRequest = union(viewerStartRequestClaim, viewerStartRequestComplete);
const viewerStartResult = row({ todo: threadTodo, token: opt(valueText) });

export const todoChangeRequest = tagged("kind", 1, [
  ["updateReview", row({ kind: lit("updateReview"), value: updateThreadReviewRequest })],
  ["resolveTodo", row({ kind: lit("resolveTodo"), value: resolveThreadTodoRequest })],
  ["resolveTodosBatch", row({ kind: lit("resolveTodosBatch"), value: resolveThreadTodoBatchRequest })],
  ["setItemChecked", row({ kind: lit("setItemChecked"), value: setThreadTodoItemCheckedRequest })],
  ["setProject", row({ kind: lit("setProject"), value: setThreadTodoProjectRequest })],
  ["setAccess", row({ kind: lit("setAccess"), value: setThreadTodoAccessRequest })],
  ["runAction", row({ kind: lit("runAction"), value: runThreadTodoActionRequest })],
  ["raisePlan", row({ kind: lit("raisePlan"), value: raiseThreadTodoPlanRequest })],
  ["disarmReviewAutoFix", row({ kind: lit("disarmReviewAutoFix"), value: disarmReviewAutoFixRequest })],
  ["reviewCiDeployment", row({ kind: lit("reviewCiDeployment"), value: reviewThreadTodoCiDeploymentRequest })],
  ["viewerStart", row({ kind: lit("viewerStart"), value: viewerStartRequest })],
]);
const todoChangeResult = (status: typeof reviewAutoFixStatus) => tagged("kind", 1, [
  ["updateReview", row({ kind: lit("updateReview"), value: updateReviewResult })],
  ["resolveTodo", row({ kind: lit("resolveTodo"), value: threadTodoMutationResponse })],
  ["resolveTodosBatch", row({ kind: lit("resolveTodosBatch"), value: resolveThreadTodoBatchResponse })],
  ["setItemChecked", row({ kind: lit("setItemChecked"), value: threadTodoMutationResponse })],
  ["setProject", row({ kind: lit("setProject"), value: threadTodoMutationResponse })],
  ["setAccess", row({ kind: lit("setAccess"), value: threadTodoMutationResponse })],
  ["runAction", row({ kind: lit("runAction"), value: threadTodoMutationResponse })],
  ["raisePlan", row({ kind: lit("raisePlan"), value: threadTodoMutationResponse })],
  ["disarmReviewAutoFix", row({ kind: lit("disarmReviewAutoFix"), value: row({ disarmed: bool, status }) })],
  ["reviewCiDeployment", row({ kind: lit("reviewCiDeployment"), value: threadTodoMutationResponse })],
  ["viewerStart", row({ kind: lit("viewerStart"), value: viewerStartResult })],
]);
export const previousTodoChangeReply = todoChangeResult(previousAutoFixStatus);
export const todoChangeReply = todoChangeResult(reviewAutoFixStatus);
const appServerTextInputItem = row({ type: lit("text"), text: valueText });
const appServerImageInputItem = row({ type: lit("image"), name: opt(valueText), url: valueText });
const appServerFileInputItem = row({
  type: lit("file"),
  name: valueText,
  mimeType: valueText,
  data: valueText,
  sizeBytes: opt(decimal),
  pdfRenderProfile: opt(one("low", "medium", "high", "actual")),
});
const appServerTurnInputItem = union(appServerTextInputItem, appServerImageInputItem, appServerFileInputItem);
const submitThreadReplyRequest = row({ backend, threadId: valueText, input: array(appServerTurnInputItem, 4096) });
const submitThreadReplyResponse = row({ backend, threadId: valueText, queueStatus: one("queued", "started"), queueEntryId: valueText });
const markOperatorItemsSeenRequest = row({ keys: array(valueText, 4096) });
const dismissOperatorQuestionRequest = row({ backend, threadId: valueText, messageId: valueText });

// Identical fields on a native command and on a CONNECT 11 decision.
// The receipt needs only the target and outcome, never the operator's text.
export const inboxKey = text(1024, 1);
export const decisionFields = {
  key: inboxKey, digest: bytes(32, 32), choice: inboxKey,
  answers: opt(array(row({
    id: inboxKey, values: array(text(inboxLimits.answerBytes), inboxLimits.options), text: opt(text(inboxLimits.answerBytes)),
  }), inboxLimits.fields, 1)),
};
export const decisionOutcome = row({ outcome: one("answered", "replied", "dismissed") });
const decisionResult = union(decisionOutcome, row({ refused: one("changed", "gone", "invalid", "denied") }));

export const operatorRespondRequest = tagged("kind", 1, [
  ["reply", row({ kind: lit("reply"), value: submitThreadReplyRequest })],
  ["markSeen", row({ kind: lit("markSeen"), value: markOperatorItemsSeenRequest })],
  ["dismiss", row({ kind: lit("dismiss"), value: dismissOperatorQuestionRequest })],
  ["decide", row({ kind: lit("decide"), value: row(decisionFields) })],
]);
export const operatorRespondReply = tagged("kind", 1, [
  ["reply", row({ kind: lit("reply"), value: submitThreadReplyResponse })],
  ["markSeen", row({ kind: lit("markSeen"), value: row({}) })],
  ["dismiss", row({ kind: lit("dismiss"), value: row({}) })],
  ["decide", row({ kind: lit("decide"), value: decisionResult })],
]);
const prepareResearchRequest = row({
  backend,
  threadId: valueText,
  objective: valueText,
  minutes: opt(decimal),
  turnMinutes: opt(decimal),
  totalWorkerMinutes: opt(decimal),
  workspaceMode: one("none", "new_worktree"),
  workers: decimal,
});
const prepareResult = row({ intentId: valueText });
const researchWorkCommand = row({
  action: lit("work"),
  itemId: valueText,
  expectedVersion: decimal,
  state: one("open", "completed", "claimed", "in_progress", "blocked", "cancelled"),
  reason: valueText,
});
const researchWorkRequest = row({
  backend,
  threadId: valueText,
  runId: valueText,
  requestId: valueText,
  command: researchWorkCommand,
});
const researchCommandFinding = row({
  action: lit("finding"),
  text: valueText,
  approachId: valueText,
  kind: one("file", "lemma", "partial", "counterexample", "dead_end", "experiment", "note"),
  paths: array(valueText, 4096),
  relatesTo: opt(valueText),
  relation: opt(one("supports", "contradicts", "supersedes")),
});
const researchCommandSubmit = row({ action: lit("submit"), text: valueText, approachId: valueText, paths: array(valueText, 4096) });
const researchCommandReview = row({
  action: lit("review"),
  submissionId: valueText,
  decision: one("accepted", "revision_requested", "rejected"),
  reason: valueText,
});
const researchCommandAbandon = row({ action: lit("abandon"), approachId: valueText, reason: valueText });
const researchCommandDirection = row({
  action: lit("direction"),
  approachId: valueText,
  title: valueText,
  task: valueText,
  reason: valueText,
  overlapsApproachId: opt(valueText),
});
const researchCommandStop = row({ action: lit("stop"), reason: valueText });
const researchCommandFinish = row({ action: lit("finish"), reason: valueText });
const researchCommandResume = row({ action: lit("resume"), approachIds: opt(array(valueText, 4096)) });
const researchBoundsCommandMinutes = union(nil, decimal);
const researchBoundsCommand = row({
  action: lit("bounds"),
  workers: opt(decimal),
  minutes: opt(researchBoundsCommandMinutes),
  turnMinutes: opt(researchBoundsCommandMinutes),
  totalWorkerMinutes: opt(researchBoundsCommandMinutes),
});
const researchCommand = union(
  researchWorkCommand,
  researchCommandFinding,
  researchCommandSubmit,
  researchCommandReview,
  researchCommandAbandon,
  researchCommandDirection,
  researchCommandStop,
  researchCommandFinish,
  researchCommandResume,
  researchBoundsCommand,
);
const researchUpdateRequest = row({ backend, threadId: valueText, runId: valueText, requestId: valueText, command: researchCommand });
const researchUpdateReceipt = row({
  runId: valueText,
  revision: decimal,
  status: one("running", "stopping", "stopped", "deadline", "completed", "interrupted", "exhausted"),
  delivery: opt(researchDelivery),
});
const researchHarnessRequest = row({
  backend,
  threadId: valueText,
  requestId: valueText,
  mode: one("execute", "import"),
  project: valueText,
  session: valueText,
  swarm: valueText,
  objective: valueText,
  workers: opt(decimal),
  minutes: opt(decimal),
  budgetAcknowledged: bool,
  source: opt(one("swarm", "discovery")),
  problem: opt(valueText),
});
const researchHarnessReconcileRequest = row({ backend, threadId: valueText, runId: valueText });

export const researchApplyRequest = tagged("kind", 1, [
  ["prepare", row({ kind: lit("prepare"), value: prepareResearchRequest })],
  ["work", row({ kind: lit("work"), value: researchWorkRequest })],
  ["withdraw", row({ kind: lit("withdraw"), value: researchThread })],
  ["update", row({ kind: lit("update"), value: researchUpdateRequest })],
  ["harnessStart", row({ kind: lit("harnessStart"), value: researchHarnessRequest })],
  ["harnessReconcile", row({ kind: lit("harnessReconcile"), value: researchHarnessReconcileRequest })],
]);
export const researchApplyReply = tagged("kind", 1, [
  ["prepare", row({ kind: lit("prepare"), value: prepareResult })],
  ["work", row({ kind: lit("work"), value: researchItemContext })],
  ["withdraw", row({ kind: lit("withdraw"), value: row({}) })],
  ["update", row({ kind: lit("update"), value: researchUpdateReceipt })],
  ["harnessStart", row({ kind: lit("harnessStart"), value: researchUpdateReceipt })],
  ["harnessReconcile", row({ kind: lit("harnessReconcile"), value: researchUpdateReceipt })],
]);
const dismissInput = row({ action: lit("dismiss"), id: valueText });
const cancelInput = row({ action: lit("cancel"), id: valueText });
const agentNoticeRef = row({ id: valueText, federationTarget: opt(federationRemoteTarget) });
const dismissAllInput = row({ action: lit("dismiss_all"), ids: opt(array(agentNoticeRef, 4096)) });

export const notificationsChangeRequest = tagged("kind", 1, [
  ["dismiss", row({ kind: lit("dismiss"), value: dismissInput })],
  ["cancel", row({ kind: lit("cancel"), value: cancelInput })],
  ["dismiss_all", row({ kind: lit("dismiss_all"), value: dismissAllInput })],
]);
export const notificationsChangeReply = tagged("kind", 1, [
  ["dismiss", row({ kind: lit("dismiss"), value: manageAgentNotificationsResponse })],
  ["cancel", row({ kind: lit("cancel"), value: manageAgentNotificationsResponse })],
  ["dismiss_all", row({ kind: lit("dismiss_all"), value: manageAgentNotificationsResponse })],
]);

export const todoDelta = row({
  epoch: valueText, revision: decimal, backend: opt(backend), threadId: opt(valueText),
  upserts: opt(array(threadTodo, 200)), removedIds: opt(array(valueText, 4096)),
  mergeMethods: opt(threadTodoMergeMethodPreferences), errors: opt(array(valueText, 4096)),
  unavailableInstances: opt(array(todoUnavailableInstance, 4096)), resync: opt(lit(true)),
});

const setupGrant = one(
  "track_project", "pr_late", "route_jev", "observe_merge", "open_ready_pr", "repair_push", "semi_auto",
  "model_plan", "daily_spend", "decision_calls", "coding_turns", "auto_merge_low",
);
const setupRemedy = one("project_setup", "factory", "decision_account", "github", "pr_automation", "skills");
const setupBlocker = row({
  grant: setupGrant,
  reason: valueText,
  kind: opt(one("configuration", "authority", "evidence", "policy")),
  remedy: opt(setupRemedy),
});
const setupChange = row({
  grant: setupGrant,
  setting: valueText,
  before: opt(providerValue),
  after: opt(providerValue),
});
const setupCodingRoleOptions = row({
  reasoningEffort: opt(valueText),
  contextWindow: opt(decimal),
  accountRef: opt(valueText),
});
const setupModelOptions = row({
  investigation: opt(setupCodingRoleOptions),
  review: opt(setupCodingRoleOptions),
  repair: opt(setupCodingRoleOptions),
  fallback: opt(setupCodingRoleOptions),
  decision: opt(row({ accountRef: valueText })),
});
const setupPreferencesModels = row({
  decision: opt(valueText),
  investigation: opt(valueText),
  review: opt(valueText),
  repair: opt(valueText),
  fallback: opt(valueText),
});
const setupPreferences = row({
  models: opt(setupPreferencesModels),
  modelOptions: opt(setupModelOptions),
  dailyUsd: opt(decimal),
  decisionMaxUsd: opt(decimal),
  turnMaxUsd: opt(decimal),
  semiAuto: opt(bool),
  autoMergeLow: opt(bool),
});
const setupSpending = row({
  period: lit("utc_day"),
  scope: lit("project"),
  currentDailyUsd: decimal,
  offeredDailyUsd: decimal,
  limits: array(row({ source: one("repository", "machine", "fleet", "default"), usd: decimal }), 32),
  decision: opt(row({
    provider: one("jev", "openai"),
    model: valueText,
    account: valueText,
    bound: one("operator", "computed"),
    maxUsd: opt(decimal),
    enabled: bool,
    requiresRoute: bool,
    replaces: opt(row({ model: valueText, maxUsd: decimal })),
  })),
  codingTurns: row({ confirmed: bool, maxUsd: opt(decimal) }),
  requestCeilings: row({
    threadsPerProjectDay: decimal,
    turnsPerThreadDay: decimal,
    decisionsPerThreadDay: decimal,
  }),
  holds: array(row({ grant: one("daily_spend", "decision_calls", "coding_turns"), reason: valueText }), 32),
});
const setupSpendingApproval = row({
  dailyUsd: opt(decimal),
  decisionMaxUsd: opt(decimal),
  turnMaxUsd: opt(decimal),
});
const setupPlan = row({
  preferences: opt(setupPreferences),
  codingPlan: opt(row({ digest: valueText, requiresConfirmation: bool })),
  optIns: opt(array(setupChange, 64)),
  spending: opt(setupSpending),
  info: opt(array(row({ setting: valueText, value: valueText }), 64)),
  projectKey: valueText,
  instanceId: valueText,
  instanceLabel: opt(valueText),
  repositoryKey: opt(valueText),
  revision: valueText,
  head: valueText,
  changes: array(setupChange, 64),
  requiredGrants: array(setupGrant, 32),
  prerequisites: array(setupBlocker, 64),
});
const setupReadback = array(row({ setting: valueText, value: opt(providerValue) }), 128);
const setupOutcome = row({
  status: one("applied", "partial", "failed", "stale"),
  readback: setupReadback,
  remaining: array(setupBlocker, 64),
});
const setupApplied = row({
  version: decimal,
  grants: array(setupGrant, 32),
  readback: setupReadback,
  readbackAt: opt(decimal),
});
const setupThread = row({ backend, threadId: valueText });
const setupAgent = row({ backend, threadId: valueText, name: valueText });
const setupWorkerIssue = row({
  state: one("uncertain", "unavailable", "archived", "missing", "changed", "other_owner"),
  thread: opt(setupThread),
  message: valueText,
});
const setupProposal = row({
  id: valueText,
  version: decimal,
  origin: setupThread,
  originTitle: opt(valueText),
  readbackAt: opt(decimal),
  authority: opt(lit("one-shot")),
  createdAt: decimal,
  expiresAt: decimal,
  status: one("pending", "applying", "applied", "partial", "denied", "stale", "expired", "failed", "blocked"),
  approvedGrants: array(setupGrant, 32),
  approvedSpending: opt(setupSpendingApproval),
  outcome: opt(setupOutcome),
  applied: opt(setupApplied),
  closedAt: opt(decimal),
  reason: opt(valueText),
  deliveryFailed: opt(bool),
  deliveryUncertain: opt(bool),
  bootstrapUncertain: opt(bool),
  dismissedFrom: opt(one("stale", "failed")),
  selfApprovalRefused: opt(bool),
  plan: setupPlan,
  agent: union(setupAgent, nil),
  worker: opt(setupWorkerIssue),
});
const setupProposalListResponse = row({
  proposals: array(setupProposal, 512),
  ownerNow: decimal,
});
const setupProposalDecideResponse = row({
  proposal: setupProposal,
  ownerNow: decimal,
});

export const setupProposalsRequest = tagged("kind", 1, [
  ["list", row({ kind: lit("list"), value: row({}) })],
]);
export const setupProposalsReply = tagged("kind", 1, [
  ["list", row({ kind: lit("list"), value: setupProposalListResponse })],
]);

const setupApproveDecision = row({
  id: valueText,
  version: decimal,
  action: lit("approve"),
  grants: array(setupGrant, 32),
  spending: opt(setupSpendingApproval),
});
const setupDenyDecision = row({
  id: valueText,
  version: decimal,
  action: lit("deny"),
  reason: opt(valueText),
});
const setupRefreshDecision = row({
  id: valueText,
  version: decimal,
  action: one("refresh", "retry"),
});
export const setupDecideRequest = tagged("kind", 1, [
  ["approve", row({ kind: lit("approve"), value: setupApproveDecision })],
  ["deny", row({ kind: lit("deny"), value: setupDenyDecision })],
  ["refresh", row({ kind: lit("refresh"), value: setupRefreshDecision })],
  ["retry", row({ kind: lit("retry"), value: setupRefreshDecision })],
]);
export const setupDecideReply = tagged("kind", 1, [
  ["approve", row({ kind: lit("approve"), value: setupProposalDecideResponse })],
  ["deny", row({ kind: lit("deny"), value: setupProposalDecideResponse })],
  ["refresh", row({ kind: lit("refresh"), value: setupProposalDecideResponse })],
  ["retry", row({ kind: lit("retry"), value: setupProposalDecideResponse })],
]);
