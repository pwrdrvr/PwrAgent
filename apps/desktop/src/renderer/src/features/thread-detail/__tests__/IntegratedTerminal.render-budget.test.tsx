import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FederationConnectionState } from "@pwragent/shared/contracts/federation";
import type {
  IntegratedTerminalCreateResponse,
  IntegratedTerminalOutputEvent,
  IntegratedTerminalSessionSummary,
} from "../../../../../shared/integrated-terminal";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { IntegratedTerminal } from "../IntegratedTerminal";
import { ThreadTerminalPanels, useThreadTerminalHost } from "../ThreadTerminalPanels";
import type { Terminal } from "@xterm/xterm";

// Operation budgets for the real xterm DOM renderer behind IntegratedTerminal.
//
// The other suite mocks xterm, so it cannot see renderer work. These tests
// run the real @xterm/xterm and @xterm/addon-fit and model the browser
// behavior jsdom lacks:
//
// - Text widths. xterm's WidthCache measures each glyph with canvas text
//   metrics on a 1x1 OffscreenCanvas per font variant. Canvas metrics do not
//   depend on layout, so they are real while the pane is hidden.
// - Char size. Chromium measures the cell with a 100x100 OffscreenCanvas,
//   which also works while hidden, so a hidden terminal has a valid cell size.
// - IntersectionObserver delivery, which pauses xterm's render loop.
// - The device-pixel-ratio media query.
//
// Counters: `widthReads` is one WidthCache measurement (a measureText call on
// a 1x1 canvas). `rowRenders` is one rendered row element; emptying the rows
// in xterm's clear() is not a render.

const SESSION = "session-budget";
const CHAR_WIDTH = 7;
const CHAR_HEIGHT = 15;
/** xterm's DEFAULT_SCROLL_BAR_WIDTH, which FitAddon subtracts from the host width. */
const SCROLLBAR_WIDTH = 14;

// Contrived screen: bold, italic, box drawing, CJK wide glyphs, and combining
// marks, so the budgets cover the flat cache, the variant cache, and metrics
// that differ from a single cell.
const SCREEN = [
  "\x1b[1mpwragent\x1b[0m build ok \x1b[32mpassed\x1b[0m 0123456789",
  "┌──────────┐ │ box │ └──────────┘",
  "漢字かな wide glyphs 한국어",
  "e\u0301 combining a\u0308 o\u0302 — dash",
  "\x1b[3mitalic\x1b[0m and \x1b[1;3mbold italic\x1b[0m",
  "plain ascii abcdefghijklmnopqrstuvwxyz ABCDEFGHIJKLMNOPQRSTUVWXYZ",
].join("\r\n");

const xtermState = vi.hoisted(() => ({ instances: [] as Terminal[], clearing: false }));

vi.mock("@xterm/xterm", async (importActual) => {
  const actual = await importActual<typeof import("@xterm/xterm")>();
  class TrackedTerminal extends actual.Terminal {
    constructor(...args: ConstructorParameters<typeof actual.Terminal>) {
      super(...args);
      xtermState.instances.push(this);
    }
    override open(parent: HTMLElement) {
      super.open(parent);
      // The DOM renderer's clear() empties each row. Mark it so the row
      // counter can tell it from a render, which empties blank rows too.
      const renderer = (this as unknown as {
        _core: { _renderService: { _renderer: { value?: { clear(): void } } } };
      })._core._renderService._renderer.value;
      if (!renderer) return;
      const clear = renderer.clear.bind(renderer);
      renderer.clear = () => {
        xtermState.clearing = true;
        try { clear(); } finally { xtermState.clearing = false; }
      };
    }
  }
  return { ...actual, Terminal: TrackedTerminal };
});

const nerdFontState = vi.hoisted(() => ({
  lookup: undefined as Promise<string | undefined> | undefined,
}));

vi.mock("../../../lib/nerd-font-fallback", async (importActual) => {
  const actual =
    await importActual<typeof import("../../../lib/nerd-font-fallback")>();
  return {
    ...actual,
    discoveredNerdFontFamily: () => undefined,
    discoverNerdFontFamily: () =>
      nerdFontState.lookup ?? Promise.resolve(undefined),
  };
});

