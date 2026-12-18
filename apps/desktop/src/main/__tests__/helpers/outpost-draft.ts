import type { StartTurnResponse } from "@pwragent/shared/contracts/agent";
import type { OutpostViewer } from "./outpost-daemon";

export async function draftTurnId(viewer: OutpostViewer, receipt: StartTurnResponse, signal?: AbortSignal) {
  // A queued receipt puts the queue entry ID in turnId until dispatch.
  if (receipt.queueStatus !== "queued") return receipt.turnId;
  const started = await waitForDraftEvent(viewer, receipt, "started", signal);
  if (!started.turnId) throw new Error("Queue dispatch did not identify the provider turn");
  return started.turnId;
}

export async function waitForDraftEvent(
  viewer: OutpostViewer,
  receipt: StartTurnResponse,
  status: "started" | "terminal",
  signal?: AbortSignal,
) {
  if (!receipt.queueEntryId) throw new Error("Missing draft queue entry ID");
  const { notification } = await viewer.waitForEvent("thread/turnQueue/updated", ({ backend, notification }) =>
    backend === receipt.backend && notification.method === "thread/turnQueue/updated"
    && notification.params.threadId === receipt.threadId && notification.params.queueEntryId === receipt.queueEntryId
    && notification.params.status === status, signal);
  if (notification.method !== "thread/turnQueue/updated") throw new Error("Expected a queue update");
  return notification.params;
}
