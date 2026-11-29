import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTerminalChordHotkey } from "../useTerminalChordHotkey";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

const controlBackquote = { ctrlKey: true, code: "Backquote", key: "`" };

describe("useTerminalChordHotkey", () => {
  it("toggles the terminal on ⌃` from a text field, before the field sees the key", () => {
    const onToggle = vi.fn();
    renderHook(() => useTerminalChordHotkey(onToggle));
    // xterm takes its keystrokes from a textarea.
    const field = document.body.appendChild(document.createElement("textarea"));
    const fieldSaw = vi.fn();
    field.addEventListener("keydown", fieldSaw);

    const event = press(field, controlBackquote);

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(fieldSaw).not.toHaveBeenCalled();
  });

  it("does not toggle again while the chord is held", () => {
    const onToggle = vi.fn();
    renderHook(() => useTerminalChordHotkey(onToggle));

    press(window, controlBackquote);
    press(window, { ...controlBackquote, repeat: true });

    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("lets the chord through while no terminal can open", () => {
    renderHook(() => useTerminalChordHotkey(undefined));

    const event = press(window, controlBackquote);

    expect(event.defaultPrevented).toBe(false);
  });

  it("ignores a backquote without Control", () => {
    const onToggle = vi.fn();
    renderHook(() => useTerminalChordHotkey(onToggle));

    press(window, { code: "Backquote", key: "`" });

    expect(onToggle).not.toHaveBeenCalled();
  });
});
