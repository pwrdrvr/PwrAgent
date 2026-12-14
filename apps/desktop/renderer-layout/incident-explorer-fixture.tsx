import { createRoot } from "react-dom/client";
import { ToolOutputIncidentExplorerWindow } from "../src/renderer/src/features/thread-detail/ToolOutputIncidentExplorerWindow";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";

const api = {
  platform: "linux",
  readThread: async () => ({
    backend: "codex",
    threadId: "fixture",
    fetchedAt: 1,
    replay: { entries: [], messages: [], pagination: { hasPreviousPage: false, supportsPagination: true } },
  }),
} satisfies Partial<DesktopApi>;

document.documentElement.dataset.platform = api.platform;
window.location.hash = "#tool-output-incidents/codex/fixture/Review%20a%20long%20thread%20title/PwrAgent";
Object.defineProperty(window, "pwragent", { value: api });

function checkIncidentTitlebar() {
  const bar = document.querySelector(".incident-explorer .activity-titlebar")!;
  const options = { surface: "Linux Incident Explorer title bar" };
  return {
    overflow: checkNoHorizontalOverflow(bar, options),
    hitTests: checkInteractiveHitTests(bar, { ...options, probeCorners: true }),
  };
}

declare global {
  interface Window {
    checkIncidentTitlebar: typeof checkIncidentTitlebar;
  }
}

window.checkIncidentTitlebar = checkIncidentTitlebar;
createRoot(document.getElementById("root")!).render(<ToolOutputIncidentExplorerWindow />);
