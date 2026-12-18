import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegratedTerminalPane, IntegratedTerminalsController } from "../../../lib/useIntegratedTerminals";

vi.mock("../IntegratedTerminal", () => ({
  IntegratedTerminal: (props: {
    sessionId: string; visible?: boolean; onHiddenOutput?: () => void; focusRequest?: number; resume?: boolean;
  }) => (
    <section aria-label="Integrated terminal" data-session-id={props.sessionId} data-focus-request={props.focusRequest ?? ""}
      data-resume={props.resume ? "true" : "false"} hidden={props.visible === false}>
      <button type="button" onClick={props.onHiddenOutput}>Simulate hidden output {props.sessionId}</button>
    </section>
  ),
}));

const copyText = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../lib/copy-text", () => ({ copyText }));

import { ThreadTerminalPanel } from "../ThreadTerminalPanel";

function controller(selected?: string): IntegratedTerminalsController {
  return {
    sessions: [],
    liveThreadKeys: new Set(),
    hiddenThreadKeys: new Set(),
    panes: [],
    heightByThread: {},
    widthByThread: {},
    maximizedByThread: {},
    selectedByThread: selected ? { "codex:thread-a": selected } : {},
    pendingCommandBySession: {},
    selectTerminal: vi.fn(),
    createTerminal: vi.fn(),
    runInTerminal: vi.fn(),
    consumePendingCommand: vi.fn(),
    renameTerminal: vi.fn(),
    isPanelOpen: () => true,
    togglePanel: vi.fn(),
    openPanel: vi.fn(),
    closeTerminal: vi.fn(),
    handleExit: vi.fn(),
    setHeight: vi.fn(),
    setWidth: vi.fn(),
    setMaximized: vi.fn(),
  };
}

function pane(sessionId: string, extra: Partial<IntegratedTerminalPane> = {}): IntegratedTerminalPane {
  return { threadKey: "codex:thread-a", sessionId, shell: "/bin/zsh", cwd: "/Users/dev/orbit", status: "running", ...extra };
}

function renderPanel(terminals: IntegratedTerminalsController, panes: IntegratedTerminalPane[]) {
  return render(
    <ThreadTerminalPanel terminals={terminals} threadKey="codex:thread-a" panes={panes} visible />,
  );
}

