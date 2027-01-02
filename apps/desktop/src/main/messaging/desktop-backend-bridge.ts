import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { navigationDirectoriesWithActiveDemand, navigationSettledThreadResolver } from "@pwragent/owner-core/navigation-query-projection";
import { createHash, randomUUID } from "node:crypto";
import { NavigationDetailService } from "../app-server/navigation-detail-service";
import { readNavigationFilterFacts } from "../app-server/navigation-filter-facts";
import { awaitStartupProviderCoverage, loadLocalNavigationQueryIndex, navigationPullRequestProjection, isExplicitSettledPrRequest } from "../app-server/navigation-query-source";
import { reconcileWindowsDirectoryAliases } from "../app-server/navigation-windows-directory-aliases";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { getDesktopNavigationQueryStore } from "../app-server/navigation-query-store";
import { createThreadSettlementReader } from "../app-server/thread-settlement-placement";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { pendingPlanProposal } from "@pwragent/shared/plan-review";
import type { SavedPromptsListRequest, SavedPromptsListResult } from "@pwragent/shared/saved-prompts";
import { resolvePwragentRoot } from "../profile";
import {
  listSavedPrompts,
  parseSavedPromptsListRequest,
  resolveSavedPromptsDirectory,
} from "../saved-prompts/saved-prompts-store";
import type {
  AgentEvent,
  CancelThreadExecutionModeQueueRequest,
  CancelThreadExecutionModeQueueResponse,
  CancelQueuedTurnRequest,
  CancelQueuedTurnResponse,
  ReadQueuedTurnRequest,
  ReadQueuedTurnResponse,
  CompactThreadRequest,
  CompactThreadResponse,
  EnsureDirectoryLaunchpadRequest,
  EnsureDirectoryLaunchpadResponse,
  InterruptTurnRequest,
  InterruptTurnResponse,
  MaterializeDirectoryLaunchpadOptions,
  MaterializeDirectoryLaunchpadRequest,
  MaterializeDirectoryLaunchpadResponse,
  SetAcpSessionRuntimeOptionRequest,
  SetAcpSessionRuntimeOptionResponse,
  SetThreadExecutionModeRequest,
  SetThreadExecutionModeResponse,
  SetThreadModelSettingsRequest,
  SetThreadModelSettingsResponse,
  StartTurnRequest,
  StartTurnResponse,
  SteerTurnRequest,
  SteerTurnResponse,
  StartThreadRequest,
  StartThreadResponse,
  StartReviewRequest,
  ApproveGuardianDeniedActionRequest,
  ApproveGuardianDeniedActionResponse,
  SubmitServerRequestRequest,
  SubmitServerRequestResponse,
  UpdateDirectoryLaunchpadRequest,
  UpdateDirectoryLaunchpadResponse,
} from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
  AppServerThreadMessage,
  AppServerThreadPlanEntry,
  AppServerThreadReplay,
  AppServerListSkillsRequest,
  AppServerListSkillsResponse,
  AppServerThreadStatus,
  HandoffThreadWorkspaceRequest,
  HandoffThreadWorkspaceResponse,
  ReadThreadWorktreeLockRequest,
  ReadThreadWorktreeLockResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  SetThreadLockRequest,
  SetThreadLockResponse,
  FederationJumpSearchRequest,
  FederationJumpSearchResponse,
  GetNavigationSnapshotRequest,
  NavigationQueryRequest,
  NavigationQueryPage,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  NavigationLaunchpadConfigRequest,
  NavigationLaunchpadConfigResponse,
  NavigationSnapshot,
  NavigationThreadSummary,
  ThreadAgentMetadata,
  ThreadMessagingBindingTransition,
  ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import type {
  CreateScheduledThreadActionRequest,
  ListScheduledThreadActionsRequest,
  ListScheduledThreadActionsResponse,
  ScheduledThreadActionIdRequest,
  ScheduledThreadActionMutationResponse,
  UpdateScheduledThreadActionRequest,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import type {
  FederationCapability,
  FederationEventSubscription,
  FederationHealthStatus,
  FederationInstanceId,
  FederationThreadSearchRequest,
  FederationThreadSearchResponse,
  FederationRemoteTarget,
  FederationTarget,
  FederationThreadSelection,
} from "@pwragent/shared/contracts/federation";
import type { ListBackendsRequest, ListBackendsResponse } from "@pwragent/shared/contracts/backend";
import type {
  ListThreadTodosRequest,
  ListThreadTodosResponse,
  ResolveThreadTodoRequest,
  RunThreadTodoActionRequest,
  SetThreadTodoAccessRequest,
  SetThreadTodoItemCheckedRequest,
  ThreadTodoMutationResponse,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  ThreadTodoOperation,
  ThreadTodoOperationRequest,
  ThreadTodoOperationResponse,
} from "../federation/federation-thread-todos";
import type { MessagingImagePart } from "@pwragent/messaging-interface";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import { buildFederatedThreadRef, isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import { federationShortNameKey } from "@pwragent/shared/contracts/federation-short-names";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import type {
  MessagingBackendBridge,
  MessagingLastAssistantReply,
  MessagingThreadAdmissionState,
} from "./core/messaging-adapter";
import { MessagingFederatedThreadTargetError } from "./core/messaging-adapter";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { buildMessageContent } from "../codex-app-server/desktop-client";
import { getMainLogger } from "../log";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { resolveScratchProjectsRoots } from "../app-server/scratch-projects";
import { hasFederationErrorCode } from "../federation/federation-rpc";
import { findAssistantMessageForText } from "./find-assistant-reply-message";
import { buildMessagingBindingsByThreadKey } from "./messaging-bindings-snapshot";
import { hydrateLaunchpadCodexEnvironmentOptions } from "../app-server/codex-environment-config";
import {
  materializeFederatedTranscriptMessageImagesForMessaging,
  materializeTranscriptMessageImagesForMessaging,
} from "../transcript-images";
import type { BackendPort } from "../federation/owner-access";
import { searchFederatedThreadsOnOwner } from "../federation/federated-search-service";
import {
  FederatedThreadTargetError,
  resolveFederatedThreadTarget,
} from "../federation/federated-thread-target-service";
import { getScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { bundledSkillRootAliases } from "../agent-tools/bundled-skill-root";
import { selectStaleDirectoryGitStatusKeys } from "../app-server/directory-git-status-refresh-policy";

type MessagingBackend = BackendPort<
  "readMessagingPlatformStatuses" | "resolveThread" | "lookupArchivedThreads" |
  "approveGuardianDeniedAction" | "cancelQueuedTurn" | "cancelScheduledThreadAction"
  | "cancelThreadExecutionModeQueue" | "compactThread" | "createScheduledThreadAction"
  | "ensureDirectoryLaunchpad" | "handoffThreadWorkspace" | "interruptTurn" | "listBackends"
  | "listScheduledThreadActions" | "listSkills" | "materializeDirectoryLaunchpad" | "readQueuedTurn"
  | "readThread" | "readTranscriptImage" | "readTurnAssistantReply" | "resolveThreadAdmissionState"
  | "sendScheduledThreadActionNow" | "setAcpSessionRuntimeOption" | "setThreadExecutionMode"
  | "setThreadLock" | "setThreadModelSettings" | "startReview" | "startThread" | "startTurn"
  | "steerTurn" | "submitServerRequest" | "supportsMessagingPdfTools" | "updateScheduledThreadAction"
>;

export type DesktopMessagingFederationBridge = {
  connectedPeerTargets(): Array<{
    target: FederationRemoteTarget;
    label: string;
    shortLabel?: string;
    capabilities: FederationCapability[];
  }>;
  knownLocalInstanceId?(): string | undefined;
  health(): Promise<FederationHealthStatus>;
  onRemoteBackendEvent(
    listener: (event: AgentEvent) => void | Promise<void>,
  ): () => void;
  setEventSubscriptions?(
    consumerId: string,
    subscriptions: readonly FederationEventSubscription[],
  ): FederationEventSubscription[];
  remoteBackend(target: FederationRemoteTarget): MessagingBackend;
  remoteNavigationQueryPage?(target: FederationRemoteTarget, request: NavigationQueryRequest,
    rpcOptions?: { deadlineAt: number; signal: AbortSignal }): Promise<NavigationQueryPage>;
  remoteNavigationSelectedDetail?(target: FederationRemoteTarget, request: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse>;
  remoteNavigationLaunchpadConfig?(target: FederationRemoteTarget, request: NavigationLaunchpadConfigRequest): Promise<NavigationLaunchpadConfigResponse>;
  remoteNavigationSnapshot(
    target: FederationRemoteTarget,
    request: GetNavigationSnapshotRequest,
    selectionOverride?: FederationThreadSelection,
    rpcOptions?: { deadlineAt?: number },
  ): Promise<NavigationSnapshot>;
  requestThreadTodoOperation?<K extends ThreadTodoOperation>(
    target: FederationRemoteTarget,
    operation: K,
    request: ThreadTodoOperationRequest<K>,
  ): Promise<ThreadTodoOperationResponse<K>>;
};

const bridgeLog = getMainLogger("pwragent:messaging-backend-bridge");

type AssistantImageRequest = Parameters<
  NonNullable<MessagingBackendBridge["resolveAssistantMessageImages"]>
>[0];

import { getMcpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { manageDesktopAgentPresets } from "../storage/desktop-agent-presets";

export class DesktopMessagingBackendBridge implements MessagingBackendBridge {
  readonly ownsTurnQueue = true;

  listAgentPresets() {
    return manageDesktopAgentPresets({ action: "list" }).filter((preset) => preset.availableInMessaging === true);
  }

  listAgentPresetConnections() {
    return getMcpConnectionGatewayService().listConnections({ cachedLocalStatus: true });
  }

  async readQueuedTurn(request: ReadQueuedTurnRequest): Promise<ReadQueuedTurnResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    return remote ? await remote.readQueuedTurn(stripFederationTarget(request)) : await this.registry.readQueuedTurn(request);
  }

  async cancelQueuedTurn(request: CancelQueuedTurnRequest): Promise<CancelQueuedTurnResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    return remote ? await remote.cancelQueuedTurn(stripFederationTarget(request))
      : this.registry.cancelQueuedTurnWithDisposition(request.queueEntryId, "Cancelled from messaging.", request.expectedContentHash);
  }

  private readonly assistantImageResolutions = new Map<
    string,
    Promise<MessagingImagePart[]>
  >();

  constructor(
    private readonly registry: DesktopBackendRegistry = getDesktopBackendRegistry(),
    private readonly federation?: DesktopMessagingFederationBridge,
  ) {}

  getLocalFilePrivateStorageRoots(): readonly string[] {
    return this.registry.getLocalFilePrivateStorageRoots();
  }

  async getThreadAdmissionState(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }): Promise<MessagingThreadAdmissionState> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      const target = request.federationTarget;
      if (!target || !isRemoteFederationTarget(target) || !this.federation) {
        throw new Error(
          "Remote messaging admission requires a federation target.",
        );
      }
      if (!remote.resolveThreadAdmissionState) {
        throw new Error("Upgrade the owning instance to support exact messaging admission before sending to this thread.");
      }
      let state: MessagingThreadAdmissionState;
      try {
        state = await remote.resolveThreadAdmissionState({ backend: request.backend, threadId: request.threadId });
      } catch (error) {
        if (isFederationMethodNotFoundError(error)) {
          throw new Error("Upgrade the owning instance to support exact messaging admission before sending to this thread.", { cause: error });
        }
        throw error;
      }
      if (state.thread && (state.thread.source !== request.backend || state.thread.id !== request.threadId)) {
        throw new Error("Messaging admission belongs to a different thread.");
      }
      const instanceLabel = this.federation.connectedPeerTargets().find(
        (peer) => peer.target.instanceId === target.instanceId,
      )?.label ?? target.instanceId;
      return {
        ...state,
        ...(state.thread
          ? {
              thread: {
                ...state.thread,
                federation: {
                  instanceLabel,
                  ref: buildFederatedThreadRef({
                    backend: request.backend,
                    instanceId: target.instanceId,
                    threadId: request.threadId,
                  }),
                },
              },
            }
          : {}),
      };
    }

    const store = getDesktopOverlayStore();
    const overlay = await store.getThreadOverlayState({
      backend: request.backend,
      threadId: request.threadId,
    });
    // Read synchronous owner state after the last I/O boundary. A mode change
    // while the overlay read waits must be reflected in this admission.
    const cached = this.registry.getCachedThreadSummary({
      backend: request.backend,
      threadId: request.threadId,
    });
    const activeTurn = this.registry.getActiveTurnForThread(request);
    const pendingRequest = this.registry.getPendingRequestForThread(request);
    const threadStatus = this.registry.isThreadTurnOccupied(request)
      ? "active"
      : "idle";
    const queuedExecutionMode = this.registry.getQueuedExecutionModeForThread(request);
    const queuedTurns = this.registry.getQueuedTurnsForThread(request);
    const thread = cached || overlay
      ? buildAdmissionThreadSummary({
          overlay,
          queuedExecutionMode,
          queuedTurns,
          summary: cached ?? {
            id: request.threadId,
            title: request.threadId,
            titleSource: "fallback",
            source: request.backend,
            linkedDirectories: overlay?.extraLinkedDirectories ?? [],
          },
        })
      : undefined;
    return {
      ...(activeTurn ? { activeTurn } : {}),
      ...(pendingRequest ? { pendingRequest } : {}),
      ...(thread ? { thread } : {}),
      threadStatus,
    };
  }

  async supportsMessagingPdfTools(request: { backend: AppServerBackendKind; threadId: string; federationTarget?: FederationTarget }): Promise<boolean> {
    if (request.backend !== "codex") return false;
    if (request.federationTarget?.scope === "remote") {
      const instanceId = request.federationTarget.instanceId;
      const peer = this.federation?.connectedPeerTargets().find((peer) => peer.target.instanceId === instanceId);
      if (!peer?.capabilities.includes("messaging_files") || !peer.capabilities.includes("messaging_route")) return false;
      return await this.federation?.remoteBackend(peer.target).supportsMessagingPdfTools?.({ backend: request.backend, threadId: request.threadId }) ?? false;
    }
    return await this.registry.supportsMessagingPdfTools(request);
  }

  async listNavigationOwners(): Promise<{ owners: Array<{ target?: FederationRemoteTarget; label: string }>; omitted: number }> {
    const peers = this.federation?.connectedPeerTargets().filter((peer) => peer.capabilities.includes("messaging_route")) ?? [];
    const admittedPeers = peers.slice(0, 7);
    return {
      owners: [
        { label: "This instance" },
        ...admittedPeers.map((peer) => {
          const { target, label, shortLabel } = peer;
          if (!shortLabel) return { target, label };
          const key = federationShortNameKey(shortLabel);
          // Reserve full labels as well so falling back cannot create another collision.
          const collides = admittedPeers.some((other) => other !== peer
            && (federationShortNameKey(other.label) === key
              || (other.shortLabel !== undefined && federationShortNameKey(other.shortLabel) === key)));
          return { target, label: collides ? label : shortLabel };
        }),
      ],
      omitted: Math.max(0, peers.length - 7),
    };
  }

  async getNavigationQueryPage(request: NavigationQueryRequest): Promise<NavigationQueryPage> {
    if (request.inventory === "viewer") throw new Error("Messaging navigation requires owner inventory.");
    const consumerId = `messaging-query:${randomUUID()}`;
    const pool = getDesktopNavigationQueryPool();
    try {
      // The pool is shared with windows, whose reads retain another owner's
      // page with its rows not yet filled in. Fill them in whichever read
      // loaded the page.
      return expandNavigationRemoteOwner(await pool.read({ consumerId, request, load: async (options) => {
        const target = request.federationTarget;
        if (target?.scope === "remote") {
          if (!this.federation?.remoteNavigationQueryPage) throw new Error("Upgrade the owning instance to navigation query protocol 2.");
          return this.federation.remoteNavigationQueryPage(target, request, options);
        }
        options.signal.throwIfAborted();
        return getDesktopNavigationQueryStore().readPage({ request, scopeKey: "renderer-local",
          pullRequests: navigationPullRequestProjection({ kind: request.query.kind, signal: options.signal, registry: this.registry,
            backend: request.backend, explicitSettledDemand: isExplicitSettledPrRequest(request) }),
          loadIndex: async () => {
            await awaitStartupProviderCoverage({ query: request.query, deadlineAt: options.deadlineAt,
              registry: this.registry, signal: options.signal });
            return loadLocalNavigationQueryIndex({ backend: request.backend,
              callerReason: "messaging-bounded-navigation", archiveDisplay: true, registry: this.registry, signal: options.signal });
          } });
      } }));
    } finally { pool.release(consumerId); }
  }

  async getNavigationSelectedDetail(request: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse> {
    const target = request.federationTarget ?? (request.ref.ownerInstanceId ? { scope: "remote" as const, instanceId: request.ref.ownerInstanceId } : undefined);
    if (target?.scope === "remote") {
      if (!this.federation?.remoteNavigationSelectedDetail) throw new Error("Upgrade the owning instance to navigation query protocol 2.");
      return this.federation.remoteNavigationSelectedDetail(target, request);
    }
    return new NavigationDetailService(this.registry).readSelectedDetail(request);
  }

  async getNavigationLaunchpadConfig(request: NavigationLaunchpadConfigRequest): Promise<NavigationLaunchpadConfigResponse> {
    const target = request.federationTarget;
    if (target?.scope === "remote") {
      if (!this.federation?.remoteNavigationLaunchpadConfig) throw new Error("Upgrade the owning instance to navigation query protocol 2.");
      return this.federation.remoteNavigationLaunchpadConfig(target, request);
    }
    return new NavigationDetailService(this.registry).readLaunchpadConfig(request);
  }

  async getNavigationSnapshot(
    request: GetNavigationSnapshotRequest = {},
    options?: { onProgress?: (snapshot: NavigationSnapshot) => Promise<void> },
  ): Promise<NavigationSnapshot> {
    if (
      request.federationTarget &&
      isRemoteFederationTarget(request.federationTarget) &&
      this.federation
    ) {
      return await this.federation.remoteNavigationSnapshot(
        request.federationTarget,
        request,
      );
    }
    const backend = request.backend ?? "all";
    const listedThreads = await this.registry.listThreads({
      backend: backend === "all" ? undefined : backend,
      callerReason: "messaging-navigation-snapshot",
      filter: request.filter,
      forceRefresh: request.forceRefresh,
    });
    const messagingBindingsByThreadKey = await buildMessagingBindingsByThreadKey(
      listedThreads,
    );
    const queuedExecutionModesByThreadKey =
      this.registry.getQueuedExecutionModesSnapshot();
    const queuedTurnsByThreadKey = this.registry.getQueuedTurnsSnapshot();
    const snapshot = await getDesktopOverlayStore().reconcileNavigationSnapshot({
      backend,
      fetchedAt: Date.now(),
      messagingBindingsByThreadKey,
      queuedExecutionModesByThreadKey,
      queuedTurnsByThreadKey,
      threads: listedThreads,
      workspaceRoots: resolveScratchProjectsRoots(),
    });
    // The overlay's stored PR rows carry whatever status was persisted
    // when the attachment list was last rewritten; the background poller
    // keeps the canonical status in the PR status registry instead. The
    // renderer's local snapshot path canonicalizes before serving, and
    // this bridge — the serving path for federation remote viewers and
    // messaging browse — has to do the same or viewers get stale chips
    // that never converge.
    const snapshotSettled = navigationSettledThreadResolver(snapshot);
    const readPlacement = backend !== "all" || request.filter?.trim() ? createThreadSettlementReader() : undefined;
    const settled = new Set(snapshot.threads.filter((thread) => {
      if (thread.federation) return false;
      if (snapshotSettled(thread)) return true;
      const placement = thread.parentThreadId && readPlacement?.({ backend: thread.source, threadId: thread.id });
      return placement === "settled" || placement === "unknown";
    }).map((thread) => buildThreadIdentityKey(thread.source, thread.id)));
    const inSettled = (thread: NavigationThreadSummary) => settled.has(buildThreadIdentityKey(thread.source, thread.id));
    const probeWorkingStates = request.probeWorkingStates === true;
    const canonicalThreads = snapshot.threads.some(inSettled) && !probeWorkingStates
      ? await this.registry.canonicalizeNavigationThreadPullRequests(snapshot.threads, undefined, (thread) => !inSettled(thread))
      : await this.registry.canonicalizeNavigationThreadPullRequests(snapshot.threads);
    // Working state is chip data for almost every caller, and the review
    // picker is the exception that has to await it: it compares dirt and
    // base-branch drift across a thread's workspaces to pick one
    // (findPreferredReviewWorkspaceCwd, buildReviewBranchOptions). Everything
    // else serves the durable cache the way the renderer's own navigation path
    // does (ipc/app-server.ts) and lets a bounded background probe converge
    // the rest, instead of holding every messaging command and every remote
    // viewer's snapshot behind a Git fleet.
    const threads = await this.registry.hydrateThreadGitWorkingStates(
      canonicalThreads,
      { probeMissing: probeWorkingStates },
    );
    if (!probeWorkingStates) {
      void this.registry
        .refreshThreadGitWorkingStates(canonicalThreads.filter((thread) => !inSettled(thread)))
        .catch(() => {
          // Background convergence: the next snapshot reads whatever landed.
        });
    }
    const { directories } = await reconcileWindowsDirectoryAliases(snapshot.directories, threads);
    const hydratedSnapshot = {
      ...snapshot,
      directories,
      threads,
    };
    if (
      backend === "all"
      && !request.filter?.trim()
    ) {
      this.registry.rememberCompleteNavigationSnapshot(hydratedSnapshot);
    }
    const directoryStatusCache =
      await getDesktopOverlayStore().readDirectoryGitStatusCache();
    const staleDirectoryKeys = selectStaleDirectoryGitStatusKeys({
      cache: directoryStatusCache,
      directories: probeWorkingStates ? hydratedSnapshot.directories
        : navigationDirectoriesWithActiveDemand(hydratedSnapshot.directories, settled),
    });
    if (
      staleDirectoryKeys.length > 0
      && typeof this.registry.refreshDirectoryGitStatuses === "function"
    ) {
      void this.registry.refreshDirectoryGitStatuses({
        directoryKeys: staleDirectoryKeys,
        force: false,
      }).catch(() => {
        // Directory status is optional navigation context. The registry logs
        // probe failures and publishes successful per-directory updates.
      });
    }

    // The renderer's local snapshot path (ipc/app-server.ts) hydrates
    // each directory launchpad's Codex environment options. This bridge
    // is the serving path for federation remote viewers (and messaging
    // browse) — without the same hydration, a remote window's launchpad
    // renders with no Environment picker even though thread creation and
    // post-birth environment control are fully federation-routed.
    const directoriesWithLaunchpads = await Promise.all(
      hydratedSnapshot.directories.map(async (directory) => {
        const withStatus = {
          ...directory,
          gitStatus: directoryStatusCache[directory.key]?.gitStatus,
        };
        if (!withStatus.launchpad) {
          return withStatus;
        }
        try {
          return {
            ...withStatus,
            launchpad: await hydrateLaunchpadCodexEnvironmentOptions(
              withStatus.launchpad,
            ),
          };
        } catch {
          // Options are an enhancement; a hydration failure must not
          // block the snapshot.
          return withStatus;
        }
      }),
    );

    const localSnapshot: NavigationSnapshot = {
      ...hydratedSnapshot,
      directories: directoriesWithLaunchpads,
    };
    if (!this.federation) {
      await options?.onProgress?.(localSnapshot);
      return localSnapshot;
    }
    const peers = this.federation.connectedPeerTargets()
      .filter(({ capabilities }) => capabilities.includes("messaging_route"));
    const availableRemoteSnapshots: NavigationSnapshot[] = [];
    let pendingPeers = peers.length;
    let failedPeers = 0;
    const merged = (): NavigationSnapshot => ({
      ...localSnapshot,
      ...(peers.length ? { federationRefresh: { pendingPeers, failedPeers } } : {}),
      fetchedAt: Math.max(
        localSnapshot.fetchedAt,
        ...availableRemoteSnapshots.map((remote) => remote.fetchedAt),
      ),
      unchanged: false,
      threads: [
        ...localSnapshot.threads,
        ...availableRemoteSnapshots.flatMap((remote) => remote.threads),
      ],
      inboxThreadKeys: [
        ...localSnapshot.inboxThreadKeys,
        ...availableRemoteSnapshots.flatMap((remote) => remote.inboxThreadKeys),
      ],
    });
    // Coalesce arrivals during a provider edit. A slow messaging provider must
    // not accumulate one growing snapshot (or one DB-backed edit) per peer.
    let publication: Promise<void> | undefined;
    let dirty = false;
    let publicationError: unknown;
    let publicationFailed = false;
    let publicationCount = 0;
    let lastPublishedPendingPeers: number | undefined;
    let finalPublication = false;
    const publish = (): void => {
      if (!options?.onProgress || publicationFailed) return;
      // Each durable picker publication has a write/delivery cost. Keep it
      // independent of Federation size: local, one early aggregate, final.
      if (!finalPublication && publicationCount >= 2) return;
      dirty = true;
      if (publication) return;
      publication = Promise.resolve().then(async () => {
        while (dirty) {
          dirty = false;
          if (!finalPublication && publicationCount >= 2) return;
          publicationCount += 1;
          lastPublishedPendingPeers = pendingPeers;
          await options.onProgress!(merged());
        }
      }).catch((error) => {
        publicationFailed = true;
        publicationError = error;
        dirty = false;
      }).finally(() => {
        publication = undefined;
        if (dirty) publish();
      });
    };
    publish();
    const deadlineAt = Date.now() + 10_000;
    const results = new IterableMapper(peers, async ({ target }) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) throw new Error("Federation browse deadline expired.");
        const response = await Promise.race([
          this.federation!.remoteNavigationSnapshot(target, request, { kind: "all" }, {
            deadlineAt,
          }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Remote navigation timed out.")), remainingMs);
          }),
        ]);
        availableRemoteSnapshots.push(response);
      } catch {
        failedPeers += 1;
      } finally {
        clearTimeout(timer);
        pendingPeers -= 1;
        publish();
      }
      return true;
    }, { concurrency: 8, maxUnread: 8 });
    for await (const completed of results) void completed;
    while (publication) await publication;
    finalPublication = true;
    if (lastPublishedPendingPeers !== pendingPeers) publish();
    while (publication) await publication;
    if (publicationFailed) throw publicationError;
    return merged();
  }

  /** Owner matching and projection share the bounded navigation query pool. */
  async searchNavigationThreads(
    request: FederationJumpSearchRequest,
  ): Promise<FederationJumpSearchResponse> {
    const text = request.query.trim();
    if (!text) return { results: [] };
    const page = await this.getNavigationQueryPage({ protocol: 2, consumer: "search",
      query: { kind: "search", text }, pageSize: Math.max(1, Math.min(request.limit ?? 8, 50)),
    });
    return { results: page.entries.map(({ row }) => row) };
  }

  /**
   * Generic Federation search stays on the owner and returns only its top K.
   * This path deliberately skips navigation reconciliation and archive-state
   * maintenance: a debounced read must not turn into SQLite writes.
   */
  async searchFederatedThreads(
    request: FederationThreadSearchRequest,
    rpcOptions?: { deadlineAt?: number; signal?: AbortSignal },
  ): Promise<FederationThreadSearchResponse> {
    return await searchFederatedThreadsOnOwner(
      {
        listThreads: async (listRequest = {}) => {
          const threads = await this.registry.listThreadSearchCandidates({
            backend: listRequest.backend,
            archived: listRequest.archived,
            deadlineAt: rpcOptions?.deadlineAt,
          });
          return {
            backend: listRequest.backend ?? "all",
            fetchedAt: Date.now(),
            threads,
          };
        },
      },
      request,
      rpcOptions,
      async (threads, signal) => await readNavigationFilterFacts(this.registry, threads, signal),
    );
  }

  async resolveThreadTarget(request: {
    backend: AppServerBackendKind;
    threadId: string;
    instanceId?: FederationInstanceId;
    includeRemote?: boolean;
  }) {
    if (!request.instanceId) {
      const detail = await this.getNavigationSelectedDetail({ protocol: 2,
        ref: { backend: request.backend, threadId: request.threadId } });
      if (detail.protocol !== 2 || detail.unchanged || detail.readiness !== "ready") {
        throw new Error("The local instance did not provide ready thread configuration.");
      }
      if (detail.identity === "present" && detail.thread && !detail.thread.archivedAt) {
        return { thread: detail.thread };
      }
    }

    if (request.includeRemote === false || !this.federation) {
      return undefined;
    }

    try {
      const match = await resolveFederatedThreadTarget({
        runtime: this.federation,
        targetStore: getDesktopOverlayStore(),
        request,
      });
      if (!match) {
        return undefined;
      }
      if (!match.peer.capabilities.includes("messaging_route")) {
        throw new Error(
          `Federation instance ${match.peer.label} owns thread ${request.threadId} but does not grant messaging_route.`,
        );
      }
      const federationTarget = match.peer.target;
      const detail = await this.getNavigationSelectedDetail({ protocol: 2, federationTarget,
        ref: { backend: request.backend, threadId: request.threadId, ownerInstanceId: federationTarget.instanceId } });
      if (detail.protocol !== 2 || detail.unchanged || detail.readiness !== "ready"
        || detail.ref.backend !== request.backend || detail.ref.threadId !== request.threadId
        || detail.ref.ownerInstanceId !== federationTarget.instanceId) {
        throw new Error("The owning instance did not provide matching ready thread configuration.");
      }
      const thread = detail.identity === "present" ? detail.thread : undefined;
      if (!thread || thread.archivedAt) return undefined;
      return {
        thread,
        federatedThread: buildFederatedThreadRef({
          backend: request.backend,
          threadId: request.threadId,
          instanceId: federationTarget.instanceId,
        }),
      };
    } catch (error) {
      if (error instanceof FederatedThreadTargetError) {
        throw new MessagingFederatedThreadTargetError(
          error.code,
          error.message,
        );
      }
      throw error;
    }
  }

  async readThreadAgentMetadata(request: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<ThreadAgentMetadata | undefined> {
    return await this.registry.getThreadAgentMetadata(request);
  }

  async readThreadStatus(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    countsAsActivity?: boolean;
  }): Promise<AppServerThreadStatus | undefined> {
    const response = await this.readThread({
      ...request,
      allowProviderWake: false,
      includeTurns: false,
      limit: 0,
    });
    return response.threadStatus ?? response.replay.threadStatus;
  }

  async readActiveTurn(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }): Promise<
    | {
        backend: AppServerBackendKind;
        threadId: string;
        turnId: string;
      }
    | undefined
  > {
    if (this.remoteBackend(request.federationTarget)) {
      const response = await this.readThread({
        ...request,
        countsAsActivity: false,
        allowProviderWake: false,
        includeTurns: true,
        limit: 20,
      });
      const status = response.threadStatus ?? response.replay.threadStatus;
      if (status !== "active") return undefined;
      const entry = [...response.replay.entries]
        .reverse()
        .find((candidate) => candidate.turn?.id);
      return entry?.turn?.id
        ? {
            backend: request.backend,
            threadId: request.threadId,
            turnId: entry.turn.id,
          }
        : undefined;
    }
    return this.registry.getActiveTurnForThread(request);
  }

  async readThreadLastAssistantMessage(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    countsAsActivity?: boolean;
  }): Promise<string | undefined> {
    return (await this.readThreadLastAssistantReply(request))?.text;
  }

  async readThreadLastAssistantReply(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    countsAsActivity?: boolean;
  }): Promise<MessagingLastAssistantReply | undefined> {
    const response = await this.readThread({
      ...request,
      allowProviderWake: false,
      limit: 20,
    });
    const entryReply = findLastAssistantEntryReply(response.replay);
    const messageReply = findLastAssistantMessageReply(response.replay);
    if (entryReply && messageReply) {
      if (isReplyNewer(messageReply, entryReply)) {
        return messageReply;
      }
      return entryReply;
    }
    if (entryReply) {
      return entryReply;
    }
    if (messageReply) {
      return messageReply;
    }
    const fallbackText = response.replay.lastAssistantMessage?.trim();
    if (fallbackText) {
      const createdAt = findLastAssistantEntryCreatedAt(
        response.replay,
        fallbackText,
      );
      return {
        text: fallbackText,
        ...(createdAt ? { createdAt } : {}),
      };
    }
    return undefined;
  }

  async readThreadAssistantReply(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    turnId: string;
    itemId: string;
  }): Promise<string | undefined> {
    const response = await this.readThread({
      backend: request.backend,
      federationTarget: request.federationTarget,
      threadId: request.threadId,
      countsAsActivity: false,
      allowProviderWake: false,
      limit: 50,
    });
    return findAssistantEntryText(response.replay, request.turnId, request.itemId);
  }

  async readThreadPendingPlan(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }): Promise<AppServerThreadPlanEntry | undefined> {
    // Only the entries after a proposal decide whether it still waits, and
    // any work after it settles that, so the transcript's tail is enough.
    const response = await this.readThread({
      ...request,
      countsAsActivity: false,
      allowProviderWake: false,
      limit: 20,
    });
    return pendingPlanProposal(response.replay.entries);
  }

  async resolveAssistantMessageImages(request: AssistantImageRequest): Promise<MessagingImagePart[]> {
    const target = request.federationTarget;
    const key = [
      target && isRemoteFederationTarget(target) ? target.instanceId : "",
      request.backend,
      request.threadId,
      request.turnId ?? "",
      request.itemId ?? "",
      createHash("sha256").update(request.text).digest("base64url"),
    ].join("\0");
    const existing = this.assistantImageResolutions.get(key);
    if (existing) {
      return await existing;
    }

    const resolution = this.resolveAssistantMessageImagesOnce(request);
    this.assistantImageResolutions.set(key, resolution);
    const expiry = setTimeout(() => {
      if (this.assistantImageResolutions.get(key) === resolution) {
        this.assistantImageResolutions.delete(key);
      }
    }, 5_000);
    expiry.unref?.();
    while (this.assistantImageResolutions.size > 64) {
      const oldest = this.assistantImageResolutions.keys().next().value;
      if (typeof oldest !== "string") {
        break;
      }
      this.assistantImageResolutions.delete(oldest);
    }
    return await resolution;
  }

  private async resolveAssistantMessageImagesOnce(request: AssistantImageRequest): Promise<MessagingImagePart[]> {
    const target = request.federationTarget;
    if (target && isRemoteFederationTarget(target)) {
      const remote = this.remoteBackend(target);
      // Without a peer connection there is nothing to read. A local lookup
      // would resolve the peer's `/tmp` paths against this machine's disk.
      return remote
        ? await this.resolveRemoteAssistantMessageImages(request, target, remote)
        : [];
    }
    const message = request.turnId || request.itemId
      ? await this.readFinishedTurnAssistantMessage(request)
      : await this.readLastPageAssistantMessage(request);
    const parts = await materializeTranscriptMessageImagesForMessaging(
      request,
      message,
      {},
      {
        includeTemporaryImageRoots: true,
        resolveApprovedLocalImageRoots: async () =>
          await this.registry.getThreadTranscriptImageRoots({
            backend: request.backend,
            threadId: request.threadId,
          }),
        resolveRelativeImageLinkBase: async () =>
          await this.registry.getThreadTranscriptRelativeLinkBase({
            backend: request.backend,
            threadId: request.threadId,
          }),
      },
    );
    return parts.map((part) => ({
      ...part,
      source: "assistant" as const,
    }));
  }

  /**
   * The reply a bound turn just finished, from that turn alone. A transcript
   * page here re-parsed up to 20 turns, the overlay, and the page merge on the
   * main process at every turn end, which blocked long threads. One turn's
   * replay carries the same parts a page would: Codex attaches the turn's
   * tool screenshots to its final reply, which the event stream cannot show.
   * Without that read, the completed item from the event is the message.
   */
  private async readFinishedTurnAssistantMessage(
    request: AssistantImageRequest,
  ): Promise<AppServerThreadMessage> {
    let replay: AppServerThreadReplay | undefined;
    if (request.turnId) {
      try {
        replay = await this.registry.readThreadTurnReplay({
          backend: request.backend,
          threadId: request.threadId,
          turnId: request.turnId,
        });
      } catch (error) {
        // The completed item below still carries the reply's own images, but
        // not the turn's tool screenshots.
        bridgeLog.warn("messaging reply turn read failed", {
          backend: request.backend,
          error: error instanceof Error ? error.message : String(error),
          threadId: request.threadId,
          turnId: request.turnId,
        });
      }
    }
    const fromTurn = replay
      ? findAssistantMessageForText(replay, request.text, request.itemId, request.turnId)
      : undefined;
    if (fromTurn) {
      return fromTurn;
    }
    const id = request.itemId ?? `turn:${request.turnId ?? "unknown"}:assistant`;
    if (request.item) {
      const content = buildMessageContent(request.item);
      return {
        id,
        role: "assistant",
        text: content.text,
        ...(content.parts ? { parts: content.parts } : {}),
      };
    }
    return { id, role: "assistant", text: request.text };
  }

  /** The resume repost has no turn, so it finds its message in the last page. */
  private async readLastPageAssistantMessage(request: {
    backend: AppServerBackendKind;
    text: string;
    threadId: string;
  }): Promise<AppServerThreadMessage> {
    const response = await withAcpReplayReadScope(
      { caller: "internal-messaging", resource: "data" },
      () => this.registry.readThread({
        backend: request.backend,
        includeAccounting: false,
        limit: 20,
        threadId: request.threadId,
        viewOnly: true,
      }),
      { overrideCaller: true },
    );
    return findAssistantMessageForText(response.replay, request.text) ?? {
      id: "turn:unknown:assistant",
      role: "assistant",
      text: request.text,
    };
  }

  /**
   * A peer-owned thread's images live on the peer. The owner materializes
   * them, Markdown-linked `/tmp` files included, so read the message from
   * there and fetch each image's bytes from the owner. A local lookup would
   * find neither the thread nor the files.
   */
  private async resolveRemoteAssistantMessageImages(
    request: AssistantImageRequest,
    target: FederationRemoteTarget,
    remote: MessagingBackend,
  ): Promise<MessagingImagePart[]> {
    const message = await this.readRemoteAssistantMessage(request, target, remote);
    if (!message) {
      return [];
    }
    const parts = await materializeFederatedTranscriptMessageImagesForMessaging(
      message,
      target.instanceId,
      async ({ url }) => await remote.readTranscriptImage({ url }),
    );
    return parts.map((part) => ({
      ...part,
      source: "assistant" as const,
    }));
  }

  /**
   * A finished turn's reply comes from that turn when the owner advertises
   * `turn_assistant_reply`. An older owner, and the resume repost, which has
   * no turn, still read the last transcript page.
   */
  private async readRemoteAssistantMessage(
    request: AssistantImageRequest,
    target: FederationRemoteTarget,
    remote: MessagingBackend,
  ): Promise<AppServerThreadMessage | undefined> {
    if (
      request.turnId
      && remote.readTurnAssistantReply
      && this.peerAdvertises(target, "turn_assistant_reply")
    ) {
      try {
        const response = await remote.readTurnAssistantReply({
          backend: request.backend,
          threadId: request.threadId,
          turnId: request.turnId,
          ...(request.itemId ? { itemId: request.itemId } : {}),
          text: request.text,
        });
        return response.message ?? undefined;
      } catch (error) {
        // A hop on the route can predate the method the owner advertises.
        if (!hasFederationErrorCode(error, "method_not_found")) {
          throw error;
        }
      }
    }
    const response = await remote.readThread({
      backend: request.backend,
      limit: 20,
      threadId: request.threadId,
    });
    return findAssistantMessageForText(
      response.replay,
      request.text,
      request.itemId,
      request.turnId,
    );
  }

  private peerAdvertises(
    target: FederationRemoteTarget,
    capability: FederationCapability,
  ): boolean {
    return this.federation
      ?.connectedPeerTargets()
      .find((peer) => peer.target.instanceId === target.instanceId)
      ?.capabilities.includes(capability) ?? false;
  }

  async handoffThreadWorkspace(
    request: HandoffThreadWorkspaceRequest,
  ): Promise<HandoffThreadWorkspaceResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.handoffThreadWorkspace(
        stripFederationTarget(request),
      );
    }
    return await this.registry.handoffThreadWorkspace(request);
  }

  async readThreadWorktreeLock(
    request: ReadThreadWorktreeLockRequest,
  ): Promise<ReadThreadWorktreeLockResponse> {
    // Local owners only. A peer's handoff gets no approval, so its owner
    // keeps a locked worktree, which is the safe default.
    if (this.remoteBackend(request.federationTarget)) return { worktreePath: request.worktreePath };
    const { federationTarget: _federationTarget, ...local } = request;
    return await this.registry.readThreadWorktreeLock(local);
  }

  async ensureDirectoryLaunchpad(
    request: EnsureDirectoryLaunchpadRequest,
  ): Promise<EnsureDirectoryLaunchpadResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.ensureDirectoryLaunchpad(
        stripFederationTarget(request),
      );
    }

    const statusPath =
      request.gitStatusSourcePath?.trim() || request.directoryPath?.trim();
    let gitStatus: EnsureDirectoryLaunchpadResponse["gitStatus"];
    if (statusPath) {
      for await (const entry of this.registry.readDirectoryStatusEntries([{
        key: request.directoryKey,
        kind: request.directoryKind,
        label: request.directoryLabel,
        path: statusPath,
        threadKeys: [],
        needsAttentionCount: 0,
      }])) {
        gitStatus = entry.gitStatus ?? null;
        break;
      }
    }
    const response = await this.registry.ensureDirectoryLaunchpad({
      ...request,
      ...(gitStatus?.currentBranch
        ? { currentBranch: gitStatus.currentBranch }
        : {}),
    });
    return {
      ...response,
      ...(gitStatus !== undefined ? { gitStatus } : {}),
    };
  }

  async materializeDirectoryLaunchpad(
    request: MaterializeDirectoryLaunchpadRequest,
    options?: MaterializeDirectoryLaunchpadOptions,
  ): Promise<MaterializeDirectoryLaunchpadResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      // Without the origin, the owner would take a contact's request for the operator's.
      return await remote.materializeDirectoryLaunchpad(
        stripFederationTarget(request),
        { messageOrigin: options?.messageOrigin ?? { kind: "messaging" } },
      );
    }
    return await this.registry.materializeDirectoryLaunchpad(request, options);
  }

  async updateDirectoryLaunchpad(
    request: UpdateDirectoryLaunchpadRequest,
  ): Promise<UpdateDirectoryLaunchpadResponse> {
    return await this.registry.updateDirectoryLaunchpad(request);
  }

  async startTurn(
    request: StartTurnRequest & { messageOrigin?: AppServerThreadMessageOrigin },
  ): Promise<StartTurnResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.startTurn(stripFederationTarget(request));
    }
    const submitted = await this.registry.submitTurn({
      ...request,
      origin: "messaging",
    });
    return submitted.status === "started"
      ? {
          backend: submitted.entry.backend,
          threadId: submitted.entry.threadId,
          turnId: submitted.turnId,
          queueStatus: "started",
          queueEntryId: submitted.entry.id,
        }
      : {
          backend: submitted.entry.backend,
          threadId: submitted.entry.threadId,
          turnId: submitted.entry.id,
          queueStatus: "queued",
          queueEntryId: submitted.entry.id,
        };
  }

  async listScheduledThreadActions(
    request: ListScheduledThreadActionsRequest = {},
  ): Promise<ListScheduledThreadActionsResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.listScheduledThreadActions(
        stripFederationTarget(request),
      );
    }
    return getScheduledThreadActionService().list(request);
  }

  async createScheduledThreadAction(
    request: CreateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.createScheduledThreadAction(
        stripFederationTarget(request),
      );
    }
    return await getScheduledThreadActionService().create(request);
  }

  async updateScheduledThreadAction(
    request: UpdateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.updateScheduledThreadAction(
        stripFederationTarget(request),
      );
    }
    return await getScheduledThreadActionService().update(request);
  }

  async cancelScheduledThreadAction(
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.cancelScheduledThreadAction(
        stripFederationTarget(request),
      );
    }
    return await getScheduledThreadActionService().cancel(request);
  }

  async sendScheduledThreadActionNow(
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.sendScheduledThreadActionNow(
        stripFederationTarget(request),
      );
    }
    return await getScheduledThreadActionService().sendNow(request);
  }

  async submitReview(request: StartReviewRequest): Promise<
    | {
        status: "started";
        response: Awaited<ReturnType<DesktopBackendRegistry["startReview"]>>;
      }
    | {
        status: "scheduled";
        pendingReviewId: string;
        invokingTurnId: string;
      }
  > {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return {
        status: "started",
        response: await remote.startReview(stripFederationTarget(request)),
      };
    }
    return await this.registry.submitReview(request);
  }

  async steerTurn(
    request: SteerTurnRequest & { messageOrigin?: AppServerThreadMessageOrigin },
  ): Promise<SteerTurnResponse> {
    const messageOrigin: AppServerThreadMessageOrigin = request.messageOrigin ?? { kind: "messaging" };
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      // Without the origin, the owner would take a contact's text for the operator's.
      const forwarded: typeof request = { ...stripFederationTarget(request), messageOrigin };
      return await remote.steerTurn(forwarded);
    }
    return await this.registry.steerTurn(request, messageOrigin);
  }

  async startThread(request: StartThreadRequest): Promise<StartThreadResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.startThread(stripFederationTarget(request));
    }
    return await this.registry.startThreadWithoutLaunchpad(request);
  }

  async setThreadLock(request: SetThreadLockRequest): Promise<SetThreadLockResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.setThreadLock(stripFederationTarget(request));
    }
    return await this.registry.setThreadLock({
      backend: request.backend ?? "codex",
      threadId: request.threadId,
      locked: request.locked,
      ...(request.note !== undefined ? { note: request.note } : {}),
    }, { source: "messaging" });
  }

  async compactThread(request: CompactThreadRequest): Promise<CompactThreadResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.compactThread(stripFederationTarget(request));
    }
    return await this.registry.compactThread(request);
  }

  /** Prompt text stays in the prompts folder; nothing about it reaches the state database. */
  async listSavedPrompts(request: SavedPromptsListRequest): Promise<SavedPromptsListResult> {
    return await listSavedPrompts({
      directory: resolveSavedPromptsDirectory(resolvePwragentRoot()),
      request: parseSavedPromptsListRequest(request),
    });
  }

  async continueClaudeThreadInNewSession(request: {
    threadId: string;
    federationTarget?: FederationTarget;
  }): Promise<{ threadId: string }> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      throw new Error("Continue this Claude thread on its owning instance.");
    }
    return await this.registry.continueClaudeThreadInNewSession({ threadId: request.threadId });
  }

  async interruptTurn(request: InterruptTurnRequest): Promise<InterruptTurnResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.interruptTurn(stripFederationTarget(request));
    }
    return await this.registry.interruptTurn(request);
  }

  async listSkills(
    request: AppServerListSkillsRequest = {},
  ): Promise<Pick<AppServerListSkillsResponse, "data" | "bundledSkillRoots">> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      // The peer's paths are on its machine: never pair them with a root.
      const { data } = await remote.listSkills(stripFederationTarget(request));
      return { data };
    }
    const { data } = await this.registry.listSkills(request);
    return { data, bundledSkillRoots: bundledSkillRootAliases() };
  }

  async listBackends(request: ListBackendsRequest = {}): Promise<ListBackendsResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.listBackends(stripFederationTarget(request));
    }
    return await this.registry.listBackends(request);
  }

  async listThreadTodos(
    request: ListThreadTodosRequest = {},
  ): Promise<ListThreadTodosResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      if (!this.federation?.requestThreadTodoOperation) {
        return { todos: [] };
      }
      const { federationTarget, ...remoteRequest } = request;
      return await this.federation.requestThreadTodoOperation(
        federationTarget,
        "listTodos",
        remoteRequest,
      );
    }
    const { localThreadTodoOperations } = await import("../thread-todos/thread-todo-operations");
    return await localThreadTodoOperations.listTodos(request);
  }

  async resolveThreadTodo(
    request: ResolveThreadTodoRequest,
  ): Promise<ThreadTodoMutationResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      if (!this.federation?.requestThreadTodoOperation) {
        throw new Error("Remote thread to-do resolution is not available.");
      }
      const { federationTarget, ...remoteRequest } = request;
      return await this.federation.requestThreadTodoOperation(
        federationTarget,
        "resolveTodo",
        remoteRequest,
      );
    }
    const { localThreadTodoOperations } = await import("../thread-todos/thread-todo-operations");
    return localThreadTodoOperations.resolveTodo(request);
  }

  async runThreadTodoAction(
    request: RunThreadTodoActionRequest,
  ): Promise<ThreadTodoMutationResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      if (!this.federation?.requestThreadTodoOperation) {
        throw new Error("Remote thread to-do dispatch is not available.");
      }
      const { federationTarget, ...remoteRequest } = request;
      return await this.federation.requestThreadTodoOperation(
        federationTarget,
        "runAction",
        remoteRequest,
      );
    }
    const { localThreadTodoOperations } = await import("../thread-todos/thread-todo-operations");
    return await localThreadTodoOperations.runAction(request);
  }

  async setThreadTodoItemChecked(
    request: SetThreadTodoItemCheckedRequest,
  ): Promise<ThreadTodoMutationResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      if (!this.federation?.requestThreadTodoOperation) {
        throw new Error("Remote prerequisite updates are not available.");
      }
      const { federationTarget, ...remoteRequest } = request;
      return await this.federation.requestThreadTodoOperation(federationTarget, "setItemChecked", remoteRequest);
    }
    const { localThreadTodoOperations } = await import("../thread-todos/thread-todo-operations");
    return localThreadTodoOperations.setItemChecked(request);
  }

  async setThreadTodoAccess(
    request: SetThreadTodoAccessRequest,
  ): Promise<ThreadTodoMutationResponse> {
    if (request.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      if (!this.federation?.requestThreadTodoOperation) {
        throw new Error("Remote thread to-do access updates are not available.");
      }
      const { federationTarget, ...remoteRequest } = request;
      return await this.federation.requestThreadTodoOperation(
        federationTarget,
        "setAccess",
        remoteRequest,
      );
    }
    const { localThreadTodoOperations } = await import("../thread-todos/thread-todo-operations");
    return localThreadTodoOperations.setAccess(request);
  }

  async listTodoMachineTargets(): Promise<Array<{
    instanceId?: string;
    label: string;
    isLocal: boolean;
  }>> {
    const localInstanceId = this.federation?.knownLocalInstanceId?.();
    const peers = this.federation?.connectedPeerTargets() ?? [];
    return [
      {
        ...(localInstanceId ? { instanceId: localInstanceId } : {}),
        label: "This machine",
        isLocal: true,
      },
      ...peers
        .filter((peer) => peer.capabilities.includes("thread_navigation"))
        .map((peer) => ({
          instanceId: peer.target.instanceId,
          label: peer.label,
          isLocal: false,
        })),
    ];
  }

  async setThreadExecutionMode(
    request: SetThreadExecutionModeRequest,
  ): Promise<SetThreadExecutionModeResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.setThreadExecutionMode(
        stripFederationTarget(request),
      );
    }
    return await this.registry.setThreadExecutionMode(request);
  }

  async setAcpSessionRuntimeOption(
    request: SetAcpSessionRuntimeOptionRequest,
  ): Promise<SetAcpSessionRuntimeOptionResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.setAcpSessionRuntimeOption(
        stripFederationTarget(request),
      );
    }
    return await this.registry.setAcpSessionRuntimeOption(request);
  }

  async cancelThreadExecutionModeQueue(
    request: CancelThreadExecutionModeQueueRequest,
  ): Promise<CancelThreadExecutionModeQueueResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.cancelThreadExecutionModeQueue(
        stripFederationTarget(request),
      );
    }
    return await this.registry.cancelThreadExecutionModeQueue(request);
  }

  async setThreadModelSettings(
    request: SetThreadModelSettingsRequest,
  ): Promise<SetThreadModelSettingsResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.setThreadModelSettings(
        stripFederationTarget(request),
      );
    }
    return await this.registry.setThreadModelSettings(request);
  }

  async recordMessagingBindingTransition(request: {
    backend: AppServerBackendKind;
    threadId: string;
    transition: ThreadMessagingBindingTransition;
  }): Promise<void> {
    await getDesktopOverlayStore().appendMessagingBindingTransition(request);
  }

  async submitServerRequest(
    request: SubmitServerRequestRequest,
  ): Promise<SubmitServerRequestResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.submitServerRequest(
        stripFederationTarget(request),
      );
    }
    return await this.registry.submitServerRequest(request);
  }

  async approveGuardianDeniedAction(
    request: ApproveGuardianDeniedActionRequest,
  ): Promise<ApproveGuardianDeniedActionResponse> {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.approveGuardianDeniedAction(
        stripFederationTarget(request),
      );
    }
    return await this.registry.approveGuardianDeniedAction(request);
  }

  onEvent(listener: (event: AgentEvent) => void | Promise<void>): () => void {
    const unsubscribeLocal = this.registry.onEvent(listener);
    const unsubscribeRemote = this.federation?.onRemoteBackendEvent(listener);
    return () => {
      unsubscribeLocal();
      unsubscribeRemote?.();
    };
  }

  setRemoteEventSubscriptions(
    subscriptions: readonly FederationEventSubscription[],
  ): void {
    this.federation?.setEventSubscriptions?.("messaging", subscriptions);
  }

  private remoteBackend(
    target: FederationTarget | undefined,
  ): MessagingBackend | undefined {
    if (!target || !isRemoteFederationTarget(target) || !this.federation) {
      return undefined;
    }
    // messaging_route gates messaging-originated remote control (plan
    // KTD3): a connected peer that doesn't advertise it must not be
    // reachable from chat surfaces, even though remote windows may
    // still drive it via turn_control.
    const peer = this.federation
      .connectedPeerTargets()
      .find((candidate) => candidate.target.instanceId === target.instanceId);
    if (peer && !peer.capabilities.includes("messaging_route")) {
      throw new Error(
        `Federation peer ${peer.label} does not allow messaging routing.`,
      );
    }
    return this.federation.remoteBackend(target);
  }

  private async readThread(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    countsAsActivity?: boolean;
    allowProviderWake?: boolean;
    includeTurns?: boolean;
    limit?: number;
  }) {
    const remote = this.remoteBackend(request.federationTarget);
    if (remote) {
      return await remote.readThread(stripFederationTarget(request));
    }
    return await withAcpReplayReadScope(
      { caller: "internal-messaging", resource: "data" },
      () => this.registry.readThread(request),
      { overrideCaller: true },
    );
  }
}

