import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PendingQuestionnaire } from "../PendingQuestionnaire";
import type { PendingQuestionnaireOption, PendingQuestionnaireState } from "@pwragent/shared/questionnaire";

afterEach(() => {
  cleanup();
});

function options(...labels: string[]): PendingQuestionnaireOption[] {
  return labels.map((label, index) => ({
    key: String.fromCharCode(65 + index),
    label,
    description: "",
    recommended: false,
  }));
}

function buildState(overrides?: { multiSelect?: boolean; firstOptions?: PendingQuestionnaireOption[] }): PendingQuestionnaireState {
  return {
    method: "item/tool/requestUserInput",
    threadId: "thread-1",
    requestId: "request-1",
    currentIndex: 0,
    phase: "answering",
    answers: [null, null],
    questions: [
      {
        id: "policy",
        header: "",
        question: "Which retry policy?",
        options: overrides?.firstOptions ?? options("Exponential", "Fixed", "Stop"),
        allowFreeform: true,
        multiSelect: overrides?.multiSelect,
        secret: false,
      },
      {
        id: "branch",
        header: "",
        question: "Where should it land?",
        options: options("This branch", "New branch"),
        allowFreeform: false,
        secret: false,
      },
    ],
  };
}

/** The card in a transcript pane, beside the other things focus can be in. */
function renderCard(initial: PendingQuestionnaireState, extra?: { busy?: boolean; outside?: ReactNode }) {
  let state = initial;
  const onSubmit = vi.fn();
  const onChange = vi.fn((next: PendingQuestionnaireState) => {
    state = next;
  });
  const view = () => (
    <div>
      <nav aria-label="Threads">
        <button type="button">Sidebar thread</button>
      </nav>
      <div className="transcript-list__items" role="list" tabIndex={0} data-testid="pane">
        <PendingQuestionnaire busy={extra?.busy} state={state} onChange={onChange} onSubmit={onSubmit} />
      </div>
      <form className="composer">
        <textarea aria-label="Message" />
      </form>
      <input aria-label="Search threads" type="search" />
      <div aria-label="Rich field" contentEditable suppressContentEditableWarning role="textbox" />
      {extra?.outside}
    </div>
  );
  const result = render(view());
  return {
    onChange,
    onSubmit,
    rerender: () => result.rerender(view()),
    state: () => state,
  };
}

function press(target: Element, key: string, init?: KeyboardEventInit): boolean {
  let notPrevented = true;
  act(() => {
    notPrevented = fireEvent.keyDown(target, { key, ...init });
  });
  return notPrevented;
}

