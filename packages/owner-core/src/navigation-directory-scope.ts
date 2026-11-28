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

/** Membership authority outlives row freshness, but never a membership boundary. */
export class NavigationDirectoryScope {
  private revision = 0;
  private rememberedRevision = -1;
  private pendingLifecycleKey?: string;
  private byThread?: Map<string, Set<string>>;
  private byPath?: Map<string, Map<string, number>>;

  checkpoint(): number { return this.revision; }

  /** Called at event ingress, before asynchronous recording or listener fan-out. */
  invalidate(event: AgentEvent): void {
    if (event.federationTarget?.scope === "remote") return;
    const method = event.notification.method;
    const sourceMethod = method === "navigation/invalidated"
      ? (event.notification.params as { sourceMethod?: unknown }).sourceMethod : method;
    if (sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) return;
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
    const byThread = new Map<string, Set<string>>();
    const byPath = new Map<string, Map<string, number>>();
    for (const thread of index.threads) {
      // Native agents also affect their owner's working marker. Their owner
      // publishes subAgents/updated separately; never guess its dependency here.
      if (thread.federation || thread.codexNativeSubAgent) continue;
      const key = buildThreadIdentityKey(thread.source, thread.id);
      const keys = members.get(key) ?? new Set<string>();
      byThread.set(key, keys);
      const path = navigationWorkingStatePath(thread);
      if (path) {
        const paths = byPath.get(path) ?? new Map<string, number>();
        for (const directory of keys) paths.set(directory, (paths.get(directory) ?? 0) + 1);
        byPath.set(path, paths);
      }
    }
    this.byThread = byThread;
    this.byPath = byPath;
  }

  /** Advance a fenced, complete membership observation after one local lifecycle edit. */
  rememberLifecycle(checkpoint: number, row: NavigationThreadSummary, directory: string | undefined, added: boolean): boolean {
    const id = buildThreadIdentityKey(row.source, row.id);
    if (checkpoint !== this.revision || this.pendingLifecycleKey !== id || !this.byThread || !this.byPath
      || this.byThread.has(id) === added || row.federation || row.codexNativeSubAgent) return false;
    const keys = directory === undefined ? [] : [directory];
    const previous = this.byThread.get(id);
    if (!added && (previous?.size !== keys.length || keys.some((key) => !previous.has(key)))) return false;
    if (added) this.byThread.set(id, new Set(keys));
    else this.byThread.delete(id);
    const path = navigationWorkingStatePath(row);
    if (path && directory !== undefined) {
      const paths = this.byPath.get(path) ?? new Map<string, number>();
      const count = (paths.get(directory) ?? 0) + (added ? 1 : -1);
      if (count > 0) paths.set(directory, count);
      else paths.delete(directory);
      if (paths.size) this.byPath.set(path, paths);
      else this.byPath.delete(path);
    }
    this.rememberedRevision = checkpoint;
    this.pendingLifecycleKey = undefined;
    return true;
  }

  forEvent(event: AgentEvent): AgentEvent["navigationDirectoryScope"] {
    if (event.federationTarget?.scope === "remote" || !this.byThread || this.rememberedRevision !== this.revision) return undefined;
    const params = event.notification.params as Record<string, unknown>;
    const method = event.notification.method === "navigation/invalidated" ? params.sourceMethod : event.notification.method;
    if (navigationInvalidationMayChangeMembership(method)) return undefined;
    // Directory Git metadata also stamps rows homed elsewhere through their
    // secondary links. Membership alone cannot exclude those dependencies.
    if (method === "navigation/directoryGitStatus/updated") return undefined;
    let keys: Iterable<string> | undefined;
    if (method === "navigation/threadGitWorkingState/updated" && typeof params.worktreePath === "string") {
      keys = this.byPath?.get(params.worktreePath)?.keys();
    } else if (typeof params.threadId === "string") {
      keys = this.byThread.get(buildThreadIdentityKey(event.backend, params.threadId));
    }
    if (!keys) return undefined;
    const scope = { version: 1 as const, directoryKeys: [...keys] };
    return readNavigationDirectoryScope(scope) ? scope : undefined;
  }
}
