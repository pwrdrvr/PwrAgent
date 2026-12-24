import type {
  FederationCapability,
  FederationRemoteTarget,
  FederationTarget,
} from "@pwragent/shared/contracts/federation";
import type {
  ThreadTodo,
  RunThreadTodoActionRequest,
  ListThreadTodosRequest,
  ResolveThreadTodoBatchItem,
  ResolveThreadTodoBatchRequest,
  ResolveThreadTodoBatchResponse,
  ThreadTodoMergeMethodPreferences,
  TodoBusyThread,
  TodoUnavailableInstance,
} from "@pwragent/shared/contracts/thread-todos";
import { normalizeThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import {
  parseRemoteThreadTodoId,
  remoteThreadTodoId as sharedRemoteThreadTodoId,
  resolveThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import { expectedNavigationReadFailure } from "../../shared/navigation-ipc-result";
import { hasFederationErrorCode } from "./federation-rpc";
import type { FederationRouter } from "./federation-router";
import type { localThreadTodoOperations } from "../thread-todos/thread-todo-operations";

import type { ThreadTodoInstanceStartedThread, ViewerStartRequest } from "../thread-todos/thread-todo-service";

type Operations = typeof localThreadTodoOperations;
export type ThreadTodoOperation = keyof Operations;
export type ThreadTodoOperationRequest<K extends ThreadTodoOperation> = Parameters<Operations[K]>[0];
export type ThreadTodoOperationResponse<K extends ThreadTodoOperation> = Awaited<ReturnType<Operations[K]>>;
export type ThreadTodoRemoteRequest = <K extends ThreadTodoOperation>(
  target: FederationRemoteTarget, operation: K, request: ThreadTodoOperationRequest<K>,
) => Promise<ThreadTodoOperationResponse<K>>;

export const FEDERATION_THREAD_TODO_METHODS = {
  listTodos: "threadTodos.list", listReviews: "threadReviews.list", updateReview: "threadReviews.update",
  resolveTodo: "threadTodos.resolve", resolveTodosBatch: "threadTodos.resolveBatch",
  viewerStart: "threadTodos.viewerStart",
  runAction: "threadTodos.runAction", listProjects: "threadTodos.listProjects",
  setItemChecked: "threadTodos.setItemChecked", setProject: "threadTodos.setProject",
  // Needs `thread_todo_access` on the owner; viewers offer the Access menu only there.
  setAccess: "threadTodos.setAccess",
  // Older owners do not answer it; the card then cannot list environments there.
  listDispatchEnvironments: "threadTodos.listDispatchEnvironments",
  // Needs `thread_todo_feed` on the owner; viewers fall back to `threadTodos.list`.
  snapshotFeed: "threadTodos.snapshot",
  // Needs `thread_todo_plan` on the owner; a start there sends the prompt alone.
  raisePlan: "threadTodos.raisePlan",
  // Older owners do not answer them; the review then shows no Auto-fix state.
  readReviewAutoFix: "threadReviews.readAutoFix",
  disarmReviewAutoFix: "threadReviews.disarmAutoFix",
  // Older owners do not answer it, and their cards carry no environment ids,
  // so a viewer never offers Approve for one.
  reviewCiDeployment: "threadTodos.reviewCiDeployment",
} as const;

export const FEDERATION_THREAD_TODO_CAPABILITIES: Record<string, FederationCapability> = {
  [FEDERATION_THREAD_TODO_METHODS.listTodos]: "thread_detail",
  [FEDERATION_THREAD_TODO_METHODS.listReviews]: "thread_detail",
  [FEDERATION_THREAD_TODO_METHODS.listProjects]: "thread_detail",
  [FEDERATION_THREAD_TODO_METHODS.listDispatchEnvironments]: "thread_detail",
  [FEDERATION_THREAD_TODO_METHODS.snapshotFeed]: "thread_detail",
  [FEDERATION_THREAD_TODO_METHODS.updateReview]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.resolveTodo]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.resolveTodosBatch]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.setItemChecked]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.setProject]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.setAccess]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.viewerStart]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.runAction]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.raisePlan]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.readReviewAutoFix]: "thread_detail",
  [FEDERATION_THREAD_TODO_METHODS.disarmReviewAutoFix]: "turn_control",
  [FEDERATION_THREAD_TODO_METHODS.reviewCiDeployment]: "turn_control",
};