describe("PendingQuestionnaire number keys", () => {
  it("draws options 1 to 9 as keys and names each key", () => {
    const labels = Array.from({ length: 10 }, (_, index) => `Choice ${index + 1}`);
    renderCard(buildState({ firstOptions: options(...labels) }));
    const buttons = labels.map((label) => screen.getByRole("button", { name: new RegExp(`${label}$`) }));
    buttons.forEach((button, index) => {
      const badge = button.querySelector(".transcript-questionnaire__option-key")!;
      expect(badge).toHaveTextContent(String(index + 1));
      if (index < 9) {
        expect(button).toHaveAttribute("aria-keyshortcuts", String(index + 1));
        expect(badge).toHaveClass("transcript-questionnaire__option-key--hotkey");
      } else {
        expect(button).not.toHaveAttribute("aria-keyshortcuts");
        expect(badge).not.toHaveClass("transcript-questionnaire__option-key--hotkey");
      }
    });
  });

  it("answers each question in turn from the keyboard, focus following the card", () => {
    const card = renderCard(buildState());
    expect(press(document.body, "2")).toBe(false);
    card.rerender();
    expect(card.state().answers[0]).toEqual(expect.objectContaining({ kind: "option", optionKey: "B" }));
    expect(card.state().currentIndex).toBe(1);
    const nextPrompt = screen.getByRole("heading", { name: "Where should it land?" });
    expect(nextPrompt).toHaveFocus();

    // The second digit answers the question now on screen and sends it.
    press(nextPrompt, "1");
    expect(card.onSubmit).toHaveBeenCalledTimes(1);
    expect(card.onSubmit.mock.calls[0][0].answers[1]).toEqual(
      expect.objectContaining({ kind: "option", optionKey: "A" }),
    );
  });

  it("answers with focus anywhere in the transcript pane", () => {
    const card = renderCard(buildState());
    const pane = screen.getByTestId("pane");
    act(() => pane.focus());
    press(pane, "3");
    expect(card.onChange).toHaveBeenCalledTimes(1);
    expect(card.state().answers[0]).toEqual(expect.objectContaining({ optionKey: "C" }));
  });

  it.each([
    ["the card's own Other answer", () => screen.getByRole("textbox", { name: "Other answer" })],
    ["the composer", () => screen.getByRole("textbox", { name: "Message" })],
    ["a search field", () => screen.getByRole("searchbox", { name: "Search threads" })],
    ["a rich text field", () => screen.getByRole("textbox", { name: "Rich field" })],
    ["the sidebar", () => screen.getByRole("button", { name: "Sidebar thread" })],
  ])("leaves a digit typed in %s alone", (_where, target) => {
    const card = renderCard(buildState());
    const field = target();
    act(() => field.focus());
    expect(field).toHaveFocus();
    expect(press(field, "1")).toBe(true);
    expect(card.onChange).not.toHaveBeenCalled();
    expect(card.onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ["a modal dialog", <div key="dialog" role="dialog" aria-modal="true" aria-label="Settings"><p>Settings</p></div>],
    ["a command palette", (
      <div key="palette" role="dialog" aria-modal="true" aria-label="Jump to">
        <input aria-label="Jump to thread" />
      </div>
    )],
  ])("leaves digits to %s that is open", (_what, layer) => {
    const card = renderCard(buildState(), { outside: layer });
    expect(press(document.body, "1")).toBe(true);
    const field = screen.queryByRole("textbox", { name: "Jump to thread" });
    if (field) {
      act(() => field.focus());
      expect(press(field, "1")).toBe(true);
    }
    expect(card.onChange).not.toHaveBeenCalled();
  });

  it("leaves digits to an open menu that has focus", () => {
    const card = renderCard(buildState(), {
      outside: (
        <div role="menu" aria-label="Thread actions">
          <button type="button" role="menuitem">Pin</button>
        </div>
      ),
    });
    const item = screen.getByRole("menuitem", { name: "Pin" });
    act(() => item.focus());
    expect(press(item, "1")).toBe(true);
    expect(card.onChange).not.toHaveBeenCalled();
  });

  it.each([
    ["Cmd", { metaKey: true }],
    ["Ctrl", { ctrlKey: true }],
    ["Alt", { altKey: true }],
    ["a held key", { repeat: true }],
  ])("ignores %s", (_what, init) => {
    const card = renderCard(buildState());
    expect(press(document.body, "1", init)).toBe(true);
    expect(card.onChange).not.toHaveBeenCalled();
  });

  it("takes a digit typed with Shift, as AZERTY layouts type it, and ignores the symbol Shift makes elsewhere", () => {
    const card = renderCard(buildState({ multiSelect: true }));
    expect(press(document.body, "!", { shiftKey: true })).toBe(true);
    expect(card.onChange).not.toHaveBeenCalled();
    expect(press(document.body, "2", { shiftKey: true })).toBe(false);
    expect(card.state().answers[0]).toEqual(expect.objectContaining({ kind: "multi", optionKeys: ["B"] }));
  });

  it("answers no card from nowhere while several are on screen, and only its own from its pane", () => {
    const onChangeA = vi.fn();
    const onChangeB = vi.fn();
    render(
      <div>
        <div className="transcript-list__items" tabIndex={0} data-testid="pane-a">
          <PendingQuestionnaire state={buildState()} onChange={onChangeA} onSubmit={vi.fn()} />
        </div>
        <div className="transcript-list__items" tabIndex={0} data-testid="pane-b">
          <PendingQuestionnaire state={buildState()} onChange={onChangeB} onSubmit={vi.fn()} />
        </div>
      </div>,
    );
    expect(press(document.body, "1")).toBe(true);
    expect(onChangeA).not.toHaveBeenCalled();
    expect(onChangeB).not.toHaveBeenCalled();
    const paneB = screen.getByTestId("pane-b");
    act(() => paneB.focus());
    press(paneB, "2");
    expect(onChangeA).not.toHaveBeenCalled();
    expect(onChangeB).toHaveBeenCalledTimes(1);
  });

  it("leaves a card that is scrolled out of its pane alone", () => {
    const card = renderCard(buildState());
    const pane = screen.getByTestId("pane");
    const box = (top: number, height: number) => ({
      top, bottom: top + height, left: 0, right: 600, width: 600, height, x: 0, y: top, toJSON: () => ({}),
    });
    pane.getBoundingClientRect = () => box(0, 400);
    const questionnaire = pane.querySelector<HTMLElement>(".transcript-questionnaire")!;
    questionnaire.getBoundingClientRect = () => box(900, 300);
    act(() => pane.focus());
    expect(press(pane, "1")).toBe(true);
    expect(card.onChange).not.toHaveBeenCalled();
    questionnaire.getBoundingClientRect = () => box(300, 300);
    expect(press(pane, "1")).toBe(false);
    expect(card.onChange).toHaveBeenCalledTimes(1);
  });

  it("ignores a digit past the options and any digit while the card is busy", () => {
    const card = renderCard(buildState());
    expect(press(document.body, "4")).toBe(true);
    cleanup();
    const busy = renderCard(buildState(), { busy: true });
    expect(press(document.body, "1")).toBe(true);
    expect(card.onChange).not.toHaveBeenCalled();
    expect(busy.onChange).not.toHaveBeenCalled();
  });

  it("toggles a multi-choice option and never moves on by itself", () => {
    const card = renderCard(buildState({ multiSelect: true }));
    press(document.body, "1");
    card.rerender();
    press(document.body, "3");
    card.rerender();
    expect(card.state().answers[0]).toEqual(expect.objectContaining({ kind: "multi", optionKeys: ["A", "C"] }));
    press(document.body, "1");
    card.rerender();
    expect(card.state().answers[0]).toEqual(expect.objectContaining({ kind: "multi", optionKeys: ["C"] }));
    expect(card.state().currentIndex).toBe(0);
    expect(card.onSubmit).not.toHaveBeenCalled();
  });
});
