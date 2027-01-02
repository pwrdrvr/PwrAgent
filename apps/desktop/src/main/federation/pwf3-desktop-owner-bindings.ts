import { readReviewPage } from "./pwf3-git-review";
import { reviewStepTooLong } from "@pwragent/shared/contracts/review-continuation";
import { ownerWork, recoverHiddenReviewStep } from "./pwf3-owner-work";
import { ownerAccess } from "./pwf3-full-access";
import { forgeReply } from "@pwragent/shared/contracts/pwf3-forge-reads";
import { ForgeReadError, validateForgeReadArgs } from "../pr-status/forge-tool-contract";
import { parsePullRequestReferenceUrl } from "../pr-status/forge-reference";
import { readGitLabMergeTip } from "../pr-status/forge-thread-pull-request-merge";
import { isCelestialIconId } from "@pwragent/shared/contracts/celestial";
import { authenticateMessageOrigin, authenticateMessagingOrigin } from "@pwragent/federation/federation-message-origin";
import { authenticateClaudeReviewSource } from "./review-source";
import { validateFactoryPeerLocalItemsRequest, validateFactoryPeerPrStatesRequest, validateFactoryPeerStatusRequest, validateFactoryPeerDispatchRequest,
  validateFactoryRemoteAdvanceStepRequest, validateFactoryRemoteOpenPrRequest, validateFactorySetPeerAutopilotModeRequest,
  validateFactorySyncRefineryAssignmentRequest, validateFactoryRemoteControlContinuationRequest, validateFactoryPeerPoliciesRequest,
  validateFactoryPeerConfigureRequest } from "../factory/factory-federation-peer";
import { bindCheckoutAuthority } from "./pwf3-checkout-operations";
import { readSettleDirectoryUnpinnedRequest, readUndoThreadPlacementTokens } from "@pwragent/shared/contracts/thread-settle";
import type { AsyncLocalStorage } from "node:async_hooks";
import { isAbsolute, join, relative, sep } from "node:path";
import { lstat, opendir, realpath } from "node:fs/promises";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { PhoneStartRefused } from "./connect-start-admission";
import { CommandError, wallDeadline } from "@pwragent/owner-core/pwf3-command-receipts";
import { acpRecordedNativeRequiredExecutionMode } from "@pwragent/shared/acp-permission-mode";
import { isAcpBackendId, isAppServerBackendKind, projectFederatedLaunchpad, redactLaunchpadAgentDraft, type NavigationLaunchpadAgent } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { rankedThreadFilter, type Dispatch, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";
import type { commands, queries } from "@pwragent/shared/contracts/pwf3-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { OwnerContext } from "../app-server/pwf3-domain-dispatch";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { projectWorkspaceGitSummary } from "@pwragent/owner-core/pwf3-domain-projections";
import { encodeCbor, revision as wireRevision } from "@pwragent/federation/pwf3/cbor";
import { projectChildSummary, projectWorkspaceFullRow, queueRow, scheduledRow } from "../app-server/pwf3-owner-projections";
import { checkHostFilePathSafety, resolveCanonicalPwragentRoots } from "../host-path-safety";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import { federationTurnInputSource, type FederationBackendOperations } from "./federation-backend-bridge";
import { FederationNavigationPageDeltas } from "./federation-navigation-page-deltas";
import type { FederationFilePullReader } from "./federation-file-pull";
import type { FederationServices } from "./federation-services";
import { local, omitUndefinedFields, revision, type DesktopServices } from "./pwf3-desktop-domain-adapter";
import {
  boundedBody, operatorText, policy as policyState, type DesktopPlatformServices, type TodoScope,
} from "./pwf3-desktop-platform-handlers";
import type { desktopFilePush } from "./pwf3-desktop-resource-adapter";
import { todoRevision, type ReviewedTodoWorkflow } from "./pwf3-todo-start";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { ThreadReviewError } from "../thread-reviews/thread-review-service";
import { isThreadTodoStatus } from "@pwragent/shared/contracts/thread-todos";
import type { AgentNotificationItem, AgentNotificationsSnapshot } from "@pwragent/shared/contracts/scheduled-thread-actions";
import { operatorQuestionItemKey, operatorServerRequestItemKey } from "@pwragent/shared/contracts/operator-requests";
import type { TurnInputViewers } from "./turn-input-viewers";
import { projectCreatedThread } from "../app-server/pwf3-owner-projections";
import { projectReply } from "../app-server/pwf3-reply-drift";
import type { ReadMcpAppRequest } from "@pwragent/shared/contracts/agent";

type Destination = Extract<Dispatch, { tag: "messaging.upload" }>["target"];
type Handoff = Pick<import("./thread-instance-handoff-service").ThreadInstanceHandoffService, "send" | "prepare" | "receive">;
type QueryResult<K extends keyof typeof queries> = Infer<(typeof queries)[K]["result"]>;
type QuerySelector<K extends keyof typeof queries> = Infer<(typeof queries)[K]["selector"]>;
type CommandInput<K extends keyof typeof commands> = Infer<(typeof commands)[K]["input"]>;
type CommandResult<K extends keyof typeof commands> = Infer<(typeof commands)[K]["result"]>;

export interface DesktopAdminHostPorts {
  shutdownState?(): Promise<QueryResult<"admin.shutdown">["typedState"]>;
  updateState?(): Promise<QueryResult<"admin.update">["typedState"]>;
  hostPolicy?(): Promise<{ enabled: boolean; version: string | number; facts?: QueryResult<"admin.hostPolicy">["facts"] }>;
  peers?(): Promise<readonly QueryResult<"admin.peers">["items"][number][]>;
  peerPolicy?(input: CommandInput<"admin.peerPolicy">, viewer: string): Promise<boolean>;
  membership?(input: CommandInput<"admin.membership">, viewer: string): Promise<boolean | "full" | "contained">;
}

export interface DesktopOutpostHostPorts {
  modelSync?(input: CommandInput<"outpost.modelSync">, viewer: string):
    Promise<boolean | NonNullable<CommandResult<"outpost.modelSync">["sync"]>>;
  update?(input: CommandInput<"outpost.update">, viewer: string):
    Promise<boolean | NonNullable<CommandResult<"outpost.update">["installation"]>>;
  shutdown?(input: CommandInput<"outpost.shutdown">, viewer: string, current: () => boolean): Promise<boolean>;
}

export interface DesktopMessagingOriginalsPorts {
  list(viewer: string, selector: QuerySelector<"messaging.originals">): Promise<QueryResult<"messaging.originals">>;
  exportOriginal(
    viewer: string,
    context: QuerySelector<"messaging.originals">["context"],
    input: CommandInput<"messaging.exportOriginal">,
  ): Promise<CommandResult<"messaging.exportOriginal">>;
}

export interface DesktopMessagingDestinationPorts {
  resolve?(viewer: string, operation: import("./federation-messaging-tools").FederationMessagingDestinationOperation):
    Promise<import("./federation-messaging-tools").FederationMessagingDestinationResult>;
  destinations?(viewer: string): Promise<readonly Destination[]>;
  binding?(viewer: string, destination: Destination): Promise<{ id: string; status: string; version: string | number }>;
  deliver?(viewer: string, destination: Destination, input: CommandInput<"messaging.deliver">): Promise<boolean>;
}

export interface DesktopEngineServices extends Pick<DesktopServices,
  "admin" | "recents" | "navigation" | "factoryProjects" | "messagingPlatforms" | "projects"
> {
  registry: DesktopBackendRegistry;
  starts?: import("./connect-start-admission").ConnectStartAdmissions;
  launchpadAuthority: Pick<import("./pwf3-thread-origins").ThreadOrigins, "launchpad">;
  decisions?: Pick<import("./connect-inbox").ConnectInbox, "answer" | "voiceMergeGuard">;
  overlay: DesktopPlatformServices["overlay"] & Pick<import("../storage/desktop-overlay-store").DesktopOwnerStorage, "readThreadPricing"> & {
    getDirectoryLaunchpad?: (request: { directoryKey: string }) => Promise<{ codexEnvironmentId?: string } | undefined>;
  };
  ownerState?: DesktopPlatformServices["ownerState"];
  checkoutCatalog(viewer: string, offset: number): unknown;
  scheduledAction?(id: string): Promise<import("@pwragent/shared/contracts/scheduled-thread-actions").ScheduledThreadAction | undefined>;
  checkoutAction?(viewer: string, request: unknown): unknown;
  handoff(): Handoff | undefined;
  reviewedStart: ReviewedTodoWorkflow;
  /** A review by ID. A list stops at its display limit, so it cannot say who owns one. */
  readReview(id: string): import("@pwragent/shared/contracts/thread-reviews").ThreadReview | undefined;
  listThreadEnvironments: typeof import("../thread-todos/thread-todo-operations").listLocalThreadEnvironments;
  backend: Partial<FederationBackendOperations> & Pick<import("./federation-backend-bridge").FederationBackendOperations,
    "readFactoryPeerLocalItems" | "readFactoryPeerPolicies" | "replaceQueuedMessage" | "materializeDirectoryLaunchpad" | "steerTurn" | "setThreadPin" | "setThreadReaction" | "listSkills" | "listMcpConnections" | "listRecentFileReferences" | "applicationWorkspaceExists">;
  durableTurns?: import("@pwragent/owner-core/durable-turn-request-service").DurableTurnRequestService;
  reviews: typeof import("../thread-todos/thread-todo-operations").localThreadTodoOperations;
  questions: typeof import("../operator-requests/operator-request-runtime").localOperatorQuestionOperations;
  notices: typeof import("../scheduled-actions/agent-notification-operations").manageLocalAgentNotifications;
  research: typeof import("../research/research-operations").localResearchOperations;
  store?: import("@pwragent/owner-core/pwf3-command-receipts").CommandReceiptStore;
  inbox?: string;
  push?: Parameters<typeof desktopFilePush>[2];
  turnViewers: TurnInputViewers;
  preview: FederationFilePullReader;
  receiveAttachment(viewer: string, destination: Destination, bytes: Buffer): Promise<boolean>;
  messagingOriginals?: DesktopMessagingOriginalsPorts;
  messagingDestinations?: DesktopMessagingDestinationPorts;
  mcpResolve?: (viewer: string, appId: string) => ReadMcpAppRequest | undefined;
  resolveAgent?: (agentId: string) => NavigationLaunchpadAgent | undefined;
  resolveResearchThread?: (runId: string) => { backend: "codex" | "claude" | `acp:${string}`; threadId: string } | undefined;
  adminHost?: DesktopAdminHostPorts;
  outpostHost?: DesktopOutpostHostPorts;
  workspacePage?: DesktopPlatformServices["workspacePage"];
  launchpadConfig?: DesktopPlatformServices["launchpadConfig"];
  searchMetadata?: DesktopPlatformServices["searchMetadata"];
}

function unsupported(): never {
  throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
}

function requireFn<T>(fn: T | undefined): T {
  if (!fn) unsupported();
  return fn;
}

function decodeRunRef(runId: string, resolve?: DesktopEngineServices["resolveResearchThread"]) {
  // A run id is opaque. In particular, neither ACP backend ids nor thread
  // ids can be recovered by splitting it at a colon.
  return resolve?.(runId) ?? unsupported();
}

async function resolveDirectoryThread(
  registry: DesktopBackendRegistry,
  dirId: string,
  signal: AbortSignal,
) {
  const index = await loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", registry, signal, reuseSettledLive: true });
  const directory = index.directories.find(d => d.key === dirId || d.path === dirId);
  const row = index.threads.find(t => !t.federation && (
    t.projectKey === dirId
    || (directory?.path && t.linkedDirectories.some(l => l.path === directory.path || l.worktreePath === directory.path))
    || t.linkedDirectories.some(l => l.path === dirId || l.worktreePath === dirId)
  ));
  if (!row) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
  return { backend: row.source, threadId: row.id, worktreePath: directory?.path ?? dirId };
}

export function bindDesktopFiles(desktop: DesktopEngineServices): DesktopPlatformServices["files"] {
  const { registry, backend, preview } = desktop;
  async function scope(thread: ThreadKey) {
    const row = await registry.resolveThread(local(thread));
    if (!row || row.id !== thread.threadId || row.source !== thread.backend) throw new CommandError(E.ERR_SCOPE_DENIED);
    const approvedRoots = row.linkedDirectories.flatMap(dir => [dir.worktreePath, dir.path])
      .filter((root): root is string => !!root && isAbsolute(root));
    const canonicalRoots = await Promise.all(approvedRoots.map(root => realpath(root).catch(() => undefined)));
    const canonicalPwragentRoots = await resolveCanonicalPwragentRoots();
    const safe = (filePath: string) => isAbsolute(filePath) && approvedRoots.some(root => {
      const suffix = relative(root, filePath);
      return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
    }) && checkHostFilePathSafety(filePath, { approvedRoots, canonicalPwragentRoots }).ok;
    return async (filePath: string, directory = false) => {
      if (!safe(filePath)) return;
      const source = await resolveReadableLocalFilePath(filePath, {
        allowedRoots: directory && approvedRoots.includes(filePath) ? undefined : approvedRoots,
        privateStorageRoots: registry.getLocalFilePrivateStorageRoots(),
      });
      if (!source.ok || !checkHostFilePathSafety(source.path, { approvedRoots, canonicalPwragentRoots }).ok) return;
      if (!approvedRoots.some((root, index) => {
        const canonical = canonicalRoots[index];
        const suffix = relative(root, filePath);
        return canonical && suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix)
          && join(canonical, suffix) === source.path;
      })) return;
      const info = await lstat(filePath).catch(() => undefined);
      if (!info || (directory ? !info.isDirectory() : !info.isFile())) return;
      return { path: filePath, size: info.size, canonical: source.path };
    };
  }
  return {
    async resolve(selector) {
      const response = await preview.resolveTranscript({
        thread: local(selector.thread),
        references: selector.references,
      });
      return {
        files: response.files.map(item => omitUndefinedFields({
          reference: item.reference,
          path: item.path,
          line: item.line,
          endLine: item.endLine,
          column: item.column,
          previewable: Boolean(item.previewable),
        })),
      };
    },
    listSkills: request => requireFn(backend.listSkills)(request),
    references: () => requireFn(backend.listRecentFileReferences)(),
    async recent(thread, { signal }) {
      const inspect = await scope(thread);
      const items = [];
      for (const file of (await requireFn(backend.listRecentFileReferences)()).files) {
        signal.throwIfAborted();
        const entry = await inspect(file.path);
        if (entry) items.push(entry);
      }
      return items;
    },
    async browse(thread, dirPath, { signal }) {
      const inspect = await scope(thread);
      const directory = await inspect(dirPath, true);
      if (!directory) throw new CommandError(E.ERR_SCOPE_DENIED);
      const items = [];
      let scanned = 0;
      for await (const entry of await opendir(directory.canonical)) {
        signal.throwIfAborted();
        if (++scanned > 2048) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
        if (!entry.isFile()) continue;
        const file = await inspect(join(dirPath, entry.name));
        if (file) items.push(file);
      }
      if (await realpath(dirPath) !== directory.canonical) throw new CommandError(E.ERR_SCOPE_DENIED);
      return items.sort((a, b) => a.path.localeCompare(b.path));
    },
    async record({ files }) {
      await requireFn(backend.recordRecentFileReferences)({
        paths: files.map(f => f.path),
      });
      return true;
    },
    async size(thread, filePath) {
      const file = await (await scope(thread))(filePath);
      if (!file) throw new CommandError(E.ERR_SCOPE_DENIED);
      return file.size;
    },
  };
}

