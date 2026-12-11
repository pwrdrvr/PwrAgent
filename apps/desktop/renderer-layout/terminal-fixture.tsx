import { useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ThreadTerminalPanel } from "../src/renderer/src/features/thread-detail/ThreadTerminalPanel";
import { useIntegratedTerminals } from "../src/renderer/src/lib/useIntegratedTerminals";
import "../src/renderer/src/styles/app.css";
import { makeTerminalBridge } from "./terminal-bridge";
import { measureTerminalLayout } from "./terminal-oracles";

const threadKey = "terminal-layout-thread";
const composerHeight = 150;
const root = createRoot(document.getElementById("root")!);

let bridge: ReturnType<typeof makeTerminalBridge>;
let setRememberedHeight: (height: number) => void;

function TerminalFixture({ initialHeight }: { initialHeight: number }) {
  const terminals = useIntegratedTerminals(bridge.api);
  const { createTerminal, setHeight } = terminals;
  useLayoutEffect(() => {
    setRememberedHeight = (height) => setHeight(threadKey, height);
    setRememberedHeight(initialHeight);
    createTerminal(threadKey);
  }, [createTerminal, initialHeight, setHeight]);

  return (
    <main className="thread-view__layout" style={{ height: "100%" }}>
      <div className="thread-view__primary">
        <div style={{ flex: "1 1 0", minHeight: 0 }} />
        <div className="thread-view__composer-slot">
          <div aria-hidden="true" style={{ flex: `0 0 ${composerHeight}px` }} />
        </div>
        <ThreadTerminalPanel
          desktopApi={bridge.api} terminals={terminals} threadKey={threadKey}
          panes={terminals.panes} visible={terminals.isPanelOpen(threadKey)}
        />
      </div>
    </main>
  );
}

const terminalLayout = {
  reset(initialHeight: number) {
    // Dispose xterm, its listeners, and pending RAF work before the next case.
    flushSync(() => root.render(null));
    bridge = makeTerminalBridge();
    flushSync(() => root.render(<TerminalFixture initialHeight={initialHeight} />));
  },
  setHeight: (height: number) => flushSync(() => setRememberedHeight(height)),
  write: (sessionId: string, data: string) => bridge.write(sessionId, data),
  fail: (sessionId: string) => flushSync(() => bridge.fail(sessionId)),
  end: (sessionId: string) => flushSync(() => bridge.end(sessionId)),
  async measure() {
    // ResizeObserver schedules fit on RAF, and xterm redraws the rows on RAF
    // after fitting. Read on the following frame to include both. Agreement
    // between PTY and DOM is checked by the oracle, independent of readiness.
    for (let frame = 0; frame < 3; frame += 1) {
      await new Promise(requestAnimationFrame);
    }
    return { ...measureTerminalLayout(bridge.ptyRows), availableHeight: window.innerHeight - composerHeight };
  },
};

declare global {
  interface Window {
    terminalLayout: typeof terminalLayout;
  }
}

window.terminalLayout = terminalLayout;
