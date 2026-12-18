import type { SubmitServerRequestRequest } from "@pwragent/shared/contracts/agent";

/** At most this many screenshots ride on one questionnaire submission. */
export const MAX_QUESTIONNAIRE_ANSWER_IMAGE_UPLOADS = 10;

/**
 * Renderer-to-main bytes for a screenshot on a questionnaire answer.
 * Electron transports the typed array with structured clone; this shape must
 * never be forwarded in a federation JSON-RPC envelope. The main process
 * stages the bytes and sends only path-only images onward.
 */
export type QuestionnaireAnswerImageUpload = {
  questionId: string;
  bytes: Uint8Array;
  mimeType: string;
  name: string;
};

// Deliberately omit `answerImages`: only the main process may mint image
// paths, after staging renderer bytes under the active PwrAgent profile.
export type SubmitServerRequestDispatchRequest =
  Omit<SubmitServerRequestRequest, "answerImages"> & {
    answerImageUploads?: QuestionnaireAnswerImageUpload[];
  };

/** Shown when the thread's owner predates screenshots on answers. */
export const QUESTIONNAIRE_ANSWER_IMAGES_UNSUPPORTED_MESSAGE =
  "The instance running this thread can't receive screenshots on answers yet. Update it, or answer with text only.";
