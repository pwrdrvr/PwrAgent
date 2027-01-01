import type { DetailContext, DetailOptions, OwnerNavigationService } from "@pwragent/owner-core/owner-capabilities";
import { admittedDetails, admittedQueues } from "./detail-admission";
import { readCodexEnvironmentActionRuns } from "@pwragent/shared/codex-environment-action-runs";
import { findPrimaryThreadLinkedDirectory } from "@pwragent/shared/navigation-state";
import { createHash } from "node:crypto";
import type { AppServerBackendKind, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadPendingWakesList } from "@pwragent/shared/contracts/thread-pending-wakes";
import type {
  NavigationIdentity,
  NavigationQueueProjection,
  NavigationQueueProjectionRequest,
  NavigationLaunchpadConfiguration,
  NavigationLaunchpadConfigRequest,
  NavigationLaunchpadConfigResponse,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  NavigationWorkspaceDirectory,
  ThreadQueuedTurnSummary,
  ThreadActiveSubAgent,
  ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import {
  isThreadSubAgentVisibleInPanel,
  projectActiveThreadSubAgents,
} from "@pwragent/shared/subagent-visibility";
import {
  NAVIGATION_DETAIL_COLLECTION_NAMES,
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  NAVIGATION_QUERY_PROTOCOL_VERSION,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopBackendRegistry } from "./backend-registry";
import { getDesktopBackendRegistry } from "./backend-registry";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { getOwnerHostServices } from "../owner-host";
import { buildMessagingBindingsByThreadKey } from "../messaging/messaging-bindings-snapshot";
import { listCodexEnvironmentOptions } from "./codex-environment-config";
import { NavigationQueryError } from "./navigation-query-store";
import { redactLaunchpadAgentDraft } from "@pwragent/shared/contracts/navigation";
import { describeHibernatedThreadWorkspace, detectMissingThreadWorkspace, primaryThreadWorktree } from "./missing-thread-workspace";
import { normalizeWorktreePathForComparison, resolveThreadWorkspaceCwd } from "./linked-directory-identity";
import { readMergedSubAgentPage } from "./thread-display";
import { listingDiagnostics } from "../diagnostics/listing-diagnostics";
import { resolvePrimaryThreadRepoKey } from "../pr-status/primary-thread-repository";
import { PR_METADATA_PRIORITY, type PrMetadataDemand } from "../pr-status/pr-metadata-process";
import { boundThreadPendingWakes } from "./thread-pending-wakes";
import { resolveScratchProjectsRoots } from "./scratch-projects";
import { readNavigationStackLayers } from "./navigation-query-source";

/** The most records one selected-collection page holds, before the byte budget. */
const SELECTED_COLLECTION_PAGE_RECORDS = 100;
const ACTIVE_SUB_AGENT_PREVIEW_ROWS = 32;
const ACTIVE_SUB_AGENT_PREVIEW_BYTES = 32 * 1024;
const ACTIVE_SUB_AGENT_TASK_PREVIEW_CHARS = 512;
const REVISION_PLACEHOLDER = "0".repeat(43);
const ACTIVE_SUB_AGENT_INCOMPLETE_FLAG_BYTES = Buffer.byteLength(
  ",\"activeSubAgentsIncomplete\":true,\"activeSubAgentsMoreInPanel\":true",
  "utf8",
);
const PENDING_WAKES_INCOMPLETE_FLAG_BYTES = Buffer.byteLength(",\"pendingWakesIncomplete\":true", "utf8");
const WORKSPACE_DIRECTORIES_INCOMPLETE_FLAG_BYTES = Buffer.byteLength(",\"workspaceDirectoriesIncomplete\":true", "utf8");

/** Primary directory (plus exact `projectKey` match and `linkedDirectories[0]` when distinct) for O(1) detail refreshes. */
export function selectPrimaryWorkspaceDirectories(
  thread: Pick<AppServerThreadSummary, "linkedDirectories" | "projectKey">,
): AppServerThreadSummary["linkedDirectories"] {
  const directories = thread.linkedDirectories;
  if (directories.length <= 1) return directories;
  const selected: AppServerThreadSummary["linkedDirectories"] = [];
  const add = (directory: AppServerThreadSummary["linkedDirectories"][number] | undefined): void => {
    if (directory && !selected.includes(directory)) selected.push(directory);
  };
  add(findPrimaryThreadLinkedDirectory(directories, thread.projectKey));
  add(directories.find((directory) => (directory.worktreePath ?? directory.path) === thread.projectKey));
  add(directories[0]);
  return selected;
}

/** Put the thread's primary workspace(s) first so inline and page-1 reads prioritize them. */
export function orderWorkspaceDirectories(
  thread: Pick<AppServerThreadSummary, "linkedDirectories" | "projectKey">,
): AppServerThreadSummary["linkedDirectories"] {
  const directories = thread.linkedDirectories;
  if (directories.length <= 1) return directories;
  const primary = selectPrimaryWorkspaceDirectories(thread);
  if (primary.length === 1 && primary[0] === directories[0]) return directories;
  const primarySet = new Set(primary);
  return [...primary, ...directories.filter((directory) => !primarySet.has(directory))];
}

/**
 * Probe linked workspace directories with bounded concurrency (4), stopping
 * new probes once the contiguous prefix already exceeds `maxBytes`.
 */
async function probeWorkspaceDirectoriesBounded(
  directories: AppServerThreadSummary["linkedDirectories"],
  maxBytes: number,
  readStatus: (directoryPath: string) => Promise<NavigationWorkspaceDirectory["gitStatus"]>,
): Promise<NavigationWorkspaceDirectory[]> {
  if (directories.length === 0) return [];
  const results = new Array<NavigationWorkspaceDirectory | undefined>(directories.length);
  const entryBytes = new Array<number>(directories.length);
  let nextIndex = 0;
  let contiguousEnd = 0;
  let contiguousBytes = 0;
  let completedBytes = 0;
  let stopProbing = false;
  let firstError: { index: number; error: unknown } | undefined;

  const advanceContiguous = (): void => {
    while (contiguousEnd < results.length && results[contiguousEnd] !== undefined) {
      contiguousBytes += entryBytes[contiguousEnd]!;
      contiguousEnd += 1;
      if (contiguousBytes > maxBytes) {
        stopProbing = true;
      }
    }
  };

  const worker = async (): Promise<void> => {
    while (!stopProbing) {
      const index = nextIndex;
      if (index >= directories.length) return;
      nextIndex += 1;
      const directory = directories[index]!;
      try {
        const gitStatus = directory.path ? await readStatus(directory.path) : undefined;
        const entry: NavigationWorkspaceDirectory = {
          key: directory.id,
          label: directory.label,
          path: directory.path,
          gitStatus,
        };
        const bytes = responseBytes(entry) + (index > 0 ? 1 : 0);
        results[index] = entry;
        entryBytes[index] = bytes;
        // Every completed index is strictly below `nextIndex`, so once their
        // cumulative bytes exceed `maxBytes`, no contiguous prefix reaching
        // `nextIndex` can fit even if earlier probes are still pending.
        completedBytes += bytes;
        if (completedBytes > maxBytes) {
          stopProbing = true;
        }
        advanceContiguous();
      } catch (error) {
        if (!firstError || index < firstError.index) {
          firstError = { index, error };
        }
        stopProbing = true;
        return;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(4, directories.length) }, () => worker()),
  );
  if (firstError && (contiguousEnd <= firstError.index && contiguousBytes <= maxBytes)) {
    throw firstError.error;
  }
  return results.slice(0, contiguousEnd) as NavigationWorkspaceDirectory[];
}

function revision(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("base64url");
}

function unresolvedDetail(
  request: NavigationSelectedDetailRequest,
  readiness: NavigationSelectedDetailResponse["readiness"] = "ready",
): NavigationSelectedDetailResponse {
  return {
    protocol: NAVIGATION_QUERY_PROTOCOL_VERSION, ref: request.ref, lookup: request.lookup,
    revision: revision({ identity: "unresolved", ref: request.ref, readiness, lookup: request.lookup }),
    readiness, identity: "unresolved",
  };
}

function responseBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function isFailedSubAgent(agent: ThreadActiveSubAgent): boolean {
  return agent.status === "failed" || agent.status === "failure";
}

function compareComposerSubAgents(left: ThreadSubAgentSummary, right: ThreadSubAgentSummary): number {
  const leftFailed = isFailedSubAgent(left);
  const rightFailed = isFailedSubAgent(right);
  return leftFailed && rightFailed
    ? (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt)
    : Number(leftFailed) - Number(rightFailed);
}

/** The remaining JSON string content bytes, after accounting for its quotes. */
function fitSubAgentTask(task: string, maxBytes: number): string {
  const ellipsis = "…";
  let remaining = maxBytes - (responseBytes(ellipsis) - 2);
  if (remaining < 0) return "";
  let prefix = "";
  for (const character of task) {
    remaining -= responseBytes(character) - 2;
    if (remaining < 0) break;
    prefix += character;
  }
  return `${prefix}${ellipsis}`;
}

/** Keep stop controls for live work ahead of the newest failed work. */
function boundActiveSubAgents(cards: readonly ThreadSubAgentSummary[], maxBytes: number): {
  rows: ThreadActiveSubAgent[];
  addedBytes: number;
  incomplete: boolean;
  moreInPanel: boolean;
} {
  const projected = projectActiveThreadSubAgents(cards.toSorted(compareComposerSubAgents));
  const admitted: Array<{ preview: ThreadActiveSubAgent; displayTitle?: string }> = [];
  let addedBytes = 0;
  let omittedLive = false;
  for (const { displayTitle, ...row } of projected) {
    const failed = isFailedSubAgent(row);
    if (admitted.length >= ACTIVE_SUB_AGENT_PREVIEW_ROWS || (failed && omittedLive)) break;
    const task = row.task.length > ACTIVE_SUB_AGENT_TASK_PREVIEW_CHARS
      ? `${row.task.slice(0, ACTIVE_SUB_AGENT_TASK_PREVIEW_CHARS - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`
      : row.task;
    const preview = { ...row, task };
    const separatorBytes = Number(admitted.length > 0);
    const available = maxBytes - addedBytes - separatorBytes;
    let size = responseBytes(preview);
    if (size > available) {
      if (failed) continue;
      const withoutTask = responseBytes({ ...preview, task: "" });
      if (withoutTask > available) {
        omittedLive = true;
        continue;
      }
      preview.task = fitSubAgentTask(task, available - withoutTask);
      size = responseBytes(preview);
    }
    admitted.push({ preview, displayTitle });
    addedBytes += size + separatorBytes;
  }
  // Spend only the remaining budget on display titles. A title on one row
  // must never displace another row's action or take bytes from its task.
  const rows = admitted.map(({ preview, displayTitle }) => {
    if (!displayTitle) return preview;
    const extraBytes = responseBytes({ displayTitle }) - 1; // Drop two braces, add a comma.
    if (addedBytes + extraBytes > maxBytes) return preview;
    addedBytes += extraBytes;
    return { ...preview, displayTitle };
  });
  const incomplete = rows.length < projected.length;
  if (!incomplete) return { rows, addedBytes, incomplete, moreInPanel: false };
  const shownIds = new Set(rows.map((row) => row.monitorId));
  const omittedIds = new Set(projected.filter((row) => !shownIds.has(row.monitorId)).map((row) => row.monitorId));
  const now = Date.now();
  const moreInPanel = cards.some((card) => omittedIds.has(card.monitorId) && isThreadSubAgentVisibleInPanel(card, now));
  return { rows, addedBytes, incomplete, moreInPanel };
}

type QueueMode = Pick<NavigationQueueProjection, "queuedExecutionMode" | "queuedNativeMode">;
type QueueSnapshot = {
  generation?: symbol;
  revision: string;
  rows: { entry: ThreadQueuedTurnSummary; bytes: number }[];
  mode: QueueMode;
  bytes: number;
};

const queueBudget = 8 * 1024 * 1024;

function queueSnapshot(ref: NavigationIdentity, entries: Iterable<ThreadQueuedTurnSummary>, mode: QueueMode,
  generation?: symbol, signal?: AbortSignal): QueueSnapshot {
  const hash = createHash("sha256").update(JSON.stringify([ref.backend, ref.threadId]));
  const rows: QueueSnapshot["rows"] = [];
  let bytes = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    const encoded = JSON.stringify(entry);
    const size = Buffer.byteLength(encoded);
    bytes += size;
    if (bytes > queueBudget) {
      throw new NavigationQueryError("navigation_busy", "Queue projection exceeds its 8 MiB admission budget.");
    }
    hash.update(encoded).update("\n");
    rows.push({ entry, bytes: size });
  }
  return { generation, rows, mode, bytes, revision: hash.update(JSON.stringify(mode)).digest("base64url") };
}

