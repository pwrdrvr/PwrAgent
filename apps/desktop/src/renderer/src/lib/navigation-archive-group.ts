import { isNavigationCursorExpired } from "./navigation-query-state";
import { buildFederatedThreadRef, formatFederationPeerShortDisplayLabel } from "@pwragent/shared/contracts/federation";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationIdentity,
  NavigationQueryEntry,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "./desktop-api";

export type NavigationArchiveMember = Pick<NavigationThreadSummary, "id" | "source" | "federation"> & {
  federationTarget?: FederationTarget;
  /** True when the owner reported one or more queued turns (without carrying prompt text). */
  hasQueuedTurns?: boolean;
} & Partial<Pick<
  NavigationThreadSummary,
  | "title"
  | "titleSource"
  | "linkedDirectories"
  | "gitBranch"
  | "threadStatus"
  | "hasActiveSubAgent"
  | "hasBackgroundTasks"
  | "archivedAt"
  | "pinnedRank"
  | "settledAt"
  | "codexNativeSubAgent"
  | "parentThreadId"
  | "parentThreadBackend"
  | "parentThreadInstanceId"
>>;
type MemberMetadata = Partial<Pick<
  NavigationThreadSummary,
  | "title"
  | "titleSource"
  | "linkedDirectories"
  | "gitBranch"
  | "threadStatus"
  | "hasActiveSubAgent"
  | "hasBackgroundTasks"
  | "archivedAt"
  | "pinnedRank"
  | "settledAt"
  | "codexNativeSubAgent"
  | "parentThreadId"
  | "parentThreadBackend"
  | "parentThreadInstanceId"
>> & { hasQueuedTurns?: boolean };
type Member = {
  ref: NavigationIdentity;
  parent?: NavigationIdentity;
  instanceLabel?: string;
  peerStatus?: NonNullable<NavigationThreadSummary["federation"]>["peerStatus"];
  capabilities?: NonNullable<NavigationThreadSummary["federation"]>["capabilities"];
  metadata: MemberMetadata;
};
let nextGroupRead = 0;

/** A normal archive still explains why its group cannot be archived. Bulk
 * discovery can leave just this group alone and continue with the next. */
export class ArchiveGroupUnavailableError extends Error {
  constructor(readonly reason: "missing" | "denied" | "offline", message: string) {
    super(message);
  }
}

type FederationHealthSummary = Awaited<ReturnType<NonNullable<DesktopApi["readFederationHealth"]>>>["health"];

