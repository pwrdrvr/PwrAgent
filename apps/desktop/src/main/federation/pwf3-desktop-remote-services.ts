import { randomUUID } from "node:crypto";
import type { FederationCapability, FederationInstanceId, FederationPeerSummary, FederationThreadSelection, ReadOutpostHostPolicyResponse } from "@pwragent/shared/contracts/federation";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { HistoryWindow } from "../app-server/pwf3-history-projection";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { Pwf3CollectionId as Id, Pwf3CoreFeature, Pwf3ProfileId, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { collections, type Dispatch, type DomainRead, type Lookup, type Receipt, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ManageAgentNotificationsRequest, ManageAgentNotificationsResponse } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ResolveTranscriptFilesRequest, ResolveTranscriptFilesResponse } from "@pwragent/shared/contracts/settings";
import type { PwrAgentMessagingRequest, PwrAgentMessagingResponse } from "@pwragent/shared/contracts/messaging-tools";
import type { ThreadService } from "@pwragent/shared/contracts/federation-services";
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

function emptyRev() {
  return new Uint8Array(16);
}

// Compact statusFlags bitmask for PeerDirectoryEntry (RFC §8.4, ~90 B/peer).
export const PeerDirFlag = {
  CONNECTED: 1 << 0,
  REMOTE_SHELLS: 1 << 1,
  PORT_FORWARDING: 1 << 2,
  FILE_PUSH: 1 << 3,
  FILE_PULL: 1 << 4,
  GATEWAY: 1 << 5,
  CONTAINED: 1 << 6,
  OUTPOST_SELF_UPDATE: 1 << 7,
  OUTPOST_MODEL_SYNC: 1 << 8,
  OUTPOST_HOST_POLICY: 1 << 9,
  COMPRESSION: 1 << 10,
  HAS_RECEIVER_PERMISSIONS: 1 << 11,
} as const;

const PROFILE_CAPABILITIES: ReadonlyArray<readonly [number, readonly FederationCapability[]]> = [
  [Pwf3ProfileId.NAVIGATION, [
    "navigation_page_deltas_v1", "navigation_group_invalidations", "remote_window", "thread_navigation",
    "remote_project_management_v1", "launchpad_metadata", "federated_search", "pwrsnap_connection",
    "gateway_relay", "peer_directory_split_horizon_v1", "peer_roles_v1", "member_role_declaration_v1",
    "shutdown_notice", "navigation_directory_set_events", "event_subscriptions", "thread_display_bulk_reads",
  ]],
  [Pwf3ProfileId.THREADS_CORE, [
    "thread_detail", "turn_control", "durable_turn_requests_v1", "durable_steer_requests_v1",
    "thread_grouping", "archive_subthread_promotion_v1", "thread_parent_mutation_v1", "thread_settle_snooze",
    "turn_queue_reorder", "turn_queue_pause", "sub_agent_failure_dismissal", "turn_assistant_reply",
    "pending_request_control", "environment_actions", "thread_mcp_connections", "thread_job_monitor_control",
    "thread_handoff", "thread_handoff_continuation_v1", "file_push", "file_pull", "turn_input_blobs",
    "resumable_blobs", "operator_questions", "operator_requests", "agent_notifications",
    "questionnaire_answer_images_v1",
  ]],
  [Pwf3ProfileId.THREAD_TODOS, [
    "thread_todos", "thread_todo_feed", "thread_todo_dispatch_target", "thread_todo_message",
    "thread_todo_start_from_message", "thread_todo_plan", "thread_todo_placement",
    "thread_todo_placement_sibling", "thread_todo_access", "thread_pull_request_auto_fix_v1",
  ]],
  [Pwf3ProfileId.THREAD_DEPENDENCIES, [
    "thread_dependencies_v1", "thread_dependency_provenance_v1", "thread_dependency_notices_v1",
    "thread_dependency_turns_v1", "thread_dependency_holds_v1",
  ]],
  [Pwf3ProfileId.WORKSPACE_GIT, [
    "thread_git_actions_v1", "thread_pr_watch_control_v1", "project_forge_automation",
    "thread_pull_request_merge_v1",
  ]],
  [Pwf3ProfileId.SCHEDULED_ACTIONS, ["scheduled_actions"]],
  [Pwf3ProfileId.MESSAGING, [
    "messaging_route", "messaging_destinations", "messaging_files",
    "messaging_original_attachments_v1", "contained_messaging_upload_v1",
  ]],
  [Pwf3ProfileId.FACTORY, ["factory_federation_v1", "factory_federation_v2"]],
  [Pwf3ProfileId.RESEARCH, ["thread_research"]],
  [Pwf3ProfileId.REALTIME_PTY, ["remote_pty"]],
  [Pwf3ProfileId.REALTIME_TCP, ["service_forward_v1", "service_forward_v2"]],
  [Pwf3ProfileId.RESOURCE_CHECKOUTS, []],
];