function bindGitPorts(desktop: DesktopEngineServices, reviewOwner: (caller: OwnerContext) => string): DesktopPlatformServices["git"] {
  const { registry, backend } = desktop;
  async function observe(thread: ReturnType<typeof local>, url: string) {
    const ref = parsePullRequestReferenceUrl(url);
    if (!ref) throw new CommandError(E.ERR_CONFLICT);
    const refreshed = await requireFn(backend.refreshThreadPullRequests)({
      ...thread, provider: ref.provider, trigger: "user",
    });
    const pr = refreshed.prs.find(p => p.provider === ref.provider && p.org === ref.org
      && p.repo === ref.repo && p.number === ref.number);
    if (!pr?.headSha || refreshed.backend !== thread.backend || refreshed.threadId !== thread.threadId
      || refreshed.providerAvailable === false) throw new CommandError(E.ERR_CONFLICT);
    const ready = refreshed.provider === ref.provider && !refreshed.skippedReason && !refreshed.shortCircuited
      && refreshed.refreshStarted !== false && (ref.kind !== "github" || refreshed.ghAvailable !== false)
      && pr.lifecycleState === "open" && pr.reviewState !== "draft" && pr.mergeState === "mergeable"
      && pr.viewerCanMerge === true;
    return { ref, pr, ready, head: pr.headSha };
  }
  async function proposal(thread: ReturnType<typeof local>, url: string, signal?: AbortSignal) {
    const { ref, pr, ready, head } = await observe(thread, url);
    const { headRefName: sourceBranch, baseRefName: targetBranch } = pr;
    if (!sourceBranch || !targetBranch || (ref.kind !== "github" && ref.kind !== "gitlab")) throw new CommandError(E.ERR_CONFLICT);
    const base = ref.kind === "gitlab"
      ? await readGitLabMergeTip(ref.provider, ref.org + "/" + ref.repo, targetBranch, signal)
      : pr.baseSha;
    if (!base) throw new CommandError(E.ERR_CONFLICT);
    const queue = !!pr.mergeQueue && pr.mergeQueue.state !== "merged_by_queue";
    const available = ready && pr.checkState === "passing" && !pr.checksStillRunning && !pr.checksAllSkipped
      && (!pr.mergeProtectionBlocked || queue) && !pr.githubStack;
    // GitHub selects the method for the queue. The write guard requires
    // an actual enqueue before it can use this wider set of requests.
    const choices = queue && ref.kind === "github" ? (["squash", "merge", "rebase"] as const) : pr.allowedMergeMethods ?? [];
    const methods = available ? choices.filter(method =>
      ref.kind !== "gitlab" || method !== "rebase") : [];
    return { expected: { head, base, sourceBranch, targetBranch, queue }, methods };
  }
  async function snapshot(
    thread: ReturnType<typeof local>,
    url: string,
    options?: { method?: "squash" | "merge" | "rebase"; bypassChecks?: boolean },
  ) {
    const { ref, pr, ready, head } = await observe(thread, url);
    if (!pr.baseSha) throw new CommandError(E.ERR_CONFLICT);
    const method = options?.method ?? "squash";
    const bypass = options?.bypassChecks === true;
    const queueEnqueue = !bypass && Boolean(pr.mergeQueue && pr.mergeQueue.state !== "merged_by_queue");
    const methodAllowed = queueEnqueue
      || ((ref.kind !== "gitlab" || method !== "rebase")
        && (!pr.allowedMergeMethods || pr.allowedMergeMethods.includes(method)));
    const protectionReady = bypass
      ? ref.kind === "github" && !pr.githubStack && pr.viewerCanMergeAsAdmin === true
      : pr.mergeProtectionBlocked !== true || queueEnqueue;
    return {
      repository: ref.org + "/" + ref.repo, pr: ref.number, head, base: pr.baseSha,
      ready: ready && methodAllowed && protectionReady,
    };
  }
  return {
    review: (request, caller) => readReviewPage(registry, reviewOwner(caller), local(request.target.thread), request, caller),
    async readForge({ backend: source, threadId, operation, args }, { signal }) {
      try {
        validateForgeReadArgs(operation, args);
        const result = await requireFn(backend.readForge)({
          backend: source, threadId, operation, args: { ...args, backend: source, threadId },
        }, { signal, deadlineAt: Date.now() + 60_000 });
        // The host API uses null for absent cursors and cache timestamps. Native
        // records encode absence by omitting the optional key.
        const reply = omitUndefinedFields({ operation, result });
        function omitNull(value: unknown) {
          if (!value || typeof value !== "object") return;
          for (const [key, field] of Object.entries(value)) {
            if (field === null) Reflect.deleteProperty(value, key);
            else omitNull(field);
          }
        }
        omitNull(reply);
        return projectReply("git.forge", forgeReply, reply).value;
      } catch (error) {
        if (error instanceof ForgeReadError) return { error: { code: error.code, message: error.message } };
        throw error;
      }
    },
    async pulls(projectKey, { signal }) {
      const index = await loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", registry, signal, reuseSettledLive: true });
      const seen = new Set<string>();
      return index.threads.flatMap(row => row.federation || row.projectKey !== projectKey ? [] :
        (row.prs ?? []).flatMap(({ org, repo, number, title }) => {
          const id = JSON.stringify([org, repo, number]);
          if (seen.has(id)) return [];
          seen.add(id);
          return [{ org, repo, number, title: title ?? "" }];
        }));
    },
    async preflight(request, caller) {
      if (!("gitThread" in request)) unsupported();
      const thread = local(request.gitThread);
      const gitPolicy = omitUndefinedFields(await requireFn(backend.readThreadPullRequestMergeV1)(thread));
      if (request.proposal && request.url) return { gitPolicy, proposal: await proposal(thread, request.url, caller.signal) };
      return {
        gitPolicy,
        ...(request.url && {
          snapshot: await snapshot(thread, request.url, {
            ...(request.method && { method: request.method }),
            ...(request.bypassChecks && { bypassChecks: true }),
          }),
        }),
      };
    },
    heldWakes: request => requireFn(backend.listProjectHeldWakeups)(request),
    drift: request => requireFn(backend.checkThreadBranchDrift)(request),
    plan: request => requireFn(backend.readThreadCommitPushPlan)(request),
    unpublished: request => requireFn(backend.listWorktreeUnpublishedCommits)(request),
    patch: request => requireFn(backend.getWorktreeUnpublishedCommitDiff)(request),
    async commits(dirId, { signal }) {
      const target = await resolveDirectoryThread(registry, dirId, signal);
      const result = await requireFn(backend.listWorktreeUnpublishedCommits)({
        backend: target.backend, threadId: target.threadId, worktreePath: target.worktreePath,
      });
      return (result.commits ?? []).map(c => ({
        sha: c.sha,
        summary: c.subject ?? "",
        author: "Unavailable",
        time: BigInt(Math.max(0, typeof c.committedAt === "number" ? c.committedAt : Date.parse(String(c.committedAt ?? 0)) || 0)),
      }));
    },
    // The host can read a file at one commit, not compare arbitrary refs.
    diff: unsupported,
    lock: request => requireFn(backend.readThreadWorktreeLock)(request),
    detach: request => requireFn(backend.detachThreadPullRequest)(request),
    autoDispatch: request => requireFn(backend.setThreadPrAutoDispatch)(request),
    cancelDispatch: request => requireFn(backend.cancelThreadPrAutoDispatch)(request),
    dispatch: request => requireFn(backend.sendThreadPrAutoDispatchNow)(request),
    watch: request => requireFn(backend.manageThreadPrWatchesV1)(request),
    automation: request => requireFn(backend.setProjectForgeAutomation)(request),
    resolveWake: request => requireFn(backend.resolveProjectHeldWakeups)(request),
    async merge({ gitThread, url, expected, method, rememberMethod, voiceCard }, caller) {
      const thread = local(gitThread);
      let published = false;
      let guard: (() => void) | undefined;
      const condition = {
        async refresh() {
          caller.recheck?.();
          const current = await proposal(thread, url, caller.signal);
          const next = current.expected;
          if (!current.methods.includes(method) || next.head !== expected.head || next.base !== expected.base || next.queue !== expected.queue
            || next.sourceBranch !== expected.sourceBranch || next.targetBranch !== expected.targetBranch) {
            throw new Error("Pull request changed or is no longer ready for this merge method.");
          }
        },
        admit(queue: boolean) {
          caller.recheck?.();
          guard?.();
          if (queue !== expected.queue) throw new Error("Merge queue requirements changed.");
          if (published) throw new Error("Check the previous merge before retrying.");
          published = true;
        },
      };
      try {
        if (voiceCard) {
          if (!desktop.decisions || !caller.signal || method !== "squash" || expected.queue || rememberMethod !== undefined) {
            throw new Error("Invalid voice merge");
          }
          guard = await desktop.decisions.voiceMergeGuard(voiceCard, { gitThread, url, head: expected.head }, caller.signal);
          guard();
        }
        await condition.refresh();
        caller.recheck?.();
      } catch {
        return { ok: false, message: "Could not confirm this revision and its merge permissions. Refresh before merging." };
      }
      const result = await requireFn(backend.mergeThreadPullRequestV1)({
        ...thread, url, method, ...(rememberMethod !== undefined && { rememberMethod }),
      }, { deadlineAt: wallDeadline(caller), expectedHeadSha: expected.head, condition });
      // The peer bridge reports an error as a refusal. After the write may
      // have left the owner, a lost answer cannot authorize another effect.
      if (!result.ok && published) throw new Error("The forge has not confirmed this merge.");
      return omitUndefinedFields(result);
    },
    async squashMerge(request, caller) {
      if (!("gitThread" in request)) return undefined;
      const method = request.method ?? request.strategy;
      const bypassChecks = request.bypassChecks === true;
      const thread = local(request.gitThread);
      const current = await snapshot(thread, request.url, { method, bypassChecks });
      if (!current.ready || current.repository !== request.repository || current.pr !== request.pr
        || current.head !== request.expectedHead || current.base !== request.expectedBase) {
        return { gitMerge: { ok: false, message: "Pull request changed or is no longer ready to merge." } };
      }
      const gitMerge = await requireFn(backend.mergeThreadPullRequestV1)({
        ...thread, url: request.url, method,
        ...(request.rememberMethod !== undefined && { rememberMethod: request.rememberMethod }),
        ...(bypassChecks && { bypassChecks: true }),
      }, { deadlineAt: wallDeadline(caller), expectedHeadSha: current.head });
      return { gitMerge: omitUndefinedFields(gitMerge) };
    },
    expectBranch: request => requireFn(backend.updateThreadExpectedBranch)(request),
    retainDrift: request => requireFn(backend.retainThreadBranchDrift)(request),
    switchBranch: request => requireFn(backend.switchThreadBranch)(request),
    draft: request => requireFn(backend.draftThreadCommitMessage)(request),
    commitPush: request => requireFn(backend.commitAndPushThread)(request),
    handoff: request => requireFn(backend.handoffThreadWorkspace)(request),
    recreate: request => requireFn(backend.recreateThreadWorktree)(request),
    moveMain: request => requireFn(backend.moveThreadToMainCheckout)(request),
    remove: request => requireFn(backend.removeLockedThreadWorktrees)(request),
  };
}

