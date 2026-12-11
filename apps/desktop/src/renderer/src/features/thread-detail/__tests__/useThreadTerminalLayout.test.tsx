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
    widthByThread: {},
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
    setWidth: vi.fn(),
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

  describe("docked right", () => {
    /** `.thread-view > .thread-view__layout`, `width` wide. */
    function layout(width: number) {
      const view = document.createElement("div");
      view.className = "thread-view";
      const element = document.createElement("div");
      element.className = "thread-view__layout";
      Object.defineProperty(element, "clientWidth", { configurable: true, value: width });
      view.append(element);
      document.body.append(view);
      return { view, element };
    }

    afterEach(() => {
      document.body.replaceChildren();
    });

    function renderDocked(terminals: IntegratedTerminalsController, width: number, railPinned = false) {
      const { view, element } = layout(width);
      const hook = renderHook(() => useThreadTerminalLayout({
        terminals,
        thread: undefined,
        threadKey: "codex:thread-a",
        threadView: true,
        dockPreference: "right",
        railPinned,
      }));
      act(() => hook.result.current.setLayout(element));
      return { ...hook, view };
    }

    it("docks an open terminal right and writes its width and the rail's cap", () => {
      const terminals = { ...controller(true), widthByThread: { "codex:thread-a": 500 } };
      const { result, view } = renderDocked(terminals, 1400, true);
      expect(result.current.placement).toEqual({ dock: "right", fellBack: false });
      expect(view.style.getPropertyValue("--thread-terminal-side-width")).toBe("500px");
      // 1400 less the spine, the chat's 400 and the terminal's 500.
      expect(view.style.getPropertyValue("--thread-terminal-rail-cap")).toBe("452px");
    });

    // The slot is ready before the terminal opens, but a closed terminal
    // takes no width from the chat or the rail.
    it("writes nothing while the terminal is closed", () => {
      const { result, view } = renderDocked(controller(false), 1400, true);
      expect(result.current.placement).toEqual({ dock: "right", fellBack: false });
      // The layout keeps the rail's gutter unanimated whenever Right is set,
      // so dropping the cap on close never animates it.
      expect(result.current.layoutDock).toBe("right");
      expect(view.style.getPropertyValue("--thread-terminal-side-width")).toBe("");
      expect(view.style.getPropertyValue("--thread-terminal-rail-cap")).toBe("");
    });

    it("falls back to the bottom in a window too narrow for the chat beside it", () => {
      const { result, view } = renderDocked(controller(true), 834, true);
      expect(result.current.placement).toEqual({ dock: "bottom", fellBack: true });
      expect(result.current.layoutDock).toBe("right");
      expect(view.style.getPropertyValue("--thread-terminal-side-width")).toBe("");
    });

    it("clears its writes when the setting goes back to Bottom", () => {
      const { view, element } = layout(1400);
      const terminals = controller(true);
      const hook = renderHook(({ dockPreference }) => useThreadTerminalLayout({
        terminals, thread: undefined, threadKey: "codex:thread-a", threadView: true, dockPreference,
      }), { initialProps: { dockPreference: "right" as "right" | "bottom" } });
      act(() => hook.result.current.setLayout(element));
      expect(view.style.getPropertyValue("--thread-terminal-side-width")).not.toBe("");
      hook.rerender({ dockPreference: "bottom" });
      expect(hook.result.current.placement).toEqual({ dock: "bottom", fellBack: false });
      expect(hook.result.current.layoutDock).toBeUndefined();
      expect(view.style.getPropertyValue("--thread-terminal-side-width")).toBe("");
    });

    it("still toggles with ⌘J", () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      const terminals = controller(true);
      renderDocked(terminals, 1400);
      press({ metaKey: true, code: "KeyJ", key: "j" });
      expect(terminals.togglePanel).toHaveBeenCalledWith("codex:thread-a", undefined, undefined);
    });
  });
});