export function peerSummaryToDirectoryEntry(peer: FederationPeerSummary): PeerDirectoryEntry {
  const caps = new Set(peer.capabilities);
  const domainProfiles = new Map<number, number>();
  for (const [profileId, group] of PROFILE_CAPABILITIES) {
    if (profileId === Pwf3ProfileId.RESOURCE_CHECKOUTS) {
      if (peer.resourceCheckoutProtocol === 2 || caps.has("factory_federation_v2")) domainProfiles.set(profileId, 1);
      continue;
    }
    if (group.some(cap => caps.has(cap))) {
      domainProfiles.set(profileId, profileId === Pwf3ProfileId.THREADS_CORE ? 2 : 1);
    }
  }
  let statusFlags = 0;
  if (peer.status === "connected") statusFlags |= PeerDirFlag.CONNECTED;
  if (peer.receiverPermissions) {
    statusFlags |= PeerDirFlag.HAS_RECEIVER_PERMISSIONS;
    if (peer.receiverPermissions.remoteShells) statusFlags |= PeerDirFlag.REMOTE_SHELLS;
    if (peer.receiverPermissions.portForwarding) statusFlags |= PeerDirFlag.PORT_FORWARDING;
    if (peer.receiverPermissions.filePush) statusFlags |= PeerDirFlag.FILE_PUSH;
    if (peer.receiverPermissions.filePull) statusFlags |= PeerDirFlag.FILE_PULL;
  }
  if (peer.role === "gateway") statusFlags |= PeerDirFlag.GATEWAY;
  if (peer.permissionRole === "contained") statusFlags |= PeerDirFlag.CONTAINED;
  if (caps.has("outpost_self_update_v1")) statusFlags |= PeerDirFlag.OUTPOST_SELF_UPDATE;
  if (caps.has("outpost_model_sync_v1")) statusFlags |= PeerDirFlag.OUTPOST_MODEL_SYNC;
  if (caps.has("outpost_host_policy_v1")) statusFlags |= PeerDirFlag.OUTPOST_HOST_POLICY;
  if (caps.has("transport_brotli")) statusFlags |= PeerDirFlag.COMPRESSION;
  const coreFeatures = Pwf3CoreFeature.CORE_NATIVE
    | Pwf3CoreFeature.CORE_STREAM_RELAY
    | Pwf3CoreFeature.CORE_PEER_DIR_DELTA
    | Pwf3CoreFeature.CORE_RPC_CANCEL
    | Pwf3CoreFeature.CORE_COLLECTION_DELTA
    | Pwf3CoreFeature.CORE_BULK_RESUME
    | (caps.has("transport_brotli") ? Pwf3CoreFeature.CORE_ZSTD : 0n);
  return {
    peerId: peer.id,
    displayName: peer.label,
    coreFeatures,
    domainProfiles,
    statusFlags,
  };
}