type QueueCursor = {
  offset: number;
  revision: string;
};

function encodeQueueCursor(cursor: QueueCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeQueueCursor(value: string): QueueCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as Partial<QueueCursor>;
    if (
      typeof parsed.offset !== "number"
      || !Number.isSafeInteger(parsed.offset)
      || parsed.offset < 0
      || typeof parsed.revision !== "string"
    ) {
      throw new Error("invalid cursor fields");
    }
    return parsed as QueueCursor;
  } catch {
    throw new NavigationQueryError(
      "navigation_invalid_request",
      "Queue projection cursor is malformed.",
    );
  }
}

/** The registry members detail reads use. Narrowed so a stand-in typed
 * against it fails typecheck when the service starts calling another one. */
export type NavigationDetailRegistry = Pick<
  DesktopBackendRegistry,
  | "canonicalizeNavigationThreadPullRequests"
  | "getCachedThreadSummary"
  | "getThreadInfo"
  | "getQueuedExecutionModeForThread"
  | "hydrateThreadGitWorkingStates"
  | "isIncompleteThreadList"
  | "iterateQueuedTurnSummaries"
  | "listThreads"
  | "listLiveTokenMiserSubAgents"
  | "mergeLiveTokenMiserSubAgents"
  | "projectOutpostLaunchpadSettings"
  | "readCheckoutHibernation"
  | "readLiveSubAgentRevisionSource"
  | "readNavigationThreadLink"
  | "readSelectedWorkspaceGitStatus"
  | "resolveThread"