function launchpadSettings<T extends import("@pwragent/shared/contracts/navigation").NavigationLaunchpadDefaults>(input: T) {
  const { providerSettings, ...settings } = input;
  const providers = providerSettings && Object.fromEntries(Object.entries(providerSettings).flatMap(([key, value]) =>
    value ? [[key, value] as const] : []));
  return { ...settings, ...(providers && { providerSettings: providers }) };
}

function bindWorkspacePorts(desktop: DesktopEngineServices, owner: string): DesktopPlatformServices["workspace"] {
  const { backend } = desktop;
  return {
    manage: (request, source) => requireFn(backend.manageLaunchpadCreation)(request, source),
    async launchpad(dirId) {
      const config = await requireFn(backend.getNavigationLaunchpadConfig)({ protocol: 2, directoryKey: dirId });
      const path = config.launchpad?.directoryPath ?? dirId;
      const command = config.launchpad?.codexEnvironmentActionId ?? config.launchpad?.model ?? "";
      return { command, path };
    },
    async remove({ dirId, placementInput }) {
      return requireFn(backend.removeNavigationDirectory)({ directoryKey: dirId, ...placementInput });
    },
    async archive({ dirId, placementInput }) {
      return requireFn(backend.removeNavigationDirectory)({ directoryKey: dirId, archiveThreads: true, ...placementInput });
    },
    async seen({ dirId, placementInput }) {
      return requireFn(backend.markNavigationDirectorySeen)({ directoryKey: dirId, ...placementInput });
    },
    async settle({ dirId, placementInput }) {
      const request = readSettleDirectoryUnpinnedRequest({ directoryKey: dirId, ...placementInput });
      if (!request) throw new CommandError(E.ERR_INVALID_REQUEST);
      return requireFn(backend.settleDirectoryUnpinnedV1)(request);
    },
    async ensure(request) {
      const { launchpad, ...result } = await requireFn(backend.ensureDirectoryLaunchpad)(request);
      const { prompt: _prompt, federationTarget: _target, ...configuration } = projectFederatedLaunchpad(launchpad);
      return omitUndefinedFields({
        ...result, launchpad: launchpadSettings(configuration), defaults: launchpadSettings(result.defaults),
      });
    },
    attach: request => requireFn(backend.attachDirectoryToThread)(request),
    detach: request => requireFn(backend.detachDirectoryFromThread)(request),
      async materialize({ dirId, voiceStart, launchpad, input, messageOrigin, resolveInput, clearDeveloperInstructions, collaborationMode, ...settings }, caller) {
        if (!caller.threadAuthority) throw new CommandError(E.ERR_SCOPE_DENIED);
        const { clearSkillProfile, fullAccess: _fullAccess, ...draft } = launchpad ?? {};
        const sourceInstanceId = caller.authenticatedOrigin;
        if (voiceStart && (!desktop.starts || voiceStart.source !== sourceInstanceId || voiceStart.destination !== owner
          || settings.operationId !== voiceStart.operation
          || settings.scheduledFor !== undefined)) return false;
        const phone = voiceStart && desktop.starts!.bind(voiceStart, sourceInstanceId, () => caller.recheck?.());
        if (phone && (phone.mode === "full-access"
          ? launchpad?.executionMode !== "auto" || !_fullAccess
          : launchpad?.executionMode !== "default" || _fullAccess)) return false;
        if (
          phone
          && phone.mode === "default"
          && launchpad?.backend
          && isAcpBackendId(launchpad.backend)
        ) {
          const requiredNative = acpRecordedNativeRequiredExecutionMode({
            backend: launchpad.backend,
            acpRuntime: launchpad.acpRuntime,
          });
          if (requiredNative && requiredNative !== "default") return false;
        }
        const text = input === undefined ? undefined : [{ type: "text" as const, text: input }];
        const result = await requireFn(backend.materializeDirectoryLaunchpad)({
          ...settings, directoryKey: dirId, input: text,
          reviewTarget: settings.reviewTarget?.type === "commit"
            ? { ...settings.reviewTarget, title: settings.reviewTarget.title ?? null } : settings.reviewTarget,
          collaborationMode: collaborationMode && clearDeveloperInstructions
            ? { mode: collaborationMode.mode, settings: { ...collaborationMode.settings, developerInstructions: null } }
            : collaborationMode,
          launchpad: launchpad && {
            ...draft, backend: launchpad.backend, directoryKey: dirId, prompt: input ?? "",
            directoryKind: launchpad.directoryKind, directoryLabel: launchpad.directoryLabel,
            createdAt: launchpad.createdAt, updatedAt: launchpad.updatedAt,
            workMode: launchpad.workMode, executionMode: launchpad.fullAccess ? "full-access" : launchpad.executionMode,
            ...(clearSkillProfile && { codexSkillProfileId: null }),
          },
        }, {
          ...desktop.launchpadAuthority.launchpad(caller.threadAuthority),
          ...(phone && { phoneStartMode: phone.mode, admitPhoneStart: () => phone.admit() }),
          sourceInstanceId, messageOrigin, resolveInput: resolveInput ?? (text && (async () => text)),
          turnInputSource: federationTurnInputSource(sourceInstanceId, messageOrigin, true),
        }).catch(error => {
          if (phone && error instanceof PhoneStartRefused) return;
          throw error;
        });
        if (!result) return false;
        const { scheduledAction, ...local } = result;
        const created = projectCreatedThread("launchpad.materialize", local);
        if (!scheduledAction) return omitUndefinedFields(created);
        const { id, kind, origin, status, scheduledFor, createdAt, updatedAt } = scheduledAction;
        return omitUndefinedFields({ ...created, scheduledAction: { id, kind, origin, status, scheduledFor, createdAt, updatedAt } });
      },
    available: dir => requireFn(backend.applicationWorkspaceExists)(dir),
  };
}

