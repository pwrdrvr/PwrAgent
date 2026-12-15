import { Profiler, useLayoutEffect, useRef, useState, type ProfilerOnRenderCallback } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ComposerPeekBar } from "../src/renderer/src/features/composer/ComposerPeekBar";
import { columnFitFloor } from "../src/renderer/src/features/thread-detail/thread-column-fit";
import { ThreadTerminalPanel } from "../src/renderer/src/features/thread-detail/ThreadTerminalPanel";
import { useThreadColumnFit } from "../src/renderer/src/features/thread-detail/useThreadColumnFit";
import { useIntegratedTerminals } from "../src/renderer/src/lib/useIntegratedTerminals";
import "../src/renderer/src/styles/app.css";
import { makeTerminalBridge } from "./terminal-bridge";

/**
 * The thread column as ThreadView builds it: the transcript panel, the
 * composer in its slot (tray, box, peek pill, footer, in the shape
 * `renderComposerView` renders), and the real thread terminal panel, with
 * the real `useThreadColumnFit` hook and app.css. `fit: false` mounts the
 * column without the hook, as it was before the column fit.
 */
export type ColumnFitScenario = {
  terminalHeight: number;
  draftLines: number;
  attachments: number;
  fit: boolean;
  /** Transcript messages (default 12), for scaling probes. */
  messages?: number;
};

const threadKey = "column-fit-thread";
const root = createRoot(document.getElementById("root")!);
let bridge = makeTerminalBridge();
let setDraftLines: (lines: number) => void = () => undefined;
let setAttachmentCount: (count: number) => void = () => undefined;
let toggleMaximized: () => void = () => undefined;
let togglePanel: () => void = () => undefined;
let setTerminalHeight: (height: number) => void = () => undefined;

/** React commits per Profiler id (development builds only; production React
 *  never calls onRender) and the column's attribute writes, which include the
 *  fit's probes. Both must stop once the column has settled. */
const commits: Record<string, number> = {};
let columnWrites = 0;
const countCommit: ProfilerOnRenderCallback = (id) => {
  commits[id] = (commits[id] ?? 0) + 1;
};
const writeObserver = new MutationObserver((records) => { columnWrites += records.length; });

const TRANSCRIPT = [
  "Pop-out windows keep their own title bar, and entering full screen hides the sidebar rail for an edge-to-edge canvas.",
  "Frames that did not change since the last tick are skipped at the encoder, so an idle desktop costs almost nothing.",
  "Damage rectangles are merged before encoding; a blinking caret no longer re-sends a full row.",
  "The adaptive bitrate floor drops to 300 kbps when the window is hidden.",
];

