import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegratedTerminalCreateResponse, IntegratedTerminalExitEvent, IntegratedTerminalOutputEvent } from "../../../../../shared/integrated-terminal";
import type { DesktopApi } from "../../../lib/desktop-api";
import { TerminalPreferencesProvider } from "../../../lib/terminal-preferences";
import { IntegratedTerminal } from "../IntegratedTerminal";

const xtermState = vi.hoisted(() => ({
  instances: [] as Array<{
    cols: number;
    rows: number;
    options: unknown;
    unicode: { activeVersion: string };
    focus: ReturnType<typeof vi.fn>;
    handlers: Array<(data: string) => void>;
    emitData: (data: string) => void;
    write: ReturnType<typeof vi.fn>;
    keyHandler?: (event: KeyboardEvent) => boolean;
    selection: string;
    screenData: string;
    modes: { bracketedPasteMode: boolean };
    selectionHandlers: Array<() => void>;
    emitSelectionChange: (selection: string) => void;
    bufferLines: string[];
    linkProviders: unknown[];
  }>,
  deferWriteCallbacks: false,
  deferParsing: false,
  pendingWrites: [] as Array<() => void>,
  pendingWriteCallbacks: [] as Array<() => void>,
  replayDataEvents: new Map<string, string[]>(),
  fit: vi.fn(),
  searchFindNext: vi.fn(() => true),
  searchFindPrevious: vi.fn(() => true),
  searchClearDecorations: vi.fn(),
  searchResultsListener: undefined as ((event: { resultIndex: number; resultCount: number }) => void) | undefined,
  webLinksHandler: undefined as ((event: MouseEvent, uri: string) => void) | undefined,
  webglAttachCount: 0,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    unicode = { activeVersion: "6" };
    focus = vi.fn();
    handlers: Array<(data: string) => void> = [];
    keyHandler?: (event: KeyboardEvent) => boolean;
    selection = "";
    screenData = "";
    modes = { bracketedPasteMode: true };
    selectionHandlers: Array<() => void> = [];
    bufferLines: string[] = [];
    buffer = {
      active: {
        get length() {
          return this._lines().length;
        },
        _lines: () => this.bufferLines,
        getLine: (index: number) => {
          const text = this.bufferLines[index];
          return text === undefined
            ? undefined
            : { translateToString: (trimRight?: boolean) => (trimRight ? text.trimEnd() : text) };
        },
      },
    };
    linkProviders: unknown[] = [];

    constructor(public options: unknown) {
      xtermState.instances.push(this);
    }

    loadAddon = vi.fn((addon?: { activate?: (terminal: unknown) => void }) => {
      if (addon && typeof addon.activate === "function") {
        addon.activate(this);
      }
    });
    registerLinkProvider = vi.fn((provider: unknown) => {
      this.linkProviders.push(provider);
      return { dispose: vi.fn() };
    });
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }
    hasSelection = () => this.selection.length > 0;
    getSelection = () => this.selection;
    onSelectionChange(callback: () => void) {
      this.selectionHandlers.push(callback);
      return { dispose: vi.fn() };
    }
    emitSelectionChange(selection: string) {
      this.selection = selection;
      for (const handler of this.selectionHandlers) handler();
    }
    open = vi.fn();
    reset = vi.fn(() => { this.screenData = ""; });
    resize = vi.fn();
    write = vi.fn((data: string, callback?: () => void) => {
      const parse = () => {
        this.screenData += data;
        const responses = xtermState.replayDataEvents.get(data) ?? [];
        for (const response of responses) this.emitData(response);
        if (callback && xtermState.deferWriteCallbacks) xtermState.pendingWriteCallbacks.push(callback);
        else callback?.();
      };
      if (xtermState.deferParsing) xtermState.pendingWrites.push(parse);
      else parse();
    });
    dispose = vi.fn();

    onData(callback: (data: string) => void) {
      this.handlers.push(callback);
      return { dispose: vi.fn() };
    }

    emitData(data: string) {
      for (const handler of this.handlers) {
        handler(data);
      }
    }
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = xtermState.fit;
    proposeDimensions = vi.fn(() => ({ cols: 100, rows: 22 }));
  },
}));

vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class {},
}));

vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    findNext = xtermState.searchFindNext;
    findPrevious = xtermState.searchFindPrevious;
    clearDecorations = xtermState.searchClearDecorations;
    onDidChangeResults = (listener: (event: { resultIndex: number; resultCount: number }) => void) => {
      xtermState.searchResultsListener = listener;
      return { dispose: vi.fn() };
    };
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    constructor(readonly handler?: (event: MouseEvent, uri: string) => void) {
      xtermState.webLinksHandler = handler;
    }
    activate(terminal: { registerLinkProvider: (provider: unknown) => { dispose: () => void } }) {
      terminal.registerLinkProvider({ provideLinks: (_y: number, cb: (links: undefined) => void) => cb(undefined) });
    }
    dispose = vi.fn();
  },
}));

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    activate() {
      xtermState.webglAttachCount += 1;
    }
    onContextLoss = vi.fn(() => ({ dispose: vi.fn() }));
    dispose = vi.fn();
  },
}));

const nerdFontState = vi.hoisted(() => ({
  loadPromise: undefined as Promise<boolean> | undefined,
  loadCalls: 0,
}));

vi.mock("../../../lib/nerd-font-fallback", async (importActual) => {
  const actual =
    await importActual<typeof import("../../../lib/nerd-font-fallback")>();
  return {
    ...actual,
    ensureBundledNerdFontLoaded: () => {
      nerdFontState.loadCalls += 1;
      return nerdFontState.loadPromise ?? Promise.resolve(true);
    },
  };
});

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  constructor(readonly callback: () => void) {
    MockResizeObserver.instances.push(this);
  }
  observe = vi.fn();
  disconnect = vi.fn();
}