> & Partial<Pick<DesktopBackendRegistry, "getScheduledReturn" | "findUnrecordedWorktreeCheckpoint" | "resolveNativeSubAgentsForThread" | "queueGeneration">>;

type ActionHistorySnapshot = {
  version: string;
  values: ReturnType<typeof readCodexEnvironmentActionRuns>;
  revision: string;
  bytes: number;
};

const ACTION_HISTORY_CACHE_BYTES = 8 * 1024 * 1024;
const ACTION_HISTORY_CACHE_THREADS = 32;

type SelectedDetailOptions = DetailOptions & {
  /** The projection codec owns final admission for this read. */
  codecBudget?: boolean;
};

export class NavigationDetailService {
  private readonly actionHistories = new WeakMap<ReturnType<typeof getDesktopOverlayStore>, Map<string, ActionHistorySnapshot>>();

  constructor(
    private readonly registry: NavigationDetailRegistry = getDesktopBackendRegistry(),
    private readonly readStackLayers = readNavigationStackLayers,
  ) {}

  private async readActionHistory(ref: NavigationIdentity, summary: Pick<AppServerThreadSummary, "source" | "id" | "codexEnvironmentRuntime">) {
    const store = getDesktopOverlayStore();
    const version = store.readEnvironmentActionRunsVersion(ref);
    const key = JSON.stringify(ref);
    const histories = this.actionHistories.get(store) ?? new Map<string, ActionHistorySnapshot>();
    this.actionHistories.set(store, histories);
    const cached = histories.get(key);
    if (cached && cached.version === version) {
      histories.delete(key);
      histories.set(key, cached);
      return cached;
    }
    const overlay = await store.getThreadOverlayState({ backend: summary.source, threadId: summary.id });
    const runtime = overlay?.codexEnvironmentRuntime;
    const values = readCodexEnvironmentActionRuns(runtime ?? summary.codexEnvironmentRuntime);
    const serialized = JSON.stringify({ ref, name: "environmentActionRuns", values });
    const result = { values, revision: createHash("sha256").update(serialized).digest("base64url") };
    // Provider fallback has independent freshness. Transactions have no reusable stamp.
    const bytes = Buffer.byteLength(serialized);
    if (runtime && version !== undefined && bytes <= ACTION_HISTORY_CACHE_BYTES) {
      histories.delete(key);
      let total = bytes;
      for (const entry of histories.values()) total += entry.bytes;
      for (const [oldKey, entry] of histories) {
        if (total <= ACTION_HISTORY_CACHE_BYTES && histories.size < ACTION_HISTORY_CACHE_THREADS) break;
        histories.delete(oldKey);
        total -= entry.bytes;
      }
      histories.set(key, { version, bytes, ...result });
    }
    return result;
  }

  async readLaunchpadConfig(
    request: NavigationLaunchpadConfigRequest,
    options?: { includeLocalAgentDraft?: boolean },
  ): Promise<NavigationLaunchpadConfigResponse> {
    if (request.protocol !== NAVIGATION_QUERY_PROTOCOL_VERSION
      || (request.directoryKey !== undefined
        && (typeof request.directoryKey !== "string" || request.directoryKey.length > 16_384))) {
      throw new NavigationQueryError("navigation_invalid_request", "Invalid launchpad configuration request.");
    }
    const store = getDesktopOverlayStore();
    const [storedDefaults, rawLaunchpad] = await Promise.all([
      store.getLaunchpadDefaults(),
      request.directoryKey ? store.getDirectoryLaunchpad({ directoryKey: request.directoryKey }) : undefined,
    ]);
    const useProxyModels = getOwnerHostServices().runtimePolicy?.codexOpenAiProviderEnabled === false;
    const defaults = useProxyModels ? this.registry.projectOutpostLaunchpadSettings(storedDefaults) : storedDefaults;
    const projectedLaunchpad = useProxyModels && rawLaunchpad ? this.registry.projectOutpostLaunchpadSettings(rawLaunchpad) : rawLaunchpad;
    const storedLaunchpad = projectedLaunchpad && !options?.includeLocalAgentDraft
      ? redactLaunchpadAgentDraft(projectedLaunchpad) : projectedLaunchpad;
    const inspectPath = storedLaunchpad?.federationTarget?.scope === "remote" ? undefined : storedLaunchpad?.directoryPath;
    const [environmentOptions, gitSample] = inspectPath ? await Promise.all([
      listCodexEnvironmentOptions(inspectPath),
      this.registry.readSelectedWorkspaceGitStatus(inspectPath).then((status) => ({ status, fetchedAt: Date.now() })),
    ]) : [undefined, undefined];
    const directoryGitStatus = gitSample?.status;
    const launchpad: NavigationLaunchpadConfiguration | undefined = storedLaunchpad ? {
      backend: storedLaunchpad.backend,
      codexModelProviderId: storedLaunchpad.codexModelProviderId,
      codexSkillProfileId: storedLaunchpad.codexSkillProfileId,
      executionMode: storedLaunchpad.executionMode,
      workMode: storedLaunchpad.workMode,
      model: storedLaunchpad.model,
      reasoningEffort: storedLaunchpad.reasoningEffort,
      serviceTier: storedLaunchpad.serviceTier,
      fastMode: storedLaunchpad.fastMode,
      cyberAccessProgram: storedLaunchpad.cyberAccessProgram,
      acpRuntime: storedLaunchpad.acpRuntime,
      providerSettings: storedLaunchpad.providerSettings,
      directoryKey: storedLaunchpad.directoryKey,
      directoryKind: storedLaunchpad.directoryKind,
      directoryLabel: storedLaunchpad.directoryLabel,
      directoryPath: storedLaunchpad.directoryPath,
      agent: storedLaunchpad.agent,
      agentPresetId: storedLaunchpad.agentPresetId,
      agentDraftMcpSelection: storedLaunchpad.agentDraftMcpSelection,
      mcpConnectionIds: storedLaunchpad.mcpConnectionIds,
      draftEditId: options?.includeLocalAgentDraft ? storedLaunchpad.draftEditId : undefined,
      registeredAt: storedLaunchpad.registeredAt,
      settingsTouchedAt: storedLaunchpad.settingsTouchedAt,
      messagingToolUpdateMode: storedLaunchpad.messagingToolUpdateMode,
      prAutoDispatchEnabled: storedLaunchpad.prAutoDispatchEnabled,
      tokenMiserEnabled: storedLaunchpad.tokenMiserEnabled,
      branchName: storedLaunchpad.branchName,
      federationTarget: storedLaunchpad.federationTarget,
      parentThreadId: storedLaunchpad.parentThreadId,
      parentThreadBackend: storedLaunchpad.parentThreadBackend,
      parentThreadInstanceId: storedLaunchpad.parentThreadInstanceId,
      parentThreadTitle: storedLaunchpad.parentThreadTitle,
      sourceThreadId: storedLaunchpad.sourceThreadId,
      codexEnvironmentOptions: environmentOptions,
      codexEnvironmentId: storedLaunchpad.codexEnvironmentId,
      codexEnvironmentExecutionTarget: storedLaunchpad.codexEnvironmentExecutionTarget,
      codexEnvironmentActionId: storedLaunchpad.codexEnvironmentActionId,
      createdAt: storedLaunchpad.createdAt,
      updatedAt: storedLaunchpad.updatedAt,
    } : undefined;
    const payload = { defaults, directoryKey: request.directoryKey, launchpad, directoryGitStatus };
    const configRevision = revision(payload);
    const response: NavigationLaunchpadConfigResponse = {
      protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
      revision: configRevision,
      ...(request.knownRevision === configRevision ? { unchanged: true, directoryKey: request.directoryKey } : payload),
      // Observation time orders reads without changing the content revision.
      ...(request.knownRevision !== configRevision && gitSample?.status ? { gitStatusFetchedAt: gitSample.fetchedAt } : {}),
    };
    if (responseBytes(response) > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
      throw new NavigationQueryError("navigation_item_too_large", "Selected launchpad configuration exceeds the bounded detail budget.");
    }
    return response;
  }

