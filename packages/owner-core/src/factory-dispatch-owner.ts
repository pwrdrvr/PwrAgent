import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FactoryDispatchIntent,
  FactoryDispatchReceipt,
  FactoryDispatchRefusal,
  FactoryPeerDispatchRequest,
  FactoryPeerDispatchResponse,
  FactoryPeerDispatchStartRequest,
} from "@pwragent/shared/factory-dispatch";

export interface FactoryDispatchReceiptStore {
  read(coordinatorId: string, dispatchKey: string): FactoryDispatchReceipt | undefined;
  /** Newest receipt with a thread for this item, from any coordinator. */
  findWorkItem(repositoryKey: string, workItemKey: string): FactoryDispatchReceipt | undefined;
  /** False when the key already has a receipt. Must survive a crash once it returns. */
  insert(receipt: FactoryDispatchReceipt): boolean;
  /** False when the stored state is no longer `from`. */
  advance(from: FactoryDispatchReceipt["state"], next: FactoryDispatchReceipt): boolean;
}

export interface FactoryDispatchIntentStore {
  read(projectKey: string, issueId: string): FactoryDispatchIntent | undefined;
  /** Must survive a crash once it returns. */
  save(intent: FactoryDispatchIntent): void;
  /** Removes the intent only while it still holds this key. */
  clear(projectKey: string, issueId: string, dispatchKey: string): void;
}

/** A thread that already has one item's checkout. */
export interface FactoryHeldThread {
  backend: AppServerBackendKind;
  threadId: string;
  worktreePath?: string;
  /** The step it last ran, when known. */
  action?: string;
}

