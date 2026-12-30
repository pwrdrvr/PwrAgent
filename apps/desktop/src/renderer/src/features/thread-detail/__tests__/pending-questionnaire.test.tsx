import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQuestionnaireState, type PendingQuestionnaireState } from "@pwragent/shared/questionnaire";
import { PendingQuestionnaire, PREVIEW_HOVER_SWITCH_MS } from "../PendingQuestionnaire";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function buildState(): PendingQuestionnaireState {
  return {
    method: "item/tool/requestUserInput",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "input-1",
    requestId: "input-request-1",
    currentIndex: 0,
    phase: "answering",
    answers: [null, null],
    questions: [
      {
        id: "scope",
        header: "Scope",
        question: "How much should change?",
        options: [
          {
            key: "A",
            label: "Small patch (Recommended)",
            description: "Keep this scoped.",
            recommended: true,
          },
          {
            key: "B",
            label: "Large refactor",
            description: "Touch adjacent flows.",
            recommended: false,
          },
        ],
        allowFreeform: false,
        secret: false,
      },
      {
        id: "tests",
        header: "Tests",
        question: "Which test path?",
        options: [
          {
            key: "A",
            label: "Unit only",
            description: "Fast coverage.",
            recommended: false,
          },
          {
            key: "B",
            label: "Unit and E2E",
            description: "Full path.",
            recommended: false,
          },
        ],
        allowFreeform: false,
        secret: false,
      },
    ],
  };
}

function buildFreeformState(): PendingQuestionnaireState {
  return {
    method: "item/tool/requestUserInput",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "input-1",
    requestId: "input-request-1",
    currentIndex: 0,
    phase: "answering",
    answers: [null],
    questions: [
      {
        id: "breakfast",
        header: "Breakfast",
        question: "What's for breakfast?",
        options: [],
        allowFreeform: true,
        secret: false,
      },
    ],
  };
}

