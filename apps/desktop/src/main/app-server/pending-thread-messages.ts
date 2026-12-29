import type { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import type {
  PendingThreadMessage,
  PwrAgentThreadInspectionRequest,
  PwrAgentThreadInspectionResponse,
} from "@pwragent/shared/contracts/thread-tools";

type Request = PwrAgentThreadInspectionRequest<"list_pending_thread_messages" | "handle_pending_thread_messages">;
type Report = ReturnType<ThreadTurnQueue["inboundAgentMessages"]> extends Generator<infer T> ? T : never;

function invalid(message: string): PwrAgentThreadInspectionResponse {
  return { ok: false, error: { code: "invalid_arguments", message } };
}

function project({ entry, sender, ...receipt }: Report, offset: number, maxChars: number): PendingThreadMessage | undefined {
  const text = entry.input.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
  if (offset > text.length) return undefined;
  const attachments: PendingThreadMessage["attachments"] = (entry.verifiedAttachments ?? []).slice(0, 8)
    .map(({ name, sizeBytes, sha256 }) => ({ type: "file", name: name.slice(0, 256), sizeBytes, sha256 }));
  let attachmentCount = entry.verifiedAttachments?.length ?? 0;
  for (const item of entry.input) {
    if (item.type === "text") continue;
    attachmentCount++;
    if (attachments.length < 8) attachments.push({
      type: item.type, name: item.name?.slice(0, 256),
      ...("sizeBytes" in item ? { sizeBytes: item.sizeBytes } : {}),
    });
  }
  const end = Math.min(text.length, offset + maxChars);
  return {
    ...receipt, queueEntryId: entry.id, createdAt: entry.createdAt,
    delivery: entry.delivery ? "steer" : "new_turn",
    sender: {
      backend: sender.backend, threadId: sender.threadId, instanceId: sender.instanceId,
      title: sender.title?.slice(0, 240), messageId: sender.messageId, turnId: sender.turnId,
    },
    attachments, attachmentCount,
    text: text.slice(offset, end), textOffset: offset,
    ...(end < text.length ? { nextTextOffset: end } : {}),
  };
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 512;
}

export async function pendingThreadMessages(
  queue: ThreadTurnQueue,
  request: Request,
  compacting: boolean,
  retireCheckpoint: (ids: readonly string[]) => void,
): Promise<PwrAgentThreadInspectionResponse> {
  const { context, args } = request;
  if (!context.turnId || !args || typeof args !== "object" || Array.isArray(args)) return invalid("A calling turn and arguments are required.");
  const messages: PendingThreadMessage[] = [];
  let remaining = 8_000;
  if (request.operation === "list_pending_thread_messages") {
    const { limit = 10, afterQueueEntryId, queueEntryId, textOffset = 0 } = request.args;
    if (Object.keys(args).some(key => !["limit", "afterQueueEntryId", "queueEntryId", "textOffset"].includes(key))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 20
      || !Number.isSafeInteger(textOffset) || textOffset < 0 || (textOffset && !queueEntryId)
      || (afterQueueEntryId !== undefined && (!validId(afterQueueEntryId) || queueEntryId !== undefined))
      || (queueEntryId !== undefined && !validId(queueEntryId))) return invalid("Use limit 1–20, afterQueueEntryId or a queueEntryId with textOffset.");
    let found = !afterQueueEntryId;
    let nextAfterQueueEntryId: string | undefined;
    for (const report of queue.inboundAgentMessages(context)) {
      if (!found) {
        found = report.entry.id === afterQueueEntryId;
        continue;
      }
      if (queueEntryId && report.entry.id !== queueEntryId) continue;
      if (messages.length === limit || remaining === 0) {
        nextAfterQueueEntryId = messages.at(-1)!.queueEntryId;
        break;
      }
      const message = project(report, textOffset, queueEntryId ? remaining : Math.min(remaining, 2_000));
      if (!message) return invalid("textOffset is past the end of this report.");
      if (compacting) message.blockedBy = "compaction";
      messages.push(message);
      remaining -= message.text.length;
      if (queueEntryId) break;
    }
    if (!found || (queueEntryId && !messages.length)) return invalid("This ID is no longer waiting. List again from the beginning.");
    return { ok: true, data: {
      messages, nextAfterQueueEntryId, dispatchInFlight: queue.hasDispatchInFlight(context),
      guidance: "Read only. In-flight input is already claimed and omitted. Use handle_pending_thread_messages with unblocked queueEntryIds. Wait for earlier work or holds to clear. Re-list after changes.",
    } };
  }

  const { action, queueEntryIds } = request.args;
  if (Object.keys(args).some(key => key !== "action" && key !== "queueEntryIds")
    || (action !== "accept" && action !== "dismiss") || !Array.isArray(queueEntryIds)
    || !queueEntryIds.length || queueEntryIds.length > 20 || !queueEntryIds.every(validId)
    || new Set(queueEntryIds).size !== queueEntryIds.length) return invalid("Choose accept or dismiss and 1–20 distinct queueEntryIds.");
  const ids = new Set(queueEntryIds);
  const ordered: string[] = [];
  for (const report of queue.inboundAgentMessages(context)) {
    if (report.blockedBy) break;
    if (!ids.has(report.entry.id)) continue;
    ordered.push(report.entry.id);
    if (action === "accept") {
      const message = project(report, 0, remaining)!;
      if (message.nextTextOffset !== undefined) return invalid("Over 8000 characters. Accept fewer reports or read all pages and dismiss once handled.");
      remaining -= message.text.length;
      messages.push(message);
    }
  }
  if (ordered.length !== ids.size || !await queue.handleInboundAgentMessages(
    { ...context, turnId: context.turnId }, action, ids, retireCheckpoint,
  )) return invalid("Selection changed or blocked. Recheck list_pending_thread_messages. No messages handled.");
  return { ok: true, data: {
    messages, ...(action === "accept" ? { accepted: ordered } : { dismissed: ordered }),
    guidance: "Removed from pending delivery. Re-list before selecting more.",
  } };
}