export function registerFederationThreadTodoHandlers(router: FederationRouter, operations: Operations): void {
  for (const operation of Object.keys(FEDERATION_THREAD_TODO_METHODS) as ThreadTodoOperation[]) {
    router.registerHandler(FEDERATION_THREAD_TODO_METHODS[operation], (envelope) => {
      const request = (envelope.params ?? {}) as { federationTarget?: unknown };
      if (operation === "runAction" && "cyberAccessProgram" in request) throw new Error("A remote Daybreak start requires a native reviewed start.");
      if (request.federationTarget !== undefined) throw new Error("To-do requests must terminate at their owner.");
      // The method table preserves the request/result pair; dispatch only calls
      // the owner-local operation, never the viewer's routing service.
      return (operations[operation] as (request: unknown) => unknown)(request);
    });
  }
}

/** Opaque viewer ids keep equal owner-local ids distinct in cards and pending actions. */
export function remoteThreadTodoId(target: FederationRemoteTarget, id: string): string {
  return sharedRemoteThreadTodoId(target, id);
}

function projectTodo(todo: ThreadTodo, target: FederationRemoteTarget): ThreadTodo {
  return { ...todo, id: remoteThreadTodoId(target, todo.id), federationTarget: target };
}

/** An owner's card as a viewer shows it: its owner's id, target, and merge method. */
export function projectRemoteThreadTodo(
  todo: ThreadTodo,
  target: FederationRemoteTarget,
  mergeMethods: ThreadTodoMergeMethodPreferences | undefined,
): ThreadTodo {
  return projectTodo({ ...todo, mergeMethod: resolveThreadTodoMergeMethod(todo, mergeMethods) }, target);
}

export type FederatedThreadTodoPeer = {
  instanceId: string;
  label: string;
  status: string;
  capabilities: readonly FederationCapability[];
};

export class FederatedThreadTodoService {
  private readonly pendingStarts = new Map<string, Map<string, {
    target: FederationRemoteTarget;
    completion: Extract<ViewerStartRequest, { phase: "complete" }>;
    sending?: Promise<ThreadTodo>;
  }>>();

  private completeStart(owner: string, key: string): Promise<ThreadTodo> {
    const receipts = this.pendingStarts.get(owner)!;
    const pending = receipts.get(key)!;
    return pending.sending ??= this.options.remote(pending.target, "viewerStart", pending.completion)
      .then(({ todo }) => {
        receipts.delete(key);
        if (!receipts.size) this.pendingStarts.delete(owner);
        return projectTodo(todo, pending.target);
      })
      .catch((error: unknown) => {
        pending.sending = undefined;
        throw error;
      });
  }

  retryStartCompletions(owner: string): void {
    const receipts = this.pendingStarts.get(owner);
    if (!receipts) return;
    for (const key of receipts.keys()) {
      void this.completeStart(owner, key).catch((error: unknown) => this.options.onUnavailable?.(error));
    }
  }

  constructor(private readonly options: {
    local: Operations;
    startReviewedProposal?: (todo: ThreadTodo, request: RunThreadTodoActionRequest) => Promise<ThreadTodoInstanceStartedThread>;
    remote: ThreadTodoRemoteRequest;
    peerLabel?: (instanceId: string) => string;
    mountedThreads: () => Promise<Array<{ target: FederationRemoteTarget; backend: ThreadTodo["backend"]; threadId: string }>>;
    federationPeers?: () => readonly FederatedThreadTodoPeer[];
    onUnavailable?: (error: unknown) => void;
  }) {}

