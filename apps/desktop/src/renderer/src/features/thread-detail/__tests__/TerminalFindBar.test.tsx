import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalFindBar } from "../TerminalFindBar";

afterEach(() => {
  cleanup();
});

describe("TerminalFindBar", () => {
  it("renders match counts, toggles options, navigates with Enter/Shift+Enter, and closes on Escape", () => {
    const onQueryChange = vi.fn();
    const onToggleCaseSensitive = vi.fn();
    const onToggleRegex = vi.fn();
    const onFindNext = vi.fn();
    const onFindPrevious = vi.fn();
    const onClose = vi.fn();

    render(
      <TerminalFindBar
        open
        query="error"
        caseSensitive={false}
        regex={false}
        resultIndex={1}
        resultCount={5}
        focusSequence={1}
        onQueryChange={onQueryChange}
        onToggleCaseSensitive={onToggleCaseSensitive}
        onToggleRegex={onToggleRegex}
        onFindNext={onFindNext}
        onFindPrevious={onFindPrevious}
        onClose={onClose}
      />,
    );

    const input = screen.getByRole("textbox", { name: "Find in terminal" });
    expect(input).toHaveFocus();
    expect(screen.getByText("2 of 5")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onFindNext).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onFindPrevious).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Match case" }));
    expect(onToggleCaseSensitive).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Use regular expression" }));
    expect(onToggleRegex).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows No results when a non-empty query has zero matches", () => {
    render(
      <TerminalFindBar
        open
        query="missing"
        caseSensitive={false}
        regex={false}
        resultIndex={-1}
        resultCount={0}
        focusSequence={1}
        onQueryChange={vi.fn()}
        onToggleCaseSensitive={vi.fn()}
        onToggleRegex={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrevious={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("No results")).toBeInTheDocument();
  });

  it("handles Escape and platform Find shortcut on buttons without swallowing Cmd/Ctrl+Shift+F or macOS Ctrl+F", () => {
    const onClose = vi.fn();
    render(
      <TerminalFindBar
        open
        platform="darwin"
        query="needle"
        caseSensitive={false}
        regex={false}
        resultIndex={0}
        resultCount={1}
        focusSequence={1}
        onQueryChange={vi.fn()}
        onToggleCaseSensitive={vi.fn()}
        onToggleRegex={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrevious={vi.fn()}
        onClose={onClose}
      />,
    );

    const matchCaseButton = screen.getByRole("button", { name: "Match case" });
    const input = screen.getByRole("textbox", { name: "Find in terminal" });
    matchCaseButton.focus();
    expect(matchCaseButton).toHaveFocus();

    // Cmd+Shift+F (global Search Threads) and macOS Ctrl+F must not be swallowed.
    const searchThreadsEvent = new KeyboardEvent("keydown", {
      key: "f",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    matchCaseButton.dispatchEvent(searchThreadsEvent);
    expect(searchThreadsEvent.defaultPrevented).toBe(false);
    expect(matchCaseButton).toHaveFocus();

    const macCtrlFEvent = new KeyboardEvent("keydown", {
      key: "f",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    matchCaseButton.dispatchEvent(macCtrlFEvent);
    expect(macCtrlFEvent.defaultPrevented).toBe(false);
    expect(matchCaseButton).toHaveFocus();

    fireEvent.keyDown(matchCaseButton, { key: "f", metaKey: true });
    expect(input).toHaveFocus();

    matchCaseButton.focus();
    fireEvent.keyDown(matchCaseButton, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
