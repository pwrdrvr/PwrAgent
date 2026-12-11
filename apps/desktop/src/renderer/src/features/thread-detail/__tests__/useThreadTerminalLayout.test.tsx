import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IntegratedTerminalsController } from "../../../lib/useIntegratedTerminals";
import { useThreadTerminalLayout } from "../useThreadTerminalLayout";

type PwrWindow = Window & { pwragent?: { platform?: string } };

function controller(open: boolean, maximized = false): IntegratedTerminalsController {
  return {
    sessions: [],
    liveThreadKeys: new Set(),
    hiddenThreadKeys: new Set(),
    panes: [],
    heightByThread: {},
    maximizedByThread: maximized ? { "codex:thread-a": true } : {},
    selectedByThread: {},
    pendingCommandBySession: {},
    selectTerminal: vi.fn(),
    createTerminal: vi.fn(),
    runInTerminal: vi.fn(),
    consumePendingCommand: vi.fn(),
    renameTerminal: vi.fn(),
    isPanelOpen: () => open,
    togglePanel: vi.fn(),
    openPanel: vi.fn(),
    closeTerminal: vi.fn(),
    handleExit: vi.fn(),
    setHeight: vi.fn(),
    setMaximized: vi.fn(),
  };
}

function press(init: KeyboardEventInit) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

describe("useThreadTerminalLayout", () => {
  afterEach(() => {
    delete (window as PwrWindow).pwragent;
  });

  it("toggles with ⌘J and maximizes a closed terminal with ⇧⌘J, opening it first", () => {
    (window as PwrWindow).pwragent = { platform: "darwin" };
    const terminals = controller(false);
    renderHook(() => useThreadTerminalLayout({
      terminals, thread: undefined, threadKey: "codex:thread-a", threadView: true,
    }));
    press({ metaKey: true, code: "KeyJ", key: "j" });
    expect(terminals.togglePanel).toHaveBeenCalledWith("codex:thread-a", undefined, undefined);
    press({ metaKey: true, shiftKey: true, code: "KeyJ", key: "J" });
    expect(terminals.openPanel).toHaveBeenCalledWith("codex:thread-a", undefined, undefined);
    expect(terminals.setMaximized).toHaveBeenLastCalledWith("codex:thread-a", true);
  });

  it("restores a maximized terminal with ⇧⌘J and listens only in the thread view", () => {
    (window as PwrWindow).pwragent = { platform: "darwin" };
    const terminals = controller(true, true);
    const { rerender } = renderHook(({ threadView }) => useThreadTerminalLayout({
      terminals, thread: undefined, threadKey: "codex:thread-a", threadView,
    }), { initialProps: { threadView: true } });
    press({ metaKey: true, shiftKey: true, code: "KeyJ", key: "J" });
    expect(terminals.openPanel).not.toHaveBeenCalled();
    expect(terminals.setMaximized).toHaveBeenLastCalledWith("codex:thread-a", false);

    rerender({ threadView: false });
    vi.mocked(terminals.togglePanel).mockClear();
    press({ metaKey: true, code: "KeyJ", key: "j" });
    expect(terminals.togglePanel).not.toHaveBeenCalled();
  });
});