function stripFederationTarget<T extends { federationTarget?: FederationTarget }>(
  request: T,
): Omit<T, "federationTarget"> {
  const { federationTarget: _federationTarget, ...localRequest } = request;
  return localRequest;
}

function findLastAssistantMessageReply(
  replay: AppServerThreadReplay,
): MessagingLastAssistantReply | undefined {
  for (let index = replay.messages.length - 1; index >= 0; index -= 1) {
    const message = replay.messages[index];
    if (message?.role !== "assistant") {
      continue;
    }
    const text = message.text.trim();
    if (!text) {
      continue;
    }
    const createdAt =
      message.createdAt ?? findLastAssistantEntryCreatedAt(replay, text);
    return {
      text,
      ...(createdAt ? { createdAt } : {}),
    };
  }
  return undefined;
}

function buildAdmissionThreadSummary(params: {
  federation?: NonNullable<NavigationThreadSummary["federation"]>;
  overlay?: ThreadOverlayState;
  queuedExecutionMode?: {
    mode: NonNullable<NavigationThreadSummary["queuedExecutionMode"]>;
    nativeMode?: string;
    queuedAt: number;
  };
  queuedTurns?: NavigationThreadSummary["queuedTurns"];
  summary: Omit<NavigationThreadSummary, "inbox"> | NavigationThreadSummary;
}): NavigationThreadSummary {
  const { overlay, summary } = params;
  return {
    ...summary,
    inbox: "inbox" in summary ? summary.inbox : { inInbox: false },
    // The registry refreshes these ACP modes from their applied sessions.
    // Other remembered summaries, including Claude's, can lag selections
    // persisted in the overlay and must not overrule an explicit downgrade.
    executionMode: summary.source === "acp:antigravity" || summary.source === "acp:grok"
      ? summary.executionMode
      : overlay?.executionMode ?? summary.executionMode,
    fastMode: overlay?.fastMode ?? summary.fastMode,
    gitBranch: overlay?.gitBranch ?? summary.gitBranch,
    linkedDirectories:
      summary.linkedDirectories.length > 0
        ? summary.linkedDirectories
        : overlay?.extraLinkedDirectories ?? [],
    model: overlay?.model ?? summary.model,
    observedGitBranch:
      overlay?.observedGitBranch ?? summary.observedGitBranch,
    reasoningEffort: overlay?.reasoningEffort ?? summary.reasoningEffort,
    serviceTier: overlay?.serviceTier ?? summary.serviceTier,
    ...(overlay?.agent ? { agent: overlay.agent } : {}),
    ...(overlay?.handoffOrigin ? { handoffOrigin: overlay.handoffOrigin } : {}),
    ...(params.federation ? { federation: params.federation } : {}),
    ...(params.queuedExecutionMode
      ? {
          queuedExecutionMode: params.queuedExecutionMode.mode,
          queuedNativeMode: params.queuedExecutionMode.nativeMode,
          queuedExecutionModeAt: params.queuedExecutionMode.queuedAt,
        }
      : {}),
    ...(params.queuedTurns ? { queuedTurns: params.queuedTurns } : {}),
  };
}

