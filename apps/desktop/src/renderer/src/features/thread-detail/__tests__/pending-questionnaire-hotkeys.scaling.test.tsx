import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PendingQuestionnaire } from "../PendingQuestionnaire";
import type { PendingQuestionnaireState } from "@pwragent/shared/questionnaire";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function state(index: number): PendingQuestionnaireState {
  return {
    method: "item/tool/requestUserInput",
    threadId: `thread-${index}`,
    requestId: `request-${index}`,
    currentIndex: 0,
    phase: "answering",
    answers: [null],
    questions: [{
      id: "q",
      header: "",
      question: `Question ${index}?`,
      options: ["Yes", "No"].map((label, option) => ({
        key: String.fromCharCode(65 + option), label, description: "", recommended: false,
      })),
      allowFreeform: false,
      multiSelect: true,
      secret: false,
    }],
  };
}

/**
 * Document-wide queries made by one digit pressed in the last card's pane.
 * Listeners run in mount order, so every earlier card sees the key first.
 */
function documentQueriesPerDigit(cards: number): number {
  render(
    <>
      {Array.from({ length: cards }, (_, index) => (
        <div key={index} className="transcript-list__items" tabIndex={0} data-testid={`pane-${index}`}>
          <PendingQuestionnaire state={state(index)} onChange={() => undefined} onSubmit={() => undefined} />
        </div>
      ))}
    </>,
  );
  const pane = screen.getByTestId(`pane-${cards - 1}`);
  act(() => pane.focus());
  const queries = vi.spyOn(Document.prototype, "querySelectorAll");
  act(() => {
    fireEvent.keyDown(pane, { key: "1" });
  });
  const count = queries.mock.calls.length;
  queries.mockRestore();
  cleanup();
  return count;
}

// Every mounted card's listener scanned the whole document for open layers
// before checking that focus was in its own pane: N scans of an N-card DOM
// per keypress. Cards whose pane does not hold focus now stop first.
it("scans the document once per digit, whatever the number of cards", () => {
  expect({ few: documentQueriesPerDigit(3), many: documentQueriesPerDigit(12) }).toEqual({ few: 1, many: 1 });
});
