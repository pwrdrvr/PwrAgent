import { createRoot } from "react-dom/client";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { useThreadSessionState } from "../src/renderer/src/lib/useThreadSessionState";
import { checkFocusRingContainment, checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";
import { TranscriptList } from "../src/renderer/src/features/thread-detail/TranscriptList";
import "../src/renderer/src/styles/app.css";

// A cold open of a peer's thread: the real TranscriptList in its loading
// state, in a transcript pane, with a made-up machine name.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.body.style.margin = "0";
document.body.style.background = "var(--bg-app)";

const thread: NavigationThreadSummary = {
  id: "thread-1", source: "codex", title: "Remote", titleSource: "explicit", summary: "",
  updatedAt: 1, inbox: { inInbox: false }, linkedDirectories: [],
  federation: {
    ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
    instanceLabel: "Studio Mac", capabilities: ["thread_detail"],
  },
};
let reads = 0;
const desktopApi: DesktopApi = {
  onAgentEvent: () => () => undefined,
  async readThread(request) {
    if (request.threadId !== thread.id || request.federationTarget?.scope !== "remote"
      || request.federationTarget.instanceId !== "peer") throw new Error("wrong target");
    if (++reads === 1) throw Object.assign(new Error("PWF3 request failed (772)"), { code: WireErrorCode.ERR_OVERLOADED_BUSY });
    return {
      backend: "codex", threadId: thread.id, fetchedAt: 1, threadStatus: "idle",
      replay: { messages: [], entries: [{ id: "one", type: "message", role: "user", text: "Recovered message" }],
        pagination: { supportsPagination: false, hasPreviousPage: false } },
    };
  },
};

function FailedRead() {
  const session = useThreadSessionState({ desktopApi, thread });
  return <TranscriptList entries={session.entries} error={session.readFailure ?? session.error}
    loading={session.loading} loadingMore={session.loadingMore} onLoadOlder={session.loadOlder} />;
}

function measureRefusal() {
  const card = document.querySelector(".transcript-error")!;
  const options = { surface: "transcript read failure" };
  const overflow = checkNoHorizontalOverflow(card, options);
  const hits = checkInteractiveHitTests(card, { ...options, probeCorners: true });
  const focus = checkFocusRingContainment(document.activeElement as HTMLElement, card, { ...options, alreadyFocused: true });
  return { reads, controls: overflow.checkedControls, hits: hits.checked,
    violations: [...overflow.violations, ...hits.violations, ...focus] };
}

declare global {
  interface Window {
    measureTranscriptRefusal: typeof measureRefusal;
  }
}
window.measureTranscriptRefusal = measureRefusal;

createRoot(document.getElementById("root")!).render(
  <main>
    <section
      className="transcript-panel"
      aria-label="Transcript"
      data-testid="pane"
      style={{ display: "flex", flexDirection: "column", width: "min(760px, 100vw)", height: 460, background: "var(--bg-app)" }}
    >
      {params.has("failure") ? <FailedRead /> : (
        <TranscriptList
          entries={[]}
          parentThreadBackend="codex"
          loading
          loadingKey="thread-1"
          loadingMore={false}
          loadingSourceLabel="Studio Mac"
          onLoadOlder={async () => undefined}
          onRetryLoad={() => undefined}
        />
      )}
    </section>
  </main>,
);
