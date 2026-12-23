import { checkoutCommand, decodeCheckoutRequest } from "./pwf3-checkout-operations";
import { randomUUID } from "node:crypto";
import type { FederationInstanceId, FederationThreadSelection, ReadOutpostHostPolicyResponse } from "@pwragent/shared/contracts/federation";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ThreadEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { Pwf3CollectionId as Id, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { collections, type Dispatch, type DomainRead, type Lookup, type Receipt, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ManageAgentNotificationsRequest, ManageAgentNotificationsResponse } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ResolveTranscriptFilesRequest, ResolveTranscriptFilesResponse } from "@pwragent/shared/contracts/settings";
import type { PwrAgentMessagingRequest, PwrAgentMessagingResponse } from "@pwragent/shared/contracts/messaging-tools";
import type { ServiceLinkDeclaration, ServiceThread, ThreadService } from "@pwragent/shared/contracts/federation-services";
import { destinationCall, unpackDestination } from "./pwf3-destinations";
import type { FederationMessagingDestinationOperation, FederationMessagingDestinationResult } from "./federation-messaging-tools";
import { omitUndefinedFields } from "./pwf3-desktop-domain-adapter";

type NativeClient = {
  peer: string;
  read<Q extends DomainRead>(query: Q, signal?: AbortSignal): Promise<import("../app-server/pwf3-domain-dispatch").QueryResult<Q["tag"]>>;
  command(input: Dispatch, signal?: AbortSignal): Promise<Receipt>;
  receipt(lookup: Lookup, signal?: AbortSignal): Promise<Receipt>;
  navigation: Pick<import("./pwf3-navigation-bridge").Pwf3NavigationBridge, "read" | "describe">;
};