/** Snapshot identities from the viewer and owners; owner relationships determine order, not membership. */
export async function readNavigationArchiveGroup(params: {
  api: Pick<DesktopApi, "getNavigationQueryPage" | "releaseNavigationQuery" | "readFederationHealth">;
  thread: NavigationThreadSummary;
  windowTarget?: FederationTarget;
  /** Optional pre-fetched health shared across multiple group reads in one discovery pass. */
  federationHealth?: FederationHealthSummary;
}): Promise<NavigationArchiveMember[]> {
  if (!params.api.getNavigationQueryPage) throw new Error("Upgrade this instance to read the complete thread group before archiving.");
  const deadlineAt = Date.now() + 10_000;
  const health = params.federationHealth ?? (await params.api.readFederationHealth?.())?.health;
  const localInstanceId = health?.instanceId;
  const normalize = (ref: NavigationIdentity): NavigationIdentity => ref.ownerInstanceId === localInstanceId
    ? { backend: ref.backend, threadId: ref.threadId } : ref;
  const key = (ref: NavigationIdentity): string => {
    const value = normalize(ref);
    return JSON.stringify([value.ownerInstanceId ?? null, value.backend, value.threadId]);
  };
  const target = params.thread.federation?.ref.target ?? params.windowTarget;
  const root = normalize({ backend: params.thread.source, threadId: params.thread.id,
    ...(target?.scope === "remote" ? { ownerInstanceId: target.instanceId } : {}) });
  const discovered = new Map<string, NavigationIdentity>([[key(root), root]]);
  const authoritative = new Map<string, Member>();
  const queried = new Set<string>();
  const token = `archive-group:${++nextGroupRead}`;
  // The budget is the size of the serialized plan: every discovered identity
  // and every owner row. Charge each entry once, when it first enters, so a
  // 1,000-member group costs one pass rather than one re-encode per row.
  const encoder = new TextEncoder();
  const charged = new Set<string>();
  let plannedBytes = 2;
  const charge = (entry: string, value: unknown): void => {
    if (charged.has(entry)) return;
    charged.add(entry);
    plannedBytes += encoder.encode(JSON.stringify(value)).byteLength + (charged.size > 1 ? 1 : 0);
  };
  const admit = (ref: NavigationIdentity, owned?: Member): void => {
    const id = key(ref);
    if (owned) {
      authoritative.set(id, owned);
      charge(`owner:${id}`, owned);
    }
    discovered.set(id, normalize(ref));
    charge(`discovered:${id}`, normalize(ref));
    if (discovered.size > 1000 || plannedBytes > 1024 * 1024) {
      throw new Error("Thread group exceeds the 1,000-member or 1 MiB archive planning budget. Archive a smaller subgroup.");
    }
  };
  charge(`discovered:${key(root)}`, root);
  const read = async (roots: NavigationIdentity[], owner: string | undefined, viewer: boolean): Promise<void> => {
    let cursor: string | undefined;
    let generation: string | undefined;
    let epoch: string | undefined;
    const cursors = new Set<string>();
    do {
      if (Date.now() >= deadlineAt) throw new Error("Thread group discovery timed out. No threads were archived.");
      const page = await params.api.getNavigationQueryPage!({ protocol: 2, consumer: "main-sidebar",
        inventory: viewer ? "viewer" : "owner", query: { kind: "group-members", roots, membershipOnly: true }, pageSize: 10,
        federationTarget: owner ? { scope: "remote", instanceId: owner } : undefined, cursor, deadlineAt }, token);
      if (page.coverage.state === "degraded") {
        throw new Error("Thread group membership is incomplete: a provider did not list its threads. No threads were archived. Try again once it reconnects.");
      }
      // The owner waits for its startup provider check within the deadline.
      if (page.coverage.state === "checking") {
        throw new Error("PwrAgent is still listing threads from its providers. No threads were archived. Try again in a moment.");
      }
      if (page.protocol !== 2 || page.unchanged || page.coverage.state !== "complete" || page.entries.length > 10
        || (generation && (generation !== page.generation || epoch !== page.ownerEpoch))) {
        throw new Error("Thread group membership is incomplete or changed during discovery. Refresh and try again.");
      }
      generation = page.generation;
      epoch = page.ownerEpoch;
      for (const entry of page.entries) {
        const ref = normalize(entry.row.ref);
        if (ref.backend !== entry.row.source || ref.threadId !== entry.row.id || (!viewer && ref.ownerInstanceId !== owner)) {
          throw new Error("Thread group response belongs to a different owner.");
        }
        if (ref.ownerInstanceId && entry.row.federation?.peerStatus === "disconnected") {
          throw new ArchiveGroupUnavailableError("offline", "A thread owner is offline. No threads were archived.");
        }
        if (!viewer && owner && !entry.row.federation?.capabilities?.includes("turn_control")) {
          const peer = health?.peers.find((candidate) => candidate.id === owner);
          const label = peer ? formatFederationPeerShortDisplayLabel(peer) : entry.row.federation?.instanceLabel;
          const name = label && label !== owner ? label : "The owning machine";
          throw new ArchiveGroupUnavailableError("denied", `${name} has not granted thread control. No threads were archived.`);
        }
        admit(ref, viewer ? undefined : member(entry, ref, owner));
      }
      cursor = page.nextCursor;
      if (!cursor && !page.complete) throw new Error("Thread group membership is incomplete. No threads were archived.");
      if (cursor && (cursors.has(cursor) || !page.entries.length)) throw new Error("Thread group cursor did not advance.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
  };
  const member = (entry: NavigationQueryEntry, ref: NavigationIdentity, owner?: string): Member => ({
    ref,
    instanceLabel: entry.row.federation?.instanceLabel,
    ...(entry.row.federation?.peerStatus !== undefined || owner
      ? { peerStatus: entry.row.federation?.peerStatus ?? "connected" }
      : {}),
    ...(entry.row.federation?.capabilities !== undefined
      ? { capabilities: entry.row.federation.capabilities }
      : {}),
    metadata: {
      title: entry.row.title,
      titleSource: entry.row.titleSource,
      linkedDirectories: entry.row.linkedDirectories,
      ...(entry.row.gitBranch !== undefined ? { gitBranch: entry.row.gitBranch } : {}),
      ...(entry.row.threadStatus !== undefined ? { threadStatus: entry.row.threadStatus } : {}),
      ...(entry.row.hasActiveSubAgent !== undefined ? { hasActiveSubAgent: entry.row.hasActiveSubAgent } : {}),
      ...(entry.row.hasBackgroundTasks !== undefined ? { hasBackgroundTasks: entry.row.hasBackgroundTasks } : {}),
      ...(entry.row.queueCount > 0 ? { hasQueuedTurns: true } : {}),
      ...(entry.row.archivedAt !== undefined ? { archivedAt: entry.row.archivedAt } : {}),
      ...(entry.row.pinnedRank !== undefined ? { pinnedRank: entry.row.pinnedRank } : {}),
      ...(entry.row.settledAt !== undefined ? { settledAt: entry.row.settledAt } : {}),
      ...(entry.row.parentThreadId !== undefined ? { parentThreadId: entry.row.parentThreadId } : {}),
      ...(entry.row.parentThreadBackend !== undefined ? { parentThreadBackend: entry.row.parentThreadBackend } : {}),
      ...(entry.row.parentThreadInstanceId !== undefined ? { parentThreadInstanceId: entry.row.parentThreadInstanceId } : {}),
    },
    parent: entry.placement.kind === "child" ? normalize(entry.placement.parent) : undefined,
  });
  try {
    while (true) {
      const pending = [...discovered].filter(([id]) => !queried.has(id));
      if (!pending.length) break;
      const owners = new Set([...discovered.values()].map((ref) => ref.ownerInstanceId ?? "local"));
      if (owners.size > 8) throw new Error("Thread group spans more than eight owners. Archive a smaller subgroup.");
      const owner = pending[0]![1].ownerInstanceId;
      const roots = pending.filter(([, ref]) => ref.ownerInstanceId === owner).slice(0, 50).map(([id, ref]) => {
        queried.add(id);
        return ref;
      });
      await read(roots, owner, false);
      {
        const viewerRoots = [...roots, ...roots.filter((ref) => !ref.ownerInstanceId && localInstanceId)
          .map((ref) => ({ ...ref, ownerInstanceId: localInstanceId }))];
        await read(viewerRoots, undefined, true);
      }
    }
    // A viewer mount can outlive the owner's row. Never return a partial
    // group that would allow a parent to be archived without its child.
    if (authoritative.size !== discovered.size) {
      throw new ArchiveGroupUnavailableError("missing", authoritative.has(key(root))
        ? "A sub-thread is no longer present on its owner. Refresh and try again."
        : "The group root is no longer present on its owner.");
    }
    const children = new Map<string, Member[]>();
    for (const value of authoritative.values()) if (value.parent) {
      const parent = key(value.parent);
      const siblings = children.get(parent) ?? [];
      siblings.push(value);
      children.set(parent, siblings);
    }
    const result: NavigationArchiveMember[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (value: Member, depth: number): void => {
      const id = key(value.ref);
      if (visited.has(id)) return;
      if (visiting.has(id) || depth > 32) throw new Error("Thread group has a cycle or exceeds 32 levels.");
      visiting.add(id);
      for (const child of children.get(id) ?? []) visit(child, depth + 1);
      visiting.delete(id);
      visited.add(id);
      result.push({ ...value.metadata, source: value.ref.backend, id: value.ref.threadId,
        federationTarget: value.ref.ownerInstanceId ? { scope: "remote", instanceId: value.ref.ownerInstanceId } : { scope: "local" },
        ...(value.ref.ownerInstanceId ? { federation: { instanceLabel: value.instanceLabel ?? value.ref.ownerInstanceId,
          ...(value.peerStatus !== undefined ? { peerStatus: value.peerStatus } : {}),
          ...(value.capabilities !== undefined ? { capabilities: value.capabilities } : {}),
          ref: buildFederatedThreadRef({ backend: value.ref.backend, threadId: value.ref.threadId, instanceId: value.ref.ownerInstanceId }) } } : {}) });
    };
    // A viewer mount can name a flattened or older parent. The owner may name
    // an intermediate ancestor absent from this viewer. Keep the explicitly
    // discovered identity even then, and visit each selected identity once.
    // Visit other selected branches before the requested root, respecting the
    // actual child edges between selected identities.
    for (const value of authoritative.values()) if (key(value.ref) !== key(root)) visit(value, 0);
    visit(authoritative.get(key(root))!, 0);
    return result;
  } finally { await params.api.releaseNavigationQuery?.(token).catch(() => undefined); }
}

/**
 * Batch-read purely local archive groups for Archive Settled discovery so N
 * local roots with sub-threads use O(ceil(N / 50)) group-member queries instead
 * of 4N sequential IPC calls. Any root whose subtree touches a remote owner,
 * is missing an authoritative owner row, or hits a cycle/depth limit is returned
 * in `needsIndividual` so the caller resolves it with `readNavigationArchiveGroup`
 * for exact per-group isolation.
 */
export async function readLocalNavigationArchiveGroups(params: {
  api: Pick<DesktopApi, "getNavigationQueryPage" | "releaseNavigationQuery" | "readFederationHealth">;
  roots: readonly NavigationThreadSummary[];
  federationHealth?: FederationHealthSummary;
}): Promise<{
  resolved: Map<string, NavigationArchiveMember[]>;
  needsIndividual: NavigationThreadSummary[];
}> {
  const resolved = new Map<string, NavigationArchiveMember[]>();
  const needsIndividual: NavigationThreadSummary[] = [];
  if (!params.roots.length || !params.api.getNavigationQueryPage) {
    needsIndividual.push(...params.roots);
    return { resolved, needsIndividual };
  }
  const deadlineAt = Date.now() + 10_000;
  const health = params.federationHealth ?? (await params.api.readFederationHealth?.())?.health;
  const localInstanceId = health?.instanceId;
  const normalize = (ref: NavigationIdentity): NavigationIdentity =>
    ref.ownerInstanceId === localInstanceId ? { backend: ref.backend, threadId: ref.threadId } : ref;
  const key = (ref: NavigationIdentity): string => {
    const value = normalize(ref);
    return JSON.stringify([value.ownerInstanceId ?? null, value.backend, value.threadId]);
  };
  const toMember = (entry: NavigationQueryEntry, ref: NavigationIdentity): Member => ({
    ref,
    instanceLabel: entry.row.federation?.instanceLabel,
    ...(entry.row.federation?.peerStatus !== undefined ? { peerStatus: entry.row.federation.peerStatus } : {}),
    ...(entry.row.federation?.capabilities !== undefined ? { capabilities: entry.row.federation.capabilities } : {}),
    metadata: {
      title: entry.row.title,
      titleSource: entry.row.titleSource,
      linkedDirectories: entry.row.linkedDirectories,
      ...(entry.row.gitBranch !== undefined ? { gitBranch: entry.row.gitBranch } : {}),
      ...(entry.row.threadStatus !== undefined ? { threadStatus: entry.row.threadStatus } : {}),
      ...(entry.row.hasActiveSubAgent !== undefined ? { hasActiveSubAgent: entry.row.hasActiveSubAgent } : {}),
      ...(entry.row.hasBackgroundTasks !== undefined ? { hasBackgroundTasks: entry.row.hasBackgroundTasks } : {}),
      ...(entry.row.queueCount > 0 ? { hasQueuedTurns: true } : {}),
      ...(entry.row.archivedAt !== undefined ? { archivedAt: entry.row.archivedAt } : {}),
      ...(entry.row.pinnedRank !== undefined ? { pinnedRank: entry.row.pinnedRank } : {}),
      ...(entry.row.settledAt !== undefined ? { settledAt: entry.row.settledAt } : {}),
      ...(entry.row.parentThreadId !== undefined ? { parentThreadId: entry.row.parentThreadId } : {}),
      ...(entry.row.parentThreadBackend !== undefined ? { parentThreadBackend: entry.row.parentThreadBackend } : {}),
      ...(entry.row.parentThreadInstanceId !== undefined ? { parentThreadInstanceId: entry.row.parentThreadInstanceId } : {}),
    },
    parent: entry.placement.kind === "child" ? normalize(entry.placement.parent) : undefined,
  });

  class BatchCursorDriftError extends Error {
    constructor() {
      super("Thread group membership changed while paginating batch.");
    }
  }
  const isRetryableCursorDrift = (error: unknown): boolean => (
    error instanceof BatchCursorDriftError
    || isNavigationCursorExpired(error)
  );

  const readBatchPages = async (roots: NavigationIdentity[], viewer: boolean, token: string): Promise<NavigationQueryEntry[]> => {
    const entries: NavigationQueryEntry[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let generation: string | undefined;
    let epoch: string | undefined;
    do {
      if (Date.now() >= deadlineAt) throw new Error("Thread group discovery timed out. No threads were archived.");
      const page = await params.api.getNavigationQueryPage!({
        protocol: 2,
        consumer: "settings",
        inventory: viewer ? "viewer" : "owner",
        query: { kind: "group-members", roots, membershipOnly: true },
        pageSize: 100,
        cursor,
        deadlineAt,
      }, token);
      if (page.coverage.state === "degraded") {
        throw new Error("Thread group membership is incomplete: a provider did not list its threads. No threads were archived. Try again once it reconnects.");
      }
      if (page.coverage.state === "checking") {
        throw new Error("PwrAgent is still listing threads from its providers. No threads were archived. Try again in a moment.");
      }
      if (generation && (generation !== page.generation || epoch !== page.ownerEpoch)) {
        throw new BatchCursorDriftError();
      }
      if (
        page.protocol !== 2
        || page.unchanged
        || page.coverage.state !== "complete"
        || page.entries.length > 100
      ) {
        throw new Error("Thread group membership is incomplete or changed during discovery. Refresh and try again.");
      }
      generation = page.generation;
      epoch = page.ownerEpoch;
      entries.push(...page.entries);
      cursor = page.nextCursor;
      if (!cursor && !page.complete) throw new Error("Thread group membership is incomplete. No threads were archived.");
      if (cursor && (seenCursors.has(cursor) || !page.entries.length)) throw new Error("Thread group cursor did not advance.");
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return entries;
  };

  // 50 local roots -> at most 100 viewer roots when localInstanceId aliases are appended.
  for (let offset = 0; offset < params.roots.length; offset += 50) {
    const batch = params.roots.slice(offset, offset + 50);
    const batchRefs = batch.map((root): NavigationIdentity => ({ backend: root.source, threadId: root.id }));
    const viewerRefs = localInstanceId
      ? [...batchRefs, ...batchRefs.map((ref) => ({ ...ref, ownerInstanceId: localInstanceId }))]
      : batchRefs;

    let ownerEntries: NavigationQueryEntry[] | undefined;
    let viewerEntries: NavigationQueryEntry[] | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = `archive-group-batch:${++nextGroupRead}`;
      try {
        ownerEntries = await readBatchPages(batchRefs, false, token);
        viewerEntries = await readBatchPages(viewerRefs, true, token);
        break;
      } catch (error) {
        if (!isRetryableCursorDrift(error) || Date.now() >= deadlineAt) throw error;
        ownerEntries = undefined;
        viewerEntries = undefined;
      } finally {
        await params.api.releaseNavigationQuery?.(token).catch(() => undefined);
      }
    }
    if (!ownerEntries || !viewerEntries) {
      needsIndividual.push(...batch);
      continue;
    }

    const ownerByKey = new Map<string, Member>();
    const ownerChildren = new Map<string, Member[]>();
    const viewerEdges = new Map<string, Set<string>>();
    const remoteKeys = new Set<string>();
    const addViewerEdge = (parentKey: string, childKey: string): void => {
      let children = viewerEdges.get(parentKey);
      if (!children) {
        children = new Set();
        viewerEdges.set(parentKey, children);
      }
      children.add(childKey);
    };

    for (const entry of ownerEntries) {
      const ref = normalize(entry.row.ref);
      if (ref.backend !== entry.row.source || ref.threadId !== entry.row.id || ref.ownerInstanceId !== undefined) {
        throw new Error("Thread group response belongs to a different owner.");
      }
      const member = toMember(entry, ref);
      const id = key(ref);
      ownerByKey.set(id, member);
      if (member.parent) {
        const parentKey = key(member.parent);
        const siblings = ownerChildren.get(parentKey) ?? [];
        siblings.push(member);
        ownerChildren.set(parentKey, siblings);
        addViewerEdge(parentKey, id);
      }
    }

    for (const entry of viewerEntries) {
      const ref = normalize(entry.row.ref);
      if (ref.backend !== entry.row.source || ref.threadId !== entry.row.id) {
        throw new Error("Thread group response belongs to a different owner.");
      }
      const id = key(ref);
      if (ref.ownerInstanceId !== undefined) remoteKeys.add(id);
      if (entry.placement.kind === "child") {
        addViewerEdge(key(entry.placement.parent), id);
      } else if (entry.row.parentThreadId) {
        addViewerEdge(key({
          backend: entry.row.parentThreadBackend ?? entry.row.source,
          threadId: entry.row.parentThreadId,
          ...(entry.row.parentThreadInstanceId ? { ownerInstanceId: entry.row.parentThreadInstanceId } : {}),
        }), id);
      }
    }

    for (const root of batch) {
      const rootRef: NavigationIdentity = { backend: root.source, threadId: root.id };
      const rootKey = key(rootRef);
      const reachable = new Set<string>();
      const queue = [rootKey];
      let fallback = false;
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (reachable.has(current)) continue;
        reachable.add(current);
        if (remoteKeys.has(current) || !ownerByKey.has(current) || reachable.size > 1_000) {
          fallback = true;
          break;
        }
        for (const child of viewerEdges.get(current) ?? []) {
          if (!reachable.has(child)) queue.push(child);
        }
      }
      if (fallback) {
        needsIndividual.push(root);
        continue;
      }
      const result: NavigationArchiveMember[] = [];
      const visiting = new Set<string>();
      const visited = new Set<string>();
      const visit = (value: Member, depth: number): boolean => {
        const id = key(value.ref);
        if (visited.has(id)) return true;
        if (visiting.has(id) || depth > 32) return false;
        visiting.add(id);
        for (const child of ownerChildren.get(id) ?? []) {
          if (reachable.has(key(child.ref)) && !visit(child, depth + 1)) return false;
        }
        visiting.delete(id);
        visited.add(id);
        result.push({
          ...value.metadata,
          source: value.ref.backend,
          id: value.ref.threadId,
          federationTarget: { scope: "local" },
        });
        return true;
      };
      let ok = true;
      for (const id of reachable) {
        if (id === rootKey) continue;
        if (!visit(ownerByKey.get(id)!, 0)) {
          ok = false;
          break;
        }
      }
      if (ok) ok = visit(ownerByKey.get(rootKey)!, 0);
      if (!ok) {
        needsIndividual.push(root);
        continue;
      }
      resolved.set(`${root.source}:${root.id}`, result);
    }
  }
  return { resolved, needsIndividual };
}
