import type { QuestionnaireAnswerImage } from "@pwragent/shared/contracts/agent";
import {
  MAX_TURN_INPUT_ATTACHMENT_BYTES,
  stageTurnInputAttachments,
  type TurnInputAttachmentUpload,
} from "../../app-server/turn-input-attachment-files";
import {
  MAX_QUESTIONNAIRE_ANSWER_IMAGE_UPLOADS,
  type QuestionnaireAnswerImageUpload,
} from "../../../shared/questionnaire-answer-images";

type NormalizedUpload = {
  questionId: string;
  upload: TurnInputAttachmentUpload;
};

/** Validate renderer bytes before any of them touch the disk. */
export function normalizeQuestionnaireAnswerImageUploads(
  value: unknown,
): NormalizedUpload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("Invalid answer screenshots.");
  }
  if (value.length > MAX_QUESTIONNAIRE_ANSWER_IMAGE_UPLOADS) {
    throw new Error(
      `An answer accepts at most ${MAX_QUESTIONNAIRE_ANSWER_IMAGE_UPLOADS} screenshots.`,
    );
  }
  return value.map((candidate) => {
    const upload = (candidate && typeof candidate === "object" ? candidate : {}) as Partial<
      Record<keyof QuestionnaireAnswerImageUpload, unknown>
    >;
    if (
      typeof upload.questionId !== "string"
      || upload.questionId.length === 0
      || upload.questionId.length > 512
      || !(upload.bytes instanceof Uint8Array)
      || upload.bytes.byteLength === 0
      || upload.bytes.byteLength > MAX_TURN_INPUT_ATTACHMENT_BYTES
      || typeof upload.mimeType !== "string"
      || upload.mimeType.length > 100
      || !/^image\/[a-z0-9.+-]+$/iu.test(upload.mimeType)
      || typeof upload.name !== "string"
      || upload.name.trim().length === 0
      || upload.name.length > 200
    ) {
      throw new Error("Invalid answer screenshot.");
    }
    return {
      questionId: upload.questionId,
      upload: {
        type: "localImage",
        data: upload.bytes,
        mimeType: upload.mimeType,
        name: upload.name.trim(),
      },
    };
  });
}

/** Stage the screenshots under the active profile and return path-only images. */
export async function stageQuestionnaireAnswerImageUploads(
  value: unknown,
): Promise<QuestionnaireAnswerImage[]> {
  const uploads = normalizeQuestionnaireAnswerImageUploads(value);
  if (uploads.length === 0) return [];
  const staged = await stageTurnInputAttachments(uploads.map((entry) => entry.upload));
  return uploads.map((entry, index) => {
    const image = staged[index];
    if (image?.type !== "localImage") {
      throw new Error("Answer screenshots must stage as images.");
    }
    return { questionId: entry.questionId, image };
  });
}
