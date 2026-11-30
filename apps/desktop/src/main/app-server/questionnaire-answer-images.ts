import type {
  AppServerToolRequestUserInputNotification,
  AppServerToolRequestUserInputQuestion,
  AppServerToolRequestUserInputResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import { questionnaireAnswerStrings, validateExclusiveQuestionnaireAnswer } from "../questionnaire-answer";

/** At most this many screenshots ride on one questionnaire submission. */
export const MAX_QUESTIONNAIRE_ANSWER_IMAGES = 10;

export type OwnedQuestionnaireAnswerImage = {
  questionId: string;
  path: string;
};

export function validateQuestionnaireAnswers(
  notification: AppServerToolRequestUserInputNotification,
  response: Record<string, unknown>,
  screenshotQuestions?: ReadonlySet<string>,
): void {
  const { answers } = response as Partial<AppServerToolRequestUserInputResponse>;
  if (!answers || typeof answers !== "object" || !Array.isArray(notification.params.questions)) return;
  for (const question of notification.params.questions) {
    if (!question.otherAnswerExclusive || !Object.hasOwn(answers, question.id)) continue;
    const answer = answers[question.id];
    const labels = new Set(question.options?.map((option) => option.label.trim()));
    validateExclusiveQuestionnaireAnswer(
      answer,
      questionnaireAnswerStrings(answer),
      (value) => labels.has(value),
      screenshotQuestions?.has(question.id),
    );
  }
}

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
  validateQuestionnaireAnswers(notification, response, new Set(images.map((image) => image.questionId)));
  if (images.length === 0) {
    return { ...current, answers };
  }
  if (images.length > MAX_QUESTIONNAIRE_ANSWER_IMAGES) {
    throw new Error(
      `An answer accepts at most ${MAX_QUESTIONNAIRE_ANSWER_IMAGES} screenshots.`,
    );
  }

  const byQuestion = new Map<string, { question: AppServerToolRequestUserInputQuestion; paths: string[] }>();
  for (const image of images) {
    const group = byQuestion.get(image.questionId);
    if (group) {
      group.paths.push(image.path);
      continue;
    }
    const question = notification.params.questions.find(
      (candidate) => candidate.id === image.questionId,
    );
    // Only a question that takes free text can carry a screenshot: a
    // choice-only question has nowhere to put anything but a label.
    if (!question || question.isOther !== true) {
      throw new Error("Screenshots can only be attached to an Other answer.");
    }
    byQuestion.set(image.questionId, { question, paths: [image.path] });
  }

  for (const [questionId, { question, paths }] of byQuestion) {
    const existing = Object.prototype.hasOwnProperty.call(answers, questionId)
      ? answers[questionId]?.answers ?? []
      : [];
    const labels = new Set(question.options?.map((option) => option.label.trim()));
    const heading = paths.length === 1
      ? "Attached screenshot (open the file to view it)"
      : "Attached screenshots (open each file to view it)";
    const fileList = paths.join("\n");
    let entry = `${heading}:\n${fileList}`;
    // A provider can supply arbitrary option labels. Keep this entry free text
    // even if one of those labels is identical to the generated entry.
    for (let number = 2; !question.otherAnswerExclusive && labels.has(entry.trim()); number += 1) {
      entry = `${heading} (${number}):\n${fileList}`;
    }
    // defineProperty, not assignment: a `__proto__` question id must stay an
    // own key of the answers.
    Object.defineProperty(answers, questionId, {
      configurable: true,
      enumerable: true,
      value: { answers: [...existing, entry], ...(question.otherAnswerExclusive ? { kind: "text" } : {}) },
      writable: true,
    });
  }
  return { ...current, answers };
}
