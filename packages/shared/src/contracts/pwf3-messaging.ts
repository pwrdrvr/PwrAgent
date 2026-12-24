import { backend } from "./pwf3-navigation-fields";
import { array, bool, bytes, enumeration as one, literal as lit, optional as opt, struct as row, tagged, text, u32, u53 } from "./pwf3-schema";
import { PWRAGENT_MESSAGING_ERROR_CODES } from "./messaging-tools";

const id = text(512, 1);
const label = text(4096);
const body = text(32768);
const category = one("automation_inspection", "thread_inspection", "forge", "app_management",
  "thread_orchestration", "messaging_context", "federation_placement", "mcp_connections", "star_map");
const tool = text(96, 1);
const mode = one("default", "auto", "full-access");
const targetKind = one("thread", "agent_thread");
const route = {
  backend, threadId: id, instanceId: opt(id), includeRemote: opt(bool),
  placement: opt(one("auto", "new_child", "current_conversation")),
};
const attach = { ...route, targetKind: opt(targetKind), title: opt(label) };
const attachmentId = id;

// Only policy-relevant facts cross for permission checks. No tool arguments,
// provider credentials, receiver identity or receiver-local role on the wire.
export const mutationFields = [
  "title", "model", "serviceTier", "reasoningEffort", "fastMode", "executionMode", "projectPath", "archive",
  "pinned", "unread", "locked", "lockNote", "settled", "parentThreadId", "parentBackend", "detachFromParent",
] as const;
export const destinationQuery = tagged("kind", 1, [
  ["discover", row({ kind: lit("discover"), tools: array(row({ category, tool }), 512) })],
  ["authorize", row({ kind: lit("authorize"), backend, threadId: id, turnId: opt(id), category, tool,
    remote: bool, fullAccess: bool, fields: array(one(...mutationFields), mutationFields.length) })],
  ["get_current_location", row({ kind: lit("get_current_location") })],
  ["get_current_messaging_surface", row({ kind: lit("get_current_messaging_surface") })],
  ["list_messaging_surfaces", row({ kind: lit("list_messaging_surfaces"), ...route, limit: opt(u32), cursor: opt(label) })],
  ["inspect_messaging_pdfs", row({ kind: lit("inspect_messaging_pdfs") })],
  ["search_messaging_pdf_text", row({ kind: lit("search_messaging_pdf_text"), attachmentId,
    pageEnd: opt(u32), pageStart: opt(u32), query: body })],
  ["render_messaging_pdf_pages", row({ kind: lit("render_messaging_pdf_pages"), attachmentId, pageNumbers: array(u32, 128) })],
] as const);

export const deliveryAction = tagged("kind", 1, [
  ["attach_thread_here", row({ kind: lit("attach_thread_here"), ...attach })],
  ["attach_thread_to_surface", row({ kind: lit("attach_thread_to_surface"), ...attach,
    surfaceSelector: opt(label), selection: opt(one("causal", "sole_eligible")), expectedRevision: opt(id), idempotencyKey: opt(id) })],
  ["rename_current_messaging_conversation", row({ kind: lit("rename_current_messaging_conversation"), title: label })],
  ["send_private_response", row({ kind: lit("send_private_response"), awaitReply: opt(bool),
    replyInstructions: opt(body), replyOptions: opt(array(row({ label, text: body }), 64)), text: body })],
  ["send_messaging_file", row({ kind: lit("send_messaging_file"), filename: opt(label), caption: opt(body),
    mediaKind: opt(one("document", "image", "auto")), private: opt(bool),
    file: row({ path: label, sizeBytes: u53, sha256: text(64, 64) }) })],
] as const);

const channel = one("telegram", "discord", "slack", "mattermost", "feishu", "googlechat", "msteams",
  "matrix", "irc", "imessage", "signal", "whatsapp", "line", "zalo", "nextcloud-talk", "synology-chat",
  "twitch", "nostr", "qqbot", "bluebubbles", "tlon", "voice-call", "custom");