describe("ThreadTerminalPanel", () => {
  // Directories are shown home-relative through the preload's home directory.
  beforeEach(() => { (window as unknown as { __pwragentHomeDir?: string }).__pwragentHomeDir = "/Users/dev"; });
  afterEach(() => {
    cleanup();
    delete (window as unknown as { __pwragentHomeDir?: string }).__pwragentHomeDir;
  });

  it("maximizes from the grip by double-click or Enter, and a keyboard resize restores it", () => {
    const terminals = controller("a");
    const view = renderPanel(terminals, [pane("a")]);
    const grip = () => screen.getByRole("separator", { name: /^Resize terminal/ });
    fireEvent.doubleClick(grip());
    expect(terminals.setMaximized).toHaveBeenLastCalledWith("codex:thread-a", true);
    fireEvent.keyDown(grip(), { key: "Enter" });
    expect(terminals.setMaximized).toHaveBeenLastCalledWith("codex:thread-a", true);

    const maximized = { ...terminals, maximizedByThread: { "codex:thread-a": true } };
    view.rerender(<ThreadTerminalPanel terminals={maximized} threadKey="codex:thread-a" panes={[pane("a")]} visible />);
    expect(grip()).toHaveAccessibleName("Resize terminal, maximized");
    fireEvent.doubleClick(grip());
    expect(terminals.setMaximized).toHaveBeenLastCalledWith("codex:thread-a", false);
    vi.mocked(terminals.setMaximized).mockClear();
    fireEvent.keyDown(grip(), { key: "ArrowDown" });
    expect(terminals.setMaximized).toHaveBeenCalledWith("codex:thread-a", false);
  });

  it("keeps default names when a sibling closes", () => {
    const terminals = controller("a");
    const view = renderPanel(terminals, [pane("a"), pane("b"), pane("c")]);
    expect(screen.getAllByRole("tab").map((tab) => tab.querySelector(".thread-terminal-panel__name")?.textContent))
      .toEqual(["zsh", "zsh 2", "zsh 3"]);

    view.rerender(<ThreadTerminalPanel terminals={terminals} threadKey="codex:thread-a" panes={[pane("b"), pane("c")]} visible />);
    expect(screen.getAllByRole("tab").map((tab) => tab.querySelector(".thread-terminal-panel__name")?.textContent))
      .toEqual(["zsh 2", "zsh 3"]);

    view.rerender(<ThreadTerminalPanel terminals={terminals} threadKey="codex:thread-a" panes={[pane("b"), pane("c"), pane("d")]} visible />);
    expect(screen.getByRole("tab", { name: /^zsh\b(?! \d)/ })).toHaveAttribute("id", "terminal-tab-d");
  });

  it("shows the working directory for a live shell and the exit code for a failed one", () => {
    const terminals = controller("b");
    renderPanel(terminals, [pane("a"), pane("b", { name: "Tests", status: "exited", exitCode: 1 })]);

    expect(screen.getByRole("tab", { name: /zsh/ })).toHaveTextContent("~/orbit");
    expect(screen.getByRole("tab", { name: /zsh/ })).toHaveTextContent("Running");
    expect(screen.getByRole("tab", { name: /Tests/ })).toHaveTextContent("Exited · code 1");
    expect(screen.getByText("Exited with code 1")).toBeVisible();
    const tests = () => document.querySelector('[data-session-id="b"]')!;
    expect(tests()).toHaveAttribute("data-resume", "false");

    // Restart happens in place: the same tab asks for a shell under its own id.
    fireEvent.click(screen.getByRole("button", { name: "Restart shell" }));
    expect(terminals.createTerminal).not.toHaveBeenCalled();
    expect(tests()).toHaveAttribute("data-resume", "true");
    expect(tests()).toHaveAttribute("data-focus-request", "1");
  });

  it("resumes saved history the first time it is shown, and not before", () => {
    const terminals = controller("a");
    const view = renderPanel(terminals, [pane("a"), pane("b", { status: "restored" })]);
    const saved = () => document.querySelector('[data-session-id="b"]')!;
    expect(screen.getByRole("tab", { name: /zsh 2/ })).toHaveTextContent("Resumes when opened");
    expect(saved()).toHaveAttribute("data-resume", "false");

    view.rerender(<ThreadTerminalPanel terminals={controller("b")} threadKey="codex:thread-a"
      panes={[pane("a"), pane("b", { status: "restored" })]} visible />);
    expect(saved()).toHaveAttribute("data-resume", "true");
    expect(screen.queryByRole("button", { name: /New shell here|Restart shell/ })).not.toBeInTheDocument();
  });

  it("marks output from a terminal that is not on screen until it is selected", () => {
    const terminals = controller("a");
    const view = renderPanel(terminals, [pane("a"), pane("b")]);
    const dot = () => screen.getByRole("tab", { name: /zsh 2/ }).querySelector(".thread-terminal-panel__dot");
    expect(dot()).toHaveClass("is-running");

    act(() => { fireEvent.click(screen.getByText("Simulate hidden output b")); });
    expect(dot()).toHaveClass("is-unseen");
    expect(screen.getByRole("tab", { name: /zsh 2/ })).toHaveTextContent("Running, new output");

    const selectB = controller("b");
    view.rerender(<ThreadTerminalPanel terminals={selectB} threadKey="codex:thread-a" panes={[pane("a"), pane("b")]} visible />);
    expect(dot()).toHaveClass("is-running");
  });

  it("renames in place from F2 and cancels on Escape", () => {
    const terminals = controller("a");
    renderPanel(terminals, [pane("a")]);

    fireEvent.keyDown(screen.getByRole("tab"), { key: "F2" });
    const input = screen.getByRole("textbox", { name: "Terminal name" });
    fireEvent.change(input, { target: { value: "Build" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Terminal name" })).not.toBeInTheDocument();
    expect(terminals.renameTerminal).not.toHaveBeenCalled();

    fireEvent.doubleClick(screen.getByRole("tab"));
    fireEvent.change(screen.getByRole("textbox", { name: "Terminal name" }), { target: { value: "Build" } });
    fireEvent.submit(screen.getByRole("textbox", { name: "Terminal name" }));
    expect(terminals.renameTerminal).toHaveBeenCalledWith("a", "Build");
    expect(screen.queryByRole("button", { name: "Rename terminal" })).not.toBeInTheDocument();
  });

  it("puts the keyboard in a terminal when its tab is clicked, but not on arrow keys", () => {
    const terminals = controller("a");
    renderPanel(terminals, [pane("a"), pane("b")]);
    const terminal = (sessionId: string) => document.querySelector(`[data-session-id="${sessionId}"]`)!;

    fireEvent.keyDown(screen.getByRole("tab", { name: /^zsh(?! 2)/ }), { key: "ArrowDown" });
    expect(terminals.selectTerminal).toHaveBeenCalledWith("codex:thread-a", "b");
    expect(terminal("b")).toHaveAttribute("data-focus-request", "");

    fireEvent.click(screen.getByRole("tab", { name: /zsh 2/ }));
    expect(terminals.selectTerminal).toHaveBeenLastCalledWith("codex:thread-a", "b");
    expect(terminal("b")).toHaveAttribute("data-focus-request", "1");
    expect(terminal("a")).toHaveAttribute("data-focus-request", "");
  });

  it("is a strip of tiles that flies out with names on hover and keyboard focus", () => {
    vi.useFakeTimers();
    try {
      const terminals = controller("a");
      renderPanel(terminals, [pane("a", { name: "Build" }), pane("b", { name: "Tests", status: "exited", exitCode: 1 })]);
      const rail = () => document.querySelector(".thread-terminal-panel__rail")!;

      expect(rail()).not.toHaveClass("is-open");
      expect(screen.getByRole("tab", { name: /Build/ }).querySelector(".thread-terminal-panel__tile")).toHaveTextContent("B");
      expect(screen.getByRole("tab", { name: /Tests/ })).toHaveTextContent("Exited · code 1");
      expect(screen.queryByRole("button", { name: /Expand|Collapse|Hide terminals/ })).not.toBeInTheDocument();

      fireEvent.pointerEnter(rail());
      expect(rail()).not.toHaveClass("is-open");
      act(() => { vi.advanceTimersByTime(150); });
      expect(rail()).toHaveClass("is-open");
      fireEvent.pointerLeave(rail());
      act(() => { vi.advanceTimersByTime(250); });
      expect(rail()).not.toHaveClass("is-open");

      // A click focuses the tab on pointerdown; that must not open the rail
      // mid-click. Keyboard focus does open it.
      fireEvent.pointerDown(screen.getByRole("tab", { name: /Tests/ }));
      act(() => { screen.getByRole("tab", { name: /Tests/ }).focus(); });
      expect(rail()).not.toHaveClass("is-open");
      fireEvent.pointerUp(screen.getByRole("tab", { name: /Tests/ }));
      act(() => { screen.getByRole("tab", { name: /Build/ }).focus(); });
      expect(rail()).toHaveClass("is-open");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a menu on right-click with rename, copy path, restart and close", () => {
    const terminals = controller("a");
    renderPanel(terminals, [pane("a", { name: "Build" }), pane("b", { name: "Tests", status: "exited", exitCode: 1 })]);

    fireEvent.contextMenu(screen.getByRole("tab", { name: /Build/ }), { clientX: 400, clientY: 200 });
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent))
      .toEqual(["RenameF2", "Copy path", "New terminal here", "Close terminalDel"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
    expect(copyText).toHaveBeenCalledWith("/Users/dev/orbit", undefined);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(screen.getByRole("tab", { name: /Tests/ }), { clientX: 400, clientY: 230 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Restart shell" }));
    expect(document.querySelector('[data-session-id="b"]')).toHaveAttribute("data-resume", "true");

    fireEvent.contextMenu(screen.getByRole("tab", { name: /Build/ }), { clientX: 400, clientY: 200 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }));
    expect(screen.getByRole("textbox", { name: "Terminal name" })).toHaveValue("Build");

    fireEvent.contextMenu(screen.getByRole("tab", { name: /Tests/ }), { clientX: 400, clientY: 230 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Close terminal/ }));
    expect(terminals.closeTerminal).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "b" }));
  });

  it("drops the menu when its terminal goes away", () => {
    const terminals = controller("a");
    const view = renderPanel(terminals, [pane("a", { name: "Build" }), pane("b", { name: "Tests" })]);
    fireEvent.contextMenu(screen.getByRole("tab", { name: /Tests/ }), { clientX: 400, clientY: 230 });
    expect(screen.getByRole("menu")).toBeInTheDocument();

    view.rerender(<ThreadTerminalPanel terminals={terminals} threadKey="codex:thread-a" panes={[pane("a", { name: "Build" })]} visible />);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(document.querySelector(".thread-terminal-panel__rail")).not.toHaveClass("is-open");
  });

  // A window too short for the remembered height paints the panel shorter
  // (it shrinks to fit beside the composer). Found by the terminal-panel
  // layout model: resizing from the remembered 560px made a 60px drag down,
  // or two ArrowDown steps, land above the painted 490px, so nothing moved.
  describe("resizing a panel painted shorter than its remembered height", () => {
    function renderShrunkPanel() {
      const terminals = { ...controller("a"), heightByThread: { "codex:thread-a": 560 } };
      renderPanel(terminals, [pane("a")]);
      const grip = screen.getByRole("separator", { name: "Resize terminal" });
      grip.setPointerCapture = vi.fn();
      vi.spyOn(grip.parentElement!, "getBoundingClientRect").mockReturnValue(
        { height: 490 } as DOMRect,
      );
      return { terminals, grip };
    }

    function pointer(target: HTMLElement, type: string, clientY: number) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, button: 0, buttons: 1, clientX: 0, clientY });
      fireEvent(target, event);
    }

    it("drags from the painted height", () => {
      const { terminals, grip } = renderShrunkPanel();
      pointer(grip, "pointerdown", 300);
      pointer(grip, "pointermove", 360);
      expect(terminals.setHeight).toHaveBeenLastCalledWith("codex:thread-a", 430);
      // Back above the start: the panel cannot paint taller, so the
      // remembered height stands.
      pointer(grip, "pointermove", 260);
      expect(terminals.setHeight).toHaveBeenLastCalledWith("codex:thread-a", 560);
    });

    it("steps down from the painted height with the arrow keys", () => {
      const { terminals, grip } = renderShrunkPanel();
      fireEvent.keyDown(grip, { key: "ArrowDown" });
      expect(terminals.setHeight).toHaveBeenLastCalledWith("codex:thread-a", 474);
    });

    // Starting from the painted height must not lower the remembered one:
    // a press with no movement, or ArrowUp, set 490 or 506 here and the
    // terminal came back short once the window grew.
    it("keeps the remembered height when pressed or asked to grow", () => {
      const { terminals, grip } = renderShrunkPanel();
      pointer(grip, "pointerdown", 300);
      pointer(grip, "pointermove", 300);
      expect(terminals.setHeight).toHaveBeenLastCalledWith("codex:thread-a", 560);
      pointer(grip, "pointermove", 280);
      expect(terminals.setHeight).toHaveBeenLastCalledWith("codex:thread-a", 560);
      fireEvent.keyDown(grip, { key: "ArrowUp" });
      expect(terminals.setHeight).toHaveBeenLastCalledWith("codex:thread-a", 560);
    });

    it("reports the painted height to assistive technology", () => {
      class ImmediateResizeObserver {
        constructor(private readonly callback: () => void) {}
        observe() { this.callback(); }
        disconnect() {}
      }
      vi.stubGlobal("ResizeObserver", ImmediateResizeObserver);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ height: 490 } as DOMRect);
      try {
        renderPanel({ ...controller("a"), heightByThread: { "codex:thread-a": 560 } }, [pane("a")]);
        expect(screen.getByRole("separator", { name: "Resize terminal" })).toHaveAttribute("aria-valuenow", "490");
      } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
    });
  });

  // Docked right, the grip is vertical on the panel's left edge and sizes the
  // width on the bottom grip's model: from the painted width (a narrow window
  // paints it below the remembered one), never forgetting the remembered
  // width when asked to grow.
  describe("docked right", () => {
    const right = { dock: "right", fellBack: false } as const;

    function renderRightPanel(remembered?: number) {
      const terminals = {
        ...controller("a"),
        widthByThread: remembered === undefined ? {} : { "codex:thread-a": remembered } as Record<string, number>,
      };
      render(
        <ThreadTerminalPanel terminals={terminals} threadKey="codex:thread-a" panes={[pane("a")]}
          visible placement={right} />,
      );
      const grip = screen.getByRole("separator", { name: "Resize terminal" });
      grip.setPointerCapture = vi.fn();
      vi.spyOn(grip.parentElement!, "getBoundingClientRect").mockReturnValue({ width: 520 } as DOMRect);
      return { terminals, grip };
    }

    function pointer(target: HTMLElement, type: string, clientX: number) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, button: 0, buttons: 1, clientX, clientY: 0 });
      fireEvent(target, event);
    }

    it("puts a vertical grip on the panel, not the bottom dock's horizontal one", () => {
      renderRightPanel(600);
      expect(screen.getByRole("separator", { name: "Resize terminal" }))
        .toHaveAttribute("aria-orientation", "vertical");
    });

    it("grows leftward with the pointer and shrinks rightward, from the painted width", () => {
      const { terminals, grip } = renderRightPanel(600);
      pointer(grip, "pointerdown", 700);
      pointer(grip, "pointermove", 740);
      expect(terminals.setWidth).toHaveBeenLastCalledWith("codex:thread-a", 480);
      // Back past the start: the panel cannot paint wider here, so the
      // remembered width stands.
      pointer(grip, "pointermove", 660);
      expect(terminals.setWidth).toHaveBeenLastCalledWith("codex:thread-a", 600);
      pointer(grip, "pointermove", 600);
      expect(terminals.setWidth).toHaveBeenLastCalledWith("codex:thread-a", 620);
    });

    it("steps with ArrowLeft and ArrowRight", () => {
      const { terminals, grip } = renderRightPanel();
      fireEvent.keyDown(grip, { key: "ArrowLeft" });
      expect(terminals.setWidth).toHaveBeenLastCalledWith("codex:thread-a", 536);
      fireEvent.keyDown(grip, { key: "ArrowRight" });
      expect(terminals.setWidth).toHaveBeenLastCalledWith("codex:thread-a", 504);
      // Up and Down belong to the bottom grip.
      vi.mocked(terminals.setWidth).mockClear();
      fireEvent.keyDown(grip, { key: "ArrowUp" });
      expect(terminals.setWidth).not.toHaveBeenCalled();
      expect(terminals.setHeight).not.toHaveBeenCalled();
    });

    it("never remembers a width below the right dock's minimum", () => {
      const { terminals, grip } = renderRightPanel(400);
      pointer(grip, "pointerdown", 700);
      pointer(grip, "pointermove", 1000);
      expect(terminals.setWidth).toHaveBeenLastCalledWith("codex:thread-a", 360);
    });

    // Maximized, the panel paints the layout's whole width, which a wide
    // window puts past the separator's range. Report the remembered width,
    // as the bottom grip reports its remembered height.
    it("keeps aria-valuenow inside the separator's range when maximized", () => {
      class ImmediateResizeObserver {
        constructor(private readonly callback: () => void) {}
        observe() { this.callback(); }
        disconnect() {}
      }
      vi.stubGlobal("ResizeObserver", ImmediateResizeObserver);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 2512, height: 800 } as DOMRect);
      try {
        const terminals = {
          ...controller("a"),
          maximizedByThread: { "codex:thread-a": true },
          widthByThread: { "codex:thread-a": 540 } as Record<string, number>,
        };
        render(
          <ThreadTerminalPanel terminals={terminals} threadKey="codex:thread-a" panes={[pane("a")]}
            visible placement={right} />,
        );
        const grip = screen.getByRole("separator", { name: "Resize terminal, maximized" });
        expect(grip).toHaveAttribute("aria-valuenow", "540");
        expect(Number(grip.getAttribute("aria-valuenow")))
          .toBeLessThanOrEqual(Number(grip.getAttribute("aria-valuemax")));
      } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
    });

    it("maximizes with Enter and gives the column back on an arrow key", () => {
      const terminals = { ...controller("a"), maximizedByThread: { "codex:thread-a": true } };
      render(
        <ThreadTerminalPanel terminals={terminals} threadKey="codex:thread-a" panes={[pane("a")]}
          visible placement={right} />,
      );
      const grip = screen.getByRole("separator", { name: "Resize terminal, maximized" });
      fireEvent.keyDown(grip, { key: "Enter" });
      expect(terminals.setMaximized).toHaveBeenLastCalledWith("codex:thread-a", false);
      fireEvent.keyDown(grip, { key: "ArrowLeft" });
      expect(terminals.setMaximized).toHaveBeenLastCalledWith("codex:thread-a", false);
    });
  });

  // The panel measures what it paints for its grip's aria-valuenow. Docked at
  // the bottom that is the height; docked right, the width. Measuring both
  // re-rendered a bottom panel, every pane in it, on every frame of a
  // horizontal window resize, which changes only its width.
  describe("painted-size tracking", () => {
    function renderMeasured(placement: { dock: "bottom" | "right"; fellBack: boolean }) {
      let fire: () => void = () => undefined;
      class ManualResizeObserver {
        constructor(private readonly callback: () => void) { fire = () => callback(); }
        observe() { this.callback(); }
        disconnect() {}
      }
      vi.stubGlobal("ResizeObserver", ManualResizeObserver);
      const box = { width: 900, height: 300 };
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ ...box } as DOMRect));
      let commits = 0;
      render(
        <Profiler id="panel" onRender={() => { commits += 1; }}>
          <ThreadTerminalPanel terminals={controller("a")} threadKey="codex:thread-a"
            panes={[pane("a"), pane("b"), pane("c")]} visible placement={placement} />
        </Profiler>,
      );
      return {
        resize(next: Partial<typeof box>) {
          Object.assign(box, next);
          act(() => fire());
        },
        takeCommits() {
          const taken = commits;
          commits = 0;
          return taken;
        },
      };
    }

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it("does not re-render a bottom panel when only its width changes", () => {
      const panel = renderMeasured({ dock: "bottom", fellBack: false });
      panel.takeCommits();
      for (const width of [920, 940, 960, 980]) panel.resize({ width });
      expect(panel.takeCommits()).toBe(0);
      panel.resize({ height: 280 });
      expect(panel.takeCommits()).toBe(1);
    });

    it("does not re-render a right panel when only its height changes", () => {
      const panel = renderMeasured({ dock: "right", fellBack: false });
      panel.takeCommits();
      for (const height of [320, 340, 360]) panel.resize({ height });
      expect(panel.takeCommits()).toBe(0);
      panel.resize({ width: 600 });
      expect(panel.takeCommits()).toBe(1);
    });
  });

  describe("the dock button", () => {
    function renderDocked(placement: { dock: "bottom" | "right"; fellBack: boolean }) {
      const onDockChange = vi.fn();
      render(
        <ThreadTerminalPanel terminals={controller("a")} threadKey="codex:thread-a" panes={[pane("a")]}
          visible placement={placement} onDockChange={onDockChange} />,
      );
      return onDockChange;
    }

    it("moves a bottom terminal to the right", () => {
      const onDockChange = renderDocked({ dock: "bottom", fellBack: false });
      fireEvent.click(screen.getByRole("button", { name: "Dock terminal at the right" }));
      expect(onDockChange).toHaveBeenCalledWith("right");
    });

    it("moves a right terminal to the bottom", () => {
      const onDockChange = renderDocked({ dock: "right", fellBack: false });
      fireEvent.click(screen.getByRole("button", { name: "Dock terminal at the bottom" }));
      expect(onDockChange).toHaveBeenCalledWith("bottom");
    });

    // The setting says Right, the window is too narrow: the strip says so,
    // even folded, and a press keeps the terminal at the bottom.
    it("shows that a right terminal fell back to the bottom", () => {
      const onDockChange = renderDocked({ dock: "bottom", fellBack: true });
      const button = screen.getByRole("button", { name: /window is too narrow for a right terminal/ });
      expect(button).toHaveClass("is-fell-back");
      expect(button.querySelector(".thread-terminal-panel__dot.is-fell-back")).not.toBeNull();
      fireEvent.click(button);
      expect(onDockChange).toHaveBeenCalledWith("bottom");
    });

    it("is absent without a way to change the setting", () => {
      render(<ThreadTerminalPanel terminals={controller("a")} threadKey="codex:thread-a" panes={[pane("a")]} visible />);
      expect(screen.queryByRole("button", { name: /^Dock terminal/ })).toBeNull();
    });
  });

  it("places row close button tooltips beside the rail without overlapping TERMINALS and keeps close buttons out of tablist", () => {
    const terminals = controller("a");
    renderPanel(terminals, [pane("a", { name: "zsh" }), pane("b", { name: "Tests" })]);
    const rail = document.querySelector<HTMLElement>(".thread-terminal-panel__rail")!;
    const closeButton = screen.getByRole("button", { name: "Close zsh" });
    const tablist = screen.getByRole("tablist", { name: "Terminals" });
    expect(tablist.contains(closeButton)).toBe(false);
    expect(closeButton).not.toHaveAttribute("data-tooltip");

    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
      top: 500, bottom: 760, left: 768, right: 1000, width: 232, height: 260, x: 768, y: 500, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(closeButton, "getBoundingClientRect").mockReturnValue({
      top: 535, bottom: 555, left: 936, right: 956, width: 20, height: 20, x: 936, y: 535, toJSON: () => ({}),
    } as DOMRect);

    act(() => { closeButton.focus(); });
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("Close zsh");
    // Tooltip is placed cleanly to the left of the rail (left <= rail.left - gap).
    expect(Number.parseFloat(tooltip.style.left)).toBeLessThan(768);
    expect(Number.parseFloat(tooltip.style.top)).toBeGreaterThanOrEqual(530);
    fireEvent.click(closeButton);
    expect(terminals.closeTerminal).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "a" }));
  });

  it("cycles tabs and creates new terminals via keyboard shortcuts", () => {
    const terminals = controller("a");
    renderPanel(terminals, [pane("a"), pane("b"), pane("c")]);
    const panel = screen.getByRole("region", { name: "Thread terminals" });

    fireEvent.keyDown(panel, { key: "]", metaKey: true, shiftKey: true });
    expect(terminals.selectTerminal).toHaveBeenLastCalledWith("codex:thread-a", "b");

    fireEvent.keyDown(panel, { key: "[", metaKey: true, shiftKey: true });
    expect(terminals.selectTerminal).toHaveBeenLastCalledWith("codex:thread-a", "c");

    fireEvent.keyDown(panel, { key: "PageDown", ctrlKey: true });
    expect(terminals.selectTerminal).toHaveBeenLastCalledWith("codex:thread-a", "b");

    fireEvent.keyDown(panel, { key: "t", metaKey: true, shiftKey: true });
    expect(terminals.createTerminal).toHaveBeenCalledWith("codex:thread-a", "/Users/dev/orbit", undefined);
  });
});