describe("IntegratedTerminal", () => {
  beforeEach(() => {
    xtermState.instances.length = 0;
    xtermState.deferWriteCallbacks = false;
    xtermState.deferParsing = false;
    xtermState.pendingWrites.length = 0;
    xtermState.pendingWriteCallbacks.length = 0;
    xtermState.replayDataEvents.clear();
    xtermState.fit.mockClear();
    xtermState.searchFindNext.mockClear();
    xtermState.searchFindPrevious.mockClear();
    xtermState.searchClearDecorations.mockClear();
    xtermState.searchResultsListener = undefined;
    xtermState.webglAttachCount = 0;
    nerdFontState.loadPromise = undefined;
    nerdFontState.loadCalls = 0;
    MockResizeObserver.instances = [];
    Object.defineProperty(window, "ResizeObserver", {
      configurable: true,
      value: MockResizeObserver,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("style");
  });

  it.each([
    ["linux", false],
    ["linux", true],
    ["win32", false],
    ["win32", true],
  ])("leaves native paste enabled without sending quoted-insert on %s (shift=%s)", async (platform, shiftKey) => {
    const writeIntegratedTerminal = vi.fn(async () => undefined);
    render(
      <IntegratedTerminal
        desktopApi={{
          platform,
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1", threadKey: "codex:thread-a", cwd: "/repo/a", shell: "/bin/bash",
          })),
          writeIntegratedTerminal,
        }}
        threadKey="codex:thread-a"
        height={260}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );
    await waitFor(() => expect(xtermState.instances[0]?.keyHandler).toBeDefined());
    const terminal = xtermState.instances[0]!;
    for (const type of ["keydown", "keypress", "keyup"]) {
      const event = new KeyboardEvent(type, { key: "v", ctrlKey: true, shiftKey, cancelable: true });
      expect(terminal.keyHandler!(event)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(writeIntegratedTerminal).not.toHaveBeenCalled();

    // xterm's native paste event emits one framed payload. Keep those frames:
    // Readline uses them to insert multiline commands without executing them.
    const paste = "\u001b[200~lsblk -o NAME,SIZE\r\u001b[201~";
    act(() => terminal.emitData(paste));
    expect(writeIntegratedTerminal).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1", data: paste,
    });
    expect(terminal.keyHandler!(new KeyboardEvent("keydown", { key: "c", ctrlKey: true }))).toBe(true);
    expect(terminal.keyHandler!(new KeyboardEvent("keydown", { key: "v", ctrlKey: true, altKey: true }))).toBe(true);
  });

  it("preserves macOS Command+V paste and Ctrl+V shell input", async () => {
    render(
      <IntegratedTerminal
        desktopApi={{
          platform: "darwin",
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1", threadKey: "codex:thread-a", cwd: "/repo/a", shell: "/bin/zsh",
          })),
        }}
        threadKey="codex:thread-a"
        height={260}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );
    await waitFor(() => expect(xtermState.instances[0]?.keyHandler).toBeDefined());
    const handler = xtermState.instances[0]!.keyHandler!;
    expect(handler(new KeyboardEvent("keydown", { key: "v", metaKey: true }))).toBe(true);
    expect(handler(new KeyboardEvent("keydown", { key: "v", ctrlKey: true }))).toBe(true);
    expect(handler(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, shiftKey: true }))).toBe(true);
  });

  it("copies a Linux terminal selection with Ctrl+Shift+C and requests its own context menu", async () => {
    const copyText = vi.fn(async () => undefined);
    const showIntegratedTerminalContextMenu = vi.fn(async () => undefined);
    const { container } = render(
      <IntegratedTerminal
        desktopApi={{
          platform: "linux",
          copyText,
          showIntegratedTerminalContextMenu,
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1", threadKey: "codex:thread-a", cwd: "/repo/a", shell: "/bin/bash",
          })),
        }}
        threadKey="codex:thread-a"
        height={260}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );
    await waitFor(() => expect(xtermState.instances[0]?.keyHandler).toBeDefined());
    const terminal = xtermState.instances[0]!;
    const viewport = container.querySelector(".integrated-terminal__viewport")!;
    fireEvent.contextMenu(viewport, { clientX: 20, clientY: 30 });
    expect(showIntegratedTerminalContextMenu).toHaveBeenLastCalledWith({ x: 20, y: 30, canCopy: false });

    terminal.selection = "selected shell output";
    for (const type of ["keydown", "keyup"]) {
      const event = new KeyboardEvent(type, { key: "C", ctrlKey: true, shiftKey: true, cancelable: true });
      expect(terminal.keyHandler!(event)).toBe(false);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(copyText).toHaveBeenCalledExactlyOnceWith("selected shell output");
    fireEvent.contextMenu(viewport, { clientX: 20, clientY: 30 });
    expect(showIntegratedTerminalContextMenu).toHaveBeenLastCalledWith({ x: 20, y: 30, canCopy: true });
  });

  it("passes concrete terminal palette colors to xterm", async () => {
    const terminalTokens = {
      "--font-mono": "IBM Plex Mono",
      "--terminal-bg": "#ffffff",
      "--terminal-fg": "#333333",
      "--terminal-cursor": "#d96d00",
      "--terminal-cursor-accent": "#ffffff",
      "--terminal-ansi-black": "#000000",
      "--terminal-ansi-red": "#cd3131",
      "--terminal-ansi-green": "#107c10",
      "--terminal-ansi-yellow": "#949800",
      "--terminal-ansi-blue": "#0451a5",
      "--terminal-ansi-magenta": "#bc05bc",
      "--terminal-ansi-cyan": "#0598bc",
      "--terminal-ansi-white": "#555555",
      "--terminal-ansi-bright-black": "#666666",
      "--terminal-ansi-bright-red": "#cd3131",
      "--terminal-ansi-bright-green": "#14ce14",
      "--terminal-ansi-bright-yellow": "#b5ba00",
      "--terminal-ansi-bright-blue": "#0451a5",
      "--terminal-ansi-bright-magenta": "#bc05bc",
      "--terminal-ansi-bright-cyan": "#0598bc",
      "--terminal-ansi-bright-white": "#a5a5a5",
      "--accent": "#c45200",
    };
    for (const [token, value] of Object.entries(terminalTokens)) {
      document.documentElement.style.setProperty(token, value);
    }

    render(
      <IntegratedTerminal
        desktopApi={{
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
          })),
          writeIntegratedTerminal: vi.fn(async () => undefined),
          resizeIntegratedTerminal: vi.fn(async () => undefined),
          onIntegratedTerminalOutput: vi.fn(() => () => undefined),
          onIntegratedTerminalExit: vi.fn(() => () => undefined),
          onIntegratedTerminalError: vi.fn(() => () => undefined),
        }}
        threadKey="codex:thread-a"
        cwd="/repo/a"
        height={260}
        onHeightChange={() => undefined}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));

    const options = xtermState.instances[0]!.options as {
      theme: Record<string, string>;
    };
    expect(options.theme).toMatchObject({
      background: "#ffffff",
      foreground: "#333333",
      cursor: "#d96d00",
      cursorAccent: "#ffffff",
      selectionBackground: "#c45200",
      black: "#000000",
      red: "#cd3131",
      green: "#107c10",
      yellow: "#949800",
      blue: "#0451a5",
      magenta: "#bc05bc",
      cyan: "#0598bc",
      white: "#555555",
      brightBlack: "#666666",
      brightWhite: "#a5a5a5",
    });
  });

  it("repaints from the live tokens when the theme changes", async () => {
    // The pane's background follows the theme through CSS, but xterm draws
    // text from the palette it was handed. A terminal opened under Blue Dark
    // kept Blue Dark's pale ink on Blue Light's pale canvas.
    const root = document.documentElement;
    const setTokens = (tokens: Record<string, string>) => {
      for (const [token, value] of Object.entries(tokens)) {
        root.style.setProperty(token, value);
      }
    };
    setTokens({
      "--terminal-bg": "#0f1724",
      "--terminal-fg": "#c9d6ea",
      "--terminal-cursor": "#7fbcff",
      "--terminal-ansi-yellow": "#e5c06a",
    });
    root.setAttribute("data-color-theme", "blue-dark");

    const { unmount } = render(
      <IntegratedTerminal
        desktopApi={{
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
          })),
          resizeIntegratedTerminal: vi.fn(async () => undefined),
        }}
        threadKey="codex:thread-a"
        height={260}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );
    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    const options = xtermState.instances[0]!.options as {
      theme: Record<string, string>;
    };
    expect(options.theme).toMatchObject({ foreground: "#c9d6ea", yellow: "#e5c06a" });

    // `applyAppearanceAttributes` flips both attributes for a scheme change.
    setTokens({
      "--terminal-bg": "#f3f7fc",
      "--terminal-fg": "#1f2f47",
      "--terminal-cursor": "#1f5fbf",
      "--terminal-ansi-yellow": "#8a6100",
    });
    root.setAttribute("data-theme", "light");
    root.setAttribute("data-color-theme", "blue-light");
    await waitFor(() => expect(options.theme).toMatchObject({
      background: "#f3f7fc",
      foreground: "#1f2f47",
      cursor: "#1f5fbf",
      yellow: "#8a6100",
    }));

    // A switch between two themes of the same scheme changes only
    // `data-color-theme`, and must repaint too.
    setTokens({ "--terminal-fg": "#2e2e33" });
    root.setAttribute("data-color-theme", "gray-light");
    await waitFor(() => expect(options.theme.foreground).toBe("#2e2e33"));

    unmount();
    setTokens({ "--terminal-fg": "#333333" });
    root.removeAttribute("data-color-theme");
    await Promise.resolve();
    expect(options.theme.foreground).toBe("#2e2e33");
    root.removeAttribute("data-theme");
  });

  it("holds text to 4.5:1 only while the operator opts in", async () => {
    const desktopApi: DesktopApi = {
      createIntegratedTerminal: vi.fn(async () => ({
        sessionId: "session-1",
        threadKey: "codex:thread-a",
        cwd: "/repo/a",
        shell: "/bin/zsh",
      })),
      resizeIntegratedTerminal: vi.fn(async () => undefined),
    };
    const pane = (minimumContrast: boolean) => (
      <TerminalPreferencesProvider minimumContrast={minimumContrast}>
        <IntegratedTerminal
          desktopApi={desktopApi}
          threadKey="codex:thread-a"
          height={260}
          onClose={() => undefined}
          onExit={() => undefined}
        />
      </TerminalPreferencesProvider>
    );
    const { rerender } = render(pane(true));
    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    const options = xtermState.instances[0]!.options as {
      minimumContrastRatio: number;
    };
    expect(options.minimumContrastRatio).toBe(4.5);

    // Applied to the running terminal, not only to the next one.
    rerender(pane(false));
    expect(options.minimumContrastRatio).toBe(1);
    expect(xtermState.instances).toHaveLength(1);
  });

  it("leaves every color alone where no preference is provided", async () => {
    render(
      <IntegratedTerminal
        desktopApi={{
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
          })),
        }}
        threadKey="codex:thread-a"
        height={260}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );
    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    expect(
      (xtermState.instances[0]!.options as { minimumContrastRatio: number })
        .minimumContrastRatio,
    ).toBe(1);
  });

  it("loads the bundled Symbols Nerd Font Mono face before opening with the cross-platform Nerd Font fallback stack", async () => {
    // A powerline prompt's icons are Nerd Font private-use glyphs that
    // nothing in --font-mono carries, so they drew as tofu boxes.
    document.documentElement.style.setProperty(
      "--font-mono",
      '"Geist Mono", "SF Mono", monospace',
    );
    let resolveLoad: (loaded: boolean) => void = () => undefined;
    nerdFontState.loadPromise = new Promise((resolve) => {
      resolveLoad = resolve;
    });
    render(
      <IntegratedTerminal
        desktopApi={{
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
          })),
        }}
        threadKey="codex:thread-a"
        height={260}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );
    await waitFor(() => expect(nerdFontState.loadCalls).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(xtermState.instances).toHaveLength(0);

    await act(async () => {
      resolveLoad(true);
      await nerdFontState.loadPromise;
    });
    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    const options = xtermState.instances[0]!.options as { fontFamily: string };
    expect(options.fontFamily).toContain('"Geist Mono", "SF Mono", "Symbols Nerd Font Mono"');
    expect(options.fontFamily).toContain('"MesloLGS NF"');
    expect(options.fontFamily).toMatch(/monospace$/);
  });

  it("enables Unicode 11, WebGL, link providers, and the Cmd/Ctrl+F terminal Find bar", async () => {
    render(
      <IntegratedTerminal
        desktopApi={{
          platform: "darwin",
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
          })),
        }}
        threadKey="codex:thread-a"
        cwd="/repo/a"
        height={260}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );
    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    const terminal = xtermState.instances[0]!;
    expect(terminal.unicode.activeVersion).toBe("11");
    expect(xtermState.webglAttachCount).toBe(1);
    expect(terminal.linkProviders.length).toBeGreaterThanOrEqual(2);

    const openEvent = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    act(() => {
      expect(terminal.keyHandler!(openEvent)).toBe(false);
    });
    expect(openEvent.defaultPrevented).toBe(true);

    const input = await screen.findByRole("textbox", { name: "Find in terminal" });
    fireEvent.change(input, { target: { value: "error" } });
    expect(xtermState.searchFindNext).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({ incremental: true, caseSensitive: false, regex: false }),
    );
    act(() => {
      xtermState.searchResultsListener?.({ resultIndex: 1, resultCount: 4 });
    });
    expect(screen.getByText("2 of 4")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(xtermState.searchFindPrevious).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({ caseSensitive: false, regex: false }),
    );

    terminal.focus.mockClear();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Find in terminal" })).not.toBeInTheDocument();
    expect(xtermState.searchClearDecorations).toHaveBeenCalled();
    expect(terminal.focus).toHaveBeenCalledTimes(1);
  });

  it("activates OSC-8, web, and workspace file links using response.cwd when cwd prop is omitted and blocks secrets/remote tilde", async () => {
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));
    const fileViewerContext = {
      key: "codex:thread-a",
      title: "Thread A",
      projectPath: "/repo/resolved",
    };

    try {
      render(
        <IntegratedTerminal
          desktopApi={{
            platform: "darwin",
            createIntegratedTerminal: vi.fn(async () => ({
              sessionId: "session-links",
              threadKey: "codex:thread-a",
              cwd: "/repo/resolved",
              shell: "/bin/zsh",
            })),
            openMarkdownFileViewer,
          }}
          fileViewerContext={fileViewerContext}
          threadKey="codex:thread-a"
          height={260}
          onClose={() => undefined}
          onExit={() => undefined}
        />,
      );
      await waitFor(() => expect(xtermState.instances).toHaveLength(1));
      await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("/repo/resolved"));
      const terminal = xtermState.instances[0]!;
      const click = { button: 0 } as MouseEvent;
      const dummyRange = { start: { x: 1, y: 1 }, end: { x: 8, y: 1 } };

      // 1. Web links addon opens allowed HTTP(S) URLs via window.open.
      xtermState.webLinksHandler?.(click, "https://pwragent.ai/docs");
      expect(windowOpen).toHaveBeenCalledWith("https://pwragent.ai/docs", "_blank", "noopener,noreferrer");

      // 2. OSC-8 linkHandler routes https to external browser, previewable file:// to Files viewer, and blocks secrets.
      const linkHandler = (terminal.options as {
        linkHandler?: { activate: (event: MouseEvent, text: string, range: unknown) => void };
      }).linkHandler;
      expect(linkHandler).toBeDefined();
      linkHandler!.activate(click, "https://pwragent.ai/osc8", dummyRange);
      expect(windowOpen).toHaveBeenCalledWith("https://pwragent.ai/osc8", "_blank", "noopener,noreferrer");
      linkHandler!.activate(click, "file:///repo/resolved/src/main.ts#L12C4", dummyRange);
      expect(openMarkdownFileViewer).toHaveBeenCalledWith({
        context: fileViewerContext,
        file: {
          path: "/repo/resolved/src/main.ts",
          label: "main.ts",
          line: 12,
          column: 4,
        },
      });
      linkHandler!.activate(click, "file:///repo/resolved/.env#L1", dummyRange);
      expect(openMarkdownFileViewer).toHaveBeenCalledTimes(1);

      // 3. Workspace file link provider resolves relative paths against response.cwd even with cwd prop omitted.
      terminal.bufferLines = ["FAIL src/app.ts:42:7 and .env:1"];
      const fileProvider = terminal.linkProviders[1] as {
        provideLinks: (y: number, cb: (links: Array<{ text: string; activate: (e: MouseEvent, t: string) => void }> | undefined) => void) => void;
      };
      let provided: Array<{ text: string; activate: (e: MouseEvent, t: string) => void }> | undefined;
      fileProvider.provideLinks(1, (links) => { provided = links; });
      expect(provided).toHaveLength(1);
      expect(provided![0]!.text).toBe("src/app.ts:42:7");
      provided![0]!.activate(click, provided![0]!.text);
      expect(openMarkdownFileViewer).toHaveBeenCalledWith({
        context: fileViewerContext,
        file: {
          path: "/repo/resolved/src/app.ts",
          label: "app.ts",
          line: 42,
          column: 7,
        },
      });
      expect(openMarkdownFileViewer).toHaveBeenCalledTimes(2);
    } finally {
      windowOpen.mockRestore();
    }
  });

  it("opens xterm only after the mono faces load", async () => {
    // xterm measures its cells once, at open(), and never again when a web
    // font arrives, so opening first would size the grid for the fallback.
    let resolveFonts: () => void = () => undefined;
    const fontsLoaded = new Promise<void>((resolve) => {
      resolveFonts = resolve;
    });
    const load = vi.fn(() => fontsLoaded.then(() => []));
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { load },
    });
    document.documentElement.style.setProperty("--font-mono", "\"Geist Mono\", monospace");

    try {
      render(
        <IntegratedTerminal
          desktopApi={{
            createIntegratedTerminal: vi.fn(async () => ({
              sessionId: "session-1",
              threadKey: "codex:thread-a",
              cwd: "/repo/a",
              shell: "/bin/zsh",
            })),
            writeIntegratedTerminal: vi.fn(async () => undefined),
            resizeIntegratedTerminal: vi.fn(async () => undefined),
            onIntegratedTerminalOutput: vi.fn(() => () => undefined),
            onIntegratedTerminalExit: vi.fn(() => () => undefined),
            onIntegratedTerminalError: vi.fn(() => () => undefined),
          }}
          threadKey="codex:thread-a"
          cwd="/repo/a"
          height={260}
          onHeightChange={() => undefined}
          onClose={() => undefined}
          onExit={() => undefined}
        />,
      );

      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      expect(load).toHaveBeenCalledWith("12px \"Geist Mono\", monospace");
      expect(load).toHaveBeenCalledWith("bold 12px \"Geist Mono\", monospace");
      // Let the xterm imports settle: only the font load holds it back now.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(xtermState.instances).toHaveLength(0);

      await act(async () => {
        resolveFonts();
        await fontsLoaded;
      });
      await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    } finally {
      delete (document as { fonts?: unknown }).fonts;
    }
  });

  it("buffers user input until the pty session attaches", async () => {
    let resolveCreate: (
      value: Awaited<ReturnType<NonNullable<DesktopApi["createIntegratedTerminal"]>>>,
    ) => void = () => undefined;
    const createIntegratedTerminal = vi.fn(
      () =>
        new Promise<
          Awaited<ReturnType<NonNullable<DesktopApi["createIntegratedTerminal"]>>>
        >((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const writeIntegratedTerminal = vi.fn(async () => undefined);

    render(
      <IntegratedTerminal
        desktopApi={{
          createIntegratedTerminal,
          writeIntegratedTerminal,
          resizeIntegratedTerminal: vi.fn(async () => undefined),
          onIntegratedTerminalOutput: vi.fn(() => () => undefined),
          onIntegratedTerminalExit: vi.fn(() => () => undefined),
          onIntegratedTerminalError: vi.fn(() => () => undefined),
        }}
        threadKey="codex:thread-a"
        cwd="/repo/a"
        height={260}
        onHeightChange={() => undefined}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));

    act(() => {
      xtermState.instances[0]!.emitData("exit\r");
    });
    expect(writeIntegratedTerminal).not.toHaveBeenCalled();

    await act(async () => {
      resolveCreate({
        sessionId: "session-1",
        threadKey: "codex:thread-a",
        cwd: "/repo/a",
        shell: "/bin/zsh",
      });
    });

    await waitFor(() => {
      expect(writeIntegratedTerminal).toHaveBeenCalledWith({
        sessionId: "session-1",
        data: "exit\r",
      });
    });
  });

  it("continues legacy buffered replay at its watermark without duplicating or reattaching", async () => {
    let output: Parameters<NonNullable<DesktopApi["onIntegratedTerminalOutput"]>>[0] | undefined;
    const createIntegratedTerminal = vi.fn(async () => ({
      sessionId: "session-1", threadKey: "codex:thread-a", cwd: "/repo/a", shell: "/bin/zsh",
      buffer: "saved terminal output", bufferSeq: 12,
    }));
    render(<IntegratedTerminal
      desktopApi={{
        createIntegratedTerminal,
        onIntegratedTerminalOutput: (listener) => { output = listener; return () => undefined; },
      }}
      sessionId="session-1" threadKey="codex:thread-a" height={260}
      onClose={() => undefined} onExit={() => undefined}
    />);
    await waitFor(() => expect(screen.getByText("/repo/a")).toBeInTheDocument());
    await act(async () => {
      output?.({ sessionId: "session-1", seq: 12, data: "already buffered" });
      output?.({ sessionId: "session-1", seq: 13, data: "next frame" });
    });
    expect(xtermState.instances[0]!.write).not.toHaveBeenCalledWith("already buffered");
    expect(xtermState.instances[0]!.write).toHaveBeenCalledWith("next frame");
    expect(createIntegratedTerminal).toHaveBeenCalledTimes(1);
  });

  it("marks hidden output queued during the attach replay once, above the snapshot watermark", async () => {
    const replay = await mountOutputReplay();
    await replay.answer(1, "snapshot");
    replay.show(false);
    replay.frame(1, "duplicate");
    replay.frame(2, "live");
    replay.frame(2, "duplicate");
    replay.drain();

    expect(replay.terminal.screenData).toBe("snapshotlive");
    expect(replay.onHiddenOutput).toHaveBeenCalledTimes(1);
    expect(replay.attach).toHaveBeenCalledTimes(1);
  });

  it("applies an owner replacement snapshot queued during attach before its following delta", async () => {
    const replay = await mountOutputReplay();
    replay.snapshot(3, "replacement", "\x1b[");
    replay.frame(3, "covered");
    replay.frame(4, "0mnext");
    await replay.answer(1, "outdated");
    replay.drain();

    expect(replay.terminal.screenData).toBe("replacement\x1b[0mnext");
    expect(replay.attach).toHaveBeenCalledTimes(1);
  });

  it.each(["live text", "a replacement snapshot"] as const)(
    "orders the owner's replacement after %s in xterm's parse queue",
    async (prior) => {
      const replay = await mountOutputReplay();
      await replay.answer(1, "saved");
      replay.drain();
      if (prior === "live text") replay.frame(2, "live");
      else replay.snapshot(2, "savedlive");
      replay.snapshot(2, "savedlive");
      replay.drain();

      expect(replay.terminal.screenData).toBe("savedlive");
      expect(replay.attach).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["first attach", "gap recovery"] as const)("keeps a shell read-only when it exits before the %s reply", async (phase) => {
    const replay = await mountOutputReplay();
    if (phase === "gap recovery") {
      await replay.answer(1, "saved");
      replay.drain();
      replay.frame(3, "after a gap");
    }
    replay.exit(4);
    await replay.answer(3, "final screen");
    replay.drain();
    act(() => replay.terminal.emitData("key"));
    expect(replay.terminal.screenData).toBe("final screen");
    expect(replay.onExit).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Shell exited with exit code 4")).toBeInTheDocument();
    expect(replay.write).not.toHaveBeenCalled();
  });

  it("repairs a gap queued during replay by attaching to the same shell without resuming it", async () => {
    const replay = await mountOutputReplay({ resume: true });
    await replay.answer(1, "snapshot");
    replay.show(false);
    replay.frame(3, "after missing frame");
    replay.drain();

    expect(replay.terminal.screenData).toBe("snapshot");
    expect(replay.attach).toHaveBeenCalledTimes(2);
    expect(replay.attach.mock.calls[1]?.[0]).toMatchObject({ sessionId: "replay-shell", attachOnly: true });
    expect(replay.attach.mock.calls[1]?.[0].resume).toBeUndefined();
    await replay.answer(3, "repaired");
    replay.frame(4, "live");
    replay.drain();

    expect(replay.terminal.screenData).toBe("repairedlive");
    expect(replay.onHiddenOutput).toHaveBeenCalled();
    expect(replay.attach).toHaveBeenCalledTimes(2);
  });

  it("does not send terminal replies from replayed output back to the pty", async () => {
    xtermState.replayDataEvents.set("saved terminal output", [
      "\u001b[>0;276;0c\u001b]10;rgb:cccc/cccc/cccc\u001b\\",
      "\u001b[0n",
      "\u001b[12;34R",
      "\u001b[?12;34R",
    ]);
    const writeIntegratedTerminal = vi.fn(async () => undefined);

    render(
      <IntegratedTerminal
        desktopApi={{
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
            buffer: "saved terminal output",
          })),
          writeIntegratedTerminal,
          resizeIntegratedTerminal: vi.fn(async () => undefined),
          onIntegratedTerminalOutput: vi.fn(() => () => undefined),
          onIntegratedTerminalExit: vi.fn(() => () => undefined),
          onIntegratedTerminalError: vi.fn(() => () => undefined),
        }}
        threadKey="codex:thread-a"
        cwd="/repo/a"
        height={260}
        onHeightChange={() => undefined}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    await waitFor(() => {
      expect(xtermState.instances[0]!.write).toHaveBeenCalled();
    });
    expect(xtermState.instances[0]!.write.mock.calls[0]?.[0]).toBe(
      "saved terminal output",
    );

    expect(writeIntegratedTerminal).not.toHaveBeenCalled();

    act(() => {
      xtermState.instances[0]!.emitData("echo still forwards\r");
    });

    await waitFor(() => {
      expect(writeIntegratedTerminal).toHaveBeenCalledWith({
        sessionId: "session-1",
        data: "echo still forwards\r",
      });
    });
  });

  it("queues user input typed while replayed output is still rendering", async () => {
    xtermState.deferWriteCallbacks = true;
    xtermState.replayDataEvents.set("saved terminal output", [
      "\u001b[>0;276;0c",
      "echo typed during replay\r",
    ]);
    const writeIntegratedTerminal = vi.fn(async () => undefined);

    render(
      <IntegratedTerminal
        desktopApi={{
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-1",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
            buffer: "saved terminal output",
          })),
          writeIntegratedTerminal,
          resizeIntegratedTerminal: vi.fn(async () => undefined),
          onIntegratedTerminalOutput: vi.fn(() => () => undefined),
          onIntegratedTerminalExit: vi.fn(() => () => undefined),
          onIntegratedTerminalError: vi.fn(() => () => undefined),
        }}
        threadKey="codex:thread-a"
        cwd="/repo/a"
        height={260}
        onHeightChange={() => undefined}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    await waitFor(() => {
      expect(xtermState.pendingWriteCallbacks).toHaveLength(1);
    });

    expect(writeIntegratedTerminal).not.toHaveBeenCalled();

    act(() => {
      xtermState.pendingWriteCallbacks.shift()?.();
      xtermState.pendingWriteCallbacks.shift()?.();
    });

    await waitFor(() => {
      expect(writeIntegratedTerminal).toHaveBeenCalledTimes(1);
      expect(writeIntegratedTerminal).toHaveBeenCalledWith({
        sessionId: "session-1",
        data: "echo typed during replay\r",
      });
    });
  });

  it("draws its own close and resize chrome when it is standalone", async () => {
    render(
      <IntegratedTerminal
        desktopApi={terminalApiStub()}
        threadKey="codex:thread-a"
        cwd="/repo/a"
        height={260}
        onHeightChange={() => undefined}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));

    expect(screen.getByLabelText("Close terminal")).toBeInTheDocument();
    expect(screen.getByLabelText("Resize terminal")).toBeInTheDocument();
  });

  // A hosting card supplies a title bar with its own close button and its
  // own resize grip. Drawing the pane's too put a second close 3px under
  // the card's and a panel-colored dead band under the bar.
  it("draws no close, handle, or remote chip when a card hosts it", async () => {
    render(
      <IntegratedTerminal
        chrome="hosted"
        desktopApi={terminalApiStub()}
        threadKey="codex:thread-a"
        cwd="/repo/a"
        height={260}
        remote={{
          target: { instanceId: "peer-1", scope: "remote" },
          instanceId: "peer-1",
          instanceLabel: "Peer One",
        }}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));

    expect(screen.queryByLabelText("Close terminal")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Resize terminal")).not.toBeInTheDocument();
    expect(screen.queryByText("Peer One")).not.toBeInTheDocument();
  });
  // The hosting card owns the resize affordance, so a height change must not
  // pull focus off the card's grip and into the shell.
  it("keeps focus off the shell when a hosted card resizes it", async () => {
    const api = terminalApiStub();
    const view = (height: number) => (
      <IntegratedTerminal
        chrome="hosted"
        desktopApi={api}
        threadKey="codex:thread-a"
        cwd="/repo/a"
        height={height}
        onClose={() => undefined}
        onExit={() => undefined}
      />
    );
    const { rerender } = render(view(260));

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    const terminal = xtermState.instances[0]!;
    terminal.focus.mockClear();

    rerender(view(300));

    expect(terminal.focus).not.toHaveBeenCalled();
  });

  it("coalesces terminal fitting outside observer delivery", async () => {
    const api = terminalApiStub();
    render(<IntegratedTerminal desktopApi={api} threadKey="codex:resize" height={260}
      onClose={() => undefined} onExit={() => undefined} />);
    await waitFor(() => expect(api.resizeIntegratedTerminal).toHaveBeenCalled());
    const frames = mockAnimationFrames();
    const observer = MockResizeObserver.instances[0]!;
    xtermState.fit.mockClear();
    vi.mocked(api.resizeIntegratedTerminal!).mockClear();

    act(() => { observer.callback(); observer.callback(); });
    expect(xtermState.fit).not.toHaveBeenCalled();
    expect(api.resizeIntegratedTerminal).not.toHaveBeenCalled();
    act(() => frames.flush());
    expect(xtermState.fit).toHaveBeenCalledTimes(1);
    expect(api.resizeIntegratedTerminal).toHaveBeenCalledTimes(1);
    vi.mocked(api.resizeIntegratedTerminal!).mockClear();

    // Several pixel resizes can land in one frame; xterm's final grid is
    // the one the shared PTY owner needs.
    xtermState.instances[0]!.cols = 101;
    xtermState.instances[0]!.rows = 25;
    act(() => { observer.callback(); observer.callback(); });
    act(() => frames.flush());
    expect(api.resizeIntegratedTerminal).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-1", cols: 101, rows: 25 });
  });

  it("cancels a queued fit when the terminal unmounts", async () => {
    const api = terminalApiStub();
    const { unmount } = render(<IntegratedTerminal desktopApi={api} threadKey="codex:resize" height={260}
      onClose={() => undefined} onExit={() => undefined} />);
    await waitFor(() => expect(api.resizeIntegratedTerminal).toHaveBeenCalled());
    const frames = mockAnimationFrames();
    const observer = MockResizeObserver.instances[0]!;
    xtermState.fit.mockClear();
    vi.mocked(api.resizeIntegratedTerminal!).mockClear();
    act(() => observer.callback());
    expect(frames.pending.size).toBe(1);
    unmount();
    expect(frames.pending.size).toBe(0);
    // A delivered callback retained by the browser must not revive work.
    act(() => { observer.callback(); frames.flush(); });
    expect(xtermState.fit).not.toHaveBeenCalled();
    expect(api.resizeIntegratedTerminal).not.toHaveBeenCalled();
  });

  it("skips a queued fit while hidden and fits the current grid when shown", async () => {
    const api = terminalApiStub();
    const view = (visible: boolean) => <IntegratedTerminal desktopApi={api} threadKey="codex:resize" height={260}
      visible={visible} onClose={() => undefined} onExit={() => undefined} />;
    const { rerender } = render(view(true));
    await waitFor(() => expect(api.resizeIntegratedTerminal).toHaveBeenCalled());
    const frames = mockAnimationFrames();
    xtermState.fit.mockClear();
    vi.mocked(api.resizeIntegratedTerminal!).mockClear();
    act(() => MockResizeObserver.instances[0]!.callback());
    rerender(view(false));
    act(() => frames.flush());
    expect(xtermState.fit).not.toHaveBeenCalled();
    expect(api.resizeIntegratedTerminal).not.toHaveBeenCalled();

    xtermState.instances[0]!.rows = 30;
    rerender(view(true));
    act(() => frames.flush());
    expect(xtermState.fit).toHaveBeenCalledTimes(1);
    expect(api.resizeIntegratedTerminal).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-1", cols: 80, rows: 30 });
  });

  it("takes one bridge crossing per output chunk however many panes are mounted", async () => {
    // Every pane of every thread stays mounted. Each one used to register its
    // own output listener, so one shell's chunk was copied across the
    // context bridge once per mounted pane before all but one dropped it.
    const bridge = new Set<(event: { sessionId: string; data: string; seq?: number }) => void>();
    let crossings = 0;
    const api = {
      ...terminalApiStub(),
      createIntegratedTerminal: vi.fn(async (request: { sessionId?: string }) => ({
        sessionId: request.sessionId!, threadKey: "codex:thread-a", cwd: "/repo/a", shell: "/bin/zsh",
      })),
      onIntegratedTerminalOutput: (listener: (event: { sessionId: string; data: string; seq?: number }) => void) => {
        bridge.add(listener);
        return () => { bridge.delete(listener); };
      },
    } as unknown as DesktopApi;
    const sessions = ["s0", "s1", "s2", "s3"];
    const panes = (count: number) => <>{sessions.slice(0, count).map((sessionId) => (
      <IntegratedTerminal key={sessionId} desktopApi={api} sessionId={sessionId} threadKey="codex:thread-a"
        height={260} visible={sessionId === "s0"} onClose={() => undefined} onExit={() => undefined} />
    ))}</>;
    // One pane at a time, as threads gain terminals. Panes mounted in the
    // same tick race Vitest's module mock and load the real xterm.
    const { unmount, rerender } = render(panes(1));
    for (let count = 1; count <= sessions.length; count++) {
      if (count > 1) rerender(panes(count));
      await waitFor(() => expect(xtermState.instances[count - 1]?.write).toHaveBeenCalled());
    }

    act(() => {
      for (const listener of [...bridge]) { crossings += 1; listener({ sessionId: "s2", data: "only s2", seq: 1 }); }
    });
    expect(bridge.size).toBe(1);
    expect(crossings).toBe(1);
    const wrote = xtermState.instances.map((terminal) =>
      terminal.write.mock.calls.some(([data]) => data === "only s2"));
    expect(wrote).toEqual([false, false, true, false]);

    unmount();
    expect(bridge.size).toBe(0);
  });

  it("keeps its palette when an appearance write leaves the theme attributes as they were", async () => {
    // Appearance re-sets every attribute when any appearance setting changes.
    // Re-setting `data-color-theme` to its value still queues a mutation, and
    // each terminal re-read its palette and repainted every row for a
    // density or text size change.
    const root = document.documentElement;
    root.setAttribute("data-color-theme", "blue-dark");
    try {
      render(<IntegratedTerminal desktopApi={terminalApiStub()} threadKey="codex:thread-a" height={260}
        onClose={() => undefined} onExit={() => undefined} />);
      await waitFor(() => expect(xtermState.instances).toHaveLength(1));
      const options = xtermState.instances[0]!.options as { theme?: unknown };
      let themeWrites = 0;
      let theme = options.theme;
      Object.defineProperty(options, "theme", {
        configurable: true,
        get: () => theme,
        set: (next) => { themeWrites += 1; theme = next; },
      });

      await act(async () => {
        root.setAttribute("data-color-theme", "blue-dark");
        root.setAttribute("data-density", "compact");
        await Promise.resolve();
      });
      expect(themeWrites).toBe(0);

      await act(async () => {
        root.setAttribute("data-color-theme", "gray-dark");
        await Promise.resolve();
      });
      expect(themeWrites).toBe(1);
    } finally {
      // Later tests read the palette off these attributes.
      root.removeAttribute("data-color-theme");
      root.removeAttribute("data-density");
    }
  });

  it("sends an operator-initiated pendingCommand once with bracketed paste and never replays it", async () => {
    const writeIntegratedTerminal = vi.fn(async () => undefined);
    const onPendingCommandConsumed = vi.fn();
    let outputListener: ((event: IntegratedTerminalOutputEvent) => void) | undefined;

    const { rerender } = render(
      <IntegratedTerminal
        desktopApi={{
          platform: "darwin",
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-run",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
          })),
          writeIntegratedTerminal,
          onIntegratedTerminalOutput: (listener) => {
            outputListener = listener;
            return () => undefined;
          },
        }}
        threadKey="codex:thread-a"
        sessionId="session-run"
        height={260}
        pendingCommand={{ id: 7, command: "echo line1\necho line2" }}
        onPendingCommandConsumed={onPendingCommandConsumed}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    // Simulate first shell output arriving (prompt ready).
    act(() => {
      outputListener?.({ sessionId: "session-run", seq: 1, data: "$ " });
    });

    await waitFor(() => expect(writeIntegratedTerminal).toHaveBeenCalledTimes(1));
    expect(writeIntegratedTerminal).toHaveBeenCalledWith({
      sessionId: "session-run",
      data: "\x1b[200~echo line1\necho line2\x1b[201~\r",
    });
    expect(onPendingCommandConsumed).toHaveBeenCalledWith(7);

    // Rerendering with the same command id must not send it again.
    rerender(
      <IntegratedTerminal
        desktopApi={{
          platform: "darwin",
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-run",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
          })),
          writeIntegratedTerminal,
          onIntegratedTerminalOutput: () => () => undefined,
        }}
        threadKey="codex:thread-a"
        sessionId="session-run"
        height={260}
        pendingCommand={{ id: 7, command: "echo line1\necho line2" }}
        onPendingCommandConsumed={onPendingCommandConsumed}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );
    expect(writeIntegratedTerminal).toHaveBeenCalledTimes(1);
  });

  it("attaches sanitized terminal output or selection to the composer only on explicit click", async () => {
    const onAttachSnippet = vi.fn();
    render(
      <IntegratedTerminal
        desktopApi={{
          platform: "darwin",
          createIntegratedTerminal: vi.fn(async () => ({
            sessionId: "session-snip",
            threadKey: "codex:thread-a",
            cwd: "/repo/a",
            shell: "/bin/zsh",
          })),
        }}
        threadKey="codex:thread-a"
        sessionId="session-snip"
        label="zsh"
        height={260}
        onAttachSnippet={onAttachSnippet}
        onClose={() => undefined}
        onExit={() => undefined}
      />,
    );

    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    const terminal = xtermState.instances[0]!;
    terminal.bufferLines = ["$ pnpm test", "FAIL src/app.test.ts"];

    // Never implicitly dumps output into composer on mount.
    expect(onAttachSnippet).not.toHaveBeenCalled();

    const attachBtn = screen.getByRole("button", { name: "Attach terminal output to prompt" });
    fireEvent.click(attachBtn);
    expect(onAttachSnippet).toHaveBeenCalledTimes(1);
    expect(onAttachSnippet.mock.calls[0]?.[0]).toContain("Terminal output (`zsh`):");
    expect(onAttachSnippet.mock.calls[0]?.[0]).toContain("FAIL src/app.test.ts");

    // When text is selected, the button switches to attaching the sanitized selection.
    act(() => {
      terminal.emitSelectionChange("\x1b[31mAssertionError: boom\x1b[0m");
    });
    const selBtn = screen.getByRole("button", { name: "Add selection to prompt" });
    fireEvent.click(selBtn);
    expect(onAttachSnippet).toHaveBeenCalledTimes(2);
    expect(onAttachSnippet.mock.calls[1]?.[0]).toContain("Terminal selection (`zsh`):");
    expect(onAttachSnippet.mock.calls[1]?.[0]).toContain("AssertionError: boom");
    expect(onAttachSnippet.mock.calls[1]?.[0]).not.toContain("\x1b");
  });

  it("re-syncs hasSelection when selection changes while onAttachSnippet is undefined", async () => {
    const onAttachSnippet = vi.fn();
    const api = {
      ...terminalApiStub(),
      createIntegratedTerminal: vi.fn(async () => ({
        sessionId: "session-snip-sync",
        threadKey: "codex:thread-a",
        cwd: "/repo/a",
        shell: "/bin/zsh",
      })),
    };
    const renderPane = (attach?: (snippet: string) => void) => (
      <IntegratedTerminal
        desktopApi={api}
        threadKey="codex:thread-a"
        sessionId="session-snip-sync"
        label="zsh"
        height={260}
        onAttachSnippet={attach}
        onClose={() => undefined}
        onExit={() => undefined}
      />
    );

    const view = render(renderPane(undefined));
    await waitFor(() => expect(xtermState.instances).toHaveLength(1));
    const terminal = xtermState.instances[0]!;

    // Select text while onAttachSnippet is temporarily undefined.
    act(() => {
      terminal.emitSelectionChange("selected while disabled");
    });

    // When onAttachSnippet becomes defined, button reflects the active selection.
    view.rerender(renderPane(onAttachSnippet));
    expect(screen.getByRole("button", { name: "Add selection to prompt" })).toBeInTheDocument();

    // Clear selection while onAttachSnippet is undefined again.
    view.rerender(renderPane(undefined));
    act(() => {
      terminal.emitSelectionChange("");
    });

    // When onAttachSnippet returns, button reflects the cleared selection.
    view.rerender(renderPane(onAttachSnippet));
    expect(screen.getByRole("button", { name: "Attach terminal output to prompt" })).toBeInTheDocument();
  });
});

