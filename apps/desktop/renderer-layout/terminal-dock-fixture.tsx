import { useLayoutEffect, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { DesktopTerminalDock } from "@pwragent/shared/contracts/settings";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import type { TerminalPlacement } from "../src/renderer/src/features/thread-detail/terminal-dock";
import { ThreadTerminalPanels, useThreadTerminalHost } from "../src/renderer/src/features/thread-detail/ThreadTerminalPanels";
import { useThreadTerminalLayout } from "../src/renderer/src/features/thread-detail/useThreadTerminalLayout";
import { useIntegratedTerminals } from "../src/renderer/src/lib/useIntegratedTerminals";
import { makeTerminalBridge } from "./terminal-bridge";

/**
 * The thread view as App and ThreadView build it around the thread terminal:
 * the app shell's sidebar, `.thread-view` with its header, the layout with
 * the chat column (transcript, composer, the bottom slot), the right slot,
 * and the context rail's spine and pinned panel. The terminal is the real
 * one: `useThreadTerminalHost` moves App's portal host between the two slots,
 * `ThreadTerminalPanels` portals the real panel and xterm into it, and
 * `useThreadTerminalLayout` resolves the dock and the column fit, all on
 * app.css.
 */
export type TerminalDockScenario = {
  dock: DesktopTerminalDock;
  sidebarHidden: boolean;
  railPinned: boolean;
  theme?: "dark" | "light";
  /** The thread's remembered right-terminal width. */
  terminalWidth?: number;
};

const thread = { source: "codex" as const, id: "thread-dock" };
const threadKey = buildThreadIdentityKey(thread.source, thread.id);
const root = createRoot(document.getElementById("root")!);
let bridge = makeTerminalBridge();
let scenario: TerminalDockScenario = { dock: "bottom", sidebarHidden: false, railPinned: false };
let placement: TerminalPlacement = { dock: "bottom", fellBack: false };
let maximize: (value: boolean) => void = () => undefined;
let toggle: () => void = () => undefined;
let toggleMaximized: () => void = () => undefined;

const TRANSCRIPT = [
  "Frames that did not change since the last tick are skipped at the encoder, so an idle desktop costs almost nothing.",
  "Damage rectangles are merged before encoding; a blinking caret no longer re-sends a full row.",
  "The adaptive bitrate floor drops to 300 kbps when the window is hidden.",
];

function DockFixture({ value, onDockChange }: {
  value: TerminalDockScenario;
  onDockChange: (dock: DesktopTerminalDock) => void;
}) {
  const terminals = useIntegratedTerminals(bridge.api);
  const host = useThreadTerminalHost();
  const layout = useThreadTerminalLayout({
    terminals,
    thread: undefined,
    threadKey,
    threadView: true,
    dockPreference: value.dock,
    railPinned: value.railPinned,
  });
  placement = layout.placement;
  const side = layout.placement.dock === "right";
  const { createTerminal, setWidth, setMaximized } = terminals;
  useLayoutEffect(() => {
    maximize = (next) => setMaximized(threadKey, next);
    toggle = layout.toggle;
    toggleMaximized = layout.toggleMaximized;
  });
  useLayoutEffect(() => {
    if (value.terminalWidth !== undefined) setWidth(threadKey, value.terminalWidth);
    createTerminal(threadKey);
  }, [createTerminal, setWidth, value.terminalWidth]);

  return (
    <div
      className="app-shell"
      data-sidebar-hidden={value.sidebarHidden ? "true" : undefined}
      style={{ "--sidebar-width": "408px" } as CSSProperties}
    >
      <aside aria-label="Threads" className="sidebar">
        <div className="sidebar__masthead"><span className="sidebar__brand">PwrAgent</span></div>
      </aside>
      <main className="app-main">
        <section aria-label="Active thread" className="thread-view"
          style={{ "--context-rail-width": "380px" } as CSSProperties}>
          <header className="thread-header">
            <div className="thread-header__top">
              <div className="thread-header__main">
                <div className="thread-header__eyebrow-row">
                  <h1 className="thread-header__compact-title">Encoder damage tracking</h1>
                </div>
              </div>
            </div>
          </header>
          <div
            ref={layout.setLayout}
            className={`thread-view__layout${value.railPinned ? " has-pinned-context-rail" : ""}`}
            data-terminal-dock={layout.layoutDock}
            data-terminal-maximized={side && layout.open && layout.maximized ? "" : undefined}
          >
            <div ref={layout.setColumn} className="thread-view__primary">
              <section className="transcript-panel" aria-label="Transcript">
                <div className="transcript-list" style={{ flex: "1 1 0", minHeight: 0, overflowY: "auto" }}>
                  {Array.from({ length: 9 }, (_, index) => (
                    <article key={index} className="transcript-message">
                      <div className="transcript-message__text">
                        <p>{TRANSCRIPT[index % TRANSCRIPT.length]}</p>
                      </div>
                    </article>
                  ))}
                </div>
              </section>
              <div className="thread-view__composer-slot">
                <form className="composer" onSubmit={(event) => event.preventDefault()}>
                  <div className="composer__box">
                    <fieldset className="composer__pending-controls">
                      <div className="composer__input-wrap">
                        <div className="composer-tiptap-input">
                          <div className="composer-tiptap-input__editor" contentEditable suppressContentEditableWarning
                            role="textbox" aria-label="Reply" aria-multiline="true">
                            <p>Check the encoder before the next tick.</p>
                          </div>
                        </div>
                      </div>
                    </fieldset>
                    <div className="composer__footer"><button type="button">Send</button></div>
                  </div>
                </form>
              </div>
              <div className="thread-terminal-slot" ref={side ? undefined : host.attach} />
            </div>
            <div
              className={`thread-terminal-side${side && layout.open ? " is-open" : ""}`}
              ref={side ? host.attach : undefined}
            />
            <aside aria-label="Thread context"
              className={`context-rail${value.railPinned ? " is-open is-pinned" : ""}`}>
              <div className="context-rail__spine">
                <div aria-label="Context panels" className="context-rail__tablist" role="tablist">
                  <button aria-label="Details" aria-selected={value.railPinned} className="context-rail__tab"
                    role="tab" type="button">i</button>
                </div>
              </div>
              {value.railPinned ? (
                <div className="context-panel" role="tabpanel" aria-label="Details">
                  <div className="context-panel__inner">
                    <section className="context-panel__section"><h2>Details</h2></section>
                  </div>
                </div>
              ) : null}
            </aside>
          </div>
        </section>
        <ThreadTerminalPanels
          desktopApi={bridge.api}
          terminals={terminals}
          host={host.host}
          activeThread={host.attached ? thread : undefined}
          placement={layout.placement}
          onDockChange={onDockChange}
        />
      </main>
    </div>
  );
}

function render() {
  if (scenario.theme === "light") document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
  flushSync(() => root.render(
    <DockFixture value={scenario} onDockChange={(dock) => terminalDock.update({ dock })} />,
  ));
}

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };

function box(element: Element | null | undefined): Box | undefined {
  if (!element) return undefined;
  const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
  return { left, right, top, bottom, width, height };
}

type Readout = { cols: number; rows: number };
type Viewport = HTMLElement & { __pwragentReadTerminalBuffer?: () => Readout };

const terminalDock = {
  reset(value: TerminalDockScenario) {
    flushSync(() => root.render(null));
    bridge = makeTerminalBridge();
    scenario = value;
    render();
  },
  update(patch: Partial<TerminalDockScenario>) {
    scenario = { ...scenario, ...patch };
    render();
  },
  maximize: (value: boolean) => flushSync(() => maximize(value)),
  /** Maximize Terminal as ⇧⌘J runs it, through the layout hook. */
  toggleMaximized: () => flushSync(() => toggleMaximized()),
  toggle: () => flushSync(() => toggle()),
  /** Marks the live xterm, so a later read can tell it was never rebuilt. */
  /** The pinned rail panel, the chat column and a right terminal in the
   *  first frame after a change, before any transition could settle them. */
  async firstFrame() {
    await new Promise(requestAnimationFrame);
    const edges = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) return undefined;
      const { left, right } = element.getBoundingClientRect();
      return { left, right };
    };
    return {
      chat: edges(".thread-view__primary")!,
      railPanel: edges(".context-rail .context-panel"),
      spine: edges(".context-rail__spine")!,
      side: edges(".thread-terminal-side.is-open .thread-terminal-panel:not([hidden])"),
      maximized: document.querySelector(".thread-view__layout")!.hasAttribute("data-terminal-maximized"),
    };
  },
  /** Attribute and style writes on the layout's own boxes over a dozen
   *  frames. A settled dock writes none; a fit that feeds itself writes on
   *  every frame. */
  async idleWrites() {
    const layout = document.querySelector<HTMLElement>(".thread-view__layout")!;
    const targets = [layout, layout.parentElement!, ...layout.querySelectorAll<HTMLElement>(
      ":scope > .thread-view__primary, :scope > .thread-terminal-side",
    )];
    let writes = 0;
    const observer = new MutationObserver((records) => { writes += records.length; });
    for (const target of targets) observer.observe(target, { attributes: true });
    for (let frame = 0; frame < 12; frame += 1) await new Promise(requestAnimationFrame);
    writes += observer.takeRecords().length;
    observer.disconnect();
    return writes;
  },
  tagTerminal() {
    const xterm = document.querySelector<HTMLElement>(".thread-terminal-panel .xterm");
    if (xterm) xterm.dataset.fixtureTag = "original";
    return Boolean(xterm);
  },
  async measure() {
    // Finite animations (the rail panel's entrance) settle first. A resize
    // re-fits on the next animation frame; xterm fits and sends the PTY its
    // size on the frames after. Read once all of them have run.
    await Promise.all(document.getAnimations()
      .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity))
      .map((animation) => animation.finished.catch(() => undefined)));
    for (let frame = 0; frame < 6; frame += 1) {
      await new Promise(requestAnimationFrame);
    }
    const panel = document.querySelector<HTMLElement>(".thread-terminal-panel:not([hidden])");
    const viewport = panel?.querySelector<Viewport>('[role="tabpanel"]:not([hidden]) .integrated-terminal__viewport');
    const readout = viewport?.__pwragentReadTerminalBuffer?.();
    const pane = panel?.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])');
    const sessionId = pane?.id.replace(/^terminal-panel-/, "");
    const layout = document.querySelector<HTMLElement>(".thread-view__layout")!;
    const primary = document.querySelector<HTMLElement>(".thread-view__primary")!;
    const xterm = panel?.querySelector<HTMLElement>(".xterm");
    const dockButton = panel?.querySelector<HTMLElement>(".thread-terminal-panel__dock");
    return {
      placement,
      window: window.innerWidth,
      layout: box(layout)!,
      chat: box(primary)!,
      chatVisible: getComputedStyle(primary).visibility === "visible",
      composer: box(document.querySelector(".composer")),
      terminal: box(panel),
      terminalInSide: Boolean(panel?.closest(".thread-terminal-side")),
      spine: box(document.querySelector(".context-rail__spine"))!,
      railPanel: box(document.querySelector(".context-rail .context-panel")),
      xterm: readout ? { cols: readout.cols, rows: readout.rows } : undefined,
      pty: sessionId
        ? { cols: bridge.ptyCols.get(sessionId), rows: bridge.ptyRows.get(sessionId) }
        : undefined,
      sameTerminal: xterm?.dataset.fixtureTag === "original",
      terminalFocused: Boolean(document.activeElement?.closest(".thread-terminal-panel")),
      dockButton: dockButton
        ? { label: dockButton.getAttribute("aria-label"), fellBack: dockButton.classList.contains("is-fell-back") }
        : undefined,
      grip: panel?.querySelector('[role="separator"]')?.getAttribute("aria-orientation") ?? undefined,
      dockAttribute: layout.getAttribute("data-terminal-dock"),
      sideWidthVar: layout.parentElement!.style.getPropertyValue("--thread-terminal-side-width"),
      railCapVar: layout.parentElement!.style.getPropertyValue("--thread-terminal-rail-cap"),
      sideOpen: Boolean(document.querySelector(".thread-terminal-side.is-open")),
    };
  },
};

declare global {
  interface Window {
    terminalDock: typeof terminalDock;
  }
}

window.terminalDock = terminalDock;
