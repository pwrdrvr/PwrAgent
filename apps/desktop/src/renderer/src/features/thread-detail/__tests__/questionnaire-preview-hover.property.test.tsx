import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { createQuestionnaireState } from "@pwragent/shared/questionnaire";
import { PendingQuestionnaire, PREVIEW_HOVER_SWITCH_MS } from "../PendingQuestionnaire";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderOptions(count: number) {
  const state = createQuestionnaireState({ method: "item/tool/requestUserInput", params: {
    threadId: "thread", requestId: "ask", questions: [{
      id: "q", question: "Choose", header: "", isOther: false, isSecret: false,
      options: Array.from({ length: count }, (_, index) => ({
        label: `Option ${index}`, description: "", preview: `preview ${index}\n`.repeat(40),
      })),
    }],
  } })!;
  render(<PendingQuestionnaire state={state} onChange={vi.fn()} onSubmit={vi.fn()} />);
  return Array.from({ length: count }, (_, index) => screen.getByRole("button", { name: new RegExp(`Option ${index}$`) }));
}

// The preview and the option marked as its owner must agree.
function shownPreview(): string | undefined {
  const text = document.querySelector(".transcript-questionnaire__preview")?.textContent?.split("\n")[0];
  const owners = Array.from(document.querySelectorAll(".transcript-questionnaire__option.is-previewed"));
  expect(owners).toHaveLength(text ? 1 : 0);
  if (text) expect(owners[0]!.textContent).toMatch(new RegExp(`Option ${text.split(" ")[1]}$`));
  return text;
}

function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

// The preview sits below every option. Moving the pointer from an option to
// its preview crosses each later option; the crossing must not take the
// preview away from the option the operator is reading.
it("keeps an option's preview while the pointer crosses later options to reach it", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 3, max: 5 }).chain((count) => fc.record({
        count: fc.constant(count),
        start: fc.integer({ min: 0, max: count - 2 }),
        crossings: fc.array(fc.integer({ min: 0, max: PREVIEW_HOVER_SWITCH_MS - 1 }), {
          minLength: count, maxLength: count,
        }),
        rest: fc.integer({ min: 0, max: 5 * PREVIEW_HOVER_SWITCH_MS }),
      })),
      ({ count, start, crossings, rest }) => {
        vi.useFakeTimers();
        try {
          const options = renderOptions(count);
          fireEvent.mouseEnter(options[start]!);
          expect(shownPreview()).toBe(`preview ${start}`);
          for (let index = start + 1; index < count; index += 1) {
            fireEvent.mouseOut(options[index - 1]!, { relatedTarget: options[index] });
            wait(crossings[index]!);
            expect(shownPreview()).toBe(`preview ${start}`);
          }
          const preview = document.querySelector(".transcript-questionnaire__preview")!;
          fireEvent.mouseOut(options[count - 1]!, { relatedTarget: preview });
          wait(rest);
          expect(shownPreview()).toBe(`preview ${start}`);
        } finally {
          cleanup();
          vi.useRealTimers();
        }
      },
    ),
    { numRuns: 5 },
  );
});

it("switches to a later option the pointer rests on, and at once to an earlier one", () => {
  vi.useFakeTimers();
  const options = renderOptions(3);
  fireEvent.mouseEnter(options[0]!);
  fireEvent.mouseOut(options[0]!, { relatedTarget: options[2] });
  wait(PREVIEW_HOVER_SWITCH_MS - 1);
  expect(shownPreview()).toBe("preview 0");
  wait(1);
  expect(shownPreview()).toBe("preview 2");
  fireEvent.mouseOut(options[2]!, { relatedTarget: options[1] });
  expect(shownPreview()).toBe("preview 1");
});

it("keeps the preview when the pointer passes a later option and stops in the gap below it", () => {
  vi.useFakeTimers();
  const options = renderOptions(3);
  fireEvent.mouseEnter(options[0]!);
  fireEvent.mouseOut(options[0]!, { relatedTarget: options[1] });
  wait(PREVIEW_HOVER_SWITCH_MS / 2);
  fireEvent.mouseOut(options[1]!, { relatedTarget: options[1]!.parentElement });
  wait(2 * PREVIEW_HOVER_SWITCH_MS);
  expect(shownPreview()).toBe("preview 0");
});
