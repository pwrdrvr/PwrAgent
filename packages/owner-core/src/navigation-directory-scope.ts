import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  NAVIGATION_DIRECTORY_SET_CHANGED_METHOD,
  NAVIGATION_LIVE_INDEX_RECONCILED_METHOD,
  navigationInvalidationMayChangeMembership,
  navigationQueryEventRequiresRefresh,
  navigationWorkingStatePath,
  readNavigationDirectoryScope,
} from "@pwragent/shared/navigation-query-events";
import type { NavigationQueryIndex } from "./navigation-query-projection";

type ScopedThread = { directories: Set<string>; path?: string };
type ScopedPath = { threads: number; directories: Map<string, number> };

function updatePathMembership(paths: Map<string, ScopedPath>, { directories, path }: ScopedThread, delta: 1 | -1): void {
  if (!path) return;
  const entry = paths.get(path) ?? { threads: 0, directories: new Map<string, number>() };
  entry.threads += delta;
  if (entry.threads === 0) {
    paths.delete(path);
    return;
  }
  for (const directory of directories) {
    const count = (entry.directories.get(directory) ?? 0) + delta;
    if (count > 0) entry.directories.set(directory, count);
    else entry.directories.delete(directory);
  }
  paths.set(path, entry);
}

/** Membership authority outlives row freshness, but never a membership boundary. */
export class NavigationDirectoryScope {
  private revision = 0;
  private rememberedRevision = -1;
  private pendingLifecycleKey?: string;
  private byThread?: Map<string, ScopedThread>;
  private byPath?: Map<string, ScopedPath>;

  private resumeRevision = 0;

  /** Non-live reads must observe fresh Codex summaries even when membership is stable. */
  summaryCheckpoint(): number { return this.resumeRevision; }

  checkpoint(): number { return this.revision; }

  knownCodexStart(backend: AgentEvent["backend"], notification: AgentEvent["notification"]): string | undefined {
    if (backend !== "codex" || notification.method !== "thread/started" || this.rememberedRevision !== this.revision) return undefined;
    const params = notification.params as { threadId?: string; thread?: { id?: string } };
    const id = params.threadId ?? params.thread?.id;
    return typeof id === "string" && this.byThread?.has(buildThreadIdentityKey(backend, id)) ? id : undefined;
  }

  /** Called at event ingress, before asynchronous recording or listener fan-out. */
  invalidate(event: AgentEvent): void {
    if (event.federationTarget?.scope === "remote") return;
    const method = event.notification.method;
    if (method === "thread/started" && event.backend === "codex" && event.notification.params.navigationChanged === false) {
      this.resumeRevision++;
      return;
    }
    const sourceMethod = method === "navigation/invalidated"
      ? (event.notification.params as { sourceMethod?: unknown }).sourceMethod : method;
    // This scope certifies native owner membership. Viewer mounts have their
    // own invalidation path and never change the native directory inventory.
    if (sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD
      || sourceMethod === "navigation/remoteThreadPins/changed"
      || sourceMethod === "federation/peerStatus/changed") return;
    if (method !== NAVIGATION_DIRECTORY_SET_CHANGED_METHOD
      && !(navigationQueryEventRequiresRefresh(method, event.notification.params)
        && navigationInvalidationMayChangeMembership(sourceMethod))) return;
    const params = event.notification.params as { thread?: { id?: string }; threadId?: string; threadIds?: string[]; reason?: string };
    const id = method === "thread/started" ? params.threadId ?? params.thread?.id
      : method === "thread/archived" || method === "thread/deleted" || method === "thread/unarchived" || method === "thread/pin/added" ? params.threadId
      : method === "navigation/threadDirectories/updated" && params.reason === "thread-created"
        && params.threadIds?.length === 1 ? params.threadIds[0] : undefined;
    const key = id ? buildThreadIdentityKey(event.backend, id) : undefined;
    if (this.rememberedRevision === this.revision) this.pendingLifecycleKey = key;
    else if (this.pendingLifecycleKey !== key) this.pendingLifecycleKey = undefined;
    if (!this.pendingLifecycleKey) {
      this.byThread = undefined;
      this.byPath = undefined;
    }
    this.revision += 1;
  }

