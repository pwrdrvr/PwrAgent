import { isCelestialIconId } from "@pwragent/shared/contracts/celestial";
import { authenticateMessageOrigin } from "@pwragent/federation/federation-message-origin";
import { authenticateClaudeReviewSource } from "./review-source";
import { validateFactoryPeerStatusRequest, validateFactoryPeerDispatchRequest,
  validateFactoryPeerConfigureRequest } from "../factory/factory-federation-peer";
import { bindCheckoutAuthority } from "./pwf3-checkout-operations";
import { readSettleDirectoryUnpinnedRequest, readUndoThreadPlacementTokens } from "@pwragent/shared/contracts/thread-settle";
import type { AsyncLocalStorage } from "node:async_hooks";
import { isAbsolute, join, relative, sep } from "node:path";
import { lstat, opendir, realpath } from "node:fs/promises";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { isAppServerBackendKind, type NavigationLaunchpadAgent } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { type Dispatch, type ReplayCursor, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";
import type { commands, queries } from "@pwragent/shared/contracts/pwf3-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { projectWorkspaceGitSummary } from "@pwragent/owner-core/pwf3-domain-projections";
import { revision as wireRevision } from "@pwragent/federation/pwf3/cbor";
import { projectWorkspaceFullRow, queueRow } from "../app-server/pwf3-owner-projections";
import { checkHostFilePathSafety, resolveCanonicalPwragentRoots } from "../host-path-safety";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import { federationTurnInputSource, type FederationBackendOperations } from "./federation-backend-bridge";
import type { FederationFilePullReader } from "./federation-file-pull";
import type { FederationServices } from "./federation-services";
import { local, omitUndefinedFields, revision, type DesktopServices } from "./pwf3-desktop-domain-adapter";
import {
  boundedBody, operatorText, policy as policyState, type DesktopPlatformServices,
} from "./pwf3-desktop-platform-handlers";
import type { desktopFilePush } from "./pwf3-desktop-resource-adapter";
import type { ReviewedTodoWorkflow } from "./pwf3-todo-start";
import type { TurnInputViewers } from "./turn-input-viewers";
import type { ReadMcpAppRequest } from "@pwragent/shared/contracts/agent";

type Destination = Extract<Dispatch, { tag: "messaging.upload" }>["target"];
type Handoff = Pick<import("./thread-instance-handoff-service").ThreadInstanceHandoffService, "send" | "prepare" | "receive">;
type QueryResult<K extends keyof typeof queries> = Infer<(typeof queries)[K]["result"]>;
type QuerySelector<K extends keyof typeof queries> = Infer<(typeof queries)[K]["selector"]>;
type CommandInput<K extends keyof typeof commands> = Infer<(typeof commands)[K]["input"]>;
type CommandResult<K extends keyof typeof commands> = Infer<(typeof commands)[K]["result"]>;

export interface DesktopAdminHostPorts {
  shutdownState?(): Promise<QueryResult<"admin.shutdown">>;
  updateState?(): Promise<QueryResult<"admin.update">>;
  hostPolicy?(): Promise<{ enabled: boolean; version: string | number; facts?: QueryResult<"admin.hostPolicy">["facts"] }>;
  peers?(): Promise<readonly QueryResult<"admin.peers">["items"][number][]>;
  probe?(owner: string): Promise<QueryResult<"admin.probe">>;
  peerPolicy?(input: CommandInput<"admin.peerPolicy">, viewer: string): Promise<boolean>;
  membership?(input: CommandInput<"admin.membership">, viewer: string): Promise<boolean>;
}

export interface DesktopOutpostHostPorts {
  modelSync?(input: CommandInput<"outpost.modelSync">, viewer: string):
    Promise<boolean | NonNullable<CommandResult<"outpost.modelSync">["sync"]>>;
  update?(input: CommandInput<"outpost.update">, viewer: string):
    Promise<boolean | NonNullable<CommandResult<"outpost.update">["installation"]>>;
  shutdown?(input: CommandInput<"outpost.shutdown">, viewer: string): Promise<boolean>;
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
  launchpadAuthority: Pick<import("./pwf3-thread-origins").ThreadOrigins, "launchpad">;
  overlay: DesktopPlatformServices["overlay"] & Pick<import("../storage/desktop-overlay-store").DesktopOwnerStorage, "readThreadPricing"> & {
    getDirectoryLaunchpad?: (request: { directoryKey: string }) => Promise<{ codexEnvironmentId?: string } | undefined>;
  };
  checkoutCatalog(viewer: string, offset: number): unknown;
  scheduledAction?(id: string): Promise<import("@pwragent/shared/contracts/scheduled-thread-actions").ScheduledThreadAction | undefined>;
  checkoutAction?(viewer: string, request: unknown): unknown;
  handoff(): Handoff | undefined;
  reviewedStart: ReviewedTodoWorkflow;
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
  const mapped = resolve?.(runId);
  if (mapped) return mapped;
  const separator = runId.indexOf(":");
  if (separator > 0) {
    const backend = runId.slice(0, separator);
    const rest = runId.slice(separator + 1);
    const second = rest.indexOf(":");
    const threadId = second > 0 ? rest.slice(0, second) : rest;
    if (isAppServerBackendKind(backend) && threadId) return { backend, threadId };
  }
  return { backend: "codex" as const, threadId: runId };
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
    listSkills: thread => requireFn(backend.listSkills)(thread),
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

function bindGitPorts(desktop: DesktopEngineServices): DesktopPlatformServices["git"] {
  const { registry, backend } = desktop;
  return {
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
    async preflight({ repository, pr }) {
      const result = await requireFn(backend.readThreadPullRequestMergeV1)({ repository, prNumber: pr, number: pr });
      const raw = result as unknown as Record<string, unknown>;
      const head = typeof raw.headSha === "string" && raw.headSha ? raw.headSha
        : typeof raw.headRefName === "string" && raw.headRefName ? raw.headRefName : "unknown";
      const base = typeof raw.baseSha === "string" && raw.baseSha ? raw.baseSha
        : typeof raw.baseRefName === "string" && raw.baseRefName ? raw.baseRefName : "main";
      const mergeable = raw.mergeable === true || raw.mergeState === "mergeable";
      const checksPassed = raw.checksPassed === true || raw.checkState === "passing";
      return { head, base, mergeable, checksPassed };
    },
    async heldWakes(projectKey) {
      const result = await requireFn(backend.listProjectHeldWakeups)({ directoryKey: projectKey });
      return (result.wakeups ?? []).map(item => ({
        id: item.entryId, status: item.source, version: item.createdAt,
      }));
    },
    async drift(dirId, { signal }) {
      const target = await resolveDirectoryThread(registry, dirId, signal);
      const result = await requireFn(backend.checkThreadBranchDrift)({ backend: target.backend, threadId: target.threadId });
      const raw = result as unknown as Record<string, unknown>;
      return {
        expected: typeof raw.expectedBranch === "string" ? raw.expectedBranch : "",
        actual: typeof raw.actualBranch === "string" ? raw.actualBranch
          : typeof raw.currentBranch === "string" ? raw.currentBranch : "",
      };
    },
    async plan(dirId, { signal }) {
      const target = await resolveDirectoryThread(registry, dirId, signal);
      const result = await requireFn(backend.readThreadCommitPushPlan)({
        backend: target.backend, threadId: target.threadId, worktreePath: target.worktreePath,
      });
      const files = (result as unknown as { files?: Array<{ path: string; size?: number }> }).files ?? [];
      return files.map(f => ({ path: f.path, size: f.size ?? 0 }));
    },
    async commits(dirId, { signal }) {
      const target = await resolveDirectoryThread(registry, dirId, signal);
      const result = await requireFn(backend.listWorktreeUnpublishedCommits)({
        backend: target.backend, threadId: target.threadId, worktreePath: target.worktreePath,
      });
      return (result.commits ?? []).map(c => ({
        sha: c.sha,
        summary: c.subject ?? "",
        author: c.shortSha ?? "",
        time: BigInt(Math.max(0, typeof c.committedAt === "number" ? c.committedAt : Date.parse(String(c.committedAt ?? 0)) || 0)),
      }));
    },
    async diff(dirId, base, head, { signal }) {
      const target = await resolveDirectoryThread(registry, dirId, signal);
      const result = await requireFn(backend.getWorktreeUnpublishedCommitDiff)({
        backend: target.backend, threadId: target.threadId, worktreePath: target.worktreePath, commitSha: head, path: base,
      });
      const raw = result as unknown as { files?: Array<{ path: string; patch?: string; diff?: string }>; diff?: string };
      if (Array.isArray(raw.files) && raw.files.length > 0) {
        return raw.files.map(f => ({ path: f.path, patch: boundedBody(f.patch ?? f.diff ?? "") }));
      }
      return raw.diff ? [{ path: head, patch: boundedBody(raw.diff) }] : [];
    },
    async lock(dirId, { signal }) {
      const target = await resolveDirectoryThread(registry, dirId, signal);
      const result = await requireFn(backend.readThreadWorktreeLock)({
        backend: target.backend, threadId: target.threadId, worktreePath: target.worktreePath,
      });
      const raw = result as unknown as { lockedByThreadId?: string; lockedByBackend?: string; locked?: boolean; reason?: string };
      const holder = raw.lockedByThreadId && isAppServerBackendKind(raw.lockedByBackend ?? target.backend)
        ? { backend: (raw.lockedByBackend ?? target.backend) as ReturnType<typeof local>["backend"], threadId: raw.lockedByThreadId }
        : undefined;
      return { holder, version: JSON.stringify([Boolean(raw.locked), raw.reason ?? "", holder]) };
    },
    async detach({ backend: b, threadId, repository, pr }) {
      const [org = "", repo = ""] = repository.split("/");
      await requireFn(backend.detachThreadPullRequest)({ backend: b, threadId, pr: { provider: "github", org, repo, number: pr } });
      return true;
    },
    async autoDispatch({ repository, pr, enabled }) {
      await requireFn(backend.setThreadPrAutoDispatch)({ repository, prNumber: pr, enabled } as unknown as Parameters<NonNullable<FederationBackendOperations["setThreadPrAutoDispatch"]>>[0]);
      return true;
    },
    async cancelDispatch({ repository, pr, requestId }) {
      await requireFn(backend.cancelThreadPrAutoDispatch)({ repository, prNumber: pr, requestId } as unknown as Parameters<NonNullable<FederationBackendOperations["cancelThreadPrAutoDispatch"]>>[0]);
      return true;
    },
    async dispatch({ repository, pr, expectedHead }) {
      await requireFn(backend.sendThreadPrAutoDispatchNow)({ repository, prNumber: pr, expectedHead } as unknown as Parameters<NonNullable<FederationBackendOperations["sendThreadPrAutoDispatchNow"]>>[0]);
      return true;
    },
    async watch({ repository, pr, enabled }) {
      await requireFn(backend.manageThreadPrWatchesV1)({
        action: enabled ? "start" : "stop", repository, prNumber: pr,
      } as unknown as Parameters<NonNullable<FederationBackendOperations["manageThreadPrWatchesV1"]>>[0]);
      return true;
    },
    async automation({ projectKey, enabled }) {
      await requireFn(backend.setProjectForgeAutomation)({ projectKey, enabled } as unknown as Parameters<NonNullable<FederationBackendOperations["setProjectForgeAutomation"]>>[0]);
      return true;
    },
    async resolveWake({ projectKey, wakeId, decision }) {
      await requireFn(backend.resolveProjectHeldWakeups)({
        projectKey, wakeupIds: [wakeId], action: decision === "resume" ? "resume" : "dismiss",
      } as unknown as Parameters<NonNullable<FederationBackendOperations["resolveProjectHeldWakeups"]>>[0]);
      return true;
    },
    async squashMerge({ repository, pr, expectedHead, expectedBase, strategy }) {
      if (strategy !== "squash") return undefined;
      const result = await requireFn(backend.mergeThreadPullRequestV1)({
        repository, prNumber: pr, number: pr, expectedHeadSha: expectedHead, expectedBaseSha: expectedBase,
        mergeMethod: "squash", strategy: "squash",
      });
      const raw = result as unknown as { ok?: boolean; sha?: string; mergeCommitSha?: string };
      if (raw.ok === false) return undefined;
      return raw.sha ?? raw.mergeCommitSha ?? expectedHead;
    },
    async expectBranch({ dirId, branch }) {
      const target = await resolveDirectoryThread(registry, dirId, new AbortController().signal);
      await requireFn(backend.updateThreadExpectedBranch)({ backend: target.backend, threadId: target.threadId, expectedBranch: branch } as unknown as Parameters<NonNullable<FederationBackendOperations["updateThreadExpectedBranch"]>>[0]);
      return true;
    },
    async retainDrift({ dirId, branch }) {
      const target = await resolveDirectoryThread(registry, dirId, new AbortController().signal);
      await requireFn(backend.retainThreadBranchDrift)({ backend: target.backend, threadId: target.threadId, branch } as unknown as Parameters<NonNullable<FederationBackendOperations["retainThreadBranchDrift"]>>[0]);
      return true;
    },
    async switchBranch({ dirId, branch, expectedHead }) {
      const target = await resolveDirectoryThread(registry, dirId, new AbortController().signal);
      await requireFn(backend.switchThreadBranch)({
        backend: target.backend, threadId: target.threadId, worktreePath: target.worktreePath, branch, expectedHead,
      });
      return true;
    },
    async draft({ dirId, branch, expectedHead }) {
      const target = await resolveDirectoryThread(registry, dirId, new AbortController().signal);
      const result = await requireFn(backend.draftThreadCommitMessage)({
        backend: target.backend, threadId: target.threadId, worktreePath: target.worktreePath, branch, expectedHead,
      });
      const raw = result as unknown as { message?: string; subject?: string };
      return raw.message ?? raw.subject ?? "";
    },
    async commitPush({ dirId, expectedHead, message, branch }) {
      const target = await resolveDirectoryThread(registry, dirId, new AbortController().signal);
      await requireFn(backend.commitAndPushThread)({
        backend: target.backend, threadId: target.threadId, worktreePath: target.worktreePath,
        expectedHead, message, branch,
      });
      return true;
    },
    async handoff({ backend: b, threadId, dirId, destination }) {
      await requireFn(backend.handoffThreadWorkspace)({
        backend: b, threadId, sourcePath: dirId, targetBranch: destination, mode: "existing",
      } as unknown as Parameters<NonNullable<FederationBackendOperations["handoffThreadWorkspace"]>>[0]);
      return true;
    },
    async newWorktree({ backend: b, threadId, dirId, destination }) {
      await requireFn(backend.handoffThreadWorkspace)({
        backend: b, threadId, sourcePath: dirId, branchName: destination, mode: "new_worktree",
      } as unknown as Parameters<NonNullable<FederationBackendOperations["handoffThreadWorkspace"]>>[0]);
      return true;
    },
    async recreate({ backend: b, threadId, dirId, destination }) {
      await requireFn(backend.recreateThreadWorktree)({
        backend: b, threadId, worktreePath: dirId, branchName: destination,
      } as unknown as Parameters<NonNullable<FederationBackendOperations["recreateThreadWorktree"]>>[0]);
      return true;
    },
    async moveMain({ backend: b, threadId, dirId, destination }) {
      await requireFn(backend.moveThreadToMainCheckout)({
        backend: b, threadId, worktreePath: dirId, branchName: destination,
      } as unknown as Parameters<NonNullable<FederationBackendOperations["moveThreadToMainCheckout"]>>[0]);
      return true;
    },
    async remove({ backend: b, threadId, dirId }) {
      await requireFn(backend.removeLockedThreadWorktrees)({
        worktrees: [{ backend: b, threadId, worktreePath: dirId }],
      } as unknown as Parameters<NonNullable<FederationBackendOperations["removeLockedThreadWorktrees"]>>[0]);
      return true;
    },
  };
}

function bindWorkspacePorts(desktop: DesktopEngineServices): DesktopPlatformServices["workspace"] {
  const { backend } = desktop;
  return {
    async status(operationId) {
      const result = await requireFn(backend.manageLaunchpadCreation)({ action: "status", operationId } as unknown as Parameters<NonNullable<FederationBackendOperations["manageLaunchpadCreation"]>>[0]);
      const raw = result as unknown as Record<string, unknown>;
      const status = (raw.status ?? raw) as Record<string, unknown>;
      return omitUndefinedFields({
        operationId: typeof status.operationId === "string" ? status.operationId : operationId,
        directoryKey: typeof status.directoryKey === "string" ? status.directoryKey : "",
        backend: typeof status.backend === "string" ? status.backend : undefined,
        threadId: typeof status.threadId === "string" ? status.threadId : undefined,
        submittedAt: BigInt(typeof status.submittedAt === "number" ? status.submittedAt : 0),
        startedAt: BigInt(typeof status.startedAt === "number" ? status.startedAt : 0),
        updatedAt: BigInt(typeof status.updatedAt === "number" ? status.updatedAt : Date.now()),
        finishedAt: typeof status.finishedAt === "number" ? BigInt(status.finishedAt) : undefined,
        cancellable: Boolean(status.cancellable),
        error: typeof status.error === "string" ? status.error : undefined,
        phase: (typeof status.phase === "string" ? status.phase : "completed") as QueryResult<"launchpad.status">["phase"],
      });
    },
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
    async ensure(dirId) {
      await requireFn(backend.ensureDirectoryLaunchpad)({ directoryKey: dirId } as unknown as Parameters<NonNullable<FederationBackendOperations["ensureDirectoryLaunchpad"]>>[0]);
      return true;
    },
    async attach({ backend: b, threadId, dirId }) {
      await requireFn(backend.attachDirectoryToThread)({ backend: b, threadId, path: dirId });
      return true;
    },
    async detach({ backend: b, threadId, dirId }) {
      await requireFn(backend.detachDirectoryFromThread)({
        backend: b, threadId, directory: { id: dirId, kind: "local", label: dirId, path: dirId },
      });
      return true;
    },
      async materialize({ dirId, launchpad, input, messageOrigin, resolveInput, clearDeveloperInstructions, collaborationMode, ...settings }, caller) {
        if (!caller.threadAuthority) throw new CommandError(E.ERR_SCOPE_DENIED);
        const { clearSkillProfile, ...draft } = launchpad ?? {};
        const sourceInstanceId = caller.authenticatedOrigin;
        const text = input === undefined ? undefined : [{ type: "text" as const, text: input }];
        const { scheduledAction, ...created } = await requireFn(backend.materializeDirectoryLaunchpad)({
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
            workMode: launchpad.workMode, executionMode: launchpad.executionMode,
            ...(clearSkillProfile && { codexSkillProfileId: null }),
          },
        }, {
          ...desktop.launchpadAuthority.launchpad(caller.threadAuthority),
          sourceInstanceId, messageOrigin, resolveInput: resolveInput ?? (text && (async () => text)),
          turnInputSource: federationTurnInputSource(sourceInstanceId, messageOrigin, true),
        });
        if (!scheduledAction) return omitUndefinedFields(created);
        const { id, kind, origin, status, scheduledFor, createdAt, updatedAt } = scheduledAction;
        return omitUndefinedFields({ ...created, scheduledAction: { id, kind, origin, status, scheduledFor, createdAt, updatedAt } });
      },
    async manage({ dirId, action, operationId }, caller) {
      await requireFn(backend.manageLaunchpadCreation)({
        action, directoryKey: dirId, ...(operationId && { operationId }),
      } as unknown as Parameters<NonNullable<FederationBackendOperations["manageLaunchpadCreation"]>>[0], caller.authenticatedOrigin);
      return true;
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
    async mount({ backend: b, threadId, owner, child }) {
      await requireFn(backend.mountRemoteChild)({
        parentBackend: b, parentThreadId: threadId, childInstanceId: owner,
        childBackend: child.backend, childThreadId: child.threadId,
      } as unknown as Parameters<NonNullable<FederationBackendOperations["mountRemoteChild"]>>[0]);
      return true;
    },
    async parent({ backend: b, threadId, parent }) {
      await requireFn(backend.setThreadParent)({
        backend: b, threadId,
        parentThreadId: parent?.threadId ?? null,
        parentThreadBackend: parent?.backend,
      } as Parameters<NonNullable<FederationBackendOperations["setThreadParent"]>>[0]);
      return true;
    },
    async order({ backend: b, threadId, threads }) {
      await requireFn(backend.updateSubthreadOrder)({
        backend: b, parentThreadId: threadId,
        orderedChildIds: threads.map(t => t.threadId),
      } as unknown as Parameters<NonNullable<FederationBackendOperations["updateSubthreadOrder"]>>[0]);
      return true;
    },
    async collapse({ backend: b, threadId, enabled }) {
      await requireFn(backend.setSubthreadsCollapsed)({ backend: b, parentThreadId: threadId, collapsed: enabled });
      return true;
    },
  };
}

function scheduledPayload(thread: ThreadKey, write: NonNullable<Infer<typeof commands["schedule.upsert"]["input"]>["scheduleWrite"]>,
  viewer: string) {
  const { turn, review } = write;
  if (turn) {
    if (turn.executionMode === "full-access" || turn.sandbox === "danger-full-access" || turn.steerFallbackInputSource) {
      throw new CommandError(E.ERR_SCOPE_DENIED);
    }
    return { turn: { ...turn, ...(turn.messageOrigin && { messageOrigin: authenticateMessageOrigin({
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
    async control({ backend: b, threadId, expectedTurnId, action }) {
      await requireFn(backend.controlActiveTurn)({ backend: b, threadId, turnId: expectedTurnId, action } as unknown as Parameters<NonNullable<FederationBackendOperations["controlActiveTurn"]>>[0]);
      return true;
    },
    async dismissFailed({ backend: b, threadId }) {
      await requireFn(backend.dismissFailedSubAgents)({ backend: b, threadId, attempts: [] });
      return true;
    },
    compact: request => requireFn(backend.compactThread)(request),
    async schedule({ backend: b, threadId, existing, scheduledAt, target, scheduleWrite, repeatMs }, caller) {
      if (repeatMs !== undefined) return;
      const thread = { backend: b, threadId };
      if (existing && !await current(thread, existing)) return;
      if (scheduleWrite) {
        if (target.kind !== "thread" || target.input || target.resources || !Number.isSafeInteger(Number(scheduledAt))) return;
        const { operation, review, turn } = scheduleWrite;
        const payload = scheduledPayload(thread, scheduleWrite, caller.authenticatedOrigin);
        if (operation === "create") {
          if (existing || scheduleWrite.kind === "notification"
            || (scheduleWrite.kind === "turn") !== !!turn || (scheduleWrite.kind === "review") !== !!review) return;
          const { operation: _, review: _review, turn: _turn, ...fields } = scheduleWrite;
          const result = await requireFn(backend.createScheduledThreadAction)({
            ...thread, ...fields, ...payload, scheduledFor: Number(scheduledAt),
          });
          return result.action.id;
        }
        if (!existing) return;
        const { operation: _, review: _review, turn: _turn, reschedule, ...fields } = scheduleWrite;
        const result = await requireFn(backend.updateScheduledThreadAction)({
          id: existing.actionId, ...fields, ...payload, ...(reschedule && { scheduledFor: Number(scheduledAt) }),
        });
        return result.action.id;
      }
      const scheduledFor = Number(scheduledAt);
      const base = target.kind === "thread"
        ? { kind: "turn" as const, displayText: target.input, turn: { input: [{ type: "text" as const, text: target.input }] } }
        : target.kind === "prReview"
          ? { kind: "review" as const, displayText: `PR #${target.pull.pr}`, review: { target: { type: "pullRequest" as const, url: `https://github.com/${target.pull.repository}/pull/${target.pull.pr}` } } }
          : { kind: "review" as const, displayText: target.instructions, review: { target: { type: "custom" as const, instructions: target.instructions } } };
      if (existing) {
        const updated = await requireFn(backend.updateScheduledThreadAction)({
          id: existing.actionId, scheduledFor, ...base,
        } as unknown as Parameters<NonNullable<FederationBackendOperations["updateScheduledThreadAction"]>>[0]);
        return updated.action?.id ?? existing.actionId;
      }
      const created = await requireFn(backend.createScheduledThreadAction)({
        backend: b, threadId, scheduledFor, ...base,
      } as unknown as Parameters<NonNullable<FederationBackendOperations["createScheduledThreadAction"]>>[0]);
      return created.action?.id;
    },
    async cancel(input) {
      if (!await current(input, input)) return false;
      await requireFn(backend.cancelScheduledThreadAction)({ id: input.actionId });
      return true;
    },
    async run(input) {
      if (!await current(input, input)) return false;
      await requireFn(backend.sendScheduledThreadActionNow)({ id: input.actionId });
      return true;
    },
    async execution({ backend: b, threadId, mode, acpMode }) {
      if (mode === "full-access") throw new CommandError(E.ERR_SCOPE_DENIED);
      await requireFn(backend.setThreadExecutionMode)({
        backend: b, threadId, executionMode: mode, ...(acpMode && { acpMode }),
      } as unknown as Parameters<NonNullable<FederationBackendOperations["setThreadExecutionMode"]>>[0]);
      return true;
    },
    async queueExecution({ backend: b, threadId, mode }) {
      if (mode === "full-access") throw new CommandError(E.ERR_SCOPE_DENIED);
      await requireFn(backend.queueThreadExecutionMode)({
        backend: b, threadId, executionMode: mode,
      } as unknown as Parameters<NonNullable<FederationBackendOperations["queueThreadExecutionMode"]>>[0]);
      return true;
    },
    async cancelExecution({ backend: b, threadId }) {
      await requireFn(backend.cancelThreadExecutionModeQueue)({ backend: b, threadId });
      return true;
    },
    async option({ backend: b, threadId, name, value }) {
      await requireFn(backend.setAcpSessionRuntimeOption)({
        backend: b, threadId, optionId: name, value: String(value),
      } as unknown as Parameters<NonNullable<FederationBackendOperations["setAcpSessionRuntimeOption"]>>[0]);
      return true;
    },
    agent(agentId) {
      return desktop.resolveAgent?.(agentId) ?? { name: agentId };
    },
    async decide({ backend: b, threadId, requestId, decision }) {
      await requireFn(backend.submitServerRequest)({
        backend: b, threadId, requestId, decision,
      } as unknown as Parameters<NonNullable<FederationBackendOperations["submitServerRequest"]>>[0]);
      return true;
    },
    async guardian({ backend: b, threadId, requestId, decision }) {
      await requireFn(backend.approveGuardianDeniedAction)({
        backend: b, threadId, requestId, approved: decision === "approve",
      } as unknown as Parameters<NonNullable<FederationBackendOperations["approveGuardianDeniedAction"]>>[0]);
      return true;
    },
    async continueEnvironment({ backend: b, threadId }) {
      await requireFn(backend.continueThreadEnvironmentStartup)({ backend: b, threadId } as unknown as Parameters<NonNullable<FederationBackendOperations["continueThreadEnvironmentStartup"]>>[0]);
      return true;
    },
    async acknowledgeEnvironment({ backend: b, threadId }) {
      await requireFn(backend.acknowledgeThreadEnvironmentFailure)({ backend: b, threadId } as unknown as Parameters<NonNullable<FederationBackendOperations["acknowledgeThreadEnvironmentFailure"]>>[0]);
      return true;
    },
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

function bindTodoPorts(desktop: DesktopEngineServices): DesktopPlatformServices["todos"] {
  const { reviews } = desktop;
  return {
    async reviews(scope) {
      if (scope.kind === "thread") return reviews.listReviews({ ...local(scope.thread), status: "all" }).reviews;
      return reviews.listReviews({ status: "all" }).reviews;
    },
    async environment(thread) {
      const response = await reviews.listDispatchEnvironments({ id: thread.threadId } as Parameters<typeof reviews.listDispatchEnvironments>[0]);
      const environments = (response as { environments?: Array<{ id: string }> }).environments ?? [];
      return { id: thread.threadId, status: environments.length ? "available" : "none", version: JSON.stringify(environments.map(e => e.id)) };
    },
    async autoFix(thread) {
      const { status } = reviews.readReviewAutoFix(thread);
      return { enabled: status.armedTurnIds.length > 0, version: JSON.stringify(status) };
    },
    async write({ itemId, status }) {
      reviews.resolveTodo({ id: itemId, status: status === "dismissed" ? "dismissed" : "done" });
      return true;
    },
    async review({ reviewId, status }) {
      reviews.updateReview({
        id: reviewId,
        status: status === "dismissed" ? "dismissed" : status === "open" ? "open" : "handled",
      } as Parameters<typeof reviews.updateReview>[0]);
      return true;
    },
    async resolve({ itemId }) {
      reviews.resolveTodo({ id: itemId, status: "done" });
      return true;
    },
    async batch({ items }) {
      reviews.resolveTodosBatch({ items: items.map(i => ({ id: i.itemId, status: "done" })) });
      return true;
    },
    async check({ itemId, checked }) {
      const [id, stepId = itemId] = itemId.split(":");
      reviews.setItemChecked({ id, itemId: stepId, checked });
      return true;
    },
    async project({ itemId, projectKey }) {
      await reviews.setProject({ id: itemId, projectKey });
      return true;
    },
    async access({ itemId, enabled }) {
      reviews.setAccess({ id: itemId, executionMode: enabled ? "auto" : "default" });
      return true;
    },
    async action({ itemId }) {
      await reviews.runAction({ id: itemId });
      return true;
    },
    reviewedStart: desktop.reviewedStart,
    async plan({ scope, plan }) {
      if (scope.kind !== "thread") return false;
      const lines = plan.split("\n").map(l => l.trim()).filter(Boolean);
      const [title = "Plan", ...items] = lines;
      await reviews.raisePlan({ ...local(scope.thread), title, items: items.length ? items : [title] });
      return true;
    },
    async disarm({ scope, itemId }) {
      if (scope.kind !== "thread") return false;
      reviews.disarmReviewAutoFix({ ...local(scope.thread), turnId: itemId });
      return true;
    },
    async deploy({ itemId, environment }) {
      await reviews.reviewCiDeployment({ id: itemId, environments: [environment] } as unknown as Parameters<typeof reviews.reviewCiDeployment>[0]);
      return true;
    },
    async acknowledge() {
      return true;
    },
  };
}

function bindResearchPorts(desktop: DesktopEngineServices): DesktopPlatformServices["research"] {
  const { research, resolveResearchThread } = desktop;
  const cursor = (): ReplayCursor => ({ epoch: BigInt(Date.now()), seq: 0n });
  return {
    async snapshot(runId) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      const snap = research.snapshot({ ...ref, runId });
      const run = snap.runs.find(r => r.id === runId) ?? snap.runs[0];
      return {
        state: { id: run?.id ?? runId, status: run?.status ?? "idle", version: run?.revision ?? 0 },
        cursor: { epoch: BigInt(run?.revision ?? 0), seq: BigInt(run?.revision ?? 0) },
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
    async work({ runId, itemId }, caller) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      await research.work({
        ...ref, runId, requestId: caller.workId,
        command: { action: "work", itemId, expectedVersion: 0, state: "open", reason: "pwf3" },
      });
      return true;
    },
    async prepare({ runId, instructions }) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      await research.prepare({ ...ref, topic: instructions } as unknown as Parameters<typeof research.prepare>[0]);
      return true;
    },
    async withdraw({ runId }) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      research.withdraw(ref);
      return true;
    },
    async update({ runId, itemId, title, text }, caller) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      await research.update({
        ...ref, runId, requestId: caller.workId,
        command: { action: "update_item", itemId, title, body: text } as unknown as Parameters<typeof research.update>[0]["command"],
      });
      return true;
    },
    async start({ runId, model }) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      await research.harnessStart({ ...ref, model } as unknown as Parameters<typeof research.harnessStart>[0]);
      return true;
    },
    async reconcile({ runId }) {
      const ref = decodeRunRef(runId, resolveResearchThread);
      await research.harnessReconcile({ ...ref, runId });
      return true;
    },
  };
  void cursor;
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
  return {
    status(request, caller) {
      return requireFn(desktop.backend.readFactoryPeerStatus)(validateFactoryPeerStatusRequest(request),
        { signal: caller.signal, deadlineAt: caller.deadlineAt }, caller.authenticatedOrigin);
    },
    dispatch(request, caller) {
      return requireFn(desktop.backend.dispatchFactoryPeerThread)(validateFactoryPeerDispatchRequest(request),
        { signal: caller.signal, deadlineAt: caller.deadlineAt }, caller.authenticatedOrigin);
    },
    configure(request, caller) {
      return requireFn(desktop.backend.configureFactoryPeer)(validateFactoryPeerConfigureRequest(request),
        { signal: caller.signal, deadlineAt: caller.deadlineAt }, caller.authenticatedOrigin);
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
    async step({ projectKey, runId, step }, { authenticatedOrigin }) {
      await project(projectKey, authenticatedOrigin);
      const handler = desktop.backend.advanceFactoryLocalStep;
      if (!handler) unsupported();
      await handler({ projectKey, itemKey: runId, stepId: step } as unknown as Parameters<typeof handler>[0]);
      return true;
    },
    async openPr({ projectKey, factory, branch, base, title }, { authenticatedOrigin }) {
      await project(projectKey, authenticatedOrigin);
      const handler = desktop.backend.openFactoryLocalPullRequest;
      if (!handler) unsupported();
      await handler({ projectKey, itemKey: factory.runId, branch, base, title } as unknown as Parameters<typeof handler>[0]);
      return true;
    },
    async continuation({ backend: b, threadId, enabled }) {
      const handler = desktop.backend.controlFactoryThreadContinuation;
      if (!handler) unsupported();
      await handler({ backend: b, threadId, action: enabled ? "resume" : "pause" } as unknown as Parameters<typeof handler>[0]);
      return true;
    },
    async autopilot({ projectKey, enabled }, { authenticatedOrigin }) {
      const repositoryKey = await project(projectKey, authenticatedOrigin);
      const handler = desktop.backend.setFactoryPeerAutopilotMode;
      if (!handler) unsupported();
      await handler({ ownerProjectKey: projectKey, repositoryKey, mode: enabled ? "autopilot" : "off" } as unknown as Parameters<typeof handler>[0]);
      return true;
    },
    async refinery({ projectKey, factory, assignee }, { authenticatedOrigin }) {
      const repositoryKey = await project(projectKey, authenticatedOrigin);
      const handler = desktop.backend.syncFactoryRefineryAssignment;
      if (!handler) unsupported();
      await handler({ ownerProjectKey: projectKey, repositoryKey, itemKey: factory.runId, assignee } as unknown as Parameters<typeof handler>[0]);
      return true;
    },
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

function bindCheckoutPorts(desktop: DesktopEngineServices, owner: string): DesktopPlatformServices["checkout"] {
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
    async request(input, caller) {
      const res = await act(caller.authenticatedOrigin, {
        kind: "request", resourceId: input.resourceId, units: input.units,
        expectedDurationMs: Number(input.durationMs), idempotencyKey: caller.workId,
      }) as { allocation?: { allocationId: string; generation: number; deadlineAt: number }; status?: string } | undefined;
      const alloc = res?.allocation;
      if (!alloc) return undefined;
      return {
        allocationId: alloc.allocationId, authority: owner, holder: input.holder,
        generation: BigInt(alloc.generation), expiry: BigInt(alloc.deadlineAt),
      };
    },
    async extend(allocation, expiry, caller) {
      const res = await act(caller.authenticatedOrigin, {
        kind: "extend", allocationId: allocation.allocationId,
        generation: Number(allocation.generation), deadlineAt: Number(expiry), idempotencyKey: caller.workId,
      }) as { allocation?: { allocationId: string; generation: number; deadlineAt: number } } | undefined;
      const alloc = res?.allocation;
      if (!alloc) return undefined;
      return {
        allocationId: alloc.allocationId, authority: owner, holder: allocation.holder,
        generation: BigInt(alloc.generation), expiry: BigInt(alloc.deadlineAt),
      };
    },
    async release(allocation, caller) {
      const res = await act(caller.authenticatedOrigin, {
        kind: "release", allocationId: allocation.allocationId,
        generation: Number(allocation.generation), idempotencyKey: caller.workId,
      }) as { status?: string } | undefined;
      return res?.status === "ended" || res?.status === "released" || res !== undefined;
    },
    async cancel(requestId, caller) {
      await act(caller.authenticatedOrigin, { kind: "cancel_request", queueEntryId: requestId, idempotencyKey: caller.workId });
      return true;
    },
    async delegate(allocation, delegate, caller) {
      const res = await act(caller.authenticatedOrigin, {
        kind: "delegate", allocationId: allocation.allocationId,
        generation: Number(allocation.generation), delegate, idempotencyKey: caller.workId,
      }) as { allocation?: { allocationId: string; generation: number; deadlineAt: number } } | undefined;
      const alloc = res?.allocation;
      return alloc ? {
        allocationId: alloc.allocationId, authority: owner, holder: delegate,
        generation: BigInt(alloc.generation), expiry: BigInt(alloc.deadlineAt),
      } : undefined;
    },
  };
}

function bindHostPorts(desktop: DesktopEngineServices, owner: string): DesktopPlatformServices["host"] {
  const { backend, adminHost } = desktop;
  return {
    async capture() {
      const status = await requireFn(backend.readPwrSnapConnectionStatus)();
      const raw = status as unknown as { status?: string; connected?: boolean };
      return { id: "pwrsnap", status: raw.status ?? (raw.connected ? "connected" : "disconnected"), version: JSON.stringify(status) };
    },
    shutdown: () => adminHost?.shutdownState ? adminHost.shutdownState() : unsupported(),
    update: () => adminHost?.updateState ? adminHost.updateState() : unsupported(),
    policy: () => adminHost?.hostPolicy ? adminHost.hostPolicy() : unsupported(),
    peers: () => adminHost?.peers ? adminHost.peers() : unsupported(),
    probe: () => adminHost?.probe ? adminHost.probe(owner) : unsupported(),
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
  const git = bindGitPorts(desktop);
  const handoff = (automated?: boolean) => {
    if (automated) assertDesktopProviderAutomationAllowed({ provider: "codex", callerOrigin: "federated_agent" });
    const svc = desktop.handoff();
    if (!svc) throw new CommandError(E.ERR_PEER_DISCONNECTED);
    return svc;
  };
  const activeStreams = new Map<string, { lease: string; port: number; expiresAtMs: bigint }>();

  return {
    ...desktop,
    input,
    workspacePage: desktop.workspacePage ?? (backend.getNavigationQueryPage
      ? async selector => {
        const result = await backend.getNavigationQueryPage!({
          protocol: 2,
          consumer: selector.consumer,
          query: selector.query,
          ...(selector.backend && { backend: selector.backend }),
          ...(selector.readReason && { readReason: selector.readReason }),
          ...(selector.pageSize && { pageSize: selector.pageSize }),
          ...(selector.cursor && { cursor: selector.cursor }),
          ...(selector.completeBaselineRevision && { completeBaselineRevision: selector.completeBaselineRevision }),
        } as unknown as Parameters<NonNullable<FederationBackendOperations["getNavigationQueryPage"]>>[0]);
        const limit = selector.pageSize ?? 100;
        const threads = (result.entries ?? []).slice(0, limit).map(entry => projectWorkspaceFullRow(entry.row, {
          orderKey: entry.orderKey,
          siblingOrder: entry.siblingOrder,
          attentionRank: entry.attentionRank,
          ...(entry.placement.kind === "child"
            ? { parent: entry.placement.parent }
            : { directoryAncestors: (entry.placement.directoryAncestors ?? []).map(a => typeof a === "string" ? a : a.threadId) }),
        }));
        const remaining = Math.max(0, limit - threads.length);
        const directories = (result.directories ?? []).slice(0, remaining).map(dir => omitUndefinedFields({
          key: dir.key,
          label: dir.label,
          path: dir.path,
          kind: dir.kind,
          git: dir.gitStatus && dir.path ? projectWorkspaceGitSummary(dir.gitStatus, {
            dirId: dir.key, path: dir.path, gitFlags: 0,
            gitRev: wireRevision(Buffer.from(JSON.stringify(dir.gitStatus))).subarray(0, 16),
          }) : undefined,
          threadCount: dir.threadFilterMatchCount,
          threadFilterMatchCount: dir.threadFilterMatchCount,
          pinnedRank: dir.pinnedRank,
        }));
        const raw = result as unknown as {
          modelGroups?: QueryResult<"navigation.workspace">["modelGroups"];
          rangeUnchanged?: QueryResult<"navigation.workspace">["rangeUnchanged"];
          rangeStart?: number;
        };
        const modelGroups = selector.query.kind === "model-inventory" && raw.modelGroups
          ? raw.modelGroups.slice(0, Math.max(0, limit - threads.length - directories.length))
          : undefined;
        return omitUndefinedFields({
          revision: result.generation,
          ownerEpoch: result.ownerEpoch,
          nextCursor: result.nextCursor,
          unchanged: result.unchanged,
          metadata: result.counts && result.coverage ? omitUndefinedFields({
            counts: result.counts,
            coverage: result.coverage,
            collectionSize: result.collectionSize,
            attentionReactionFacets: result.attentionReactionFacets,
            lensReactionFacets: result.lensReactionFacets,
          }) : undefined,
          threads,
          directories,
          modelGroups,
          rangeUnchanged: raw.rangeUnchanged,
          rangeStart: raw.rangeStart,
        }) as unknown as QueryResult<"navigation.workspace">;
      } : undefined),
    launchpadConfig: desktop.launchpadConfig ?? (backend.getNavigationLaunchpadConfig
      ? async selector => {
        const result = await backend.getNavigationLaunchpadConfig!({
          protocol: 2,
          ...(selector.directoryKey && { directoryKey: selector.directoryKey }),
          ...(selector.knownRevision && { knownRevision: selector.knownRevision }),
        });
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
    searchMetadata: desktop.searchMetadata ?? (backend.searchFederatedThreads
      ? async selector => {
        const result = await backend.searchFederatedThreads!({
          query: selector.query,
          limit: selector.limit,
          ...(selector.backend && { backend: selector.backend }),
          ...(selector.includeArchived !== undefined && { includeArchived: selector.includeArchived }),
          ...(selector.projectKeys && { projectKeys: selector.projectKeys }),
        } as unknown as Parameters<NonNullable<FederationBackendOperations["searchFederatedThreads"]>>[0]);
        const filtered = (result.threads ?? []).filter(t => !selector.backend || selector.backend === "all" || t.source === selector.backend);
        const sliced = filtered.slice(0, selector.limit);
        return {
          threads: sliced.map(t => projectWorkspaceFullRow(t as unknown as import("@pwragent/shared/contracts/navigation").NavigationThreadSummary)),
          totalCount: Math.max(sliced.length, (result as { totalCount?: number }).totalCount ?? filtered.length),
          truncated: Boolean((result as { truncated?: boolean }).truncated || filtered.length > sliced.length),
        } as unknown as QueryResult<"search.metadata">;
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
      async reload() {
        await requireFn(backend.reloadCodexMcpConfig)({ backend: "codex", threadId: "owner" });
        return true;
      },
    },
    workspace: bindWorkspacePorts(desktop),
    placement: bindPlacementPorts(desktop),
    turns: bindTurnPorts(desktop),
    git,
    streams: {
      async open(serviceId, req) {
        const key = `${serviceId}:${req.streamId}`;
        activeStreams.set(key, { lease: req.lease, port: req.port, expiresAtMs: req.expiresAtMs });
        return req;
      },
      async close(serviceId, req) {
        return activeStreams.delete(`${serviceId}:${req.streamId}`) || true;
      },
    },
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
      async reply({ backend: b, threadId, text }) {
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
      async seen({ requestId }) {
        desktop.questions.markSeen({ keys: [requestId] });
        return true;
      },
      async dismiss({ requestId }) {
        const result = await desktop.notices({ action: "dismiss", id: requestId });
        return result.ok;
      },
      async manage({ requestId, enabled }) {
        const result = await desktop.notices(enabled ? { action: "snapshot" } : { action: "cancel", id: requestId });
        return result.ok;
      },
    },
    handoff: {
      async prepare(req) {
        return omitUndefinedFields(await handoff(req.automatedInitiator).prepare(req));
      },
      async import(req, caller) {
        return omitUndefinedFields(await handoff(req.automatedInitiator).receive(caller.authenticatedOrigin, req));
      },
      async send({ threadId, backend: b, ...req }) {
        return omitUndefinedFields(await handoff(req.automatedInitiator).send({
          ...req, sourceBackend: b, sourceThreadId: threadId,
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
      upload,
    },
    factory: bindFactoryPorts(desktop, git),
    research: bindResearchPorts(desktop),
    checkout: bindCheckoutPorts(desktop, owner),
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
          shutdown: (req, caller) => desktop.outpostHost!.shutdown!(req, caller.authenticatedOrigin),
        }),
      },
    }),
  };
}

export { boundedBody, operatorText, policyState };