function mockAnimationFrames() {
  let nextId = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    pending.set(++nextId, callback);
    return nextId;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { pending.delete(id); });
  return { pending, flush: () => {
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback(0);
  } };
}

async function mountOutputReplay({ resume }: { resume?: boolean } = {}) {
  xtermState.deferParsing = true;
  const session = {
    sessionId: "replay-shell", threadKey: "codex:thread-a", cwd: "/repo/a", shell: "/bin/zsh",
  };
  const replies: ((response: IntegratedTerminalCreateResponse) => void)[] = [];
  const attach = vi.fn<NonNullable<DesktopApi["createIntegratedTerminal"]>>(
    () => new Promise((resolve) => { replies.push(resolve); }),
  );
  let output: (event: IntegratedTerminalOutputEvent) => void;
  let exit: (event: IntegratedTerminalExitEvent) => void;
  const write = vi.fn(async () => undefined);
  const api: DesktopApi = {
    createIntegratedTerminal: attach,
    writeIntegratedTerminal: write,
    onIntegratedTerminalOutput: (listener) => {
      output = listener;
      return () => undefined;
    },
    onIntegratedTerminalExit: (listener) => {
      exit = listener;
      return () => undefined;
    },
  };
  const onHiddenOutput = vi.fn();
  const onExit = vi.fn();
  const pane = (visible: boolean) => <IntegratedTerminal
    desktopApi={api} threadKey={session.threadKey} sessionId={session.sessionId}
    attachOnly resume={resume} visible={visible} height={260} chrome="hosted"
    onHiddenOutput={onHiddenOutput} onClose={() => undefined} onExit={onExit}
  />;
  const view = render(pane(true));
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(replies).toHaveLength(1);
  const screen = (seq: number, data: string, pendingEscape?: string) => ({
    seq, data, pendingEscape, cols: 80, rows: 24, timestamp: 1, truncated: false,
  });
  return {
    attach,
    onHiddenOutput,
    onExit,
    write,
    terminal: xtermState.instances.at(-1)!,
    unmount: view.unmount,
    show: (visible: boolean) => { view.rerender(pane(visible)); },
    answer: async (seq: number, data: string) => {
      const resolve = replies.shift();
      expect(resolve).toBeDefined();
      await act(async () => { resolve!({ ...session, status: "running", snapshot: screen(seq, data) }); });
    },
    exit: (exitCode: number) => act(() => exit({ sessionId: session.sessionId, exitCode, signal: null })),
    frame: (seq: number, data: string) =>
      act(() => output({ sessionId: session.sessionId, seq, data })),
    snapshot: (seq: number, data: string, pendingEscape?: string) =>
      act(() => output({ sessionId: session.sessionId, data: "", snapshot: screen(seq, data, pendingEscape) })),
    drain: () => act(() => {
      while (xtermState.pendingWrites.length) xtermState.pendingWrites.shift()!();
    }),
  };
}

function terminalApiStub(): DesktopApi {
  return {
    createIntegratedTerminal: vi.fn(async () => ({
      sessionId: "session-1",
      threadKey: "codex:thread-a",
      cwd: "/repo/a",
      shell: "/bin/zsh",
    })),
    writeIntegratedTerminal: vi.fn(async () => undefined),
    resizeIntegratedTerminal: vi.fn(async () => undefined),
    onIntegratedTerminalOutput: vi.fn(() => () => undefined),
    onIntegratedTerminalExit: vi.fn(() => () => undefined),
    onIntegratedTerminalError: vi.fn(() => () => undefined),
  } as unknown as DesktopApi;
}
