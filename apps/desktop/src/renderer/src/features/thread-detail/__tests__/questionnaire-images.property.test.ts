import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addQuestionnaireImages,
  answerQuestionnaireOption,
  answerQuestionnaireText,
  buildQuestionnaireResponse,
  canSubmitQuestionnaire,
  createQuestionnaireState,
  goToNextQuestion,
  goToPreviousQuestion,
  MAX_QUESTIONNAIRE_IMAGES,
  questionnaireQuestionImages,
  removeQuestionnaireImage,
  type PendingQuestionnaireState,
} from "@pwragent/shared/questionnaire";

// Two questions take free text; the middle one is choice-only and has
// nowhere to carry a screenshot.
function initialState(): PendingQuestionnaireState {
  const question = (id: string, allowFreeform: boolean) => ({
    id,
    header: "",
    question: `${id}?`,
    options: allowFreeform ? [] : [{ key: "A", label: "Yes", description: "", recommended: false }],
    allowFreeform,
    secret: false,
  });
  return {
    method: "item/tool/requestUserInput",
    requestId: "input-1",
    threadId: "thread-1",
    questions: [question("first", true), question("choice", false), question("last", true)],
    currentIndex: 0,
    phase: "answering",
    answers: [null, null, null],
  };
}

const step = fc.oneof(
  fc.record({
    kind: fc.constant("add" as const),
    question: fc.constantFrom("first", "choice", "last"),
    count: fc.integer({ min: 1, max: 6 }),
  }),
  fc.record({ kind: fc.constant("remove" as const), pick: fc.nat() }),
  fc.record({ kind: fc.constant("text" as const), text: fc.constantFrom("", "  ", "See screenshot") }),
  fc.record({ kind: fc.constant("option" as const) }),
  fc.record({ kind: fc.constant("next" as const) }),
  fc.record({ kind: fc.constant("back" as const) }),
);

describe("questionnaire screenshots (model)", () => {
  it("switches a revisited exclusive choice to Other when a screenshot is pasted", () => {
    const initial = createQuestionnaireState({
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1", requestId: "input-1",
        questions: [
          {
            id: "color", header: "", question: "Which color?", isOther: true, isSecret: false,
            options: [{ label: "Red", description: "" }], otherAnswerExclusive: true,
          },
          { id: "note", header: "", question: "Any notes?", isOther: true, isSecret: false, options: null },
        ],
      },
    })!;
    const picked = answerQuestionnaireOption(initial, "A");
    const revisited = goToPreviousQuestion(goToNextQuestion(picked));
    const withImage = addQuestionnaireImages(revisited, "color", [
      { id: "img-1", name: "s.png", mimeType: "image/png", dataUrl: "data:image/png;base64,AA==" },
    ]);
    expect(buildQuestionnaireResponse(withImage).answers.color?.answers).toEqual([]);
    expect(goToNextQuestion(withImage).currentIndex).toBe(1);
    const literalOther = answerQuestionnaireText(withImage, "Red");
    expect(buildQuestionnaireResponse(literalOther).answers.color).toEqual({ answers: ["Red"], kind: "text" });
    expect(buildQuestionnaireResponse(picked).answers.color).toEqual({ answers: ["Red"] });
  });

  it("keeps every screenshot on an Other answer, within the limit, and lets one answer its question", () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 4, maxLength: 24 }), (steps) => {
        let state = initialState();
        // Model: image ids per question, in the order they were added.
        const model = new Map<string, string[]>([["first", []], ["choice", []], ["last", []]]);
        let nextId = 0;
        for (const action of steps) {
          if (action.kind === "add") {
            const images = Array.from({ length: action.count }, () => {
              nextId += 1;
              return { id: `img-${nextId}`, name: "s.png", mimeType: "image/png", dataUrl: "data:image/png;base64,AA==" };
            });
            state = addQuestionnaireImages(state, action.question, images);
            if (action.question !== "choice") {
              const total = [...model.values()].reduce((sum, ids) => sum + ids.length, 0);
              const kept = images.slice(0, Math.max(0, MAX_QUESTIONNAIRE_IMAGES - total));
              model.get(action.question)?.push(...kept.map((image) => image.id));
            }
          } else if (action.kind === "remove") {
            const all = state.images ?? [];
            const target = all[action.pick % Math.max(1, all.length)];
            if (target) {
              state = removeQuestionnaireImage(state, target.id);
              const ids = model.get(target.questionId) ?? [];
              ids.splice(ids.indexOf(target.id), 1);
            }
          } else if (action.kind === "text") {
            state = answerQuestionnaireText(state, action.text);
          } else if (action.kind === "option") {
            state = answerQuestionnaireOption(state, "A");
          } else if (action.kind === "next") {
            state = goToNextQuestion(state);
          } else {
            state = goToPreviousQuestion(state);
          }

          state.questions.forEach((question, index) => {
            expect(questionnaireQuestionImages(state, index).map((image) => image.id))
              .toEqual(model.get(question.id));
          });
          expect(state.images?.length ?? 0).toBeLessThanOrEqual(MAX_QUESTIONNAIRE_IMAGES);
          const answered = state.questions.every((question, index) => {
            const answer = state.answers[index];
            const typed = answer?.kind === "text" && answer.value.trim().length > 0;
            return typed || answer?.kind === "option" || (model.get(question.id)?.length ?? 0) > 0;
          });
          expect(canSubmitQuestionnaire(state)).toBe(answered);
        }
      }),
    );
  });

  it("answers a question with a screenshot alone", () => {
    const state = addQuestionnaireImages(initialState(), "first", [
      { id: "img-1", name: "s.png", mimeType: "image/png", dataUrl: "data:image/png;base64,AA==" },
    ]);
    expect(goToNextQuestion(state).currentIndex).toBe(1);
  });
});
