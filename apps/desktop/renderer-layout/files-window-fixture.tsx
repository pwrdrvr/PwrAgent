import { createRoot } from "react-dom/client";
import type {
  MarkdownFileViewerFile,
  ReadMarkdownFileViewerSnapshotResponse,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { MarkdownFilesWindow } from "../src/renderer/src/features/thread-detail/MarkdownFilesWindow";
import "../src/renderer/src/styles/app.css";

// The real Files window against a stand-in preload. A thread's retained
// attachment lives under the profile's thread-assets folder, so its folder is
// far longer than its name: the case that used to cut the name first.

const HOME = "/Users/avery";
const PROJECT = `${HOME}/code/greenhouse`;
const ASSET_FOLDER = `${HOME}/.pwragent/profiles/default/state/thread-assets/codex`
  + "/019a7f3c-5e1d-7b42-9c0e-4d8a6b2f1e90"
  + "/3f8a1c2e9b7d4f60a5e1c3b9d8f7a6e5c4b3a2918f7e6d5c4b3a29180f7e6d5c";

const FILES = {
  asset: { path: `${ASSET_FOLDER}/greenhouse-notes.md`, label: "greenhouse-notes.md" },
  project: { path: `${PROJECT}/docs/calibration-plan.md`, label: "docs/calibration-plan.md" },
  bare: { path: "sensor-log.md", label: "sensor-log.md" },
  // An editor backup: a trailing "~", which a right-to-left run would move to
  // the left. (A bracket pair would not show it: it takes its contents' order.)
  backup: { path: `${PROJECT}/drafts~/plan.md~`, label: "plan.md~" },
} satisfies Record<string, MarkdownFileViewerFile>;

const CONTENT = `# Greenhouse notes

Humidity drifted 4% overnight after the vent schedule changed. The north bed
sensor reads two degrees warm against the reference probe.

- Recalibrate the north bed probe before the next planting.
- Move the vent schedule back to 06:30.
`;

const params = new URLSearchParams(window.location.search);
const selected = FILES[(params.get("file") ?? "asset") as keyof typeof FILES] ?? FILES.asset;
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");

const snapshot: ReadMarkdownFileViewerSnapshotResponse = {
  snapshot: {
    context: {
      key: "codex:thread-greenhouse",
      thread: { backend: "codex", threadId: "thread-greenhouse" },
      title: "Files - Greenhouse sensor calibration",
      threadTitle: "Greenhouse sensor calibration",
      projectPath: PROJECT,
    },
    editorApplication: {
      id: "vscode",
      kind: "editor",
      name: "VS Code",
      source: "application",
      appPath: "/Applications/Visual Studio Code.app",
      canOpenWorkspace: true,
    },
    files: [FILES.asset, FILES.project, FILES.bare, FILES.backup],
    selectedPath: selected.path,
  },
};

const api: Partial<DesktopApi> = {
  copyText: async () => undefined,
  onMarkdownFileViewerSnapshotChanged: () => () => undefined,
  openApplication: async () => ({ opened: true as const }),
  readMarkdownFile: async (request) => ({ path: request.path, content: CONTENT }),
  readMarkdownFileViewerSnapshot: async () => snapshot,
};

const host = window as unknown as { __pwragentHomeDir?: string; pwragent?: Partial<DesktopApi> };
host.__pwragentHomeDir = HOME;
host.pwragent = api;
window.location.hash = "#files/codex%3Athread-greenhouse";

createRoot(document.getElementById("root")!).render(<MarkdownFilesWindow />);