function bindPlacementPorts(desktop: DesktopEngineServices): DesktopPlatformServices["placement"] {
  const { backend } = desktop;
  return {
    async releaseAttention(lease) {
      await requireFn(backend.releaseNavigationAttentionView)({ viewId: lease } as unknown as Parameters<NonNullable<FederationBackendOperations["releaseNavigationAttentionView"]>>[0]);
      return true;
    },
    async archive({ backend: b, threadId, placementInput }) {
      const { expectedParent, ...options } = placementInput ?? {};
      const { viewerMount: _local, ...result } = await requireFn(backend.archiveThread)({
        backend: b, threadId, ...options, ...(expectedParent !== undefined && { expectedParent: expectedParent || null }),
      });
      return result;
    },
    async restore({ backend: b, threadId, placementInput }) {
      return requireFn(backend.restoreThread)({ backend: b, threadId, ...placementInput });
    },
    async undoArchive({ backend: b, threadId, placementInput }) {
      if (!placementInput?.expectedArchivedAt) throw new CommandError(E.ERR_INVALID_REQUEST);
      return requireFn(backend.restoreThread)({ backend: b, threadId, expectedArchivedAt: placementInput.expectedArchivedAt });
    },
    async react({ backend: b, threadId, reaction, present }) {
      await requireFn(backend.setThreadReaction)({ backend: b, threadId, emoji: reaction, present: present ?? true });
      return true;
    },
    async pin({ backend: b, threadId, pinned, rank }) {
      await requireFn(backend.setThreadPin)({ backend: b, threadId, ...(rank === undefined ? { pinned } : { pinnedRank: rank }) });
      return true;
    },
    async undo({ requestId, placementInput }) {
      const tokens = readUndoThreadPlacementTokens(placementInput?.tokens ?? [requestId]);
      if (!tokens || tokens[0] !== requestId) throw new CommandError(E.ERR_INVALID_REQUEST);
      return requireFn(backend.undoThreadPlacementV1)(tokens);
    },
    async reorderThreads({ threads, placementInput }) {
      if (placementInput && threads.length) throw new CommandError(E.ERR_INVALID_REQUEST);
      const { pinnedRanks } = await requireFn(backend.reorderThreadPins)(
        placementInput ?? { threadKeys: threads.map(t => `${t.backend}:${t.threadId}`) },
      );
      return { entries: Object.entries(pinnedRanks).map(([key, rank]) => ({ key, rank })) };
    },
    async reorderDirectories({ dirs, placementInput }) {
      if (placementInput?.move && dirs.length) throw new CommandError(E.ERR_INVALID_REQUEST);
      const { pinnedRanks } = await requireFn(backend.reorderDirectoryPins)(
        placementInput?.move ? { move: placementInput.move } : { directoryKeys: dirs },
      );
      return { entries: Object.entries(pinnedRanks).map(([key, rank]) => ({ key, rank })) };
    },
    mount: request => requireFn(backend.mountRemoteChild)(request),
    parent: request => requireFn(backend.setThreadParent)(request),
    mutate: request => requireFn(backend.mutateThreadParentV1)(request),
    order: request => requireFn(backend.updateSubthreadOrder)(request),
    collapse: request => requireFn(backend.setSubthreadsCollapsed)(request),
  };
}

function scheduledPayload(thread: ThreadKey, write: NonNullable<Infer<typeof commands["schedule.upsert"]["input"]>["scheduleWrite"]>,
  viewer: string) {
  const { turn, review } = write;
  if (turn) {
    const { messagingOrigin, ...settings } = turn;
    if (messagingOrigin) return { turn: { ...settings, messageOrigin: authenticateMessagingOrigin(messagingOrigin, viewer) } };
    return { turn: { ...settings, ...(turn.messageOrigin && { messageOrigin: authenticateMessageOrigin({
      messageOrigin: turn.messageOrigin, sourceInstanceId: viewer,
    }) }) } };
  }
  if (!review) return {};
  const messaging = write.operation === "create" && write.origin === "messaging" && review.todo?.id;
  if (review.messagingSource && !messaging) throw new CommandError(E.ERR_SCOPE_DENIED);
  const messagingSource = messaging && (review.runMode === "claude-code-review" || review.messagingSource)
    ? authenticateClaudeReviewSource(local(thread).backend, review.runMode, review.messagingSource, viewer) : undefined;
  const target = review.target.type === "commit" ? { ...review.target, title: review.target.title ?? null } : review.target;
  return { review: { ...review, target, ...(messagingSource && { messagingSource }) } };
}

// An edit can fit in its RPC and still make the combined action impossible
// to read. Reserve space for the collection header and owner status changes.
function checkScheduleSize(action: Parameters<typeof scheduledRow>[0], retainedStep?: string) {
  // The scheduler preserves an omitted step on update, including when the
  // viewer was too old to read it. Budget for the resulting row.
  if (action.review && retainedStep && action.review.continuation === undefined) {
    action = { ...action, review: { ...action.review, continuation: retainedStep } };
  }
  if (encodeCbor(scheduledRow(action, true, true)).length > 240 * 1024) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
}

function bindTurnPorts(desktop: DesktopEngineServices): DesktopPlatformServices["turns"] {
  const { registry, backend } = desktop;
  async function current(thread: ThreadKey, input: { actionId: string; expectedRevision: Uint8Array }) {
    if (!desktop.scheduledAction) unsupported();
    const action = await desktop.scheduledAction(input.actionId);
    return action && action.id === input.actionId && action.backend === thread.backend && action.threadId === thread.threadId
      && Buffer.from(input.expectedRevision).equals(revision([action.id, action.updatedAt, action.status])) ? action : undefined;
  }
  return {
    queueRevision(thread, entry) {
      const current = registry.getQueuedTurnsForThread(thread).find(row => row.queueEntryId === entry);
      return current && queueRow(current).revision;
    },
    latestTurnId(thread) {
      return registry.getActiveTurnForThread(thread)?.turnId;
    },
    async messageId(thread, turnId) {
      const replay = await registry.readThreadTurnReplay({ ...thread, turnId });
      const msg = replay?.entries.find(e => e.type === "message" && e.role === "user") ?? replay?.entries[0];
      return msg?.id ?? turnId;
    },
    recover: request => requireFn(backend.controlThreadTurnRecovery)(request),
    async review(request) {
      if (request.runMode || request.afterReview === "auto-fix" || request.target.type === "pullRequests") {
        const { backends } = await registry.listBackends({ includeUnavailable: true });
        const caps = backends.find(item => item.kind === request.backend)?.capabilities;
        if ((request.runMode && !caps?.reviewRunMode) || (request.afterReview === "auto-fix" && !caps?.reviewAutoFix)
          || (request.target.type === "pullRequests" && !caps?.reviewPullRequestSet)) unsupported();
      }
      return requireFn(backend.startReview)(request);
    },
    control: request => requireFn(backend.controlActiveTurn)(request),
    dismissFailed: request => requireFn(backend.dismissFailedSubAgents)(request),
    compact: request => requireFn(backend.compactThread)(request),
    async schedule({ backend: b, threadId, existing, scheduledAt, target, scheduleWrite, repeatMs }, caller) {
      if (repeatMs !== undefined) return;
      const thread = { backend: b, threadId };
      const prior = existing && await current(thread, existing);
      if (existing && !prior) return;
      if (!Number.isSafeInteger(Number(scheduledAt))) return;
      if (scheduleWrite) {
        if (target.kind !== "thread" || target.input || target.resources) return;
        const { operation, review, turn } = scheduleWrite;
        const payload = scheduledPayload(thread, scheduleWrite, caller.authenticatedOrigin);
        if (operation === "create") {
          if (existing || scheduleWrite.kind === "notification"
            || (scheduleWrite.kind === "turn") !== !!turn || (scheduleWrite.kind === "review") !== !!review) return;
          const { operation: _, review: _review, turn: _turn, ...fields } = scheduleWrite;
          const create = { ...thread, ...fields, ...payload, scheduledFor: Number(scheduledAt) };
          checkScheduleSize({ ...create, id: "scheduled-action:" + "0".repeat(36), origin: create.origin ?? "desktop",
            status: "scheduled", createdAt: 0, updatedAt: 0 });
          const result = await requireFn(backend.createScheduledThreadAction)(create);
          return result.action.id;
        }
        if (!existing || !prior || (turn && prior.kind !== "turn") || (review && prior.kind !== "review")) return;
        const { operation: _, review: _review, turn: _turn, reschedule, ...fields } = scheduleWrite;
        const update = { id: existing.actionId, ...fields, ...payload, ...(reschedule && { scheduledFor: Number(scheduledAt) }) };
        checkScheduleSize({ ...prior, ...update }, prior.review?.continuation);
        const result = await requireFn(backend.updateScheduledThreadAction)(update);
        return result.action.id;
      }
      const scheduledFor = Number(scheduledAt);
      const base = target.kind === "thread"
        ? { kind: "turn" as const, displayText: target.input, turn: { input: [{ type: "text" as const, text: target.input }] } }
        : target.kind === "prReview"
          ? { kind: "review" as const, displayText: `PR #${target.pull.pr}`, review: { target: { type: "pullRequest" as const, url: `https://github.com/${target.pull.repository}/pull/${target.pull.pr}` } } }
          : { kind: "review" as const, displayText: target.instructions, review: { target: { type: "custom" as const, instructions: target.instructions } } };
      if (existing) {
        if (!prior || base.kind !== prior.kind) return;
        const { kind: _, ...payload } = base;
        checkScheduleSize({ ...prior, scheduledFor, ...payload }, prior.review?.continuation);
        const updated = await requireFn(backend.updateScheduledThreadAction)({ id: existing.actionId, scheduledFor, ...payload });
        return updated.action?.id ?? existing.actionId;
      }
      const created = await requireFn(backend.createScheduledThreadAction)({
        backend: b, threadId, scheduledFor, ...base,
      });
      return created.action?.id;
    },
    async cancel(input) {
      const prior = await current(input, input);
      if (!prior || reviewStepTooLong(prior.review?.continuation)) return false;
      const { action } = await requireFn(backend.cancelScheduledThreadAction)({
        id: input.actionId,
        ...(!input.nextSteps && prior.review?.continuation && { recoverReviewStep: true as const }),
      });
      // Older viewers cancel for both Edit and Delete, with no way to say
      // which. Keep the unseen instruction out of the replacement review.
      if (action.status === "cancelled" && action.review?.recoverOnCancel && action.review.continuation) {
        await recoverHiddenReviewStep(registry, local(input), action.review.continuation, action.id, prior.status === "cancelled");
      }
      return true;
    },
    async run(input) {
      if (!await current(input, input)) return false;
      await requireFn(backend.sendScheduledThreadActionNow)({ id: input.actionId });
      return true;
    },
    execution: request => requireFn(backend.setThreadExecutionMode)(request),
    queueExecution: request => requireFn(backend.queueThreadExecutionMode)(request),
    cancelExecution: request => requireFn(backend.cancelThreadExecutionModeQueue)(request),
    option: request => requireFn(backend.setAcpSessionRuntimeOption)(request),
    agent(agentId) {
      return desktop.resolveAgent?.(agentId) ?? { name: agentId };
    },
    decide: request => requireFn(backend.submitServerRequest)(request),
    guardian: request => requireFn(backend.approveGuardianDeniedAction)(request),
    continueEnvironment: request => requireFn(backend.continueThreadEnvironmentStartup)(request),
    acknowledgeEnvironment: request => requireFn(backend.acknowledgeThreadEnvironmentFailure)(request),
    manageDependency: (request, caller) => requireFn(backend.manageThreadDependencies)(
      request, { requesterInstanceId: caller.authenticatedOrigin },
    ),
    async dependency({ backend: b, threadId, action, edge }, caller) {
      const manage = requireFn(backend.manageThreadDependencies);
      if (action === "remove") {
        await manage({ action: "cancel", backend: b, threadId, dependencyId: edge.id }, { requesterInstanceId: caller.authenticatedOrigin });
      } else {
        await manage({
          action: "create", backend: b, threadId,
          mode: edge.mode === "any" ? "any" : "all",
          onFailure: edge.onFailure === "wait" ? "wait" : "notify",
          deliver: "operator",
          continuation: edge.id || "Continue after prerequisite",
          conditions: [{ backend: edge.to.backend, threadId: edge.to.threadId, when: "marked_done" }],
        }, { requesterInstanceId: caller.authenticatedOrigin });
      }
      return true;
    },
  };
}