function isFederationMethodNotFoundError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "method_not_found";
}

function findLastAssistantEntryReply(
  replay: AppServerThreadReplay,
): MessagingLastAssistantReply | undefined {
  for (let index = replay.entries.length - 1; index >= 0; index -= 1) {
    const entry = replay.entries[index];
    if (entry?.type !== "message" || entry.role !== "assistant") {
      continue;
    }
    const text = entry.text.trim();
    if (!text) {
      continue;
    }
    return {
      text,
      ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
    };
  }
  return undefined;
}

/** The text of one assistant item of a turn, or undefined when not in the page. */
export function findAssistantEntryText(
  replay: AppServerThreadReplay,
  turnId: string,
  itemId: string,
): string | undefined {
  for (let index = replay.entries.length - 1; index >= 0; index -= 1) {
    const entry = replay.entries[index];
    if (
      entry?.type === "message"
      && entry.role === "assistant"
      && entry.id === itemId
      && (!entry.turn?.id || entry.turn.id === turnId)
    ) {
      return entry.text.trim() || undefined;
    }
  }
  return undefined;
}

function findLastAssistantEntryCreatedAt(
  replay: AppServerThreadReplay,
  text: string,
): number | undefined {
  for (let index = replay.entries.length - 1; index >= 0; index -= 1) {
    const entry = replay.entries[index];
    if (
      entry?.type === "message" &&
      entry.role === "assistant" &&
      entry.text.trim() === text
    ) {
      return entry.createdAt;
    }
  }
  return undefined;
}

function isReplyNewer(
  candidate: MessagingLastAssistantReply,
  current: MessagingLastAssistantReply,
): boolean {
  return (
    typeof candidate.createdAt === "number" &&
    Number.isFinite(candidate.createdAt) &&
    typeof current.createdAt === "number" &&
    Number.isFinite(current.createdAt) &&
    candidate.createdAt > current.createdAt
  );
}
