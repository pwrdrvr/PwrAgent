import type {
  AppServerToolRequestUserInputNotification,
  AppServerToolRequestUserInputResponse,
} from "@pwragent/shared/contracts/normalized-app-server";

/** At most this many screenshots ride on one questionnaire submission. */
export const MAX_QUESTIONNAIRE_ANSWER_IMAGES = 10;

export type OwnedQuestionnaireAnswerImage = {
  questionId: string;
  path: string;
};

/**
 * Add the operator's screenshots to the answers they belong to. The answer
 * protocol carries only strings, so each question's images become one more
 * answer string naming the files; an agent opens them with its own file
 * tools. Dialects that split option labels from free text read the entry as
 * part of the operator's own answer, never as a chosen option.
 */
export function appendQuestionnaireAnswerImages(
  notification: AppServerToolRequestUserInputNotification,
  response: Record<string, unknown>,
  images: readonly OwnedQuestionnaireAnswerImage[],
): AppServerToolRequestUserInputResponse {
  const current = response as Partial<AppServerToolRequestUserInputResponse>;
  const answers: AppServerToolRequestUserInputResponse["answers"] = {
    ...(current.answers && typeof current.answers === "object" ? current.answers : {}),
  };
  if (images.length === 0) {
    return { ...current, answers };
  }
  if (images.length > MAX_QUESTIONNAIRE_ANSWER_IMAGES) {
    throw new Error(
      `An answer accepts at most ${MAX_QUESTIONNAIRE_ANSWER_IMAGES} screenshots.`,
    );
  }

  const paths = new Map<string, string[]>();
  for (const image of images) {
    const question = notification.params.questions.find(
      (candidate) => candidate.id === image.questionId,
    );
    // Only a question that takes free text can carry a screenshot: a
    // choice-only question has nowhere to put anything but a label.
    if (!question || question.isOther !== true) {
      throw new Error("Screenshots can only be attached to an Other answer.");
    }
    const list = paths.get(image.questionId) ?? [];
    list.push(image.path);
    paths.set(image.questionId, list);
  }

  for (const [questionId, questionPaths] of paths) {
    const existing = Object.prototype.hasOwnProperty.call(answers, questionId)
      ? answers[questionId]?.answers ?? []
      : [];
    const entry = [
      questionPaths.length === 1
        ? "Attached screenshot (open the file to view it):"
        : "Attached screenshots (open each file to view it):",
      ...questionPaths,
    ].join("\n");
    // defineProperty, not assignment: a `__proto__` question id must stay an
    // own key of the answers.
    Object.defineProperty(answers, questionId, {
      configurable: true,
      enumerable: true,
      value: { answers: [...existing, entry] },
      writable: true,
    });
  }
  return { ...current, answers };
}
