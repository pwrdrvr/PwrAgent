import * as work from "@pwragent/shared/contracts/pwf3-owner-work";
import type { ThreadTodoOperation } from "./federation-thread-todos";
import type { OperatorQuestionOperation } from "./federation-operator-questions";
import type { ResearchOperation } from "./federation-research";
import { checkoutCommand, decodeCheckoutRequest } from "./pwf3-checkout-operations";
import { randomUUID } from "node:crypto";
import type { FederationInstanceId, FederationThreadSelection, ReadOutpostHostPolicyResponse } from "@pwragent/shared/contracts/federation";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ThreadEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { ServiceLinkRefusal } from "./federation-services";
import { PWF3_REVIEW_CONTINUATION_VERSION, PWF3_LINK_REFUSAL_VERSION, PWF3_SHORT_LIVED_SERVERS_VERSION, WireErrorCode as E, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { type Dispatch, type DomainRead, type Lookup, type Receipt, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ManageAgentNotificationsRequest, ManageAgentNotificationsResponse } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ResolveTranscriptFilesRequest, ResolveTranscriptFilesResponse } from "@pwragent/shared/contracts/settings";
import type { PwrAgentMessagingRequest, PwrAgentMessagingResponse } from "@pwragent/shared/contracts/messaging-tools";
import type { ServiceLinkDeclaration, ServiceThread, ThreadService } from "@pwragent/shared/contracts/federation-services";
import { destinationCall, unpackDestination } from "./pwf3-destinations";
import type { FederationMessagingDestinationOperation, FederationMessagingDestinationResult } from "./federation-messaging-tools";
import { omitUndefinedFields } from "./pwf3-desktop-domain-adapter";
import { countHistory } from "./pwf3-telemetry";