  async readSelectedDetail(
    request: NavigationSelectedDetailRequest,
    options: SelectedDetailOptions = {},
  ): Promise<NavigationSelectedDetailResponse> {
    const response = await listingDiagnostics.trace("workflow", { query: "selected-detail" }, () => this.readSelectedDetailData(request, options));
    // Bounded pages, link facts and complete configurations have already
    // paid their JSON charge. Leave acknowledgments and misses to the pool.
    if (!options.codecBudget && (response.thread || response.collectionPage)) admittedDetails.set(response, {});
    return response;
  }

  private async readThreadLinkDetail(request: NavigationSelectedDetailRequest, codecBudget?: boolean): Promise<NavigationSelectedDetailResponse> {
    const match = await this.registry.readNavigationThreadLink(request.ref).catch(() => null);
    if (!match) return unresolvedDetail(request, match === null ? "failed" : "ready");
    const { id, source, title, titleSource, createdAt, updatedAt, threadStatus, gitBranch, executionMode, model, reasoningEffort } = match.thread;
    const thread = { id, source, title, titleSource, createdAt, updatedAt, threadStatus, gitBranch, executionMode,
      model, reasoningEffort, linkedDirectories: [], inbox: { inInbox: false } };
    const identity = match.archived ? "archived" : "present";
    const response: NavigationSelectedDetailResponse = {
      protocol: NAVIGATION_QUERY_PROTOCOL_VERSION, ref: request.ref, lookup: request.lookup,
      revision: revision({ identity, thread }), readiness: "ready", identity, thread,
    };
    if (!codecBudget && responseBytes(response) > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
      throw new NavigationQueryError("navigation_item_too_large", "Thread link facts exceed the bounded detail budget.");
    }
    return response;
  }

