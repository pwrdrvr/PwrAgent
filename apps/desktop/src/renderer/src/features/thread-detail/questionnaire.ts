import type {
  AppServerToolRequestUserInputNotification,
  AppServerToolRequestUserInputResponse,
  PendingRequestSubAgentOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import { questionnairePreview } from "@pwragent/shared/questionnaire-preview";
import { readPendingRequestSubAgent } from "@pwragent/shared/pending-request-response";

export type PendingQuestionnaireOption = {
  key: string;
  label: string;
  description: string;
  recommended: boolean;
  preview?: string;
};

export type PendingQuestionnaireQuestion = {
  id: string;
  header: string;
  question: string;
  options: PendingQuestionnaireOption[];
  allowFreeform: boolean;
  otherAnswerExclusive?: true;
  /** Any number of options may be chosen, beside an Other answer. */
  multiSelect?: boolean;
  secret: boolean;
};

export type PendingQuestionnaireAnswer =
  | {
      kind: "option";
      optionKey: string;
      value: string;
    }
  | {
      kind: "text";
      value: string;
    }
  | {
      kind: "multi";
      /** In the order the options are listed, not the order they were picked. */
      optionKeys: string[];
      text: string;
    };

export type PendingQuestionnairePhase = "answering" | "review" | "submitted";

/**
 * A screenshot on a question's Other answer. The answer protocol carries only
 * text, so on submit the owner keeps the image as a file and names it in the
 * answer. Held as a data URL so the preview needs no object URL to release.
 */
export type PendingQuestionnaireImage = {
  id: string;
  questionId: string;
  name: string;
  mimeType: string;
  dataUrl: string;
};

/** Matches the owner's per-submission limit. */
export const MAX_QUESTIONNAIRE_IMAGES = 10;

export type PendingQuestionnaireState = {
  method: "item/tool/requestUserInput";
  requestId: string;
  threadId: string;
  turnId?: string;
  itemId?: string;
  questions: PendingQuestionnaireQuestion[];
  currentIndex: number;
  phase: PendingQuestionnairePhase;
  answers: Array<PendingQuestionnaireAnswer | null>;
  /** Screenshots across every question, in the order they were added. */
  images?: PendingQuestionnaireImage[];
  /** The sub-agent that asked, when the question waits on the thread that owns it. */
  subAgent?: PendingRequestSubAgentOrigin;
};

export function createQuestionnaireState(
  request: AppServerToolRequestUserInputNotification
): PendingQuestionnaireState | undefined {
  const questions = request.params.questions
    .map((question): PendingQuestionnaireQuestion | undefined => {
      const rawOptions = Array.isArray(question.options) ? question.options : [];
      const options: PendingQuestionnaireOption[] = [];
      for (const option of rawOptions) {
        const label = trimString(option.label);
        if (!label) {
          continue;
        }

        const preview = questionnairePreview(option.preview);
        options.push({
          ...(preview ? { preview } : {}),
          key: String.fromCharCode(65 + options.length),
          label,
          description: trimString(option.description),
          recommended: /\(recommended\)/i.test(label),
        });
      }
      const allowFreeform = question.isOther === true;

      if (options.length === 0 && !allowFreeform) {
        return undefined;
      }

      const prompt = trimString(question.question);
      const header = trimString(question.header);
      const id = trimString(question.id);
      if (!id || (!prompt && !header)) {
        return undefined;
      }

      return {
        id,
        header,
        question: prompt || header,
        options,
        allowFreeform,
        ...(question.otherAnswerExclusive ? { otherAnswerExclusive: true } : {}),
        multiSelect: question.multiSelect === true && options.length > 0,
        secret: question.isSecret === true,
      };
    })
    .filter((question): question is PendingQuestionnaireQuestion => Boolean(question));

  if (questions.length === 0) {
    return undefined;
  }
  const subAgent = readPendingRequestSubAgent(request.params.subAgent);

  return {
    method: request.method,
    requestId: request.params.requestId,
    threadId: request.params.threadId,
    ...(request.params.turnId ? { turnId: request.params.turnId } : {}),
    ...(request.params.itemId ? { itemId: request.params.itemId } : {}),
    ...(subAgent ? { subAgent } : {}),
    questions,
    currentIndex: 0,
    phase: "answering",
    answers: questions.map(() => null),
  };
}

export function answerQuestionnaireOptionAndAdvance(
  state: PendingQuestionnaireState,
  optionKey: string
): PendingQuestionnaireState {
  const answered = answerQuestionnaireOption(state, optionKey);
  return answered === state ? state : advanceAfterAnswer(answered);
}

export function answerQuestionnaireOption(
  state: PendingQuestionnaireState,
  optionKey: string
): PendingQuestionnaireState {
  const question = state.questions[state.currentIndex];
  const option = question?.options.find((candidate) => candidate.key === optionKey);
  if (!question || !option || questionnaireOptionsBlockedByScreenshots(state)) {
    return state;
  }

  return answerCurrentQuestion(state, {
    kind: "option",
    optionKey: option.key,
    value: option.label,
  });
}

/** Choose or unchoose one option of a multi-select question. */
export function toggleQuestionnaireOption(
  state: PendingQuestionnaireState,
  optionKey: string
): PendingQuestionnaireState {
  const question = state.questions[state.currentIndex];
  if (!question?.multiSelect || !question.options.some((option) => option.key === optionKey)) {
    return state;
  }
  const current = state.answers[state.currentIndex];
  const chosen = new Set(current?.kind === "multi" ? current.optionKeys : []);
  if (chosen.has(optionKey)) chosen.delete(optionKey);
  else chosen.add(optionKey);
  return answerCurrentQuestion(state, {
    kind: "multi",
    optionKeys: question.options.filter((option) => chosen.has(option.key)).map((option) => option.key),
    text: current?.kind === "multi" ? current.text : "",
  });
}

export function answerQuestionnaireText(
  state: PendingQuestionnaireState,
  value: string
): PendingQuestionnaireState {
  const question = state.questions[state.currentIndex];
  if (!question?.allowFreeform) {
    return state;
  }
  if (question.multiSelect) {
    // Other text sits beside the chosen options rather than replacing them.
    const current = state.answers[state.currentIndex];
    return answerCurrentQuestion(state, {
      kind: "multi",
      optionKeys: current?.kind === "multi" ? current.optionKeys : [],
      text: value,
    });
  }

  return answerCurrentQuestion(state, {
    kind: "text",
    value,
  });
}

export function questionnaireQuestionImages(
  state: PendingQuestionnaireState,
  index = state.currentIndex,
): PendingQuestionnaireImage[] {
  const questionId = state.questions[index]?.id;
  return questionId === undefined
    ? []
    : (state.images ?? []).filter((image) => image.questionId === questionId);
}

export function questionnaireOptionsBlockedByScreenshots(state: PendingQuestionnaireState): boolean {
  return state.questions[state.currentIndex]?.otherAnswerExclusive === true
    && questionnaireQuestionImages(state).length > 0;
}

/** How many more screenshots the submission can take. */
export function questionnaireImageCapacity(state: PendingQuestionnaireState): number {
  return Math.max(0, MAX_QUESTIONNAIRE_IMAGES - (state.images?.length ?? 0));
}

/**
 * Attach screenshots to a question's Other answer: the one they were pasted
 * into, which need not be the one showing once they are ready. A question
 * without an Other answer has nowhere to carry them, and images past the
 * submission limit are not kept.
 */
export function addQuestionnaireImages(
  state: PendingQuestionnaireState,
  questionId: string,
  images: ReadonlyArray<Omit<PendingQuestionnaireImage, "questionId">>,
): PendingQuestionnaireState {
  const index = state.questions.findIndex((candidate) => candidate.id === questionId);
  const question = state.questions[index];
  if (!question?.allowFreeform || images.length === 0) {
    return state;
  }
  const existing = state.images ?? [];
  const known = new Set(existing.map((image) => image.id));
  const added = images
    .filter((image) => !known.has(image.id))
    .slice(0, questionnaireImageCapacity(state))
    .map((image) => ({ ...image, questionId: question.id }));
  if (added.length === 0) return state;
  const next = { ...state, images: [...existing, ...added] };
  if (question.otherAnswerExclusive && state.answers[index]?.kind === "option") {
    return answerQuestionAt(next, index, null);
  }
  return next;
}

export function removeQuestionnaireImage(
  state: PendingQuestionnaireState,
  imageId: string,
): PendingQuestionnaireState {
  const images = state.images ?? [];
  const next = images.filter((image) => image.id !== imageId);
  return next.length === images.length ? state : { ...state, images: next };
}

export function goToNextQuestion(
  state: PendingQuestionnaireState
): PendingQuestionnaireState {
  if (!canAdvanceQuestionnaire(state)) {
    return state;
  }

  return {
    ...state,
    currentIndex: Math.min(state.currentIndex + 1, state.questions.length - 1),
  };
}

export function goToPreviousQuestion(
  state: PendingQuestionnaireState
): PendingQuestionnaireState {
  if (state.phase === "review" || state.phase === "submitted") {
    return {
      ...state,
      currentIndex: Math.max(0, state.questions.length - 1),
      phase: "answering",
    };
  }

  if (state.currentIndex <= 0) {
    return state;
  }

  return {
    ...state,
    currentIndex: state.currentIndex - 1,
    phase: "answering",
  };
}

export function canAdvanceQuestionnaire(state: PendingQuestionnaireState): boolean {
  return (
    state.phase === "answering" &&
    state.currentIndex < state.questions.length - 1 &&
    isQuestionAnswered(state, state.currentIndex)
  );
}

export function canSubmitQuestionnaire(state: PendingQuestionnaireState): boolean {
  return state.answers.every((_answer, index) => isQuestionAnswered(state, index));
}

/** A screenshot alone answers a question, as its own Other answer. */
function isQuestionAnswered(state: PendingQuestionnaireState, index: number): boolean {
  return isAnswerComplete(state.answers[index])
    || questionnaireQuestionImages(state, index).length > 0;
}

/**
 * The same question published again keeps the operator's answers and place,
 * and takes the newer card's sub-agent origin: a worker's card can first be
 * shown before its name is known.
 */
export function refreshQuestionnaireOrigin(
  current: PendingQuestionnaireState,
  request: AppServerToolRequestUserInputNotification,
): PendingQuestionnaireState {
  const subAgent = readPendingRequestSubAgent(request.params.subAgent);
  if (!subAgent || JSON.stringify(subAgent) === JSON.stringify(current.subAgent)) return current;
  return { ...current, subAgent };
}

export function buildQuestionnaireResponse(
  state: PendingQuestionnaireState
): AppServerToolRequestUserInputResponse {
  return {
    answers: Object.fromEntries(
      state.questions.map((question, index) => {
        const answer = state.answers[index];
        return [question.id, {
          answers: answerValue(answer, question),
          ...(question.otherAnswerExclusive && answer?.kind === "text" ? { kind: "text" } : {}),
        }];
      })
    ),
  };
}

function advanceAfterAnswer(
  state: PendingQuestionnaireState
): PendingQuestionnaireState {
  if (state.currentIndex < state.questions.length - 1) {
    return {
      ...state,
      currentIndex: state.currentIndex + 1,
      phase: "answering",
    };
  }

  return state;
}

function answerCurrentQuestion(
  state: PendingQuestionnaireState,
  answer: PendingQuestionnaireAnswer
): PendingQuestionnaireState {
  return answerQuestionAt(state, state.currentIndex, answer);
}

function answerQuestionAt(
  state: PendingQuestionnaireState,
  index: number,
  answer: PendingQuestionnaireAnswer | null,
): PendingQuestionnaireState {
  const answers = [...state.answers];
  answers[index] = answer;

  return {
    ...state,
    answers,
  };
}

function isAnswerComplete(
  answer: PendingQuestionnaireAnswer | null | undefined
): boolean {
  if (answer?.kind === "multi") {
    return answer.optionKeys.length > 0 || answer.text.trim().length > 0;
  }
  return Boolean(answer && answerValue(answer).length > 0);
}

function answerValue(
  answer: PendingQuestionnaireAnswer | null | undefined,
  question?: PendingQuestionnaireQuestion
): string[] {
  if (!answer) {
    return [];
  }
  if (answer.kind === "multi") {
    const labels = (question?.options ?? [])
      .filter((option) => answer.optionKeys.includes(option.key))
      .map((option) => option.label);
    const text = answer.text.trim();
    return text ? [...labels, text] : labels;
  }

  const value = answer.value.trim();
  return value ? [value] : [];
}

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
