import { useCallback, useState } from "react";
import type { ForgeApprovalRememberOptionId } from "@pwragent/shared/contracts/forge-agent-tools";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodoMergeMethod } from "@pwragent/shared/contracts/thread-todos";
import { buildPendingRequestResponse, type PendingRequestAction } from "@pwragent/shared/pending-request-response";
import type { DesktopApi } from "../../lib/desktop-api";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { cleanComposerErrorMessage } from "../composer/composer-error-message";
import {
  buildMcpElicitationResponse,
  type McpApprovalPersistence,
  type PendingMcpInteractionState,
} from "./mcp-elicitation";
import { buildQuestionnaireResponse, type PendingQuestionnaireState } from "./questionnaire";
import { imageDataUrlToBytes } from "../../lib/image-normalization";
import type { QuestionnaireAnswerImageUpload } from "../../../../shared/questionnaire-answer-images";

type RequestResponse = Parameters<NonNullable<DesktopApi["submitServerRequest"]>>[0]["response"];

type PendingRequestError = {
  message: string;
  request?: { threadKey: string | undefined; id: string };
};

export function usePendingRequestControls({
  desktopApi,
  thread,
  pendingRequest,
  pendingUserInput,
  pendingMcpInteraction,
  clearPendingRequest,
  updatePendingUserInput,
  updatePendingMcpInteraction,
}: {
  desktopApi?: DesktopApi;
  thread?: NavigationThreadSummary;
  pendingRequest?: AppServerPendingRequestNotification;
  pendingUserInput?: PendingQuestionnaireState;
  pendingMcpInteraction?: PendingMcpInteractionState;
  clearPendingRequest: (requestId: string, nextStatus?: string) => void;
  updatePendingUserInput?: (
    requestId: string,
    updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState,
  ) => void;
  updatePendingMcpInteraction?: (
    requestId: string,
    updater: (state: PendingMcpInteractionState) => PendingMcpInteractionState,
  ) => void;
}) {
  const [pendingRequestBusy, setPendingRequestBusy] = useState(false);
  const [error, setError] = useState<PendingRequestError>();
  const threadKey = thread ? threadSummaryIdentityKey(thread) : undefined;
  const pendingRequestError = !error?.request || (
    error.request.threadKey === threadKey
    && (error.request.id === pendingRequest?.params.requestId
      || error.request.id === pendingUserInput?.requestId
      || error.request.id === pendingMcpInteraction?.requestId)
  ) ? error?.message : undefined;
  // The thread view also reports errors for replies to asynchronous
  // questions, which do not have a pending server request.
  const setPendingRequestError = useCallback((message?: string) => {
    setError(message === undefined ? undefined : { message });
  }, []);

  async function submitRequest(
    requestId: string,
    turnId: string | null | undefined,
    buildResponse: () => RequestResponse,
    nextStatus?: string,
    buildImageUploads?: () => Promise<QuestionnaireAnswerImageUpload[]>,
  ): Promise<boolean> {
    const request = { threadKey, id: requestId };
    if (!desktopApi?.submitServerRequest || !thread) {
      setError({ request, message: "Desktop bridge is missing submitServerRequest()." });
      return false;
    }

    setPendingRequestBusy(true);
    setError(undefined);
    try {
      // Await only a real builder: an approval keeps calling the bridge in
      // the same tick, so a fast rejection still lands on its own request.
      const answerImageUploads = buildImageUploads ? await buildImageUploads() : undefined;
      await desktopApi.submitServerRequest({
        backend: thread.source,
        federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
        threadId: thread.id,
        turnId: typeof turnId === "string" ? turnId : undefined,
        requestId,
        response: buildResponse(),
        ...(answerImageUploads?.length ? { answerImageUploads } : {}),
      });
      clearPendingRequest(requestId, nextStatus);
      return true;
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      setError({ request, message: cleanComposerErrorMessage(rawMessage) || rawMessage });
      return false;
    } finally {
      setPendingRequestBusy(false);
    }
  }

  /** Resolves true once the owner took the answer; a failure shows as the request's error. */
  async function onRespondToPendingRequest(action: PendingRequestAction): Promise<boolean> {
    if (!pendingRequest) {
      return false;
    }

    const continuesTurn =
      action.decision === "accept" ||
      action.decision === "accept_for_session" ||
      action.decision === "accept_with_execpolicy_amendment" ||
      action.decision === "apply_network_policy_amendment";
    return await submitRequest(
      pendingRequest.params.requestId,
      pendingRequest.params.turnId,
      () => buildPendingRequestResponse(pendingRequest, action),
      continuesTurn ? "Thinking" : undefined,
    );
  }

  async function onSubmitPendingMcpInteraction(
    state: PendingMcpInteractionState,
    action: "accept" | "decline" | "cancel",
    persist?: McpApprovalPersistence,
    remember?: ForgeApprovalRememberOptionId,
    mergeMethod?: ThreadTodoMergeMethod,
    projectGrant?: boolean,
  ): Promise<void> {
    await submitRequest(
      state.requestId,
      state.turnId,
      () => buildMcpElicitationResponse(state, action, persist, remember, mergeMethod, projectGrant),
      action === "accept" && state.turnId ? "Thinking" : undefined,
    );
  }

  return {
    pendingRequestError,
    setPendingRequestBusy,
    setPendingRequestError,
    transcriptControls: {
      pendingRequestBusy,
      onRespondToPendingRequest,
      onSubmitPendingMcpInteraction,
      onPendingMcpInteractionChange: (state: PendingMcpInteractionState) => {
        updatePendingMcpInteraction?.(state.requestId, () => state);
      },
      onPendingUserInputChange: (state: PendingQuestionnaireState) => {
        updatePendingUserInput?.(state.requestId, () => state);
      },
      onPendingUserInputUpdate: (
        requestId: string,
        updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState,
      ) => {
        updatePendingUserInput?.(requestId, updater);
      },
      onSubmitPendingUserInput: async (state: PendingQuestionnaireState) => {
        await submitRequest(
          state.requestId,
          state.turnId,
          () => buildQuestionnaireResponse(state),
          "Thinking",
          async () => await questionnaireImageUploads(state),
        );
      },
    },
  };
}

/** Bytes for main to stage; only main names the files an agent receives. */
async function questionnaireImageUploads(
  state: PendingQuestionnaireState,
): Promise<QuestionnaireAnswerImageUpload[]> {
  const questionIds = new Set(state.questions.map((question) => question.id));
  return await Promise.all(
    (state.images ?? [])
      .filter((image) => questionIds.has(image.questionId))
      .map(async (image) => ({
        questionId: image.questionId,
        bytes: await imageDataUrlToBytes(image.dataUrl, image.mimeType),
        mimeType: image.mimeType,
        name: image.name,
      })),
  );
}