describe("PendingQuestionnaire", () => {
  it("previews only the considered option without answering it", () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const state = createQuestionnaireState({ method: "item/tool/requestUserInput", params: {
      threadId: "thread", requestId: "ask", questions: [{
        id: "q", question: "Choose", header: "", isOther: true, isSecret: false,
        options: [
          { label: "First", description: "", preview: "  <b>sample</b>\nline" },
          { label: "Second", description: "", preview: "long ".repeat(5000) },
        ],
      }],
    } })!;
    render(<PendingQuestionnaire state={state} onChange={onChange} onSubmit={onSubmit} />);
    const first = screen.getByRole("button", { name: /First/ });
    const second = screen.getByRole("button", { name: /Second/ });
    fireEvent.focus(first);
    expect(screen.getByText(/<b>sample/).textContent).toBe("  <b>sample</b>\nline");
    vi.useFakeTimers();
    fireEvent.mouseEnter(second);
    act(() => {
      vi.advanceTimersByTime(PREVIEW_HOVER_SWITCH_MS);
    });
    vi.useRealTimers();
    expect(screen.queryByText(/<b>sample/)).toBeNull();
    expect(screen.getByText(/^long long/).textContent!.length).toBeLessThanOrEqual(4096);
    fireEvent.mouseLeave(second);
    expect(screen.getByText(/<b>sample/)).toBeVisible();
    fireEvent.blur(first);
    expect(screen.queryByText(/<b>sample/)).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps a long preview reachable by keyboard from its own option", () => {
    const state = buildState();
    state.questions[0].options[0].preview = "line\n".repeat(100);
    render(<PendingQuestionnaire state={state} onSubmit={vi.fn()} onChange={vi.fn()} />);
    const button = screen.getByRole("button", { name: /Small patch/ });
    act(() => button.focus());
    const preview = document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(preview.tabIndex).toBe(0);
    expect(button.nextElementSibling).toBe(preview);
    act(() => preview.focus());
    expect(preview).toHaveFocus();
    act(() => screen.getByRole("button", { name: /Large refactor/ }).focus());
    expect(preview).not.toBeInTheDocument();
  });

  it("moves keyboard focus into the next question after a choice advances", () => {
    let state = buildState();
    const view = () => <PendingQuestionnaire state={state} onSubmit={vi.fn()} onChange={(next) => { state = next; }} />;
    const { rerender } = render(view());
    const first = screen.getByRole("button", { name: /Small patch/ });
    act(() => first.focus());
    fireEvent.click(first);
    rerender(view());
    expect(screen.getByRole("heading", { name: state.questions[1].question })).toHaveFocus();
  });

  it("lets a multi-select question take several options and Other before moving on", () => {
    const onSubmit = vi.fn();
    let state: PendingQuestionnaireState = {
      ...buildState(),
      questions: [{
        id: "fruits",
        header: "",
        question: "Pick fruits",
        options: ["Apple", "Pear", "Plum"].map((label, index) => ({
          key: String.fromCharCode(65 + index), label, description: "", recommended: false,
        })),
        allowFreeform: true,
        multiSelect: true,
        secret: false,
      }],
      answers: [null],
    };
    const view = () => (
      <PendingQuestionnaire state={state} onChange={(next) => { state = next; }} onSubmit={onSubmit} />
    );
    const { rerender } = render(view());

    expect(screen.getByText("Choose any that apply.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Apple/ }));
    rerender(view());
    fireEvent.click(screen.getByRole("button", { name: /Plum/ }));
    rerender(view());
    fireEvent.change(screen.getByRole("textbox", { name: "Other answer" }), { target: { value: "Kiwi" } });
    rerender(view());

    // Choosing never submitted the last question on the operator's behalf.
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Apple/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /Pear/ })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: /Plum/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("textbox", { name: "Other answer" })).toHaveValue("Kiwi");
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(onSubmit).toHaveBeenCalledWith(state);
  });

  it("renders plan questions without approval controls", () => {
    render(
      <PendingQuestionnaire
        state={buildState()}
        onChange={() => undefined}
        onSubmit={async () => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending input" })).toBeInTheDocument();
    expect(screen.getByText("Question 1 of 2")).toBeInTheDocument();
    // The badge marks the recommendation once; the label drops the marker.
    expect(screen.getByText("Small patch")).toBeInTheDocument();
    expect(screen.getByText("Recommended")).toBeInTheDocument();
    expect(screen.queryByText(/\(Recommended\)/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Decline" })).not.toBeInTheDocument();
  });

  it("emits changed state for option selection and navigation", () => {
    let state = buildState();
    const onChange = vi.fn((next: PendingQuestionnaireState) => {
      state = next;
      rerenderQuestionnaire();
    });
    const onSubmit = vi.fn(async () => undefined);
    const { rerender } = render(
      <PendingQuestionnaire state={state} onChange={onChange} onSubmit={onSubmit} />
    );
    const rerenderQuestionnaire = () => {
      rerender(
        <PendingQuestionnaire state={state} onChange={onChange} onSubmit={onSubmit} />
      );
    };

    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /Large refactor/ }));
    expect(screen.getByText("Question 2 of 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Question 1 of 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Large refactor/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: /Unit only/ }));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        answers: [
          expect.objectContaining({ kind: "option", optionKey: "B" }),
          expect.objectContaining({ kind: "option", optionKey: "A" }),
        ],
      })
    );
  });

  it("keeps freeform answers compact and caps autosizing growth", () => {
    const onChange = vi.fn();
    render(
      <PendingQuestionnaire
        state={buildFreeformState()}
        onChange={onChange}
        onSubmit={async () => undefined}
      />,
    );

    const textarea = screen.getByLabelText("Other answer") as HTMLTextAreaElement;
    expect(textarea).toHaveAttribute("rows", "1");

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 400,
    });
    fireEvent.change(textarea, {
      target: {
        value: "Line one\nLine two\nLine three\nLine four\nLine five",
      },
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(textarea.style.overflowY).toBe("auto");
    expect(Number.parseFloat(textarea.style.height)).toBeLessThan(120);
  });

  it("sends the Other answer on Enter and keeps Shift+Enter, Alt+Enter and IME Enter for the text", () => {
    const onSubmit = vi.fn();
    const state: PendingQuestionnaireState = {
      ...buildFreeformState(),
      answers: [{ kind: "text", value: "Eggs" }],
    };
    render(<PendingQuestionnaire state={state} onChange={() => undefined} onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Other answer" });

    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(textarea, { key: "Enter", altKey: true })).toBe(true);
    expect(fireEvent.keyDown(textarea, { key: "Enter", isComposing: true, keyCode: 229 })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();

    // A plain Enter sends, and its newline never reaches the answer.
    expect(fireEvent.keyDown(textarea, { key: "Enter" })).toBe(false);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(state);
  });

  it("moves to the next question on Enter, and does nothing with no answer", () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const question = buildFreeformState().questions[0]!;
    const twoQuestions: PendingQuestionnaireState = {
      ...buildFreeformState(),
      questions: [question, { ...question, id: "lunch", question: "And lunch?" }],
      answers: [null, null],
    };
    const { rerender } = render(
      <PendingQuestionnaire state={twoQuestions} onChange={onChange} onSubmit={onSubmit} />,
    );
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Other answer" }), { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();

    const answered = { ...twoQuestions, answers: [{ kind: "text" as const, value: "Toast" }, null] };
    rerender(<PendingQuestionnaire state={answered} onChange={onChange} onSubmit={onSubmit} />);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Other answer" }), { key: "Enter" });
    expect(onChange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ currentIndex: 1 }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("attaches a pasted screenshot, which alone answers the question, and removes it", async () => {
    let state = buildFreeformState();
    const onSubmit = vi.fn();
    const view = () => (
      <PendingQuestionnaire state={state} onChange={(next) => { state = next; }} onSubmit={onSubmit} />
    );
    const { rerender } = render(view());
    const screenshot = new File([new Uint8Array([71, 73, 70, 56, 57, 97])], "screen.gif", { type: "image/gif" });

    fireEvent.paste(screen.getByRole("textbox", { name: "Other answer" }), {
      clipboardData: { files: [screenshot], items: [], types: ["Files"], getData: () => "" },
    });
    await waitFor(() => expect(state.images).toHaveLength(1));
    rerender(view());

    expect(screen.getByRole("img", { name: "screen.gif" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Other answer" })).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(state);

    fireEvent.click(screen.getByRole("button", { name: "Remove screen.gif" }));
    rerender(view());
    expect(screen.queryByRole("img", { name: "screen.gif" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
  });

  it.each(["first", "last"] as const)("requires screenshot removal before selecting an exclusive option on the %s question", async (position) => {
    let state = buildState();
    state.currentIndex = position === "first" ? 0 : 1;
    if (position === "last") {
      state.answers[0] = { kind: "option", optionKey: "B", value: "Large refactor" };
    }
    state.questions[state.currentIndex] = {
      ...state.questions[state.currentIndex]!, allowFreeform: true, otherAnswerExclusive: true,
    };
    const onSubmit = vi.fn();
    const view = () => (
      <PendingQuestionnaire state={state} onChange={(next) => { state = next; }} onSubmit={onSubmit} />
    );
    const { rerender } = render(view());
    const choose = () => screen.getByRole("button", { name: position === "first" ? /Small patch/ : /Unit only/ });
    const screenshots = ["screen.gif", "detail.gif"].map((name) =>
      new File([new Uint8Array([71, 73, 70, 56, 57, 97])], name, { type: "image/gif" }),
    );
    fireEvent.paste(screen.getByRole("textbox", { name: "Other answer" }), {
      clipboardData: { files: screenshots, items: [], types: ["Files"], getData: () => "" },
    });
    expect(choose()).toBeDisabled();
    await waitFor(() => expect(state.images).toHaveLength(2));
    rerender(view());

    expect(choose()).toBeDisabled();
    expect(choose()).toHaveAccessibleDescription("Remove the screenshots to choose an option.");
    fireEvent.click(choose());
    expect(state.currentIndex).toBe(position === "first" ? 0 : 1);
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Remove screen.gif" }));
    rerender(view());
    expect(choose()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove detail.gif" }));
    rerender(view());
    expect(choose()).toBeEnabled();
    fireEvent.click(choose());
    if (position === "first") expect(state.currentIndex).toBe(1);
    else expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("says why a screenshot cannot be attached instead of dropping it", () => {
    const onChange = vi.fn();
    render(
      <PendingQuestionnaire
        imagesUnavailableReason="Update the owner to send screenshots."
        state={buildFreeformState()}
        onChange={onChange}
        onSubmit={() => undefined}
      />,
    );
    const screenshot = new File([new Uint8Array([1])], "screen.png", { type: "image/png" });
    fireEvent.paste(screen.getByRole("textbox", { name: "Other answer" }), {
      clipboardData: { files: [screenshot], items: [], types: ["Files"], getData: () => "" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Update the owner to send screenshots.");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps a screenshot error with its question and clears it when an image is removed", () => {
    const question = buildFreeformState().questions[0]!;
    const image = (id: string) => ({
      id, questionId: "breakfast", name: `${id}.png`, mimeType: "image/png", dataUrl: "data:image/png;base64,AA==",
    });
    let state: PendingQuestionnaireState = {
      ...buildFreeformState(),
      questions: [question, { ...question, id: "lunch", question: "And lunch?" }],
      answers: [{ kind: "text", value: "Toast" }, null],
      images: Array.from({ length: 10 }, (_, index) => image(`full-${index}`)),
    };
    const view = () => (
      <PendingQuestionnaire state={state} onChange={(next) => { state = next; }} onSubmit={() => undefined} />
    );
    const { rerender } = render(view());
    const paste = () => fireEvent.paste(screen.getByRole("textbox", { name: "Other answer" }), {
      clipboardData: {
        files: [new File([new Uint8Array([1])], "one-more.png", { type: "image/png" })],
        items: [],
        types: ["Files"],
        getData: () => "",
      },
    });

    paste();
    expect(screen.getByRole("alert")).toHaveTextContent("up to 10 screenshots");

    // The limit is about question 1's paste, not the question showing next.
    state = { ...state, currentIndex: 1 };
    rerender(view());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    state = { ...state, currentIndex: 0 };
    rerender(view());
    expect(screen.getByRole("alert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Remove full-0.png" }));
    rerender(view());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(state.images).toHaveLength(9);
  });
});

describe("PendingQuestionnaire sub-agent attribution", () => {
  it("names the Codex worker that asked and opens its transcript", () => {
    const state = createQuestionnaireState({
      method: "item/tool/requestUserInput",
      params: {
        threadId: "parent-thread",
        requestId: "worker-input",
        questions: [{ id: "q", header: "Pick", question: "Which schema?", isOther: true, isSecret: false, options: null }],
        subAgent: { kind: "codex-native", threadId: "worker-thread", label: "Hopper", role: "worker" },
      },
    })!;
    expect(state.subAgent).toEqual({ kind: "codex-native", threadId: "worker-thread", label: "Hopper", role: "worker" });
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true as const }));
    render(
      <PendingQuestionnaire
        desktopApi={{ openSubAgentTranscriptWindow }}
        state={state}
        onChange={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText("Hopper")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open sub-agent Hopper" }));
    expect(openSubAgentTranscriptWindow).toHaveBeenCalledWith({ backend: "codex", threadId: "worker-thread", title: "Hopper" });
  });

  it("shows no sub-agent line for the thread's own question", () => {
    render(<PendingQuestionnaire state={buildState()} onChange={vi.fn()} onSubmit={vi.fn()} />);
    expect(screen.queryByText(/Asked by/u)).not.toBeInTheDocument();
  });
});