type NativeClient = {
  peer: string;
  threadsVersion: number;
  read<Q extends DomainRead>(query: Q, signal?: AbortSignal): Promise<import("../app-server/pwf3-domain-dispatch").QueryResult<Q["tag"]>>;
  command(input: Dispatch, signal?: AbortSignal, beforeDispatch?: () => void): Promise<Receipt>;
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

function unsupportedOperation(_operation: never): never {
  throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
}

export async function requestNativeThreadTodoOperation(
  client: NativeClient,
  operation: ThreadTodoOperation,
  request: Record<string, unknown> = {},
): Promise<unknown> {
  const value = omitUndefinedFields(request);
  const steps = client.threadsVersion >= PWF3_REVIEW_CONTINUATION_VERSION ? { nextSteps: true as const } : {};
  if (operation === "disarmReviewAutoFix" && !steps.nextSteps) delete value.displayedStep;
  switch (operation) {
    case "listTodos":
    case "listReviews":
    case "snapshotFeed":
    case "listProjects":
    case "listDispatchEnvironments":
    case "readReviewAutoFix": {
      const selector = work.todoCardsRequest.parse({ kind: operation, value,
        ...(operation === "readReviewAutoFix" && steps) }, "encode", []).value;
      const result = await client.read({ tag: "todo.cards", selector });
      if (result.kind !== operation) throw new CommandError(E.ERR_INVALID_REQUEST);
      let cursor = "cursor" in result && result.cursor;
      const visited = new Set<string>();
      while (cursor) {
        const key = Buffer.from(cursor).toString("hex");
        if (visited.has(key) || visited.size >= 1024) throw new CommandError(E.ERR_CURSOR_EXPIRED);
        visited.add(key);
        const page = await client.read({ tag: "todo.cards", selector: { ...selector, cursor } });
        if (page.kind === "listReviews" && result.kind === "listReviews") result.value.reviews.push(...page.value.reviews);
        else if ((page.kind === "listTodos" || page.kind === "snapshotFeed") && page.kind === result.kind
          && "todos" in result.value) result.value.todos.push(...page.value.todos);
        else throw new CommandError(E.ERR_INVALID_REQUEST);
        cursor = page.cursor;
      }
      return result.value;
    }
    case "updateReview":
    case "resolveTodo":
    case "resolveTodosBatch":
    case "setItemChecked":
    case "setProject":
    case "setAccess":
    case "runAction":
    case "raisePlan":
    case "disarmReviewAutoFix":
    case "reviewCiDeployment":
    case "viewerStart": {
      const typedInput = work.todoChangeRequest.parse({ kind: operation, value }, "encode", []).value;
      const receipt = await client.command({
        ...admission(client.peer), tag: "todo.change",
        target: { owner: client.peer, ...(operation === "disarmReviewAutoFix" && steps) }, typedInput,
      });
      if (receipt.tag !== "todo.change" || receipt.outcome !== "completed" || receipt.result?.kind !== operation) {
        throw new Error(`Owner did not complete ${operation} (${receipt.outcome ?? receipt.state}).`);
      }
      return receipt.result.value;
    }
  }
  return unsupportedOperation(operation);
}

export async function requestNativeOperatorQuestionOperation(
  client: NativeClient,
  operation: OperatorQuestionOperation,
  request: Record<string, unknown> = {},
): Promise<unknown> {
  const { batchThreads, ...filter } = request;
  const value = omitUndefinedFields(batchThreads === undefined ? filter : { ...filter, additionalThreads: batchThreads });
  switch (operation) {
    case "list":
    case "listPending":
    case "listDismissed": {
      const selector = work.operatorQueueRequest.parse({ kind: operation, value }, "encode", []).value;
      const result = await client.read({ tag: "operator.queue", selector }).catch((error: unknown) => {
        if (batchThreads !== undefined && error instanceof Error && "code" in error && error.code === E.ERR_ITEM_TOO_LARGE) return;
        throw error;
      });
      if (!result) return { batch: "split" };
      if (result.kind !== operation) throw new CommandError(E.ERR_INVALID_REQUEST);
      if (batchThreads !== undefined) return { batch: "complete", value: result.value };
      return result.value;
    }
    case "reply":
    case "markSeen":
    case "dismiss": {
      const typedInput = work.operatorRespondRequest.parse({ kind: operation, value }, "encode", []).value;
      const receipt = await client.command({
        ...admission(client.peer), tag: "operator.respond", target: { owner: client.peer, operatorAction: operation }, typedInput,
      });
      if (receipt.tag !== "operator.respond" || receipt.outcome !== "completed" || receipt.result?.kind !== operation) {
        throw new Error(`Owner did not complete ${operation} (${receipt.outcome ?? receipt.state}).`);
      }
      if (operation !== "reply") return;
      return receipt.result.value;
    }
  }
  return unsupportedOperation(operation);
}

export async function requestNativeResearchOperation(
  client: NativeClient,
  operation: ResearchOperation,
  request: Record<string, unknown> = {},
): Promise<unknown> {
  const value = omitUndefinedFields(request);
  switch (operation) {
    case "snapshot":
    case "changes":
    case "events":
    case "search":
    case "readItem":
    case "harnessStatus":
    case "harnessCheck":
    case "listMathosSwarms": {
      const selector = work.researchRecordsRequest.parse({ kind: operation, value }, "encode", []).value;
      const result = await client.read({ tag: "research.records", selector });
      if (result.kind !== operation) throw new CommandError(E.ERR_INVALID_REQUEST);
      return result.value;
    }
    case "prepare":
    case "work":
    case "withdraw":
    case "update":
    case "harnessStart":
    case "harnessReconcile": {
      const typedInput = work.researchApplyRequest.parse({ kind: operation, value }, "encode", []).value;
      const receipt = await client.command({
        ...admission(client.peer), tag: "research.apply", target: { owner: client.peer }, typedInput,
      });
      if (receipt.tag !== "research.apply" || receipt.outcome !== "completed" || receipt.result?.kind !== operation) {
        throw new Error(`Owner did not complete ${operation} (${receipt.outcome ?? receipt.state}).`);
      }
      if (operation === "withdraw") return;
      return receipt.result.value;
    }
  }
  return unsupportedOperation(operation);
}

export async function requestNativeAgentNotifications(
  client: NativeClient,
  request: ManageAgentNotificationsRequest,
): Promise<ManageAgentNotificationsResponse> {
  const operation = request.action;
  const value = omitUndefinedFields(request);
  switch (operation) {
    case "snapshot": {
      const selector = work.notificationsInboxRequest.parse({ kind: operation, value }, "encode", []).value;
      const result = await client.read({ tag: "notifications.inbox", selector });
      if (result.kind !== operation) throw new CommandError(E.ERR_INVALID_REQUEST);
      return result.value;
    }
    case "dismiss":
    case "cancel":
    case "dismiss_all": {
      const typedInput = work.notificationsChangeRequest.parse({ kind: operation, value }, "encode", []).value;
      const receipt = await client.command({
        ...admission(client.peer), tag: "notifications.change", target: { owner: client.peer }, typedInput,
      });
      if (receipt.tag !== "notifications.change" || receipt.outcome !== "completed" || receipt.result?.kind !== operation) {
        throw new Error(`Owner did not complete ${operation} (${receipt.outcome ?? receipt.state}).`);
      }
      return receipt.result.value;
    }
  }
  return unsupportedOperation(operation);
}

function decodeNativeSetupProposal(
  raw: import("@pwragent/shared/contracts/pwf3-schema").Infer<typeof work.setupProposalsReply>["value"]["proposals"][number],
): import("@pwragent/shared/setup-proposal").SetupProposal {
  const decodeChange = (
    change: typeof raw.plan.changes[number],
  ): import("@pwragent/shared/setup-proposal").FactorySetupPlan["changes"][number] => ({
    grant: change.grant,
    setting: change.setting,
    before: change.before,
    after: change.after,
  });
  const decodeReadback = (
    rows: NonNullable<typeof raw.outcome>["readback"],
  ): import("@pwragent/shared/setup-proposal").FactorySetupOutcome["readback"] =>
    rows.map(({ setting, value }) => ({ setting, value }));
  const { optIns, ...planRest } = raw.plan;
  const { outcome, applied, ...proposalRest } = raw;
  return {
    ...proposalRest,
    plan: {
      ...planRest,
      changes: raw.plan.changes.map(decodeChange),
      ...(optIns ? { optIns: optIns.map(decodeChange) } : {}),
    },
    ...(outcome ? { outcome: { ...outcome, readback: decodeReadback(outcome.readback) } } : {}),
    ...(applied ? { applied: { ...applied, readback: decodeReadback(applied.readback) } } : {}),
  };
}

export async function requestNativeSetupProposalsList(
  client: NativeClient,
): Promise<import("@pwragent/shared/setup-proposal").SetupProposalListResponse> {
  const selector = work.setupProposalsRequest.parse({ kind: "list", value: {} }, "encode", []).value;
  const result = await client.read({ tag: "setup.proposals", selector });
  if (result.kind !== "list") throw new CommandError(E.ERR_INVALID_REQUEST);
  return {
    proposals: result.value.proposals.map(decodeNativeSetupProposal),
    ownerNow: result.value.ownerNow,
  };
}

export async function requestNativeSetupProposalDecide(
  client: NativeClient,
  decision: import("@pwragent/shared/setup-proposal").SetupProposalDecision,
): Promise<import("@pwragent/shared/setup-proposal").SetupProposalDecideResponse> {
  const value = omitUndefinedFields(decision);
  const typedInput = work.setupDecideRequest.parse({ kind: decision.action, value }, "encode", []).value;
  const receipt = await client.command({
    ...admission(client.peer),
    tag: "setup.decide",
    target: { owner: client.peer },
    typedInput,
  });
  if (receipt.tag !== "setup.decide" || receipt.outcome !== "completed" || receipt.result?.kind !== decision.action) {
    // Only a receipt of failed or cancelled proves that the owner changed nothing.
    const uncertain = receipt.outcome !== "failed" && receipt.outcome !== "cancelled";
    throw Object.assign(new Error(uncertain
      ? "The owner may have applied this decision. Check the proposal before you decide again."
      : `The owner refused to ${decision.action} this proposal. It may have changed since you opened it.`), { uncertain });
  }
  return {
    proposal: decodeNativeSetupProposal(receipt.result.value.proposal),
    ownerNow: receipt.result.value.ownerNow,
  };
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
  const { servers } = await client.read({
    tag: "tcp.servers", selector: { ...thread, ...(client.threadsVersion >= PWF3_SHORT_LIVED_SERVERS_VERSION && { shortLived: true as const }) },
  }, signal);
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

export async function declareNativeThreadService(
  client: NativeClient & { tcpVersion(): number }, input: ServiceLinkDeclaration, timeoutMs: number, bindRoute?: () => void,
) {
  const { backend, threadId, host, protocol, port } = input;
  const reasons = client.threadsVersion >= 5 && client.tcpVersion() >= PWF3_LINK_REFUSAL_VERSION;
  const target = { backend, threadId, ...(reasons && { refusalReason: true as const }) };
  const command = { ...admission(client.peer), tag: "tcp.declareLink" as const, target, typedInput: { host, protocol, port } };
  const signal = AbortSignal.timeout(timeoutMs);
  // A relay can change during hashing. Only this local, pre-dispatch signal
  // permits rebuilding the command. A wire error can never trigger a resend.
  const routeChanged = new Error("Link profile changed before dispatch.");
  let receipt: Receipt;
  try {
    receipt = await client.command(command, signal, () => {
      if (target.refusalReason && client.tcpVersion() < PWF3_LINK_REFUSAL_VERSION) throw routeChanged;
      bindRoute?.();
    }).catch(error => {
      if (error !== routeChanged) throw error;
      delete target.refusalReason;
      return client.command(command, signal, bindRoute);
    });
  } catch (error) {
    // TCP v2 knows the thread but its portable listing omits the address
    // family. Only localhost can use either family. A denial stays final.
    const failure = error as { code?: E; uncertain?: boolean } | undefined;
    if (target.refusalReason || failure?.uncertain || failure?.code !== E.ERR_PROFILE_UNSUPPORTED || host !== "localhost") {
      // Wire errors can contain arbitrary owner text. Only translate a typed receipt below.
      throw new CommandError(failure?.code ?? E.ERR_INTERNAL, "The owner could not confirm opening this link.");
    }
    const services = await listNativeThreadServices(client, { backend, threadId }).catch(() => {
      throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
    });
    const declared = services.find(service => service.port === port);
    if (!declared) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
    return declared;
  }
  if (receipt.tag !== command.tag || receipt.owner !== command.owner || receipt.requestId !== command.requestId
    || receipt.target.backend !== backend || receipt.target.threadId !== threadId
    || receipt.target.refusalReason !== target.refusalReason) throw new CommandError(E.ERR_SCOPE_DENIED);
  if (receipt.state === "completed" && receipt.outcome === "failed" && target.refusalReason
    && receipt.result && "refusalReason" in receipt.result) {
    throw new ServiceLinkRefusal(receipt.result.refusalReason, port);
  }
  if (receipt.state !== "completed") throw new Error("The owner could not confirm opening this link.");
  if (receipt.outcome !== "completed" || !receipt.result || "refusalReason" in receipt.result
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

export async function leaseNativeThreadService(client: NativeClient, serviceId: string, port: number, checkRoute?: () => void) {
  const createdAtMs = BigInt(Date.now());
  const receipt = await client.command({
    ...admission(client.peer), tag: "tcp.lease", target: { serviceId },
    typedInput: { port, requestedExpiry: createdAtMs + 60000n },
  }, undefined, checkRoute);
  if (receipt.tag !== "tcp.lease" || receipt.outcome !== "completed" || !receipt.result) {
    throw new Error("Service lease was not confirmed.");
  }
  return receipt.result;
}

export async function renewNativeThreadService(
  client: NativeClient,
  lease: { serviceId: string; lease: string; port: number; expiresAtMs: bigint },
  checkRoute?: () => void,
) {
  const receipt = await client.command({
    ...admission(client.peer), tag: "tcp.renew", target: { serviceId: lease.serviceId },
    typedInput: lease,
  }, undefined, checkRoute);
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

export function createNativeServiceRpc(client: NativeClient, service: ThreadService, checkRoute?: () => void) {
  const leases = new Map<string, { serviceId: string; lease: string; port: number; expiresAtMs: bigint }>();
  return {
    async request<T>(req: { method: string; params?: unknown }): Promise<T> {
      if (req.method === "services.v1.lease") {
        const result = await leaseNativeThreadService(client, service.serviceId, service.port, checkRoute);
        leases.set(result.lease, result);
        return { leaseId: result.lease } as T;
      }
      const leaseId = (req.params as { leaseId?: string } | undefined)?.leaseId;
      const entry = leaseId ? leases.get(leaseId) : undefined;
      if ((req.method === "services.v1.renew" || req.method === "services.v2.renew") && entry) {
        const renewed = await renewNativeThreadService(client, entry, checkRoute);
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

type ThreadSubClient = {
  sessionSignal?: AbortSignal;
  subscribeThread(
    thread: ThreadKey,
    changed: (turn: ThreadEvent) => void,
    failed: (error: unknown) => void,
    install: () => void,
    acknowledged: () => void,
    mode: "invalidate",
  ): { suspend(): void; resume(): Promise<void> };
};

export class NativeEventSubscriptionManager {
  private readonly peers = new Map<FederationInstanceId, Map<string, { suspend(): void }>>();
  private readonly routes = new Map<FederationInstanceId, AbortSignal | undefined>();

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
    if (this.peers.has(peerId) && this.routes.get(peerId) !== client.sessionSignal) this.clear(peerId);
    this.routes.set(peerId, client.sessionSignal);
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
      let installed = false;
      let refusals = 0;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const shown = () => this.peers.get(peerId) === existing && existing.get(key) === stream;
      // The viewer asks for a stream only when the threads it shows change.
      // A busy owner can refuse one it would serve a moment later, so ask
      // again here, or the open transcript stays frozen.
      const failed = (error: unknown) => {
        if (!shown()) return;
        const code = typeof error === "number" ? error
          : error instanceof Error && "code" in error && typeof error.code === "number" ? error.code : undefined;
        const transient = code !== undefined && Object.hasOwn(wireRetryable, code) && wireRetryable[code as E];
        if (transient && !client.sessionSignal?.aborted) {
          const delay = Math.min(30_000, 1000 * 2 ** refusals++) * (1 + Math.random() / 2);
          clearTimeout(retry);
          retry = setTimeout(() => {
            if (shown() && !client.sessionSignal?.aborted) void sub.resume().catch(failed);
          }, delay);
          retry.unref?.();
        } else existing.delete(key);
        this.hooks.onStreamCleared(peerId);
      };
      const sub = client.subscribeThread(
        { backend: thread.backend, threadId: thread.threadId },
        turn => {
          if (!shown()) return;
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
        failed,
        () => {
          if (!shown()) return;
          // Count only accepted snapshots. A reset can reinstall the same
          // cursor, and an acknowledgement alone never refreshes history.
          countHistory(installed ? "viewer.reset" : "viewer.install");
          installed = true;
          // A one-turn snapshot cannot replace the renderer's transcript.
          // Invalidate only this thread's cached view before committing its cursor;
          // navigation, todo, and operator streams run on independent PWF3 topics,
          // so keep peer-wide stream readiness intact across thread-scoped SUB_RESETs.
          this.hooks.onEvent({
            backend: thread.backend, federationTarget: { scope: "remote", instanceId: peerId },
            notification: {
              method: "federation/eventStream/changed",
              params: {
                instanceId: peerId,
                epoch: randomUUID(),
                threadId: thread.threadId,
                navigationContinuous: true,
                fullNavigationContinuous: true,
              },
            },
          });
        },
        () => {
          if (!shown()) return;
          refusals = 0;
          this.hooks.onStreamReady(peerId);
        },
        "invalidate",
      );
      const stream = {
        suspend() {
          clearTimeout(retry);
          sub.suspend();
        },
      };
      existing.set(key, stream);
      void sub.resume().catch(failed);
    }
  }

  clear(peerId: FederationInstanceId): void {
    this.routes.delete(peerId);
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