const counters = { widthReads: 0, rowRenders: 0 };
const viewport = { width: 720, height: 300 };
const dprListeners = new Set<() => void>();
const intersection = { observers: new Set<FakeIntersectionObserver>() };
const restorers: Array<() => void> = [];

function resetCounters() {
  counters.widthReads = 0;
  counters.rowRenders = 0;
}

function budget() {
  return { ...counters };
}

function isRendered(element: Element): boolean {
  return element.isConnected && !element.closest("[hidden]");
}

const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u;
const COMBINING = /\p{M}/u;

function textWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += COMBINING.test(char) ? 0 : WIDE.test(char) ? CHAR_WIDTH * 2 : CHAR_WIDTH;
  }
  return width;
}

class FakeIntersectionObserver {
  /** `undefined` until the first delivery for that target. */
  private readonly delivered = new Map<Element, boolean | undefined>();
  constructor(private readonly callback: IntersectionObserverCallback) {
    intersection.observers.add(this);
  }
  observe(target: Element) {
    this.delivered.set(target, undefined);
  }
  unobserve(target: Element) {
    this.delivered.delete(target);
  }
  disconnect() {
    intersection.observers.delete(this);
  }
  takeRecords() {
    return [];
  }
  /** Chromium delivers once after observe and again on every change. */
  deliver() {
    for (const [target, last] of this.delivered) {
      const visible = isRendered(target);
      if (last === visible) continue;
      this.delivered.set(target, visible);
      this.callback([{
        target,
        isIntersecting: visible,
        intersectionRatio: visible ? 1 : 0,
      } as unknown as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  constructor(readonly callback: () => void) {
    FakeResizeObserver.instances.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function defineOn(target: object, key: string, descriptor: PropertyDescriptor) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
  restorers.push(() => {
    if (previous) Object.defineProperty(target, key, previous);
    else delete (target as Record<string, unknown>)[key];
  });
}

function installBrowserModel() {
  defineOn(HTMLElement.prototype, "offsetWidth", {
    get(this: HTMLElement) {
      return this.classList.contains("xterm-char-measure-element") && isRendered(this)
        ? textWidth(this.textContent ?? "") : 0;
    },
  });
  defineOn(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return this.classList.contains("xterm-char-measure-element") && isRendered(this)
        ? CHAR_HEIGHT : 0;
    },
  });
  const replaceChildren = Element.prototype.replaceChildren;
  defineOn(Element.prototype, "replaceChildren", {
    value(this: Element, ...nodes: Array<Node | string>) {
      if (!xtermState.clearing && this.parentElement?.classList.contains("xterm-rows")) {
        counters.rowRenders += 1;
      }
      return replaceChildren.apply(this, nodes);
    },
    writable: true,
  });
  // Canvas text metrics, valid while hidden. WidthCache draws on 1x1
  // canvases; the char-size measurement uses a larger one.
  defineOn(globalThis, "OffscreenCanvas", {
    value: class {
      constructor(readonly width: number, readonly height: number) {}
      getContext() {
        const isWidthCache = this.width === 1 && this.height === 1;
        return {
          font: "",
          measureText: (text: string) => {
            if (isWidthCache) counters.widthReads += 1;
            return {
              width: textWidth(text),
              fontBoundingBoxAscent: 12,
              fontBoundingBoxDescent: CHAR_HEIGHT - 12,
            };
          },
        };
      }
    },
    writable: true,
  });
  defineOn(window, "IntersectionObserver", { value: FakeIntersectionObserver, writable: true });
  defineOn(window, "ResizeObserver", { value: FakeResizeObserver, writable: true });
  defineOn(window, "devicePixelRatio", { value: 1, writable: true });
  defineOn(window, "matchMedia", {
    value: (media: string) => ({
      media,
      matches: false,
      addListener: (listener: () => void) => dprListeners.add(listener),
      removeListener: (listener: () => void) => dprListeners.delete(listener),
      addEventListener: (_type: string, listener: () => void) => dprListeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => dprListeners.delete(listener),
    }),
    writable: true,
  });
  // FitAddon reads the host's computed size. A display:none host reports
  // its specified `height: 100%`, not a pixel size, as Chromium does.
  const getComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const style = getComputedStyle(element, pseudo);
    let overrides: Record<string, string> | undefined;
    if (element.classList.contains("integrated-terminal__viewport")) {
      overrides = isRendered(element)
        ? { width: `${viewport.width}px`, height: `${viewport.height}px` }
        : { width: "100%", height: "100%" };
    } else if (element.classList.contains("xterm")) {
      overrides = { "padding-top": "0px", "padding-bottom": "0px", "padding-left": "0px", "padding-right": "0px" };
    }
    if (!overrides) return style;
    const values = overrides;
    return new Proxy(style, {
      get(target, key) {
        if (key === "getPropertyValue") {
          return (name: string) => values[name] ?? target.getPropertyValue(name);
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
}

/** Lets observers, animation frames, and xterm's idle tasks run. */
async function settle(rounds = 5) {
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      for (const observer of intersection.observers) observer.deliver();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

function terminalApi() {
  const listeners = new Set<(event: IntegratedTerminalOutputEvent) => void>();
  const raw = {
    platform: "darwin",
    createIntegratedTerminal: vi.fn(async () => ({
      sessionId: SESSION,
      threadKey: "codex:thread-budget",
      cwd: "/repo/budget",
      shell: "/bin/zsh",
      status: "running",
      snapshot: { seq: 1, cols: 100, rows: 20, data: SCREEN },
    })),
    writeIntegratedTerminal: vi.fn(async () => undefined),
    resizeIntegratedTerminal: vi.fn(async () => undefined),
    showIntegratedTerminalContextMenu: vi.fn(async () => undefined),
    onIntegratedTerminalOutput: vi.fn((listener: (event: IntegratedTerminalOutputEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
    onIntegratedTerminalExit: vi.fn(() => () => undefined),
    onIntegratedTerminalError: vi.fn(() => () => undefined),
  };
  let seq = 1;
  return {
    api: raw as unknown as DesktopApi,
    raw,
    listeners,
    emit: (data: string) => {
      seq += 1;
      act(() => { for (const listener of listeners) listener({ sessionId: SESSION, data, seq }); });
    },
  };
}

type ViewProps = { visible: boolean; height?: number; onHiddenOutput?: () => void };

function mount(api: DesktopApi, initial: ViewProps) {
  const view = ({ visible, height = 260, onHiddenOutput }: ViewProps) => (
    <IntegratedTerminal desktopApi={api} threadKey="codex:thread-budget" sessionId={SESSION}
      attachOnly height={height} visible={visible} onHiddenOutput={onHiddenOutput}
      onClose={() => undefined} onExit={() => undefined} />
  );
  const result = render(view(initial));
  return { ...result, show: (props: ViewProps) => result.rerender(view(props)) };
}

async function attached(): Promise<Terminal> {
  await waitFor(() => expect(xtermState.instances).toHaveLength(1));
  const terminal = xtermState.instances[0]!;
  await waitFor(() => expect(lineText(terminal, 2)).toContain("漢字かな"));
  await settle();
  return terminal;
}

function lineText(terminal: Terminal, row: number): string {
  return terminal.buffer.active.getLine(row)?.translateToString(true) ?? "";
}

function mountRemoteOwner(initialStatus: "running" | "exited") {
  const terminal = terminalApi();
  const { api } = terminal;
  const threadId = "thread-budget";
  const remote = { instanceId: "peer", instanceLabel: "Build host" };
  const thread = {
    id: threadId, source: "codex" as const,
    federation: { instanceLabel: remote.instanceLabel, ref: {
      backend: "codex" as const, threadId, target: { scope: "remote" as const, instanceId: remote.instanceId },
    } },
  };
  let session: IntegratedTerminalSessionSummary = {
    sessionId: SESSION, threadKey: "codex:thread-budget", cwd: "/repo/budget",
    shell: "/bin/zsh", createdAt: 1, panelHidden: false, status: initialStatus, remote,
  };
  let seq = 1;
  let data = SCREEN;
  let publish: Parameters<NonNullable<DesktopApi["onIntegratedTerminalSessions"]>>[0];
  let reportExit: Parameters<NonNullable<DesktopApi["onIntegratedTerminalExit"]>>[0];
  let starts = 0;
  api.listIntegratedTerminals = async () => [session];
  api.onIntegratedTerminalSessions = (listener) => {
    publish = listener;
    return () => undefined;
  };
  api.onIntegratedTerminalExit = (listener) => {
    reportExit = listener;
    return () => undefined;
  };
  const attach = vi.fn<NonNullable<DesktopApi["createIntegratedTerminal"]>>(async (request) => {
    if (request.resume && session.status === "exited") {
      starts++;
      session = { ...session, status: "running" };
      publish({ sessions: [session] });
    }
    return {
      ...session, snapshot: { seq, data, cols: 100, rows: 20, timestamp: 1, truncated: false },
    };
  });
  api.createIntegratedTerminal = attach;
  function View({ status, show }: { status: FederationConnectionState; show: boolean }) {
    const slot = useThreadTerminalHost();
    const terminals = useIntegratedTerminals(api);
    return <>
      {show ? <div ref={slot.attach} /> : null}
      <ThreadTerminalPanels desktopApi={api} terminals={terminals} host={slot.host}
        activeThread={slot.attached ? thread : undefined}
        peers={[{ id: remote.instanceId, role: "client", label: remote.instanceLabel, status, capabilities: ["remote_pty"] }]} />
    </>;
  }
  const view = render(<View status="connected" show />);
  return {
    terminal, attach,
    owner: () => ({ status: session.status, starts }),
    connection: (status: FederationConnectionState, show = true) => view.rerender(<View status={status} show={show} />),
    replaceOwnerScreen: (screen: string) => { data = screen; seq++; },
    exit: () => act(() => {
      reportExit({ sessionId: SESSION, exitCode: 0, signal: null });
      session = { ...session, status: "exited", exitCode: 0 };
      publish({ sessions: [session] });
    }),
  };
}

/** One WidthCache entry per distinct glyph and weight/style on screen, plus
 *  the 'W' xterm measures for its default letter spacing. */
function distinctGlyphs(terminal: Terminal): number {
  const keys = new Set<string>(["W"]);
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  for (let y = 0; y < terminal.rows; y += 1) {
    const line = buffer.getLine(buffer.viewportY + y);
    if (!line) continue;
    for (let x = 0; x < terminal.cols; x += 1) {
      line.getCell(x, cell);
      if (cell.getWidth() === 0) continue;
      keys.add(`${cell.getChars() || " "}|${cell.isBold()}|${cell.isItalic()}`);
    }
  }
  return keys.size;
}

/** Letter-spacing xterm had to add to fit glyphs into their cells. With real
 *  widths there is none: the row container's default is 0 and no span
 *  overrides it. A width measured while hidden (0) sets a cell-wide default,
 *  which every span then cancels with an inline style. */
function spacingCorrections(container: HTMLElement): string[] {
  const rows = container.querySelector<HTMLElement>(".xterm-rows");
  const corrections = rows && rows.style.letterSpacing !== "0px"
    ? [`rows:${rows.style.letterSpacing}`] : [];
  return corrections.concat([...container.querySelectorAll<HTMLElement>(".xterm-rows span")]
    .filter((span) => span.style.letterSpacing !== "")
    .map((span) => `${span.textContent}:${span.style.letterSpacing}`));
}

describe("IntegratedTerminal render budget (real xterm)", () => {
  beforeEach(() => {
    xtermState.instances.length = 0;
    nerdFontState.lookup = undefined;
    FakeResizeObserver.instances = [];
    dprListeners.clear();
    viewport.width = 720;
    viewport.height = 300;
    installBrowserModel();
    resetCounters();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    while (restorers.length) restorers.pop()!();
  });

  it("attaches a hidden pane and keeps its output without measuring or drawing rows", async () => {
    const terminal = terminalApi();
    const onHiddenOutput = vi.fn();
    const { container } = mount(terminal.api, { visible: false, onHiddenOutput });
    const xterm = await attached();

    // A background TUI: alternate screen in and out, then more output.
    terminal.emit("\x1b[?1049h\x1b[Hfull-screen app 漢字\x1b[?1049l\r\nback at the prompt ┌┐\r\n");
    await settle();

    expect(budget()).toEqual({ widthReads: 0, rowRenders: 0 });
    expect(onHiddenOutput).toHaveBeenCalled();
    expect(lineText(xterm, 0)).toContain("pwragent build ok passed");
    expect(xterm.buffer.active.getLine(xterm.buffer.active.cursorY - 1)?.translateToString(true))
      .toContain("back at the prompt ┌┐");
    // Nothing for assistive tech to reach in a pane nobody can see.
    expect(container.querySelector(".xterm-helper-textarea")).toBeNull();
  });

  it("draws a hidden-mounted pane on first show with each glyph measured once at its real width", async () => {
    const terminal = terminalApi();
    const { container, show } = mount(terminal.api, { visible: false });
    const xterm = await attached();
    terminal.raw.resizeIntegratedTerminal.mockClear();
    resetCounters();

    show({ visible: true });
    await settle();

    expect(budget().widthReads).toBeLessThanOrEqual(distinctGlyphs(xterm));
    expect(spacingCorrections(container)).toEqual([]);
    expect(container.querySelector(".xterm-rows")).toHaveTextContent("漢字かな wide glyphs 한국어");
    expect(container.querySelector(".xterm-rows")).toHaveTextContent("e\u0301 combining a\u0308 o\u0302");
    // One fit to the pane, sent once to the shared PTY.
    expect(xterm.cols).toBe(Math.floor((viewport.width - SCROLLBAR_WIDTH) / CHAR_WIDTH));
    expect(terminal.raw.resizeIntegratedTerminal).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION, cols: xterm.cols, rows: xterm.rows,
    });
    expect(container.querySelectorAll(".xterm-helper-textarea")).toHaveLength(1);
    expect(document.activeElement).toBe(container.querySelector(".xterm-helper-textarea"));

    // Selection and copy work on a pane that opened late.
    xterm.select(0, 0, 8);
    expect(xterm.getSelection()).toBe("pwragent");
    fireEvent.contextMenu(container.querySelector(".integrated-terminal__viewport")!);
    expect(terminal.raw.showIntegratedTerminalContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({ canCopy: true }),
    );
  });

  it("does no terminal work for an unchanged rerender or an unchanged observer delivery", async () => {
    const terminal = terminalApi();
    const { show } = mount(terminal.api, { visible: true });
    const xterm = await attached();
    terminal.raw.resizeIntegratedTerminal.mockClear();
    resetCounters();

    show({ visible: true });
    act(() => { for (const observer of FakeResizeObserver.instances) observer.callback(); });
    await settle();

    expect(budget()).toEqual({ widthReads: 0, rowRenders: 0 });
    // A fit re-sends the current grid; main deduplicates it, and re-sends
    // after a refused resize depend on that. It must not be a new grid.
    for (const [request] of terminal.raw.resizeIntegratedTerminal.mock.calls as unknown as Array<[unknown]>) {
      expect(request).toEqual({ sessionId: SESSION, cols: xterm.cols, rows: xterm.rows });
    }
    expect(terminal.raw.resizeIntegratedTerminal.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("re-fits an actual resize once and re-measures nothing", async () => {
    const terminal = terminalApi();
    const { show } = mount(terminal.api, { visible: true });
    const xterm = await attached();
    const rowsBefore = xterm.rows;
    terminal.raw.resizeIntegratedTerminal.mockClear();
    resetCounters();

    viewport.height = 400;
    show({ visible: true, height: 360 });
    act(() => { for (const observer of FakeResizeObserver.instances) observer.callback(); });
    await settle();

    expect(xterm.rows).toBeGreaterThan(rowsBefore);
    expect(terminal.raw.resizeIntegratedTerminal).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION, cols: xterm.cols, rows: xterm.rows,
    });
    const resized = budget();
    expect(resized.widthReads).toBe(0);
    // xterm redraws the grid for the resize itself, its refresh, and the
    // selection clear a row change triggers. Bound it so a loop shows up.
    expect(resized.rowRenders).toBeLessThanOrEqual(4 * xterm.rows);
  });

  it("pauses a shown pane while hidden and re-measures nothing when shown again", async () => {
    const terminal = terminalApi();
    const { show } = mount(terminal.api, { visible: true });
    await attached();
    resetCounters();

    show({ visible: false });
    await settle();
    terminal.emit("more output with known glyphs 0123\r\n");
    await settle();
    expect(budget().widthReads).toBe(0);

    resetCounters();
    show({ visible: true });
    await settle();
    expect(budget().widthReads).toBe(0);
    expect(budget().rowRenders).toBeGreaterThan(0);
  });

  it("keeps the screen and unread output through slot removal and disposes on close", async () => {
    const terminal = terminalApi();
    const { api } = terminal;
    const thread = { id: "thread-budget", source: "codex" as const };
    const sessions = [{
      sessionId: SESSION, threadKey: "codex:thread-budget", cwd: "/repo/budget",
      shell: "/bin/zsh", createdAt: 1, panelHidden: false, status: "running" as const,
    }];
    let updateSessions: Parameters<NonNullable<DesktopApi["onIntegratedTerminalSessions"]>>[0];
    api.listIntegratedTerminals = async () => sessions;
    api.onIntegratedTerminalSessions = (listener) => {
      updateSessions = listener;
      return () => undefined;
    };
    function View({ show }: { show: boolean }) {
      const slot = useThreadTerminalHost();
      const terminals = useIntegratedTerminals(api);
      return (
        <>
          {show ? <div data-testid="terminal-slot" ref={slot.attach} /> : null}
          <ThreadTerminalPanels desktopApi={api} terminals={terminals} host={slot.host}
            activeThread={slot.attached ? thread : undefined} />
        </>
      );
    }
    const view = render(<View show />);
    const xterm = await attached();
    const element = xterm.element;
    const dispose = vi.spyOn(xterm, "dispose");
    const tab = screen.getByRole("tab");
    const dot = tab.querySelector(".thread-terminal-panel__dot");
    fireEvent.contextMenu(tab);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    view.rerender(<View show={false} />);
    expect(element).not.toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    terminal.emit("\r\noutput while away");
    act(() => {
      for (const listener of terminal.listeners) {
        listener({ sessionId: SESSION, data: "\r\nduplicate", seq: 2 });
      }
    });
    await settle();
    expect(dot).toHaveClass("is-unseen");

    view.rerender(<View show />);
    await settle();
    expect(screen.getByTestId("terminal-slot").querySelector(".xterm")).toBe(element);
    expect(lineText(xterm, 6)).toBe("output while away");
    expect(lineText(xterm, 7)).toBe("");
    expect(dot).toHaveClass("is-running");
    expect(terminal.raw.createIntegratedTerminal).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();

    await act(async () => updateSessions({ sessions: [] }));
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(terminal.listeners.size).toBe(0);
  });

  it("cancels an incomplete escape before replaying the owner's screen and parser tail", async () => {
    const terminal = terminalApi();
    mount(terminal.api, { visible: false });
    const xterm = await attached();
    terminal.emit("\x1b]0;unfinished title");
    act(() => {
      for (const listener of terminal.listeners) {
        listener({
          sessionId: SESSION, data: "",
          snapshot: {
            seq: 2, data: "restored ", pendingEscape: "\x1b[", cols: 90, rows: 20,
            timestamp: 1, truncated: false,
          },
        });
      }
    });
    terminal.emit("31mtext");

    await waitFor(() => expect(lineText(xterm, 0)).toBe("restored text"));
    expect(xterm.cols).toBe(90);
    expect(xterm.buffer.active.getLine(0)?.getCell(9)?.getFgColor()).toBe(1);
    expect(terminal.raw.createIntegratedTerminal).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["queued", false], ["queued", true], ["live", false], ["live", true],
  ] as const)("answers a %s cursor query once after a snapshot (split=%s)", async (delivery, split) => {
    const terminal = terminalApi();
    mount(terminal.api, { visible: false });
    const xterm = await attached();
    act(() => {
      for (const listener of terminal.listeners) {
        listener({
          sessionId: SESSION, data: "",
          snapshot: {
            seq: 1, data: "fresh\x1b[6n", pendingEscape: split ? "\x1b[" : undefined,
            cols: 100, rows: 20, timestamp: 1, truncated: false,
          },
        });
      }
      if (delivery === "queued") terminal.emit(split ? "6n" : "\x1b[6n");
    });
    if (delivery === "live") {
      await waitFor(() => expect(lineText(xterm, 0)).toBe("fresh"));
      terminal.emit(split ? "6n" : "\x1b[6n");
    }
    await waitFor(() => expect(terminal.raw.writeIntegratedTerminal).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION, data: "\x1b[1;6R",
    }));
  });

  it("answers a live query already waiting in xterm before a replacement snapshot", async () => {
    const terminal = terminalApi();
    mount(terminal.api, { visible: false });
    await attached();
    terminal.emit("\x1b[H\x1b[6n");
    act(() => {
      for (const listener of terminal.listeners) {
        listener({
          sessionId: SESSION, data: "",
          snapshot: {
            seq: 2, data: "fresh\x1b[6n", cols: 100, rows: 20, timestamp: 1, truncated: false,
          },
        });
      }
    });
    await waitFor(() => expect(lineText(xtermState.instances[0]!, 0)).toBe("fresh"));
    expect(terminal.raw.writeIntegratedTerminal).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION, data: "\x1b[1;1R",
    });
  });

  it("keeps a remote screen readable and blocks input until the reconnect snapshot", async () => {
    const replay = mountRemoteOwner("running");
    const xterm = await attached();
    const screen = xterm.element;

    replay.connection("disconnected");
    expect(screen).toBeInTheDocument();
    expect(lineText(xterm, 2)).toContain("漢字かな");
    expect(xterm.options.disableStdin).toBe(true);
    act(() => xterm.input("offline"));
    expect(replay.terminal.raw.writeIntegratedTerminal).not.toHaveBeenCalled();

    replay.replaceOwnerScreen("output from the owner");
    replay.connection("connected");
    await waitFor(() => expect(lineText(xterm, 0)).toBe("output from the owner"));
    expect(xterm.element).toBe(screen);
    expect(xterm.options.disableStdin).toBe(false);
    act(() => xterm.input("online"));
    expect(replay.terminal.raw.writeIntegratedTerminal).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION, data: "online",
    });
    expect(replay.attach).toHaveBeenCalledTimes(2);
  });

  it("reattaches a hidden remote shell that exited after restart without starting a new one", async () => {
    const replay = mountRemoteOwner("exited");
    await attached();
    fireEvent.click(screen.getByRole("button", { name: "Restart shell" }));
    await waitFor(() => expect(replay.owner()).toEqual({ status: "running", starts: 1 }));
    await waitFor(() => expect(xtermState.instances.at(-1)?.options.disableStdin).toBe(false));
    replay.exit();

    replay.connection("disconnected", false);
    replay.connection("connected", false);
    await waitFor(() => expect(replay.attach).toHaveBeenCalledTimes(3));
    expect(replay.owner()).toEqual({ status: "exited", starts: 1 });
    expect(replay.attach.mock.lastCall?.[0]).toMatchObject({ sessionId: SESSION, attachOnly: true });
    expect(replay.attach.mock.lastCall?.[0].resume).toBeUndefined();
    expect(xtermState.instances.at(-1)?.options.disableStdin).toBe(true);
  });

  it("ignores a late snapshot reply from an earlier reconnect", async () => {
    const replay = mountRemoteOwner("running");
    const xterm = await attached();
    let deliver: (response: IntegratedTerminalCreateResponse) => void;
    replay.attach.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    replay.connection("disconnected");
    replay.connection("connected");
    expect(replay.attach).toHaveBeenCalledTimes(2);
    expect(xterm.options.disableStdin).toBe(true);

    replay.connection("disconnected");
    replay.replaceOwnerScreen("current snapshot");
    replay.connection("connected");
    await waitFor(() => expect(lineText(xterm, 0)).toBe("current snapshot"));
    await act(async () => deliver({
      sessionId: SESSION, threadKey: "codex:thread-budget", shell: "/bin/zsh", cwd: "/repo/budget",
      status: "running", snapshot: { seq: 1, data: "stale reply", cols: 100, rows: 20, timestamp: 1, truncated: false },
    }));
    await act(async () => new Promise<void>((resolve) => xterm.write("", resolve)));
    expect(lineText(xterm, 0)).toBe("current snapshot");
    expect(replay.attach).toHaveBeenCalledTimes(3);
  });

  it("re-measures each glyph once for a device-pixel-ratio change, and not at all while never shown", async () => {
    const hiddenTerminal = terminalApi();
    mount(hiddenTerminal.api, { visible: false });
    await attached();
    resetCounters();
    act(() => {
      (window as { devicePixelRatio: number }).devicePixelRatio = 2;
      for (const listener of [...dprListeners]) listener();
    });
    await settle();
    expect(budget()).toEqual({ widthReads: 0, rowRenders: 0 });
    cleanup();

    xtermState.instances.length = 0;
    (window as { devicePixelRatio: number }).devicePixelRatio = 1;
    const visibleTerminal = terminalApi();
    mount(visibleTerminal.api, { visible: true });
    const xterm = await attached();
    resetCounters();
    act(() => {
      (window as { devicePixelRatio: number }).devicePixelRatio = 2;
      for (const listener of [...dprListeners]) listener();
    });
    await settle();
    const changed = budget();
    expect(changed.widthReads).toBeGreaterThan(0);
    expect(changed.widthReads).toBeLessThanOrEqual(distinctGlyphs(xterm));
  });

  it("applies a late Nerd Font to a hidden pane without measuring, then measures once on show", async () => {
    let resolveFont!: (family: string) => void;
    nerdFontState.lookup = new Promise((resolve) => { resolveFont = resolve; });
    const terminal = terminalApi();
    const { container, show } = mount(terminal.api, { visible: false });
    const xterm = await attached();
    resetCounters();

    await act(async () => { resolveFont("Symbols Nerd Font Mono"); });
    await settle();
    expect(xterm.options.fontFamily).toContain("Symbols Nerd Font Mono");
    expect(budget()).toEqual({ widthReads: 0, rowRenders: 0 });

    show({ visible: true });
    await settle();
    expect(budget().widthReads).toBeLessThanOrEqual(distinctGlyphs(xterm));
    expect(spacingCorrections(container)).toEqual([]);
  });

  it("applies a late Nerd Font to a pane hidden after it was shown, then shows real spacing", async () => {
    let resolveFont!: (family: string) => void;
    nerdFontState.lookup = new Promise((resolve) => { resolveFont = resolve; });
    const terminal = terminalApi();
    const { container, show } = mount(terminal.api, { visible: true });
    const xterm = await attached();
    show({ visible: false });
    await settle();
    resetCounters();

    // xterm 6.0 measured the default spacing glyph from the DOM, so a font
    // change while hidden read 0 and left every span with an inline
    // letter-spacing correction once the pane was shown again.
    await act(async () => { resolveFont("Symbols Nerd Font Mono"); });
    await settle();
    expect(xterm.options.fontFamily).toContain("Symbols Nerd Font Mono");
    const hidden = budget();
    expect(hidden.rowRenders).toBe(0);
    expect(hidden.widthReads).toBeLessThanOrEqual(1);

    show({ visible: true });
    await settle();
    expect(budget().widthReads).toBeLessThanOrEqual(distinctGlyphs(xterm));
    expect(spacingCorrections(container)).toEqual([]);
  });

  it("disposes a never-shown pane and a shown pane without leaving work behind", async () => {
    const hidden = terminalApi();
    const first = mount(hidden.api, { visible: false });
    const hiddenXterm = await attached();
    const disposeHidden = vi.spyOn(hiddenXterm, "dispose");
    first.unmount();
    expect(disposeHidden).toHaveBeenCalledTimes(1);
    expect(hidden.listeners.size).toBe(0);

    xtermState.instances.length = 0;
    const shown = terminalApi();
    const second = mount(shown.api, { visible: true });
    await attached();
    second.unmount();
    expect(shown.listeners.size).toBe(0);
    expect(document.querySelector(".xterm")).toBeNull();

    resetCounters();
    await settle();
    expect(budget()).toEqual({ widthReads: 0, rowRenders: 0 });
  });
});
