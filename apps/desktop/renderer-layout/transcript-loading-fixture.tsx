import { createRoot } from "react-dom/client";
import { TranscriptList } from "../src/renderer/src/features/thread-detail/TranscriptList";
import "../src/renderer/src/styles/app.css";

// A cold open of a peer's thread: the real TranscriptList in its loading
// state, in a transcript pane, with a made-up machine name.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.body.style.margin = "0";
document.body.style.background = "var(--bg-app)";

createRoot(document.getElementById("root")!).render(
  <main>
    <section
      className="transcript-panel"
      aria-label="Transcript"
      data-testid="pane"
      style={{ display: "flex", flexDirection: "column", width: 760, height: 460, background: "var(--bg-app)" }}
    >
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
    </section>
  </main>,
);
