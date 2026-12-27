import { toolArgsTargetRemoteInstance } from "@pwragent/shared/contracts/rbac";
import { deliveryAction, destinationQuery, destinationReply, mutationFields } from "@pwragent/shared/contracts/pwf3-messaging";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";
import type { PwrAgentMessagingContext } from "@pwragent/shared/contracts/messaging-tools";
import type { FederationMessagingDestinationOperation as Operation, FederationMessagingDestinationResult as Result } from "./federation-messaging-tools";
import { projectReply } from "../app-server/pwf3-reply-drift";
import { omitUndefinedFields } from "./pwf3-desktop-domain-adapter";

type Query = Infer<typeof destinationQuery>;
type Action = Infer<typeof deliveryAction>;
type Reply = Infer<typeof destinationReply>;

export function destinationCall(operation: Operation): { query: Query } | { action: Action } {
  if (operation.kind === "discover") return { query: { kind: "discover", tools: operation.tools.map(({ category, tool }) => ({ category, tool })) } };
  if (operation.kind === "authorize") {
    const { arguments: args, backend, threadId, turnId, tool, category } = operation.check;
    return { query: omitUndefinedFields({
      kind: "authorize" as const, backend, threadId, turnId, tool, category, remote: toolArgsTargetRemoteInstance(args),
      fullAccess: args?.executionMode === "full-access",
      fields: mutationFields.filter(k => args && Object.hasOwn(args, k) && args[k] !== undefined),
    }) };
  }
  const { operation: kind, args } = operation.request;
  if (kind === "send_messaging_file") {
    if (!operation.file) throw new Error("Missing messaging upload receipt");
    const { filename, caption, mediaKind, private: privately } = args;
    return { action: omitUndefinedFields({ kind, filename, caption, mediaKind, private: privately, file: operation.file }) };
  }
  if (operation.file) throw new Error("Unexpected messaging upload receipt");
  const input = omitUndefinedFields({ ...args, kind });
  switch (kind) {
    case "attach_thread_here":
    case "attach_thread_to_surface":
    case "rename_current_messaging_conversation":
    case "send_private_response":
      return { action: deliveryAction.parse(input, "encode", []).value };
    default:
      return { query: destinationQuery.parse(input, "encode", []).value };
  }
}

export function destinationOperation(context: PwrAgentMessagingContext, call: Query | Action): Operation {
  switch (call.kind) {
    case "discover": return { kind: "discover", context, tools: call.tools };
    case "authorize": {
      const { backend, threadId, turnId, category, tool, remote, fields, fullAccess } = call;
      const args: Record<string, unknown> = Object.fromEntries(fields.map(field => [field, true]));
      if (fullAccess) args.executionMode = "full-access";
      if (remote) args.includeRemote = true;
      return { kind: "authorize", context, check: { backend, threadId, turnId, category, tool, arguments: args } };
    }
    case "send_messaging_file": {
      const { kind: operation, file, ...args } = call;
      return { kind: "request", file, request: { operation, context, args: { ...args, path: "" } } };
    }
    case "get_current_location":
    case "get_current_messaging_surface":
    case "inspect_messaging_pdfs":
      return { kind: "request", request: { operation: call.kind, context, args: {} } };
    default: {
      const { kind: operation, ...args } = call;
      // The discriminant and its argument record were decoded together.
      return { kind: "request", request: { operation, context, args } as Extract<Operation, { kind: "request" }>["request"] };
    }
  }
}

export function packDestination(value: Result): Reply {
  if ("allowed" in value) {
    const { allowed, visibleTools, permission, denialReason, rbacNotEnforced, federationPlacementAuthorized } = value;
    return omitUndefinedFields({ kind: "permission", allowed, visibleTools, permission, denialReason, rbacNotEnforced, federationPlacementAuthorized });
  }
  if (!value.ok) return { kind: "error", ...value.error };
  const data = omitUndefinedFields(value.data);
  if ("outcome" in data) {
    if (data.outcome === "renamed") return { kind: "renamed", channel: data.channel, conversation: data.conversation, title: data.title, updatedAt: data.updatedAt };
    if (data.outcome === "delivered") {
      const { outcome: _outcome, ...result } = data;
      return "filename" in result ? { kind: "file", ...result } : { kind: "private", ...result };
    }
    return { kind: "attached", ...data };
  }
  if ("location" in data) return { kind: "location", ...data };
  if ("surfaces" in data) {
    const { eligibleCount, ...result } = data;
    return { kind: "surfaces", ...result, ...(eligibleCount !== null && { eligibleCount }) };
  }
  if ("matches" in data) return { kind: "search", ...data };
  if ("pages" in data) return { kind: "pages", ...data, ...(value.imageContent && {
    images: value.imageContent.map(({ base64, ...rest }) => ({ ...rest, data: Buffer.from(base64, "base64") })),
  }) };
  // Original attachment lists and exports have separate, resource-gated operations.
  return projectReply("messaging.destination", destinationReply, { kind: "inspect", ...data }).value;
}

export function unpackDestination(reply: Reply): Result {
  switch (reply.kind) {
    case "permission": {
      const { kind: _kind, ...result } = reply;
      return result;
    }
    case "error": return { ok: false, error: { message: reply.message, code: reply.code } };
    case "surfaces": {
      const { kind: _kind, ...result } = reply;
      return { ok: true, data: { ...result, eligibleCount: result.eligibleCount ?? null } };
    }
    case "pages": {
      const { kind: _kind, images, ...data } = reply;
      return { ok: true, data, ...(images && {
        imageContent: images.map(({ data: raw, ...rest }) => ({ ...rest, base64: Buffer.from(raw).toString("base64") })),
      }) };
    }
    case "renamed": {
      const { kind: outcome, ...result } = reply;
      return { ok: true, data: { ...result, outcome } };
    }
    case "file":
    case "private": {
      const { kind: _kind, ...result } = reply;
      return { ok: true, data: { ...result, outcome: "delivered" } };
    }
    default: {
      const { kind: _kind, ...data } = reply;
      return { ok: true, data };
    }
  }
}
