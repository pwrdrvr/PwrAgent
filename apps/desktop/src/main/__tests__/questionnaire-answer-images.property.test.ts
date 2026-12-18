import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerToolRequestUserInputNotification,
  AppServerToolRequestUserInputResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  appendQuestionnaireAnswerImages,
  MAX_QUESTIONNAIRE_ANSWER_IMAGES,
  type OwnedQuestionnaireAnswerImage,
} from "../app-server/questionnaire-answer-images";

function notification(
  questions: Array<{ id: string; isOther: boolean }>,
): AppServerToolRequestUserInputNotification {
  return {
    method: "item/tool/requestUserInput",
    params: {
      threadId: "thread-1",
      requestId: "input-1",
      questions: questions.map((question) => ({
        id: question.id,
        header: "",
        question: `Question ${question.id}?`,
        isOther: question.isOther,
        isSecret: false,
        options: [{ label: "Yes", description: "" }],
      })),
    },
  } as AppServerToolRequestUserInputNotification;
}

/**
 * The promise: every screenshot reaches the agent as a path in the answer to
 * the question it was attached to, after whatever the operator typed or
 * chose, and nothing else in the answer changes.
 */
function oracle(
  questionIds: readonly string[],
  answers: Record<string, string[]>,
  images: readonly OwnedQuestionnaireAnswerImage[],
): Record<string, string[]> {
  const expected: Record<string, string[]> = {};
  for (const id of questionIds) {
    const paths = images.filter((image) => image.questionId === id).map((image) => image.path);
    const existing = answers[id] ?? [];
    if (paths.length === 0) {
      if (id in answers) expected[id] = existing;
      continue;
    }
    expected[id] = [...existing, expect.stringContaining(paths.join("\n")) as unknown as string];
  }
  return expected;
}

function plain(response: AppServerToolRequestUserInputResponse): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(response.answers).map(([id, answer]) => [id, answer?.answers ?? []]),
  );
}

describe("appendQuestionnaireAnswerImages", () => {
  it("adds each question's screenshot paths after its own answers and leaves the rest alone", () => {
    const questionIds = ["a", "b", "c"];
    fc.assert(
      fc.property(
        fc.record({
          a: fc.option(fc.array(fc.string(), { maxLength: 3 }), { nil: undefined }),
          b: fc.option(fc.array(fc.string(), { maxLength: 3 }), { nil: undefined }),
          c: fc.option(fc.array(fc.string(), { maxLength: 3 }), { nil: undefined }),
        }),
        fc.array(
          fc.record({
            questionId: fc.constantFrom(...questionIds),
            path: fc.stringMatching(/^\/[a-z]{1,8}\/[a-z0-9]{1,8}\.png$/),
          }),
          { maxLength: MAX_QUESTIONNAIRE_ANSWER_IMAGES },
        ),
        (rawAnswers, images) => {
          const answers = Object.fromEntries(
            Object.entries(rawAnswers).filter((entry): entry is [string, string[]] => entry[1] !== undefined),
          );
          const response = {
            answers: Object.fromEntries(
              Object.entries(answers).map(([id, values]) => [id, { answers: values }]),
            ),
          };
          const result = appendQuestionnaireAnswerImages(
            notification(questionIds.map((id) => ({ id, isOther: true }))),
            response,
            images,
          );
          expect(plain(result)).toEqual(oracle(questionIds, answers, images));
          // The submitted response is never edited in place.
          expect(plain(response as AppServerToolRequestUserInputResponse)).toEqual(answers);
        },
      ),
    );
  });

  it("refuses screenshots on a question with no Other answer, or past the limit", () => {
    const request = notification([{ id: "open", isOther: true }, { id: "choice", isOther: false }]);
    expect(() =>
      appendQuestionnaireAnswerImages(request, { answers: {} }, [{ questionId: "choice", path: "/a.png" }])
    ).toThrow(/Other answer/);
    expect(() =>
      appendQuestionnaireAnswerImages(request, { answers: {} }, [{ questionId: "missing", path: "/a.png" }])
    ).toThrow(/Other answer/);
    const atLimit = Array.from({ length: MAX_QUESTIONNAIRE_ANSWER_IMAGES }, (_, index) => ({
      questionId: "open",
      path: `/s/${index}.png`,
    }));
    expect(plain(appendQuestionnaireAnswerImages(request, { answers: {} }, atLimit)).open).toHaveLength(1);
    expect(() =>
      appendQuestionnaireAnswerImages(request, { answers: {} }, [
        ...atLimit,
        { questionId: "open", path: "/s/over.png" },
      ])
    ).toThrow(/at most/);
  });

  it("keeps a __proto__ question id as an own answer key", () => {
    const result = appendQuestionnaireAnswerImages(
      notification([{ id: "__proto__", isOther: true }]),
      { answers: {} },
      [{ questionId: "__proto__", path: "/s/proto.png" }],
    );
    expect(Object.prototype.hasOwnProperty.call(result.answers, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(result.answers)).toBe(Object.prototype);
  });
});