  private async readSelectedDetailData(
    request: NavigationSelectedDetailRequest,
    options: SelectedDetailOptions,
  ): Promise<NavigationSelectedDetailResponse> {
    if (request.protocol !== NAVIGATION_QUERY_PROTOCOL_VERSION) {
      throw new NavigationQueryError(
        "navigation_invalid_request",
        `Navigation query protocol ${NAVIGATION_QUERY_PROTOCOL_VERSION} is required.`,
      );
    }
    if (request.workspaceDirectoryScope !== undefined
      && request.workspaceDirectoryScope !== "primary"
      && request.workspaceDirectoryScope !== "all") {
      throw new NavigationQueryError(
        "navigation_invalid_request",
        "Invalid selected-detail workspace directory scope.",
      );
    }
    if (request.lookup === "thread-link") return await this.readThreadLinkDetail(request, options.codecBudget);
    let summary = this.registry.getCachedThreadSummary({
      backend: request.ref.backend,
      threadId: request.ref.threadId,
    }) ?? await this.registry.resolveThread({
      backend: request.ref.backend,
      threadId: request.ref.threadId,
    });
    // An explicit link can name an archived thread that active navigation
    // has never loaded. Keep this fallback on the read-only detail path:
    // resolveThread also admits message destinations and must stay active-only.
    if (!summary) {
      const archived = await this.registry.listThreads({
        backend: request.ref.backend, archived: true, enrichDirectories: false,
        callerReason: "thread-id-lookup",
      });
      summary = archived.find((thread) => thread.id === request.ref.threadId);
      if (!summary && this.registry.isIncompleteThreadList(archived)) return unresolvedDetail(request, "failed");
    }
    if (!summary) return unresolvedDetail(request);
    // Membership comes from the owner's archive observations, not archivedAt:
    // Codex can omit that timestamp or retain one after an unarchive. Keep the
    // history available without authorizing the archived thread's composer.
    const identity = this.registry.getThreadInfo(request.ref)?.archived === true ? "archived" : "present";
    const prDemand: PrMetadataDemand = { priority: () => PR_METADATA_PRIORITY.selected, signal: options.signal };
    if (request.collection) {
      const name = request.collection.name;
      if (name !== "prs" && name !== "stackLayers" && name !== "environmentActionRuns"
        && name !== "workspaceDirectories" && !NAVIGATION_DETAIL_COLLECTION_NAMES.includes(name)) {
        throw new NavigationQueryError("navigation_invalid_request", "Unknown selected-detail collection.");
      }
      const store = getDesktopOverlayStore();
      let all: unknown[] | undefined;
      let stackCollection: Awaited<ReturnType<typeof readNavigationStackLayers>> | undefined;
      let workspaceOrder: AppServerThreadSummary["linkedDirectories"] | undefined;
      let count: number;
      let manifestRevision: string;
      if (name === "subAgents") {
        // Cards live in their own table. The revision comes from its counter
        // plus the in-memory live state, so paging never hashes every card,
        // and each page reads only its own rows below.
        const manifest = await this.subAgentCollectionManifest(request.ref, summary);
        count = manifest.count;
        manifestRevision = manifest.revision;
      } else if (name === "stackLayers") {
        stackCollection = await this.readStackLayers(request.ref, options.signal);
        count = stackCollection.count;
        manifestRevision = stackCollection.revision;
      } else if (name === "environmentActionRuns") {
        const history = await this.readActionHistory(request.ref, summary);
        all = history.values;
        count = all.length;
        manifestRevision = history.revision;
      } else if (name === "workspaceDirectories") {
        const projected = await store.projectNavigationThreadDetail({
          thread: summary,
          workspaceRoots: resolveScratchProjectsRoots(),
        });
        workspaceOrder = orderWorkspaceDirectories(projected ?? summary);
        count = workspaceOrder.length;
        manifestRevision = revision({
          ref: request.ref,
          name,
          directories: workspaceOrder.map((directory) => ({
            id: directory.id,
            label: directory.label,
            path: directory.path,
          })),
        });
      } else {
        const overlay = await store.getThreadOverlayState({ backend: summary.source, threadId: summary.id });
        if (name === "prs") {
          // Membership comes from the owner's overlay. Resolve status from
          // the registry just as for a compact row or exact configuration.
          const [thread] = await this.registry.canonicalizeNavigationThreadPullRequests([
            { ...summary, inbox: { inInbox: false }, prs: overlay?.prs },
          ], prDemand);
          all = thread?.prs ?? [];
        } else if (name === "codexNativeSubAgents") {
          all = this.registry.resolveNativeSubAgentsForThread
            ? await this.registry.resolveNativeSubAgentsForThread(summary)
            : summary.codexNativeSubAgents ?? [];
        } else {
          all = overlay?.[name] ?? (name === "worktreeSnapshots" ? summary.worktreeSnapshots : undefined) ?? [];
        }
        count = all.length;
        manifestRevision = revision({ ref: request.ref, name, values: all });
      }
      const manifest = { name, revision: manifestRevision };
      const cursor = request.collection.cursor ? decodeQueueCursor(request.collection.cursor) : undefined;
      if (cursor && cursor.revision !== manifest.revision) {
        throw new NavigationQueryError("navigation_cursor_expired", "Selected collection changed while paging; restart this collection.");
      }
      const offset = cursor?.offset ?? 0;
      if (offset > count) throw new NavigationQueryError("navigation_invalid_request", "Selected collection cursor is outside its revision.");
      const limit = Math.min(SELECTED_COLLECTION_PAGE_RECORDS, count - offset);
      const values = stackCollection ? stackCollection.page(offset, limit)
        : workspaceOrder
          ? await probeWorkspaceDirectoriesBounded(
            workspaceOrder.slice(offset, offset + limit),
            NAVIGATION_QUERY_MAX_RESULT_BYTES,
            (directoryPath) => this.registry.readSelectedWorkspaceGitStatus(directoryPath),
          )
        : all ? all.slice(offset, offset + limit)
        : await this.readSubAgentCollectionPage(summary, { offset, limit, count });
      // A stored card that does not parse is counted but never read. A short
      // read is the collection's end, so a viewer is never left without one.
      // Workspace directory probes stop early at the byte ceiling rather than
      // at end-of-collection, so `count` remains the authoritative end there.
      const end = !workspaceOrder && values.length < limit ? offset + values.length : count;
      const response: NavigationSelectedDetailResponse = {
        protocol: 2, ref: request.ref, revision: manifest.revision, readiness: "ready", identity,
        collectionPage: { name: manifest.name, revision: manifest.revision,
          values: { [manifest.name]: [] }, complete: offset === end },
      };
      const envelopeBytes = responseBytes(response);
      if (!options.codecBudget && envelopeBytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
        throw new NavigationQueryError("navigation_item_too_large", "Selected collection exceeds the result budget.");
      }
      let valuesBytes = 0;
      let accepted = 0;
      for (let taken = 1; taken <= values.length; taken += 1) {
        const next = offset + taken;
        const complete = next === end;
        const nextCursor = next < end ? encodeQueueCursor({ offset: next, revision: manifest.revision }) : undefined;
        // Size each record in array context (including JSON's null fallback),
        // without reserializing the admitted prefix. Brackets are in the envelope.
        valuesBytes += responseBytes([values[taken - 1]]) - 2 + (taken > 1 ? 1 : 0);
        // Nonempty pages start with complete:false; true is one byte shorter.
        // A base64url cursor needs no escaping, but its offset changes its length.
        const candidateBytes = envelopeBytes + valuesBytes - (complete ? 1 : 0)
          + (nextCursor === undefined ? 0 : ",\"nextCursor\":\"\"".length + nextCursor.length);
        if (candidateBytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
          if (taken === 1 && options.codecBudget) {
            // One escaped record can fit the native codec. Let its encoder decide.
            accepted = 1;
            response.collectionPage!.complete = complete;
            response.collectionPage!.nextCursor = nextCursor;
            break;
          }
          if (taken === 1) throw new NavigationQueryError("navigation_item_too_large", "One selected collection record exceeds the result budget.");
          break;
        }
        accepted = taken;
        response.collectionPage!.complete = complete;
        response.collectionPage!.nextCursor = nextCursor;
      }
      if (accepted > 0) {
        response.collectionPage!.values = { [manifest.name]: values.slice(0, accepted) };
      }
      return response;
    }
    const messagingBindingsByThreadKey = await buildMessagingBindingsByThreadKey([
      summary,
    ]);
    const projected = await getDesktopOverlayStore().projectNavigationThreadDetail({
      thread: summary,
      messagingBindingsByThreadKey,
      queuedExecutionMode: this.registry.getQueuedExecutionModeForThread(request.ref),
      workspaceRoots: resolveScratchProjectsRoots(),
    });
    const canonical = projected
      ? await this.registry.canonicalizeNavigationThreadPullRequests([projected], prDemand) : [];
    const hydrated = (await this.registry.hydrateThreadGitWorkingStates(canonical, {
      probeMissing: request.probeWorkingStates === true,
    }))[0];
    // Queue payloads have an independent complete FIFO resource and readiness.
    // A selected configuration read must not enumerate or duplicate that FIFO.
    const thread = hydrated ? (({ queuedTurns: _queue, ...configuration }) => configuration)(hydrated) : undefined;
    if (!thread) {
      return {
        protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
        ref: request.ref,
        revision: revision({ identity: "unresolved", ref: request.ref }),
        readiness: "ready",
        identity: "unresolved",
      };
    }
    const allWorkspaceDirectories = request.includeWorkspaceConfiguration
      ? orderWorkspaceDirectories(thread)
      : [];
    const candidateWorkspaceDirectories = request.includeWorkspaceConfiguration
      ? (request.workspaceDirectoryScope === "primary"
        ? selectPrimaryWorkspaceDirectories(thread)
        : allWorkspaceDirectories.slice(0, SELECTED_COLLECTION_PAGE_RECORDS))
      : [];
    // Ancillary reads and directory probes overlap. Peer wake projection
    // reuses the active-watch read. SQLite wrappers still execute synchronously;
    // GitReadCache continues to own physical Git admission.
    const activePrWatchesRead = getDesktopOverlayStore().listActiveThreadPrStatusWatches({ backend: summary.source, threadId: summary.id });
    // A hibernated checkout is not missing until a restore of it has failed.
    const checkoutHibernation = this.registry.readCheckoutHibernation({ backend: summary.source, threadId: summary.id });
    const worktreePath = primaryThreadWorktree(thread)?.worktreePath
      ?? describeHibernatedThreadWorkspace(thread)?.worktreePath;
    const restoringPath = checkoutHibernation.progress?.worktreePath;
    const failedRestorePath = checkoutHibernation.restoreFailure?.worktreePath;
    // A retry takes precedence over the prior refusal for the same checkout.
    const restoringWorktree = worktreePath && restoringPath
      && normalizeWorktreePathForComparison(worktreePath) === normalizeWorktreePathForComparison(restoringPath);
    // A summary read for turn admission does not resolve environment choices.
    const environmentCwd = thread.codexEnvironmentOptions === undefined
      ? resolveThreadWorkspaceCwd(thread)
      : undefined;
    const [subAgentCollection, codexNativeSubAgents, workspaceMissing, activeCards, activePrWatches, pendingWakes, probedWorkspaceDirectories, primaryGitRepository, environmentOptions] = await Promise.all([
      this.subAgentCollectionManifest(request.ref, summary),
      this.registry.resolveNativeSubAgentsForThread
        ? this.registry.resolveNativeSubAgentsForThread(summary)
        : Promise.resolve(thread.codexNativeSubAgents ?? []),
      restoringWorktree ? undefined : detectMissingThreadWorkspace(thread, {
        readBranch: async (repositoryPath) =>
          (await this.registry.readSelectedWorkspaceGitStatus(repositoryPath))?.currentBranch,
        findCheckpoint: async (missing) => await this.registry.findUnrecordedWorktreeCheckpoint?.({ backend: summary.source, ...missing }),
        includeHibernated: Boolean(worktreePath && failedRestorePath
          && normalizeWorktreePathForComparison(worktreePath) === normalizeWorktreePathForComparison(failedRestorePath)),
      }),
      getDesktopOverlayStore().listActiveThreadSubAgents({ backend: summary.source, threadId: summary.id }),
      activePrWatchesRead,
      options.includePendingWakes
        ? activePrWatchesRead.then((watches) => readPendingWakesForDetail({ backend: summary.source, threadId: summary.id }, watches))
        : undefined,
      request.includeWorkspaceConfiguration
        ? probeWorkspaceDirectoriesBounded(
          candidateWorkspaceDirectories,
          NAVIGATION_QUERY_MAX_RESULT_BYTES,
          (directoryPath) => this.registry.readSelectedWorkspaceGitStatus(directoryPath),
        )
        : undefined,
      thread.primaryGitRepository ?? resolvePrimaryThreadRepoKey(thread, undefined, { demand: prDemand }),
      environmentCwd ? listCodexEnvironmentOptions(environmentCwd).catch(() => undefined) : undefined,
    ]);
    const collections: NonNullable<NavigationSelectedDetailResponse["collections"]> = NAVIGATION_DETAIL_COLLECTION_NAMES.map((name) => {
      if (name === "subAgents") return { name, ...subAgentCollection };
      const values = name === "codexNativeSubAgents" ? codexNativeSubAgents : thread[name] ?? [];
      return {
        name,
        count: values.length,
        revision: revision({ ref: request.ref, name, values }),
      };
    });
    // Checked on every detail read, never stored: one stat while the folder
    // exists. Viewers on other instances get the owner's answer.
    const workspaceHibernated = workspaceMissing ? undefined
      : checkoutHibernation.progress ?? describeHibernatedThreadWorkspace(thread, checkoutHibernation.restoring);
    const scheduledReturn = this.registry.getScheduledReturn?.(thread);
    const configuration = {
      ...thread,
      ...(scheduledReturn ? { scheduledReturn } : {}),
      ...(environmentOptions ? { codexEnvironmentOptions: environmentOptions } : {}),
      ...(primaryGitRepository ? { primaryGitRepository } : {}),
      ...(workspaceMissing ? { workspaceMissing } : {}),
      ...(workspaceHibernated ? { workspaceHibernated } : {}),
    };
    for (const name of NAVIGATION_DETAIL_COLLECTION_NAMES) delete configuration[name];
    const runtime = configuration.codexEnvironmentRuntime;
    if (runtime && !options.inlineEnvironmentActionRuns) {
      const runs = readCodexEnvironmentActionRuns(runtime);
      if (runs.some((run) => run.output !== undefined) || runtime.actionOutput !== undefined) {
        const name = "environmentActionRuns";
        collections.push({ name, count: runs.length, revision: revision({ ref: request.ref, name, values: runs }) });
        // Stop controls and failure notices need lifecycle metadata immediately.
        // Retained output uses the separately paged history, including for local IPC.
        const { actionOutput: _legacyOutput, ...metadata } = runtime;
        configuration.codexEnvironmentRuntime = {
          ...metadata, actionRuns: runs.map(({ output: _output, ...run }) => run),
        };
      }
    }
    // Live gate events and selected-detail refreshes must expose the same
    // helpers before persistence at turn end; active cards come from the
    // partial index, never from the thread's whole card history.
    const composerCards = this.registry.mergeLiveTokenMiserSubAgents(
      summary.id,
      activeCards,
      summary.source,
    );
    configuration.activeSubAgents = [];
    // The owner's watches, so a peer viewer reads the same list. Detail only:
    // it is projected per read and never stored with the navigation row.
    if (activePrWatches.length > 0) configuration.activePrWatches = activePrWatches;
    // Only peer viewers need this projection; local windows use the pending
    // wakes IPC channel. Keep its live activity out of local detail revisions.
    if (pendingWakes) {
      configuration.pendingWakes = [];
      if (pendingWakes.incomplete) configuration.pendingWakesIncomplete = true;
      if (pendingWakes.followUpsSuspended) configuration.pendingWakesFollowUpsSuspended = true;
      if (pendingWakes.monitorWakesSuspended) configuration.pendingWakesMonitorWakesSuspended = true;
    }
    const hasWorkspaceConfig = Boolean(request.includeWorkspaceConfiguration);
    const workspaceDirectories: NavigationWorkspaceDirectory[] | undefined = hasWorkspaceConfig ? [] : undefined;
    const emptyEnvelope: NavigationSelectedDetailResponse = {
      protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
      ref: request.ref,
      revision: REVISION_PLACEHOLDER,
      readiness: "ready",
      identity,
      thread: configuration,
      collections,
      ...(workspaceDirectories ? { workspaceDirectories } : {}),
    };
    // Account preview space only when a preview is being packed. The
    // selection codec owns final admission, including any redactions.
    let usedBytes = options.codecBudget && !composerCards.length && !pendingWakes?.wakes.length
      && !probedWorkspaceDirectories?.length ? 0 : responseBytes(emptyEnvelope);
    const previewFlagReserve = (composerCards.length ? ACTIVE_SUB_AGENT_INCOMPLETE_FLAG_BYTES : 0)
      + (pendingWakes?.wakes.length ? PENDING_WAKES_INCOMPLETE_FLAG_BYTES : 0);

    // 1. Prioritize the primary workspace directory first so branch switching
    //    stays ready on large multi-repo threads without letting pageable
    //    secondary directories starve live Stop controls or pending wakes.
    if (workspaceDirectories && probedWorkspaceDirectories && probedWorkspaceDirectories.length > 0) {
      const primary = probedWorkspaceDirectories[0]!;
      const primaryBytes = responseBytes(primary);
      const needsIncompleteFlag = allWorkspaceDirectories.length > 1 ? WORKSPACE_DIRECTORIES_INCOMPLETE_FLAG_BYTES : 0;
      if (usedBytes + primaryBytes + previewFlagReserve + needsIncompleteFlag <= NAVIGATION_QUERY_MAX_RESULT_BYTES) {
        workspaceDirectories.push(primary);
        usedBytes += primaryBytes;
      }
    }

    // 2. Allocate independent live previews (`activeSubAgents`, `pendingWakes`)
    //    from the exact remaining envelope bytes, reserving flag bytes upfront.
    if (composerCards.length || pendingWakes?.wakes.length) {
      const workspaceIncompleteReserve = workspaceDirectories && workspaceDirectories.length < allWorkspaceDirectories.length
        ? WORKSPACE_DIRECTORIES_INCOMPLETE_FLAG_BYTES
        : 0;
      const previewBytes = Math.max(
        0,
        NAVIGATION_QUERY_MAX_RESULT_BYTES - usedBytes - previewFlagReserve - workspaceIncompleteReserve,
      );
      // The empty envelope already includes the two brackets of each empty array.
      const active = boundActiveSubAgents(composerCards, Math.min(ACTIVE_SUB_AGENT_PREVIEW_BYTES - 2, previewBytes));
      configuration.activeSubAgents = active.rows;
      if (active.incomplete) configuration.activeSubAgentsIncomplete = true;
      if (active.moreInPanel) configuration.activeSubAgentsMoreInPanel = true;
      if (pendingWakes) {
        const wakes = boundThreadPendingWakes(pendingWakes, Math.min(64 * 1024, Math.max(0, previewBytes - active.addedBytes) + 2));
        configuration.pendingWakes = wakes.wakes;
        if (wakes.incomplete) configuration.pendingWakesIncomplete = true;
      }
      usedBytes = responseBytes({
        ...emptyEnvelope,
        thread: configuration,
        ...(workspaceDirectories ? { workspaceDirectories } : {}),
      });
    }

    // 3. Fill remaining inline workspaceDirectories in order up to the exact
    //    result budget. Omitted directories remain retrievable via the
    //    `workspaceDirectories` collection without loss.
    if (workspaceDirectories && probedWorkspaceDirectories && probedWorkspaceDirectories.length > workspaceDirectories.length) {
      for (let index = workspaceDirectories.length; index < probedWorkspaceDirectories.length; index += 1) {
        const entry = probedWorkspaceDirectories[index]!;
        const entryBytes = responseBytes(entry) + (workspaceDirectories.length > 0 ? 1 : 0);
        const completesAll = workspaceDirectories.length + 1 === allWorkspaceDirectories.length;
        const incompleteFlagBytes = completesAll ? 0 : WORKSPACE_DIRECTORIES_INCOMPLETE_FLAG_BYTES;
        if (usedBytes + entryBytes + incompleteFlagBytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
          break;
        }
        workspaceDirectories.push(entry);
        usedBytes += entryBytes;
      }
    }
    const workspaceDirectoriesIncomplete = workspaceDirectories && workspaceDirectories.length < allWorkspaceDirectories.length
      ? true as const
      : undefined;

    const detailRevision = revision({
      identity,
      thread: configuration,
      workspaceDirectories,
      ...(workspaceDirectoriesIncomplete ? { workspaceDirectoriesIncomplete } : {}),
    });
    if (request.knownRevision === detailRevision) {
      return {
        protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
        ref: request.ref,
        revision: detailRevision,
        readiness: "ready",
        identity,
        unchanged: true,
        collections,
      };
    }
    const response: NavigationSelectedDetailResponse = {
      protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
      ref: request.ref,
      revision: detailRevision,
      readiness: "ready",
      identity,
      thread: configuration,
      collections,
      ...(workspaceDirectories ? { workspaceDirectories } : {}),
      ...(workspaceDirectoriesIncomplete ? { workspaceDirectoriesIncomplete } : {}),
    };
    if (options.codecBudget) return response;
    const bytes = responseBytes(response);
    if (bytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
      throw new NavigationQueryError(
        "navigation_item_too_large",
        options.inlineEnvironmentActionRuns && (runtime?.actionOutput || runtime?.actionRuns?.some((run) => run.output))
          ? "Upgrade the viewer to load environment action output in pages. Inline thread detail exceeds the result budget."
          : `Selected thread detail exceeds the result budget (${bytes} bytes, limit ${NAVIGATION_QUERY_MAX_RESULT_BYTES} bytes).`,
      );
    }
    return response;
  }