function ColumnFixture({ scenario }: { scenario: ColumnFitScenario }) {
  const terminals = useIntegratedTerminals(bridge.api);
  const { createTerminal, setHeight, setMaximized } = terminals;
  const [column, setColumn] = useState<HTMLDivElement | null>(null);
  const [draftLines, setLines] = useState(scenario.draftLines);
  const [attachments, setAttachments] = useState(scenario.attachments);
  const inputWrapRef = useRef<HTMLDivElement>(null);
  const maximized = Boolean(terminals.maximizedByThread[threadKey]);
  const terminalOpen = terminals.isPanelOpen(threadKey);
  useThreadColumnFit(scenario.fit ? column : null, {
    terminalOpen,
    maximized,
    layoutKey: threadKey,
  });
  useLayoutEffect(() => {
    setDraftLines = setLines;
    setAttachmentCount = setAttachments;
    toggleMaximized = () => setMaximized(threadKey, !maximized);
    togglePanel = () => terminals.togglePanel(threadKey);
    setTerminalHeight = (height) => setHeight(threadKey, height);
  });
  useLayoutEffect(() => {
    if (!column) return;
    writeObserver.observe(column, {
      attributes: true,
      attributeFilter: ["data-column-fit", "data-terminal-maximized", "data-transcript-short", "style"],
    });
    return () => writeObserver.disconnect();
  }, [column]);
  useLayoutEffect(() => {
    setHeight(threadKey, scenario.terminalHeight);
    createTerminal(threadKey);
  }, [createTerminal, scenario.terminalHeight, setHeight]);

  return (
    <main className="thread-view__layout" style={{ height: "100%" }}>
      <div ref={setColumn} className="thread-view__primary">
        <section className="transcript-panel" aria-label="Transcript">
          <div className="transcript-list" style={{ flex: "1 1 0", minHeight: 0, overflowY: "auto", position: "relative" }}>
            {Array.from({ length: scenario.messages ?? 12 }, (_, index) => (
              <article key={index} className="transcript-message" tabIndex={-1}>
                <div className="transcript-message__text">
                  <p>{TRANSCRIPT[index % TRANSCRIPT.length]}</p>
                </div>
                <div className="transcript-message__answer-actions">
                  <button type="button">Copy</button>
                </div>
              </article>
            ))}
            <button type="button" className="transcript-list__scroll-bottom" aria-label="Jump to latest" />
          </div>
        </section>
        <div className="thread-view__composer-slot">
          <form className="composer" onSubmit={(event) => event.preventDefault()}>
            {attachments > 0 ? (
              <div className="composer__attachments" role="group" aria-label="Pasted images">
                {Array.from({ length: attachments }, (_, index) => (
                  <div key={index} className="composer__attachment">
                    <div className="composer__attachment-thumb">
                      <button type="button" className="composer__attachment-open" aria-label={`Open image ${index + 1}`}>
                        <span className="composer__attachment-preview" style={{ display: "block" }} />
                      </button>
                      <button type="button" className="composer__attachment-remove" aria-label={`Remove image ${index + 1}`}>
                        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" /></svg>
                      </button>
                    </div>
                    <div className="composer__attachment-chips">
                      <span className="composer__attachment-chip">859 KB</span>
                      <span className="composer__attachment-chip">2521×1630</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="composer__box">
              <fieldset className="composer__pending-controls">
                <div className="composer__input-wrap" ref={inputWrapRef}>
                  <div className="composer-tiptap-input">
                    <div className="composer-tiptap-input__editor" contentEditable suppressContentEditableWarning
                      role="textbox" aria-label="Reply" aria-multiline="true">
                      {Array.from({ length: draftLines }, (_, index) => (
                        <p key={index}>Draft line {index + 1}</p>
                      ))}
                    </div>
                  </div>
                </div>
              </fieldset>
              <Profiler id="peek" onRender={countCommit}>
                <ComposerPeekBar
                  inputWrapRef={inputWrapRef}
                  attachmentCount={attachments}
                  onExpand={() => inputWrapRef.current
                    ?.querySelector<HTMLElement>(".composer-tiptap-input__editor")?.focus()}
                />
              </Profiler>
              <div className="composer__footer"><button type="button">Send</button></div>
            </div>
          </form>
        </div>
        <div className="thread-terminal-slot">
          <Profiler id="terminal" onRender={countCommit}>
            <ThreadTerminalPanel
              desktopApi={bridge.api} terminals={terminals} threadKey={threadKey}
              panes={terminals.panes} visible={terminalOpen}
            />
          </Profiler>
        </div>
      </div>
    </main>
  );
}

function rect(selector: string) {
  const element = document.querySelector(selector);
  const box = element?.getBoundingClientRect();
  return box ? { top: box.top, bottom: box.bottom, height: box.height } : undefined;
}

const columnFit = {
  reset(scenario: ColumnFitScenario) {
    flushSync(() => root.render(null));
    bridge = makeTerminalBridge();
    flushSync(() => root.render(
      <Profiler id="column" onRender={countCommit}><ColumnFixture scenario={scenario} /></Profiler>,
    ));
  },
  setAttachments: (count: number) => flushSync(() => setAttachmentCount(count)),
  togglePanel: () => flushSync(() => togglePanel()),
  setTerminalHeight: (height: number) => flushSync(() => setTerminalHeight(height)),
  /** Work counters since the last call: React commits by Profiler id and the
   *  column's attribute writes. */
  takeCounters() {
    writeObserver.takeRecords().forEach(() => { columnWrites += 1; });
    const taken = { commits: { ...commits }, columnWrites };
    for (const key of Object.keys(commits)) delete commits[key];
    columnWrites = 0;
    return taken;
  },
  setDraftLines: (lines: number) => flushSync(() => setDraftLines(lines)),
  setDraftScrollTop(value: number) {
    const draft = document.querySelector<HTMLElement>(".composer-tiptap-input");
    if (draft) draft.scrollTop = value;
  },
  write: (sessionId: string, data: string) => bridge.write(sessionId, data),
  toggleMaximized: () => flushSync(() => toggleMaximized()),
  focus(target: "composer" | "terminal" | "other") {
    const selector = target === "composer"
      ? ".composer-tiptap-input__editor"
      : target === "terminal"
        ? ".thread-terminal-panel .xterm-helper-textarea"
        : ".transcript-message";
    document.querySelector<HTMLElement>(selector)?.focus();
  },
  async measure() {
    // Focus and resize are fitted on the next animation frame; xterm fits and
    // redraws on the frames after. Read once all of them have run and a whole
    // frame has passed with no fit write: a slow runner can spread a fit that
    // re-measures (a terminal resize feeding the next run) past four frames.
    const column = document.querySelector<HTMLElement>(".thread-view__primary")!;
    let writes = 0;
    const settle = new MutationObserver((records) => { writes += records.length; });
    settle.observe(column, {
      attributes: true,
      attributeFilter: ["data-column-fit", "data-terminal-maximized", "data-transcript-short", "style"],
    });
    for (let frame = 0; frame < 60; frame += 1) {
      writes = 0;
      await new Promise(requestAnimationFrame);
      // Check once the frame's other rAF callbacks (a fit run registered
      // after this one) and its resize observers have run, not from inside it.
      await new Promise((resolve) => setTimeout(resolve, 0));
      writes += settle.takeRecords().length;
      if (writes === 0 && frame >= 3) break;
    }
    settle.disconnect();
    const transcript = rect(".transcript-panel")!;
    const composer = document.querySelector<HTMLElement>(".composer")!;
    const terminal = rect(".thread-terminal-panel:not([hidden])");
    const columnBox = column.getBoundingClientRect();
    const size = Number.parseFloat(getComputedStyle(column).getPropertyValue("--transcript-text-size")) || 14;
    const lineHeight = size * 1.6;
    const editor = document.querySelector<HTMLElement>(".composer-tiptap-input")!;
    const actions = document.querySelector<HTMLElement>(".transcript-message__answer-actions")!;
    const scrollBottom = document.querySelector<HTMLElement>(".transcript-list__scroll-bottom")!;
    return {
      column: columnBox.height,
      columnBottom: columnBox.bottom,
      lineHeight,
      floor: columnFitFloor(columnBox.height, lineHeight),
      transcript: transcript.height,
      fit: column.getAttribute("data-column-fit") ?? "",
      terminalCap: column.style.getPropertyValue("--thread-terminal-fit-max"),
      maximized: column.hasAttribute("data-terminal-maximized"),
      short: column.hasAttribute("data-transcript-short"),
      composerTop: composer.getBoundingClientRect().top,
      composerBottom: composer.getBoundingClientRect().bottom,
      composerClipped: composer.scrollHeight - composer.clientHeight,
      editorHeight: editor.getBoundingClientRect().height,
      draftScrollTop: editor.scrollTop,
      draftMaxScrollTop: Math.max(0, editor.scrollHeight - editor.clientHeight),
      draftCap: column.style.getPropertyValue("--composer-draft-fit-max"),
      trayHeight: rect(".composer__attachments")?.height ?? 0,
      terminal,
      // The pill stays mounted; what counts is whether it shows.
      peek: (() => {
        const pill = document.querySelector<HTMLElement>(".composer__peek-button");
        return pill && pill.getClientRects().length > 0 ? pill.textContent : null;
      })(),
      actionsPosition: getComputedStyle(actions).position,
      scrollBottomCentered: getComputedStyle(scrollBottom).left !== "auto"
        && getComputedStyle(scrollBottom).right === "auto",
      activeIsTerminal: Boolean(document.activeElement?.closest(".thread-terminal-panel")),
    };
  },
};

declare global {
  interface Window {
    columnFit: typeof columnFit;
  }
}

window.columnFit = columnFit;
