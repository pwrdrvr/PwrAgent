import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { FederationOperatorQueueRead, ListOperatorRequestsRequest, ListOperatorRequestsResponse,
  OperatorRequestThread, OperatorServerRequest } from "@pwragent/shared/contracts/operator-requests";
import { localOperatorQuestionOperations } from "../operator-requests/operator-request-runtime";
import type { FederationRouter } from "./federation-router";

type Operations = typeof localOperatorQuestionOperations;
export type OperatorQuestionOperation = keyof Operations;
// Older owners ignore batchThreads and return the first exact thread in the
// original shape. Only an explicit acknowledgement covers the other threads.
export type QueueRead = ListOperatorRequestsRequest & { batchThreads?: OperatorRequestThread[] };
export type QueueReply<T> = T | { batch: "complete"; value: T } | { batch: "split" };
export type OperatorQuestionOperationRequest<K extends OperatorQuestionOperation> =
  K extends "list" | "listPending" ? QueueRead : Parameters<Operations[K]>[0];
export type OperatorQuestionOperationResponse<K extends OperatorQuestionOperation> =
  K extends "list" | "listPending" ? QueueReply<ReturnType<Operations[K]>> : Awaited<ReturnType<Operations[K]>>;

export const FEDERATION_OPERATOR_QUESTION_METHODS = {
  reply: "operatorRequests.reply",
  list: "operatorRequests.list",
  listPending: "operatorRequests.listPending",
  markSeen: "operatorRequests.markSeen",
  listDismissed: "operatorQuestions.listDismissed",
  dismiss: "operatorQuestions.dismiss",
} as const;

export const FEDERATION_OPERATOR_QUESTION_CAPABILITIES: Record<string, FederationCapability> = {
  [FEDERATION_OPERATOR_QUESTION_METHODS.reply]: "turn_control",
  [FEDERATION_OPERATOR_QUESTION_METHODS.list]: "thread_detail",
  [FEDERATION_OPERATOR_QUESTION_METHODS.listPending]: "pending_request_control",
  [FEDERATION_OPERATOR_QUESTION_METHODS.markSeen]: "thread_detail",
  [FEDERATION_OPERATOR_QUESTION_METHODS.listDismissed]: "thread_detail",
  [FEDERATION_OPERATOR_QUESTION_METHODS.dismiss]: "turn_control",
};

// Both carriers serialize these replies as JSON. Stay below the smaller
// 16 MiB legacy wire cap with room for routing, framing and encryption.
const MAX_BATCH_BYTES = 12 * 1024 * 1024;

// Count the envelope payload incrementally. A batch of individually valid
// approvals can exceed even the maximum JS string size if encoded as a unit.
function batchFits(value: ListOperatorRequestsResponse | OperatorServerRequest[], limit: number): boolean {
  const empty = Array.isArray(value) ? [] : { ...value, questions: [], seenKeys: [] };
  let bytes = Buffer.byteLength(JSON.stringify({ batch: "complete", value: empty }));
  for (const rows of Array.isArray(value) ? [value] : [value.questions, value.seenKeys]) {
    bytes += Math.max(0, rows.length - 1); // commas between JSON array entries
    for (const row of rows) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > limit) return false;
    }
  }
  return bytes <= limit;
}

export function registerFederationOperatorQuestionHandlers(router: FederationRouter, maxBatchBytes = MAX_BATCH_BYTES): void {
  for (const operation of Object.keys(FEDERATION_OPERATOR_QUESTION_METHODS) as OperatorQuestionOperation[]) {
    router.registerHandler(FEDERATION_OPERATOR_QUESTION_METHODS[operation], (envelope) => {
      if (operation === "list" || operation === "listPending") {
        const { batchThreads, ...filter } = (envelope.params ?? {}) as QueueRead & FederationOperatorQueueRead;
        const read = localOperatorQuestionOperations[operation];
        if (batchThreads === undefined) {
          const value = read(filter);
          // Preview viewers may still send the old unacknowledged extension.
          // They cannot interpret a split reply. Fail explicitly on overflow.
          if (filter.additionalThreads && !batchFits(value, maxBatchBytes)) throw new Error("Operator queue batch too large.");
          return value;
        }
        const value = read({ ...filter, additionalThreads: batchThreads });
        return batchFits(value, maxBatchBytes) ? { batch: "complete", value } : { batch: "split" };
      }
      const result = (localOperatorQuestionOperations[operation] as (request: unknown) => unknown)(envelope.params ?? {});
      return result ?? null;
    });
  }
}
