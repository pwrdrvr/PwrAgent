import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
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
    return this.peers.get(this.key(backend, id));
  }

  authorize(bridge: Pwf3NavigationBridge, request: FederationRequestEnvelope, capability?: string) {
    if (!request.params || typeof request.params !== "object") return;
    const patch = request.params as Record<string, unknown>;
    if ("link_origin" in patch || "linkOriginId" in patch) throw new Error("Origin is owner assigned");
    const backend = typeof patch.backend === "string" ? patch.backend : "codex";
    if (request.method === "backend.startThread" || request.method === "backend.forkThread"
      || request.method === "backend.materializeDirectoryLaunchpad") {
      return (result: unknown) => {
        if (!result || typeof result !== "object" || !("threadId" in result) || typeof result.threadId !== "string") {
          throw new Error("Missing created thread identity");
        }
        const owner = bridge.spawn({}, request.sourceInstanceId).link_origin;
        if (!owner) return;
        const key = this.key("backend" in result && typeof result.backend === "string" ? result.backend : backend, result.threadId);
        // A retried launchpad operation can return the same child.
        if (this.peers.get(key) === owner) return;
        writeFileSync(join(this.root, key), owner, { flag: "wx", mode: 0o600 });
        this.peers.set(key, owner);
      };
    }
    if (!capability || !["turn_control", "thread_grouping", "turn_queue_reorder", "turn_queue_pause",
      "thread_parent_mutation_v1"].includes(capability)) return;
    if (isReadOnlyOperation(request.method, patch)) return;
    const ids = Array.isArray(patch.threadIds) ? patch.threadIds : [patch.threadId];
    for (const id of ids) {
      if (typeof id === "string") bridge.guard({ link_origin: this.get(backend, id) }, patch, request.sourceInstanceId);
    }
  }
}
