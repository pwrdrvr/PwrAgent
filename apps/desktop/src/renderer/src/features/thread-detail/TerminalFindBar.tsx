import { useEffect, useRef } from "react";
import type { KeyboardEvent } from "react";

export type TerminalFindBarProps = {
  open: boolean;
  platform?: string;
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  resultIndex: number;
  resultCount: number;
  focusSequence: number;
  onQueryChange: (query: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleRegex: () => void;
  onFindNext: () => void;
  onFindPrevious: () => void;
  onClose: () => void;
};

const ICON_PROPS = {
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

export function TerminalFindBar({
  open,
  platform,
  query,
  caseSensitive,
  regex,
  resultIndex,
  resultCount,
  focusSequence,
  onQueryChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onFindNext,
  onFindPrevious,
  onClose,
}: TerminalFindBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [open, focusSequence]);

  if (!open) return null;

  const hasQuery = query.length > 0;
  const countLabel = !hasQuery
    ? ""
    : resultCount > 0
      ? `${resultIndex >= 0 ? resultIndex + 1 : 1} of ${resultCount}`
      : "No results";

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const isMac = platform === "darwin";
    const findModifier = isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
    if (findModifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) onFindPrevious();
      else onFindNext();
    }
  };

  return (
    <div
      className="terminal-find-bar"
      role="search"
      aria-label="Find in terminal"
      onKeyDown={handleContainerKeyDown}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <input
        ref={inputRef}
        type="text"
        className="terminal-find-bar__input"
        aria-label="Find in terminal"
        placeholder="Find in terminal…"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={handleInputKeyDown}
      />
      <span
        className={`terminal-find-bar__count${hasQuery && resultCount === 0 ? " is-empty" : ""}`}
        aria-live="polite"
      >
        {countLabel}
      </span>
      <div className="terminal-find-bar__actions">
        <button
          type="button"
          className={`terminal-find-bar__toggle${caseSensitive ? " is-active" : ""}`}
          aria-label="Match case"
          aria-pressed={caseSensitive}
          title="Match case"
          onClick={onToggleCaseSensitive}
        >
          Aa
        </button>
        <button
          type="button"
          className={`terminal-find-bar__toggle${regex ? " is-active" : ""}`}
          aria-label="Use regular expression"
          aria-pressed={regex}
          title="Use regular expression"
          onClick={onToggleRegex}
        >
          .*
        </button>
        <button
          type="button"
          className="terminal-find-bar__button"
          aria-label="Previous match"
          title="Previous match (Shift+Enter)"
          disabled={!hasQuery}
          onClick={onFindPrevious}
        >
          <svg {...ICON_PROPS}><path d="M4.5 9.5L8 6l3.5 3.5" /></svg>
        </button>
        <button
          type="button"
          className="terminal-find-bar__button"
          aria-label="Next match"
          title="Next match (Enter)"
          disabled={!hasQuery}
          onClick={onFindNext}
        >
          <svg {...ICON_PROPS}><path d="M4.5 6.5L8 10l3.5-3.5" /></svg>
        </button>
        <button
          type="button"
          className="terminal-find-bar__button"
          aria-label="Close find bar"
          title="Close (Esc)"
          onClick={onClose}
        >
          <svg {...ICON_PROPS}><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
        </button>
      </div>
    </div>
  );
}