function admission(peer: string, requestId: string = randomUUID()) {
  return { owner: peer, requestId, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
}

async function confirmCommand(client: NativeClient, command: Dispatch) {
  const receipt = await client.command(command);
  if (receipt.tag !== command.tag || receipt.outcome !== "completed") {
    throw new Error(`Owner did not confirm ${command.tag} (${receipt.outcome ?? receipt.state}).`);
  }
}

function emptyRev() {
  return new Uint8Array(16);
}

export async function requestNativeResolveTranscriptFiles(
  client: NativeClient,
  request: ResolveTranscriptFilesRequest,
): Promise<ResolveTranscriptFilesResponse> {
  const thread = request.thread
    ? { backend: request.thread.backend, threadId: request.thread.threadId }
    : { backend: "codex", threadId: "files" };
  const result = await client.read({
    tag: "files.resolve",
    selector: {
      thread,
      references: [...request.references],
    },
  });
  return { files: result.files };
}

export async function requestNativeOutpostModels(client: NativeClient, providers: import("./outpost-model-sync").ProxyDeclaration[]) {
  const receipt = await client.command({
    ...admission(client.peer), tag: "outpost.modelSync", target: { owner: client.peer },
    typedInput: { backend: "outpost", model: "providers", providers: omitUndefinedFields(providers) },
  });
  if (receipt.tag !== "outpost.modelSync" || receipt.outcome !== "completed" || !receipt.result?.sync) {
    throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
  }
  return receipt.result.sync;
}

export async function requestNativeOutpostUpdate(client: NativeClient, version: string) {
  const receipt = await client.command({
    ...admission(client.peer), tag: "outpost.update", target: { owner: client.peer },
    typedInput: { version, details: true },
  });
  if (receipt.tag !== "outpost.update" || receipt.outcome !== "completed" || !receipt.result?.installation) {
    throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
  }
  return receipt.result.installation;
}

export async function requestNativeOutpostHostPolicy(
  client: NativeClient,
): Promise<ReadOutpostHostPolicyResponse> {
  const result = await client.read({ tag: "admin.hostPolicy", selector: { facts: true } });
  if (result.enabled !== !!result.facts) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
  return { policy: result.facts ?? null };
}

export async function requestNativeThreadTodoOperation(
  client: NativeClient,
  operation: string,
  request: Record<string, unknown> = {},
): Promise<unknown> {
  const thread: ThreadKey | undefined = typeof request.backend === "string" && typeof request.threadId === "string"
    ? { backend: request.backend, threadId: request.threadId } : undefined;
  const scope = thread
    ? { kind: "thread" as const, thread }
    : typeof request.projectKey === "string"
      ? { kind: "project" as const, projectKey: request.projectKey }
      : { kind: "feed" as const, feedId: "all" };
  const itemId = typeof request.id === "string" ? request.id : typeof request.turnId === "string" ? request.turnId : "item";
  switch (operation) {
    case "listTodos": {
      const schema = collections[Id.THREAD_TODOS];
      const page = await client.navigation.read({
        collection_id: Id.THREAD_TODOS,
        scope_params: encodeValue(schema.scope, scope),
        page_limit: 200,
      }, 30000, AbortSignal.timeout(30000));
      if (!page.ok) throw Object.assign(new Error("Native todo read failed"), page.error);
      if (page.value.kind !== "Page") return { todos: [] };
      const todos = page.value.items.map(raw => {
        const item = decodeValue(schema.item, raw);
        return {
          id: item.id, title: item.title, status: item.status,
          backend: item.thread.backend as AppServerBackendKind, threadId: item.thread.threadId,
          createdAt: 0, updatedAt: 0,
        };
      });
      return { todos };
    }
    case "listReviews": {
      const result = await client.read({ tag: "todo.review", selector: scope });
      return { reviews: result.items.map(r => ({ id: r.reviewId, backend: r.thread.backend, threadId: r.thread.threadId, status: r.status })) };
    }
    case "readReviewAutoFix": {
      if (!thread) throw new CommandError(E.ERR_INVALID_REQUEST);
      const result = await client.read({ tag: "todo.autoFix", selector: thread });
      return { status: { armedTurnIds: result.enabled ? ["armed"] : [], runs: [] } };
    }
    case "listDispatchEnvironments": {
      const target = thread ?? { backend: "codex", threadId: itemId };
      const result = await client.read({ tag: "todo.environment", selector: target });
      return { environments: result.status === "available" ? [{ id: result.id }] : [] };
    }
    case "updateReview": {
      const r = await client.command({
        ...admission(client.peer), tag: "todo.review", target: scope,
        typedInput: { reviewId: itemId, thread: thread ?? { backend: "codex", threadId: itemId }, status: String(request.status ?? "handled"), revision: emptyRev() },
      });
      if (r.outcome !== "completed") throw new Error("Review update was not confirmed.");
      return { review: { id: itemId, status: request.status ?? "handled" } };
    }
    case "resolveTodo": {
      const r = await client.command({
        ...admission(client.peer), tag: "todo.resolve", target: scope,
        typedInput: { itemId, revision: emptyRev() },
      });
      if (r.outcome !== "completed") throw new Error("Todo resolve was not confirmed.");
      return { todo: { id: itemId, status: request.status ?? "done" } };
    }
    case "resolveTodosBatch": {
      const rawItems = Array.isArray(request.items) ? request.items as Array<{ id: string }> : [];
      const r = await client.command({
        ...admission(client.peer), tag: "todo.batch", target: scope,
        typedInput: { items: rawItems.map(i => ({ itemId: i.id, revision: emptyRev() })) },
      });
      if (r.outcome !== "completed") throw new Error("Todo batch resolve was not confirmed.");
      return { todos: rawItems.map(i => ({ id: i.id, status: "done" })) };
    }
    case "setItemChecked": {
      const stepId = typeof request.itemId === "string" ? `${itemId}:${request.itemId}` : itemId;
      const r = await client.command({
        ...admission(client.peer), tag: "todo.check", target: scope,
        typedInput: { itemId: stepId, revision: emptyRev(), checked: Boolean(request.checked) },
      });
      if (r.outcome !== "completed") throw new Error("Todo check was not confirmed.");
      return { todo: { id: itemId } };
    }
    case "setProject": {
      const r = await client.command({
        ...admission(client.peer), tag: "todo.project", target: scope,
        typedInput: { itemId, revision: emptyRev(), projectKey: String(request.projectKey ?? "") },
      });
      if (r.outcome !== "completed") throw new Error("Todo project update was not confirmed.");
      return { todo: { id: itemId } };
    }
    case "setAccess": {
      const r = await client.command({
        ...admission(client.peer), tag: "todo.access", target: scope,
        typedInput: { itemId, revision: emptyRev(), peerId: client.peer, enabled: request.executionMode === "auto" },
      });
      if (r.outcome !== "completed") throw new Error("Todo access update was not confirmed.");
      return { todo: { id: itemId } };
    }
    case "runAction": {
      const r = await client.command({
        ...admission(client.peer), tag: "todo.action", target: scope,
        typedInput: { itemId, revision: emptyRev(), actionId: "run" },
      });
      if (r.outcome !== "completed") throw new Error("Todo action was not confirmed.");
      return { todo: { id: itemId, status: "done" } };
    }
    case "raisePlan": {
      const lines = [String(request.title ?? "Plan"), ...(Array.isArray(request.items) ? request.items.map(String) : [])];
      const r = await client.command({
        ...admission(client.peer), tag: "todo.plan", target: scope,
        typedInput: { itemId: randomUUID(), revision: emptyRev(), plan: lines.join("\n") },
      });
      if (r.outcome !== "completed") throw new Error("Todo plan creation was not confirmed.");
      return { todo: { id: r.requestId, title: `Plan: ${String(request.title ?? "Plan")}`, status: "open" } };
    }
    case "disarmReviewAutoFix": {
      const r = await client.command({
        ...admission(client.peer), tag: "todo.disarm", target: scope,
        typedInput: { itemId, revision: emptyRev() },
      });
      if (r.outcome !== "completed") throw new Error("Disarm was not confirmed.");
      return { disarmed: true, status: { armedTurnIds: [], runs: [] } };
    }
    case "reviewCiDeployment": {
      const env = Array.isArray(request.environments) && request.environments.length ? String(request.environments[0]) : "default";
      const r = await client.command({
        ...admission(client.peer), tag: "todo.deploy", target: scope,
        typedInput: { itemId, revision: emptyRev(), environment: env },
      });
      if (r.outcome !== "completed") throw new Error("Deployment review was not confirmed.");
      return { todo: { id: itemId, status: "done" } };
    }
    default:
      throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
  }
}

export async function requestNativeOperatorQuestionOperation(
  client: NativeClient,
  operation: string,
  request: Record<string, unknown> = {},
): Promise<unknown> {
  const thread: ThreadKey | undefined = typeof request.backend === "string" && typeof request.threadId === "string"
    ? { backend: request.backend, threadId: request.threadId } : undefined;
  switch (operation) {
    case "list": {
      if (thread) {
        const result = await client.read({ tag: "operator.requests", selector: { thread, filter: "all" } });
        return {
          questions: result.items.map(item => ({
            backend: item.thread.backend, threadId: item.thread.threadId,
            messageId: item.requestId, createdAt: Number(item.createdAtMs),
            questions: [{ title: item.text }],
          })),
          serverRequests: [], seenKeys: [],
        };
      }
      const state = await client.read({ tag: "operator.state", selector: { owner: client.peer } });
      return {
        questions: state.typedState.items.map(item => ({
          backend: item.thread.backend, threadId: item.thread.threadId,
          messageId: item.requestId, createdAt: Number(item.createdAtMs),
          questions: [{ title: item.text }],
        })),
        serverRequests: [], seenKeys: [],
      };
    }
    case "listPending": {
      if (thread) {
        const result = await client.read({ tag: "operator.requests", selector: { thread, filter: "pending" } });
        return result.items.map(item => ({
          backend: item.thread.backend, createdAt: Number(item.createdAtMs),
          notification: { method: "item/tool/requestUserInput", params: { threadId: item.thread.threadId, requestId: item.requestId, prompt: item.text } },
        }));
      }
      return [];
    }
    case "listDismissed": {
      if (!thread) return [];
      const result = await client.read({ tag: "operator.requests", selector: { thread, filter: "dismissed" } });
      return result.items.map(item => item.requestId);
    }
    case "reply": {
      if (!thread) throw new CommandError(E.ERR_INVALID_REQUEST);
      const input = Array.isArray(request.input)
        ? (request.input as Array<{ text?: string }>).map(i => i.text ?? "").join("\n")
        : String(request.text ?? "");
      const receipt = await client.command({
        ...admission(client.peer), tag: "operator.reply", target: thread,
        typedInput: { requestId: randomUUID(), text: input },
      });
      if (receipt.outcome !== "completed") throw new Error("Operator reply was not confirmed.");
      return { backend: thread.backend, threadId: thread.threadId, queueStatus: "started", queueEntryId: receipt.queueEntryId ?? receipt.requestId };
    }
    case "markSeen": {
      const keys = Array.isArray(request.keys) ? request.keys.map(String) : [];
      const target = thread ?? { backend: "codex", threadId: "inbox" };
      for (const key of keys) {
        await confirmCommand(client, {
          ...admission(client.peer), tag: "notifications.seen", target, typedInput: { requestId: key },
        });
      }
      return undefined;
    }
    case "dismiss": {
      if (!thread) throw new CommandError(E.ERR_INVALID_REQUEST);
      await confirmCommand(client, {
        ...admission(client.peer), tag: "notifications.dismiss", target: thread,
        typedInput: { requestId: String(request.messageId ?? "") },
      });
      return undefined;
    }
    default:
      throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
  }
}

export async function requestNativeAgentNotifications(
  client: NativeClient,
  request: ManageAgentNotificationsRequest,
): Promise<ManageAgentNotificationsResponse> {
  const target: ThreadKey = { backend: "codex", threadId: "notifications" };
  if (request.action === "dismiss") {
    await confirmCommand(client, {
      ...admission(client.peer), tag: "notifications.dismiss", target, typedInput: { requestId: String(request.id) },
    });
  } else if (request.action === "cancel") {
    await confirmCommand(client, {
      ...admission(client.peer), tag: "notifications.manage", target, typedInput: { requestId: String(request.id), enabled: false },
    });
  } else if (request.action === "dismiss_all" && Array.isArray(request.ids)) {
    for (const ref of request.ids) {
      await confirmCommand(client, {
        ...admission(client.peer), tag: "notifications.dismiss", target, typedInput: { requestId: String(ref.id) },
      });
    }
  }
  const state = await client.read({ tag: "notifications.state", selector: { owner: client.peer } });
  return {
    ok: true,
    snapshot: {
      unread: state.typedState.items.map(item => ({
        id: item.requestId, backend: item.thread.backend as AppServerBackendKind, threadId: item.thread.threadId,
        title: item.text.split("\n")[0] ?? "", body: item.text.split("\n").slice(1).join("\n"),
        deliveredAt: Number(item.createdAtMs), scheduledFor: Number(item.createdAtMs),
      })) as unknown as NonNullable<Extract<ManageAgentNotificationsResponse, { ok: true }>["snapshot"]>["unread"],
      scheduled: [],
      earlier: [],
    },
  };
}

export async function requestNativeResearchOperation(
  client: NativeClient,
  operation: string,
  request: Record<string, unknown> = {},
): Promise<unknown> {
  const runId = typeof request.runId === "string" && request.runId
    ? request.runId
    : typeof request.backend === "string" && typeof request.threadId === "string"
      ? `${request.backend}:${request.threadId}` : "run";
  switch (operation) {
    case "snapshot": {
      const snap = await client.read({ tag: "research.snapshot", selector: { runId } });
      return { runs: [{ id: snap.typedState.id, status: snap.typedState.status, revision: Number(snap.snapshot.seq) }] };
    }
    case "changes": {
      const res = await client.read({ tag: "research.changes", selector: { runId, since: BigInt(Number(request.sinceRevision ?? 0)) } });
      return { items: res.items.map(i => ({ id: i.itemId, title: i.title, summary: i.text, updatedAt: Number(i.updatedAtMs) })) };
    }
    case "events": {
      const res = await client.read({ tag: "research.events", selector: { runId } });
      return { events: res.items.map(i => ({ seq: Number(i.id) || 0, kind: i.status })) };
    }
    case "search": {
      const res = await client.read({ tag: "research.search", selector: { runId, query: String(request.query ?? "") } });
      return { items: res.items.map(i => ({ id: i.itemId, title: i.title, summary: i.text, updatedAt: Number(i.updatedAtMs) })) };
    }
    case "readItem": {
      const item = await client.read({ tag: "research.readItem", selector: { runId, itemId: String(request.itemId ?? "") } });
      return { item: { id: item.itemId, title: item.title, body: item.text, updatedAt: Number(item.updatedAtMs) } };
    }
    case "harnessStatus": {
      const status = await client.read({ tag: "research.harnessStatus", selector: { runId } });
      return { available: status.status === "ready", status: status.status };
    }
    case "harnessCheck": {
      const check = await client.read({ tag: "research.harnessCheck", selector: { runId } });
      return { ok: check.enabled };
    }
    case "listMathosSwarms": {
      const res = await client.read({ tag: "research.listMathosSwarms", selector: {} });
      return { ok: true, swarms: res.items.map(i => ({ session: i.id, swarm: i.name })), truncated: Boolean(res.nextCursor) };
    }
    case "work": {
      const cmd = request.command as { itemId?: string } | undefined;
      await confirmCommand(client, {
        ...admission(client.peer, typeof request.requestId === "string" ? request.requestId : undefined),
        tag: "research.work", target: { runId },
        typedInput: { runId, itemId: cmd?.itemId ?? "item", revision: emptyRev() },
      });
      return { item: { id: cmd?.itemId ?? "item" } };
    }
    case "prepare": {
      const r = await client.command({
        ...admission(client.peer), tag: "research.prepare", target: { runId },
        typedInput: { instructions: String(request.topic ?? request.instructions ?? "") },
      });
      return { intentId: r.requestId };
    }
    case "withdraw": {
      await confirmCommand(client, {
        ...admission(client.peer), tag: "research.withdraw", target: { runId },
        typedInput: { runId, itemId: "run", revision: emptyRev() },
      });
      return undefined;
    }
    case "update": {
      const cmd = request.command as { itemId?: string; title?: string; body?: string } | undefined;
      const r = await client.command({
        ...admission(client.peer, typeof request.requestId === "string" ? request.requestId : undefined),
        tag: "research.update", target: { runId },
        typedInput: {
          runId, itemId: cmd?.itemId ?? "item", title: cmd?.title ?? "", text: cmd?.body ?? "", updatedAtMs: BigInt(Date.now()),
        },
      });
      return { runId, revision: Number(r.updatedAtMs), status: r.outcome ?? "completed" };
    }
    case "harnessStart": {
      const r = await client.command({
        ...admission(client.peer), tag: "research.harnessStart", target: { runId },
        typedInput: { backend: String(request.backend ?? "codex"), model: String(request.model ?? "default") },
      });
      return { runId, revision: Number(r.updatedAtMs), status: r.outcome ?? "completed" };
    }
    case "harnessReconcile": {
      const r = await client.command({
        ...admission(client.peer), tag: "research.harnessReconcile", target: { runId },
        typedInput: { runId, itemId: "reconcile", revision: emptyRev() },
      });
      return { runId, revision: Number(r.updatedAtMs), status: r.outcome ?? "completed" };
    }
    default:
      throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
  }
}

export async function requestNativeResourceCheckout<T>(
  client: NativeClient & { localInstanceId: string },
  rawRequest: unknown,
): Promise<T> {
  const request = decodeCheckoutRequest(rawRequest);
  const signal = AbortSignal.timeout(1500);
  if (request.operation === "perform" || request.operation === "lab_execution") {
    const command = checkoutCommand(client.peer, client.localInstanceId, request);
    const receipt = await client.command({ ...admission(client.peer), ...command }, signal);
    if (receipt.tag !== command.tag || receipt.outcome !== "completed" || !receipt.result || !("authorityOutcome" in receipt.result)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.authorityOutcome as T;
  }
  const { authorityReply: reply } = await client.read({ tag: "checkout.discovery", selector: { authorityQuery: request } }, signal);
  if (!reply || reply.operation !== request.operation) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
  if (reply.operation === "catalog") return reply.page as T;
  return (reply.operation === "read" ? reply.view : reply.status) as T;
}

export async function requestNativeMessagingDestination(
  client: NativeClient,
  operation: FederationMessagingDestinationOperation,
): Promise<FederationMessagingDestinationResult> {
  if (operation.kind === "request" && operation.request.operation === "list_messaging_attachments") {
    return requestNativeMessagingOriginals(client, operation.request);
  }
  const source = operation.kind === "request" ? operation.request.context : operation.context;
  const context = omitUndefinedFields({
    thread: { backend: source.backend, threadId: source.threadId },
    turnId: source.turnId, causalMessagingSource: source.causalMessagingSource,
    causalMessagingAmbiguous: source.causalMessagingAmbiguous, messagingTurn: source.messagingTurn,
  });
  const call = destinationCall(operation);
  if ("query" in call) {
    const response = await client.read({ tag: "messaging.destinations", selector: { lookup: { context, query: call.query } } });
    if (!response.reply) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
    const result = unpackDestination(response.reply);
    if (operation.kind !== "request" && (!("allowed" in result) || (operation.kind === "discover" && result.allowed))) {
      throw new CommandError(E.ERR_INVALID_REQUEST);
    }
    return result;
  }
  const receipt = await client.command({
    ...admission(client.peer), tag: "messaging.deliver",
    target: { platform: "retained", channelId: source.threadId, bindingId: source.backend },
    typedInput: { input: call.action.kind, delivery: { context, action: call.action } },
  });
  if (receipt.tag !== "messaging.deliver" || receipt.outcome !== "completed" || !receipt.result?.reply) {
    throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
  }
  return unpackDestination(receipt.result.reply);
}

export async function requestNativeMessagingOriginals(
  client: NativeClient,
  request: Extract<PwrAgentMessagingRequest, { operation: "list_messaging_attachments" | "export_messaging_attachment" }>,
  receiptId?: string,
): Promise<PwrAgentMessagingResponse> {
  const ctx = omitUndefinedFields({
    thread: { backend: request.context.backend, threadId: request.context.threadId },
    turnId: request.context.turnId,
    causalMessagingSource: request.context.causalMessagingSource,
    causalMessagingAmbiguous: request.context.causalMessagingAmbiguous,
    messagingTurn: request.context.messagingTurn,
  });
  if (request.operation === "list_messaging_attachments") {
    const res = await client.read({
      tag: "messaging.originals",
      selector: omitUndefinedFields({ context: ctx, cursor: request.args.cursor }),
    });
    return {
      ok: true,
      data: {
        attachments: res.items.map(item => ({
          ...item, receivedAt: Number(item.receivedAt), expiresAt: Number(item.expiresAt),
        })),
        ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
      },
    };
  }
  if (!receiptId) throw new CommandError(E.ERR_INVALID_REQUEST);
  const r = await client.command({
    ...admission(client.peer), tag: "messaging.exportOriginal", target: ctx,
    typedInput: { attachmentId: request.args.attachmentId, receiptId },
  });
  if (r.tag !== "messaging.exportOriginal" || r.outcome !== "completed" || !r.result) {
    return { ok: false, error: { code: "forbidden", message: "Original attachment export was not confirmed." } };
  }
  return {
    ok: true,
    data: {
      attachments: [{
        ...r.result, receivedAt: Number(r.result.receivedAt), expiresAt: Number(r.result.expiresAt),
      }],
    },
  };
}

export async function listNativeThreadServers(client: NativeClient, thread: ServiceThread, signal: AbortSignal) {
  const { servers } = await client.read({ tag: "tcp.servers", selector: thread }, signal);
  return servers;
}

export async function stopNativeThreadServer(client: NativeClient, thread: ServiceThread, serverId: string, port: number, timeoutMs: number) {
  const receipt = await client.command({
    ...admission(client.peer), tag: "tcp.stopServer", target: thread, typedInput: { serverId, port },
  }, AbortSignal.timeout(timeoutMs));
  if (receipt.tag !== "tcp.stopServer" || receipt.outcome !== "completed") {
    throw new Error("The owner could not confirm stopping this server. Refresh the thread’s servers.");
  }
}

export async function declareNativeThreadService(client: NativeClient, input: ServiceLinkDeclaration, timeoutMs: number) {
  const { backend, threadId, host, protocol, port } = input;
  let receipt: Receipt;
  try {
    receipt = await client.command({
      ...admission(client.peer), tag: "tcp.declareLink", target: { backend, threadId }, typedInput: { host, protocol, port },
    }, AbortSignal.timeout(timeoutMs));
  } catch (error) {
    // TCP v2 knows the thread but its portable listing omits the address
    // family. Only localhost can use either family. A denial stays final.
    if (host !== "localhost" || (error as { code?: unknown })?.code !== E.ERR_PROFILE_UNSUPPORTED) throw error;
    const services = await listNativeThreadServices(client, { backend, threadId });
    const declared = services.find(service => service.port === port);
    if (!declared) throw error;
    return declared;
  }
  if (receipt.tag !== "tcp.declareLink" || receipt.outcome !== "completed" || !receipt.result
    || receipt.result.ownerInstanceId !== client.peer || receipt.result.threadId !== threadId
    || receipt.result.backend !== backend || receipt.result.port !== port
    || (host !== "localhost" && host !== receipt.result.address)) throw new CommandError(E.ERR_SCOPE_DENIED);
  return receipt.result;
}

export async function listNativeThreadServices(
  client: NativeClient,
  thread: { backend: AppServerBackendKind; threadId: string },
  signal?: AbortSignal,
): Promise<ThreadService[]> {
  const deadline = AbortSignal.timeout(30000);
  const active = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const services: ThreadService[] = [];
  let cursor: Uint8Array | undefined;
  try {
    do {
      const response = await client.read({ tag: "tcp.services", selector: { thread, declarations: true, ...(cursor && { cursor }) } }, active);
      if (!response.declarations || response.declarations.some(s => s.backend !== thread.backend
        || s.threadId !== thread.threadId || s.ownerInstanceId !== client.peer)) throw new CommandError(E.ERR_SCOPE_DENIED);
      services.push(...response.declarations);
      cursor = response.nextCursor;
      if (cursor && (!response.declarations.length || services.length >= 4096)) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
    } while (cursor);
    return services;
  } catch (error) {
    if (services.length || (error as { code?: unknown })?.code !== E.ERR_PROFILE_UNSUPPORTED) throw error;
  }
  // Older service profiles expose only the portable list projection.
  const result = await client.read({ tag: "tcp.services", selector: { thread } }, active);
  const now = Date.now();
  return result.items.map(item => ({
    serviceId: item.serviceId,
    ownerInstanceId: client.peer,
    ownerSessionId: "pwf3",
    address: "127.0.0.1" as const,
    port: item.port,
    name: item.name,
    description: "",
    protocol: "tcp" as const,
    backend: thread.backend,
    threadId: thread.threadId,
    createdAt: now,
    expiresAt: now + 60_000,
  }));
}

export async function leaseNativeThreadService(client: NativeClient, serviceId: string, port: number) {
  const createdAtMs = BigInt(Date.now());
  const receipt = await client.command({
    ...admission(client.peer), tag: "tcp.lease", target: { serviceId },
    typedInput: { port, requestedExpiry: createdAtMs + 60000n },
  });
  if (receipt.tag !== "tcp.lease" || receipt.outcome !== "completed" || !receipt.result) {
    throw new Error("Service lease was not confirmed.");
  }
  return receipt.result;
}

export async function renewNativeThreadService(
  client: NativeClient,
  lease: { serviceId: string; lease: string; port: number; expiresAtMs: bigint },
) {
  const receipt = await client.command({
    ...admission(client.peer), tag: "tcp.renew", target: { serviceId: lease.serviceId },
    typedInput: lease,
  });
  if (receipt.tag !== "tcp.renew" || receipt.outcome !== "completed" || !receipt.result) {
    throw new Error("Service lease renewal was not confirmed.");
  }
  return receipt.result;
}

export async function releaseNativeThreadService(
  client: NativeClient,
  lease: { serviceId: string; lease: string; port: number; expiresAtMs: bigint },
) {
  await confirmCommand(client, {
    ...admission(client.peer), tag: "tcp.release", target: { serviceId: lease.serviceId },
    typedInput: lease,
  });
}

export async function removeNativeThreadService(
  client: NativeClient,
  serviceId: string,
  port: number,
) {
  const lease = await leaseNativeThreadService(client, serviceId, port);
  try {
    await confirmCommand(client, {
      ...admission(client.peer), tag: "tcp.remove", target: { serviceId }, typedInput: lease,
    });
  } catch (error) {
    await releaseNativeThreadService(client, lease).catch(() => undefined);
    throw error;
  }
}

export function createNativeServiceRpc(client: NativeClient, service: ThreadService) {
  const leases = new Map<string, { serviceId: string; lease: string; port: number; expiresAtMs: bigint }>();
  return {
    async request<T>(req: { method: string; params?: unknown }): Promise<T> {
      if (req.method === "services.v1.lease") {
        const result = await leaseNativeThreadService(client, service.serviceId, service.port);
        leases.set(result.lease, result);
        return { leaseId: result.lease } as T;
      }
      const leaseId = (req.params as { leaseId?: string } | undefined)?.leaseId;
      const entry = leaseId ? leases.get(leaseId) : undefined;
      if ((req.method === "services.v1.renew" || req.method === "services.v2.renew") && entry) {
        const renewed = await renewNativeThreadService(client, entry);
        leases.set(renewed.lease, renewed);
        return { ok: true } as T;
      }
      if (req.method === "services.v1.release" && entry) {
        leases.delete(entry.lease);
        await releaseNativeThreadService(client, entry);
        return { ok: true } as T;
      }
      throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
    },
  };
}

type ThreadSubClient = NativeClient & {
  subscribeThread(
    thread: ThreadKey,
    changed: (turn: ThreadEvent) => void,
    failed: (error: unknown) => void,
    acknowledged?: () => void,
  ): { suspend(): void; resume(): Promise<void> };
};

export class NativeEventSubscriptionManager {
  private readonly peers = new Map<FederationInstanceId, Map<string, { suspend(): void }>>();

  constructor(private readonly hooks: {
    onStreamReady(peerId: FederationInstanceId): void;
    onStreamCleared(peerId: FederationInstanceId): void;
    onEvent(event: AgentEvent): void;
  }) {}

  sync(
    peerId: FederationInstanceId,
    client: ThreadSubClient,
    subscription: { eventClasses: ReadonlySet<string>; threadSelection: FederationThreadSelection },
  ): void {
    if (!subscription.eventClasses.has("transcript")
      || subscription.threadSelection.kind !== "threads"
      || subscription.threadSelection.threads.length === 0) {
      this.clear(peerId);
      return;
    }
    const existing = this.peers.get(peerId) ?? new Map<string, { suspend(): void }>();
    const wanted = new Map<string, { backend: AppServerBackendKind; threadId: string }>();
    for (const thread of subscription.threadSelection.threads) {
      wanted.set(JSON.stringify([thread.backend, thread.threadId]), thread);
    }
    for (const [key, sub] of existing) {
      if (!wanted.has(key)) {
        sub.suspend();
        existing.delete(key);
      }
    }
    this.peers.set(peerId, existing);
    for (const [key, thread] of wanted) {
      if (existing.has(key)) continue;
      const sub = client.subscribeThread(
        { backend: thread.backend, threadId: thread.threadId },
        turn => {
          if (this.peers.get(peerId) !== existing || existing.get(key) !== sub) return;
          if (turn.status) {
            this.hooks.onEvent({
              backend: thread.backend,
              federationTarget: { scope: "remote", instanceId: peerId },
              notification: {
                method: turn.status === "inProgress" ? "turn/started" : "turn/completed",
                params: { threadId: thread.threadId, turnId: turn.turnId, turn: { id: turn.turnId, status: turn.status } },
              } as AgentEvent["notification"],
            });
          }
          for (const item of turn.items) {
            if (typeof item.content === "string" && item.content.length > 0
              && item.role === "assistant" && item.origin === "message") {
              this.hooks.onEvent({
                backend: thread.backend,
                federationTarget: { scope: "remote", instanceId: peerId },
                notification: {
                  method: "item/agentMessage/delta",
                  params: {
                    threadId: thread.threadId, turnId: turn.turnId, itemId: item.itemId, delta: item.content,
                  },
                } as AgentEvent["notification"],
              });
            }
          }
        },
        () => {
          if (existing.get(key) === sub) existing.delete(key);
        },
        () => {
          if (existing.get(key) === sub) this.hooks.onStreamReady(peerId);
        },
      );
      existing.set(key, sub);
      void sub.resume().catch(() => {
        if (existing.get(key) === sub) existing.delete(key);
      });
    }
  }

  clear(peerId: FederationInstanceId): void {
    const existing = this.peers.get(peerId);
    if (existing) {
      for (const sub of existing.values()) sub.suspend();
      this.peers.delete(peerId);
    }
    this.hooks.onStreamCleared(peerId);
  }

  clearAll(): void {
    for (const peerId of [...this.peers.keys()]) this.clear(peerId);
  }
}