  /**
   * One page of the merged card collection, newest `createdAt` first: only
   * the page's rows from the card table, with live gates merged in order and
   * live usage applied. `count` is the collection manifest's.
   */
  private async readSubAgentCollectionPage(
    summary: { id: string; source: AppServerBackendKind },
    page: { offset: number; limit: number; count: number },
  ): Promise<ThreadSubAgentSummary[]> {
    if (page.limit === 0) return [];
    const store = getDesktopOverlayStore();
    const thread = { backend: summary.source, threadId: summary.id };
    const live = summary.source === "codex" ? this.registry.listLiveTokenMiserSubAgents(summary.id) : [];
    const excludeMonitorIds = live.map((card) => card.monitorId);
    const cards = await readMergedSubAgentPage({
      offset: page.offset,
      limit: page.limit,
      storedCount: page.count - live.length,
      live,
      read: (offset, limit) => store.listThreadSubAgentPage({ ...thread, excludeMonitorIds, offset, limit }),
    });
    // Live usage lands on the page's own cards and never moves one.
    const merged = new Map(this.registry.mergeLiveTokenMiserSubAgents(summary.id, cards, summary.source)
      .map((card) => [card.monitorId, card]));
    return cards.map((card) => merged.get(card.monitorId) ?? card);
  }