/** Whether this owner lists the notice on that thread, in the sections `pick` names. */
async function listsNotice(
  desktop: DesktopEngineServices, thread: ReturnType<typeof local>, id: string,
  pick: (snapshot: AgentNotificationsSnapshot) => readonly AgentNotificationItem[],
) {
  const result = await desktop.notices({ action: "snapshot" });
  return result.ok && pick(result.snapshot).some(notice => notice.id === id && !notice.federationTarget
    && notice.backend === thread.backend && notice.threadId === thread.threadId);
}

// Both services check a request before they write. Their own errors are
// refusals. Any other error leaves the outcome uncertain.
async function refusable(effect: () => boolean | Promise<boolean>) {
  try {
    return await effect();
  } catch (error) {
    if (error instanceof ThreadTodoError || error instanceof ThreadReviewError) return false;
    throw error;
  }
}

function bindTodoPorts(desktop: DesktopEngineServices): DesktopPlatformServices["todos"] {
  const { reviews } = desktop;
  // The services find a card by ID alone, so check the thread and revision the
  // caller named. Each write then passes on the revision, which the service
  // compares again under its write lock.
  const currentCard = (scope: TodoScope, id: string, expected: Uint8Array) => {
    if (scope.kind !== "thread") return undefined;
    const card = desktop.reviewedStart.get(id);
    return card.backend === scope.thread.backend && card.threadId === scope.thread.threadId
      && todoRevision(card.updatedAt).equals(expected) ? card : undefined;
  };
  const autoFix = (thread: Parameters<typeof reviews.readReviewAutoFix>[0]) => {
    const { status } = reviews.readReviewAutoFix(thread);
    return { enabled: status.armedTurnIds.length > 0, version: JSON.stringify(status) };
  };
  return {
    async reviews(scope) {
      if (scope.kind === "thread") return reviews.listReviews({ ...local(scope.thread), status: "all" }).reviews;
      return reviews.listReviews({ status: "all" }).reviews;
    },
    async environment(thread) {
      // Older callers put a card ID here, so a card with this ID answers first.
      const { environments, defaultEnvironmentId } = await reviews.listDispatchEnvironments({ id: thread.threadId })
        .catch((error: unknown) => {
          if (error instanceof ThreadTodoError && error.code === "not_found") return desktop.listThreadEnvironments(local(thread));
          throw error;
        });
      return {
        id: thread.threadId,
        status: environments.length ? "available" : "none",
        version: JSON.stringify([environments.map(e => e.id), defaultEnvironmentId ?? null]),
      };
    },
    autoFix: async thread => autoFix(thread),
    write: ({ scope, itemId, revision: expected, title, status }) => refusable(() => {
      const card = currentCard(scope, itemId, expected);
      // The owner cannot rename a card, so refuse a new title instead of dropping it.
      if (title !== card?.title || !isThreadTodoStatus(status)) return false;
      return reviews.resolveTodo({ id: itemId, status }, card.updatedAt).todo.status === status;
    }),
    review: ({ scope, reviewId, revision: expected, status }) => refusable(() => {
      if (scope.kind !== "thread" || (status !== "open" && status !== "handled" && status !== "dismissed")) return false;
      const { backend, threadId } = local(scope.thread);
      const review = desktop.readReview(reviewId);
      if (review?.backend !== backend || review.threadId !== threadId
        || !revision([review.id, review.updatedAt]).equals(expected)) return false;
      reviews.updateReview({ id: reviewId, status }, review.updatedAt);
      return true;
    }),
    resolve: ({ scope, itemId, revision: expected }) => refusable(() => {
      const card = currentCard(scope, itemId, expected);
      if (!card) return false;
      reviews.resolveTodo({ id: itemId, status: "done" }, card.updatedAt);
      return true;
    }),
    batch: ({ scope, items }) => refusable(() => {
      const seen = new Map<string, number>();
      for (const item of items) {
        const card = currentCard(scope, item.itemId, item.revision);
        if (!card) return false;
        seen.set(card.id, card.updatedAt);
      }
      const { todos, failed } = reviews.resolveTodosBatch(
        { items: items.map(item => ({ id: item.itemId, status: "done" })) },
        seen,
        { atomic: true },
      );
      if (!failed) return true;
      // Some cards are settled and some are not, which neither outcome describes.
      if (todos.length) throw new Error("The owner settled only part of the batch.");
      return false;
    }),
    check: ({ scope, itemId, revision: expected, checked }) => refusable(() => {
      const split = itemId.indexOf(":");
      const id = split >= 0 ? itemId.slice(0, split) : itemId;
      const stepId = split >= 0 ? itemId.slice(split + 1) : itemId;
      const card = currentCard(scope, id, expected);
      if (!card) return false;
      reviews.setItemChecked({ id, itemId: stepId, checked }, card.updatedAt);
      return true;
    }),
    project: ({ scope, itemId, revision: expected, projectKey }, caller) => refusable(async () => {
      const card = currentCard(scope, itemId, expected);
      if (!card) return false;
      await reviews.setProject({ id: itemId, projectKey }, card.updatedAt, () => {
        try {
          caller.recheck?.();
        } catch (error) {
          throw new ThreadTodoError("conflict", error instanceof Error ? error.message : String(error));
        }
      });
      return true;
    }),
    access: ({ scope, itemId, revision: expected, peerId, enabled }, caller) => refusable(() => {
      // A card has one access setting. The owner cannot hold it for another peer.
      const card = currentCard(scope, itemId, expected);
      if (peerId !== caller.authenticatedOrigin || !card) return false;
      reviews.setAccess({ id: itemId, executionMode: enabled ? "auto" : "default" }, card.updatedAt);
      return true;
    }),
    action: ({ scope, itemId, revision: expected, actionId }) => refusable(async () => {
      const card = currentCard(scope, itemId, expected);
      const action = card?.action;
      // Starting a thread needs the reviewed form, which names the prompt and access seen.
      if (!action || action.type !== actionId || action.type === "start_thread") return false;
      return (await reviews.runAction({ id: itemId }, card.updatedAt)).todo.status === "done";
    }),
    reviewedStart: desktop.reviewedStart,
    // The item and revision name the open plan card to replace. With none open, they are not read.
    plan: ({ scope, itemId, revision: expected, plan }, caller) => refusable(async () => {
      if (scope.kind !== "thread") return false;
      const lines = plan.split("\n").map(l => l.trim()).filter(Boolean);
      const [title, ...items] = lines;
      if (!title) return false;
      await reviews.raisePlan({ ...local(scope.thread), title, items: items.length ? items : [title] }, () => {
        try {
          caller.recheck?.();
        } catch (error) {
          throw new ThreadTodoError("conflict", error instanceof Error ? error.message : String(error));
        }
      }, open => open.id === itemId && todoRevision(open.updatedAt).equals(expected));
      return true;
    }),
    async disarm({ scope, itemId, revision: expected }) {
      if (scope.kind !== "thread") return false;
      const thread = local(scope.thread);
      if (!policyState(autoFix(thread)).revision.equals(expected)) return false;
      return reviews.disarmReviewAutoFix({ ...thread, turnId: itemId }).disarmed;
    },
    deploy: unsupported,
    acknowledge: unsupported,
  };
}

