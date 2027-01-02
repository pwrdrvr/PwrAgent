import { randomUUID } from "node:crypto";
import path from "node:path";
import { PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE } from "@pwragent/shared/provider-automation-policy";
import { isProviderAutomationRestrictedError } from "../settings/provider-automation-policy-service";
import { hasFederationErrorCode } from "./federation-rpc";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { launchOperation } from "./connect-start-admission";
import { InstanceLaunchBindings } from "./instance-launch-bindings";
import { isOutcomeUnknown } from "./pwf3-command-outcome";
import { threadTodoStartUnconfirmedMessage } from "@pwragent/shared/contracts/thread-todos";
import type {
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import { modelCyberPrograms, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { createModelOptionDescriber, resolveModelOptions } from "@pwragent/shared/model-option-selections";
import type { BackendAcpRuntimeCapabilities, BackendLaunchpadOptions, BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  CreateInstanceThreadResult,
  CreateInstanceThreadToolArgs,
  FederationInstanceDescriptor,
  FederationAttentionThreadSummary,
  FederationInstanceBackendSummary,
  FederationThreadSearchResultSummary,
  ListAttentionThreadsResult,
  ListAttentionThreadsToolArgs,
  ListFederationInstancesResult,
  ListFederationInstancesToolArgs,
  ListInstanceProjectsResult,
  ListInstanceProjectsToolArgs,
  PwrAgentFederationErrorCode,
  PwrAgentFederationContext,
  PwrAgentFederationResponse,
  SearchFederationThreadsResult,
  SearchFederationThreadsToolArgs,
} from "@pwragent/shared/contracts/federation-tools";
import type { CreatedThreadEnvironmentReport } from "@pwragent/shared/contracts/agent";
import type {
  FederationHealthStatus,
  FederationHostInfo,
  FederationPeerRole,
  FederationInstanceId,
  FederationLoadStatus,
  FederatedThreadRef,
  FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import type {
  NavigationLaunchpadDraft,
  NavigationDirectoryRow,
  NavigationLaunchpadConfigResponse,
  NavigationQueryRequest,
  NavigationQueryPage,
  NavigationSelectedDetailResponse,
  NavigationThreadSummary,
  ThreadLaunchedThread,
} from "@pwragent/shared/contracts/navigation";
import {
  FEDERATION_CAPABILITIES,
  buildFederatedThreadRef,
  federationAssignedRoleMismatch,
  formatFederationPeerDisplayLabel,
  formatFederationPeerShortDisplayLabel,
  isRemoteFederationTarget,
} from "@pwragent/shared/contracts/federation";
import {
  applyNavigationLaunchpadProviderSettingsPatch,
  isAcpBackendId,
  NAVIGATION_QUERY_MAX_PAGE_ROWS,
} from "@pwragent/shared/contracts/navigation";
import { buildThreadMarkdownLink, buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { shortenDerivedThreadTitle } from "@pwragent/shared/thread-titles";
import { resolveModelOptionReference } from "@pwragent/shared/codex-model-providers";
import { THREAD_ENVIRONMENT_NONE } from "@pwragent/shared/contracts/agent";
import { findOfferedModelOption } from "@pwragent/shared/model-context-variant";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import {
  ACP_PERMISSION_MODE_OPTION_ID,
  acpNativeModeRequiredExecutionMode,
  acpRecordedNativeRequiredExecutionMode,
  acpRuntimeModeSelector,
  acpRuntimeModeValue,
} from "@pwragent/shared/acp-permission-mode";
import { applyProviderAccessAcpOptionToRuntime } from "@pwragent/shared/provider-access-mode";
import { threadExecutionModeExceeds } from "@pwragent/shared/thread-execution-mode";
import { resolveHandoffAccess } from "@pwragent/shared/thread-todo-access";
import type { PwrAgentFederationHandler } from "../agent-tools/pwragent-federation-agent-tools";
import { normalizePwrAgentFederationRequest } from "../agent-tools/pwragent-federation-agent-tools";
import { mergeAcpRuntimeState } from "../app-server/acp-backend-adapter";
import { listCodexEnvironmentOptions } from "../app-server/codex-environment-config";
import { describeCreatedThreadEnvironment } from "../app-server/created-thread-environment";
import { exceedsRestrictedAcpLaunchAccess } from "../app-server/acp-launch-access";
import {
  acpRuntimeModeDefaultsFromCapabilities,
  resolveAcpLaunchRuntime,
} from "../app-server/thread-model-options";
import { getMainLogger } from "../log";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import type { RemoteThreadTargetStore } from "../storage/remote-thread-target-store";
import { FederatedSearchService } from "./federated-search-service";
import type { ThreadToolBackend } from "./owner-access";
import {
  collectFederationHostInfo,
  collectFederationLoadStatus,
} from "./federation-host-info";
import { defaultInstanceLabel } from "./federation-instance-label";
import { CreatedThreadPublication } from "./turn-input-viewers";
import { rememberBoundedMap } from "../bounded-map";
import {
  getThreadToolsOwner,
  isPwf3ObservationDeniedError,
  type ThreadToolsOwner,
} from "./owner-access";

const DEFAULT_INSTANCE_PAGE_SIZE = 25;
const MAX_TRACKED_LAUNCH_PUBLICATIONS = 512;
const log = getMainLogger("pwragent:federation-agent-tools");

/**
 * Continuation tokens deliberately live for about a minute: they exist so an
 * agent can page through one oversized listing in a single reasoning step,
 * not to serve as a durable snapshot of the fleet.
 */
const INSTANCE_CURSOR_TTL_MS = 60_000;

type InstanceListCursorEntry = {
  expiresAt: number;
  offset: number;
  federationEnabled: boolean;
  instances: FederationInstanceDescriptor[];
};

type ResolvedInstance = {
  instanceId: FederationInstanceId;
  label: string;
  isLocal: boolean;
  target?: FederationRemoteTarget;
};

type GroupingParent = {
  threadId: string;
  backend: PwrAgentFederationContext["backend"];
  instanceId: FederationInstanceId;
};

type LaunchPublication = {
  state: CreatedThreadPublication;
  parent: GroupingParent | undefined;
  recordedTranscript?: boolean;
};

type FederationAgentThreadStore = RemoteThreadTargetStore & {
  recordRemoteLaunchTargetOnce?: (params: Parameters<RemoteThreadTargetStore["rememberRemoteThreadTarget"]>[0]) => Promise<void>;
  addRemoteChildMountOnce?: (params: {
    ref: FederatedThreadRef;
    instanceLabel: string;
    summary?: NavigationThreadSummary;
    localInstanceId?: string;
    onLocalParentSubthreadOrderUpdated?: (parent: {
      backend: PwrAgentFederationContext["backend"];
      parentThreadId: string;
    }) => void;
  }) => Promise<boolean>;
  recordLaunchedThreadOnce?: (params: {
    backend: PwrAgentFederationContext["backend"];
    threadId: string;
    launch: ThreadLaunchedThread;
  }) => Promise<boolean>;
};

type AgentFilePreparation<T> = (
  context: PwrAgentFederationContext,
  files: NonNullable<CreateInstanceThreadToolArgs["attachments"]>,
) => Promise<T>;

/**
 * Dispatches the `federation` agent-tool catalog. Lives in federation-land
 * (not `BackendRegistry`) because the runtime already imports the registry —
 * the registry only ever sees the injected handler, wired from
 * `main/index.ts`.
 *
 * Everything remote rides the existing capability-gated federation RPCs
 * (`thread_navigation`, `environment_actions`, `federated_search`), so
 * the receiving owner enforces its peer grants. Agent placement also checks
 * caller access and, for messaging requests, the original actor's authority.
 */
export function createFederationAgentToolsHandler(
  options: {
    runtime?: () => ThreadToolsOwner;
    collectHostInfo?: () => Promise<FederationHostInfo>;
    collectLoadStatus?: () => Promise<FederationLoadStatus>;
    targetStore?: FederationAgentThreadStore;
    onRemoteChildMounted?: (params: {
      instanceId: string;
      backend: CreateInstanceThreadResult["backend"];
      threadId: string;
      updatedParentOrders?: Array<{
        backend: PwrAgentFederationContext["backend"];
        parentThreadId: string;
      }>;
    }) => Promise<void> | void;
    onLaunchedThreadRecorded?: (params: {
      backend: PwrAgentFederationContext["backend"];
      threadId: string;
      launchId: string;
    }) => Promise<void> | void;
    prepareRemoteAgentFiles?: AgentFilePreparation<AppServerTurnInputItem[]>;
    stageAgentFiles?: AgentFilePreparation<string>;
    resolveSourceTurnAttachments?: (
      context: PwrAgentFederationContext,
    ) => AppServerTurnInputItem[] | Promise<AppServerTurnInputItem[]>;
    /**
     * Overrides how a created thread records who asked for it. The default
     * credits the calling thread, which is right for one agent delegating to
     * another. A caller whose "calling thread" is an ephemeral turn that
     * dissolves — the Star Map intake agent — must override it: a
     * `sourceThread` pointing at a thread that no longer exists renders a
     * dead ThreadChip on the created thread's first turn forever.
     */
    resolveMessageOrigin?: (
      context: PwrAgentFederationContext,
    ) => AppServerThreadMessageOrigin | Promise<AppServerThreadMessageOrigin>;
    placementDenial?: (
      context: PwrAgentFederationContext,
      args: CreateInstanceThreadToolArgs,
      origin: AppServerThreadMessageOrigin,
    ) => Promise<string | null>;
    /**
     * The calling thread's own access mode: the most `create_instance_thread`
     * may ask for. Checked here, on the instance running the tool, because
     * the owning peer sees only a mode and not that an agent chose it.
     * Without a resolver nothing above Default Access is allowed.
     */
    resolveCallerExecutionMode?: (
      context: PwrAgentFederationContext,
    ) => ThreadExecutionMode | Promise<ThreadExecutionMode>;
    /**
     * Set only for the operator's to-do dispatch. The operator's click on a
     * card that shows the mode is the approval, so no caller ceiling applies.
     */
    operatorApproved?: boolean;
    cyberAccessProgram?: CyberAccessProgram;
    /** The operator opened Star Map intake with the project's launch defaults. */
    operatorProjectDefaults?: true;
  } = {},
): PwrAgentFederationHandler {
  const runtime = options.runtime ?? getThreadToolsOwner;
  const collectHostInfo = options.collectHostInfo ?? collectFederationHostInfo;
  const collectLoadStatus =
    options.collectLoadStatus ?? collectFederationLoadStatus;
  const cursors = new Map<string, InstanceListCursorEntry>();
  const publications = new Map<string, LaunchPublication>();
  const launches = new InstanceLaunchBindings();
  return async (request, pageOptions) => {
    try {
      const normalized = normalizePwrAgentFederationRequest(request);
      if (!normalized.ok) return normalized;
      request = normalized.request;
      if (request.operation === "advertise_service") return ok(await runtime().threadServices().advertise(request.context, request.args));
      if (request.operation === "list_services") return ok({ services: await runtime().threadServices().list(request.context) });
      if (request.operation === "remove_service") {
        runtime().threadServices().remove(request.context, request.args.serviceId);
        return ok({ removed: true });
      }
      if (request.operation === "handoff_instance_thread") {
        const result = await runtime().handoffInstanceThread(
          {
            ...request.args,
            ...(!options.operatorApproved ? { automatedInitiator: true } : {}),
          },
          request.args.sourceInstanceId,
        );
        const ref = {
          backend: result.backend, threadId: result.threadId,
          ...(result.instanceId !== runtime().localFederationInstanceId() ? { instanceId: result.instanceId } : {}),
        } as const;
        return ok({ ...result, threadLink: buildThreadMarkdownLink({ ...ref, title: "Transferred thread" }) });
      }
      if (request.operation === "push_instance_file") {
        const result = await runtime().pushFile({ scope: "remote", instanceId: request.args.instanceId }, request.args.sourcePath, request.args.name);
        return ok({ ...result, instanceId: request.args.instanceId });
      }
      if (request.operation === "list_federation_instances") {
        return await listFederationInstances(
          runtime(),
          request.args,
          cursors,
          collectHostInfo,
          collectLoadStatus,
        );
      }
      if (request.operation === "get_federation_telemetry") {
        return ok(await runtime().readFederationTelemetry(request.args));
      }
      if (request.operation === "configure_federation_observability") {
        const result = await runtime().configureFederationObservability(request.args);
        return result.ok ? ok(result.data) : failure("invalid_arguments", result.message);
      }
      if (request.operation === "list_instance_projects") {
        return await listInstanceProjects(runtime(), request.args, collectHostInfo, pageOptions?.skipBackendCatalog);
      }
      if (request.operation === "list_attention_threads") {
        return await listAttentionThreads(runtime(), request.args, collectHostInfo);
      }
      if (request.operation === "create_instance_thread") {
        const { context: caller, args } = request;
        const messageOrigin: AppServerThreadMessageOrigin = options.resolveMessageOrigin
          ? await options.resolveMessageOrigin(caller)
          : { kind: "agent", sourceThread: { backend: caller.backend, threadId: caller.threadId } };
        // Only this operation can spend the phone's confirmed launch permission.
        // The Director's sandbox and every other tool keep their original ceiling.
        const checkAccess = async (executionMode: ThreadExecutionMode) => options.operatorApproved
          ? undefined
          : checkAgentAccessRequest(pageOptions?.phoneStart?.mode ?? await options.resolveCallerExecutionMode?.(caller) ?? "default", { executionMode }, "caller",
              "Propose a start_thread card with add_todo. Pass instanceId, the exact project key as project, and the requested action.executionMode so the operator can review and start it.");
        const explicitRefusal = args.executionMode && await checkAccess(args.executionMode);
        if (explicitRefusal) return failure(explicitRefusal.code, explicitRefusal.message);
        const operationId = launchOperation(caller) ?? pageOptions?.phoneStart?.ref.operation;
        if (pageOptions?.phoneStart && operationId !== pageOptions.phoneStart.ref.operation) {
          return failure("forbidden", "The phone launch request changed.");
        }
        // Phone grants are single-use. Bind the route and device across
        // retries, but require each fresh grant to run its own admission.
        const phone = pageOptions?.phoneStart?.ref;
        const source = messageOrigin.sourceThread;
        const input = {
          args,
          messageOrigin: {
            ...messageOrigin,
            sourceThread: source && { ...source, title: undefined, instanceLabel: undefined, celestialIcon: undefined },
          },
          phone: phone && { ...phone, token: undefined },
        };
        return await launches.run(operationId, input, onDispatch => createInstanceThread(
          runtime(),
          { ...args, cyberAccessProgram: options.cyberAccessProgram },
          caller,
          operationId,
          collectHostInfo,
          options.targetStore,
          options.onRemoteChildMounted,
          options.onLaunchedThreadRecorded,
          options.resolveSourceTurnAttachments,
          options.stageAgentFiles,
          options.prepareRemoteAgentFiles,
          messageOrigin,
          options.operatorApproved === true,
          publications,
          pageOptions?.phoneStart,
          onDispatch,
          async (effectiveArgs, origin) => {
            const usesOperatorDefaults = options.operatorProjectDefaults && args.executionMode === undefined;
            const denial = options.operatorApproved ? undefined : await options.placementDenial?.(caller, effectiveArgs, origin);
            if (denial) return failure("forbidden", denial);
            const accessRefusal = !usesOperatorDefaults && effectiveArgs.executionMode && await checkAccess(effectiveArgs.executionMode);
            return accessRefusal ? failure(accessRefusal.code, accessRefusal.message) : undefined;
          },
        ), pageOptions?.phoneStart);
      }
      return await searchFederationThreads(
        runtime(),
        request.args,
        collectHostInfo,
      );
    } catch (error) {
      if (
        isProviderAutomationRestrictedError(error)
        || hasFederationErrorCode(error, PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE)
      ) {
        const message = (error instanceof Error ? error.message : String(error))
          .replace(/^provider_automation_restricted:\s*/, "");
        return failure(
          "forbidden",
          `${message} Ask the operator to start the thread on the named machine and project, or select an unrestricted provider.`,
        );
      }
      return failure(
        classifyFederationToolError(error),
        error instanceof Error ? error.message : String(error),
      );
    }
  };
}

async function listFederationInstances(
  runtime: ThreadToolsOwner,
  args: ListFederationInstancesToolArgs,
  cursors: Map<string, InstanceListCursorEntry>,
  collectHostInfo: () => Promise<FederationHostInfo>,
  collectLoadStatus: () => Promise<FederationLoadStatus>,
): Promise<PwrAgentFederationResponse> {
  const limit = args.limit ?? DEFAULT_INSTANCE_PAGE_SIZE;
  pruneExpiredCursors(cursors);

  if (args.cursor) {
    const entry = cursors.get(args.cursor);
    if (!entry) {
      return failure(
        "invalid_arguments",
        "The cursor is unknown or expired. Call list_federation_instances again without a cursor (tokens last about a minute).",
      );
    }
    return ok(
      pageInstances({
        cursors,
        entry,
        cursorId: args.cursor,
        limit,
      }),
    );
  }

  const health = await runtime.health();
  const local = await localInstanceDescriptor(health, collectHostInfo);
  // Index observations once. A relayed owner's last leg is unknown, and
  // competing sessions cannot tell us which path a new request will use.
  const paths = new Map<string, FederationInstanceDescriptor["connection"]>();
  const quitting = new Map<string, FederationInstanceDescriptor["shutdown"]>();
  // The health snapshot contains only notices received from peers.
  const state = runtime.shutdown?.localNotice().notice?.state;
  if (state === "scheduled" || state === "exiting") local.shutdown = state;
  for (const notice of health.shutdownNotices ?? []) {
    if (notice.state !== "cancelled") quitting.set(notice.instanceId, notice.state);
  }
  if (args.includeLoad) {
    for (const { peerId, path } of health.activeConnections ?? []) {
      paths.set(peerId, paths.has(peerId) ? undefined : path);
    }
  }
  const peers = health.peers.map((peer): FederationInstanceDescriptor => ({
    instanceId: peer.id,
    label: formatFederationPeerDisplayLabel(peer),
    isLocal: false,
    status: peer.status,
    ...(peer.status === "connected" && !peer.viaPeerId && paths.get(peer.id) ? { connection: paths.get(peer.id) } : {}),
    ...(quitting.has(peer.id) ? { shutdown: quitting.get(peer.id) } : {}),
    capabilities: [...peer.capabilities],
    role: peer.role,
    notes: peer.notes,
    icon: peer.celestialIcon,
    profileName: peer.profileName,
    host: peer.host,
    receiverPermissions: peer.receiverPermissions,
    unavailableReason: peer.unavailableReason,
    ...(peer.protocolVersion !== undefined ? { protocolVersion: peer.protocolVersion } : {}),
    ...(peer.transportProtocol ? { transportProtocol: peer.transportProtocol } : {}),
    ...(peer.pwf3Features ? { pwf3Features: [...peer.pwf3Features] } : {}),
    ...peerAssignedRole(peer.assignsLocalRole, health.memberContainment?.effectiveRole),
  }));
  const instances = [local, ...peers].filter((instance) =>
    matchesInstanceQuery(instance, args.query),
  );
  // Loads are sampled once for the whole listing, so continuation pages
  // serve readings at most one cursor TTL (~60s) old — the staleness a
  // token-paged listing already accepts.
  const listed = args.includeLoad
    ? await attachInstanceLoads({ runtime, instances, collectLoadStatus })
    : instances;
  return ok(
    pageInstances({
      cursors,
      entry: {
        expiresAt: Date.now() + INSTANCE_CURSOR_TTL_MS,
        offset: 0,
        federationEnabled: health.enabled,
        instances: listed,
      },
      limit,
    }),
  );
}

/**
 * Fan the on-demand load query out concurrently: the local instance (a
 * gateway answers for itself) samples directly, connected peers ride the
 * short-timeout `backend.getLoadStatus` RPC — relayed peers included,
 * through the same envelope relay as every backend RPC. Any instance
 * that fails or times out just omits `load`; a slow peer must never
 * fail the listing.
 */
async function attachInstanceLoads(params: {
  runtime: ThreadToolsOwner;
  instances: FederationInstanceDescriptor[];
  collectLoadStatus: () => Promise<FederationLoadStatus>;
}): Promise<FederationInstanceDescriptor[]> {
  return await Promise.all(
    params.instances.map(async (instance) => {
      const load = await queryInstanceLoad(params, instance);
      return load ? { ...instance, load } : instance;
    }),
  );
}

async function queryInstanceLoad(
  params: {
    runtime: ThreadToolsOwner;
    collectLoadStatus: () => Promise<FederationLoadStatus>;
  },
  instance: FederationInstanceDescriptor,
): Promise<FederationLoadStatus | undefined> {
  if (instance.isLocal) {
    try {
      return await params.collectLoadStatus();
    } catch (error) {
      log.debug("instance load query failed", {
        instanceId: instance.instanceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }
  const target: FederationRemoteTarget = { scope: "remote", instanceId: instance.instanceId };
  if (
    instance.status !== "connected"
    || !instance.capabilities.includes("thread_navigation")
    || params.runtime.canObserveRemoteLoadStatus?.(target) === false
  ) {
    return undefined;
  }
  try {
    return await params.runtime.remoteBackend(target).getLoadStatus();
  } catch (error) {
    if (isPwf3ObservationDeniedError(error)) {
      params.runtime.noteRemoteLoadScopeDenied?.(target);
    }
    log.debug("instance load query failed", {
      instanceId: instance.instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function pageInstances(params: {
  cursors: Map<string, InstanceListCursorEntry>;
  entry: InstanceListCursorEntry;
  cursorId?: string;
  limit: number;
}): ListFederationInstancesResult {
  const { cursors, entry, limit } = params;
  const page = entry.instances.slice(entry.offset, entry.offset + limit);
  const nextOffset = entry.offset + page.length;
  const exhausted = nextOffset >= entry.instances.length;
  if (params.cursorId) {
    cursors.delete(params.cursorId);
  }
  let nextCursor: string | undefined;
  if (!exhausted) {
    nextCursor = randomUUID();
    cursors.set(nextCursor, { ...entry, offset: nextOffset });
  }
  return {
    federationEnabled: entry.federationEnabled,
    instances: page,
    totalCount: entry.instances.length,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

function pruneExpiredCursors(
  cursors: Map<string, InstanceListCursorEntry>,
): void {
  const now = Date.now();
  for (const [id, entry] of cursors) {
    if (entry.expiresAt <= now) {
      cursors.delete(id);
    }
  }
}

function matchesInstanceQuery(
  instance: FederationInstanceDescriptor,
  query: string | undefined,
): boolean {
  if (!query) {
    return true;
  }
  const needle = query.toLowerCase();
  const qualifiedDefault = instance.profileName === "default" ? `${instance.label} / default` : undefined;
  const haystack = [
    instance.label,
    qualifiedDefault,
    qualifiedDefault?.replace(/\s*\/\s*/g, "/"),
    instance.notes,
    instance.profileName,
    instance.instanceId,
    instance.host?.hostname,
    instance.host?.platform,
    instance.host?.osVersion,
    instance.host?.arch,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

async function listInstanceProjects(
  runtime: ThreadToolsOwner,
  args: ListInstanceProjectsToolArgs,
  collectHostInfo: () => Promise<FederationHostInfo>,
  skipBackendCatalog = false,
): Promise<PwrAgentFederationResponse> {
  const resolved = await resolveInstance(runtime, args.instanceId, collectHostInfo);
  if (!resolved.ok) {
    return resolved.response;
  }
  const instance = resolved.instance;
  const [page, backends] = await Promise.all([
    args.projectKey
      ? readExactInstanceProject(runtime, instance, args.projectKey).then((directory) => ({
          directories: directory ? [directory] : [], complete: true, nextCursor: undefined,
        }))
      : readInstanceNavigation(runtime, instance, {
          protocol: 2, inventory: "owner", consumer: "agent-tool", query: { kind: "directory-index" },
          pageSize: args.limit ?? NAVIGATION_QUERY_MAX_PAGE_ROWS, cursor: args.cursor,
        }),
    skipBackendCatalog && args.cursor ? {} : listInstanceBackends(backendFor(runtime, instance)),
  ]);
  const result: ListInstanceProjectsResult = {
    instanceId: instance.instanceId,
    instanceLabel: instance.label,
    isLocal: instance.isLocal,
    complete: page.complete,
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    projects: (page.directories ?? [])
      .filter((directory) => directory.kind !== "unlinked")
      .map((directory) => ({
        key: directory.key,
        label: directory.label,
        kind: directory.kind,
        path: directory.path,
        ...(directory.checkoutPaths ? { checkoutPaths: directory.checkoutPaths } : {}),
        ...(directory.repositoryKey ? { repositoryKey: directory.repositoryKey } : {}),
        ...(directory.repositoryKeys?.length ? { repositoryKeys: directory.repositoryKeys } : {}),
        ...(directory.localAvailability ? { localAvailability: directory.localAvailability } : {}),
        hasLaunchpad: directory.launchpadPresent,
        ...(directory.launchpadBackend ? { backend: directory.launchpadBackend } : {}),
      })),
    ...backends,
  };
  return ok(result);
}

// Mirror BackendRegistry.applyCodexFastPolicy. An empty per-model list also
// prevents falling back to the backend's tiers when the owner clears all tiers.
function ownerModelOption(summary: BackendSummary, model: BackendModelOption): BackendModelOption {
  return summary.kind === "codex" && summary.codexFastAllowed === false
    ? { ...model, supportsFast: false, serviceTiers: [] }
    : model;
}

// A provider can report raw program names even after enrollment expires.
// Never publish those as available when owner admission would reject them.
function discoveryModelOption(summary: BackendSummary, model: BackendModelOption): BackendModelOption {
  const option = ownerModelOption(summary, model);
  if (!option.availableAccessPrograms) return option;
  const cyber = summary.kind === "codex" ? modelCyberPrograms(option) : [];
  if (cyber.length) {
    return { ...option, availableAccessPrograms: { ...option.availableAccessPrograms, cyber } };
  }
  const filtered = { ...option };
  delete filtered.availableAccessPrograms;
  return filtered;
}

/**
 * The providers an instance can start threads on, with exact model IDs. A
 * spoken "Grok 4.7" otherwise has nothing to be matched against, and the model
 * goes looking for a tool that does not exist. A failure only drops the list.
 */
async function listInstanceBackends(
  backend: ThreadToolBackend,
): Promise<Pick<ListInstanceProjectsResult, "backends" | "backendsError">> {
  try {
    const response = await backend.listBackends({});
    return {
      backends: response.backends
        .filter((summary) => summary.available)
        .map((summary): FederationInstanceBackendSummary => {
          const models = summary.launchpadOptions?.models ?? [];
          const describe = createModelOptionDescriber(summary.kind, summary.launchpadOptions);
          const defaultModel = models.find((model) => model.current)?.id;
          return {
            backend: summary.kind,
            label: summary.label,
            models: models.map((model) => model.id),
            // Labels can carry a version that the launch alias does not. Keep
            // the UI's mapping rather than making callers guess a model ID.
            modelOptions: models.map((model) => describe(discoveryModelOption(summary, model))),
            ...(defaultModel ? { defaultModel } : {}),
            ...(summary.executionModes?.length ? { executionModes: summary.executionModes } : {}),
          };
        }),
    };
  } catch (error) {
    return { backendsError: error instanceof Error ? error.message : String(error) };
  }
}

const DEFAULT_ATTENTION_PAGE_SIZE = 25;

/**
 * The Attention queue of each instance, read from its owner the way the
 * sidebar reads it, so "what needs me?" has one answer across machines. A peer
 * that fails or lacks the navigation protocol is reported, not fatal.
 */
async function listAttentionThreads(
  runtime: ThreadToolsOwner,
  args: ListAttentionThreadsToolArgs,
  collectHostInfo: () => Promise<FederationHostInfo>,
): Promise<PwrAgentFederationResponse> {
  let instances: ResolvedInstance[];
  if (args.instanceId) {
    const resolved = await resolveInstance(runtime, args.instanceId, collectHostInfo);
    if (!resolved.ok) {
      return resolved.response;
    }
    instances = [resolved.instance];
  } else {
    const health = await runtime.health();
    const local = await localInstanceDescriptor(health, collectHostInfo);
    instances = [
      { instanceId: local.instanceId, label: local.label, isLocal: true },
      ...runtime.connectedPeerTargets()
        .filter((peer) => peer.capabilities.includes("thread_navigation"))
        .map((peer) => ({
          instanceId: peer.target.instanceId,
          label: peer.label,
          isLocal: false,
          target: peer.target,
        })),
    ];
  }
  const pageSize = args.limit ?? DEFAULT_ATTENTION_PAGE_SIZE;
  const pages = await Promise.allSettled(instances.map((instance) => readInstanceNavigation(runtime, instance, {
    protocol: 2, inventory: "owner", consumer: "agent-tool", query: { kind: "lens", lens: "attention" }, pageSize,
  })));
  const result: ListAttentionThreadsResult = { threads: [], truncated: false, instances: [], failures: [] };
  pages.forEach((page, index) => {
    const instance = instances[index]!;
    if (page.status === "rejected") {
      result.failures.push({
        instanceId: instance.instanceId,
        instanceLabel: instance.label,
        message: page.reason instanceof Error ? page.reason.message : String(page.reason),
      });
      return;
    }
    const rows = page.value.entries.slice(0, pageSize).map(({ row }): FederationAttentionThreadSummary => ({
      instanceId: instance.instanceId,
      instanceLabel: instance.label,
      isLocal: instance.isLocal,
      backend: row.source,
      threadId: row.id,
      title: row.title,
      ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
      running: row.threadStatus === "active"
        || row.hasActiveSubAgent === true
        || row.hasBackgroundTasks === true,
      unread: row.inbox.inInbox,
      needsInput: row.needsInput === true,
      threadLink: buildThreadMarkdownLink({
        threadId: row.id,
        backend: row.source,
        ...(instance.target ? { instanceId: instance.instanceId } : {}),
        title: row.title,
      }),
    }));
    result.threads.push(...rows);
    result.truncated ||= !page.value.complete || page.value.entries.length > pageSize;
    result.instances.push({
      instanceId: instance.instanceId,
      instanceLabel: instance.label,
      isLocal: instance.isLocal,
      count: rows.length,
    });
  });
  return ok(result);
}

async function createInstanceThread(
  runtime: ThreadToolsOwner,
  args: CreateInstanceThreadToolArgs & { cyberAccessProgram?: CyberAccessProgram },
  context: PwrAgentFederationContext,
  operationId: string | undefined,
  collectHostInfo: () => Promise<FederationHostInfo>,
  targetStore: FederationAgentThreadStore | undefined,
  onRemoteChildMounted: ((params: {
    instanceId: string;
    backend: CreateInstanceThreadResult["backend"];
    threadId: string;
    updatedParentOrders?: Array<{
      backend: PwrAgentFederationContext["backend"];
      parentThreadId: string;
    }>;
  }) => Promise<void> | void) | undefined,
  onLaunchedThreadRecorded: ((params: {
    backend: PwrAgentFederationContext["backend"];
    threadId: string;
    launchId: string;
  }) => Promise<void> | void) | undefined,
  resolveSourceTurnAttachments: ((
    context: PwrAgentFederationContext,
  ) => AppServerTurnInputItem[] | Promise<AppServerTurnInputItem[]>) | undefined,
  stageAgentFiles: AgentFilePreparation<string> | undefined,
  prepareRemoteAgentFiles: AgentFilePreparation<AppServerTurnInputItem[]> | undefined,
  messageOrigin: AppServerThreadMessageOrigin,
  operatorApproved: boolean,
  publications: Map<string, LaunchPublication>,
  phoneStart: import("./connect-start-admission").PhoneStart | undefined,
  onDispatch: (destination: "local" | "remote") => void,
  validatePlacement: (args: CreateInstanceThreadToolArgs, origin: AppServerThreadMessageOrigin) => Promise<PwrAgentFederationResponse | undefined>,
): Promise<PwrAgentFederationResponse> {
  const resolved = await resolveInstance(runtime, args.instanceId, collectHostInfo);
  if (!resolved.ok) {
    return resolved.response;
  }
  const instance = resolved.instance;
  if (phoneStart && (instance.instanceId !== phoneStart.ref.destination || args.executionMode !== phoneStart.mode || args.attachments)) {
    return failure("forbidden", "The phone’s selected destination or access changed.");
  }
  if (args.attachments && !instance.isLocal) {
    try {
      runtime.requireThreadFileRoute(instance.instanceId);
    } catch (error) {
      return failure("forbidden", error instanceof Error ? error.message : String(error));
    }
  }
  const groupingMode = args.groupingMode ?? "none";
  const backend = backendFor(runtime, instance);
  const directory = await readExactInstanceProject(runtime, instance, args.projectKey);
  if (!directory) {
    return failure(
      "not_found",
      `No project with key ${args.projectKey} on ${instance.label}. Use list_instance_projects for the current project list.`,
    );
  }
  if (directory.kind === "unlinked" || directory.localAvailability === "unconfigured"
    || (directory.kind === "directory" && !directory.path?.trim())) {
    return failure("not_found", `${instance.label} has no configured checkout for ${directory.label}. Restore it or choose another project.`);
  }
  const config = instance.target
    ? await runtime.remoteNavigationLaunchpadConfig(instance.target, { protocol: 2, directoryKey: args.projectKey })
    : await backend.getNavigationLaunchpadConfig?.({ protocol: 2, directoryKey: args.projectKey });
  if (!config || config.protocol !== 2 || config.unchanged || !config.defaults || config.directoryKey !== args.projectKey) {
    return failure("internal_error", "The owning instance did not provide ready project configuration. Upgrade or reconnect it before creating a thread.");
  }
  const projectBackend = args.backend
    ?? config.launchpad?.backend
    ?? config.defaults.backend;
  if (args.tokenMiserEnabled !== undefined && projectBackend !== "codex") {
    return failure(
      "invalid_arguments",
      `tokenMiserEnabled is supported only for Codex projects; ${args.projectKey} uses ${projectBackend}.`,
    );
  }
  let catalog: BackendLaunchpadOptions | undefined;
  let modelOption: BackendModelOption | undefined;
  let summary: BackendSummary | undefined;
  let destinationSummary: BackendSummary | undefined;
  let runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined;
  const checkNativeAccess = !operatorApproved
    && isAcpBackendId(projectBackend) && args.executionMode !== "full-access";
  const needsAcpAccessMapping = isAcpBackendId(projectBackend);
  const requestsSpeed = projectBackend === "codex" && (args.fastMode === true || args.serviceTier !== undefined);
  if (args.model || requestsSpeed || checkNativeAccess || needsAcpAccessMapping) {
    // Only discovery needs menus for every model. Apply owner policy just to
    // the selected model, even when the project uses a large catalog.
    if (typeof backend.listBackends === "function") {
      try {
        const listed = await backend.listBackends({});
        const destination = listed.backends.find((entry) => entry.kind === projectBackend);
        destinationSummary = destination;
        runtimeCapabilities = destination?.acp?.runtime;
        summary = destination?.available ? destination : undefined;
        catalog = summary?.launchpadOptions;
      } catch (error) {
        if (args.modelOptions && Object.keys(args.modelOptions).length) {
          return failure("invalid_arguments", `Cannot verify modelOptions on ${instance.label}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (checkNativeAccess) {
          return failure("forbidden", `Cannot verify native access modes on ${instance.label}: ${error instanceof Error ? error.message : String(error)}`);
        }
        // Preserve owner-side admission for legacy calls without a readable catalog.
      }
    } else if (checkNativeAccess) {
      return failure("forbidden", `Cannot verify native access modes on ${instance.label}: backend catalog is unavailable.`);
    }
    if (requestsSpeed && summary?.codexFastAllowed === false) {
      return failure("invalid_arguments", `Codex Fast and service tiers are disabled on ${instance.label}.`);
    }
  }
  if (args.model) {
    const options = catalog?.models ?? [];
    if (args.cyberAccessProgram && !options.some(model => model.id === args.model)) {
      return failure("invalid_arguments", "The selected Daybreak model is no longer in the destination catalog.");
    }
    const reference = resolveModelOptionReference(options, args.model);
    if (reference.candidates.length > 1) {
      return failure(
        "invalid_arguments",
        `model="${args.model}" matches several models on ${instance.label}: ${reference.candidates.map((model) => model.id).join(", ")}. Pass one exact id.`,
      );
    }
    if (reference.id && reference.id !== args.model) {
      args = { ...args, model: reference.id };
    }
    modelOption = findOfferedModelOption(options, args.model);
    if (summary && modelOption) modelOption = ownerModelOption(summary, modelOption);
    // Inherited-effort filtering also needs the backend-wide fallback menu.
    if (modelOption?.supportsReasoning && !modelOption.reasoningEfforts && catalog?.reasoningEfforts) {
      modelOption = { ...modelOption, reasoningEfforts: catalog.reasoningEfforts };
    }
  }
  if (args.cyberAccessProgram !== undefined && (!operatorApproved || projectBackend !== "codex"
    || !modelCyberPrograms(modelOption).includes(args.cyberAccessProgram))) {
    return failure("invalid_arguments", "The selected OpenAI model must offer the operator’s Daybreak choice.");
  }
  // Both spellings must use the same menu and replace the saved speed.
  // Preserve both values when present so resolution can reject conflicts.
  if (args.serviceTier !== undefined && args.modelOptions?.serviceTier === undefined) {
    args = { ...args, modelOptions: { ...args.modelOptions, serviceTier: args.serviceTier } };
  }
  if (args.modelOptions !== undefined) {
    try {
      args = { ...args, ...resolveModelOptions(projectBackend, modelOption, args, catalog) };
    } catch (error) {
      return failure("invalid_arguments", error instanceof Error ? error.message : String(error));
    }
  }
  let localInstanceId: FederationInstanceId | undefined;
  let groupingParent: GroupingParent | undefined;
  // Grouping and environment inheritance both read the caller; read it once.
  let callerDetail: Promise<NavigationSelectedDetailResponse | undefined> | undefined;
  const readCallerDetail = () => callerDetail ??= Promise.resolve(
    runtime.localBackend().getNavigationSelectedDetail?.({ protocol: 2,
      ref: { backend: context.backend, threadId: context.threadId } }),
  );
  if (groupingMode === "subthread") {
    localInstanceId = (await runtime.health()).instanceId;
    if (!localInstanceId) {
      return failure(
        "internal_error",
        "The local federation instance identity is unavailable, so the cross-instance parent relationship cannot be recorded.",
      );
    }
    const caller = await readCallerDetail();
    if (!caller || caller.protocol !== 2 || caller.unchanged || caller.readiness !== "ready" || caller.identity !== "present"
      || !caller.thread || caller.thread.id !== context.threadId || caller.thread.source !== context.backend) {
      return failure("not_found", "The calling thread's exact parent configuration is unavailable. Retry after its owner is ready.");
    }
    groupingParent = resolveGroupingParent(caller.thread, context, localInstanceId);
  }
  const parentThreadInstanceId = groupingParent
    && groupingParent.instanceId !== instance.instanceId
    ? groupingParent.instanceId
    : undefined;
  const environment = await resolveCreatedThreadEnvironment({
    args,
    directory,
    draft: buildLaunchpadDraft({ config, directory, args, modelOption }),
    isLocal: instance.isLocal,
    readCallerDetail,
  });
  let draft = environment.draft;
  const effectiveDraftExecutionMode = (
    target: Pick<NavigationLaunchpadDraft, "backend" | "executionMode" | "acpRuntime">,
  ): ThreadExecutionMode => {
    if (!isAcpBackendId(target.backend) || target.executionMode !== "default") {
      return target.executionMode;
    }
    const sanitizedRuntime = resolveAcpLaunchRuntime({
      backend: target.backend,
      executionMode: target.executionMode,
      runtime: target.acpRuntime,
      runtimeCapabilities,
    });
    const recordedLevel = acpRecordedNativeRequiredExecutionMode({
      backend: target.backend,
      acpRuntime: sanitizedRuntime,
      runtimeCapabilities,
    });
    const defaultedRuntime = resolveAcpLaunchRuntime({
      backend: target.backend,
      executionMode: target.executionMode,
      runtime: mergeAcpRuntimeState(
        acpRuntimeModeDefaultsFromCapabilities(runtimeCapabilities, 0),
        target.acpRuntime,
      ),
      runtimeCapabilities,
    });
    const defaultedLevel = acpRecordedNativeRequiredExecutionMode({
      backend: target.backend,
      acpRuntime: defaultedRuntime,
      runtimeCapabilities,
    });
    const selector = acpRuntimeModeSelector(runtimeCapabilities);
    const selectorIsPermission = selector !== undefined
      && (target.backend !== "acp:grok"
        || (selector.source === "configOption" && selector.optionId === ACP_PERMISSION_MODE_OPTION_ID));
    const selectorLevel = selectorIsPermission
      ? acpNativeModeRequiredExecutionMode(acpRuntimeModeValue(selector, sanitizedRuntime))
      : undefined;
    let highest: ThreadExecutionMode = "default";
    for (const candidate of [recordedLevel, defaultedLevel, selectorLevel]) {
      if (candidate && threadExecutionModeExceeds(candidate, highest)) {
        highest = candidate;
      }
    }
    return highest;
  };
  const initialEffectiveMode = effectiveDraftExecutionMode(draft);
  let effectiveArgs = {
    ...args,
    executionMode: args.executionMode !== undefined
      ? draft.executionMode
      : initialEffectiveMode,
  };
  const denied = await validatePlacement(effectiveArgs, messageOrigin);
  if (denied) return denied;
  const shouldPinCachedNativeDefault =
    args.executionMode === undefined
    && draft.executionMode === "default"
    && initialEffectiveMode === "auto"
    && acpRecordedNativeRequiredExecutionMode({
      backend: draft.backend,
      acpRuntime: draft.acpRuntime,
      runtimeCapabilities,
    }) === undefined;
  if (shouldPinCachedNativeDefault) {
    // Pin the destination's exact cached native default rather than mapping
    // through `resolveHandoffAccess({ sourceExecutionMode: "auto" })`, so
    // intermediate modes like `accept-edits` / `auto_edit` are preserved
    // without escalating to full native `auto` while still passing downstream
    // `promotesDefaultAcpLaunchToAuto`.
    const cachedDefaultRuntime = resolveAcpLaunchRuntime({
      backend: draft.backend,
      executionMode: draft.executionMode,
      runtime: acpRuntimeModeDefaultsFromCapabilities(runtimeCapabilities, 0),
      runtimeCapabilities,
    });
    let nextAcpRuntime = draft.acpRuntime;
    const selector = acpRuntimeModeSelector(runtimeCapabilities);
    const selectorIsPermission = selector !== undefined
      && (draft.backend !== "acp:grok"
        || (selector.source === "configOption" && selector.optionId === ACP_PERMISSION_MODE_OPTION_ID));
    const selectorValue = selectorIsPermission
      ? acpRuntimeModeValue(selector, cachedDefaultRuntime)
      : undefined;
    if (
      selectorIsPermission
      && selectorValue !== undefined
      && acpNativeModeRequiredExecutionMode(selectorValue) === "auto"
    ) {
      nextAcpRuntime = applyProviderAccessAcpOptionToRuntime(nextAcpRuntime, {
        source: selector.source,
        optionId: selector.optionId,
        value: selectorValue,
      });
    } else {
      for (const [optionId, value] of Object.entries(cachedDefaultRuntime?.configValues ?? {})) {
        if (acpNativeModeRequiredExecutionMode(value) === "auto") {
          nextAcpRuntime = applyProviderAccessAcpOptionToRuntime(nextAcpRuntime, {
            source: "configOption",
            optionId,
            value,
          });
          break;
        }
      }
    }
    if (nextAcpRuntime !== draft.acpRuntime) {
      draft = applyNavigationLaunchpadProviderSettingsPatch(draft, {
        executionMode: draft.executionMode,
        acpRuntime: nextAcpRuntime,
      });
    }
  }
  if (
    needsAcpAccessMapping
    && (args.executionMode !== undefined
      || draft.executionMode === "auto"
      || (draft.executionMode === "full-access"
        && destinationSummary !== undefined
        && (destinationSummary.executionModes?.length ?? 0) === 0))
  ) {
    const resolvedAccess = resolveHandoffAccess({
      requestedExecutionMode: args.executionMode,
      sourceBackend: context.backend,
      sourceExecutionMode: draft.executionMode,
      destination: destinationSummary,
      destinationBackend: draft.backend,
    });
    if (resolvedAccess.status === "refused") {
      return failure("invalid_arguments", resolvedAccess.message);
    }
    if (resolvedAccess.executionMode !== draft.executionMode || resolvedAccess.acpRuntime) {
      let nextAcpRuntime = draft.acpRuntime;
      if (resolvedAccess.acpRuntime) {
        const selector = acpRuntimeModeSelector(runtimeCapabilities);
        const configEntry = resolvedAccess.acpRuntime.configValues
          ? Object.entries(resolvedAccess.acpRuntime.configValues)[0]
          : undefined;
        if (configEntry) {
          nextAcpRuntime = applyProviderAccessAcpOptionToRuntime(draft.acpRuntime, {
            source: "configOption",
            optionId: configEntry[0],
            value: configEntry[1],
          });
        } else if (resolvedAccess.acpRuntime.currentModeId !== undefined) {
          nextAcpRuntime = applyProviderAccessAcpOptionToRuntime(draft.acpRuntime, {
            source: selector?.source ?? "mode",
            optionId: selector?.optionId ?? "mode",
            value: resolvedAccess.acpRuntime.currentModeId,
          });
        }
      }
      draft = applyNavigationLaunchpadProviderSettingsPatch(draft, {
        executionMode: resolvedAccess.executionMode,
        ...(nextAcpRuntime !== draft.acpRuntime ? { acpRuntime: nextAcpRuntime } : {}),
      });
    }
  }
  // Check the same native selection as the owner after explicit access mapping
  // has pinned `acpRuntime` (while still rejecting omitted inheritance of Yolo).
  if (checkNativeAccess && exceedsRestrictedAcpLaunchAccess(draft, runtimeCapabilities)) {
    return failure("forbidden", "The selected runtime may require Full Access. Select a non-privileged project runtime or request a separately authorized Full Access launch.");
  }
  if (isAcpBackendId(draft.backend)) {
    const finalEffectiveMode = effectiveDraftExecutionMode(draft);
    const finalEffectiveArgs = {
      ...args,
      executionMode: finalEffectiveMode,
    };
    if (checkNativeAccess && finalEffectiveMode !== effectiveArgs.executionMode) {
      const finalDenied = await validatePlacement(finalEffectiveArgs, messageOrigin);
      if (finalDenied) return finalDenied;
    }
    if (
      args.executionMode !== undefined
      && threadExecutionModeExceeds(finalEffectiveMode, args.executionMode)
    ) {
      return failure(
        "invalid_arguments",
        `${destinationSummary?.label ?? draft.backend} cannot launch with executionMode="${args.executionMode}" because its active native mode requires "${finalEffectiveMode}".`,
      );
    }
    effectiveArgs = finalEffectiveArgs;
  }
  const attachmentInput = resolveSourceTurnAttachments
    ? await resolveSourceTurnAttachments(context)
    : [];
  const input: AppServerTurnInputItem[] = [];
  if (args.attachments) {
    if (!args.input) return failure("invalid_arguments", "Attachments require an initial prompt.");
    if (instance.isLocal) {
      if (!stageAgentFiles) return failure("forbidden", "Local file staging is unavailable.");
      input.push({ type: "text", text: args.input + await stageAgentFiles(context, args.attachments) });
    } else {
      if (!prepareRemoteAgentFiles) return failure("forbidden", "Remote file transfer is unavailable.");
      input.push({ type: "text", text: args.input }, ...await prepareRemoteAgentFiles(context, args.attachments));
    }
    // File preparation may outlive the turn or a change in permission.
    const revoked = await validatePlacement(effectiveArgs, messageOrigin);
    if (revoked) return revoked;
  } else if (args.input) {
    input.push({ type: "text", text: args.input });
  }
  input.push(...attachmentInput);
  // The owner can return the same creation if the provider redelivers the
  // tool call or the connection drops after the owner accepted it.
  let response: Awaited<ReturnType<typeof backend.materializeDirectoryLaunchpad>>;
  let admittedLocally = false;
  try {
    if (phoneStart) {
      if (draft.executionMode !== phoneStart.mode || effectiveArgs.executionMode !== phoneStart.mode) {
        return failure("forbidden", "The phone cannot raise access.");
      }
      phoneStart.check();
    }
    if (instance.isLocal) onDispatch("local");
    response = await backend.materializeDirectoryLaunchpad(
      {
        ...(operationId ? { operationId } : {}),
        directoryKey: args.projectKey,
        launchpad: draft,
        ...(groupingParent
          ? {
              parentThreadId: groupingParent.threadId,
              parentThreadBackend: groupingParent.backend,
              ...(parentThreadInstanceId
                ? { parentThreadInstanceId }
                : {}),
            }
          : {}),
        ...(input.length > 0 ? { input } : {}),
        ...(environment.selector
          ? { codexEnvironmentSelector: environment.selector }
          : {}),
        ...(args.worktreeBase ? { worktreeBase: args.worktreeBase } : {}),
        ...(args.requiredWorkMode ? { requiredWorkMode: args.requiredWorkMode } : {}),
      },
      {
        messageOrigin,
        ...(phoneStart && (instance.isLocal ? {
          phoneStartMode: phoneStart.mode,
          admitPhoneStart: async () => {
            const refusal = await validatePlacement(effectiveArgs, messageOrigin);
            if (refusal && !refusal.ok) throw Object.assign(new Error(refusal.error.message), { code: E.ERR_SCOPE_DENIED });
            await phoneStart.admit();
            admittedLocally = true;
          },
        } : { voiceStart: phoneStart.ref })),
        ...(!instance.isLocal && {
          onDispatch: () => onDispatch("remote"),
          beforeDispatch: async () => {
            const refusal = await validatePlacement(effectiveArgs, messageOrigin);
            phoneStart?.check();
            if (refusal && !refusal.ok) {
              throw Object.assign(new Error(refusal.error.message), { code: E.ERR_SCOPE_DENIED });
            }
          },
        }),
      },
    );
    // Recovering an existing remote receipt does not send another command.
    if (!instance.isLocal) onDispatch("remote");
  } catch (error) {
    if (!admittedLocally && !isOutcomeUnknown(error)) {
      if (error instanceof Error && "code" in error && error.code === E.ERR_RESOURCE_NOT_FOUND) {
        return failure("not_found", `${instance.label} could not start ${directory.label}. ${error.message}`);
      }
      throw error;
    }
    if (!instance.isLocal) onDispatch("remote");
    // Never report this as a failed start: a retry could create a second thread.
    log.warn("create_instance_thread outcome unknown", {
      instanceId: instance.instanceId, error: error instanceof Error ? error.message : String(error),
    });
    return failure("outcome_unknown", threadTodoStartUnconfirmedMessage(instance.label));
  }
  const publicationKey = JSON.stringify([context.backend, context.threadId, context.turnId,
    instance.instanceId, response.backend, response.threadId]);
  let published = publications.get(publicationKey);
  if (!published) {
    published = { state: new CreatedThreadPublication(), parent: groupingParent };
    rememberBoundedMap(publications, publicationKey, published, MAX_TRACKED_LAUNCH_PUBLICATIONS);
  }
  const { state: publication, parent } = published;
  const groupingRoot = parent && parent.instanceId !== instance.instanceId ? parent : undefined;
  const rootMounted = groupingRoot && localInstanceId
    ? await publication.mountOnce(groupingRoot.instanceId, () => mountRemoteChildAtGroupingRoot(
        runtime,
        targetStore,
        onRemoteChildMounted,
        {
          childBackend: response.backend,
          childInstanceId: instance.instanceId,
          childInstanceLabel: instance.label,
          childThreadId: response.threadId,
          localInstanceId,
          parent: groupingRoot,
          title: directory.label,
        },
      ))
    : false;
  // The operator who asked this turn for a thread sees it in their own
  // window, wherever it was created. Not awaited: a slow viewer must not hold
  // the agent's tool call, and the mount never fails it.
  void runtime.mountCreatedThreadOnTurnViewers({
    turn: context,
    publication,
    created: {
      backend: response.backend,
      threadId: response.threadId,
      instanceId: instance.instanceId,
      instanceLabel: instance.label,
      title: directory.label,
      ...(parent ? { parent } : {}),
    },
    ...(rootMounted && groupingRoot ? { alreadyMountedOn: groupingRoot.instanceId } : {}),
  });
  if (!instance.isLocal) {
    const remoteTarget = {
      instanceId: instance.instanceId,
      instanceLabel: instance.label,
      backend: response.backend,
      threadId: response.threadId,
    };
    if (!rootMounted || groupingRoot?.instanceId !== localInstanceId) {
      await publication.publishOnce("target", () => rememberTarget(targetStore, remoteTarget));
    }
  }
  const threadLinkRef = {
    threadId: response.threadId,
    backend: response.backend,
    ...(!instance.isLocal ? { instanceId: instance.instanceId } : {}),
  };
  if (
    !operatorApproved
    && messageOrigin.kind === "agent"
    && messageOrigin.sourceThread
    && targetStore?.recordLaunchedThreadOnce
  ) {
    const sourceThread = messageOrigin.sourceThread;
    const launchId = `create_instance_thread:${instance.instanceId}:${response.backend}:${response.threadId}`;
    await publication.publishOnce("transcript", async () => {
      const rawInput = args.input ?? "";
      // Derive only a compact title from a bounded prefix; never store prompt text in threads.payload.
      let inputStart = 0;
      while (inputStart < rawInput.length && rawInput.charCodeAt(inputStart) <= 32) {
        inputStart += 1;
      }
      const titlePrefix = inputStart < rawInput.length
        ? rawInput.slice(inputStart, inputStart + 512).replace(/[\uD800-\uDBFF]$/u, "")
        : "";
      const title =
        (titlePrefix ? shortenDerivedThreadTitle(titlePrefix) : undefined)
        || directory.label;
      try {
        published.recordedTranscript = await targetStore.recordLaunchedThreadOnce!({
          backend: sourceThread.backend,
          threadId: sourceThread.threadId,
          launch: {
            id: launchId,
            source: "create_instance_thread",
            occurredAt: publication.occurredAt,
            title,
            projectLabel: directory.label,
            startedThread: {
              backend: response.backend,
              threadId: response.threadId,
              ...(!instance.isLocal
                ? {
                    instanceId: instance.instanceId,
                    instanceLabel: instance.label,
                  }
                : {}),
              ...(response.codexEnvironmentStartupFailure?.message
                ? { setupFailure: response.codexEnvironmentStartupFailure.message }
                : {}),
            },
            groupingMode,
            ...(response.workMode ? { workspaceMode: response.workMode } : {}),
            ...(response.turnStartFailure
              ? { turnStartFailure: response.turnStartFailure.message }
              : {}),
          },
        });
        return true;
      } catch (error) {
        log.warn("failed to record create_instance_thread launched thread", {
          backend: sourceThread.backend,
          error: error instanceof Error ? error.message : String(error),
          launchId,
          threadId: sourceThread.threadId,
        });
        return false;
      }
    });
    if (published.recordedTranscript && onLaunchedThreadRecorded) {
      await publication.publishOnce("transcript-notification", async () => {
        try {
          await onLaunchedThreadRecorded({ backend: sourceThread.backend, threadId: sourceThread.threadId, launchId });
          return true;
        } catch (error) {
          log.warn("failed to publish create_instance_thread launched thread", {
            backend: sourceThread.backend,
            error: error instanceof Error ? error.message : String(error),
            launchId,
            threadId: sourceThread.threadId,
          });
          return false;
        }
      });
    }
  }
  const result: CreateInstanceThreadResult = {
    instanceId: instance.instanceId,
    instanceLabel: instance.label,
    isLocal: instance.isLocal,
    backend: response.backend,
    threadId: response.threadId,
    executionMode: response.executionMode,
    workMode: response.workMode,
    turnId: response.turnId,
    groupingMode,
    ...(groupingParent
      ? { groupedUnderThreadId: groupingParent.threadId }
      : {}),
    threadUrl: buildThreadUrl(threadLinkRef),
    threadLink: buildThreadMarkdownLink({
      ...threadLinkRef,
      title: directory.label,
    }),
    message: instance.isLocal
      ? `Created thread in ${directory.label}.`
      : `Created thread in ${directory.label} on ${instance.label}.`,
    turnStartFailure: response.turnStartFailure,
    codexEnvironmentStartupFailure: response.codexEnvironmentStartupFailure,
    environment: describeCreatedThreadEnvironment({
      source: environment.source,
      requested: environment.requested,
      runtime: response.codexEnvironmentRuntime,
      failure: response.codexEnvironmentStartupFailure,
      // The owner always runs setup in the new thread's own workspace.
      setupRan: true,
    }),
  };
  return ok(result);
}

/**
 * Choose the new thread's environment. A named one is resolved by the
 * owner, which alone has the project's config; it also goes in the draft's id
 * field, which an older owner matches as an id. `none` clears the preset. With
 * neither, a local thread in the caller's own project inherits the caller's
 * environment, and anything else keeps the project's preset.
 */
async function resolveCreatedThreadEnvironment(params: {
  args: CreateInstanceThreadToolArgs;
  directory: NavigationDirectoryRow;
  draft: NavigationLaunchpadDraft;
  isLocal: boolean;
  readCallerDetail: () => Promise<NavigationSelectedDetailResponse | undefined>;
}): Promise<{
  draft: NavigationLaunchpadDraft;
  requested?: string;
  selector?: string;
  source: CreatedThreadEnvironmentReport["source"];
}> {
  const { draft } = params;
  const requested = params.args.environment?.trim() || undefined;
  const withEnvironment = (environmentId: string | undefined) => ({
    ...draft,
    codexEnvironmentId: environmentId,
    codexEnvironmentExecutionTarget: environmentId ? "local" as const : undefined,
    // The preset's auto-started action belongs to the preset's environment.
    codexEnvironmentActionId: environmentId && environmentId === draft.codexEnvironmentId
      ? draft.codexEnvironmentActionId
      : undefined,
  });
  if (requested?.toLowerCase() === THREAD_ENVIRONMENT_NONE) {
    return { draft: withEnvironment(undefined), requested, source: "none" };
  }
  if (requested) {
    return { draft: withEnvironment(requested), requested, selector: requested, source: "requested" };
  }
  const inherited = params.isLocal
    ? await readCallerProjectEnvironmentId(params)
    : undefined;
  if (inherited) {
    return { draft: withEnvironment(inherited), source: "inherited" };
  }
  return { draft, source: draft.codexEnvironmentId ? "project" : "none" };
}

async function readCallerProjectEnvironmentId(params: {
  directory: NavigationDirectoryRow;
  readCallerDetail: () => Promise<NavigationSelectedDetailResponse | undefined>;
}): Promise<string | undefined> {
  const projectPath = params.directory.path?.trim();
  if (!projectPath) {
    return undefined;
  }
  const caller = await params.readCallerDetail().catch(() => undefined);
  const thread = caller?.protocol === 2 && !caller.unchanged ? caller.thread : undefined;
  const runtime = thread?.codexEnvironmentRuntime;
  const callerProjectPath = thread?.linkedDirectories?.[0]?.path?.trim();
  if (
    !runtime?.environmentId
    || runtime.executionTarget !== "local"
    || !callerProjectPath
    || path.resolve(callerProjectPath) !== path.resolve(projectPath)
  ) {
    return undefined;
  }
  // The caller's environment may come from config only its own worktree has.
  // Inheriting an id the project lacks would replace the preset with nothing.
  const projectOptions = await listCodexEnvironmentOptions(projectPath).catch(() => []);
  return projectOptions.some((option) => option.id === runtime.environmentId)
    ? runtime.environmentId
    : undefined;
}

async function searchFederationThreads(
  runtime: ThreadToolsOwner,
  args: SearchFederationThreadsToolArgs,
  collectHostInfo: () => Promise<FederationHostInfo>,
): Promise<PwrAgentFederationResponse> {
  const scope = args.scope ?? "all";
  const health = await runtime.health();
  const localId = health.instanceId;
  const local = await localInstanceDescriptor(health, collectHostInfo);
  if (args.instanceId && args.instanceId !== localId) {
    const resolved = await resolveInstance(runtime, args.instanceId, collectHostInfo);
    if (!resolved.ok) {
      return resolved.response;
    }
  }
  // scope and instanceId intersect: each masks the surface independently.
  const includeLocal =
    scope !== "remote" && (!args.instanceId || args.instanceId === localId);
  const includePeers = scope !== "local";
  const service = new FederatedSearchService({
    includeLocal,
    local: runtime.localBackend(),
    peers: () =>
      (includePeers ? runtime.connectedPeerTargets() : [])
        .filter((peer) => peer.capabilities.includes("federated_search"))
        .filter(
          (peer) =>
            !args.instanceId || peer.target.instanceId === args.instanceId,
        )
        .map((peer) => ({
          instanceId: peer.target.instanceId,
          label: peer.label,
          status: "connected" as const,
          supportsThreadFilter: peer.capabilities.includes("thread_search_filter_v1"),
          backend: runtime.remoteBackend(peer.target),
        })),
  });
  const response = await service.search({
    query: args.query,
    limit: args.limit,
    backend: args.backend,
    includeArchived: args.includeArchived,
    projectKeys: args.projectKeys,
    updatedAfter: args.updatedAfter,
    updatedBefore: args.updatedBefore,
    ...(args.threadFilter ? { threadFilter: args.threadFilter } : {}),
  });
  const results = response.results.map(
    (entry): FederationThreadSearchResultSummary => {
      const target = entry.ref.target;
      const isLocal = !isRemoteFederationTarget(target);
      return {
        instanceId: isRemoteFederationTarget(target)
          ? target.instanceId
          : localId ?? "local",
        instanceLabel: isLocal ? local.label : entry.instanceLabel,
        isLocal,
        backend: entry.thread.source,
        threadId: entry.thread.id,
        title: entry.thread.title,
        updatedAt: entry.thread.updatedAt,
        archivedAt: entry.thread.archivedAt,
        projectKey: entry.thread.projectKey,
        gitBranch: entry.thread.gitBranch,
        score: entry.score,
        threadLink: buildThreadMarkdownLink({
          threadId: entry.thread.id,
          backend: entry.thread.source,
          ...(isRemoteFederationTarget(target)
            ? { instanceId: target.instanceId }
            : {}),
          title: entry.thread.title,
        }),
      };
    },
  );
  // Search links carry the owner identity. Persist routing knowledge when a
  // thread is acted on, not once per result on every search.
  const result: SearchFederationThreadsResult = {
    query: response.query,
    results,
    totalCount: response.totalCount,
    truncated: response.truncated,
    searchedInstances: [
      ...(includeLocal && localId && !response.localSearch?.error
        ? [
            {
              instanceId: localId,
              instanceLabel: local.label,
              resultCount: response.localSearch?.totalCount ?? 0,
              ...(response.localSearch?.truncated ? { truncated: true } : {}),
            },
          ]
        : []),
      ...response.searchedInstances ?? [],
    ],
    failures: [
      ...response.failures,
      ...(response.localSearch?.error ? [{
        instanceId: localId ?? "local",
        instanceLabel: local.label,
        error: response.localSearch.error,
      }] : []),
    ],
  };
  return ok(result);
}

function peerAssignedRole(
  assignsLocalRole: FederationInstanceDescriptor["assignsLocalRole"],
  effectiveRole: FederationPeerRole | undefined,
): Pick<FederationInstanceDescriptor, "assignsLocalRole" | "assignedRoleMismatch"> {
  if (!assignsLocalRole) return {};
  const mismatch = effectiveRole ? federationAssignedRoleMismatch(effectiveRole, assignsLocalRole) : undefined;
  return { assignsLocalRole, ...(mismatch ? { assignedRoleMismatch: mismatch } : {}) };
}

async function localInstanceDescriptor(
  health: FederationHealthStatus,
  collectHostInfo: () => Promise<FederationHostInfo>,
): Promise<FederationInstanceDescriptor> {
  const federation = getDesktopSettingsService().readFederationConfig();
  let host: FederationHostInfo | undefined;
  try {
    host = await collectHostInfo();
  } catch {
    host = undefined;
  }
  return {
    instanceId: health.instanceId ?? "local",
    label:
      federation.instanceLabel?.trim() || defaultInstanceLabel(),
    isLocal: true,
    profileName: health.localProfileName,
    // Reachable by definition; health.status describes the federation
    // listener, not this instance's ability to take work.
    status: "connected",
    capabilities: [...FEDERATION_CAPABILITIES],
    receiverPermissions: { remoteShells: federation.allowRemoteShells !== false, portForwarding: federation.allowPortForwarding === true, filePush: federation.allowFilePush === true, filePull: federation.allowFilePull === true, filePullOutsideThreadDirectories: federation.allowFilePullOutsideThreadDirectories === true },
    role: health.role,
    notes: federation.instanceNotes?.trim() || undefined,
    icon: health.localCelestialIcon,
    ...(host ? { host } : {}),
    ...(health.memberContainment ? { containment: health.memberContainment } : {}),
  };
}

type ResolveInstanceOutcome =
  | { ok: true; instance: ResolvedInstance }
  | { ok: false; response: PwrAgentFederationResponse };

async function resolveInstance(
  runtime: ThreadToolsOwner,
  instanceId: FederationInstanceId,
  collectHostInfo: () => Promise<FederationHostInfo>,
): Promise<ResolveInstanceOutcome> {
  const health = await runtime.health();
  if (instanceId === health.instanceId) {
    const local = await localInstanceDescriptor(health, collectHostInfo);
    return {
      ok: true,
      instance: {
        instanceId,
        label: local.label,
        isLocal: true,
      },
    };
  }
  const peer = health.peers.find((candidate) => candidate.id === instanceId);
  if (!peer) {
    return {
      ok: false,
      response: failure(
        "not_found",
        "Unknown federation instance. Use list_federation_instances for the current instance list.",
      ),
    };
  }
  if (peer.status !== "connected") {
    return {
      ok: false,
      response: failure(
        "peer_unavailable",
        `Federation instance ${formatFederationPeerShortDisplayLabel(peer)} is ${peer.status}.`,
      ),
    };
  }
  return {
    ok: true,
    instance: {
      instanceId,
      label: formatFederationPeerDisplayLabel(peer),
      isLocal: false,
      target: { scope: "remote", instanceId },
    },
  };
}

async function readExactInstanceProject(
  runtime: ThreadToolsOwner,
  instance: ResolvedInstance,
  key: string,
): Promise<NavigationDirectoryRow | undefined> {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  while (true) {
    const page = await readInstanceNavigation(runtime, instance, {
      protocol: 2, inventory: "owner", consumer: "agent-tool", query: { kind: "directory-index", keys: [key] },
      pageSize: NAVIGATION_QUERY_MAX_PAGE_ROWS, cursor,
    });
    // A keyed navigation query can also return projects that list this
    // checkout as an alias. The requested directory must own the key.
    const directory = page.directories?.find((candidate) => candidate.key === key);
    if (directory || page.complete) return directory;
    cursor = page.nextCursor;
    if (!cursor || cursors.has(cursor)) throw new Error("The peer project listing cursor did not advance.");
    cursors.add(cursor);
  }
}

async function readInstanceNavigation(runtime: ThreadToolsOwner, instance: ResolvedInstance,
  request: NavigationQueryRequest): Promise<NavigationQueryPage> {
  if (instance.target) return runtime.remoteNavigationQueryPage(instance.target, request);
  const backend = runtime.localBackend();
  if (!backend.getNavigationQueryPage) throw new Error("Upgrade this instance to navigation query protocol 2.");
  const page = await backend.getNavigationQueryPage(request);
  if (page.protocol !== 2 || page.unchanged) throw new Error("The owning instance did not provide a fresh navigation query page.");
  return page;
}

function backendFor(
  runtime: ThreadToolsOwner,
  instance: ResolvedInstance,
): ThreadToolBackend {
  return instance.isLocal || !instance.target
    ? runtime.localBackend()
    : runtime.remoteBackend(instance.target);
}

/**
 * Navigation groups are one level deep. If the calling thread is already a
 * child, delegate beneath its existing root so the new thread renders as a
 * sibling instead of becoming an invisible grandchild. A missing caller row
 * falls back to the caller itself, matching the renderer when a root is gone.
 */
function resolveGroupingParent(
  caller: NavigationThreadSummary,
  context: PwrAgentFederationContext,
  localInstanceId: FederationInstanceId,
): GroupingParent {
  const parentThreadId = caller?.parentThreadId?.trim();
  if (!caller || !parentThreadId) {
    return {
      threadId: context.threadId,
      backend: context.backend,
      instanceId: localInstanceId,
    };
  }
  return {
    threadId: parentThreadId,
    backend: caller.parentThreadBackend ?? caller.source,
    instanceId: caller.parentThreadInstanceId ?? localInstanceId,
  };
}

export function buildLaunchpadDraft(params: {
  config: NavigationLaunchpadConfigResponse;
  directory: NavigationDirectoryRow;
  args: CreateInstanceThreadToolArgs & { cyberAccessProgram?: CyberAccessProgram };
  /** The owner's option for `args.model`, when the caller named one. */
  modelOption?: BackendModelOption;
}): NavigationLaunchpadDraft {
  const { config, directory, args, modelOption } = params;
  const defaults = config.defaults!;
  const stored = config.launchpad;
  // Inherit only the project's *settings* presets from a stored launchpad.
  // The stored prompt/editor document/attachments are the operator's unsent
  // draft — sending them from an agent tool would fire composer text the
  // operator never submitted.
  const backend = stored?.backend ?? defaults.backend;
  const model = stored?.model ?? defaults.model;
  const reasoningEffort =
    stored?.reasoningEffort ?? defaults.reasoningEffort;
  const serviceTier = stored?.serviceTier ?? defaults.serviceTier;
  const fastMode = stored?.fastMode ?? defaults.fastMode;
  const acpRuntime = stored?.acpRuntime ?? defaults.acpRuntime;
  const providerSettings = stored?.providerSettings ?? defaults.providerSettings;
  // A default-branch request skips the base saved on the launchpad. That
  // base belongs to the operator's unsent draft for this project.
  const branchName = args.branchName
    ?? (args.worktreeBase === "default_branch" ? undefined : stored?.branchName);
  const tokenMiserEnabled = (args.backend ?? backend) === "codex"
    ? args.tokenMiserEnabled ?? stored?.tokenMiserEnabled
    : undefined;
  const now = Date.now();
  const draft: NavigationLaunchpadDraft = {
    createdAt: stored?.createdAt ?? now,
    updatedAt: now,
    backend,
    executionMode:
      stored?.executionMode ?? defaults.executionMode,
    // A required mode names the mode when the caller gave none.
    workMode: args.workMode ?? args.requiredWorkMode ?? stored?.workMode ?? defaults.workMode ?? "worktree",
    ...(model !== undefined ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(acpRuntime !== undefined ? { acpRuntime } : {}),
    ...(providerSettings !== undefined ? { providerSettings } : {}),
    ...(stored && "codexEnvironmentId" in stored
      ? {
          codexEnvironmentId: stored.codexEnvironmentId,
          codexEnvironmentExecutionTarget: stored.codexEnvironmentExecutionTarget,
          codexEnvironmentActionId: stored.codexEnvironmentActionId,
        }
      : {}),
    ...(tokenMiserEnabled !== undefined ? { tokenMiserEnabled } : {}),
    ...(stored?.mcpConnectionIds
      ? { mcpConnectionIds: stored.mcpConnectionIds }
      : {}),
    directoryKey: directory.key,
    directoryKind: directory.kind,
    directoryLabel: directory.label,
    ...(directory.path ? { directoryPath: directory.path } : {}),
    prompt: "",
    ...(branchName !== undefined ? { branchName } : {}),
  };
  // Switch providers before applying overrides. The shared projection clears
  // source-only fields and restores the destination's saved settings, while
  // keeping explicit overrides in sync with its providerSettings entry.
  const patched = applyNavigationLaunchpadProviderSettingsPatch(draft, {
    ...(args.backend !== undefined ? { backend: args.backend } : {}),
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
    // A card starts a fresh thread, including when switching to a saved Codex provider.
    ...(args.cyberAccessProgram !== undefined || (args.backend ?? backend) === "codex"
      ? { cyberAccessProgram: args.cyberAccessProgram } : {}),
    ...(args.executionMode !== undefined ? { executionMode: args.executionMode } : {}),
    // A speed selection replaces the saved speed, including its other representation.
    ...(args.modelOptions?.fastMode !== undefined ? { serviceTier: undefined } : {}),
    ...(args.modelOptions?.serviceTier !== undefined ? { fastMode: undefined } : {}),
    ...(args.serviceTier !== undefined ? { serviceTier: args.serviceTier } : {}),
    ...(args.fastMode !== undefined ? { fastMode: args.fastMode } : {}),
  });
  return dropInheritedSettingsTheModelRefuses(patched, args, modelOption);
}

/**
 * A named model replaces the launchpad's model, but the launchpad's reasoning
 * effort and Fast setting were chosen for the old one. The owner admits every
 * launchpad setting as a request, so carrying one the new model refuses fails
 * the whole creation (a Refuseless model has no reasoning, and the project's
 * inherited "medium" made it impossible to start). Drop only what the owner's
 * own option says the model refuses; the owner then applies its default.
 * Settings the caller passed explicitly still go to admission unchanged.
 */
function dropInheritedSettingsTheModelRefuses(
  draft: NavigationLaunchpadDraft,
  args: CreateInstanceThreadToolArgs,
  modelOption: BackendModelOption | undefined,
): NavigationLaunchpadDraft {
  if (!modelOption) return draft;
  const effort = draft.reasoningEffort;
  const refusesEffort = args.reasoningEffort === undefined
    && effort !== undefined
    && (modelOption.supportsReasoning === false
      || (modelOption.reasoningEfforts !== undefined && !modelOption.reasoningEfforts.includes(effort)));
  const refusesFast = args.fastMode === undefined
    && draft.fastMode === true
    && modelOption.supportsFast === false;
  if (!refusesEffort && !refusesFast) return draft;
  return applyNavigationLaunchpadProviderSettingsPatch(draft, {
    ...(refusesEffort ? { reasoningEffort: undefined } : {}),
    ...(refusesFast ? { fastMode: undefined } : {}),
  });
}

function ok(
  data: Extract<PwrAgentFederationResponse, { ok: true }>["data"],
): PwrAgentFederationResponse {
  return { ok: true, data };
}

function failure(
  code: PwrAgentFederationErrorCode,
  message: string,
): PwrAgentFederationResponse {
  return { ok: false, error: { code, message } };
}

function classifyFederationToolError(error: unknown): PwrAgentFederationErrorCode {
  if (error && typeof error === "object" && "code" in error && error.code === E.ERR_SCOPE_DENIED) return "forbidden";
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error);
  if (message.includes("capability_denied") || message.includes("forbidden") || message.includes("does not allow")) {
    return "forbidden";
  }
  if (
    message.includes("not connected")
    || message.includes("timed out")
    || message.includes("timeout")
  ) {
    return "peer_unavailable";
  }
  return "internal_error";
}

async function rememberTarget(
  targetStore: FederationAgentThreadStore | undefined,
  target: Parameters<RemoteThreadTargetStore["rememberRemoteThreadTarget"]>[0],
): Promise<boolean> {
  if (!targetStore) {
    return true;
  }
  try {
    if (targetStore.recordRemoteLaunchTargetOnce) {
      await targetStore.recordRemoteLaunchTargetOnce(target);
    } else {
      await targetStore.rememberRemoteThreadTarget(target);
    }
    return true;
  } catch (error) {
    log.warn("failed to remember remote thread target", {
      backend: target.backend,
      error: error instanceof Error ? error.message : String(error),
      instanceId: target.instanceId,
      threadId: target.threadId,
    });
    return false;
  }
}

async function mountRemoteChildAtGroupingRoot(
  runtime: ThreadToolsOwner,
  targetStore: FederationAgentThreadStore | undefined,
  onRemoteChildMounted: ((params: {
    instanceId: string;
    backend: CreateInstanceThreadResult["backend"];
    threadId: string;
    updatedParentOrders?: Array<{
      backend: PwrAgentFederationContext["backend"];
      parentThreadId: string;
    }>;
  }) => Promise<void> | void) | undefined,
  params: {
    childBackend: CreateInstanceThreadResult["backend"];
    childInstanceId: FederationInstanceId;
    childInstanceLabel: string;
    childThreadId: string;
    localInstanceId: FederationInstanceId;
    parent: GroupingParent;
    title: string;
  },
): Promise<boolean> {
  const pinParams = {
    instanceId: params.childInstanceId,
    instanceLabel: params.childInstanceLabel,
    backend: params.childBackend,
    threadId: params.childThreadId,
    parentThreadId: params.parent.threadId,
    parentThreadBackend: params.parent.backend,
    parentThreadInstanceId: params.parent.instanceId,
    title: params.title,
  };
  if (params.parent.instanceId === params.localInstanceId) {
    const updatedParentOrders: Array<{
      backend: PwrAgentFederationContext["backend"];
      parentThreadId: string;
    }> = [];
    const mounted = await rememberRemoteChildPin(
      targetStore,
      pinParams,
      params.localInstanceId,
      (parent) => updatedParentOrders.push(parent),
    );
    if (mounted === undefined) {
      return false;
    }
    if (!mounted) return true;
    try {
      await onRemoteChildMounted?.({
        instanceId: params.childInstanceId,
        backend: params.childBackend,
        threadId: params.childThreadId,
        ...(updatedParentOrders.length ? { updatedParentOrders } : {}),
      });
    } catch (error) {
      log.warn("failed to announce remotely created child mount", {
        backend: params.childBackend,
        error: error instanceof Error ? error.message : String(error),
        instanceId: params.childInstanceId,
        threadId: params.childThreadId,
      });
    }
    return true;
  }

  try {
    await runtime.remoteBackend({
      scope: "remote",
      instanceId: params.parent.instanceId,
    }).mountRemoteChild({
      ref: buildFederatedThreadRef(pinParams),
      instanceLabel: params.childInstanceLabel,
      summary: buildRemoteChildSummary(pinParams),
    });
    return true;
  } catch (error) {
    log.warn("failed to mount child on remote group root", {
      childInstanceId: params.childInstanceId,
      childThreadId: params.childThreadId,
      error: error instanceof Error ? error.message : String(error),
      parentInstanceId: params.parent.instanceId,
      parentThreadId: params.parent.threadId,
    });
    return false;
  }
}

type RemoteChildPinParams = {
  instanceId: string;
  instanceLabel: string;
  backend: CreateInstanceThreadResult["backend"];
  threadId: string;
  parentThreadId: string;
  parentThreadBackend: PwrAgentFederationContext["backend"];
  parentThreadInstanceId?: string;
  title: string;
};

function buildRemoteChildSummary(
  params: RemoteChildPinParams,
): NavigationThreadSummary {
  return {
    source: params.backend,
    id: params.threadId,
    title: params.title,
    titleSource: "fallback",
    linkedDirectories: [],
    inbox: { inInbox: false },
    parentThreadId: params.parentThreadId,
    parentThreadBackend: params.parentThreadBackend,
    ...(params.parentThreadInstanceId
      ? { parentThreadInstanceId: params.parentThreadInstanceId }
      : {}),
  };
}

async function rememberRemoteChildPin(
  targetStore: FederationAgentThreadStore | undefined,
  params: RemoteChildPinParams,
  localInstanceId?: string,
  onLocalParentSubthreadOrderUpdated?: (parent: {
    backend: PwrAgentFederationContext["backend"];
    parentThreadId: string;
  }) => void,
): Promise<boolean | undefined> {
  if (!targetStore?.addRemoteChildMountOnce) {
    return undefined;
  }
  try {
    return await targetStore.addRemoteChildMountOnce({
      ref: buildFederatedThreadRef(params),
      instanceLabel: params.instanceLabel,
      summary: buildRemoteChildSummary(params),
      ...(localInstanceId ? { localInstanceId } : {}),
      ...(onLocalParentSubthreadOrderUpdated ? { onLocalParentSubthreadOrderUpdated } : {}),
    });
  } catch (error) {
    log.warn("failed to mount remotely created child thread", {
      backend: params.backend,
      error: error instanceof Error ? error.message : String(error),
      instanceId: params.instanceId,
      threadId: params.threadId,
    });
    return undefined;
  }
}
