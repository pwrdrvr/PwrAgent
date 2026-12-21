import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
import type { FederationThreadCreation } from "@pwragent/federation/federation-router";
import type { ThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { THREAD_HANDOFF_METHODS } from "@pwragent/federation/thread-instance-handoff-service";
import { guardOrigins, hasOriginField } from "./pwf3-thread-authority";
import type { Pwf3NavigationBridge } from "./pwf3-navigation-bridge";

const readOnlyMethods = new Set([
  "backend.readThreadPullRequestMergeV1",
  "backend.listProjectHeldWakeups",
  "backend.getTurnRequest",
  "backend.getSteerRequest",
  "backend.previewThreadRewind",
  "backend.resolveActiveTurn",
  "backend.readThreadCommitPushPlan",
]);

const readOnlyDependencyActions = new Set(["list", "active", "read_turn"]);

function isReadOnlyOperation(method: string, params: Record<string, unknown>) {
  if (readOnlyMethods.has(method)) return true;
  if (method === "backend.manageThreadDependencies") {
    return typeof params.action === "string" && readOnlyDependencyActions.has(params.action);
  }
  if (method === "backend.manageThreadPrWatchesV1") {
    return params.action === "history";
  }
  return false;
}

interface Parent {
  parentThreadId?: string;
  parentThreadBackend?: string;
  parentBackend?: string;
}

function* targetThreads(patch: Record<string, unknown>, defaultBackend: string): Generator<readonly [string, string]> {
  const pair = (backend: unknown, id: unknown): readonly [string, string] | undefined =>
    typeof id === "string" && id ? [typeof backend === "string" ? backend : defaultBackend, id] : undefined;

  if (patch.request && typeof patch.request === "object") {
    const nested = patch.request as Record<string, unknown>;
    const target = pair(nested.backend, nested.threadId);
    if (target) yield target;
  }

  if (Array.isArray(patch.threadIds)) {
    for (const id of patch.threadIds) {
      const target = pair(defaultBackend, id);
      if (target) yield target;
    }
  }
  const target = pair(defaultBackend, patch.threadId);
  if (target) yield target;

  const parent = pair(patch.parentThreadBackend ?? patch.parentBackend, patch.parentThreadId);
  if (parent) yield parent;

  if (patch.insertAfter && typeof patch.insertAfter === "object") {
    const insert = patch.insertAfter as Record<string, unknown>;
    const child = pair(defaultBackend, insert.threadId);
    if (child) yield child;
    const source = pair(defaultBackend, insert.sourceThreadId);
    if (source) yield source;
  }

  if (patch.move && typeof patch.move === "object") {
    const move = patch.move as Record<string, unknown>;
    const child = pair(defaultBackend, move.threadId);
    if (child) yield child;
    const anchor = pair(defaultBackend, move.anchorThreadId);
    if (anchor) yield anchor;
  }

  if (patch.archivePromotion && typeof patch.archivePromotion === "object") {
    const promo = patch.archivePromotion as Record<string, unknown>;
    for (const field of ["archived", "anchor", "parent"] as const) {
      const ref = promo[field];
      if (ref && typeof ref === "object") {
        const item = ref as Record<string, unknown>;
        const target = pair(item.backend, item.threadId);
        if (target) yield target;
      }
    }
    if (Array.isArray(promo.children)) {
      for (const entry of promo.children) {
        if (entry && typeof entry === "object") {
          const child = entry as Record<string, unknown>;
          const ref = child.ref && typeof child.ref === "object" ? child.ref as Record<string, unknown> : child;
          const target = pair(ref.backend, ref.threadId);
          if (target) yield target;
        }
      }
    }
  }
}

// Persist only owner-assigned origins. The digest prevents backend or thread
// identifiers from becoming file paths. A missing record is an unowned thread.
export class ThreadOrigins {
  private readonly peers = new Map<string, string>();

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(root)) {
      if (!/^[a-f0-9]{64}$/.test(file)) continue;
      const owner = readFileSync(join(root, file), "utf8");
      if (!owner) throw new Error("Invalid thread origin");
      this.peers.set(file, owner);
    }
  }

  private key(backend: string, id: string) {
    return createHash("sha256").update(JSON.stringify([backend, id])).digest("hex");
  }

  get(backend: string, id: string) {
    if (this.peers.size === 0) return undefined;
    return this.peers.get(this.key(backend, id));
  }

  created(authority: ThreadAuthority, backend: string, threadId: string) {
    if (!backend || !threadId) throw new Error("Missing created thread identity");
    if (authority.creationOrigin !== undefined) this.persist(this.key(backend, threadId), authority.creationOrigin);
  }

  guardCreation(authority: ThreadAuthority, backend: string, input: Parent, sourceId?: string) {
    if (sourceId === undefined && !input.parentThreadId) return;
    guardOrigins(authority, () => {
      const origins: Array<string | undefined> = [];
      if (sourceId !== undefined) origins.push(sourceId ? this.get(backend, sourceId) : undefined);
      if (input.parentThreadId) origins.push(this.get(input.parentThreadBackend ?? input.parentBackend ?? backend, input.parentThreadId));
      return origins;
    });
  }

  // The owner resolves the draft and invokes both hooks inside the operation.
  // A retry only receives the original promise, even when no stamp was needed.
  launchpad(authority: ThreadAuthority): FederationThreadCreation {
    return {
      authorizeParent: (backend, id) => guardOrigins(authority, () => [this.get(backend, id)]),
      onThreadMaterialized: thread => this.created(authority, thread.backend, thread.threadId),
    };
  }

  private persist(key: string, owner: string) {
    // A retried launchpad operation can return the same child.
    if (this.peers.get(key) === owner) return;
    const dest = join(this.root, key);
    const tmp = join(this.root, `.tmp-${randomUUID()}`);
    writeFileSync(tmp, owner, { flag: "wx", mode: 0o600 });
    try {
      linkSync(tmp, dest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && readFileSync(dest, "utf8") === owner) {
        this.peers.set(key, owner);
        return;
      }
      throw error;
    } finally {
      unlinkSync(tmp);
    }
    this.peers.set(key, owner);
  }

  authorize(bridge: Pick<Pwf3NavigationBridge, "authority">, request: FederationRequestEnvelope, capability?: string, verifiedOrigin?: string) {
    if (!request.params || typeof request.params !== "object") return;
    const patch = request.params as Record<string, unknown>;
    if (hasOriginField(patch)) throw new Error("Origin is owner assigned");
    const launchpad = request.method === "backend.materializeDirectoryLaunchpad"
      && patch.launchpad && typeof patch.launchpad === "object" ? patch.launchpad as Record<string, unknown> : undefined;
    if (launchpad && hasOriginField(launchpad)) throw new Error("Origin is owner assigned");
    if (request.method === "backend.materializeDirectoryLaunchpad") {
      const authority = bridge.authority(request.sourceInstanceId, verifiedOrigin);
      if (launchpad && typeof launchpad.backend === "string") this.guardCreation(authority, launchpad.backend, launchpad);
      return this.launchpad(authority);
    }
    const backend = typeof patch.backend === "string" ? patch.backend : "codex";
    if (request.method === "backend.startThread" || request.method === "backend.forkThread"
      || request.method === THREAD_HANDOFF_METHODS.import) {
      const authority = bridge.authority(request.sourceInstanceId, verifiedOrigin);
      const source = request.method === "backend.forkThread"
        ? typeof patch.sourceThreadId === "string" ? patch.sourceThreadId : "" : undefined;
      this.guardCreation(authority, backend, patch, source);
      return (result: unknown) => {
        if (!result || typeof result !== "object" || !("threadId" in result) || typeof result.threadId !== "string") {
          throw new Error("Missing created thread identity");
        }
        this.created(authority, "backend" in result && typeof result.backend === "string" ? result.backend : backend, result.threadId);
      };
    }
    if (request.method === THREAD_HANDOFF_METHODS.send) {
      guardOrigins(bridge.authority(request.sourceInstanceId), () => [
        typeof patch.sourceThreadId === "string"
          ? this.get(typeof patch.sourceBackend === "string" ? patch.sourceBackend : "codex", patch.sourceThreadId)
          : undefined,
      ]);
      return;
    }
    if (!capability || !["turn_control", "thread_grouping", "turn_queue_reorder", "turn_queue_pause",
      "thread_parent_mutation_v1"].includes(capability)) return;
    if (isReadOnlyOperation(request.method, patch)) return;
    guardOrigins(bridge.authority(request.sourceInstanceId), () => {
      const resolved = function* (origins: ThreadOrigins) {
        for (const [targetBackend, id] of targetThreads(patch, backend)) {
          yield origins.get(targetBackend, id);
        }
      };
      return resolved(this);
    });
  }
}
