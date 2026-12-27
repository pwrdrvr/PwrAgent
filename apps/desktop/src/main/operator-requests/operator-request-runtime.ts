import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import type {
  DismissOperatorQuestionRequest,
  FederationOperatorQueueRead,
  OperatorQuestionThreadRequest,
  MarkOperatorItemsSeenRequest,
} from "@pwragent/shared/contracts/operator-requests";
import { OPERATOR_REQUEST_BATCH_SIZE } from "@pwragent/shared/contracts/operator-requests";
import type { SubmitThreadReplyRequest, SubmitThreadReplyResponse } from "@pwragent/shared/contracts/agent";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { setOpenQuestionSource } from "./open-question-thread-keys";
import { OperatorRequestService } from "./operator-request-service";
import { createOperatorRequestStorage } from "../storage/desktop-operator-request-storage";

let service: OperatorRequestService | undefined;

export function createDesktopOperatorRequestService(
  broadcast: ConstructorParameters<typeof OperatorRequestService>[0]["broadcast"],
): OperatorRequestService {
  return new OperatorRequestService({
    registry: getDesktopBackendRegistry(),
    store: createOperatorRequestStorage(),
    broadcast,
  });
}

export function installOperatorRequestService(current: OperatorRequestService): void {
  service = current;
  setOpenQuestionSource(current);
}

export function disposeOperatorRequestService(): void {
  service?.stop();
  service = undefined;
  setOpenQuestionSource(undefined);
}

function localService(request: OperatorQuestionThreadRequest): OperatorRequestService {
  if (!isAppServerBackendKind(request?.backend)
    || typeof request.threadId !== "string" || !request.threadId
    || request.federationTarget !== undefined) {
    throw new Error("Invalid owner-local question request.");
  }
  if (!service) throw new Error("Operator request service is not ready.");
  return service;
}

function queueService(request: FederationOperatorQueueRead): OperatorRequestService {
  if (request.federationTarget !== undefined
    || (request.backend !== undefined && !isAppServerBackendKind(request.backend))
    || (request.threadId !== undefined && (typeof request.threadId !== "string" || !request.threadId))) {
    throw new Error("Invalid owner-local operator request.");
  }
  if (request.additionalThreads !== undefined) {
    const threads = request.additionalThreads;
    if (!request.backend || !request.threadId || !Array.isArray(threads) || threads.length >= OPERATOR_REQUEST_BATCH_SIZE
      || threads.some(thread => !isAppServerBackendKind(thread?.backend)
        || typeof thread.threadId !== "string" || !thread.threadId)) {
      throw new Error("Invalid operator request thread batch.");
    }
  }
  if (!service) throw new Error("Operator request service is not ready.");
  return service;
}

/** Everything this computer's threads wait on the operator for, without the seen marks. */
export function readLocalOperatorQueue() {
  const current = queueService({});
  return { serverRequests: current.listPending({}), questions: current.listQuestions() };
}

export const localOperatorQuestionOperations = {
  reply: async (request: SubmitThreadReplyRequest): Promise<SubmitThreadReplyResponse> => {
    localService(request);
    const submitted = await getDesktopBackendRegistry().submitThreadReply({
      backend: request.backend, threadId: request.threadId, input: request.input,
    }, "federation");
    return { backend: submitted.entry.backend, threadId: submitted.entry.threadId,
      queueStatus: submitted.status, queueEntryId: submitted.entry.id };
  },
  list: (request: FederationOperatorQueueRead) => {
    const response = queueService(request).list(request);
    return { ...response, serverRequests: [] };
  },
  listPending: (request: FederationOperatorQueueRead) => queueService(request).listPending(request),
  markSeen: (request: MarkOperatorItemsSeenRequest): void => {
    const current = queueService(request);
    if (!Array.isArray(request.keys) || request.keys.length > 500
      || request.keys.some((key) => typeof key !== "string" || key.startsWith("remote-operator:"))) {
      throw new Error("Invalid owner-local seen items.");
    }
    current.markSeen(request.keys);
  },
  listDismissed: (request: OperatorQuestionThreadRequest): string[] =>
    localService(request).listDismissedQuestions(request),
  dismiss: (request: DismissOperatorQuestionRequest): void => {
    const current = localService(request);
    if (typeof request.messageId !== "string" || !request.messageId) {
      throw new Error("Invalid question dismissal request.");
    }
    current.dismissQuestion(request);
  },
};
