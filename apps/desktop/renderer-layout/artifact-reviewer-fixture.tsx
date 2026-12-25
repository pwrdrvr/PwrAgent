import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { ThreadArtifactDocument } from "@pwragent/shared/artifact-review";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { useThreadArtifactReviewer } from "../src/renderer/src/features/thread-detail/useThreadArtifactReviewer";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import "../src/renderer/src/styles/app.css";

// The real reviewer controller and dialog under a parent that renders the way
// ThreadView does while other threads work: new thread objects every time.

const PATH = "/brain/plan.md";
let revision = 1;
let reads = 0;
let listingFails = false;

function content() {
  const sections = Array.from({ length: 30 }, (_, index) =>
    `## Step ${index + 1}\n\nWhat step ${index + 1} changes, and how it is checked.\n\n- One\n- Two`);
  return `# Plan\n\nRevision ${revision}.\n\n${sections.join("\n\n")}`;
}

function listed(): ThreadArtifactDocument {
  return {
    id: PATH,
    name: "plan.md",
    title: "Plan",
    path: PATH,
    provider: "antigravity",
    summary: "What changes and in what order.",
    updatedAtMs: revision,
    modifiedAtMs: revision,
    requestFeedback: true,
  };
}

// A real IPC reply takes at least a frame, which is when a loading state paints.
const reply = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

const desktopApi: Partial<DesktopApi> = {
  listThreadArtifacts: async () => {
    const response = listingFails
      ? { artifacts: [], error: "Could not list thread artifacts." }
      : { artifacts: [listed()] };
    await reply();
    return response;
  },
  readMarkdownFile: async ({ path }) => {
    reads += 1;
    const text = content();
    await reply();
    return { path, content: text };
  },
};

function Host() {
  const [updatedAt, setUpdatedAt] = useState(1);
  const [, setRenders] = useState(0);
  const controller = useThreadArtifactReviewer(
    { desktopApi: desktopApi as DesktopApi },
    {
      id: "thread-1",
      title: "Plan the change",
      source: "acp:antigravity",
      updatedAt,
      linkedDirectories: [],
    } as unknown as NavigationThreadSummary,
    "acp:antigravity:thread-1",
    true,
    { directoryPaths: [] },
    false,
    async () => true,
  );
  Object.assign(window, {
    artifactReviewerFixture: {
      open: () => controller.composerOpenHandler?.(),
      renderAgain: () => setRenders((count) => count + 1),
      updateThread: () => setUpdatedAt((value) => value + 1),
      rewrite: () => { revision += 1; },
      failListing: () => { listingFails = true; },
      reads: () => reads,
    },
  });
  return controller.modal;
}

document.documentElement.setAttribute("data-platform", "darwin");
createRoot(document.getElementById("root")!).render(<Host />);
