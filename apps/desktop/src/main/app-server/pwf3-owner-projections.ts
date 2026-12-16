import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { projectWorkspaceGitSummary } from "@pwragent/owner-core/pwf3-domain-projections";
import { encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { peerRow } from "@pwragent/federation/pwf3-navigation/directory";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3CollectionId as Id, WireErrorCode, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { type NavigationDirectorySummary, buildThreadIdentityKey, isNavigationThreadRunning, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { projectCollection, projectWorkspaceBranches, projectWorkspaceDirs } from "./pwf3-collection-service";

// The host binds these reads to the authenticated viewer before dispatch.
// A scope selects only within that inventory. It never supplies a path or peer.
export interface AuthorizedInventory {
  /** Return a new immutable observation when membership or any row changes. */
  index(signal: AbortSignal): Promise<NavigationQueryIndex>;
  todos(thread: NavigationThreadSummary): Promise<readonly Pick<ThreadTodo, "id" | "title" | "status">[]>;
  dependencies(thread: NavigationThreadSummary): Promise<readonly Pick<ThreadDependency, "id" | "mode" | "onFailure">[]>;
  peers(): readonly PeerDirectoryEntry[];
}

function unavailable(): never {
  throw Object.assign(new Error("Unavailable collection scope"), { code: WireErrorCode.ERR_SCOPE_DENIED });
}

// LiveNavigationIndex publishes immutable observations. Resolve membership
// against the current observation before reusing any Git projection.
type Projection = ReturnType<typeof projectCollection>;
const threadLists = new WeakMap<NavigationQueryIndex, Projection>();
const projectLists = new WeakMap<NavigationQueryIndex, Projection>();
const directoryIndexes = new WeakMap<NavigationQueryIndex, Map<string, NavigationDirectorySummary>>();
const commitPages = new WeakMap<NonNullable<NavigationDirectorySummary["gitStatus"]>, Projection>();
const branchPages = new WeakMap<NonNullable<NavigationDirectorySummary["gitStatus"]>, Projection>();

function gitProjection(index: NavigationQueryIndex, key: unknown, id: Id, seq: bigint) {
  if (typeof key !== "string") return unavailable();
  let byKey = directoryIndexes.get(index);
  if (!byKey) {
    byKey = new Map();
    for (const directory of index.directories) {
      if (!byKey.has(directory.key)) byKey.set(directory.key, directory);
    }
    directoryIndexes.set(index, byKey);
  }
  const git = byKey.get(key)?.gitStatus ?? unavailable();
  const cache = id === Id.WORKSPACE_BRANCHES ? branchPages : commitPages;
  const cached = cache.get(git);
  if (cached) return { ...cached, seq };
  const commits = git.recentCommits ?? [];
  const projection = id === Id.WORKSPACE_BRANCHES ? projectWorkspaceBranches(git, seq)
    : projectCollection(commits.map(c => tuple(c.sha, c.shortSha, c.subject, c.committedAt)), seq,
      new Map(commits.map((c, i) => [c.sha, i])));
  cache.set(git, projection);
  // LiveCollections assigns sequence numbers independently for each reader.
  return { ...projection };
}

export async function ownerProjection(owner: AuthorizedInventory, request: CollectionRead, seq: bigint, signal: AbortSignal) {
  const { collection_id: id, scope_params: scope } = request;
  signal.throwIfAborted();
  if (id === Id.PEER_DIRECTORY) return projectCollection(owner.peers().map(peerRow), seq);
  const index = await owner.index(signal);
  signal.throwIfAborted();
  const { threads, directories } = index;
  if (id === Id.THREAD_LIST) {
    const prior = threadLists.get(index);
    if (prior) return { ...prior, seq };
    const byId = new Map(threads.map(t => [buildThreadIdentityKey(t.source, t.id), t]));
    const roots = new Map<NavigationThreadSummary, string>();
    function root(thread: NavigationThreadSummary) {
      const path = new Set<NavigationThreadSummary>();
      let current = thread;
      while (!roots.has(current) && current.parentThreadId && !path.has(current)) {
        path.add(current);
        const parent = byId.get(buildThreadIdentityKey(current.parentThreadBackend ?? current.source, current.parentThreadId));
        if (!parent) break;
        current = parent;
      }
      const id = roots.get(current) ?? current.id;
      for (const item of path) roots.set(item, id);
      return id;
    }
    const rows = threads.map((thread, i) => {
      const key = buildThreadIdentityKey(thread.source, thread.id);
      const pending = index.inputRequestThreadKeys?.has(key) || index.approvalRequestThreadKeys?.has(key)
        || index.userInputRequestThreadKeys?.has(key) || index.openQuestionThreadKeys?.has(key);
      const row = tuple(thread.id, thread.parentThreadId, root(thread), thread.title,
        (thread.queueHeld ? 2 : 0) | Number(isNavigationThreadRunning(thread)), thread.source === "codex" ? 1 : thread.source === "claude" ? 2 : 3,
        i, thread.updatedAt ?? 0, thread.linkedDirectories[0]?.id, thread.linkedDirectories.length,
        Number(thread.inbox.inInbox), Number(!!pending), thread.prs?.length, thread.queuedTurns?.length ?? 0);
      row.set(16, revision(encodeCbor(row)).subarray(0, 16));
      return row;
    });
    const projection = projectCollection(rows, seq, new Map(threads.map((t, i) => [t.id, i])));
    threadLists.set(index, projection);
    return { ...projection };
  }
  if (id === Id.PROJECT_DIRS) {
    const prior = projectLists.get(index);
    if (prior) return { ...prior, seq };
    const projection = projectCollection(directories.map(d => tuple(d.key, d.label, d.path)), seq,
      new Map(directories.map((d, i) => [d.key, i])));
    projectLists.set(index, projection);
    return { ...projection };
  }
  // Thread scopes use {1: thread_id, 2: backend}, Git scopes {1: dir_id}.
  const key = scope instanceof Map ? scope.get(1) : undefined;
  if (id === Id.WORKSPACE_BRANCHES || id === Id.WORKSPACE_COMMITS) {
    return gitProjection(index, key, id, seq);
  }
  const backend = scope instanceof Map ? scope.get(2) : undefined;
  const thread = threads.find(t => t.id === key && t.source === backend) ?? unavailable();
  switch (id) {
    case Id.WORKSPACE_DIRS: {
      const byPath = new Map(directories.map(d => [d.path, d]));
      return projectWorkspaceDirs(thread.linkedDirectories.map(link => {
        const directory = byPath.get(link.path);
        const git = directory?.gitStatus ?? {};
        return projectWorkspaceGitSummary(git, { dirId: directory?.key ?? link.id, path: link.path,
          gitFlags: 0, gitRev: revision(Buffer.from(JSON.stringify(git))).subarray(0, 16) });
      }), seq);
    }
    case Id.THREAD_QUEUE:
      return projectCollection((thread.queuedTurns ?? []).map(q => tuple(q.queueEntryId, q.origin, q.displayText, q.createdAt)), seq);
    case Id.THREAD_PRS:
      return projectCollection((thread.prs ?? []).map(p => tuple(p.org, p.repo, p.number, p.title)), seq);
    case Id.THREAD_SUBAGENTS:
      return projectCollection((thread.subAgents ?? []).map(s => tuple(s.monitorId, s.task, s.displayTitle)), seq);
    case Id.THREAD_AUDIT_LOGS:
      return projectCollection((thread.permissionTransitionLog ?? []).map(a =>
        tuple(a.id, a.fromExecutionMode, a.toExecutionMode, a.status, a.occurredAt)), seq);
    case Id.SCHEDULED_ACTIONS:
      return projectCollection((thread.pendingWakes ?? []).flatMap(w => w.kind === "scheduled_action"
        ? [tuple(w.actionId, w.actionKind, w.status, w.displayText, w.wakesAt)] : []), seq);
    case Id.THREAD_TODOS:
      return projectCollection((await owner.todos(thread)).map(t => tuple(t.id, t.title, t.status)), seq);
    case Id.THREAD_DEPENDENCIES:
      return projectCollection((await owner.dependencies(thread)).map(d => tuple(d.id, d.mode, d.onFailure)), seq);
    default:
      return unavailable();
  }
}