  /** Count and revision of the merged card collection, without reading stored cards. */
  private async subAgentCollectionManifest(
    ref: NavigationSelectedDetailRequest["ref"],
    summary: { id: string; source: AppServerBackendKind },
  ): Promise<{ count: number; revision: string }> {
    const store = getDesktopOverlayStore();
    const thread = { backend: summary.source, threadId: summary.id };
    const stored = await store.readThreadSubAgentRevision(thread);
    // The order is part of the revision: a cursor issued while Codex
    // collections were ordered by `updatedAt` must not page this order.
    if (summary.source !== "codex") {
      const liveSource = this.registry.readLiveSubAgentRevisionSource(summary.id, summary.source);
      const hasLive = Array.isArray(liveSource) && liveSource.some((part) => Array.isArray(part) && part.length > 0);
      return {
        count: stored.count,
        revision: revision({
          ref,
          name: "subAgents",
          order: "created",
          stored,
          ...(hasLive ? { live: liveSource } : {}),
        }),
      };
    }
    // Live gates add to the count only when not yet persisted.
    const liveIds = this.registry.listLiveTokenMiserSubAgents(summary.id).map((card) => card.monitorId);
    const persisted = await store.getThreadSubAgents({ ...thread, monitorIds: liveIds });
    return {
      count: stored.count + liveIds.length - persisted.length,
      revision: revision({ ref, name: "subAgents", order: "created", stored,
        live: this.registry.readLiveSubAgentRevisionSource(summary.id) }),
    };
  }