  /** Only the latest unfiltered owner scan may call this, with its ingress fence. */
  remember(index: NavigationQueryIndex, checkpoint: number): void {
    if (checkpoint !== this.revision) return;
    this.byThread = undefined;
    this.byPath = undefined;
    this.rememberedRevision = checkpoint;
    this.pendingLifecycleKey = undefined;
    if (index.coverage?.state !== "complete") return;
    const members = new Map<string, Set<string>>();
    for (const directory of index.directories) {
      for (const key of directory.threadKeys) {
        const keys = members.get(key) ?? new Set<string>();
        keys.add(directory.key);
        members.set(key, keys);
      }
    }
    const byThread = new Map<string, ScopedThread>();
    const byPath = new Map<string, ScopedPath>();
    for (const thread of index.threads) {
      // Native agents also affect their owner's working marker. Their owner
      // publishes subAgents/updated separately; never guess its dependency here.
      if (thread.federation || thread.codexNativeSubAgent) continue;
      const key = buildThreadIdentityKey(thread.source, thread.id);
      const member = { directories: members.get(key) ?? new Set<string>(), path: navigationWorkingStatePath(thread) };
      byThread.set(key, member);
      updatePathMembership(byPath, member, 1);
    }
    this.byThread = byThread;
    this.byPath = byPath;
  }

  /** Advance a fenced, complete membership observation after one local lifecycle edit. */
  rememberLifecycle(checkpoint: number, row: NavigationThreadSummary, directory: string | undefined, added: boolean): boolean {
    const id = buildThreadIdentityKey(row.source, row.id);
    if (checkpoint !== this.revision || this.pendingLifecycleKey !== id || !this.byThread || !this.byPath
      || row.federation || row.codexNativeSubAgent) return false;
    const keys = directory === undefined ? [] : [directory];
    const previous = this.byThread.get(id);
    if (added) {
      if (previous) return false;
      const member = { directories: new Set(keys), path: navigationWorkingStatePath(row) };
      this.byThread.set(id, member);
      updatePathMembership(this.byPath, member, 1);
    } else {
      if (previous?.directories.size !== keys.length || keys.some((key) => !previous.directories.has(key))) return false;
      this.byThread.delete(id);
      // A separate full observation may have recorded a different checkout.
      // Subtract the exact contribution stored for this identity.
      updatePathMembership(this.byPath, previous, -1);
    }
    this.rememberedRevision = checkpoint;
    this.pendingLifecycleKey = undefined;
    return true;
  }

  forEvent(event: AgentEvent): AgentEvent["navigationDirectoryScope"] {
    if (event.federationTarget?.scope === "remote" || !this.byThread || this.rememberedRevision !== this.revision) return undefined;
    const params = event.notification.params as Record<string, unknown>;
    const method = event.notification.method === "navigation/invalidated" ? params.sourceMethod : event.notification.method;
    const knownStart = event.notification.method === "thread/started" && params.navigationChanged === false;
    if (!knownStart && navigationInvalidationMayChangeMembership(method)) return undefined;
    // Directory Git metadata also stamps rows homed elsewhere through their
    // secondary links. Membership alone cannot exclude those dependencies.
    if (method === "navigation/directoryGitStatus/updated") return undefined;
    let keys: Iterable<string> | undefined;
    if (method === "navigation/threadGitWorkingState/updated" && typeof params.worktreePath === "string") {
      keys = this.byPath?.get(params.worktreePath)?.directories.keys();
    } else if (typeof params.threadId === "string") {
      keys = this.byThread.get(buildThreadIdentityKey(event.backend, params.threadId))?.directories;
    }
    if (!keys) return undefined;
    const scope = { version: 1 as const, directoryKeys: [...keys] };
    return readNavigationDirectoryScope(scope) ? scope : undefined;
  }
}
