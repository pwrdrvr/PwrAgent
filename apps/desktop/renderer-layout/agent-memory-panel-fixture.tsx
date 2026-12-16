import { createRoot, type Root } from "react-dom/client";
import type { AgentMemoryRequest, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { DetailsAgentSection } from "../src/renderer/src/features/thread-detail/context-panels/DetailsAgentSection";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import {
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  checkNoUnmarkedTextClipping,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

export type AgentMemoryFixtureConfig = {
  theme: "dark" | "light";
  /** The context rail's width; the app clamps the operator's choice to this range. */
  railWidth: number;
};

declare global {
  interface Window {
    agentMemoryAuditFixture?: {
      mount: (config: AgentMemoryFixtureConfig) => Promise<void>;
      /** The next write to a file fails as if another machine saved it first. */
      failNextWrite: () => void;
      checkInvariants: () => {
        violations: InvariantViolation[];
        checkedControls: number;
        hitTestedControls: number;
        checkedTextRuns: number;
        railWidth: number;
      };
    };
  }
}

const CONFLICT = "Agent memory changed. Reload this file before saving.";
const LONG_NOTE_ID = "macos-visual-baselines-refresh-from-the-lane-artifact-after-styling";

type Store = {
  index: string;
  notes: Record<string, string>;
  revision: number;
  /** What the last applied consolidation replaced, while it can still be undone. */
  undo?: { revision: string; index: string; notes: Record<string, string> };
};

function seedStores(): Record<"thread" | "project", Store> {
  const flaky = "# Flaky desktop E2E\n- a11y.spec pins lane 1; rerun once before investigating.";
  return {
    thread: {
      index: "# Release captain · desktop 1.9\n- Notarization passed on build 1.9.0-rc.3.\n- Next: refresh macOS visual baselines, then tag from main.",
      notes: {},
      revision: 1,
    },
    project: {
      index: [
        "# PwrAgent project memory",
        "- release-checklist: steps before tagging a desktop release",
        "- flaky-e2e: known flaky desktop specs and their workarounds",
        "- flaky-e2e: known flaky desktop specs and their workarounds",
        "- release-steps: steps before tagging a release",
      ].join("\n"),
      notes: {
        "release-checklist": "<!-- pinned -->\n# Release checklist\n1. Run pnpm typecheck and pnpm lint.\n2. Tag only from main.",
        // release-checklist apart from its marker, case and closing punctuation:
        // consolidation keeps both and suggests a merge.
        "release-steps": "# RELEASE CHECKLIST\n1. Run pnpm typecheck and pnpm lint.\n2. Tag only from main!",
        "flaky-e2e": flaky,
        "flaky-e2e-old": flaky,
        [LONG_NOTE_ID]: "Refresh darwin baselines from the lane's -actual artifact.",
      },
      revision: 1,
    },
  };
}

let root: Root | null = null;
let stores = seedStores();
let failWrite = false;

function waitTwoFrames(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

/** An in-memory owner with the same request shapes and failures as main. */
async function accessAgentMemory(request: AgentMemoryRequest): Promise<AgentMemoryResult> {
  if (request.scope === "role") throw new Error("This thread has no assigned role with memory access.");
  const store = stores[request.scope ?? "thread"];
  const document = (content: string, exists = true) => ({
    content,
    revision: `r${store.revision}`,
    exists,
    ...(store.undo ? { undoRevision: store.undo.revision } : {}),
  });
  const operation = request.operation;
  switch (operation.action) {
    case "list":
      return { noteIds: Object.keys(store.notes).sort() };
    case "read_index":
      return document(store.index);
    case "read_note":
      return document(store.notes[operation.noteId] ?? "", operation.noteId in store.notes);
    case "write_index":
    case "write_note":
    case "delete_note":
      if (failWrite || operation.revision !== `r${store.revision}`) {
        failWrite = false;
        store.revision += 1;
        throw new Error(CONFLICT);
      }
      store.revision += 1;
      store.undo = undefined;
      if (operation.action === "write_index") store.index = operation.content;
      else if (operation.action === "write_note") store.notes[operation.noteId] = operation.content;
      else delete store.notes[operation.noteId];
      return document(operation.action === "write_note" ? operation.content : operation.action === "write_index" ? operation.content : "", operation.action !== "delete_note");
    case "consolidate": {
      const changes = [
        { file: "note-flaky-e2e.md", reason: "duplicate", beforeBytes: 80, afterBytes: 0 },
        { file: `note-${LONG_NOTE_ID}.md`, reason: "archived", beforeBytes: 58, afterBytes: 0 },
        { file: "index.md", reason: "compacted", beforeBytes: 241, afterBytes: 180 },
        { file: "archive.md", reason: "summarized", beforeBytes: 0, afterBytes: 92 },
      ];
      const index = store.index.split("\n").slice(0, 3).join("\n");
      const suggestions = [
        { file: "note-release-steps.md", similarTo: "note-release-checklist.md" },
        { file: "index.md:2", similarTo: "index.md:5" },
      ];
      if (!operation.dryRun) {
        if (operation.revision !== `p${store.revision}`) throw new Error(CONFLICT);
        store.undo = { revision: `u${store.revision}`, index: store.index, notes: { ...store.notes } };
        store.index = index;
        delete store.notes["flaky-e2e"];
        delete store.notes[LONG_NOTE_ID];
        store.revision += 1;
      }
      return {
        content: index,
        revision: `p${store.revision}`,
        exists: true,
        plan: { changes, applied: !operation.dryRun, suggestions },
        ...(store.undo ? { undoRevision: store.undo.revision } : {}),
      };
    }
    case "rollback": {
      if (!store.undo || operation.revision !== store.undo.revision) throw new Error(CONFLICT);
      store.index = store.undo.index;
      store.notes = store.undo.notes;
      store.undo = undefined;
      store.revision += 1;
      return document(store.index);
    }
    case "recall":
      throw new Error("Recall is not part of this fixture.");
  }
}

const THREAD = {
  id: "thread-memory-scopes",
  source: "codex",
  title: "Release captain: desktop 1.9",
  executionMode: "default",
  projectKey: "/Users/fixture-user/work/PwrAgent",
  linkedDirectories: [{ id: "pwragent", kind: "local", label: "PwrAgent", path: "/Users/fixture-user/work/PwrAgent" }],
  agent: { name: "Release captain", instructionLineCount: 1, instructionsTooLong: false, updatedAt: 1 },
} as unknown as NavigationThreadSummary;

window.agentMemoryAuditFixture = {
  async mount(config) {
    document.documentElement.setAttribute("data-theme", config.theme);
    document.documentElement.setAttribute("data-platform", "darwin");
    document.body.style.margin = "0";
    document.body.style.background = "var(--bg-app)";
    stores = seedStores();
    failWrite = false;
    root?.unmount();
    root = createRoot(document.getElementById("root")!);
    root.render(
      <main style={{ display: "flex", justifyContent: "flex-end", minHeight: "100vh" }}>
        {/* The rail sizes itself from this variable, as `.thread-view` sets it. */}
        <aside className="context-panel" aria-label="Thread context"
          style={{ ["--context-rail-effective" as string]: `${config.railWidth}px`, height: "auto" }}>
          <div className="context-panel__inner">
            <div className="context-panel__scroll">
              <DetailsAgentSection thread={THREAD} backends={[]}
                desktopApi={{ accessAgentMemory } as unknown as DesktopApi} />
            </div>
          </div>
        </aside>
      </main>,
    );
    await document.fonts.ready;
    await waitTwoFrames();
  },

  failNextWrite() {
    failWrite = true;
  },

  checkInvariants() {
    const target = document.querySelector(".context-panel");
    if (!target) throw new Error("Invariant target .context-panel not found");
    const overflow = checkNoHorizontalOverflow(target, { surface: "agent-memory" });
    const hitTests = checkInteractiveHitTests(target, { surface: "agent-memory", clipElement: target, probeCorners: true });
    // File names in the plan end in an ellipsis by design; everything else wraps.
    const clipping = checkNoUnmarkedTextClipping(target, { surface: "agent-memory", ignoreSelector: ".agent-memory-plan__file" });
    return {
      violations: [...overflow.violations, ...hitTests.violations, ...clipping.violations],
      checkedControls: overflow.checkedControls,
      hitTestedControls: hitTests.checked,
      checkedTextRuns: clipping.checkedRuns,
      railWidth: target.getBoundingClientRect().width,
    };
  },
};

document.body.dataset.fixtureReady = "true";
