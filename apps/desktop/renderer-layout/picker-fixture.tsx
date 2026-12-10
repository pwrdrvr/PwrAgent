import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/app.css";
import {
  BranchPicker,
  type LaunchpadBranchOption,
} from "../src/renderer/src/features/composer/BranchPicker";
import { Composer, ReviewBranchPicker } from "../src/renderer/src/features/composer/Composer";
import { ReactionPicker } from "../src/renderer/src/features/navigation/ReactionPicker";
import { ThreadPlaceholderHeader } from "../src/renderer/src/features/thread-detail/ThreadPlaceholderHeader";
import { Select } from "../src/renderer/src/components/Select";
import { checkNoBrowserDefaultSelectChrome, type InvariantViolation } from "./ui-invariants";

declare global {
  interface Window {
    auditBareSelectChrome?: () => { violations: InvariantViolation[]; checked: number };
  }
}

// Real branch names in the shapes that resized the panel: one long enough to
// set its width, short ones that do not, and remote-tracking twins.
const now = Math.floor(Date.now() / 1000);
const names = [
  "main",
  "feat/grok-official-acp-managed-sessions-and-auth",
  "origin/feat/grok-official-acp-managed-sessions-and-auth",
  "feat/acp-protocol-coverage-and-replay",
  "origin/feat/acp-protocol-coverage-and-replay",
  "fix/sync-pending-spinners",
  "origin/fix/sync-pending-spinners",
  "feat/sidebar-snooze",
  "origin/feat/sidebar-snooze",
  "feat/automatic-token-miser-per-command",
  "test/transcript-scroll-detach-base",
  "docs/x",
  "wip",
];
const options: LaunchpadBranchOption[] = names.map((name, index) => ({
  name,
  lastCommitAt: now - index * 3_600,
  current: name === "main",
  isDefault: name === "main",
  inUse: index % 2 === 1,
}));

// Reactions already on the thread, from `?current=<JSON array>`; none by default.
const reactionCurrent: string[] = JSON.parse(
  new URLSearchParams(window.location.search).get("current") ?? "[]",
);

const codex: BackendSummary = {
  kind: "codex",
  label: "OpenAI",
  available: true,
  methods: [],
  capabilities: {
    listThreads: true,
    createThread: true,
    resumeThread: true,
    renameThread: false,
    readThread: true,
    startTurn: true,
    interruptTurn: true,
    steerTurn: false,
    transcriptPagination: true,
    toolUse: false,
    approvalRequests: true,
    multiDirectoryThreads: true,
  },
  executionModes: [
    { mode: "default", label: "Default Access", available: true, isDefault: true },
    { mode: "full-access", label: "Full Access", available: true },
  ],
};

function LaunchpadFixture({ tallDraft }: { tallDraft: boolean }) {
  const [launchpad, setLaunchpad] = useState<NavigationLaunchpadDraft>({
    directoryKey: "directory:/example/project",
    directoryKind: "directory",
    directoryLabel: "Example project",
    directoryPath: "/example/project",
    backend: "codex",
    executionMode: "default",
    workMode: "local",
    prompt: tallDraft ? "Draft paragraph.\n\n".repeat(20).trimEnd() : "",
    createdAt: 1,
    updatedAt: 1,
    codexEnvironmentOptions: [{
      id: "example",
      name: "Example environment",
      sourcePath: "/example/project/.codex/environments/environment.toml",
      actions: [],
    }],
  });
  return (
    <section className="thread-view thread-view--launchpad" style={{ height: "100vh" }}>
      <ThreadPlaceholderHeader backend="codex" projectLabel="Example project" title="New thread" />
      <div className="thread-view__layout">
        <div className="thread-view__primary">
          <main className="thread-view__launchpad-composer">
            <Composer
              backends={[codex]}
              launchpad={launchpad}
              fullAccessRiskWarningDismissed={false}
              onUpdateLaunchpad={async (_key, patch) => setLaunchpad((current) => ({ ...current, ...patch }))}
              skills={[]}
            />
          </main>
        </div>
      </div>
    </section>
  );
}

function Fixture() {
  const [branch, setBranch] = useState("main");
  const [reviewBase, setReviewBase] = useState("main");
  const [dialogBranch, setDialogBranch] = useState("main");
  const [highBranch, setHighBranch] = useState("main");
  const [reactionsOpen, setReactionsOpen] = useState(false);
  const [bareChoice, setBareChoice] = useState("one");
  const reactionAnchor = useRef<HTMLButtonElement>(null);
  return (
    // Every picker opens upward from a row 1100px down a 1600px viewport, as
    // the composer's do; the reaction anchor sits near the bottom edge so its
    // picker has to open above it, the placement that moved as it shrank.
    <div style={{ display: "flex", gap: 20, alignItems: "flex-start", padding: "1100px 20px 0", minHeight: 1600, boxSizing: "border-box", background: "var(--bg-app)" }}>
      {/* A Select with no className and no surface rule: the shared
          `.select-trigger` fallback is all that styles it. */}
      <div data-fixture="bare-select" style={{ width: 200 }}>
        <Select
          aria-label="Bare select"
          value={bareChoice}
          options={[{ value: "one", label: "One" }, { value: "two", label: "Two" }]}
          onChange={setBareChoice}
        />
      </div>
      {/* The composer variant: right-anchored, opening upward from the chip. */}
      <div data-fixture="composer" style={{ position: "relative", display: "flex", justifyContent: "flex-end", width: 480 }}>
        <BranchPicker
          ariaLabel="Base branch"
          options={options}
          projectLabel="PwrAgnt"
          value={branch}
          onChange={setBranch}
        />
      </div>
      <div data-fixture="dialog" style={{ position: "relative", width: 380 }}>
        <BranchPicker
          ariaLabel="Leave current checkout on"
          className="branch-picker--dialog"
          options={options}
          value={dialogBranch}
          onChange={setDialogBranch}
        />
      </div>
      {/* A dialog field only 300px below the window top: less room above it
          than the panel's 420px, as in a short window's handoff dialog. */}
      <div data-fixture="dialog-high" style={{ position: "absolute", top: 300, left: 900, width: 380 }}>
        <BranchPicker
          ariaLabel="Leave checkout on (high)"
          className="branch-picker--dialog"
          options={options}
          value={highBranch}
          onChange={setHighBranch}
        />
      </div>
      <div data-fixture="review" style={{ position: "relative", width: 480 }}>
        <ReviewBranchPicker
          ariaLabel="Review base branch"
          options={options}
          value={reviewBase}
          onChange={setReviewBase}
        />
      </div>
      <div data-fixture="reaction" style={{ marginTop: 360 }}>
        <button ref={reactionAnchor} type="button" onClick={() => setReactionsOpen(true)}>
          Add reaction
        </button>
        <ReactionPicker
          anchorRef={reactionAnchor}
          current={reactionCurrent}
          open={reactionsOpen}
          onDismiss={() => setReactionsOpen(false)}
          onSelect={() => undefined}
        />
      </div>
    </div>
  );
}

const params = new URLSearchParams(window.location.search);
document.documentElement.dataset.theme = "dark";
// Committed synchronously, so the ready flag never precedes the pickers.
const root = createRoot(document.getElementById("root")!);
flushSync(() => root.render(
  params.get("fixture") === "launchpad" ? (
    <LaunchpadFixture tallDraft={params.get("draft") === "tall"} />
  ) : <Fixture />,
));
window.auditBareSelectChrome = () => checkNoBrowserDefaultSelectChrome(
  document.querySelector('[data-fixture="bare-select"]')!,
  { surface: "bare-select" },
);
document.body.dataset.fixtureReady = "true";
