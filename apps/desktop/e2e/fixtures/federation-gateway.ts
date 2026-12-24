import type { AdvertiseServiceArgs } from "@pwragent/shared/contracts/federation-services";
import type {
  LaunchpadCreationRequest,
  MaterializeDirectoryLaunchpadOptions,
} from "@pwragent/shared/contracts/agent";
import { LaunchpadCreationOperations } from "../../src/main/app-server/launchpad-creation-operations";
import { FederationServices, registerFederationServices, SERVICE_METHOD_CAPABILITIES } from "../../src/main/federation/federation-services";
import { threadNamesLoopbackPort } from "../../src/main/federation/federation-service-links";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AppServerNotification,
  AppServerBackendKind,
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
  AppServerThreadSummary,
  LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CancelThreadPrAutoDispatchRequest,
  CancelThreadPrAutoDispatchResponse,
  EnsureDirectoryLaunchpadRequest,
  EnsureDirectoryLaunchpadResponse,
  MaterializeDirectoryLaunchpadRequest,
  MaterializeDirectoryLaunchpadResponse,
} from "@pwragent/shared/contracts/agent";
import type {
  CodexEnvironmentOption,
  NavigationSnapshot,
  NavigationQueryRequest,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  NavigationQueueProjectionRequest,
  NavigationQueueProjection,
  NavigationLaunchpadConfigRequest,
  NavigationLaunchpadConfigResponse,
  NavigationAttentionViewReleaseRequest,
  NavigationThreadSummary,
  SetThreadPinRequest,
  SetThreadPinResponse,
} from "@pwragent/shared/contracts/navigation";
import type { ListBackendsResponse } from "@pwragent/shared/contracts/backend";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { buildPrependPinRank } from "@pwragent/shared/thread-pins";
import {
  FEDERATION_INVITE_VERSION,
  FEDERATION_PROTOCOL_VERSION,
} from "@pwragent/shared/contracts/federation";
import { resolveNewThreadBackend } from "@pwragent/shared/backend-selection";
import { NavigationQueryStore } from "../../src/main/app-server/navigation-query-store";
import { StateDb } from "../../src/main/state/state-db";
import {
  createFederationEnrollmentInvite,
  encodeFederationInvite,
} from "../../src/main/federation/federation-enrollment";
import {
  FEDERATION_BACKEND_EVENT_METHOD,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  additionalFederationBackendCapabilities,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../../src/main/federation/federation-backend-bridge";
import { generateFederationIdentityKeyPair } from "../../src/main/federation/federation-identity";
import { generateNoiseStaticKeyPair } from "../../src/main/federation/federation-noise";
import {
  FEDERATION_PTY_METHOD_CAPABILITIES,
  FederationPtyService,
  registerFederationPtyHandlers,
  type FederationPtyProcess,
} from "../../src/main/federation/federation-pty-service";
import { FederationRouter } from "../../src/main/federation/federation-router";
import { FederationRpcEndpoint } from "../../src/main/federation/federation-rpc";
import { FederationStore } from "../../src/main/storage/federation-store";
import { FederationGatewayWebSocketServer } from "../../src/main/federation/federation-transport";
import { removeTempRoot } from "./temp-root-cleanup";

export type GatewayThreadSeed = {
  id: string;
  title: string;
  updatedAt: number;
  pinnedRank?: string;
  source?: AppServerBackendKind;
  executionMode?: AppServerThreadSummary["executionMode"];
  linkedDirectories?: LinkedDirectorySummary[];
  prAutoDispatchPending?: NavigationThreadSummary["prAutoDispatchPending"];
  /**
   * Needed to reach a Star Map lane: a thread with no attention category
   * is not on the map at all, and an idle thread with no PR and no
   * unpushed commits matches none. Same reason `fixtures/star-map/` marks
   * its threads active.
   */
  threadStatus?: "active" | "idle";
  replay?: AppServerReadThreadResponse["replay"];
  /**
   * Serve a large, genuinely paged transcript for this thread instead of
   * the one-line default. Entries are generated on demand from the
   * request's `limit` / `before`, so the gateway can answer "how much did
   * the client actually ask for" rather than only "what did we send".
   */
  transcript?: {
    entryCount: number;
    /** Padding per entry; entryCount * bytesPerEntry is the notional size. */
    bytesPerEntry: number;
  };
  /**
   * Navigation-only state the owner reports for the thread: open pull
   * requests, unpushed commits, a pending question, an Agent. Each one puts
   * the thread in a Star Map attention category, which is what the
   * README Star Map capture uses to fill the toolbar counts.
   */
  navigation?: Partial<
    Pick<NavigationThreadSummary, "agent" | "gitWorkingState" | "prs">
  > & { needsInput?: boolean };
};

/** Entries the fake backend serves per requested turn. */
const GATEWAY_ENTRIES_PER_TURN = 4;

/**
 * Ceiling on a single response, so a client that regresses to asking for
 * everything fails the assertion instead of materialising ~120 MB inside
 * the Playwright process and taking the runner down with it.
 */
const GATEWAY_MAX_RESPONSE_ENTRIES = 400;

export type GatewayDirectorySeed = {
  key: string;
  label: string;
  path: string;
  threadIds?: string[];
  codexEnvironmentOptions?: CodexEnvironmentOption[];
};

export type InProcessFederationGateway = {
  /** `pwragent-federation:<base64url>` invite for the Electron client. */
  invite: string;
  instanceId: string;
  instanceLabel: string;
  url: string;
  /** Requests the canned backend has served, oldest first. */
  calls: { method: string; params: unknown }[];
  /**
   * What the paged-transcript backend actually handed over. `bytesServed`
   * is the transcript payload alone; `unboundedRequests` counts reads that
   * asked for the thread from its first message.
   */
  transcriptStats: {
    bytesServed: number;
    entriesServed: number;
    unboundedRequests: number;
  };
  /** Current pin rank per thread id (mutated by backend.setThreadPin). */
  pinnedRankByThreadId: Map<string, string | undefined>;
  /** Deliver an owner-side backend update to every connected viewer. */
  deliverBackendEvent: (params: {
    backend: AppServerBackendKind;
    notification: AppServerNotification;
  }) => void;
  /** Resolves when a client connection has completed enrollment/auth. */
  waitForConnection: (timeoutMs?: number) => Promise<void>;
  /** Resolves when a connection completes AFTER this call (reconnects). */
  waitForNextConnection: (timeoutMs?: number) => Promise<void>;
  /** The single authenticated desktop connected to this fixture gateway. */
  desktopPeer: () => { instanceId: string; rpc: FederationRpcEndpoint };
  /** Stop listening and drop live connections (simulates the peer dying). */
  stop: () => Promise<void>;
  /** Come back up on the SAME port + identity so clients can reconnect. */
  restart: () => Promise<void>;
  close: () => Promise<void>;
};

/**
 * The providers this fake owner reports, limited to `kinds` when given.
 * Ensure resolves against them too.
 */
function fakeOwnerBackends(
  kinds?: readonly AppServerBackendKind[],
): ListBackendsResponse {
  const response: ListBackendsResponse = {
    fetchedAt: Date.now(),
    backends: [
      {
        kind: "codex",
        label: "OpenAI",
        available: true,
        methods: ["thread/list", "thread/read", "turn/start"],
        capabilities: {
          listThreads: true,
          createThread: true,
          resumeThread: true,
          renameThread: true,
          readThread: true,
          startTurn: true,
          interruptTurn: true,
          steerTurn: false,
          transcriptPagination: false,
          toolUse: false,
          approvalRequests: false,
          multiDirectoryThreads: true,
        },
        executionModes: [
          {
            mode: "default",
            label: "Default",
            available: true,
            isDefault: true,
          },
        ],
      },
      {
        kind: "acp:kimi",
        label: "Kimi Code",
        available: true,
        methods: ["thread/list", "thread/read", "turn/start"],
        capabilities: {
          listThreads: true,
          createThread: true,
          resumeThread: true,
          renameThread: true,
          readThread: true,
          startTurn: true,
          interruptTurn: true,
          steerTurn: false,
          transcriptPagination: false,
          toolUse: false,
          approvalRequests: false,
          multiDirectoryThreads: true,
        },
        executionModes: [
          {
            mode: "default",
            label: "Default",
            available: true,
            isDefault: true,
          },
        ],
      },
    ],
  };
  return kinds
    ? {
        ...response,
        backends: response.backends.filter((backend) => kinds.includes(backend.kind)),
      }
    : response;
}

/**
 * A real federation gateway running inside the Playwright test process:
 * real sqlite-backed FederationStore, real Noise_IK WebSocket transport,
 * real capability-checked router — only the backend behind it is canned.
 * The launched Electron app enrolls into it as a genuine client, so
 * everything from invite redemption to remote-thread rendering runs the
 * production code path on both sides of the wire.
 */
export async function startInProcessFederationGateway(params: {
  threads: GatewayThreadSeed[];
  readTranscriptAudio?: FederationBackendOperations["readTranscriptAudio"];
  directories?: GatewayDirectorySeed[];
  instanceLabel?: string;
  /**
   * Serve remote PTY sessions with a REAL shell spawned via node-pty inside
   * the test process, rooted at `cwd`. This is what lets the E2E prove the
   * command ran on the OWNER: the marker file lands in this directory, not
   * anywhere the Electron viewer can write.
   */
  remotePty?: { cwd: string };
  threadServices?: Array<{ threadId: string; args: AdvertiseServiceArgs }>;
  /** The providers this owner can start. Defaults to OpenAI and Kimi Code. */
  backendKinds?: readonly AppServerBackendKind[];
  holdLaunchpadSetup?: boolean;
  /**
   * Announce `instanceLabel` to each desktop that connects, through the
   * peer-directory page a production gateway sends. Without it the desktop
   * names this machine "Gateway". Opt-in, so specs that read that default
   * keep it.
   */
  announceInstanceLabel?: boolean;
  /**
   * A fixed instance id instead of a random one. The Star Map places a
   * body by a hash of its instance id, so a capture that frames the map
   * needs the same id on every run.
   */
  instanceId?: string;
}): Promise<InProcessFederationGateway> {
  const stateRoot = await mkdtemp(
    path.join(os.tmpdir(), "pwragent-e2e-federation-gateway-"),
  );
  const stateDb = StateDb.open(path.join(stateRoot, "state.db"));
  const store = new FederationStore(stateDb);
  const identity = generateFederationIdentityKeyPair();
  const noiseStatic = generateNoiseStaticKeyPair();
  const gatewayInstanceId =
    params.instanceId ?? `e2e_gateway_${randomBytes(4).toString("hex")}`;
  const instanceLabel = params.instanceLabel ?? "E2E Gateway";
  const directories = params.directories ?? [];
  const threads = [...params.threads];

  const calls: { method: string; params: unknown }[] = [];
  const transcriptStats = {
    bytesServed: 0,
    entriesServed: 0,
    unboundedRequests: 0,
  };

  /**
   * A real paging backend over a synthetic transcript.
   *
   * Entries are numbered oldest-first; `before` is the index to read
   * backwards from, and `limit` is in TURNS (what the desktop sends), so
   * the window is `limit * GATEWAY_ENTRIES_PER_TURN` entries. A request
   * with no `limit` means "the whole thread from its first message" —
   * recorded, and clamped so it cannot exhaust the test process.
   */
  const servePagedTranscript = (params: {
    request: AppServerReadThreadRequest;
    transcript: NonNullable<GatewayThreadSeed["transcript"]>;
  }): AppServerReadThreadResponse => {
    const { request, transcript } = params;
    const requested = (request as { limit?: number }).limit;
    const before = (request as { before?: string }).before;
    if (requested === undefined) transcriptStats.unboundedRequests += 1;

    const end = before === undefined
      ? transcript.entryCount
      : Math.max(0, Math.min(transcript.entryCount, Number.parseInt(before, 10)));
    const windowSize = Math.min(
      requested === undefined
        ? transcript.entryCount
        : Math.max(1, requested) * GATEWAY_ENTRIES_PER_TURN,
      GATEWAY_MAX_RESPONSE_ENTRIES,
    );
    const start = Math.max(0, end - windowSize);

    const padding = "x".repeat(Math.max(1, transcript.bytesPerEntry));
    const entries = [];
    for (let index = start; index < end; index += 1) {
      const text = `entry ${index} ${padding}`;
      transcriptStats.bytesServed += text.length;
      transcriptStats.entriesServed += 1;
      entries.push({
        type: "message" as const,
        id: `${request.threadId}-e-${index}`,
        role: "assistant" as const,
        text,
      });
    }

    return {
      backend: "codex",
      fetchedAt: Date.now(),
      threadId: request.threadId,
      replay: {
        entries,
        messages: [],
        pagination: {
          supportsPagination: true,
          hasPreviousPage: start > 0,
          previousCursor: String(start),
        },
      },
    } as AppServerReadThreadResponse;
  };
  const pinnedRankByThreadId = new Map<string, string | undefined>(
    threads.map((thread) => [thread.id, thread.pinnedRank]),
  );

  const threadSummaries = (): AppServerThreadSummary[] =>
    threads.map((thread) => ({
      id: thread.id,
      title: thread.title,
      titleSource: "explicit" as const,
      source: thread.source ?? "codex",
      executionMode: thread.executionMode,
      linkedDirectories:
        thread.linkedDirectories ??
        (directories[0]
          ? [{
              id: directories[0].path,
              label: directories[0].label,
              path: directories[0].path,
              kind: "local" as const,
            }]
          : []),
      updatedAt: thread.updatedAt,
      createdAt: thread.updatedAt,
      ...(thread.threadStatus ? { threadStatus: thread.threadStatus } : {}),
      ...(thread.prAutoDispatchPending
        ? { prAutoDispatchPending: thread.prAutoDispatchPending }
        : {}),
      ...(pinnedRankByThreadId.get(thread.id) !== undefined
        ? { pinnedRank: pinnedRankByThreadId.get(thread.id) }
        : {}),
    }));

  const navigationSnapshot = (): NavigationSnapshot => ({
    backend: "all",
    fetchedAt: Date.now(),
    unchanged: false,
    threads: threadSummaries().map((thread) => ({
      ...thread,
      inbox: { inInbox: true },
      ...threads.find((seed) => seed.id === thread.id)?.navigation,
    })),
    inboxThreadKeys: threads.map(
      (thread) => buildThreadIdentityKey(thread.source ?? "codex", thread.id),
    ),
    directories: directories.map((directory) => ({
      key: directory.key,
      kind: "directory" as const,
      label: directory.label,
      path: directory.path,
      threadKeys: threads
        .filter(
          (thread) =>
            !directory.threadIds || directory.threadIds.includes(thread.id),
        )
        .map((thread) =>
          buildThreadIdentityKey(thread.source ?? "codex", thread.id),
        ),
      needsAttentionCount: 0,
    })),
    launchpadDefaults: {
      backend: "codex",
      executionMode: "default",
    },
  });

  const revision = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const navigationQueries = new NavigationQueryStore();
  const launchpads = new Map<string, EnsureDirectoryLaunchpadResponse>();
  const startupOperations = new LaunchpadCreationOperations();
  const backend = {
    readTranscriptAudio: params.readTranscriptAudio,
    async manageLaunchpadCreation(request: LaunchpadCreationRequest, sourceInstanceId?: string) {
      calls.push({ method: "manageLaunchpadCreation", params: request });
      return startupOperations.manage(request, sourceInstanceId);
    },
    async getNavigationQueryPage(request: NavigationQueryRequest, options?: { requesterInstanceId?: string }) {
      calls.push({ method: "getNavigationQueryPage", params: request });
      return navigationQueries.readPage({
        request,
        scopeKey: options?.requesterInstanceId ?? "fixture",
        loadIndex: async () => {
          const population = navigationSnapshot();
          return { threads: population.threads, directories: population.directories };
        },
      });
    },
    async releaseNavigationAttentionView(request: NavigationAttentionViewReleaseRequest, options?: { requesterInstanceId?: string }) {
      navigationQueries.releaseAttentionView(options?.requesterInstanceId ?? "fixture", request.viewId);
    },
    async getNavigationSelectedDetail(request: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse> {
      calls.push({ method: "getNavigationSelectedDetail", params: request });
      const thread = navigationSnapshot().threads.find((entry) => entry.source === request.ref.backend && entry.id === request.ref.threadId);
      return { protocol: 2, ref: request.ref, revision: revision(thread ?? null), readiness: "ready",
        identity: thread ? "present" : "unresolved", ...(thread ? { thread } : {}),
        ...(request.includeWorkspaceConfiguration ? { workspaceDirectories: directories
          .filter((directory) => thread?.linkedDirectories.some((linked) => linked.path === directory.path))
          .map((directory) => ({ key: directory.key, path: directory.path, label: directory.label,
            gitStatus: { currentBranch: "main", branches: ["main"], baseBranches: ["main", "origin/main"] } })) } : {}) };
    },
    async getNavigationQueueProjection(request: NavigationQueueProjectionRequest): Promise<NavigationQueueProjection> {
      calls.push({ method: "getNavigationQueueProjection", params: request });
      return { protocol: 2, ref: request.ref, revision: "empty", readiness: "ready", complete: true, entries: [] };
    },
    async getNavigationLaunchpadConfig(request: NavigationLaunchpadConfigRequest): Promise<NavigationLaunchpadConfigResponse> {
      calls.push({ method: "getNavigationLaunchpadConfig", params: request });
      const stored = request.directoryKey ? launchpads.get(request.directoryKey) : undefined;
      let launchpad: NavigationLaunchpadConfigResponse["launchpad"];
      if (stored) {
        const { prompt: _prompt, ...configuration } = stored.launchpad;
        launchpad = configuration;
      }
      return { protocol: 2, revision: revision(stored ?? null), defaults: { backend: "codex", executionMode: "default" },
        ...(request.directoryKey ? { directoryKey: request.directoryKey } : {}),
        ...(stored ? { launchpad, directoryGitStatus: stored.gitStatus ?? undefined } : {}) };
    },
    async getNavigationSnapshot(): Promise<NavigationSnapshot> {
      calls.push({ method: "getNavigationSnapshot", params: {} });
      return navigationSnapshot();
    },
    async listThreads() {
      calls.push({ method: "listThreads", params: {} });
      return {
        backend: "all" as const,
        fetchedAt: Date.now(),
        threads: threadSummaries(),
      };
    },
    async readThread(
      request: AppServerReadThreadRequest,
    ): Promise<AppServerReadThreadResponse> {
      calls.push({ method: "readThread", params: request });
      const thread = threads.find((entry) => entry.id === request.threadId);
      if (thread?.replay) return {
        backend: thread.source ?? request.backend ?? "codex", threadId: thread.id, fetchedAt: Date.now(), replay: thread.replay,
      };
      const transcript = thread?.transcript;
      if (transcript) {
        return servePagedTranscript({ request, transcript });
      }
      const text = `Remote transcript for ${thread?.title ?? request.threadId}.`;
      return {
        backend: thread?.source ?? request.backend ?? "codex",
        fetchedAt: Date.now(),
        threadId: request.threadId,
        replay: {
          entries: [
            {
              type: "message",
              id: `${request.threadId}-message-1`,
              role: "assistant",
              text,
            },
          ],
          messages: [
            {
              id: `${request.threadId}-message-1`,
              role: "assistant",
              text,
            },
          ],
          lastAssistantMessage: text,
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      } as AppServerReadThreadResponse;
    },
    async listSkills() {
      calls.push({ method: "listSkills", params: {} });
      return { backend: "codex" as const, fetchedAt: Date.now(), data: [] };
    },
    async listBackends(): Promise<ListBackendsResponse> {
      calls.push({ method: "listBackends", params: {} });
      return fakeOwnerBackends(params.backendKinds);
    },
    async markThreadSeen(request: { threadId: string }) {
      calls.push({ method: "markThreadSeen", params: request });
      return { backend: "codex" as const, threadId: request.threadId };
    },
    async setThreadPin(
      request: SetThreadPinRequest,
    ): Promise<SetThreadPinResponse> {
      calls.push({ method: "setThreadPin", params: request });
      const pinnedRank = request.pinned === true
        ? pinnedRankByThreadId.get(request.threadId) ?? buildPrependPinRank([...pinnedRankByThreadId.values()])
        : request.pinned === false ? undefined : request.pinnedRank ?? undefined;
      pinnedRankByThreadId.set(request.threadId, pinnedRank);
      return {
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        ...(pinnedRank ? { pinnedRank } : {}),
      };
    },
    async readMessagingPlatformStatuses() {
      calls.push({ method: "readMessagingPlatformStatuses", params: {} });
      return [];
    },
    async listScheduledThreadActions() {
      calls.push({ method: "listScheduledThreadActions", params: {} });
      return { actions: [] };
    },
    async cancelThreadPrAutoDispatch(
      request: CancelThreadPrAutoDispatchRequest,
    ): Promise<CancelThreadPrAutoDispatchResponse> {
      calls.push({ method: "cancelThreadPrAutoDispatch", params: request });
      return { ...request, cancelled: true };
    },
    async ensureDirectoryLaunchpad(
      request: EnsureDirectoryLaunchpadRequest,
    ): Promise<EnsureDirectoryLaunchpadResponse> {
      calls.push({ method: "ensureDirectoryLaunchpad", params: request });
      const directory = directories.find(
        (entry) =>
          entry.key === request.directoryKey
          || entry.path === request.directoryPath,
      );
      const now = Date.now();
      const result: EnsureDirectoryLaunchpadResponse = {
        launchpad: {
          directoryKey: request.directoryKey,
          directoryKind: request.directoryKind,
          directoryLabel: directory?.label ?? request.directoryLabel,
          directoryPath: directory?.path ?? request.directoryPath,
          backend: request.preferredBackend ?? "codex",
          executionMode: "default",
          prompt: "",
          workMode: "local",
          branchName: "main",
          codexEnvironmentOptions: directory?.codexEnvironmentOptions,
          createdAt: now,
          updatedAt: now,
        },
        // A real owner resolves its defaults from `preferredBackend` against
        // the providers it can start, which is how a viewer learns whether
        // the owner can run a parent's provider.
        defaults: {
          backend: resolveNewThreadBackend(
            fakeOwnerBackends(params.backendKinds).backends,
            request.preferredBackend,
          )?.kind ?? "codex",
          executionMode: "default",
        },
        gitStatus: {
          currentBranch: "main",
          branches: ["main"],
          baseBranches: ["main", "origin/main"],
        },
      };
      launchpads.set(request.directoryKey, result);
      return result;
    },
    async materializeDirectoryLaunchpad(
      request: MaterializeDirectoryLaunchpadRequest,
      options?: MaterializeDirectoryLaunchpadOptions & { sourceInstanceId?: string },
    ): Promise<MaterializeDirectoryLaunchpadResponse> {
      calls.push({ method: "materializeDirectoryLaunchpad", params: request });
      const complete = async (): Promise<MaterializeDirectoryLaunchpadResponse> => {
        const threadId = `remote-created-${threads.length + 1}`;
        const directory = directories.find((entry) => entry.key === request.directoryKey
          || entry.path === request.launchpad?.directoryPath);
        directory?.threadIds?.push(threadId);
        const prompt =
          request.input?.find((item) => item.type === "text")?.text.trim()
          ?? request.launchpad?.prompt.trim()
          ?? "";
        threads.unshift({
          id: threadId,
          title: prompt || "Remote created thread",
          updatedAt: Date.now(),
          source: request.launchpad?.backend ?? "codex",
        });
        return {
          backend: request.launchpad?.backend ?? "codex",
          threadId,
          executionMode: request.launchpad?.executionMode ?? "default",
          workMode: request.launchpad?.workMode ?? "local",
          turnId: `turn-${threadId}`,
        };
      };
      if (!request.operationId) return await complete();
      return await startupOperations.run(request, options?.sourceInstanceId, async (operation) => {
        if (params.holdLaunchpadSetup) {
          const startedAt = Date.now() - 65_000;
          const progress = { operationId: request.operationId, directoryKey: request.codexEnvironmentSetupProgressKey ?? request.directoryKey,
            environmentId: "fixture", environmentName: "Fixture environment", command: "pnpm install", cwd: "/fixture/worktree",
            startedAt, at: Date.now(), sequence: 1, phase: "started" as const, output: "Installing fixture dependencies…" };
          operation.update({ phase: "setup", cwd: progress.cwd, setupProgress: progress });
          options?.onCodexEnvironmentSetupProgress?.(progress);
          await new Promise<void>((_resolve, reject) => {
            operation.controller.signal.addEventListener("abort", () => reject(operation.controller.signal.reason), { once: true });
          }).catch(() => operation.check());
        }
        operation.commit();
        return await complete();
      });
    },
  } as unknown as FederationBackendOperations;

  const router = new FederationRouter({
    localInstanceId: gatewayInstanceId,
    methodCapabilities: {
      ...FEDERATION_BACKEND_METHOD_CAPABILITIES,
      ...FEDERATION_PTY_METHOD_CAPABILITIES,
      ...SERVICE_METHOD_CAPABILITIES,
    },
    additionalRequiredCapabilities: additionalFederationBackendCapabilities,
  });
  registerFederationBackendHandlers({ router, backend, onEnvironmentSetupProgress: (event, targetInstanceId) => {
    router.sendToPeer(targetInstanceId, { id: `setup:${randomBytes(4).toString("hex")}`, kind: "notification",
      method: "backend.environmentSetupProgress", params: event, protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: gatewayInstanceId, targetInstanceId, createdAt: Date.now() });
  } });
  const threadServices = new FederationServices({
    instanceId: gatewayInstanceId,
    allowForwarding: () => true,
    threadExists: async ({ threadId }) => threads.some((thread) => thread.id === threadId),
    threadNamesPort: async (request, port) => await threadNamesLoopbackPort(port, {
      readPage: async (before) => (await backend.readThread({ ...request, before })).replay,
      readTerminals: async () => [],
    }),
  });
  registerFederationServices(router, threadServices);
  for (const seed of params.threadServices ?? []) await threadServices.advertise({ backend: "codex", threadId: seed.threadId }, seed.args);

  let ptyService: FederationPtyService | undefined;
  if (params.remotePty) {
    const ptyCwd = params.remotePty.cwd;
    ptyService = new FederationPtyService({
      spawnPty: async (spawnParams) => {
        // node-pty ships prebuilds for the plain-Node ABI too, so the OWNER
        // side of the wire runs a genuine PTY inside the Playwright process.
        const nodePty = await import("node-pty");
        const shell = resolveHarnessShell();
        const pty = nodePty.spawn(shell.file, shell.args, {
          name: "xterm-256color",
          cols: spawnParams.cols,
          rows: spawnParams.rows,
          cwd: spawnParams.cwd ?? ptyCwd,
          env: { ...process.env, TERM: "xterm-256color" },
        });
        return {
          pty: pty as unknown as FederationPtyProcess,
          cwd: spawnParams.cwd ?? ptyCwd,
          shell: { file: shell.file, args: shell.args },
        };
      },
      resolveThreadCwd: async () => ptyCwd,
      sendNotification: (peerId, method, notificationParams) =>
        router.sendToPeer(peerId, {
          id: `federation-pty:${randomBytes(8).toString("hex")}`,
          kind: "notification",
          method,
          params: notificationParams,
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: gatewayInstanceId,
          targetInstanceId: peerId,
          createdAt: Date.now(),
        }),
      graceMs: 2_000,
    });
    registerFederationPtyHandlers({ router, service: ptyService });
  }

  let connectionCount = 0;
  const connectedPeerIds = new Set<string>();
  const peerRpcs = new Map<string, FederationRpcEndpoint>();
  const connectionWaiters: (() => void)[] = [];
  const buildServer = (port: number) =>
    new FederationGatewayWebSocketServer({
      gatewayInstanceId,
      gatewayPrivateKeyPem: identity.privateKeyPem,
      gatewayPublicKeyPem: identity.publicKeyPem,
      host: "127.0.0.1",
      port,
      store,
      noiseStatic,
      onConnection: (connection) => {
        connectedPeerIds.add(connection.peerId);
        peerRpcs.set(connection.peerId, new FederationRpcEndpoint({
          localInstanceId: gatewayInstanceId,
          remoteInstanceId: connection.peerId,
          sendEnvelope: connection.sendEnvelope,
        }));
        router.registerConnection({
          peerId: connection.peerId,
          capabilities: connection.capabilities,
          navigationQueryProtocol: connection.navigationQueryProtocol,
          peerDirectoryPaging: connection.peerDirectoryPaging,
          sendEnvelope: connection.sendEnvelope,
        });
        ptyService?.notifyPeerConnected(connection.peerId);
        if (params.announceInstanceLabel) {
          router.sendToPeer(connection.peerId, {
            id: `federation-peer-directory:${randomBytes(8).toString("hex")}`,
            kind: "notification",
            method: "federation.peerDirectoryPage",
            params: {
              generation: randomBytes(8).toString("hex"),
              index: 0,
              total: 1,
              entries: [{
                id: gatewayInstanceId,
                label: instanceLabel,
                role: "gateway",
                status: "connected",
                capabilities: [...connection.capabilities],
                protocolVersion: FEDERATION_PROTOCOL_VERSION,
              }],
            },
            protocolVersion: FEDERATION_PROTOCOL_VERSION,
            sourceInstanceId: gatewayInstanceId,
            targetInstanceId: connection.peerId,
            createdAt: Date.now(),
          });
        }
        connectionCount += 1;
        for (const resolve of connectionWaiters.splice(0)) {
          resolve();
        }
      },
      onDisconnect: (connection) => {
        connectedPeerIds.delete(connection.peerId);
        peerRpcs.get(connection.peerId)?.rejectAll(new Error("Fixture desktop disconnected"));
        peerRpcs.delete(connection.peerId);
        router.unregisterConnection(connection.peerId);
        ptyService?.notifyPeerDisconnected(connection.peerId);
        threadServices.disconnect(connection.peerId);
      },
      onEnvelope: (envelope, connection) => {
        if (peerRpcs.get(connection.peerId)?.receiveEnvelope(envelope)) return;
        void router.routeEnvelope({
          envelope,
          sourcePeerId: connection.peerId,
        });
      },
    });
  let server = buildServer(0);
  const { url, port } = await server.start();

  const waitForConnectionCount = async (
    minimumCount: number,
    timeoutMs: number,
  ): Promise<void> => {
    if (connectionCount >= minimumCount) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error("Timed out waiting for a federation client connection"),
        );
      }, timeoutMs);
      const waiter = () => {
        if (connectionCount >= minimumCount) {
          clearTimeout(timer);
          resolve();
          return;
        }
        connectionWaiters.push(waiter);
      };
      connectionWaiters.push(waiter);
    });
  };

  const token = randomBytes(24).toString("base64url");
  const now = Date.now();
  createFederationEnrollmentInvite({
    store,
    token,
    gatewayInstanceId,
    generatedAt: now,
    expiresAt: now + 60 * 60 * 1000,
    label: instanceLabel,
    role: "client",
    endpoint: url,
  });
  const invite = encodeFederationInvite({
    version: FEDERATION_INVITE_VERSION,
    token,
    gatewayInstanceId,
    gatewayPublicKeyPem: identity.publicKeyPem,
    gatewayNoisePublicKey: noiseStatic.publicKeyRaw.toString("base64"),
    gatewayUrl: url,
    expiresAt: now + 60 * 60 * 1000,
  });

  return {
    invite,
    instanceId: gatewayInstanceId,
    instanceLabel,
    url,
    calls,
    transcriptStats,
    pinnedRankByThreadId,
    deliverBackendEvent: ({ backend: eventBackend, notification }) => {
      for (const peerId of connectedPeerIds) {
        const delivered = router.sendToPeer(peerId, {
          id: `federation-backend-event:${randomBytes(8).toString("hex")}`,
          kind: "notification",
          method: FEDERATION_BACKEND_EVENT_METHOD,
          params: {
            backend: eventBackend,
            notification,
          },
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: gatewayInstanceId,
          targetInstanceId: peerId,
          createdAt: Date.now(),
        });
        if (!delivered) {
          throw new Error(`Failed to deliver backend event to ${peerId}`);
        }
      }
    },
    waitForConnection: async (timeoutMs = 15_000) => {
      await waitForConnectionCount(1, timeoutMs);
    },
    waitForNextConnection: async (timeoutMs = 60_000) => {
      await waitForConnectionCount(connectionCount + 1, timeoutMs);
    },
    desktopPeer: () => {
      if (peerRpcs.size !== 1) throw new Error("Expected one authenticated fixture desktop");
      const [instanceId, rpc] = [...peerRpcs][0]!;
      return { instanceId, rpc };
    },
    stop: async () => {
      await server.stop();
    },
    restart: async () => {
      // Same port, identity, and sqlite store: the returning "machine"
      // is the one the client pinned, so reconnect auth must succeed.
      server = buildServer(port);
      await server.start();
    },
    close: async () => {
      startupOperations.cancelAll();
      threadServices.dispose();
      ptyService?.disposeAll();
      await server.stop();
      stateDb.close();
      await removeTempRoot(stateRoot);
    },
  };
}

/**
 * Minimal per-platform shell pick for the harness-owned PTY. The production
 * owner resolves this through the settings service; the harness only needs a
 * real interactive shell for `echo`-level commands.
 */
function resolveHarnessShell(): { file: string; args: string[] } {
  if (process.platform === "win32") {
    return { file: process.env.ComSpec || "cmd.exe", args: [] };
  }
  const configured = process.env.SHELL?.trim();
  return { file: configured || "/bin/sh", args: [] };
}