  private readonly queuePages = new Map<string, QueueSnapshot>();
  private retainedQueueBytes = 0;

  private retainQueue(key: string, snapshot: QueueSnapshot) {
    this.retainedQueueBytes -= this.queuePages.get(key)?.bytes ?? 0;
    this.queuePages.delete(key);
    while (this.queuePages.size >= 64 || this.retainedQueueBytes + snapshot.bytes > queueBudget) {
      const [first, evicted] = this.queuePages.entries().next().value!;
      this.queuePages.delete(first);
      this.retainedQueueBytes -= evicted.bytes;
    }
    this.queuePages.set(key, snapshot);
    this.retainedQueueBytes += snapshot.bytes;
  }

  readQueueProjection(
    request: NavigationQueueProjectionRequest,
    access?: { service: OwnerNavigationService; context: DetailContext; connectionId?: number },
  ): NavigationQueueProjection {
    if (request.protocol !== NAVIGATION_QUERY_PROTOCOL_VERSION) {
      throw new NavigationQueryError(
        "navigation_invalid_request",
        `Navigation query protocol ${NAVIGATION_QUERY_PROTOCOL_VERSION} is required.`,
      );
    }
    const cursor = request.cursor ? decodeQueueCursor(request.cursor) : undefined;
    const requestedOffset = cursor?.offset ?? 0;
    const ref = { backend: request.ref.backend, threadId: request.ref.threadId };
    const grants = access?.service.authorizeDetail(access.context);
    const key = JSON.stringify([ref.backend, ref.threadId, access?.context.principal, access?.connectionId, grants?.git]);
    const generation = this.registry.queueGeneration?.(ref);
    const retained = cursor && generation !== undefined ? this.queuePages.get(key) : undefined;
    if (cursor && generation !== undefined && (!retained || retained.generation !== generation)) {
      throw new NavigationQueryError("navigation_cursor_expired", "Queue changed while paging or snapshot expired.");
    }
    const source = this.registry;
    const capture = (entries: Iterable<ThreadQueuedTurnSummary>, mode: QueueMode) =>
      queueSnapshot(ref, entries, mode, generation, access?.context.signal);
    const load = () => {
      if (access) return access.service.queue(access.context, ref, {
        entries: query => source.iterateQueuedTurnSummaries(query),
        mode: query => source.getQueuedExecutionModeForThread(query),
      }, capture);
      const mode = source.getQueuedExecutionModeForThread(ref);
      return capture(source.iterateQueuedTurnSummaries(ref), { queuedExecutionMode: mode?.mode, queuedNativeMode: mode?.nativeMode });
    };
    const snapshot = retained ?? load();
    const { rows, revision: queueRevision, mode } = snapshot;
    const entryCount = rows.length;
    if (!request.cursor && request.knownRevision === queueRevision) {
      const unchanged: NavigationQueueProjection = {
        protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
        ref,
        revision: queueRevision,
        readiness: "ready",
        complete: true,
        entries: [],
        unchanged: true,
      };
      const size = responseBytes(unchanged);
      if (size > NAVIGATION_QUERY_MAX_RESULT_BYTES) throw new NavigationQueryError("navigation_item_too_large", "Queue exceeds its result budget.");
      admittedQueues.set(unchanged, size);
      return unchanged;
    }
    // Preserve the content revision across sessions, but never continue
    // another authorized reader's observation.
    const cursorRevision = createHash("sha256").update(key).update(queueRevision).digest("base64url");
    if (cursor && cursor.revision !== cursorRevision) {
      throw new NavigationQueryError(
        "navigation_cursor_expired",
        "Queue changed while paging; restart from its current revision.",
      );
    }
    const offset = requestedOffset;
    if (offset > entryCount) {
      throw new NavigationQueryError(
        "navigation_invalid_request",
        "Queue projection cursor is outside its revision.",
      );
    }
    const response: NavigationQueueProjection = {
      protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
      ref,
      revision: queueRevision,
      readiness: "ready",
      complete: false,
      entries: [],
      ...mode,
    };
    const envelopeBytes = responseBytes(response);
    let entriesBytes = 0;
    let nextOffset = offset;
    let admitted = envelopeBytes - 1;
    for (let taken = 1; taken <= Math.min(100, entryCount - offset); taken += 1) {
      const item = rows[offset + taken - 1]!;
      const next = offset + taken;
      const complete = next >= entryCount;
      const nextCursor = complete ? undefined : encodeQueueCursor({ offset: next, revision: cursorRevision });
      entriesBytes += item.bytes + (taken > 1 ? 1 : 0);
      // Empty response starts with `"complete":false`; `true` is 1 byte shorter.
      const candidateBytes = envelopeBytes + entriesBytes - (complete ? 1 : 0)
        + (nextCursor === undefined ? 0 : ",\"nextCursor\":\"\"".length + nextCursor.length);
      if (candidateBytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
        if (taken === 1) {
          throw new NavigationQueryError(
            "navigation_item_too_large",
            "One queue entry exceeds the result budget.",
          );
        }
        break;
      }
      admitted = candidateBytes;
      response.entries.push(item.entry);
      nextOffset = next;
    }
    response.complete = nextOffset >= entryCount;
    if (!response.complete) {
      response.nextCursor = encodeQueueCursor({
        offset: nextOffset,
        revision: cursorRevision,
      });
      if (!retained && generation !== undefined) this.retainQueue(key, snapshot);
    }
    if (admitted > NAVIGATION_QUERY_MAX_RESULT_BYTES) throw new NavigationQueryError("navigation_item_too_large", "Queue exceeds its result budget.");
    admittedQueues.set(response, admitted);
    return response;
  }
}

type PendingWakesDetail = Omit<ThreadPendingWakesList, "ended">;

type PendingWakesProjector = (thread: {
  backend: AppServerBackendKind;
  threadId: string;
}, activePrWatches: readonly ThreadPullRequestWatchSummary[]) => Promise<PendingWakesDetail>;

let pendingWakesProjector: PendingWakesProjector | undefined;

/** Main's app-server service supplies the list; tests leave it unset. */
export function setNavigationDetailPendingWakesProjector(projector: PendingWakesProjector | undefined): void {
  pendingWakesProjector = projector;
}

/** A failed read leaves the field out rather than failing the detail. */
async function readPendingWakesForDetail(thread: {
  backend: AppServerBackendKind;
  threadId: string;
}, activePrWatches: readonly ThreadPullRequestWatchSummary[]): Promise<PendingWakesDetail | undefined> {
  if (!pendingWakesProjector) return undefined;
  try {
    return await pendingWakesProjector(thread, activePrWatches);
  } catch {
    return undefined;
  }
}

let desktopNavigationDetailService: NavigationDetailService | undefined;

export function getDesktopNavigationDetailService(): NavigationDetailService {
  desktopNavigationDetailService ??= new NavigationDetailService();
  return desktopNavigationDetailService;
}
