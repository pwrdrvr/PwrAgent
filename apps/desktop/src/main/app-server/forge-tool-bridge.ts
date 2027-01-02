import type { TurnEventObserver } from "./turn-event-observer";
import type { RegistryHostPorts, RegistryHostQueryResult } from "./registry-host-ports";
import type { PrMetadataDemand } from "../pr-status/pr-metadata-process";
import type { PrAttachmentDemand } from "../pr-status/pr-detection";
import type { AttachedReviewHandler, AttachedReviewRead } from "../pr-status/forge-pr-tool-service";
import { createHash, randomUUID } from "node:crypto";
import { buildPendingTurnId } from "@pwragent/shared/turn-placeholder";
import {
  DEFAULT_FORGE_AGENT_TOOL_POLICY,
  FORGE_AGENT_RULE_APPROVAL_SOURCE,
  FORGE_AGENT_TOOL_GROUP_LABELS,
  FORGE_APPROVAL_MERGE_METHODS_META_KEY,
  FORGE_APPROVAL_MERGE_QUEUE_META_KEY,
  FORGE_APPROVAL_REMEMBER_OPTIONS_META_KEY,
  buildForgeApprovalRememberOptions,
  forgeAgentRuleAgentKey,
  forgeAgentToolRuleDescription,
  forgeAgentToolRuleOffMessage,
  forgeAgentToolRuleSentence,
  forgeAgentToolUnreadableRuleSentence,
  forgeApprovalRememberRuleAgent,
  forgeRuleRepositoryLabel,
  isForgeApprovalRememberGroup,
  normalizeForgeRuleRepository,
  readForgeApprovalMergeMethodChoice,
  readForgeApprovalRememberChoice,
  resolveForgeAgentToolAccess,
  type ForgeAgentIdentity,
  type ForgeAgentRuleNames,
  type ForgeAgentToolAccess,
  type ForgeAgentToolGroup,
  type ForgeAgentToolPolicy,
  type ForgeAgentToolRuleGroup,
  type ForgeApprovalMergeMethods,
  type ForgeApprovalMergeQueue,
  type ForgeApprovalRememberOptionId,
} from "@pwragent/shared/contracts/forge-agent-tools";
import {
  buildPullRequestStatusKey,
  isAcpBackendId,
  isAppServerBackendKind,
  normalizePullRequestProvider,
  resolvePullRequestIdentity,
  type DetachThreadPullRequestRequest,
  type DetachThreadPullRequestResponse,
  type NavigationSnapshot,
  type PrSummary,
  type RefreshOwnedThreadPullRequestsRequest,
  type RefreshThreadPullRequestsResponse,
  type ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import {
  parseCodexProviderModelId,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import {
  type AppServerBackendKind,
  type AppServerPendingRequestNotification,
  type ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  type AttachThreadPullRequestToolArgs,
  type DetachThreadPullRequestToolArgs,
  type PwrAgentThreadInspectionResponse,
  type ThreadInspectionSummary,
} from "@pwragent/shared/contracts/thread-tools";
import {
  THREAD_TODO_DETAIL_MAX_LENGTH,
  type ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import type { ForgeReadHandler } from "../agent-tools/pwragent-forge-agent-tools";
import {
  buildForgeToolDefinitions,
  type ForgePrToolHandler,
  type ForgePrToolPreflight,
  type ForgePrToolPreflightResult,
} from "../agent-tools/pwragent-forge-pr-agent-tools";
import type { PwrAgentThreadTodoHandler } from "../agent-tools/pwragent-thread-todo-agent-tools";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { claudePlanTurnRefusal } from "../claude/claude-permissions";
import { getMainLogger } from "../log";
import {
  forgePrToolGroup,
  type ForgePrToolArgs,
  type ForgePrToolOperation,
} from "../pr-status/forge-pr-tool-contract";
import {
  buildPullRequestReferenceUrl,
  parsePullRequestReferenceUrl,
  type PullRequestReferenceIdentity,
  type PullRequestRepositoryRef,
} from "../pr-status/forge-reference";
import {
  ForgeReadError,
  repositoryKey,
  validateForgeReadArgs,
  type ForgeReadRequest,
  type ForgeRepository,
} from "../pr-status/forge-tool-contract";
import type { RegistryHandlers } from "./backend-registry-handlers";
import { readRecord } from "./backend-registry-notification-values";
import {
  forgeToolApprovalMessage,
  forgeToolParamsDisplay,
  withForgeApprovalNotes,
} from "./backend-registry-notifications";
import {
  FORGE_APPROVAL_WITHDRAWN_TODO_KEY,
  FORGE_PROJECT_LABEL_TIMEOUT_MS,
  FORGE_TOOL_REQUEST_ID_PREFIX,
  execFile,
} from "./backend-registry-runtime-helpers";
import type {
  ForgeToolRuleWriter,
  ForgeWriteApprovalNotes,
  LocalPullRequestAuthorityResolver,
  PendingServerRequest,
  ProjectForgeAutomationHandler,
  PullRequestReferenceResolver,
  ThreadPrWatchesPeerHandler,
  ThreadPullRequestCanonicalizer,
  ThreadPullRequestDetachHandler,
  ThreadPullRequestRefreshHandler,
  ThreadPullRequestStatusToolHandler,
  ThreadPullRequestWatchToolHandler,
} from "./backend-registry-types";
import type { RegistryContext, RegistryHost } from "./registry-context";
import {
  normalizePositivePullRequestNumber,
  parseGitRemoteRepositoryUrl,
  pullRequestRepositoryKey,
} from "./thread-forge-helpers";
import { buildActiveTurnKey, buildPendingRequestKey } from "./thread-turn-keys";

// The registry's logger name, so moved log lines read as they did.
const backendRegistryLog = getMainLogger("pwragent:backend-registry");
const FORGE_MERGE_TODO_KEY_MAX_LENGTH = 80;
const MAX_TRACKED_ABORTED_APPROVAL_TURNS = 256;
const MAX_ABORTED_APPROVALS_PER_TURN = 16;

/** Stable, bounded to-do key per (repository, PR number) so retries update one Merge card. */
function buildForgeMergeTodoKey(repository: ForgeRepository | undefined, number: number): string {
  const raw = `forge-merge:${repository ? repositoryKey(repository) : "repo"}#${number}`;
  if (raw.length <= FORGE_MERGE_TODO_KEY_MAX_LENGTH) return raw;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `forge-merge:${digest}#${number}`;
}

/** Bounds durable merge card detail to the to-do detail limit while keeping commit text visible. */
function clipForgeMergeTodoDetail(detail: string): string {
  if (detail.length <= THREAD_TODO_DETAIL_MAX_LENGTH) return detail;
  const suffix = `… (${detail.length} chars)`;
  return `${detail.slice(0, Math.max(0, THREAD_TODO_DETAIL_MAX_LENGTH - suffix.length)).trimEnd()}${suffix}`;
}

/** Whether a terminal turn notification ended on its own (not stopped by the operator). */
export function isTurnEndedWithoutOperator(notification: { method: string; params?: unknown }): boolean {
  if (notification.method === "turn/failed") return true;
  if (notification.method !== "turn/completed") return false;
  const status = readRecord(readRecord(notification.params)?.turn)?.status;
  return status === "completed" || status === "failed";
}

/** Deduplicates withdrawn forge approval notifications by `requestId`, preserving first-seen order. */
export function mergeUniqueForgeApprovals(
  primary: readonly AppServerPendingRequestNotification[],
  secondary: readonly AppServerPendingRequestNotification[],
): AppServerPendingRequestNotification[] {
  const seen = new Set<string>();
  const merged: AppServerPendingRequestNotification[] = [];
  for (const request of [...primary, ...secondary]) {
    const id = String(request.params.requestId);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(request);
  }
  return merged;
}

/**
 * Tracks forge write approvals whose MCP tool call aborted or timed out
 * mid-turn while still waiting on the operator, until the turn reaches a
 * terminal state. Handles `pending:<threadId>` -> real `turnId` promotion,
 * deduplicates by `requestId`, and bounds retained turn keys.
 */
export class AbortedForgeApprovalTracker {
  private readonly byTurn = new Map<string, AppServerPendingRequestNotification[]>();

  private turnKey(backend: AppServerBackendKind, threadId: string, turnId: string): string {
    return `${backend}\u0000${threadId}\u0000${turnId}`;
  }

  get trackedTurnCount(): number {
    return this.byTurn.size;
  }

  record(
    backend: AppServerBackendKind,
    threadId: string,
    turnId: string,
    notification: AppServerPendingRequestNotification,
  ): void {
    const key = this.turnKey(backend, threadId, turnId);
    const existing = this.byTurn.get(key) ?? [];
    const requestId = String(notification.params.requestId);
    if (!existing.some((item) => String(item.params.requestId) === requestId)
      && existing.length < MAX_ABORTED_APPROVALS_PER_TURN) {
      existing.push(notification);
    }
    if (!this.byTurn.has(key)) {
      this.byTurn.set(key, existing);
    }
    while (this.byTurn.size > MAX_TRACKED_ABORTED_APPROVAL_TURNS) {
      const oldest = this.byTurn.keys().next().value;
      if (oldest === undefined) break;
      this.byTurn.delete(oldest);
    }
  }

  consume(
    backend: AppServerBackendKind,
    threadId: string,
    turnId: string | undefined,
  ): AppServerPendingRequestNotification[] {
    if (turnId) {
      const exactKey = this.turnKey(backend, threadId, turnId);
      const exact = this.byTurn.get(exactKey) ?? [];
      this.byTurn.delete(exactKey);
      const pendingTurnId = buildPendingTurnId(threadId);
      if (turnId === pendingTurnId) return exact;
      const pendingKey = this.turnKey(backend, threadId, pendingTurnId);
      const promoted = this.byTurn.get(pendingKey) ?? [];
      this.byTurn.delete(pendingKey);
      return mergeUniqueForgeApprovals(promoted, exact);
    }
    const prefix = `${backend}\u0000${threadId}\u0000`;
    let collected: AppServerPendingRequestNotification[] = [];
    for (const [key, list] of this.byTurn) {
      if (key.startsWith(prefix)) {
        collected = mergeUniqueForgeApprovals(collected, list);
        this.byTurn.delete(key);
      }
    }
    return collected;
  }
}

/** The forge and PR bindings the composition root supplies at construction. */
export type ForgeToolBridgeHandlers = Pick<RegistryHandlers,
  | "localForgeReadHandler"
  | "forgeReadHandler"
  | "forgePrToolHandler"
  | "forgePrToolPreflight"
  | "forgeToolPolicyResolver"
  | "forgeToolRuleWriter"
  | "forgeProjectLabelResolver"
  | "threadPullRequestStatusToolHandler"
  | "threadPullRequestCanonicalizer"
  | "pullRequestReferenceResolver"
  | "threadProjectRepositoryResolver"
  | "threadPrimaryGitRepositoryReader"
  | "localPullRequestAuthorityResolver"
  | "threadPullRequestWatchToolHandler"
  | "threadPullRequestDetachHandler"
  | "threadPrWatchesPeerHandler"
  | "projectForgeAutomationHandler"
  | "threadPullRequestRefreshHandler"
>;

/**
 * Registry-owned state and turn queries the forge tools read. The registry's
 * construction ports satisfy it; this module never imports the registry.
 */
export interface ForgeToolBridgeHost extends Pick<RegistryHostPorts,
  "isTaskMonitorThread" | "publishLocalEvent" | "resolveClaudeToolCallExecutionMode"
  | "resolveCodexToolCallExecutionMode" | "taskMonitorForThread"
> {
  readonly pendingServerRequests: Map<string, PendingServerRequest>;
  readonly threadTodoHandler: PwrAgentThreadTodoHandler | undefined;
  resolveCodexModelProvidersFn(): CodexModelProviderSettings[];
  findHeadlessAutomationTurnForRequest: RegistryHostQueryResult<"findHeadlessAutomationTurnForRequest", "executionMode", true>;
  getActiveTurnForThread: RegistryHostQueryResult<"getActiveTurnForThread", "turnId">;
  isMcpGatewayFullAccess(context: AgentToolCallContext, automationMode?: ThreadExecutionMode): Promise<boolean>;
  readThreadInspectionSummaryForMutation(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<ThreadInspectionSummary | undefined>;
}

/**
 * The PR and forge domain of the backend registry: the gated forge read and
 * write tools with their approval cards and project rules, the PR handler
 * bindings the app-server service supplies, attaching a PR to a thread, and
 * canonicalizing a thread's PR chips through the status registry.
 */
export class ForgeToolBridge {
  private readonly context: RegistryContext;
  private readonly host: RegistryHost<ForgeToolBridgeHost>;

  constructor(context: RegistryContext, handlers: ForgeToolBridgeHandlers, host: RegistryHost<ForgeToolBridgeHost>) {
    this.context = context;
    this.host = host;
    this.localForgeReadHandler = handlers.localForgeReadHandler;
    this.forgeReadHandler = handlers.forgeReadHandler;
    this.forgePrToolHandler = handlers.forgePrToolHandler;
    this.forgePrToolPreflight = handlers.forgePrToolPreflight;
    this.forgeToolPolicyResolver = handlers.forgeToolPolicyResolver;
    this.forgeToolRuleWriter = handlers.forgeToolRuleWriter;
    this.forgeProjectLabelResolver = handlers.forgeProjectLabelResolver;
    this.threadPullRequestStatusToolHandler = handlers.threadPullRequestStatusToolHandler;
    this.threadPullRequestCanonicalizer = handlers.threadPullRequestCanonicalizer;
    this.pullRequestReferenceResolver = handlers.pullRequestReferenceResolver;
    this.threadProjectRepositoryResolver = handlers.threadProjectRepositoryResolver;
    this.threadPrimaryGitRepositoryReader = handlers.threadPrimaryGitRepositoryReader;
    this.localPullRequestAuthorityResolver = handlers.localPullRequestAuthorityResolver;
    this.threadPullRequestWatchToolHandler = handlers.threadPullRequestWatchToolHandler;
    this.threadPullRequestDetachHandler = handlers.threadPullRequestDetachHandler;
    this.threadPrWatchesPeerHandler = handlers.threadPrWatchesPeerHandler;
    this.projectForgeAutomationHandler = handlers.projectForgeAutomationHandler;
    this.threadPullRequestRefreshHandler = handlers.threadPullRequestRefreshHandler;
  }

  turnEventObserver(): TurnEventObserver {
    return { name: "forge-terminal", onTurnTerminal: ({ event, withdrawnForgeApprovals }) => {
      if (event.notification.method !== "turn/completed"
        && event.notification.method !== "turn/failed"
        && event.notification.method !== "turn/cancelled") return;
      const params = readRecord(event.notification.params);
      const turnId = typeof params?.turnId === "string"
        ? params.turnId
        : typeof readRecord(params?.turn)?.id === "string"
          ? String(readRecord(params?.turn)?.id)
          : undefined;
      const aborted = this.abortedForgeApprovals.consume(event.backend, event.notification.params.threadId, turnId);
      const endedWithoutOperator = isTurnEndedWithoutOperator(event.notification);
      const allWithdrawn = mergeUniqueForgeApprovals(
        withdrawnForgeApprovals ?? [],
        endedWithoutOperator ? aborted : [],
      );
      if (allWithdrawn.length > 0) {
        // Off the terminal path: the card is a notice, not turn state.
        void this.raiseWithdrawnForgeApprovalTodo(
          event.backend,
          event.notification.params.threadId,
          allWithdrawn,
        );
      }
    } };
  }


  private forgeReadHandler?: ForgeReadHandler;
  private localForgeReadHandler?: ForgeReadHandler;

  setForgeReadHandlers(local: ForgeReadHandler, routed: ForgeReadHandler): void {
    this.localForgeReadHandler = local;
    this.forgeReadHandler = routed;
  }

  private forgePrToolHandler?: ForgePrToolHandler;
  private attachedReviewHandler?: AttachedReviewHandler;
  private forgePrToolPreflight?: ForgePrToolPreflight;
  private forgeToolPolicyResolver?: () => ForgeAgentToolPolicy;
  private forgeToolRuleWriter?: ForgeToolRuleWriter;
  private forgeProjectLabelResolver?: (repository: string) => Promise<string | undefined>;
  /** Conversation grants for forge writes, keyed by thread, then tool and repository. Memory only. */
  private readonly forgeToolSessionApprovals = new Map<string, Map<string, string>>();
  /**
   * Forge approvals whose MCP tool call aborted or timed out mid-turn while
   * still waiting on the operator. Flushed to a durable to-do card when the
   * turn ends without operator cancellation, so a 60-minute timeout never
   * silently erases the request.
   */
  private readonly abortedForgeApprovals = new AbortedForgeApprovalTracker();

  /**
   * `preflight` names the repository on an approval card, fills in what the
   * call would otherwise infer (a pull request's head), and fails a bad call
   * before asking.
   */
  setForgePrToolHandler(handler: ForgePrToolHandler, preflight?: ForgePrToolPreflight, attachedReview?: AttachedReviewHandler): void {
    this.forgePrToolHandler = handler;
    this.forgePrToolPreflight = preflight;
    this.attachedReviewHandler = attachedReview;
  }

  setForgeToolPolicyResolver(resolve: () => ForgeAgentToolPolicy): void {
    this.forgeToolPolicyResolver = resolve;
  }

  /** Saves the project rule an approval card's "Always allow" option chose. */
  setForgeToolRuleWriter(write: ForgeToolRuleWriter): void {
    this.forgeToolRuleWriter = write;
  }

  /** Names a repository's project as the Directories lens does. */
  setForgeProjectLabelResolver(resolve: (repository: string) => Promise<string | undefined>): void {
    this.forgeProjectLabelResolver = resolve;
  }

  resolveForgeToolPolicy(): ForgeAgentToolPolicy {
    try {
      return this.forgeToolPolicyResolver?.() ?? DEFAULT_FORGE_AGENT_TOOL_POLICY;
    } catch (error) {
      // An unreadable policy must not widen access: treat the family as off.
      backendRegistryLog.warn("could not read forge tool policy", { error: String(error) });
      return { ...DEFAULT_FORGE_AGENT_TOOL_POLICY, enabled: false };
    }
  }

  /** Refuses a call the operator's policy removed, even from a turn holding an older schema. */
  private assertForgeToolAllowed(group: ForgeAgentToolGroup, tool: string): ForgeAgentToolAccess {
    const policy = this.resolveForgeToolPolicy();
    if (!policy.enabled) {
      throw new ForgeReadError("tools_disabled", `Forge tools are off in Settings → Git → Agent forge tools, so ${tool} is unavailable. Ask the operator to turn them on; do not work around the setting with the gh or glab CLI.`);
    }
    const access = policy.access[group];
    if (access === "off") {
      throw new ForgeReadError("tools_disabled", `${FORGE_AGENT_TOOL_GROUP_LABELS[group]} is Off in Settings → Git → Agent forge tools, so ${tool} is unavailable. Ask the operator to change the setting; do not work around it with the gh or glab CLI.`);
    }
    return access;
  }

  readonly gatedForgeReadHandler: ForgeReadHandler = async (operation, args, context) => {
    context = this.resolveTaskMonitorForgeContext(context, true);
    this.assertForgeToolAllowed("read", operation);
    if (!this.forgeReadHandler) throw new ForgeReadError("unavailable", "Forge read tools are unavailable on this instance.");
    return await this.forgeReadHandler(operation, args, context);
  };

  readonly gatedForgePrToolHandler = async (
    operation: ForgePrToolOperation,
    args: ForgePrToolArgs,
    context: AgentToolCallContext,
    onApprovalDelivered?: () => void,
  ): Promise<unknown> => {
    const group = forgePrToolGroup(operation, args);
    context = this.resolveTaskMonitorForgeContext(context, group === "read");
    this.assertForgeToolAllowed(group, operation);
    let target = args;
    let notes: ForgeWriteApprovalNotes | undefined;
    if (group !== "read") {
      this.assertForgeWriteTurn(operation, context);
      // Settle the call before asking: an approved call that then fails on its
      // arguments makes the agent retry and the operator approve it twice.
      const prepared = this.forgePrToolPreflight ? await this.forgePrToolPreflight(operation, args, context) : undefined;
      const repository = prepared?.repository ?? args.repository;
      let settled = prepared?.args ?? args;
      if (operation === "merge_pull_request") {
        const asyncRequest = await this.maybeRequestAsyncPullRequestMerge(
          settled, context, repository, prepared?.mergeQueue,
        );
        if (asyncRequest.requested) return asyncRequest.result;
        notes = asyncRequest.notes;
      } else {
        const handbackPrompt = prepared?.factoryHandback?.requireApproval === false
          ? undefined
          : prepared?.factoryHandback?.message;
        const approval = await this.approveForgeToolWrite(operation, settled, context, group, repository,
          prepared?.mergeMethods, prepared?.mergeQueue, onApprovalDelivered, handbackPrompt);
        if (prepared?.factoryHandback) {
          this.assertForgeWriteTurn(operation, context);
          context.signal?.throwIfAborted();
          return withForgeApprovalNotes(await prepared.factoryHandback.run(), approval.notes);
        }
        notes = approval.notes;
        // The operator's pick from the merge menu replaces the settled method.
        if (approval.mergeMethod) settled = { ...settled, method: approval.mergeMethod };
      }
      // Act exactly where the card said, even if the thread's remotes or branch change while it waits.
      target = repository ? { ...settled, repository } : settled;
    }
    if (!this.forgePrToolHandler) throw new ForgeReadError("unavailable", "Forge tools are unavailable on this instance.");
    const result = withForgeApprovalNotes(await this.forgePrToolHandler(operation, target, context), notes);
    if (operation === "merge_pull_request" && args.notifyOnMerge === true) {
      return await this.attachOptionalMergeWatch(result, target, context, target.repository);
    }
    if (operation === "plan_stack_operation" && result && typeof result === "object") {
      const repository = (await this.forgePrToolPreflight?.(operation, args, context))?.repository ?? args.repository;
      const identity = await this.resolveForgeAgentIdentity(context);
      const { level } = resolveForgeAgentToolAccess(this.resolveForgeToolPolicy(), "stacks", repository, identity);
      return { ...result, approval: level === "off" ? "disabled" : "none" };
    }
    if (operation === "create_pull_request") return await this.attachCreatedPullRequest(result, context);
    return result;
  };

  /** Link a PR the agent just opened, so its chip and status appear without a branch lookup. */
  private async attachCreatedPullRequest(result: unknown, context: AgentToolCallContext): Promise<unknown> {
    const url = readRecord(result)?.url;
    if (typeof url !== "string") return result;
    try {
      // The forge just returned this URL, so it already names the repository.
      const attached = await this.handleAttachThreadPullRequestInspectionRequest(
        { backend: context.backend, threadId: context.threadId, url },
        { forgeUrl: true },
      );
      return { ...readRecord(result), attachedToThread: attached.ok };
    } catch (error) {
      backendRegistryLog.warn("could not attach created pull request", { threadId: context.threadId, error: String(error) });
      return { ...readRecord(result), attachedToThread: false };
    }
  }

  /**
   * Which agent is making a forge call, from PwrAgent's own records and never
   * from the call's arguments. A Codex thread's provider is the one Codex
   * reported, configured in PwrAgent or not; `openai` is the default. A
   * provider Codex has not reported is unknown, never assumed to be the
   * default, so a Codex rule can restrict that thread but not loosen it. A
   * model that cannot be read is unknown, so rules naming a model do not
   * apply, while agent and provider rules still do.
   */
  private async resolveForgeAgentIdentity(context: Pick<AgentToolCallContext, "backend" | "threadId">): Promise<ForgeAgentIdentity> {
    const { backend, threadId } = context;
    let codexModelProvider: string | undefined;
    let codexModelProviderKnown = false;
    if (backend === "codex") {
      try {
        // A configured provider is reported too; the second read covers a
        // client that only tracks those.
        const reported = this.context.providers.codex.reportedModelProviderForThread?.(threadId)
          ?? this.context.providers.codex.modelProviderForThread?.(threadId);
        if (reported?.trim()) {
          codexModelProvider = reported.trim();
          codexModelProviderKnown = true;
        }
      } catch (error) {
        backendRegistryLog.warn("could not read the thread's Codex model provider for forge rules", { threadId, error: String(error) });
      }
    }
    let model: string | undefined;
    try {
      if (isAcpBackendId(backend)) {
        model = this.context.providers.acp.getSession(backend, threadId)?.acpRuntime?.currentModelId?.trim() || undefined;
      }
      if (model === undefined) {
        // The default desktop adapter uses the shared owner port. Older injected
        // overlay adapters can still supply the desktop model projection.
        const metadata = this.context.stores.threads.getThreadMetadata
          ? await this.context.stores.threads.getThreadMetadata({ backend, threadId })
          : await this.context.stores.threads.getThreadOverlayState({ backend, threadId });
        model = metadata?.model?.trim() || undefined;
      }
    } catch (error) {
      model = undefined;
      backendRegistryLog.warn("could not read the thread's model for forge rules", { backend, threadId, error: String(error) });
    }
    if (backend === "codex" && model) {
      // A qualified id names the provider; rules compare the bare model id.
      const parsed = parseCodexProviderModelId(model);
      if (!codexModelProviderKnown && parsed.providerId) {
        codexModelProvider = parsed.providerId;
        codexModelProviderKnown = true;
      }
      model = parsed.model || undefined;
    }
    return {
      backend,
      ...(codexModelProvider ? { codexModelProvider } : {}),
      ...(backend === "codex" && !codexModelProviderKnown ? { codexModelProviderUnknown: true } : {}),
      ...(model ? { model } : {}),
    };
  }

  /** Resolves effective forge pull-request access for preview/display without mutating policy. */
  async resolveOperatorPullRequestAccess(
    threadId: string, repository: ForgeRepository, backend: AppServerBackendKind = "codex",
    group: "pull_requests" | "approve_merge" = "pull_requests",
  ): Promise<ForgeAgentToolAccess> {
    const identity = await this.resolveForgeAgentIdentity({ backend, threadId });
    return resolveForgeAgentToolAccess(this.resolveForgeToolPolicy(), group, repository, identity).level;
  }

  /** The local operator's confirmation supplies consent for Ask and Auto. Settings still bind. */
  async prepareOperatorPullRequestPolicy(
    threadId: string, repository: ForgeRepository, backend: AppServerBackendKind = "codex",
    group: "pull_requests" | "approve_merge" = "pull_requests",
  ): Promise<() => void> {
    const identity = await this.resolveForgeAgentIdentity({ backend, threadId });
    return () => {
      const access = resolveForgeAgentToolAccess(this.resolveForgeToolPolicy(), group, repository, identity);
      if (access.level === "off") {
        const action = group === "approve_merge" ? "merging" : "opening";
        throw new ForgeReadError("tools_disabled", `Settings → Git → Agent forge tools does not permit ${action} a pull request for this project and implementation thread.`);
      }
    };
  }

  async prepareFactoryStandingForgePolicy(
    threadId: string, repository: ForgeRepository, group: "pull_requests" | "approve_merge",
    backend: AppServerBackendKind = "codex",
  ): Promise<() => void> {
    const identity = await this.resolveForgeAgentIdentity({ backend, threadId });
    return () => {
      const { level } = resolveForgeAgentToolAccess(this.resolveForgeToolPolicy(), group, repository, identity);
      if (level !== "allow") {
        throw new ForgeReadError("approval_required", `Settings → Git → Agent forge tools requires an operator for ${FORGE_AGENT_TOOL_GROUP_LABELS[group]} (${level}).`);
      }
    };
  }

  /** `ruleRepositoryProjectLabel` for a forge call's repository. */
  private async forgeProjectLabel(repository: ForgeRepository | undefined): Promise<string | undefined> {
    if (!repository) return undefined;
    const fallback = `${repository.owner}/${repository.repo}`;
    const key = normalizeForgeRuleRepository(repository);
    return key ? await this.ruleRepositoryProjectLabel(key, fallback) : fallback;
  }

  /** Display names for rule wording: installed ACP agents and Codex model providers. */
  private forgeAgentRuleNames(): ForgeAgentRuleNames {
    return {
      acpAgent: (registryId) => {
        const backendId = `acp:${registryId}`;
        return isAcpBackendId(backendId) ? this.context.providers.acp.getInstalledAgent(backendId)?.name : undefined;
      },
      codexModelProvider: (providerId) => {
        try {
          return this.host().resolveCodexModelProvidersFn().find((provider) => provider.id === providerId)?.name;
        } catch {
          return undefined;
        }
      },
    };
  }

  /**
   * The operator's consent for one GitHub write. The level comes from the
   * most specific project rule for this repository and agent, else the
   * group's setting. Plan turns refuse every write before considering the
   * level. `allow` runs; `auto` follows the turn's approval mode
   * (see `forgeAutoRunsWithoutApproval`); otherwise the shipped MCP approval
   * card asks. Automations cannot answer, so they are refused with the
   * setting to change.
   */
  private async approveForgeToolWrite(
    operation: ForgePrToolOperation,
    args: ForgePrToolArgs,
    context: AgentToolCallContext,
    group: ForgeAgentToolGroup,
    repository?: ForgeRepository,
    mergeMethods?: ForgePrToolPreflightResult["mergeMethods"],
    mergeQueue?: ForgePrToolPreflightResult["mergeQueue"],
    onApprovalDelivered?: () => void,
    handback?: string,
  ): Promise<{ notes?: ForgeWriteApprovalNotes; mergeMethod?: ThreadTodoMergeMethod }> {
    this.assertForgeWriteTurn(operation, context);
    const identity = await this.resolveForgeAgentIdentity(context);
    const resolution = resolveForgeAgentToolAccess(this.resolveForgeToolPolicy(), group, repository, identity);
    const access = resolution.level;
    const stackInterrupt = operation === "manage_stack_operation" && args.action === "interrupt";
    const forceApprovalInAuto = operation === "delete_pull_request_artifact";
    const rule = resolution.source === "project_rule" ? resolution.rule : undefined;
    // What the agent reads names the repository; what the operator reads
    // names the project, as the sidebar and Settings do.
    const wording = {
      ...(repository ? { projectLabel: `${repository.owner}/${repository.repo}` } : {}),
      names: this.forgeAgentRuleNames(),
    };
    if (access === "off") {
      if (rule) {
        throw new ForgeReadError("tools_disabled", `${forgeAgentToolRuleOffMessage(rule, group, wording)} Do not work around it with the gh or glab CLI.`);
      }
      // The setting changed while the call was prepared.
      this.assertForgeToolAllowed(group, operation);
      throw new ForgeReadError("tools_disabled", `${FORGE_AGENT_TOOL_GROUP_LABELS[group]} is Off in Settings → Git → Agent forge tools, so ${operation} is unavailable.`);
    }
    if (access === "allow" && !stackInterrupt && !handback) {
      if (!rule) return {};
      const description = forgeAgentToolRuleDescription(rule, wording);
      backendRegistryLog.info("running forge write allowed by a project rule", {
        backend: context.backend,
        threadId: context.threadId,
        turnId: context.turnId,
        operation,
        rule: description,
      });
      return { notes: { approval: { source: FORGE_AGENT_RULE_APPROVAL_SOURCE, rule: description } } };
    }
    const signal = context.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const label = FORGE_AGENT_TOOL_GROUP_LABELS[group];
    const levelName = access === "auto" ? "Auto" : "Ask";
    const requestId = `${FORGE_TOOL_REQUEST_ID_PREFIX}${randomUUID()}`;
    const forge = repository?.provider === "gitlab" ? "GitLab" : "GitHub";
    // Comment-sized changes may be granted for the conversation; opening,
    // editing, approving and merging are always one call at a time.
    const sessionGrant = group === "comments" || group === "issues";
    const grantNote = sessionGrant
      ? " A conversation grant lasts until PwrAgent restarts or the setting changes."
      : " This allows this call only.";
    const meta: Record<string, unknown> = {
      pwragent_approval_kind: "mcp_tool_call",
      ...(sessionGrant ? { persist: ["session"] } : {}),
      ...(repository ? { connector_name: `${repository.owner}/${repository.repo}` } : {}),
      ...(group === "approve_merge" || group === "stack_publish" || operation === "delete_pull_request_artifact" ? { riskLevel: "high" } : {}),
      // `subtitle` is set below, once the call is known to need a card.
      tool_params_display: forgeToolParamsDisplay(args),
    };
    const notification: AppServerPendingRequestNotification = {
      method: "mcpServer/elicitation/request",
      params: {
        threadId: context.threadId,
        turnId: context.turnId ?? "",
        requestId,
        serverName: forge,
        mode: "form",
        message: handback ?? (stackInterrupt ? "Interrupt the running layer turns waiting on this stack operation?"
          : forgeToolApprovalMessage(operation, args, repository?.provider ?? "github", mergeQueue)),
        requestedSchema: { type: "object", properties: {} },
        _meta: meta,
      },
    };
    const automation = this.host().findHeadlessAutomationTurnForRequest(context.backend, notification);
    if (!handback && !stackInterrupt && !forceApprovalInAuto && access === "auto" && await this.forgeAutoRunsWithoutApproval(group, context, automation)) {
      signal.throwIfAborted();
      backendRegistryLog.info("running Auto forge write without an approval card", {
        backend: context.backend,
        threadId: context.threadId,
        turnId: context.turnId,
        operation,
        ...(rule ? { rule: forgeAgentToolRuleDescription(rule, wording) } : {}),
      });
      return {};
    }
    if (automation && handback) {
      throw new ForgeReadError("approval_required", "Request this PR in the owning thread with an operator present to confirm it once.");
    }
    if (automation) {
      throw new ForgeReadError("approval_required", rule
        ? `${forgeAgentToolRuleSentence(rule, group, access, wording)} An automation cannot answer an approval. The operator can set the rule to Allow in Settings → Git → Agent forge tools.`
        : resolution.source === "unreadable_rule"
          ? `${forgeAgentToolUnreadableRuleSentence(resolution.repository, group, wording)} An automation cannot answer an approval.`
          : `${label} is set to ${levelName} in Settings → Git → Agent forge tools, and an automation cannot answer an approval. The operator can set it to Allow.`);
    }
    if (!context.turnId && operation !== "publish_stack_layer") {
      throw new ForgeReadError("approval_required", `${label} needs the operator's approval, which requires an active turn.`);
    }
    const sessionKey = JSON.stringify([context.backend, context.threadId]);
    // A grant covers one tool in one repository, never every repository the
    // thread links, and ends when the level that asked, or the rule that set
    // it, changes.
    const grantTarget = `${operation}\u0000${repository ? repositoryKey(repository) : ""}`;
    const grantKey = `${group}:${access}${rule
      ? `:${rule.repository}:${forgeAgentRuleAgentKey(rule.agent)}`
      : resolution.source === "unreadable_rule" ? ":unreadable" : ""}`;
    if (sessionGrant && this.forgeToolSessionApprovals.get(sessionKey)?.get(grantTarget) === grantKey) return {};
    const cardWording = { ...wording, projectLabel: await this.forgeProjectLabel(repository) };
    signal.throwIfAborted();
    meta.subtitle = handback ? "Only this PR. No step is marked passed and no future permission changes."
      : forceApprovalInAuto && access === "auto"
      ? `Deleting a pull request artifact permanently removes all its versions, so Auto still asks.${grantNote}`
      : rule
        ? `${forgeAgentToolRuleSentence(rule, group, access, cardWording)}${grantNote}`
        : resolution.source === "unreadable_rule"
          ? `${forgeAgentToolUnreadableRuleSentence(resolution.repository, group, cardWording)}${grantNote}`
          : `${label} is set to ${levelName} in Settings → Git → Agent forge tools.${grantNote}`;
    // "Always allow" choices for this card. Only offered options can be
    // chosen, and only for this request.
    const ruleRepository = repository ? normalizeForgeRuleRepository(repository) : undefined;
    const rememberOptions = ruleRepository && !stackInterrupt && !handback
      ? buildForgeApprovalRememberOptions({
        group,
        repository: ruleRepository,
        identity,
        resolution,
        automation: false,
        projectLabel: cardWording.projectLabel,
        names: cardWording.names,
      })
      : [];
    if (rememberOptions.length > 0) meta[FORGE_APPROVAL_REMEMBER_OPTIONS_META_KEY] = rememberOptions;
    // A merge names its method on the button and offers the others, as a
    // to-do merge card does. The settled method is the button's.
    const offeredMergeMethods = mergeMethods && args.method && mergeMethods.offered.includes(args.method)
      ? mergeMethods.offered
      : undefined;
    // A queue picks its own method: the card asks to add the PR to it instead.
    if (mergeQueue) {
      meta[FORGE_APPROVAL_MERGE_QUEUE_META_KEY] = mergeQueue satisfies ForgeApprovalMergeQueue;
    } else if (offeredMergeMethods && args.method) {
      meta[FORGE_APPROVAL_MERGE_METHODS_META_KEY] = {
        selected: args.method,
        methods: offeredMergeMethods,
      } satisfies ForgeApprovalMergeMethods;
    }
    const key = buildPendingRequestKey({ backend: context.backend, threadId: context.threadId, requestId });
    type Approval = {
      grant: "once" | "session";
      remember?: ForgeApprovalRememberOptionId;
      mergeMethod?: ThreadTodoMergeMethod;
    } | false;
    const approved = await new Promise<Approval>((resolve, reject) => {
      let notifiedDelivery = false;
      let settledByResponse = false;
      const confirmDelivery = (): void => {
        if (notifiedDelivery) return;
        notifiedDelivery = true;
        onApprovalDelivered?.();
      };
      const finish = (value: Approval, error?: unknown): void => {
        signal.removeEventListener("abort", aborted);
        this.host().pendingServerRequests.delete(key);
        if (error) reject(error);
        else resolve(value);
      };
      const aborted = (): void => {
        const wasPending = this.host().pendingServerRequests.has(key);
        finish(false, signal.reason);
        void this.context.emit({ backend: context.backend, notification: {
          method: "serverRequest/resolved", params: { threadId: context.threadId, turnId: context.turnId, requestId },
        } }).catch(() => undefined);
        if (wasPending && !settledByResponse) {
          this.recordAbortedForgeApproval(context.backend, context.threadId, context.turnId, notification);
        }
      };
      this.host().pendingServerRequests.set(key, {
        backend: context.backend, notification,
        resolve: (response) => {
          if (signal.aborted) { aborted(); return; }
          settledByResponse = true;
          // A response can arrive before dispatch to all subscribers finishes.
          confirmDelivery();
          const accepted = Boolean(response && "action" in response && response.action === "accept");
          if (!accepted) { finish(false); return; }
          const responseMeta = response && "_meta" in response ? readRecord(response._meta) : undefined;
          const choice = readForgeApprovalRememberChoice(responseMeta);
          const remember = choice && rememberOptions.some((option) => option.id === choice) ? choice : undefined;
          if (choice && !remember) {
            backendRegistryLog.warn("ignoring a forge remember choice this card did not offer", { threadId: context.threadId, requestId, choice });
          }
          const pickedMethod = readForgeApprovalMergeMethodChoice(responseMeta);
          const mergeMethod = pickedMethod && offeredMergeMethods?.includes(pickedMethod) ? pickedMethod : undefined;
          if (pickedMethod && !mergeMethod) {
            backendRegistryLog.warn("ignoring a merge method this card did not offer", { threadId: context.threadId, requestId, method: pickedMethod });
          }
          finish({
            grant: sessionGrant && responseMeta?.persist === "session" ? "session" : "once",
            ...(remember ? { remember } : {}),
            ...(mergeMethod ? { mergeMethod } : {}),
          });
        },
        reject: (error) => finish(false, error),
      });
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) { aborted(); return; }
      void this.context.emit({ backend: context.backend, notification }).then(() => {
        if (this.host().pendingServerRequests.has(key)) confirmDelivery();
      }, (error) => finish(false, error));
    });
    if (!approved) throw new ForgeReadError("declined", `The operator declined ${operation}. Do not retry it or use the gh or glab CLI instead; ask what they want changed.`);
    if (approved.grant === "session") {
      const grants = this.forgeToolSessionApprovals.get(sessionKey) ?? new Map<string, string>();
      grants.set(grantTarget, grantKey);
      this.forgeToolSessionApprovals.set(sessionKey, grants);
    }
    if (approved.mergeMethod) {
      // A pick from the menu is the operator's preference for the project,
      // whether or not this merge succeeds, as on a to-do card.
      try {
        mergeMethods?.remember?.(approved.mergeMethod);
      } catch (error) {
        backendRegistryLog.warn("could not remember a merge method pick", { threadId: context.threadId, error: String(error) });
      }
    }
    const merge = approved.mergeMethod ? { mergeMethod: approved.mergeMethod } : {};
    if (!approved.remember || !ruleRepository || !isForgeApprovalRememberGroup(group)) return merge;
    return {
      ...merge,
      notes: {
        rememberedRule: await this.rememberForgeApprovalRule(approved.remember, {
          group, repository: ruleRepository, identity, context, wording,
        }),
      },
    };
  }

  /**
   * Policy check for `merge_pull_request`. When policy allows immediate
   * execution (`allow`, or `auto` in Full Access), returns `{ requested: false }`
   * so the merge runs synchronously. Whenever operator approval is required,
   * raises a durable Merge to-do card and returns immediately instead of
   * blocking the turn on a synchronous elicitation that would vanish on timeout.
   */
  private async maybeRequestAsyncPullRequestMerge(
    args: ForgePrToolArgs,
    context: AgentToolCallContext,
    repository?: ForgeRepository,
    mergeQueue?: ForgePrToolPreflightResult["mergeQueue"],
  ): Promise<
    | { requested: false; notes?: ForgeWriteApprovalNotes }
    | { requested: true; result: Record<string, unknown> }
  > {
    this.assertForgeWriteTurn("merge_pull_request", context);
    const group: ForgeAgentToolGroup = "approve_merge";
    const identity = await this.resolveForgeAgentIdentity(context);
    const resolution = resolveForgeAgentToolAccess(this.resolveForgeToolPolicy(), group, repository, identity);
    const access = resolution.level;
    const rule = resolution.source === "project_rule" ? resolution.rule : undefined;
    const wording = {
      ...(repository ? { projectLabel: `${repository.owner}/${repository.repo}` } : {}),
      names: this.forgeAgentRuleNames(),
    };
    if (access === "off") {
      if (rule) {
        throw new ForgeReadError("tools_disabled", `${forgeAgentToolRuleOffMessage(rule, group, wording)} Do not work around it with the gh or glab CLI.`);
      }
      this.assertForgeToolAllowed(group, "merge_pull_request");
      throw new ForgeReadError("tools_disabled", `${FORGE_AGENT_TOOL_GROUP_LABELS[group]} is Off in Settings → Git → Agent forge tools, so merge_pull_request is unavailable.`);
    }
    if (access === "allow") {
      if (!rule) return { requested: false };
      const description = forgeAgentToolRuleDescription(rule, wording);
      backendRegistryLog.info("running forge write allowed by a project rule", {
        backend: context.backend,
        threadId: context.threadId,
        turnId: context.turnId,
        operation: "merge_pull_request",
        rule: description,
      });
      return { requested: false, notes: { approval: { source: FORGE_AGENT_RULE_APPROVAL_SOURCE, rule: description } } };
    }
    const signal = context.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const label = FORGE_AGENT_TOOL_GROUP_LABELS[group];
    const levelName = access === "auto" ? "Auto" : "Ask";
    const probeNotification: AppServerPendingRequestNotification = {
      method: "mcpServer/elicitation/request",
      params: {
        threadId: context.threadId,
        turnId: context.turnId ?? "",
        requestId: `${FORGE_TOOL_REQUEST_ID_PREFIX}probe`,
        serverName: repository?.provider === "gitlab" ? "GitLab" : "GitHub",
        mode: "form",
        message: "",
        requestedSchema: { type: "object", properties: {} },
      },
    };
    const automation = this.host().findHeadlessAutomationTurnForRequest(context.backend, probeNotification);
    if (access === "auto" && await this.forgeAutoRunsWithoutApproval(group, context, automation)) {
      signal.throwIfAborted();
      backendRegistryLog.info("running Auto forge write without an approval card", {
        backend: context.backend,
        threadId: context.threadId,
        turnId: context.turnId,
        operation: "merge_pull_request",
        ...(rule ? { rule: forgeAgentToolRuleDescription(rule, wording) } : {}),
      });
      return { requested: false };
    }
    if (automation) {
      throw new ForgeReadError("approval_required", rule
        ? `${forgeAgentToolRuleSentence(rule, group, access, wording)} An automation cannot answer an approval. The operator can set the rule to Allow in Settings → Git → Agent forge tools.`
        : resolution.source === "unreadable_rule"
          ? `${forgeAgentToolUnreadableRuleSentence(resolution.repository, group, wording)} An automation cannot answer an approval.`
          : `${label} is set to ${levelName} in Settings → Git → Agent forge tools, and an automation cannot answer an approval. The operator can set it to Allow.`);
    }
    const todos = this.host().threadTodoHandler;
    if (!todos) {
      throw new ForgeReadError("unavailable", "Requesting operator merge approval requires PwrAgent to-dos on this instance.");
    }
    const number = args.number!;
    const gitlab = repository?.provider === "gitlab";
    const prRef = `${gitlab ? "!" : "#"}${number}`;
    const prUrl = repository
      ? gitlab
        ? `https://${repository.host}/${repository.owner}/${repository.repo}/-/merge_requests/${number}`
        : `https://${repository.host}/${repository.owner}/${repository.repo}/pull/${number}`
      : String(number);
    const todoKey = buildForgeMergeTodoKey(repository, number);
    const queueNoun = mergeQueue
      ? (mergeQueue.kind === "merge_train" ? "merge train" : "merge queue")
      : undefined;
    const title = queueNoun
      ? `Add ${prRef} to ${queueNoun}`
      : `Merge ${prRef}`;
    const repoLabel = repository ? `${repository.owner}/${repository.repo}` : undefined;
    const shortSha = args.expectedHeadSha ? args.expectedHeadSha.slice(0, 7) : undefined;
    const notifyOnMerge = args.notifyOnMerge === true;
    const detailParts = [
      repoLabel ? `Requested for ${repoLabel} ${prRef}${shortSha ? ` at ${shortSha}` : ""}.` : `Requested for ${prRef}${shortSha ? ` at ${shortSha}` : ""}.`,
      queueNoun
        ? `Target${mergeQueue?.baseRef ? ` (${mergeQueue.baseRef})` : ""} uses a ${queueNoun}; merging enqueues the PR.`
        : args.method ? `Suggested method: ${args.method}.` : undefined,
      notifyOnMerge ? "This thread will wake when the PR merges or closes." : undefined,
      args.commitTitle ? `Commit title: ${args.commitTitle}` : undefined,
      args.commitMessage !== undefined
        ? `Commit message: ${args.commitMessage.length === 0 ? "(empty)" : args.commitMessage}`
        : undefined,
    ].filter((part): part is string => Boolean(part));
    const detail = clipForgeMergeTodoDetail(detailParts.join(" "));
    const raised = await todos.add(
      {
        backend: context.backend,
        threadId: context.threadId,
        ...(context.turnId ? { turnId: context.turnId } : {}),
        bypassMergeOfferGate: true,
      },
      {
        key: todoKey,
        title,
        detail,
        action: {
          type: "merge_pull_request",
          pullRequest: prUrl,
          ...(args.expectedHeadSha ? { expectedHeadSha: args.expectedHeadSha } : {}),
          ...(args.commitTitle ? { commitTitle: args.commitTitle } : {}),
          ...(args.commitMessage !== undefined ? { commitMessage: args.commitMessage } : {}),
        },
      },
    );
    let watchArmed = false;
    let watchId: string | undefined;
    let watchError: string | undefined;
    if (notifyOnMerge) {
      const watch = await this.armOptionalMergeWatch(context, prUrl);
      watchArmed = watch.watchArmed;
      watchId = watch.watchId;
      watchError = watch.watchError;
    }
    backendRegistryLog.info("raised durable merge to-do instead of blocking approval", {
      backend: context.backend,
      threadId: context.threadId,
      turnId: context.turnId,
      number,
      todoId: raised.todo.id,
      notifyOnMerge,
      watchArmed,
    });
    return {
      requested: true,
      result: {
        status: "approval_requested",
        merged: false,
        queued: false,
        number,
        url: prUrl,
        ...(repository ? { repository } : {}),
        ...(args.expectedHeadSha ? { expectedHeadSha: args.expectedHeadSha } : {}),
        ...(mergeQueue ? { mergeQueue } : args.method ? { method: args.method } : {}),
        todoId: raised.todo.id,
        todoKey,
        notifyOnMerge,
        watchArmed,
        ...(watchId ? { watchId } : {}),
        ...(watchError ? { watchError } : {}),
        nextStep: notifyOnMerge && watchArmed
          ? "A durable Merge card was raised for the operator and a PR merge watch is armed. Finish any unrelated work and end your turn; PwrAgent will wake this thread when the PR merges or closes. Do not poll or retry merge_pull_request."
          : notifyOnMerge
            ? "A durable Merge card was raised for the operator, but arming the PR merge watch did not succeed (see watchError). No merge notification is guaranteed. For a secondary github.com PR, use attach_thread_pull_request and manage_thread_dependencies with merge_build and the exact prUrl to resume after merge checks. Do not poll or retry merge_pull_request."
            : "A durable Merge card was raised for the operator. Finish any unrelated work and end your turn; this thread will not be woken when it merges (pass notifyOnMerge: true or arm watch_thread_pull_request if you have post-merge follow-up work). Do not poll or retry merge_pull_request.",
      },
    };
  }

  /** Arms a durable `merged` + `closed` PR watch when `notifyOnMerge: true` was requested. */
  private async armOptionalMergeWatch(
    context: AgentToolCallContext,
    prUrl: string,
  ): Promise<{ watchArmed: boolean; watchId?: string; watchError?: string }> {
    if (!this.threadPullRequestWatchToolHandler) {
      return { watchArmed: false, watchError: "PR merge watches are unavailable on this instance." };
    }
    try {
      const response = await this.threadPullRequestWatchToolHandler({
        backend: context.backend,
        threadId: context.threadId,
        action: "watch",
        url: prUrl,
        notifyOn: ["merged", "closed"],
      });
      if (!response.ok) {
        return { watchArmed: false, watchError: response.error?.message ?? "Could not arm PR merge watch." };
      }
      const watch = readRecord(readRecord(response.data)?.pullRequestWatch);
      const armed = watch?.armed === true;
      const watchId = typeof watch?.watchId === "string" ? watch.watchId : undefined;
      const message = typeof watch?.message === "string" ? watch.message : undefined;
      return {
        watchArmed: armed,
        ...(watchId ? { watchId } : {}),
        ...(!armed && message ? { watchError: message } : {}),
      };
    } catch (error) {
      return { watchArmed: false, watchError: error instanceof Error ? error.message : String(error) };
    }
  }

  /** When an immediately-allowed merge enters a queue/train and `notifyOnMerge: true`, arm the merge watch. */
  private async attachOptionalMergeWatch(
    result: unknown,
    args: ForgePrToolArgs,
    context: AgentToolCallContext,
    repository?: ForgeRepository,
  ): Promise<unknown> {
    const record = readRecord(result);
    if (!record || record.merged === true) return result;
    if (record.queued !== true && record.autoMergeEnabled !== true && record.pending !== true) return result;
    const prUrl = typeof record.url === "string"
      ? record.url
      : repository && args.number
        ? (repository.provider === "gitlab"
          ? `https://${repository.host}/${repository.owner}/${repository.repo}/-/merge_requests/${args.number}`
          : `https://${repository.host}/${repository.owner}/${repository.repo}/pull/${args.number}`)
        : undefined;
    if (!prUrl) return result;
    const watch = await this.armOptionalMergeWatch(context, prUrl);
    return {
      ...record,
      notifyOnMerge: true,
      watchArmed: watch.watchArmed,
      ...(watch.watchId ? { watchId: watch.watchId } : {}),
      ...(watch.watchError ? { watchError: watch.watchError } : {}),
    };
  }

  private recordAbortedForgeApproval(
    backend: AppServerBackendKind,
    threadId: string,
    turnId: string | undefined,
    notification: AppServerPendingRequestNotification,
  ): void {
    // Turnless approvals (background `publish_stack_layer`) have no agent turn
    // and cannot be retried by replying to the thread.
    if (!turnId) return;
    this.abortedForgeApprovals.record(backend, threadId, turnId, notification);
  }

  /**
   * Save the project rule an approval card's "Always allow" option chose,
   * before the approved call runs. The operator approved the call either
   * way, so a failed save is reported and the call still runs once.
   */
  private async rememberForgeApprovalRule(
    optionId: ForgeApprovalRememberOptionId,
    request: {
      group: ForgeAgentToolRuleGroup;
      repository: string;
      identity: ForgeAgentIdentity;
      context: AgentToolCallContext;
      wording: { projectLabel?: string; names: ForgeAgentRuleNames };
    },
  ): Promise<NonNullable<ForgeWriteApprovalNotes["rememberedRule"]>> {
    const { group, repository, identity, context, wording } = request;
    const agent = forgeApprovalRememberRuleAgent(optionId, identity);
    const rule = agent
      ? forgeAgentToolRuleDescription({ repository, agent }, wording)
      : `${wording.projectLabel ?? forgeRuleRepositoryLabel(repository)} rule`;
    try {
      if (!agent) throw new Error("This agent cannot be named in a project rule.");
      if (!this.forgeToolRuleWriter) throw new Error("Project rules cannot be saved on this instance.");
      await this.forgeToolRuleWriter({ repository, agent, group, level: "allow" });
      backendRegistryLog.info("saved a forge project rule from an approval card", {
        backend: context.backend,
        threadId: context.threadId,
        group,
        rule,
      });
      return { rule, saved: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      backendRegistryLog.warn("could not save a forge project rule from an approval card", {
        backend: context.backend,
        threadId: context.threadId,
        group,
        rule,
        error: message,
      });
      return { rule, saved: false, error: `The operator approved this call, but the rule could not be saved, so later calls still ask: ${message}` };
    }
  }

  /**
   * A forge card the agent's turn outlived. Ending the turn cancels the call
   * and withdraws the card, yet the agent's answer may still ask the operator
   * to approve it, so the thread keeps a reminder of what was asked.
   */
  async raiseWithdrawnForgeApprovalTodo(
    backend: AppServerBackendKind,
    threadId: string,
    requests: AppServerPendingRequestNotification[],
  ): Promise<void> {
    const asked = requests.flatMap((request) => {
      const params = readRecord(request.params);
      const target = readRecord(params?._meta)?.connector_name;
      return typeof params?.message === "string"
        ? [`“${params.message}”${typeof target === "string" ? ` for ${target}` : ""}`]
        : [];
    });
    const todos = this.host().threadTodoHandler;
    if (!todos || asked.length === 0) return;
    const serverName = readRecord(requests[0]?.params)?.serverName;
    const forge = typeof serverName === "string" ? serverName : "forge";
    try {
      await todos.add({ backend, threadId }, {
        key: FORGE_APPROVAL_WITHDRAWN_TODO_KEY,
        title: `Reply to retry the withdrawn ${forge} request`,
        detail: `The agent asked ${asked.join(" and ")}. Its turn ended before you answered, so the request was withdrawn and nothing ran.`,
      });
    } catch (error) {
      backendRegistryLog.warn("could not raise a withdrawn forge approval to-do", { backend, threadId, error: String(error) });
    }
  }

  private assertPeerForgeRead(request: ForgeReadRequest): void {
    validateForgeReadArgs(request.operation, request.args);
    // This instance's operator decides whether its threads' forge data is read, from here or a peer.
    this.assertForgeToolAllowed("read", request.operation);
    if (!isAppServerBackendKind(request.backend) || !request.threadId || request.args.instanceId) throw new ForgeReadError("invalid_arguments", "Federated forge reads require a local thread target.");
  }

  readAttachedReview(request: AttachedReviewRead, signal: AbortSignal): Promise<unknown> {
    if (request.operation === "get_commit_checks") {
      this.assertPeerForgeRead(request);
    } else {
      if (forgePrToolGroup(request.operation, request.args) !== "read") throw new ForgeReadError("permission_denied", "Review pages are read-only.");
      this.assertForgeToolAllowed("read", request.operation);
    }
    if (!this.attachedReviewHandler) throw new ForgeReadError("unavailable", "Review reads are unavailable on this owner.");
    return this.attachedReviewHandler(request, signal);
  }

  async readForgeForPeer(request: ForgeReadRequest, signal?: AbortSignal): Promise<unknown> {
    this.assertPeerForgeRead(request);
    if (!this.localForgeReadHandler) throw new ForgeReadError("unavailable", "Forge read tools are unavailable on this owner.");
    return this.localForgeReadHandler(request.operation, { ...request.args, backend: request.backend, threadId: request.threadId }, { backend: request.backend, threadId: request.threadId, transport: "mcp", signal });
  }

  private threadPullRequestStatusToolHandler:
    | ThreadPullRequestStatusToolHandler
    | undefined;
  private threadPullRequestWatchToolHandler:
    | ThreadPullRequestWatchToolHandler
    | undefined;

  private threadPullRequestDetachHandler:
    | ThreadPullRequestDetachHandler
    | undefined;
  private threadPrWatchesPeerHandler: ThreadPrWatchesPeerHandler | undefined;
  private projectForgeAutomationHandler:
    | ProjectForgeAutomationHandler
    | undefined;
  private threadPullRequestRefreshHandler:
    | ThreadPullRequestRefreshHandler
    | undefined;

  private threadPullRequestCanonicalizer:
    | ThreadPullRequestCanonicalizer
    | undefined;
  private pullRequestReferenceResolver:
    | PullRequestReferenceResolver
    | undefined;
  private localPullRequestAuthorityResolver:
    | LocalPullRequestAuthorityResolver
    | undefined;

  /** Read-only views for the registry's inspection tools and PR projections; the setters own these bindings. */
  get pullRequestStatusTool(): ThreadPullRequestStatusToolHandler | undefined {
    return this.threadPullRequestStatusToolHandler;
  }

  get pullRequestWatchTool(): ThreadPullRequestWatchToolHandler | undefined {
    return this.threadPullRequestWatchToolHandler;
  }

  get pullRequestCanonicalizer(): ThreadPullRequestCanonicalizer | undefined {
    return this.threadPullRequestCanonicalizer;
  }

  setThreadPullRequestStatusToolHandler(
    handler: ThreadPullRequestStatusToolHandler | null | undefined,
  ): void {
    this.threadPullRequestStatusToolHandler = handler ?? undefined;
  }

  setThreadPullRequestCanonicalizer(
    canonicalizer: ThreadPullRequestCanonicalizer | null | undefined,
  ): void {
    this.threadPullRequestCanonicalizer = canonicalizer ?? undefined;
  }

  setPullRequestReferenceResolver(
    resolver: PullRequestReferenceResolver | null | undefined,
  ): void {
    this.pullRequestReferenceResolver = resolver ?? undefined;
  }

  private threadPrimaryGitRepositoryReader?: (backend: AppServerBackendKind, threadId: string) => string | undefined;
  private threadProjectRepositoryResolver?: (backend: AppServerBackendKind, threadId: string) => Promise<string | undefined>;

  /** Reads a thread's primary repository when the navigation cache has none yet. */
  setThreadProjectRepositoryResolver(
    resolver: (backend: AppServerBackendKind, threadId: string) => Promise<string | undefined>,
  ): void {
    this.threadProjectRepositoryResolver = resolver;
  }

  setThreadPrimaryGitRepositoryReader(
    reader: ((backend: AppServerBackendKind, threadId: string) => string | undefined) | undefined,
  ): void {
    this.threadPrimaryGitRepositoryReader = reader;
  }

  setLocalPullRequestAuthorityResolver(
    resolver: LocalPullRequestAuthorityResolver | null | undefined,
  ): void {
    this.localPullRequestAuthorityResolver = resolver ?? undefined;
  }

  /**
   * True when this instance monitors the PR itself, so a federated
   * peer's observation of the same PR should not be applied on top of
   * ours. Defaults to false when no resolver is injected, and also
   * answers false until the first local navigation snapshot has
   * registered this instance's PR attachments — an instance that cannot
   * yet answer the question has no claim to authority, and deferring to
   * the peer beats asserting ownership we have not established.
   */
  isPullRequestLocallyMonitored(prKey: string): boolean {
    return this.localPullRequestAuthorityResolver?.(prKey) ?? false;
  }

  setThreadPullRequestWatchToolHandler(
    handler: ThreadPullRequestWatchToolHandler | null | undefined,
  ): void {
    this.threadPullRequestWatchToolHandler = handler ?? undefined;
  }

  setThreadPullRequestDetachHandler(
    handler: ThreadPullRequestDetachHandler | null | undefined,
  ): void {
    this.threadPullRequestDetachHandler = handler ?? undefined;
  }

  setThreadPrWatchesPeerHandler(
    handler: ThreadPrWatchesPeerHandler | null | undefined,
  ): void {
    this.threadPrWatchesPeerHandler = handler ?? undefined;
  }

  /** A viewer's history, Stop or Watch CI on one of this owner's threads. */
  async manageThreadPrWatchesForPeer(
    request: import("@pwragent/shared/contracts/thread-pr-watches").FederationThreadPrWatchesRequestV1,
  ): Promise<import("@pwragent/shared/contracts/thread-pr-watches").ThreadPrWatchesResponse> {
    const handler = this.threadPrWatchesPeerHandler;
    if (!handler) {
      return {
        ok: false,
        error: { code: "not_found", message: "PR watches are not available on this instance yet." },
      };
    }
    return await handler(request);
  }

  setProjectForgeAutomationHandler(
    handler: ProjectForgeAutomationHandler | null | undefined,
  ): void {
    this.projectForgeAutomationHandler = handler ?? undefined;
  }

  /**
   * The desktop app-server service, which validates, stores and applies a
   * peer's Forge Automation requests for this instance's projects.
   * Federation uses this mediator so its runtime does not import the IPC
   * module.
   */
  ownedProjectForgeAutomation(): ProjectForgeAutomationHandler {
    const handler = this.projectForgeAutomationHandler;
    if (!handler) {
      throw new Error("Forge Automation service is not available yet.");
    }
    return handler;
  }

  setThreadPullRequestRefreshHandler(
    handler: ThreadPullRequestRefreshHandler | null | undefined,
  ): void {
    this.threadPullRequestRefreshHandler = handler ?? undefined;
  }

  /**
   * Refresh PR state through the desktop app-server service. Federation uses
   * this mediator so its backend bridge does not import the IPC module.
   */
  async refreshOwnedThreadPullRequests(
    request: RefreshOwnedThreadPullRequestsRequest,
  ): Promise<RefreshThreadPullRequestsResponse> {
    const handler = this.threadPullRequestRefreshHandler;
    if (!handler) {
      throw new Error("Pull-request refresh service is not available yet.");
    }
    return await handler(request);
  }

  /**
   * Detach a PR attachment via the desktop app-server service. The service
   * owns the PR status registry and dispatch coordinator, so this module
   * only mediates; callers such as
   * the federation runtime use this instead of importing the IPC module.
   */
  async detachThreadPullRequest(
    params: DetachThreadPullRequestRequest,
  ): Promise<DetachThreadPullRequestResponse> {
    const handler = this.threadPullRequestDetachHandler;
    if (!handler) {
      throw new Error("Pull-request detach service is not available yet.");
    }
    return await handler(params);
  }

  /**
   * The thread's project, as a forge rule names it: its primary repository.
   * Policy checks resolve the workspace on demand. Navigation's cached
   * repository only describes where the owner's status observations came from.
   */
  async threadProjectRepository(backend: AppServerBackendKind, threadId: string): Promise<string | undefined> {
    try {
      const primary = this.threadProjectRepositoryResolver
        ? await this.threadProjectRepositoryResolver(backend, threadId)
        : this.threadPrimaryGitRepositoryReader?.(backend, threadId);
      return primary ? normalizeForgeRuleRepository(primary) : undefined;
    } catch (error) {
      backendRegistryLog.warn("could not read a thread's project for MCP tool approval", { threadId, error: String(error) });
      return undefined;
    }
  }

  /**
   * The project's name in the Directories lens, so a card names it as the
   * sidebar and Settings do. `fallback` when no row matches or the lookup is
   * slow: a card must not wait on the directory inventory.
   */
  async ruleRepositoryProjectLabel(
    repository: string,
    fallback = forgeRuleRepositoryLabel(repository),
  ): Promise<string> {
    if (!this.forgeProjectLabelResolver) return fallback;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const label = await Promise.race([
        this.forgeProjectLabelResolver(repository),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), FORGE_PROJECT_LABEL_TIMEOUT_MS);
        }),
      ]);
      return label?.trim() || fallback;
    } catch (error) {
      backendRegistryLog.warn("could not read the project name for an approval card", { error: String(error) });
      return fallback;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  buildTaskMonitorForgeToolDefinitions(policy?: ForgeAgentToolPolicy) {
    return buildForgeToolDefinitions({
      forgeReadHandler: this.gatedForgeReadHandler,
      forgePrToolHandler: this.gatedForgePrToolHandler,
      policy,
    }).filter((tool) => tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true);
  }

  private resolveTaskMonitorForgeContext(context: AgentToolCallContext, readOnly: boolean): AgentToolCallContext {
    if (!this.host().isTaskMonitorThread(context)) return context;
    const monitor = this.host().taskMonitorForThread(context);
    if (!readOnly || !monitor || monitor.cancellation || monitor.finalizationStarted) {
      throw new ForgeReadError("forbidden", "Job Monitors may only read forge state while monitoring is active.");
    }
    // Hidden monitor threads have no repository links or attached PRs of their own.
    return { ...context, backend: monitor.parentBackend, threadId: monitor.parentThreadId, turnId: monitor.parentTurnId };
  }

  private assertForgeWriteTurn(operation: ForgePrToolOperation, context: AgentToolCallContext): void {
    if (this.isForgePlanTurn(context)) {
      throw new ForgeReadError("plan_mode", claudePlanTurnRefusal(operation));
    }
  }

  /** The live turn's plan mode is independent of its saved approval mode. */
  private isForgePlanTurn(context: AgentToolCallContext): boolean {
    if (context.backend === "claude") return this.context.providers.claude.livePermissionMode(context.threadId) === "plan";
    if (context.backend !== "codex") return false;
    const pendingKey = buildActiveTurnKey("codex", context.threadId, buildPendingTurnId(context.threadId));
    const turnId = context.turnId ?? this.host().getActiveTurnForThread(context)?.turnId;
    const mode = turnId
      ? this.context.turnState.collaborationMode({ backend: "codex", threadId: context.threadId, turnId: turnId })
      : undefined;
    // A dynamic call can arrive before turn/start returns its real turn id.
    return (mode ?? this.context.turnState.collaborationMode(pendingKey)) === "plan";
  }

  /**
   * Whether a forge group set to Auto runs without a card in this turn.
   *
   * Auto follows the turn's approval mode. Full Access runs every group. A
   * Codex Auto turn runs every group but Approve and merge: in that mode Codex
   * lets its own reviewer clear the same work done through `gh` or its GitHub
   * connector, without a card. Codex never reviews PwrAgent's dynamic tools,
   * so asking here made the PwrAgent tool the one path that always stopped,
   * and the agent is told not to fall back to `gh`. These tools reach only
   * the thread's linked repositories. Merging and approving stay Full Access
   * only, because they cannot be taken back. A headless automation also
   * needs Full Access: nobody is watching it, and in an Auto automation no
   * reviewer would see these calls at all.
   *
   * A Claude thread follows the same rules. Bypass permissions is its Full
   * Access, and its Auto mode lets Claude's classifier clear `gh` the way
   * Codex's reviewer does.
   */
  private async forgeAutoRunsWithoutApproval(
    group: ForgeAgentToolGroup,
    context: AgentToolCallContext,
    automation?: { executionMode?: ThreadExecutionMode },
  ): Promise<boolean> {
    if (context.backend !== "codex" && context.backend !== "claude") {
      return await this.host().isMcpGatewayFullAccess(context, automation?.executionMode);
    }
    const executionMode = context.backend === "codex"
      ? await this.host().resolveCodexToolCallExecutionMode(context, automation?.executionMode)
      : await this.host().resolveClaudeToolCallExecutionMode(context.threadId, automation?.executionMode);
    if (executionMode === "full-access") return true;
    return executionMode === "auto" && group !== "approve_merge" && !automation;
  }

  async handleAttachThreadPullRequestInspectionRequest(
    args: AttachThreadPullRequestToolArgs,
    options: { forgeUrl?: boolean; prepareDispatch?: () => Promise<void>; assertCurrent?: () => void } = {},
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
    const summary = await this.host().readThreadInspectionSummaryForMutation({
      backend: args.backend,
      threadId,
    });
    if (!summary) {
      return {
        ok: false,
        error: {
          code: "not_found",
          message: `Thread ${args.backend}:${threadId} was not found.`,
        },
      };
    }

    const resolved = await this.resolvePullRequestReferenceForThread(args, summary);
    if (!resolved.ok) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: resolved.message,
        },
      };
    }

    const ref = options.forgeUrl || resolved.forgeResolved
      ? resolved.ref
      : await this.resolveForgePullRequestReference(resolved.ref, summary);
    const pr: PrSummary = {
      provider: normalizePullRequestProvider(ref.provider),
      org: ref.org,
      repo: ref.repo,
      number: ref.number,
      ...(args.title?.trim() ? { title: args.title.trim() } : {}),
      state: "pending",
      checkState: "pending",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "unknown",
      url: ref.url,
    };

    if (options.prepareDispatch) await options.prepareDispatch();
    options.assertCurrent?.();
    const overlay = await this.context.stores.pullRequests.addThreadPullRequestReference({
      backend: args.backend,
      threadId,
      pr,
    });
    // Rows stored before the forge named a renamed repository collapse here,
    // so the tool reply and the chips show one PR.
    const prs = (await this.projectCanonicalPullRequests(overlay))?.prs ?? [];
    await this.host().publishLocalEvent({
      backend: args.backend,
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId,
          prs,
        },
      },
    });

    return {
      ok: true,
      data: {
        pullRequestReference: {
          backend: args.backend,
          threadId,
          pr,
          prs,
        },
      },
    };
  }

  async handleDetachThreadPullRequestInspectionRequest(
    args: DetachThreadPullRequestToolArgs,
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
    if (!this.threadPullRequestDetachHandler) {
      return {
        ok: false,
        error: {
          code: "unsupported_operation",
          message: "Pull-request detach service is not available yet.",
        },
      };
    }
    const summary = await this.host().readThreadInspectionSummaryForMutation({
      backend: args.backend,
      threadId,
    });
    if (!summary) {
      return {
        ok: false,
        error: {
          code: "not_found",
          message: `Thread ${args.backend}:${threadId} was not found.`,
        },
      };
    }

    const attachedPullRequests = summary.pullRequests ?? [];
    const explicitNumber = normalizePositivePullRequestNumber(args.number);
    const explicitProvider = args.provider?.trim()
      ? normalizePullRequestProvider(args.provider)
      : undefined;
    const explicitOrg = args.org?.trim();
    const explicitRepo = args.repo?.trim();
    const hasUrl = Boolean(args.url?.trim());
    const canonicalHost = (provider: string) => {
      const normalized = normalizePullRequestProvider(provider);
      return normalized === "github" ? "github.com" : normalized;
    };
    const attachedMatches = !hasUrl && explicitNumber !== undefined
      ? attachedPullRequests.filter((candidate) => {
          const identity = resolvePullRequestIdentity(candidate);
          if (identity.number !== explicitNumber) return false;
          if (explicitProvider && canonicalHost(identity.provider) !== canonicalHost(explicitProvider)) {
            return false;
          }
          if (explicitOrg && identity.org.toLowerCase() !== explicitOrg.toLowerCase()) {
            return false;
          }
          if (explicitRepo && identity.repo.toLowerCase() !== explicitRepo.toLowerCase()) {
            return false;
          }
          return true;
        })
      : [];
    if (attachedMatches.length > 1) {
      const labels = attachedMatches
        .map((candidate) => {
          const identity = resolvePullRequestIdentity(candidate);
          return `${identity.provider}/${identity.org}/${identity.repo}#${identity.number}`;
        })
        .join(", ");
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: `Multiple attached pull requests match #${explicitNumber} (${labels}). Pass url or provider/org/repo to disambiguate.`,
        },
      };
    }

    let pr: PrSummary;
    if (attachedMatches.length === 1) {
      pr = attachedMatches[0]!;
    } else if (!hasUrl && (explicitOrg || explicitRepo) && !explicitProvider) {
      // Do not fall through to `resolvePullRequestReferenceForThread`, which
      // ignores org/repo without provider and would silently detach an
      // inferred repository's PR instead.
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "No attached pull request matches the supplied org/repo and number. Pass url or provider/org/repo to detach an unattached pull request.",
        },
      };
    } else {
      const resolved = await this.resolvePullRequestReferenceForThread(args, summary);
      if (!resolved.ok) {
        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: resolved.message,
          },
        };
      }
      const matchAttached = (ref: PullRequestReferenceIdentity): PrSummary | undefined => {
        const refKey = buildPullRequestStatusKey({
          provider: ref.provider,
          org: ref.org,
          repo: ref.repo,
          number: ref.number,
          url: ref.url,
        });
        return attachedPullRequests.find((candidate) =>
          buildPullRequestStatusKey(candidate) === refKey
        );
      };
      // Check attached PRs first so detaching an already-attached PR by url or
      // org/repo spends zero forge API calls; only ask the forge on a miss
      // (for example, a repository rename stored under its canonical name).
      const directMatch = matchAttached(resolved.ref);
      if (directMatch) {
        pr = directMatch;
      } else {
        const ref = resolved.forgeResolved
          ? resolved.ref
          : await this.resolveForgePullRequestReference(resolved.ref, summary);
        const refProvider = normalizePullRequestProvider(ref.provider);
        pr = matchAttached(ref) ?? {
          provider: refProvider,
          org: ref.org,
          repo: ref.repo,
          number: ref.number,
          state: "pending",
          checkState: "pending",
          lifecycleState: "open",
          reviewState: "ready_for_review",
          mergeState: "unknown",
          url: ref.url,
        };
      }
    }

    const detached = await this.detachThreadPullRequest({
      backend: args.backend,
      threadId,
      pr,
    });
    const prs = this.threadPullRequestCanonicalizer
      ? await this.threadPullRequestCanonicalizer(detached.prs)
      : detached.prs;
    return {
      ok: true,
      data: {
        pullRequestDetach: {
          backend: args.backend,
          threadId,
          pr,
          prs,
          detachedPrKeys: detached.detachedPrKeys,
        },
      },
    };
  }

  /**
   * The identity the forge gives a PR the agent named. Attaching never fails
   * because the forge cannot answer; it keeps the typed identity, and a later
   * lookup's by-URL refresh merges the rows.
   */
  private async resolveForgePullRequestReference(
    ref: PullRequestReferenceIdentity,
    summary: ThreadInspectionSummary,
  ): Promise<PullRequestReferenceIdentity> {
    if (!this.pullRequestReferenceResolver) return ref;
    const directory = summary.linkedDirectories[0];
    const cwd = directory?.worktreePath?.trim() || directory?.path.trim() || undefined;
    try {
      const resolved = await this.pullRequestReferenceResolver({
        url: ref.url,
        ...(cwd ? { cwd } : {}),
      });
      const parsed = parsePullRequestReferenceUrl(resolved?.url);
      if (
        !resolved
        || normalizePullRequestProvider(resolved.provider) !== normalizePullRequestProvider(ref.provider)
        || parsed?.number !== ref.number
      ) {
        return ref;
      }
      return {
        ...ref,
        provider: normalizePullRequestProvider(resolved.provider),
        org: resolved.org,
        repo: resolved.repo,
        url: resolved.url,
        ...(parsed?.kind ? { kind: parsed.kind } : {}),
        ...(parsed?.urlBase ? { urlBase: parsed.urlBase } : {}),
      };
    } catch (error) {
      backendRegistryLog.warn("could not resolve pull request reference with its forge", {
        url: ref.url,
        error: error instanceof Error ? error.message : String(error),
      });
      return ref;
    }
  }

  private async resolvePullRequestReferenceForThread(
    args: AttachThreadPullRequestToolArgs,
    summary: ThreadInspectionSummary,
  ): Promise<
    | { ok: true; ref: PullRequestReferenceIdentity; forgeResolved?: boolean }
    | { ok: false; message: string }
  > {
    const parsedUrl = parsePullRequestReferenceUrl(args.url);
    if (args.url?.trim() && !parsedUrl) {
      return {
        ok: false,
        message:
          "url must look like a GitHub/GHE /pull/<number> URL or a GitLab /merge_requests/<number> URL.",
      };
    }
    const explicitNumber = normalizePositivePullRequestNumber(args.number);
    const explicitProvider = args.provider?.trim()
      ? normalizePullRequestProvider(args.provider)
      : undefined;
    const explicitOrg = args.org?.trim();
    const explicitRepo = args.repo?.trim();
    if (parsedUrl) {
      const conflicts = [
        explicitNumber !== undefined && explicitNumber !== parsedUrl.number
          ? "number"
          : undefined,
        explicitProvider && explicitProvider !== parsedUrl.provider
          ? "provider"
          : undefined,
        // Forges fold the case of owner and repository names.
        explicitOrg && explicitOrg.toLowerCase() !== parsedUrl.org.toLowerCase()
          ? "org"
          : undefined,
        explicitRepo && explicitRepo.toLowerCase() !== parsedUrl.repo.toLowerCase()
          ? "repo"
          : undefined,
      ].filter((field): field is string => Boolean(field));
      if (conflicts.length > 0) {
        return {
          ok: false,
          message: `url conflicts with explicit ${conflicts.join(
            "/",
          )}. Provide matching PR identity fields or omit the conflicting fields.`,
        };
      }
    }

    const number = explicitNumber ?? parsedUrl?.number;
    if (!number) {
      return {
        ok: false,
        message: "number must be a positive integer unless url contains one.",
      };
    }

    const provider = explicitProvider ?? parsedUrl?.provider;
    // The URL's casing wins over fields that match it case-insensitively.
    const org = parsedUrl?.org || explicitOrg;
    const repo = parsedUrl?.repo || explicitRepo;
    if (provider && org && repo) {
      return {
        ok: true,
        ref: {
          provider,
          org,
          repo,
          number,
          url: args.url?.trim() || buildPullRequestReferenceUrl({
            provider,
            org,
            repo,
            number,
            urlBase: parsedUrl?.urlBase,
          }),
          urlBase: parsedUrl?.urlBase,
        },
      };
    }

    const inferredRepositories = await this.inferPullRequestRepositories(summary);
    if (inferredRepositories.length > 1 && this.pullRequestReferenceResolver) {
      const resolvedRepositories = await this.resolveInferredPullRequestRepositories(
        inferredRepositories,
        number,
        summary,
      );
      if (resolvedRepositories.length === 1) {
        return { ok: true, ref: resolvedRepositories[0]!, forgeResolved: true };
      }
    }
    if (inferredRepositories.length !== 1) {
      return {
        ok: false,
        message:
          inferredRepositories.length === 0
            ? "provider/org/repo are required because no repository could be inferred from the thread."
            : "provider/org/repo are required because the thread has multiple inferable repositories.",
      };
    }
    const [inferred] = inferredRepositories;
    return {
      ok: true,
      ref: {
        ...inferred,
        number,
        url: buildPullRequestReferenceUrl({ ...inferred, number }),
      },
    };
  }

  /**
   * The PR under each inferred repository, as the forge names it. A checkout
   * cloned before a rename keeps the old remote, and the forge answers the
   * old name with the new one, so both names collapse to one repository.
   * Known renames come from the alias map without a fetch. A name the forge
   * cannot place keeps its own identity, so the ambiguity stands.
   */
  private async resolveInferredPullRequestRepositories(
    repositories: readonly PullRequestRepositoryRef[],
    number: number,
    summary: ThreadInspectionSummary,
  ): Promise<PullRequestReferenceIdentity[]> {
    const answers = await Promise.all(repositories.map(async (repository) =>
      await this.resolveForgePullRequestReference(
        {
          ...repository,
          number,
          url: buildPullRequestReferenceUrl({ ...repository, number }),
        },
        summary,
      )
    ));
    const byKey = new Map<string, PullRequestReferenceIdentity>();
    for (const answer of answers) {
      const key = pullRequestRepositoryKey(answer);
      if (!byKey.has(key)) byKey.set(key, answer);
    }
    return [...byKey.values()];
  }

  private async inferPullRequestRepositories(
    summary: ThreadInspectionSummary,
  ): Promise<PullRequestRepositoryRef[]> {
    const byKey = new Map<string, PullRequestRepositoryRef>();
    for (const pr of summary.pullRequests ?? []) {
      const parsedUrl = parsePullRequestReferenceUrl(pr.url);
      const ref = {
        provider: normalizePullRequestProvider(pr.provider),
        org: pr.org,
        repo: pr.repo,
        kind: parsedUrl?.kind,
        urlBase: parsedUrl?.urlBase,
      };
      byKey.set(pullRequestRepositoryKey(ref), ref);
    }
    await Promise.all(
      summary.linkedDirectories.map(async (directory) => {
        const cwd = directory.worktreePath?.trim() || directory.path.trim();
        if (!cwd) {
          return;
        }
        const ref = await this.readPullRequestRepositoryFromGitRemote(cwd);
        if (ref) {
          const key = pullRequestRepositoryKey(ref);
          // A known PR URL is stronger evidence than an unclassified remote.
          byKey.set(key, { ...ref, kind: byKey.get(key)?.kind ?? ref.kind });
        }
      }),
    );
    return [...byKey.values()].sort((left, right) =>
      pullRequestRepositoryKey(left).localeCompare(pullRequestRepositoryKey(right)),
    );
  }

  private async readPullRequestRepositoryFromGitRemote(
    cwd: string,
  ): Promise<PullRequestRepositoryRef | undefined> {
    try {
      const result = await execFile(
        "git",
        ["-C", cwd, "config", "--get", "remote.origin.url"],
        { env: buildPwrAgentChildProcessEnv(process.env), timeout: 2_000 },
      );
      return parseGitRemoteRepositoryUrl(result.stdout);
    } catch {
      return undefined;
    }
  }

  /**
   * Project a navigation snapshot's PR chips through the canonical PR
   * status registry.
   *
   * The thread overlay stores which PRs are attached to a thread; the
   * *status* on those stored rows is only a cached projection, and the
   * background poller does not write back into it — it updates the PR
   * status registry (and its `pr_status_cache` table) and emits
   * `pullRequest/status/updated`. Every path that serves PR chips to a
   * client therefore has to canonicalize, or it hands out whatever
   * status happened to be persisted the last time the attachment list
   * was rewritten. The renderer's own snapshot path does this; so must
   * the bridge that serves federation viewers and messaging browse,
   * otherwise a viewer sees a PR that merged hours ago still rendered
   * open with checks running, and never converges — the background
   * poller drops terminal PRs from its rotation, so nothing it emits
   * will correct the stale row.
   *
   * Deliberately does less than the renderer path's
   * `applyCanonicalPrStatuses`: no seeding of the status registry from
   * the passed threads (a serving path should read the registry, not
   * write to it) and no equality check to preserve thread identity
   * (these threads are about to be serialized over IPC or federation,
   * so identity buys nothing). Keep it that way if the two are ever
   * merged.
   */
  async canonicalizeNavigationThreadPullRequests(
    threads: NavigationSnapshot["threads"],
    demand?: PrMetadataDemand,
    verifyAttachments: boolean | ((thread: NavigationSnapshot["threads"][number]) => boolean) = true,
  ): Promise<NavigationSnapshot["threads"]> {
    threads = this.withNavigationPrimaryGitRepositories(threads);
    const canonicalizer = this.threadPullRequestCanonicalizer;
    if (!canonicalizer) return threads;
    try {
      return await Promise.all(threads.map(async (thread) => {
        if (!thread.prs?.length) return thread;
        const verify = typeof verifyAttachments === "function" ? verifyAttachments(thread) : verifyAttachments;
        return { ...thread, prs: await (demand || !verify
          ? canonicalizer(thread.prs, demand, verify) : canonicalizer(thread.prs)) };
      }));
    } catch (error) {
      demand?.signal?.throwIfAborted();
      this.logNavigationPrProjectionFailure(error);
      return threads;
    }
  }

  withNavigationPrimaryGitRepositories(threads: NavigationSnapshot["threads"]): NavigationSnapshot["threads"] {
    const primaryRepository = this.threadPrimaryGitRepositoryReader;
    return primaryRepository ? threads.map((thread) => ({
      ...thread, primaryGitRepository: primaryRepository(thread.source, thread.id),
    })) : threads;
  }

  async canonicalizeNavigationPullRequests(prs: NonNullable<NavigationSnapshot["threads"][number]["prs"]>,
    demand?: PrAttachmentDemand, verifyAttachments = true): Promise<typeof prs> {
    const canonicalizer = this.threadPullRequestCanonicalizer;
    if (!canonicalizer) return prs;
    try {
      return await (verifyAttachments ? canonicalizer(prs, demand) : canonicalizer(prs, demand, false));
    } catch (error) {
      demand?.signal?.throwIfAborted();
      demand?.onInconclusive?.();
      this.logNavigationPrProjectionFailure(error);
      return prs;
    }
  }

  private logNavigationPrProjectionFailure(error: unknown): void {
    // The overlay's stored rows keep navigation available when its status
    // registry cannot be read. A viewer can refresh again when it recovers.
    backendRegistryLog.warn("pr status canonicalization failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  async projectCanonicalPullRequests(
    overlay: ThreadOverlayState | undefined,
  ): Promise<ThreadOverlayState | undefined> {
    if (!overlay?.prs?.length || !this.threadPullRequestCanonicalizer) {
      return overlay;
    }
    const prs = await this.threadPullRequestCanonicalizer(overlay.prs);
    return { ...overlay, prs };
  }
}
