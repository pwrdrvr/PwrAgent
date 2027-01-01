import { createRoot } from "react-dom/client";
import type {
  ThreadSearchResponse,
  ThreadSearchResult,
} from "@pwragent/shared/contracts/thread-search";
import { ThreadSearchPanel } from "../src/renderer/src/features/thread-search/ThreadSearchPanel";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import "../src/renderer/src/styles/app.css";

// The Search screen over an in-memory search. `?results=<n>` sets how many
// threads match, `?failures=1` adds a failed machine and a broken provider,
// and `?theme=light` switches the theme. A search stays open until the page
// calls `finishSearch()`; `reportFailures()` has the failures arrive first.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");

const PARTIAL = "Checked messages in at most 50 threads, and only recent messages in long threads, so older matches may be missing. Narrow by project or filter to reach more threads.";
const MACHINES = ["", "Greenhouse Mini: ", "Potting Shed Laptop: "];

const results: ThreadSearchResult[] = Array.from(
  { length: Number(params.get("results") ?? 0) },
  (_, index) => ({
    backend: "codex",
    source: "codex",
    threadId: `thread-${index}`,
    identityKey: `codex:thread-${index}`,
    title: `Calibrate the north bed probes, part ${index + 1}`,
    score: 25 - index,
    confidence: "medium",
    linkedDirectories: [],
    matchReasons: [{ kind: "provider_content_match" }],
    snippets: [{ scope: "provider_content", text: "The probe calibration now survives a restart." }],
  }),
);
const partial: ThreadSearchResponse["unavailableScopes"] = MACHINES.map((machine) => ({
  scope: "provider_content", reason: "not_indexed", message: `${machine}${PARTIAL}`,
}));
const failures: ThreadSearchResponse["unavailableScopes"] = [
  {
    scope: "provider_content",
    reason: "error",
    message: "Orchard Linux: Update PwrAgent on this instance to search message content.",
  },
  ...Array.from({ length: 50 }, (_, index) => ({
    scope: "provider_content" as const,
    backend: "codex" as const,
    reason: "error" as const,
    message: index % 2 ? "The app server did not answer in time, so the messages in this thread could not be read." : "Session not found.",
  })),
];

function response(
  query: string,
  unavailableScopes: ThreadSearchResponse["unavailableScopes"],
): ThreadSearchResponse {
  return {
    backend: "all", contentMode: "available", fetchedAt: 1_000, filters: {}, query, results,
    searchedScopes: ["metadata", "provider_content"], semanticMode: "disabled", unavailableScopes,
  };
}

const searchThreads: DesktopApi["searchThreads"] = (request, onProgress) =>
  new Promise((resolve) => {
    const query = request?.query ?? "";
    onProgress?.(response(query, partial));
    Object.assign(window, {
      reportFailures: () => onProgress?.(response(query, [...failures, ...partial])),
      finishSearch: () => resolve(response(
        query,
        params.get("failures") ? [...failures, ...partial] : partial,
      )),
    });
  });

createRoot(document.getElementById("root")!).render(
  <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
    <ThreadSearchPanel
      desktopApi={{ searchThreads } as DesktopApi}
      onOpenResult={() => undefined}
    />
  </div>,
);