export interface FactoryDispatchOwnerPorts {
  store: FactoryDispatchReceiptStore;
  /** Applies this owner's own rules. Undefined means the work may start. */
  authorize(
    coordinatorId: string,
    request: FactoryPeerDispatchStartRequest,
  ): Promise<{ reason: FactoryDispatchRefusal; detail: string } | undefined>;
  createThread(request: FactoryPeerDispatchStartRequest): Promise<{
    backend: AppServerBackendKind;
    threadId: string;
    worktreePath?: string;
  }>;
  startTurn(request: FactoryPeerDispatchStartRequest, thread: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<void>;
  /** False when the thread is archived or missing, so it no longer holds its item. */
  threadIsLive(thread: { backend: AppServerBackendKind; threadId: string }): Promise<boolean>;
  /** The thread this instance's own Factory started here for the item. It has no receipt. */
  ownThread?(repositoryKey: string, workItemKey: string): Promise<FactoryHeldThread | undefined>;
  now(): number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Starts each dispatch key at most once on the machine that owns the work.
 *
 * A key left at `reserved` by a crash has no recorded thread. The turn starts
 * only after the thread is recorded, so nothing ran and the key can be retired.
 */
export function createFactoryDispatchOwner(ports: FactoryDispatchOwnerPorts) {
  const starting = new Map<string, Promise<FactoryPeerDispatchResponse>>();
  const items = new Map<string, Promise<unknown>>();

  function answer(receipt: FactoryDispatchReceipt): FactoryPeerDispatchResponse {
    if (receipt.state !== "retired" && receipt.threadId && receipt.backend) {
      return {
        status: "started",
        backend: receipt.backend,
        threadId: receipt.threadId,
        ...(receipt.worktreePath ? { worktreePath: receipt.worktreePath } : {}),
        alreadyStarted: true,
      };
    }
    return { status: "not_started" };
  }

  function retire(receipt: FactoryDispatchReceipt): FactoryPeerDispatchResponse {
    const retired: FactoryDispatchReceipt = {
      ...receipt, state: "retired", updatedAt: Math.max(ports.now(), receipt.updatedAt),
    };
    if (receipt.state === "reserved" && ports.store.advance("reserved", retired)) {
      return { status: "not_started" };
    }
    const current = ports.store.read(receipt.coordinatorId, receipt.dispatchKey);
    return current ? answer(current) : { status: "not_started" };
  }

  async function settle(coordinatorId: string, dispatchKey: string): Promise<FactoryPeerDispatchResponse> {
    if (starting.has(`${coordinatorId}\0${dispatchKey}`)) return { status: "in_progress" };
    const receipt = ports.store.read(coordinatorId, dispatchKey);
    if (receipt) return receipt.state === "reserved" ? retire(receipt) : answer(receipt);
    // The start may still be on its way. Retiring the key first makes a late arrival harmless.
    const inserted = ports.store.insert({
      coordinatorId,
      dispatchKey,
      repositoryKey: "",
      workItemKey: "",
      refineryEpoch: 0,
      state: "retired",
      updatedAt: ports.now(),
    });
    if (inserted) return { status: "not_started" };
    const raced = ports.store.read(coordinatorId, dispatchKey);
    return raced ? answer(raced) : { status: "not_started" };
  }

  /** Later than the item's current receipt, also after the clock was set back. */
  function stamp(repositoryKey: string, workItemKey: string): number {
    const latest = workItemKey ? ports.store.findWorkItem(repositoryKey, workItemKey) : undefined;
    return Math.max(ports.now(), (latest?.updatedAt ?? 0) + 1);
  }

  /** The live thread that has the item on this machine, whichever coordinator placed it. */
  async function heldThread(
    repositoryKey: string, workItemKey: string,
  ): Promise<(FactoryHeldThread & { coordinatorId?: string }) | undefined> {
    const receipt = ports.store.findWorkItem(repositoryKey, workItemKey);
    if (receipt?.backend && receipt.threadId) {
      const held = {
        backend: receipt.backend,
        threadId: receipt.threadId,
        coordinatorId: receipt.coordinatorId,
        ...(receipt.worktreePath ? { worktreePath: receipt.worktreePath } : {}),
        ...(receipt.action ? { action: receipt.action } : {}),
      };
      if (await ports.threadIsLive(held)) return held;
    }
    const own = await ports.ownThread?.(repositoryKey, workItemKey);
    return own && await ports.threadIsLive(own) ? own : undefined;
  }

  async function begin(
    coordinatorId: string,
    request: FactoryPeerDispatchStartRequest,
  ): Promise<FactoryPeerDispatchResponse> {
    const known = ports.store.read(coordinatorId, request.dispatchKey);
    if (known) return replay(known);
    const refusal = await ports.authorize(coordinatorId, request);
    if (refusal) return { status: "refused", ...refusal };
    // Only an isolated checkout is owned by one item. Read-only runs may repeat.
    const workItemKey = request.workMode === "worktree" ? request.workItemKey : "";
    const reserved: FactoryDispatchReceipt = {
      coordinatorId,
      dispatchKey: request.dispatchKey,
      repositoryKey: request.repositoryKey,
      workItemKey,
      action: request.action,
      refineryEpoch: request.refineryEpoch,
      state: "reserved",
      updatedAt: stamp(request.repositoryKey, workItemKey),
    };
    let existingThread: FactoryHeldThread | undefined = request.existingThread;
    if (existingThread && !await ports.threadIsLive(existingThread)) {
      if (request.requireExistingThread) {
        return { status: "refused", reason: "start_failed", detail: "The adopted thread is archived or missing." };
      }
      existingThread = undefined;
    }
    if (request.workMode === "worktree") {
      const held = await heldThread(request.repositoryKey, request.workItemKey);
      if (existingThread) {
        // The request names only the thread, and a later coordinator still needs its checkout.
        if (held?.worktreePath && held.backend === existingThread.backend && held.threadId === existingThread.threadId) {
          existingThread = { ...existingThread, worktreePath: held.worktreePath };
        }
      } else if (held) {
        // A coordinator settles its own earlier keys first, so only another one can repeat a step unknowingly.
        if (held.action === request.action && held.coordinatorId !== coordinatorId) {
          // Recorded under this key too, so a coordinator that misses the answer can still ask for it.
          const adopted: FactoryDispatchReceipt = {
            ...reserved,
            state: "thread",
            backend: held.backend,
            threadId: held.threadId,
            ...(held.worktreePath ? { worktreePath: held.worktreePath } : {}),
          };
          if (ports.store.insert(adopted)) return answer(adopted);
          const raced = ports.store.read(coordinatorId, request.dispatchKey);
          return raced ? replay(raced) : { status: "in_progress" };
        }
        // The next step for the item belongs in the thread and checkout it already has.
        existingThread = {
          backend: held.backend,
          threadId: held.threadId,
          ...(held.worktreePath ? { worktreePath: held.worktreePath } : {}),
        };
      }
    }
    if (!ports.store.insert(reserved)) {
      const raced = ports.store.read(coordinatorId, request.dispatchKey);
      return raced ? replay(raced) : { status: "in_progress" };
    }
    let thread: Awaited<ReturnType<FactoryDispatchOwnerPorts["createThread"]>>;
    try {
      thread = existingThread ?? await ports.createThread(request);
    } catch (error) {
      retire(reserved);
      return { status: "refused", reason: "start_failed", detail: errorText(error) };
    }
    const recorded: FactoryDispatchReceipt = {
      ...reserved,
      state: "thread",
      backend: thread.backend,
      threadId: thread.threadId,
      ...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {}),
      updatedAt: Math.max(ports.now(), reserved.updatedAt),
    };
    if (!ports.store.advance("reserved", recorded)) {
      return { status: "refused", reason: "key_retired", detail: "This dispatch was withdrawn before it started." };
    }
    try {
      await ports.startTurn(request, thread);
    } catch (error) {
      // An existing thread did not change. A new one holds a checkout, so report it instead of losing it.
      if (existingThread) {
        ports.store.advance("thread", { ...recorded, state: "retired" });
        return { status: "refused", reason: "start_failed", detail: errorText(error) };
      }
    }
    return {
      status: "started",
      backend: thread.backend,
      threadId: thread.threadId,
      ...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {}),
    };
  }

  function replay(receipt: FactoryDispatchReceipt): FactoryPeerDispatchResponse {
    if (receipt.state === "retired") {
      return { status: "refused", reason: "key_retired", detail: "This dispatch was withdrawn before it started." };
    }
    return receipt.state === "reserved" ? retire(receipt) : answer(receipt);
  }

  /** Two coordinators can hold different keys for one item, so an item starts one at a time. */
  async function start(
    coordinatorId: string,
    request: FactoryPeerDispatchStartRequest,
  ): Promise<FactoryPeerDispatchResponse> {
    const key = `${coordinatorId}\0${request.dispatchKey}`;
    const current = starting.get(key);
    if (current) return await current;
    const item = `${request.repositoryKey}\0${request.workItemKey}`;
    const previous = items.get(item) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => await begin(coordinatorId, request));
    starting.set(key, run);
    items.set(item, run);
    try {
      return await run;
    } finally {
      starting.delete(key);
      if (items.get(item) === run) items.delete(item);
    }
  }

  return {
    async handle(coordinatorId: string, request: FactoryPeerDispatchRequest): Promise<FactoryPeerDispatchResponse> {
      return request.operation === "settle"
        ? await settle(coordinatorId, request.dispatchKey)
        : await start(coordinatorId, request);
    },
    heldThread,
  };
}

export type FactoryDispatchOwner = ReturnType<typeof createFactoryDispatchOwner>;