  async request<K extends ThreadTodoOperation>(
    operation: K, input: ThreadTodoOperationRequest<K>, windowTarget?: FederationRemoteTarget,
  ): Promise<ThreadTodoOperationResponse<K>> {
    if (operation === "resolveTodosBatch") {
      return await this.resolveTodosBatch(input as ResolveThreadTodoBatchRequest, windowTarget) as ThreadTodoOperationResponse<K>;
    }
    const request = { ...input } as Record<string, unknown>;
    const explicitTarget = request.federationTarget as FederationTarget | undefined;
    const explicitlyLocal = operation === "listDispatchEnvironments" && explicitTarget?.scope === "local";
    let target = explicitTarget?.scope === "remote" ? explicitTarget : undefined;
    delete request.federationTarget;
    const addressed = typeof request.id === "string" ? parseRemoteThreadTodoId(request.id) : undefined;
    if (addressed) {
      if (target && target.instanceId !== addressed.instanceId) throw new Error("To-do owner does not match its target.");
      target = { scope: "remote", instanceId: addressed.instanceId };
      request.id = addressed.id;
    }
    target ??= explicitlyLocal ? undefined : windowTarget;
    if (target) {
      if (operation === "listTodos") delete request.includeConnectedPeers;
      if (operation === "updateReview" && typeof request.todoId === "string") {
        const card = parseRemoteThreadTodoId(request.todoId);
        if (card && card.instanceId !== target.instanceId) throw new Error("Review and follow-up must share an owner.");
        if (card) request.todoId = card.id;
      }
      // An owner that predates `declined` accepts only `dismissed` for a
      // finding, and every owner still takes that name, so it crosses as that.
      if (operation === "updateReview" && request.itemId !== undefined && request.status === "declined") {
        request.status = "dismissed";
      }
      if (operation === "runAction" && request.startOnInstanceId && !request.messageTarget
        && request.startThroughViewer === true) {
        const start = this.options.startReviewedProposal;
        if (!start) throw new Error("This viewer cannot start a thread.");
        const run = request as RunThreadTodoActionRequest;
        const owner = target.instanceId;
        if (this.pendingStarts.get(owner)?.has(run.id)) {
          return { todo: await this.completeStart(owner, run.id) } as ThreadTodoOperationResponse<K>;
        }
        const { cyberAccessProgram: _program, reviewedCard: _review, ...claim } = run;
        const { todo, token } = await this.options.remote(target, "viewerStart", { ...claim, phase: "claim" });
        if (!token || todo.id !== run.id) throw new Error("The owner could not reserve the reviewed proposal.");
        const receipt = { phase: "complete" as const, id: run.id, token };
        let started: ThreadTodoInstanceStartedThread;
        try {
          started = await start(projectTodo(todo, target), run);
        } catch (error) {
          const failed = await this.options.remote(target, "viewerStart", {
            ...receipt, error: error instanceof Error ? error.message : String(error),
          });
          return { todo: projectTodo(failed.todo, target) } as ThreadTodoOperationResponse<K>;
        }
        // Once launched, a retry may only deliver the receipt to this owner.
        const receipts = this.pendingStarts.get(owner) ?? new Map();
        receipts.set(run.id, { target, completion: { ...receipt, started } });
        this.pendingStarts.set(owner, receipts);
        return { todo: await this.completeStart(owner, run.id) } as ThreadTodoOperationResponse<K>;
      }
      const response = await this.options.remote(target, operation, request as ThreadTodoOperationRequest<K>);
      if (operation === "listTodos") {
        const listed = response as ThreadTodoOperationResponse<"listTodos">;
        return { ...listed, todos: listed.todos.map((todo) => projectRemoteThreadTodo(todo, target, listed.mergeMethods)),
        } as ThreadTodoOperationResponse<K>;
      }
      if ("todo" in response) return { ...response, todo: projectTodo(response.todo, target) } as ThreadTodoOperationResponse<K>;
      // An older owner's findings can still say `dismissed`.
      if (operation === "listReviews") return { reviews: (response as ThreadTodoOperationResponse<"listReviews">).reviews
        .map((review) => ({ ...normalizeThreadReview(review), federationTarget: target })) } as ThreadTodoOperationResponse<K>;
      if (operation === "updateReview") return { review: {
        ...normalizeThreadReview((response as ThreadTodoOperationResponse<"updateReview">).review),
        federationTarget: target } } as ThreadTodoOperationResponse<K>;
      return response;
    }
    const localInput = operation === "listTodos"
      ? (({ includeConnectedPeers: _include, ...rest }) => rest)(request as ListThreadTodosRequest)
      : request;
    const response = await (this.options.local[operation] as (request: unknown) => Promise<ThreadTodoOperationResponse<K>>)(localInput);
    if (operation !== "listTodos") return response;
    const listed = response as ThreadTodoOperationResponse<"listTodos">;
    const filter = request as ListThreadTodosRequest;
    const includeConnectedPeers = filter.includeConnectedPeers === true && !filter.backend && !filter.threadId;
    const errors: string[] = [];
    const busyThreads: TodoBusyThread[] = [];
    const unavailableInstances = new Map<string, TodoUnavailableInstance>();
    const coveredInstances = new Set<string>();
    const peerTodos: ThreadTodo[][] = [];

    if (includeConnectedPeers) {
      const peers = this.options.federationPeers?.() ?? [];
      const connectedPeers: FederatedThreadTodoPeer[] = [];
      for (const peer of peers) {
        if (coveredInstances.has(peer.instanceId)) continue;
        coveredInstances.add(peer.instanceId);
        if (peer.status !== "connected") {
          unavailableInstances.set(peer.instanceId, {
            instanceId: peer.instanceId,
            label: peer.label,
            reason: "disconnected",
          });
          continue;
        }
        if (!peer.capabilities.includes("thread_detail")) {
          unavailableInstances.set(peer.instanceId, {
            instanceId: peer.instanceId,
            label: peer.label,
            reason: "unsupported",
          });
          continue;
        }
        connectedPeers.push(peer);
      }
      const peerFilter: ListThreadTodosRequest = {
        ...(filter.status ? { status: filter.status } : {}),
      };
      const queried = await Promise.all(connectedPeers.map(async (peer) => {
        const peerTarget: FederationRemoteTarget = { scope: "remote", instanceId: peer.instanceId };
        try {
          const remoteResponse = await this.request("listTodos", {
            ...peerFilter,
            federationTarget: peerTarget,
          });
          for (const instance of remoteResponse.unavailableInstances ?? []) {
            unavailableInstances.set(instance.instanceId, instance);
          }
          errors.push(...remoteResponse.errors ?? []);
          return remoteResponse.todos;
        } catch (error) {
          const failure = expectedNavigationReadFailure(error);
          if (failure?.code === "navigation_busy") {
            busyThreads.push({ federationTarget: peerTarget, backend: "codex", threadId: "*" });
            return [];
          }
          if (failure?.code === "FEDERATION_PEER_UNAVAILABLE") {
            unavailableInstances.set(peer.instanceId, {
              instanceId: peer.instanceId,
              label: peer.label,
              reason: "disconnected",
            });
            return [];
          }
          this.options.onUnavailable?.(error);
          errors.push(`${peer.label}: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        }
      }));
      peerTodos.push(...queried);
    }

    const mounts = await this.options.mountedThreads();
    const unique = new Map(mounts.filter((mount) =>
      !coveredInstances.has(mount.target.instanceId)
      && (!filter.backend || mount.backend === filter.backend)
      && (!filter.threadId || mount.threadId === filter.threadId))
      .map((mount) => [JSON.stringify([mount.target.instanceId, mount.backend, mount.threadId]), mount]));
    const mountFilter: ListThreadTodosRequest = {
      ...(filter.status ? { status: filter.status } : {}),
    };
    const remote = await Promise.all([...unique.values()].map(async (mount) => {
      try {
        const response = await this.request("listTodos", {
          ...mountFilter,
          backend: mount.backend,
          threadId: mount.threadId,
          federationTarget: mount.target,
        });
        for (const instance of response.unavailableInstances ?? []) unavailableInstances.set(instance.instanceId, instance);
        errors.push(...response.errors ?? []);
        return response.todos;
      } catch (error) {
        // A busy owner is expected contention. Name the thread instead, so
        // the panel keeps its last cards while local cards stay fresh.
        if (expectedNavigationReadFailure(error)?.code === "navigation_busy") {
          busyThreads.push({ federationTarget: mount.target, backend: mount.backend, threadId: mount.threadId });
          return [];
        }
        this.options.onUnavailable?.(error);
        errors.push(`${this.options.peerLabel?.(mount.target.instanceId) ?? "Unknown peer"}: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    }));
    const seenIds = new Set<string>();
    const combined: ThreadTodo[] = [];
    const appendUnique = (items: readonly ThreadTodo[]) => {
      for (const todo of items) {
        if (seenIds.has(todo.id)) continue;
        seenIds.add(todo.id);
        combined.push(todo);
      }
    };
    appendUnique(listed.todos);
    for (const bucket of peerTodos) appendUnique(bucket);
    for (const bucket of remote) appendUnique(bucket);
    combined.sort((a, b) => b.createdAt - a.createdAt);
    return {
      ...listed,
      ...(errors.length ? { errors } : {}),
      ...(busyThreads.length ? { busyThreads } : {}),
      ...(unavailableInstances.size ? { unavailableInstances: [...unavailableInstances.values()] } : {}),
      todos: combined,
    } as ThreadTodoOperationResponse<K>;
  }

  private async resolveTodosBatch(
    input: ResolveThreadTodoBatchRequest,
    windowTarget?: FederationRemoteTarget,
  ): Promise<ResolveThreadTodoBatchResponse> {
    const rawItems = Array.isArray(input.items) ? input.items : [];
    const explicitTarget = input.federationTarget?.scope === "remote" ? input.federationTarget : undefined;
    const localItems: ResolveThreadTodoBatchItem[] = [];
    const remoteItems: Array<{ target: FederationRemoteTarget; item: ResolveThreadTodoBatchItem; originalId: string }> = [];

    for (const item of rawItems) {
      if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
      const addressed = parseRemoteThreadTodoId(item.id);
      if (addressed) {
        remoteItems.push({
          target: { scope: "remote", instanceId: addressed.instanceId },
          item: { ...item, id: addressed.id },
          originalId: item.id,
        });
      } else if (explicitTarget ?? windowTarget) {
        remoteItems.push({
          target: (explicitTarget ?? windowTarget)!,
          item,
          originalId: item.id,
        });
      } else {
        localItems.push(item);
      }
    }

    const todos: ThreadTodo[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    if (localItems.length > 0) {
      const localResult = await this.options.local.resolveTodosBatch({ items: localItems });
      todos.push(...localResult.todos);
      if (localResult.failed?.length) failed.push(...localResult.failed);
    }

    if (remoteItems.length > 0) {
      const groupsByPeer = new Map<
        string,
        {
          target: FederationRemoteTarget;
          entries: Array<{ item: ResolveThreadTodoBatchItem; originalId: string }>;
        }
      >();
      for (const entry of remoteItems) {
        const existing = groupsByPeer.get(entry.target.instanceId);
        if (existing) existing.entries.push({ item: entry.item, originalId: entry.originalId });
        else {
          groupsByPeer.set(entry.target.instanceId, {
            target: entry.target,
            entries: [{ item: entry.item, originalId: entry.originalId }],
          });
        }
      }

      const peerResults = await Promise.all([...groupsByPeer.values()].map(async ({ target, entries }) => {
        const originalIdByRemoteId = new Map<string, string>();
        for (const entry of entries) {
          if (!originalIdByRemoteId.has(entry.item.id)) {
            originalIdByRemoteId.set(entry.item.id, entry.originalId);
          }
        }
        try {
          const response = await this.options.remote(target, "resolveTodosBatch", {
            items: entries.map((entry) => entry.item),
          });
          return {
            todos: response.todos.map((todo) => projectTodo(todo, target)),
            failed: (response.failed ?? []).map((entry) => ({
              id: originalIdByRemoteId.get(entry.id) ?? sharedRemoteThreadTodoId(target, entry.id),
              error: entry.error,
            })),
          };
        } catch (error) {
          if (!hasFederationErrorCode(error, "method_not_found")) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              todos: [] as ThreadTodo[],
              failed: entries.map((entry) => ({ id: entry.originalId, error: message })),
            };
          }
          // Older remote peers without `threadTodos.resolveBatch`: fall back per item.
          const fallbackSettled = await Promise.all(entries.map(async ({ item, originalId }) => {
            try {
              const response = await this.options.remote(target, "resolveTodo", {
                id: item.id,
                status: item.status,
                ...(item.resolution ? { resolution: item.resolution } : {}),
                ...(item.allowOpenItems ? { allowOpenItems: true } : {}),
              });
              return { ok: true as const, todo: projectTodo(response.todo, target) };
            } catch (fallbackError) {
              return {
                ok: false as const,
                id: originalId,
                error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
              };
            }
          }));
          const peerTodos: ThreadTodo[] = [];
          const peerFailed: Array<{ id: string; error: string }> = [];
          for (const settled of fallbackSettled) {
            if (settled.ok) peerTodos.push(settled.todo);
            else peerFailed.push({ id: settled.id, error: settled.error });
          }
          return { todos: peerTodos, failed: peerFailed };
        }
      }));

      for (const peerResult of peerResults) {
        todos.push(...peerResult.todos);
        failed.push(...peerResult.failed);
      }
    }

    return {
      todos,
      ...(failed.length > 0 ? { failed } : {}),
    };
  }
}