function bindResearchPorts(desktop: DesktopEngineServices): DesktopPlatformServices["research"] {
  const { research, resolveResearchThread } = desktop;
  return {
    async snapshot(runId) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      const snap = research.snapshot({ ...ref, runId });
      const run = snap.runs.find(r => r.id === runId) ?? unsupported();
      return {
        state: { id: run.id, status: run.status, version: run.revision },
        cursor: { epoch: BigInt(run.revision), seq: BigInt(run.revision) },
      };
    },
    async changes(runId, since) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      const delta = research.changes({ ...ref, runId, sinceRevision: Number(since) });
      return (delta.items ?? []).map(item => {
        const rec = item.record as { title?: string; summary?: string; body?: string; task?: string };
        return {
          itemId: item.id, runId, title: rec.title ?? item.id,
          text: boundedBody(rec.summary ?? rec.body ?? rec.task ?? ""), updatedAtMs: BigInt(item.updatedAt ?? 0),
        };
      });
    },
    async events(runId) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      const page = research.events({ ...ref, runId, range: { limit: 200 } });
      return (page.events ?? []).map(ev => ({ id: String(ev.seq), status: ev.data.type, version: ev.seq }));
    },
    async search(runId, query) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      const page = research.search({ ...ref, runId, query: { query } });
      return (page.items ?? []).map(item => ({
        itemId: item.id, runId, title: item.id, text: boundedBody(item.excerpt ?? ""), updatedAtMs: BigInt(item.version ?? 0),
      }));
    },
    async item(runId, itemId) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      const ctx = research.readItem({ ...ref, runId, itemId });
      const rec = ctx.item.record as { title?: string; summary?: string; body?: string; task?: string };
      return {
        itemId: ctx.item.id, runId, title: rec.title ?? itemId,
        text: boundedBody(rec.body ?? rec.summary ?? rec.task ?? ""), updatedAtMs: BigInt(ctx.item.updatedAt ?? 0),
      };
    },
    async harnessStatus(runId) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      const status = await research.harnessStatus(ref);
      return { id: runId, status: status.configured ? "ready" : "unavailable", version: JSON.stringify(status) };
    },
    async harnessCheck(runId) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      const check = await research.harnessCheck(ref);
      return { enabled: check.ok, version: JSON.stringify(check) };
    },
    async swarms() {
      const result = await research.listMathosSwarms();
      if (!result.ok) throw new CommandError(E.ERR_INTERNAL);
      if (result.truncated) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
      return result.swarms.map(({ session, swarm }) => ({ id: session, name: swarm }));
    },
    // These compact commands do not identify a transition or a complete
    // preparation. Only research.apply can authorize those host effects.
    work: unsupported,
    prepare: unsupported,
    async withdraw({ runId }) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      research.withdraw(ref);
      return true;
    },
    update: unsupported,
    start: unsupported,
    async reconcile({ runId }) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      await research.harnessReconcile({ ...ref, runId });
      return true;
    },
  };
}

function bindFactoryPorts(
  desktop: DesktopEngineServices,
  git: DesktopPlatformServices["git"],
): DesktopPlatformServices["factory"] {
  async function project(key: string, viewer: string) {
    const projects = await desktop.factoryProjects?.(viewer);
    const match = projects?.projects.find(p => p.ownerProjectKey === key);
    if (!match?.repositoryKey) throw new CommandError(E.ERR_SCOPE_DENIED);
    return match.repositoryKey;
  }
  function validated<T>(parse: () => T): T {
    try {
      return parse();
    } catch {
      throw new CommandError(E.ERR_INVALID_REQUEST);
    }
  }
  return {
    status(request, caller) {
      return requireFn(desktop.backend.readFactoryPeerStatus)(validated(() => validateFactoryPeerStatusRequest(request)),
        { signal: caller.signal, deadlineAt: wallDeadline(caller) }, caller.authenticatedOrigin);
    },
    dispatch(request, caller) {
      return requireFn(desktop.backend.dispatchFactoryPeerThread)(validateFactoryPeerDispatchRequest(request),
        { signal: caller.signal, deadlineAt: wallDeadline(caller) }, caller.authenticatedOrigin);
    },
    configure(request, caller) {
      return requireFn(desktop.backend.configureFactoryPeer)(validateFactoryPeerConfigureRequest(request),
        { signal: caller.signal, deadlineAt: wallDeadline(caller) }, caller.authenticatedOrigin);
    },
    async items(projectKey, { authenticatedOrigin }) {
      const repository = await project(projectKey, authenticatedOrigin);
      const result = await desktop.backend.readFactoryPeerLocalItems?.({ repositoryKeys: [repository] });
      if (!result) throw new CommandError(E.ERR_INTERNAL);
      if (result.truncated) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
      return result.items.flatMap(row => {
        if (row.peer || row.projectKey !== projectKey) return [];
        const step = row.run?.running?.stepId ?? row.run?.failed?.stepId
          ?? row.plan.find(p => p.status === "current" || p.status === "blocked")?.step.id;
        return step ? [{ projectKey, runId: row.key, step, generation: BigInt(row.run?.updatedAt ?? row.lastActivityAt) }] : [];
      });
    },
    async pulls(key, caller) {
      await project(key, caller.authenticatedOrigin);
      return git.pulls(key, caller);
    },
    async policies(key, { authenticatedOrigin }) {
      const repository = await project(key, authenticatedOrigin);
      const result = await desktop.backend.readFactoryPeerPolicies?.({ repositoryKeys: [repository] });
      if (!result) throw new CommandError(E.ERR_INTERNAL);
      return result.policies.filter(p => p.ownerProjectKey === key)
        .map(p => ({ enabled: p.effectiveMode !== "off", version: JSON.stringify(p) }));
    },
    peerItems: (request, options) => requireFn(desktop.backend.readFactoryPeerLocalItems)(
      validated(() => validateFactoryPeerLocalItemsRequest(request)), options),
    peerPulls: (request, options) => requireFn(desktop.backend.readFactoryPeerPrStates)(
      validated(() => validateFactoryPeerPrStatesRequest(request)), options),
    peerPolicies: (request, options) => requireFn(desktop.backend.readFactoryPeerPolicies)(
      validated(() => validateFactoryPeerPoliciesRequest(request)), options),
    advance: (request, options) => requireFn(desktop.backend.advanceFactoryLocalStep)(
      validateFactoryRemoteAdvanceStepRequest(request, true), options),
    open: (request, options) => requireFn(desktop.backend.openFactoryLocalPullRequest)(
      validateFactoryRemoteOpenPrRequest(request), options),
    control: (request, options) => requireFn(desktop.backend.controlFactoryThreadContinuation)(
      validateFactoryRemoteControlContinuationRequest(request), options),
    setMode: (request, options) => requireFn(desktop.backend.setFactoryPeerAutopilotMode)(
      validateFactorySetPeerAutopilotModeRequest(request), options),
    sync: (request, options) => requireFn(desktop.backend.syncFactoryRefineryAssignment)(
      validateFactorySyncRefineryAssignmentRequest(request), options),
  };
}

export async function readCheckoutViews(
  desktop: Pick<DesktopEngineServices, "checkoutCatalog">,
  { authenticatedOrigin, signal, callerNamespace }: { authenticatedOrigin: string; signal: AbortSignal; callerNamespace?: string },
) {
  if (callerNamespace !== undefined) throw new CommandError(E.ERR_SCOPE_DENIED);
  const rows: import("../resource-checkouts/checkout-peer-catalog").CheckoutView[] = [];
  let generation: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await desktop.checkoutCatalog(authenticatedOrigin, rows.length);
    if (!page || typeof page !== "object" || !("version" in page) || page.version !== 1
      || !("views" in page) || !Array.isArray(page.views) || !("more" in page) || typeof page.more !== "boolean"
      || !("generation" in page) || typeof page.generation !== "string"
      || (generation !== undefined && generation !== page.generation)
      || (page.more && !page.views.length)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    generation = page.generation;
    rows.push(...page.views);
    if (!page.more) return rows;
  } while (rows.length < 200);
  throw new CommandError(E.ERR_ITEM_TOO_LARGE);
}

function bindCheckoutPorts(desktop: DesktopEngineServices): DesktopPlatformServices["checkout"] {
  const act = (viewer: string, payload: unknown) => {
    if (!desktop.checkoutAction) unsupported();
    return desktop.checkoutAction(viewer, payload);
  };
  return {
    authority: bindCheckoutAuthority(act),
    async discover(caller) {
      return (await readCheckoutViews(desktop, caller)).map(({ resource }) => resource);
    },
    async status(allocation, caller) {
      const views = await readCheckoutViews(desktop, caller);
      for (const { resource } of views) {
        const match = resource.allocations.find(a => a.allocationId === allocation.allocationId);
        if (match) return { id: match.allocationId, status: "active", version: match.generation };
      }
      return { id: allocation.allocationId, status: "ended", version: String(allocation.generation) };
    },
  };
}

function bindHostPorts(desktop: DesktopEngineServices, owner: string): DesktopPlatformServices["host"] {
  const { backend, adminHost } = desktop;
  return {
    async capture() {
      const status = await requireFn(backend.readPwrSnapConnectionStatus)();
      return {
        id: status.connectionId, status: status.availability, version: JSON.stringify(status),
        capture: omitUndefinedFields(status),
      };
    },
    shutdown: () => adminHost?.shutdownState ? adminHost.shutdownState() : unsupported(),
    update: () => adminHost?.updateState ? adminHost.updateState() : unsupported(),
    policy: () => adminHost?.hostPolicy ? adminHost.hostPolicy() : unsupported(),
    peers: () => adminHost?.peers ? adminHost.peers() : unsupported(),
    // This host has no measurement of the caller’s round-trip time.
    probe: unsupported,
    async launch({ applicationId, launch }) {
      if (!launch) return false;
      return (await requireFn(backend.openApplication)({ applicationId, ...launch })).opened === true;
    },
    trust(projectPath, { enabled, trust }) {
      if (!enabled) throw new CommandError(E.ERR_INVALID_REQUEST);
      return requireFn(backend.trustCodexProject)({ projectPath, ...trust });
    },
    async icon({ icon, assignment }) {
      if (!assignment?.clear && !isCelestialIconId(icon)) throw new CommandError(E.ERR_INVALID_REQUEST);
      return (await requireFn(backend.setCelestialIcon)({
        instanceId: assignment?.instanceId ?? owner, icon: isCelestialIconId(icon) && !assignment?.clear ? icon : null,
      })).assignments;
    },
    async name({ shortName, assignment }) {
      return (await requireFn(backend.setFederationShortName)({
        instanceId: assignment?.instanceId ?? owner, shortLabel: assignment?.clear ? null : shortName,
      })).entries;
    },
    intake(intake) {
      return requireFn(backend.starMapIntake)(intake, "federation");
    },
    peerPolicy: (input, caller) => adminHost?.peerPolicy ? adminHost.peerPolicy(input, caller.authenticatedOrigin) : unsupported(),
    membership: (input, caller) => adminHost?.membership ? adminHost.membership(input, caller.authenticatedOrigin) : unsupported(),
  };
}