export function directoryEntryToPeerSummary(
  entry: PeerDirectoryEntry,
  stored?: FederationPeerSummary,
): FederationPeerSummary {
  const flags = entry.statusFlags;
  const caps = new Set<FederationCapability>();
  for (const [profileId, group] of PROFILE_CAPABILITIES) {
    if (!entry.domainProfiles.has(profileId)) continue;
    for (const cap of group) caps.add(cap);
  }
  if (flags & PeerDirFlag.OUTPOST_SELF_UPDATE) caps.add("outpost_self_update_v1");
  if (flags & PeerDirFlag.OUTPOST_MODEL_SYNC) caps.add("outpost_model_sync_v1");
  if (flags & PeerDirFlag.OUTPOST_HOST_POLICY) caps.add("outpost_host_policy_v1");
  if ((flags & PeerDirFlag.COMPRESSION) || (entry.coreFeatures & Pwf3CoreFeature.CORE_ZSTD)) caps.add("transport_brotli");
  if (flags & PeerDirFlag.GATEWAY) caps.add("gateway_relay");
  // When no profiles were advertised (minimal test fixture), preserve stored or empty capabilities.
  const capabilities: FederationCapability[] = entry.domainProfiles.size > 0
    ? [...caps]
    : stored?.capabilities ? [...stored.capabilities] : [];
  return {
    ...(stored ?? {}),
    id: entry.peerId,
    label: entry.displayName || stored?.label || entry.peerId,
    role: (flags & PeerDirFlag.GATEWAY) ? "gateway" : (stored?.role ?? "client"),
    status: (flags & PeerDirFlag.CONNECTED) ? "connected" : "disconnected",
    permissionRole: (flags & PeerDirFlag.CONTAINED) ? "contained" : (stored?.permissionRole ?? "full"),
    protocolVersion: 3,
    navigationQueryProtocol: entry.domainProfiles.has(Pwf3ProfileId.NAVIGATION) ? 2 : stored?.navigationQueryProtocol,
    resourceCheckoutProtocol: entry.domainProfiles.has(Pwf3ProfileId.RESOURCE_CHECKOUTS) ? 2 : stored?.resourceCheckoutProtocol,
    capabilities,
    receiverPermissions: (flags & PeerDirFlag.HAS_RECEIVER_PERMISSIONS)
      ? {
        remoteShells: Boolean(flags & PeerDirFlag.REMOTE_SHELLS),
        portForwarding: Boolean(flags & PeerDirFlag.PORT_FORWARDING),
        filePush: Boolean(flags & PeerDirFlag.FILE_PUSH),
        filePull: Boolean(flags & PeerDirFlag.FILE_PULL),
      }
      : stored?.receiverPermissions,
    canRevoke: false,
  };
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

export async function requestNativeOutpostHostPolicy(
  client: NativeClient,
): Promise<ReadOutpostHostPolicyResponse> {
  const result = await client.read({ tag: "admin.hostPolicy", selector: {} });
  return {
    policy: result.enabled ? { memberRole: "full" } as unknown as ReadOutpostHostPolicyResponse["policy"] : null,
  };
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
        await client.command({
          ...admission(client.peer), tag: "notifications.seen", target, typedInput: { requestId: key },
        });
      }
      return undefined;
    }
    case "dismiss": {
      if (!thread) throw new CommandError(E.ERR_INVALID_REQUEST);
      await client.command({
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
    await client.command({
      ...admission(client.peer), tag: "notifications.dismiss", target, typedInput: { requestId: String(request.id) },
    });
  } else if (request.action === "cancel") {
    await client.command({
      ...admission(client.peer), tag: "notifications.manage", target, typedInput: { requestId: String(request.id), enabled: false },
    });
  } else if (request.action === "dismiss_all" && Array.isArray(request.ids)) {
    for (const ref of request.ids) {
      await client.command({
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
      await client.command({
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
      await client.command({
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

export async function requestNativeResourceCheckout<T = unknown>(
  client: NativeClient,
  rawRequest: unknown,
): Promise<T> {
  const request = (rawRequest ?? {}) as Record<string, unknown>;
  const operation = String(request.operation ?? request.kind ?? "");
  if (operation === "catalog" || operation === "discover") {
    const res = await client.read({ tag: "checkout.discovery", selector: {} });
    const views = [];
    for (const item of res.items) {
      const state = await client.read({ tag: "checkout.state", selector: { owner: client.peer, resourceId: item.id } });
      views.push({
        resource: {
          resourceId: item.id, displayName: item.name,
          allocations: state.typedState.allocations.map(a => ({
            allocationId: a.allocationId, generation: Number(a.generation), deadlineAt: Number(a.expiry),
            holder: { kind: "thread", thread: { instanceId: a.holder } },
          })),
        },
      });
    }
    return { version: 1, generation: String(Date.now()), more: false, views } as T;
  }
  const action = (request.action ?? request) as Record<string, unknown>;
  const kind = String(action.kind ?? operation);
  const alloc = {
    allocationId: String(action.allocationId ?? ""),
    authority: client.peer,
    holder: String(action.holder ?? client.peer),
    generation: BigInt(Number(action.generation ?? 0)),
    expiry: BigInt(Number(action.deadlineAt ?? Date.now() + 60000)),
  };
  switch (kind) {
    case "request": {
      const r = await client.command({
        ...admission(client.peer, typeof action.idempotencyKey === "string" ? action.idempotencyKey : undefined),
        tag: "checkout.request", target: { owner: client.peer },
        typedInput: {
          resourceId: String(action.resourceId ?? ""),
          units: Math.max(1, Number(action.units ?? 1)),
          durationMs: BigInt(Math.max(1, Number(action.expectedDurationMs ?? 60000))),
          holder: client.peer,
        },
      });
      if (r.tag !== "checkout.request" || r.outcome !== "completed" || !r.result) throw new Error("Checkout request failed.");
      return { status: "granted", allocation: { allocationId: r.result.allocationId, generation: Number(r.result.generation), deadlineAt: Number(r.result.expiry) } } as T;
    }
    case "extend": {
      const r = await client.command({
        ...admission(client.peer, typeof action.idempotencyKey === "string" ? action.idempotencyKey : undefined),
        tag: "checkout.extend", target: alloc,
        typedInput: { expiry: BigInt(Number(action.deadlineAt ?? Date.now() + 60000)) },
      });
      if (r.tag !== "checkout.extend" || r.outcome !== "completed" || !r.result) throw new Error("Checkout extend failed.");
      return { status: "granted", allocation: { allocationId: r.result.allocationId, generation: Number(r.result.generation), deadlineAt: Number(r.result.expiry) } } as T;
    }
    case "release": {
      await client.command({
        ...admission(client.peer, typeof action.idempotencyKey === "string" ? action.idempotencyKey : undefined),
        tag: "checkout.release", target: alloc, typedInput: {},
      });
      return { status: "ended" } as T;
    }
    case "cancel_request": {
      await client.command({
        ...admission(client.peer, typeof action.idempotencyKey === "string" ? action.idempotencyKey : undefined),
        tag: "checkout.cancel", target: { owner: client.peer },
        typedInput: { requestId: String(action.queueEntryId ?? "") },
      });
      return { status: "cancelled" } as T;
    }
    case "delegate": {
      const r = await client.command({
        ...admission(client.peer, typeof action.idempotencyKey === "string" ? action.idempotencyKey : undefined),
        tag: "checkout.delegate", target: alloc,
        typedInput: { delegate: String(action.delegate ?? client.peer) },
      });
      if (r.tag !== "checkout.delegate" || r.outcome !== "completed" || !r.result) throw new Error("Checkout delegate failed.");
      return { status: "granted", allocation: { allocationId: r.result.allocationId, generation: Number(r.result.generation), deadlineAt: Number(r.result.expiry) } } as T;
    }
    default: {
      const status = await client.read({ tag: "checkout.status", selector: alloc });
      return { status: status.status, allocationId: status.id } as T;
    }
  }
}

export async function requestNativeMessagingDestination(
  client: NativeClient,
  operation: FederationMessagingDestinationOperation,
): Promise<FederationMessagingDestinationResult> {
  if (operation.kind === "discover") {
    const res = await client.read({ tag: "messaging.destinations", selector: {} });
    return { ok: true, data: { destinations: res.items } } as unknown as FederationMessagingDestinationResult;
  }
  if (operation.kind === "request") {
    const req = operation.request as unknown as { platform?: string; channelId?: string; text?: string; input?: string };
    const target = { platform: req.platform ?? "default", channelId: req.channelId ?? "default" };
    const r = await client.command({
      ...admission(client.peer), tag: "messaging.deliver", target,
      typedInput: { input: req.text ?? req.input ?? "" },
    });
    return { ok: r.outcome === "completed", data: {} } as unknown as FederationMessagingDestinationResult;
  }
  const dest = { platform: operation.check.backend, channelId: operation.check.threadId };
  const binding = await client.read({ tag: "messaging.binding", selector: dest });
  return { allowed: binding.status !== "denied" } as unknown as FederationMessagingDestinationResult;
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

export async function listNativeThreadServices(
  client: NativeClient,
  thread: { backend: AppServerBackendKind; threadId: string },
): Promise<ThreadService[]> {
  const result = await client.read({ tag: "tcp.services", selector: { thread } });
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
  await client.command({
    ...admission(client.peer), tag: "tcp.release", target: { serviceId: lease.serviceId },
    typedInput: lease,
  });
}

export async function removeNativeThreadService(
  client: NativeClient,
  serviceId: string,
  port = 1,
) {
  const lease = await leaseNativeThreadService(client, serviceId, port);
  await client.command({
    ...admission(client.peer), tag: "tcp.remove", target: { serviceId }, typedInput: lease,
  });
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
    changed: (turn: HistoryWindow["turns"][number]) => void,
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
      const startedTurns = new Set<string>();
      const sub = client.subscribeThread(
        { backend: thread.backend, threadId: thread.threadId },
        turn => {
          if (turn.items.length === 0) {
            if (startedTurns.has(turn.turnId)) {
              startedTurns.delete(turn.turnId);
              this.hooks.onEvent({
                backend: thread.backend,
                federationTarget: { scope: "remote", instanceId: peerId },
                notification: {
                  method: "turn/completed",
                  params: { threadId: thread.threadId, turn: { id: turn.turnId, status: "completed" } },
                } as AgentEvent["notification"],
              });
            } else {
              startedTurns.add(turn.turnId);
              this.hooks.onEvent({
                backend: thread.backend,
                federationTarget: { scope: "remote", instanceId: peerId },
                notification: {
                  method: "turn/started",
                  params: { threadId: thread.threadId, turn: { id: turn.turnId, status: "inProgress" } },
                } as AgentEvent["notification"],
              });
            }
            return;
          }
          for (const item of turn.items) {
            if (item.role === "system" && item.origin.startsWith("turn/")) {
              startedTurns.delete(turn.turnId);
              const status = item.origin.slice("turn/".length);
              this.hooks.onEvent({
                backend: thread.backend,
                federationTarget: { scope: "remote", instanceId: peerId },
                notification: {
                  method: "turn/completed",
                  params: { threadId: thread.threadId, turn: { id: turn.turnId, status } },
                } as AgentEvent["notification"],
              });
              continue;
            }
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