const actor = row({ platformUserId: id, displayName: opt(label), username: opt(label), isBot: opt(bool) });
const conversation = row({ id, kind: one("dm", "channel", "thread", "topic"), parentId: opt(id),
  parentConversationId: opt(id), workspaceId: opt(id), title: opt(label), parentTitle: opt(label), ancestorTitle: opt(label) });
const binding = row({ id, backend, threadId: id, targetKind, displayName: opt(label),
  thread: opt(row({ title: label, titleSource: one("explicit", "derived", "fallback"), projectKey: opt(label),
    gitBranch: opt(label), model: opt(id), executionMode: opt(mode), agentName: opt(label) })) });
const management = row({ operation: one("create_child", "close", "reopen", "delete"), supported: bool,
  missingPermission: opt(label), reason: opt(label) });
const location = row({
  actor: opt(actor), binding: opt(binding), channel, conversation,
  conversationCapabilities: row({ rename: row({ allowed: bool, supported: bool }) }),
  managedConversation: row({ canCreateChild: bool, operation: opt(management), operations: array(management, 4),
    outcome: one("ok", "unsupported", "failed"), errorMessage: opt(label), providerSupportsCreation: bool, updatedAt: opt(u53) }),
  outboundAttachments: row({ maxUploadBytes: opt(u53), supportsFileUpload: bool, supportsImageUpload: bool }),
});
const dimensions = { height: u32, width: u32 };
const pageNumber = u32;
const name = label;
const mimeType = id;
export const destinationReply = tagged("kind", 1, [
  ["permission", row({ kind: lit("permission"), allowed: bool, visibleTools: opt(array(tool, 512)),
    permission: opt(label), denialReason: opt(one("ambiguous_messaging_source", "unverified_messaging_source")),
    rbacNotEnforced: opt(lit(true)), federationPlacementAuthorized: opt(lit(true)) })],
  ["error", row({ kind: lit("error"), code: one(...PWRAGENT_MESSAGING_ERROR_CODES), message: body })],
  ["location", row({ kind: lit("location"), location })],
  ["renamed", row({ kind: lit("renamed"), channel, conversation, title: label, updatedAt: u53 })],
  ["private", row({ kind: lit("private"), awaitingReply: opt(bool), channel, deliveredAt: u53, recipient: actor })],
  ["file", row({ kind: lit("file"), channel, conversation, deliveredAt: u53, filename: label, mediaKind: one("document", "image"),
    mimeType, private: bool, recipient: opt(actor), sizeBytes: u53 })],
  ["attached", row({ kind: lit("attached"), binding, channel, conversation, createdConversation: opt(conversation), location,
    outcome: one("attached", "created_and_attached"), placement: one("new_child", "current_conversation") })],
  ["surfaces", row({ kind: lit("surfaces"), surfaces: array(row({ surfaceSelector: label, revision: id, location,
    lastUserInteractionAt: u53, provenance: one("causal_request", "last_human_interaction"), route: one("binding", "default") }), 200),
    eligibleCount: opt(u32), countIsComplete: bool, nextCursor: opt(label), recommendedSurfaceSelector: opt(label),
    selectionReason: one("causal_request", "sole_eligible", "ambiguous", "none", "unavailable") })],
  ["inspect", row({ kind: lit("inspect"), attachments: array(row({ attachmentId, name, sizeBytes: u53, pageCount: u32,
    firstPage: row({ ...dimensions, renderHeight: u32, renderWidth: u32 }), renderLimits: row({ maxEncodedBytes: u53,
      maxPageEncodedBytes: u53, maxPages: u32, maxPagePixels: u53, maxPixels: u53, maxWireBytes: u53 }) }), 200) })],
  ["search", row({ kind: lit("search"), attachmentId, matches: array(row({ pageNumber, snippet: body }), 512),
    pageEnd: u32, pageStart: u32, query: body, totalPageCount: u32 })],
  ["pages", row({ kind: lit("pages"), attachmentId, alreadySuppliedPageNumbers: array(u32, 1000), name,
    pages: array(row({ ...dimensions, pageNumber }), 128),
    images: opt(array(row({ data: bytes(4194304), mimeType, pageNumber }), 128)) })],
] as const);