export function buildDesktopPlatformServices(params: {
  owner: string;
  reviewOwner?: (caller: OwnerContext) => string;
  workspaceSession?: (viewer: string) => AbortSignal | undefined;
  desktop: DesktopEngineServices;
  services: FederationServices;
  isThreadServices: (s: FederationServices) => s is import("./pwf3-desktop-engine").DesktopThreadServices;
  pty: DesktopPlatformServices["pty"];
  leaseTarget: AsyncLocalStorage<string>;
  input: DesktopServices["input"];
  upload: DesktopPlatformServices["messaging"]["upload"];
}): DesktopPlatformServices {
  const { owner, desktop, services, isThreadServices, pty, leaseTarget, input, upload } = params;
  const { registry, backend } = desktop;
  const git = bindGitPorts(desktop, params.reviewOwner ?? (() => owner));
  const pinPages = new FederationNavigationPageDeltas({ shiftedPinContinuations: true });
  const handoff = (automated?: boolean) => {
    if (automated) assertDesktopProviderAutomationAllowed({ provider: "codex", callerOrigin: "federated_agent" });
    const svc = desktop.handoff();
    if (!svc) throw new CommandError(E.ERR_PEER_DISCONNECTED);
    return svc;
  };
  return {
    ...desktop,
    work: ownerWork(desktop),
    ownerState: (topic, after) => desktop.ownerState?.(topic, after) ?? unsupported(),
    input,
    workspacePage: desktop.workspacePage ?? (backend.getNavigationQueryPage
      ? async (selector, caller) => {
        const request = {
          protocol: 2,
          consumer: selector.consumer,
          query: selector.query,
          ...(selector.backend && { backend: selector.backend }),
          ...(selector.readReason && { readReason: selector.readReason }),
          ...(selector.pageSize && { pageSize: selector.pageSize }),
          ...(selector.cursor && { cursor: selector.cursor }),
          ...(selector.anchor && { anchor: "key" in selector.anchor
            ? { kind: "directory", key: selector.anchor.key } : { kind: "thread", ref: local(selector.anchor) } }),
          ...(selector.retainedRange && { retainedRange: selector.retainedRange }),
          ...(selector.completeBaselineRevision && { completeBaselineRevision: selector.completeBaselineRevision }),
        } as unknown as Parameters<NonNullable<FederationBackendOperations["getNavigationQueryPage"]>>[0];
        const session = selector.ownerPageBase !== undefined ? params.workspaceSession?.(caller.authenticatedOrigin) : undefined;
        const result = await backend.getNavigationQueryPage!(request, { signal: caller.signal });
        const limit = selector.pageSize ?? 100;
        if (result.entries.length + (result.directories?.length ?? 0) + (result.modelGroups?.length ?? 0) > limit) {
          throw new CommandError(E.ERR_ITEM_TOO_LARGE);
        }
        // Fingerprint only the authorized page. An unchanged answer covers
        // the whole group and must leave the previous page tokens intact.
        const offered = session && !session.aborted && !result.unchanged && result.entries.length
          ? pinPages.encode(caller.authenticatedOrigin, session, { ...request, ownerPageBase: selector.ownerPageBase }, result)
          : undefined;
        const patch = offered?.ownerPagePatch;
        const ownerPagePatch: QueryResult<"navigation.workspace">["ownerPagePatch"] = patch && {
          token: patch.token,
          ...(patch.base && { delta: {
            base: patch.base,
            slots: result.entries.map((_, i): number | [number, string] => {
              const prior = patch.slots?.[i] ?? i;
              const order = patch.orderKeys?.[i];
              return order === undefined ? prior : [prior, order];
            }),
          } }),
        };
        const threads = (offered ?? result).entries.map(entry => projectWorkspaceFullRow(entry.row, {
          orderKey: entry.orderKey,
          siblingOrder: entry.siblingOrder,
          attentionRank: entry.attentionRank,
          ...(entry.placement.kind === "child"
            ? { parent: entry.placement.parent }
            : { directoryAncestors: entry.placement.directoryAncestors }),
        }));
        const directories = (result.directories ?? []).map(dir => {
          const { key, label, path, kind, threadFilterMatchCount, pinnedRank, ...directoryFields } = dir;
          return omitUndefinedFields({
            key, label, path, kind, threadFilterMatchCount, pinnedRank,
            ...(selector.pageIdentity ? { directoryFields } : {
              threadCount: threadFilterMatchCount,
              git: dir.gitStatus && path ? projectWorkspaceGitSummary(dir.gitStatus, {
                dirId: key, path, gitFlags: 0,
                gitRev: wireRevision(Buffer.from(JSON.stringify(dir.gitStatus))).subarray(0, 16),
              }) : undefined,
            }),
          });
        });
        function dependencies(value: typeof result.metadataDependencies) {
          if (!value || value.prKeys.length || value.threadKeys.length > 4096 || (value.workingStatePaths?.length ?? 0) > 4096) return;
          return { ...value, threadKeys: [...value.threadKeys] };
        }
        const modelGroups = selector.query.kind === "model-inventory" ? result.modelGroups : undefined;
        return omitUndefinedFields({
          identity: selector.pageIdentity ? {
            queryKey: result.queryKey, countsRevision: result.countsRevision, observation: result.observation,
            complete: result.complete, directoryMatch: result.directoryMatch, selectionDirectory: result.selectionDirectory,
            facets: result.facets, metadataDependencies: dependencies(result.metadataDependencies),
            childRowDependencies: dependencies(result.childRowDependencies),
            directoryGitProof: result.directoryGitProof && result.directoryGitProof.directories.length <= 4096 ? {
              version: 1 as const, directories: result.directoryGitProof.directories.map(([key, hash]): [string, string] => [key, hash]),
            } : undefined,
          } : undefined,
          // Relays and viewers through 1.6.39 require an unchanged page's
          // revision to echo the baseline. It has no cursor to continue.
          revision: result.unchanged ? result.countsRevision : result.generation,
          ownerEpoch: result.ownerEpoch,
          nextCursor: result.nextCursor,
          unchanged: result.unchanged,
          metadata: result.counts && result.coverage ? omitUndefinedFields({
            counts: selector.pageIdentity ? result.counts : { ...result.counts, backends: undefined, providers: undefined },
            coverage: result.coverage,
            collectionSize: result.collectionSize,
            attentionReactionFacets: result.attentionReactionFacets,
            lensReactionFacets: result.lensReactionFacets,
          }) : undefined,
          threads,
          directories,
          modelGroups,
          rangeUnchanged: result.rangeUnchanged,
          rangeStart: result.rangeStart,
          ownerPagePatch,
        });
      } : undefined),
    launchpadConfig: desktop.launchpadConfig ?? (backend.getNavigationLaunchpadConfig
      ? async selector => {
        const result = await backend.getNavigationLaunchpadConfig!({
          protocol: 2,
          ...(selector.directoryKey && { directoryKey: selector.directoryKey }),
          ...(selector.knownRevision && { knownRevision: selector.knownRevision }),
        });
        if (selector.configuration) {
          const { revision, unchanged, directoryKey, defaults, directoryGitStatus } = result;
          const launchpad = result.launchpad && redactLaunchpadAgentDraft(result.launchpad);
          if (launchpad) delete launchpad.federationTarget;
          return omitUndefinedFields({ revision, unchanged, directoryKey, configuration: {
            defaults: defaults && launchpadSettings(defaults), launchpad: launchpad && launchpadSettings(launchpad), directoryGitStatus,
          } });
        }
        const projectLaunch = (item: Record<string, unknown> | undefined) => item && typeof item.backend === "string"
          ? omitUndefinedFields({
            backend: item.backend,
            model: typeof item.model === "string" ? item.model : undefined,
            executionMode: typeof item.executionMode === "string" ? item.executionMode : undefined,
            workMode: typeof item.workMode === "string" ? item.workMode : undefined,
            branchName: typeof item.branchName === "string" ? item.branchName : undefined,
            reasoningEffort: typeof item.reasoningEffort === "string" ? item.reasoningEffort : undefined,
            fastMode: typeof item.fastMode === "boolean" ? item.fastMode : undefined,
            serviceTier: typeof item.serviceTier === "string" ? item.serviceTier : undefined,
            codexEnvironmentId: typeof item.codexEnvironmentId === "string" ? item.codexEnvironmentId : undefined,
            codexEnvironmentActionId: typeof item.codexEnvironmentActionId === "string" ? item.codexEnvironmentActionId : undefined,
            codexModelProviderId: typeof item.codexModelProviderId === "string" ? item.codexModelProviderId : undefined,
            tokenMiserEnabled: typeof item.tokenMiserEnabled === "boolean" ? item.tokenMiserEnabled : undefined,
            prAutoDispatchEnabled: typeof item.prAutoDispatchEnabled === "boolean" ? item.prAutoDispatchEnabled : undefined,
          }) : undefined;
        const git = result.directoryGitStatus;
        const dirKey = selector.directoryKey ?? result.launchpad?.directoryKey;
        const dirPath = result.launchpad?.directoryPath ?? dirKey;
        return omitUndefinedFields({
          revision: result.revision ?? "v1",
          unchanged: result.unchanged,
          directoryKey: dirKey,
          defaults: projectLaunch(result.defaults as unknown as Record<string, unknown> | undefined),
          launchpad: projectLaunch(result.launchpad as unknown as Record<string, unknown> | undefined),
          directoryGitStatus: git && dirPath ? projectWorkspaceGitSummary(git, {
            dirId: dirKey ?? dirPath, path: dirPath, gitFlags: 0,
            gitRev: wireRevision(Buffer.from(JSON.stringify(git))).subarray(0, 16),
          }) : undefined,
        }) as unknown as QueryResult<"navigation.launchpad">;
      } : undefined),
    searchMetadata: desktop.searchMetadata ?? (backend.searchFederatedThreads || backend.searchNavigationThreads
      ? async (selector, caller) => {
        if (selector.jump) {
          if (selector.rankedMetadata || selector.limit > 50 || selector.backend || selector.projectKeys || selector.threadFilter
            || selector.includeArchived !== undefined || selector.updatedAfter !== undefined || selector.updatedBefore !== undefined) {
            throw new CommandError(E.ERR_INVALID_REQUEST);
          }
          const jump = await requireFn(backend.searchNavigationThreads)({
            query: selector.query, limit: selector.limit,
          }, { signal: caller.signal });
          if (jump.results.length > selector.limit) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
          return { threads: [], totalCount: jump.results.length, truncated: !!jump.incomplete,
            jumpResults: omitUndefinedFields({
              results: jump.results.map(projectChildSummary), notes: jump.notes, incomplete: jump.incomplete,
            }) };
        }
        const { backend: scope, updatedAfter, updatedBefore } = selector;
        if ((scope !== undefined && scope !== "all" && !isAppServerBackendKind(scope))
          || [updatedAfter, updatedBefore].some(time => time !== undefined && time > BigInt(Number.MAX_SAFE_INTEGER))) {
          throw new CommandError(E.ERR_INVALID_REQUEST);
        }
        // The original metadata selector allowed arbitrary string IDs. Check
        // them against the same closed vocabulary as ranked content search.
        const threadFilter = selector.threadFilter && rankedThreadFilter.parse(selector.threadFilter, "encode", []).value;
        const { threads, totalCount, truncated } = await requireFn(backend.searchFederatedThreads)({
          query: selector.query, limit: selector.limit,
          ...(scope && { backend: scope }),
          ...(selector.includeArchived !== undefined && { includeArchived: selector.includeArchived }),
          ...(selector.projectKeys && { projectKeys: selector.projectKeys }),
          ...(threadFilter && { threadFilter }),
          ...(updatedAfter !== undefined && { updatedAfter: Number(updatedAfter) }),
          ...(updatedBefore !== undefined && { updatedBefore: Number(updatedBefore) }),
        }, { signal: caller.signal });
        if (selector.rankedMetadata) {
          const matches = threads.map(thread => {
            // Local linked directories can carry explicit undefined optionals.
            // Omit them before the child projection validates nested fields.
            const { summary, isPinned, archiveRetentionStartedAt, archiveRetentionProtectedReason, ...candidate } = thread;
            return {
              ...projectChildSummary(omitUndefinedFields({ inbox: { inInbox: false }, ...candidate })),
              ...omitUndefinedFields({ summary, isPinned, archiveRetentionStartedAt, archiveRetentionProtectedReason }),
            };
          });
          return { threads: [], matches, totalCount, truncated };
        }
        return { threads: threads.map(t => projectWorkspaceFullRow({ inbox: { inInbox: false }, ...t })), totalCount, truncated };
      } : undefined),
    async inventory(_viewer, signal) {
      const index = await loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", registry, signal, reuseSettledLive: true });
      return { index, snapshot: { epoch: BigInt(Date.now()), seq: 0n } };
    },
    tcp: {
      services,
      threads: () => isThreadServices(services) ? services.threads(leaseTarget.getStore()) : unsupported(),
      hasThread: (_, thread) => isThreadServices(services) && services.hasThread(thread),
    },
    pty,
    ledger: target => desktop.overlay.readThreadPricing(target),
    familyPricing: request => requireFn(backend.readThreadFamilyPricing)(request),
    analyzeTools: target => requireFn(backend.analyzeThreadToolHistory)(target),
    files: bindDesktopFiles(desktop),
    usage: {
      async activity(thread) {
        return (await desktop.overlay.readThreadPricing(thread)).lines;
      },
      async pricing(thread) {
        const { lines } = await desktop.overlay.readThreadPricing(thread);
        const totals = { inputTokens: 0, outputTokens: 0, totalCostMicros: 0 };
        for (const line of lines) {
          totals.inputTokens += line.inputTokens;
          totals.outputTokens += line.outputTokens;
          totals.totalCostMicros += line.totalCostMicros;
        }
        if (!Object.values(totals).every(Number.isSafeInteger)) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
        return totals;
      },
      readWindow: request => requireFn(backend.readUsageActivity)(request),
      analyze: request => requireFn(backend.analyzeUsageActivity)(request),
    },
    mcp: {
      listConnections: async () => (await requireFn(backend.listMcpConnections)()).connections,
      resolve: (viewer, appId) => desktop.mcpResolve?.(viewer, appId),
      async reload(_caller, thread = { backend: "codex", threadId: "owner" }) {
        if (thread.backend !== "codex") return false;
        const result = await requireFn(backend.reloadCodexMcpConfig)(thread);
        return result.queued && result.backend === thread.backend && result.threadId === thread.threadId;
      },
    },
    workspace: bindWorkspacePorts(desktop, owner),
    placement: bindPlacementPorts(desktop),
    turns: bindTurnPorts(desktop),
    git,
    // Lane 4 owns stream lifetimes. There is no detached stream control plane.
    streams: { open: unsupported, close: unsupported },
    todos: bindTodoPorts(desktop),
    operator: {
      async requests(thread, filter) {
        if (filter === "dismissed") {
          const dismissed = desktop.questions.listDismissed(thread);
          return {
            questions: dismissed.map(messageId => ({
              ...thread, messageId, createdAt: 0, questions: [{ title: messageId }],
            })) as unknown as ReturnType<typeof desktop.questions.list>["questions"],
            serverRequests: [],
            seenKeys: [],
          };
        }
        const response = desktop.questions.list(thread);
        return {
          ...response,
          questions: filter === "pending" ? response.questions : response.questions,
          serverRequests: desktop.questions.listPending(thread),
        };
      },
      async reply({ backend: b, threadId, requestId, text }) {
        const { questions } = desktop.questions.list({ backend: b, threadId });
        if (!questions.some(question => question.messageId === requestId)) return false;
        await desktop.questions.reply({ backend: b, threadId, input: [{ type: "text", text }] });
        return true;
      },
    },
    notifications: {
      async snapshot() {
        const result = await desktop.notices({ action: "snapshot" }, { titled: true });
        if (!result.ok) throw new CommandError(E.ERR_INTERNAL);
        return result.snapshot;
      },
      async seen({ backend: b, threadId, requestId }) {
        // The owner stores a mark under the item's own key, not the ID the viewer lists.
        const thread = { backend: b, threadId };
        const key = desktop.questions.list(thread).questions.some(question => question.messageId === requestId)
          ? operatorQuestionItemKey(b, threadId, requestId)
          : desktop.questions.listPending(thread).some(({ notification }) => notification.params.requestId === requestId)
            ? operatorServerRequestItemKey(b, threadId, requestId) : undefined;
        if (!key) return false;
        desktop.questions.markSeen({ keys: [key] });
        return true;
      },
      async dismiss({ requestId, ...thread }) {
        if (!await listsNotice(desktop, thread, requestId, ({ unread, earlier }) => [...unread, ...earlier])) return false;
        return (await desktop.notices({ action: "dismiss", id: requestId })).ok;
      },
      async manage({ requestId, enabled, ...thread }) {
        // A cancelled notice cannot be scheduled again from here.
        if (enabled || !await listsNotice(desktop, thread, requestId,
          ({ scheduled }) => scheduled.filter(({ status }) => status === "scheduled" || status === "held"))) return false;
        return (await desktop.notices({ action: "cancel", id: requestId })).ok;
      },
    },
    handoff: {
      async prepare(req) {
        return omitUndefinedFields(await handoff(req.automatedInitiator).prepare(req));
      },
      async import(req, caller) {
        return omitUndefinedFields(await handoff(req.automatedInitiator).receive(caller.authenticatedOrigin, req));
      },
      async send({ threadId, backend: b, continuation, ...req }) {
        return omitUndefinedFields(await handoff(req.automatedInitiator).send({
          ...req, sourceBackend: b, sourceThreadId: threadId,
          ...(continuation && { continuation: ownerAccess(continuation) }),
        }));
      },
    },
    messaging: {
      originals: desktop.messagingOriginals
        ? (selector, caller) => desktop.messagingOriginals!.list(caller.authenticatedOrigin, selector)
        : undefined,
      exportOriginal: desktop.messagingOriginals
        ? (context, req, caller) => desktop.messagingOriginals!.exportOriginal(caller.authenticatedOrigin, context, req)
        : undefined,
      async supportsPdf(dest) {
        return await requireFn(backend.supportsMessagingPdfTools)({
          backend: isAppServerBackendKind(dest.platform) ? dest.platform : "codex",
          threadId: dest.channelId,
        });
      },
      resolve: (operation, caller) => desktop.messagingDestinations?.resolve
        ? desktop.messagingDestinations.resolve(caller.authenticatedOrigin, operation) : unsupported(),
      destinations: caller => desktop.messagingDestinations?.destinations
        ? desktop.messagingDestinations.destinations(caller.authenticatedOrigin) : unsupported(),
      binding: (dest, caller) => desktop.messagingDestinations?.binding
        ? desktop.messagingDestinations.binding(caller.authenticatedOrigin, dest) : unsupported(),
      deliver: (req, caller) => desktop.messagingDestinations?.deliver
        ? desktop.messagingDestinations.deliver(
          caller.authenticatedOrigin,
          { platform: req.platform, channelId: req.channelId, ...(req.bindingId ? { bindingId: req.bindingId } : {}) },
          { input: req.input, ...(req.resources ? { resources: req.resources } : {}) },
        ) : unsupported(),
      unbind: (req, caller) => requireFn(backend.revokeThreadMessagingBindingV1)(
        req, { requesterInstanceId: caller.authenticatedOrigin },
      ),
      upload,
    },
    factory: bindFactoryPorts(desktop, git),
    research: bindResearchPorts(desktop),
    checkout: bindCheckoutPorts(desktop),
    host: bindHostPorts(desktop, owner),
    ...(desktop.outpostHost && {
      outpost: {
        ...(desktop.outpostHost.modelSync && {
          modelSync: (req, caller) => desktop.outpostHost!.modelSync!(req, caller.authenticatedOrigin),
        }),
        ...(desktop.outpostHost.update && {
          update: (req, caller) => desktop.outpostHost!.update!(req, caller.authenticatedOrigin),
        }),
        ...(desktop.outpostHost.shutdown && {
          shutdown: (req, caller) => desktop.outpostHost!.shutdown!(req, caller.authenticatedOrigin,
            () => !!caller.currentAccess?.()?.caps.includes("outpost_host_policy_v1")),
        }),
      },
    }),
  };
}

export { boundedBody, operatorText, policyState };
