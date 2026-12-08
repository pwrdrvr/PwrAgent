import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationDirectorySummary, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { ProviderAccessControl, ProviderAccessModeOption } from "@pwragent/shared/provider-access-mode";
import { AccessPicker } from "../../features/composer/AccessPicker";
import { BranchPicker, type LaunchpadBranchOption } from "../../features/composer/BranchPicker";
import { Composer } from "../../features/composer/Composer";
import { ComposerDropdown } from "../../features/composer/ComposerDropdown";
import { ComposerPrMenu } from "../../features/composer/ComposerPrMenu";
import { ComposerRunSplit } from "../../features/composer/ComposerRunSplit";
import { ComposerWhere, ComposerWhereSection } from "../../features/composer/ComposerWhere";
import { ModelSettingsPicker } from "../../features/composer/ModelSettingsPicker";
import { ProjectPicker } from "../../features/composer/ProjectPicker";
import { ReferencePicker } from "../../features/composer/ReferencePicker";
import { FactoryViewBar } from "../../features/factory/FactoryViewBar";
import {
  checkLabelContentNameMatch,
  checkNoNestedInteractive,
  checkPopoverDismissalContract,
} from "../ui-interaction-invariants";

const BRANCH_OPTIONS: LaunchpadBranchOption[] = [
  { name: "main", current: true, isDefault: true, lastCommitAt: 1_795_700_000 },
  { name: "feat/ui-invariants", lastCommitAt: 1_795_699_000 },
  { name: "fix/sidebar-docking", inUse: true, lastCommitAt: 1_795_698_000 },
];

const COMPOSER_DIRECTORIES: NavigationDirectorySummary[] = [
  {
    key: "directory:/example/pwragent",
    kind: "directory",
    label: "PwrAgent",
    path: "/example/pwragent",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 1_795_700_000_000,
    directoryThreadsCollapsed: false,
    settledCollapsed: true,
  },
  {
    key: "directory:/example/docs",
    kind: "directory",
    label: "Docs",
    path: "/example/docs",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 1_795_699_000_000,
    directoryThreadsCollapsed: false,
    settledCollapsed: true,
  },
];

const ACCESS_OPTIONS: ProviderAccessModeOption[] = [
  {
    kind: "execution",
    value: "default",
    label: "Default Access",
    executionMode: "default",
    available: true,
    requiresFullAccessConfirmation: false,
  },
  {
    kind: "execution",
    value: "full-access",
    label: "Full Access",
    executionMode: "full-access",
    available: true,
    requiresFullAccessConfirmation: true,
    tone: "danger",
  },
];

const ACCESS_CONTROL: ProviderAccessControl = {
  kind: "execution",
  ariaLabel: "Access mode",
  value: "default",
  selectedOption: ACCESS_OPTIONS[0],
  options: ACCESS_OPTIONS,
};

const MODEL_OPTIONS: BackendModelOption[] = [
  {
    id: "gpt-5.4",
    label: "GPT-5.4",
    current: true,
    reasoningEfforts: ["low", "medium", "high"],
    defaultReasoningEffort: "medium",
    supportsReasoning: true,
    supportsFast: true,
  },
  {
    id: "gpt-5.4-mini",
    label: "GPT-5.4 Mini",
    reasoningEfforts: ["low", "medium"],
    defaultReasoningEffort: "low",
    supportsReasoning: true,
  },
];

const COMPOSER_BACKEND: BackendSummary = {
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

const PR_MENU_THREAD: NavigationThreadSummary = {
  id: "thread-pr-menu",
  title: "Audit composer popovers",
  titleSource: "explicit",
  source: "codex",
  threadStatus: "idle",
  createdAt: 1_795_700_000_000,
  updatedAt: 1_795_700_000_000,
  inbox: { inInbox: false },
  linkedDirectories: [{ id: "dir-main", label: "PwrAgent", path: "/example/pwragent", kind: "local" }],
  gitBranch: "feat/composer-audit",
  primaryGitRepository: "github.com/example/pwragent",
  prs: [{
    provider: "github.com",
    number: 5209,
    title: "Add UI invariant kits",
    state: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    url: "https://github.com/example/pwragent/pull/5209",
    org: "example",
    repo: "pwragent",
  }],
};

const FACTORY_PROJECTS: FactoryProjectOption[] = [
  {
    key: "directory:/example/pwragent",
    label: "PwrAgent",
    path: "/example/pwragent",
    repositoryKey: "github.com/pwrdrvr/PwrAgnt",
    origin: { owner: "pwrdrvr", repository: "PwrAgnt" },
  },
  {
    key: "directory:/example/docs",
    label: "Docs",
    path: "/example/docs",
    repositoryKey: "github.com/pwrdrvr/docs",
    origin: { owner: "pwrdrvr", repository: "docs" },
  },
];

function FactoryViewBarHarness() {
  const [scopeOpen, setScopeOpen] = useState(false);
  return (
    <div>
      <button type="button" data-testid="outside-target">Outside</button>
      <FactoryViewBar
        scope="all"
        projects={FACTORY_PROJECTS}
        projectItemCounts={new Map([
          [FACTORY_PROJECTS[0]!.key, 3],
          [FACTORY_PROJECTS[1]!.key, 1],
        ])}
        totalItemCount={4}
        scopeOpen={scopeOpen}
        onToggleScopeMenu={setScopeOpen}
        onSelectScope={vi.fn()}
        onCycleScopeProject={vi.fn()}
        homeView="queue"
        onSelectHomeView={vi.fn()}
        queueCount={4}
        backlogCount={2}
        boardViewMode="kanban"
        onSelectBoardViewMode={vi.fn()}
        busy={false}
        online={true}
        onRefresh={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />
    </div>
  );
}

function BranchPickerHarness() {
  const [value, setValue] = useState("main");
  return (
    <div>
      <button type="button" data-testid="outside-target">Outside</button>
      <BranchPicker
        ariaLabel="Base branch"
        value={value}
        options={BRANCH_OPTIONS}
        onChange={setValue}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe("Vitest/jsdom reusable UI interaction invariants", () => {
  it("BranchPicker satisfies outside-click dismissal, Escape focus restoration, and a11y name/nesting laws", () => {
    const { container } = render(<BranchPickerHarness />);
    const trigger = screen.getByRole("button", { name: /^Base branch/ });
    const outside = screen.getByTestId("outside-target");

    const dismissalViolations = checkPopoverDismissalContract({
      trigger,
      queryPanel: () => document.querySelector<HTMLElement>(".branch-picker__menu"),
      outsideTarget: outside,
      expectFocusRestoreOnEscape: true,
    });
    expect(dismissalViolations).toEqual([]);

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);
  });

  it("Composer popovers (Access, Model settings, Environment, Where, Project, Reference, PR menu) satisfy dismissal, focus restoration, and a11y laws (#5106, #5107, #5153)", () => {
    const cases: Array<{
      name: string;
      renderHarness: () => { container: HTMLElement };
      getTrigger: () => HTMLElement;
      queryPanel: () => HTMLElement | null;
      expectFocusRestoreOnEscape?: boolean;
    }> = [
      {
        name: "AccessPicker",
        renderHarness: () => render(
          <div>
            <button type="button" data-testid="outside-target">Outside</button>
            <AccessPicker
              control={ACCESS_CONTROL}
              backend="codex"
              scope="new thread"
              needsConfirmation={(option) => option.requiresFullAccessConfirmation}
              onCommit={vi.fn()}
            />
          </div>,
        ),
        getTrigger: () => screen.getByRole("button", { name: /^Access:/ }),
        queryPanel: () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Access"]'),
      },
      {
        name: "ModelSettingsPicker",
        renderHarness: () => render(
          <div>
            <button type="button" data-testid="outside-target">Outside</button>
            <ModelSettingsPicker
              provider={{
                label: "OpenAI",
                choices: {
                  options: [
                    { value: "codex", label: "OpenAI" },
                    { value: "claude", label: "Claude" },
                  ],
                  value: "codex",
                  onChange: vi.fn(),
                },
              }}
              model={{
                value: "gpt-5.4",
                label: "GPT-5.4",
                kind: "codex",
                models: MODEL_OPTIONS,
                onChange: vi.fn(),
              }}
              effort={{
                stops: ["low", "medium", "high"],
                value: "medium",
                onChange: vi.fn(),
              }}
              speed={{
                options: ["standard", "fast"],
                value: "standard",
                onChange: vi.fn(),
              }}
            />
          </div>,
        ),
        getTrigger: () => screen.getByRole("button", { name: /Model settings/i }),
        queryPanel: () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Model settings"]'),
      },
      {
        name: "ComposerRunSplit",
        renderHarness: () => render(
          <div>
            <button type="button" data-testid="outside-target">Outside</button>
            <ComposerRunSplit
              environmentId="env-default"
              environments={[
                { id: "env-default", name: "Default environment" },
                { id: "env-ci", name: "CI shell" },
              ]}
              commands={[
                { id: "cmd-dev", name: "Start dev server" },
                { id: "cmd-test", name: "Run tests" },
              ]}
              selectedCommandId="cmd-dev"
              onSelectEnvironment={vi.fn()}
              onSelectCommand={vi.fn()}
              onRun={vi.fn()}
              editAction={{ label: "Edit environments", onSelect: vi.fn() }}
            />
          </div>,
        ),
        getTrigger: () => screen.getByRole("button", { name: /^Environment:/ }),
        queryPanel: () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Environment and commands"]'),
      },
      {
        name: "ComposerWhere",
        renderHarness: () => render(
          <div>
            <button type="button" data-testid="outside-target">Outside</button>
            <ComposerWhere label="Where: PwrAgent, local checkout" mode="local" panelLabel="Where">
              <ComposerWhereSection label="Mode">
                <button type="button">Local</button>
                <button type="button">Worktree</button>
              </ComposerWhereSection>
            </ComposerWhere>
          </div>,
        ),
        getTrigger: () => screen.getByRole("button", { name: /^Where:/ }),
        queryPanel: () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Where"]'),
      },
      {
        name: "ProjectPicker",
        renderHarness: () => render(
          <div>
            <button type="button" data-testid="outside-target">Outside</button>
            <ProjectPicker
              value={COMPOSER_DIRECTORIES[0]}
              directories={COMPOSER_DIRECTORIES}
              onSelect={vi.fn()}
              onSelectNoDirectory={vi.fn()}
            />
          </div>,
        ),
        getTrigger: () => screen.getByRole("button", { name: /PwrAgent/ }),
        queryPanel: () => document.querySelector<HTMLElement>('[role="dialog"]'),
      },
      {
        name: "ReferencePicker",
        renderHarness: () => {
          function ReferenceHarness() {
            const [open, setOpen] = useState(false);
            return (
              <div>
                <button type="button" data-testid="outside-target">Outside</button>
                <ReferencePicker
                  open={open}
                  onClose={() => setOpen(false)}
                  directories={COMPOSER_DIRECTORIES}
                  recentFiles={[{ label: "app.css", path: "/example/pwragent/app.css" }]}
                  onSelectDirectory={vi.fn()}
                  onSelectFile={vi.fn()}
                >
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-label="Reference files or projects"
                    onClick={() => setOpen((v) => !v)}
                  >
                    @
                  </button>
                </ReferencePicker>
              </div>
            );
          }
          return render(<ReferenceHarness />);
        },
        getTrigger: () => screen.getByRole("button", { name: "Reference files or projects" }),
        queryPanel: () => document.querySelector<HTMLElement>('[role="dialog"]'),
      },
      {
        name: "ComposerPrMenu",
        renderHarness: () => render(
          <div>
            <button type="button" data-testid="outside-target">Outside</button>
            <ComposerPrMenu
              thread={PR_MENU_THREAD}
              watchMergeBuildsDefault={false}
              primaryPrs={PR_MENU_THREAD.prs}
              className="composer__toggle"
              tooltip="Pull request options"
              autoFix={{ checked: true, available: true, onToggle: vi.fn() }}
            />
          </div>,
        ),
        getTrigger: () => screen.getByRole("button", { name: /Pull request/i }),
        queryPanel: () => document.querySelector<HTMLElement>('[role="menu"]'),
      },
      {
        name: "ComposerDropdown",
        renderHarness: () => render(
          <div>
            <button type="button" data-testid="outside-target">Outside</button>
            <ComposerDropdown
              ariaLabel="Review location"
              value="codex-sub-agent"
              options={[
                { value: "codex-sub-agent", label: "Codex Sub Agent", description: "In this thread." },
                { value: "pwragent-sub-agent", label: "PwrAgent Sub Agent", description: "Separate child thread." },
              ]}
              menuAction={{ label: "Review settings", onSelect: vi.fn() }}
              onChange={vi.fn()}
            />
          </div>,
        ),
        getTrigger: () => screen.getByRole("button", { name: /Review location/i }),
        queryPanel: () => document.querySelector<HTMLElement>('[role="listbox"][aria-label="Review location"]'),
      },
    ];

    for (const entry of cases) {
      const { container } = entry.renderHarness();
      const trigger = entry.getTrigger();
      const outside = screen.getByTestId("outside-target");

      expect(checkLabelContentNameMatch(container), `${entry.name} closed label-content-name`).toEqual([]);
      expect(checkNoNestedInteractive(container), `${entry.name} closed nested-interactive`).toEqual([]);

      const dismissalViolations = checkPopoverDismissalContract({
        trigger,
        queryPanel: entry.queryPanel,
        outsideTarget: outside,
        expectFocusRestoreOnEscape: entry.expectFocusRestoreOnEscape ?? true,
      });
      expect(dismissalViolations, `${entry.name} dismissal contract`).toEqual([]);

      // Reopen to inspect interactive controls inside the rendered panel/menu.
      fireEvent.click(trigger);
      const panel = entry.queryPanel();
      expect(panel, `${entry.name} reopened panel`).not.toBeNull();
      expect(checkLabelContentNameMatch(panel!), `${entry.name} open label-content-name`).toEqual([]);
      expect(checkNoNestedInteractive(panel!), `${entry.name} open nested-interactive`).toEqual([]);

      cleanup();
    }
  });

  it.each([0, 1, 2, 12])(
    "Composer Thread options button preserves WCAG 2.5.3 label-content-name with mcpConnectionCount=%i",
    (mcpConnectionCount) => {
      const { container } = render(
        <div>
          <button type="button" data-testid="outside-target">Outside</button>
          <Composer
            backends={[COMPOSER_BACKEND]}
            directories={COMPOSER_DIRECTORIES}
            directory={COMPOSER_DIRECTORIES[0]}
            thread={PR_MENU_THREAD}
            threadConfigurationReady={true}
            fullAccessRiskWarningDismissed={false}
            mcpConnectionCount={mcpConnectionCount}
            onShowMcpAccess={vi.fn()}
            skills={[]}
          />
        </div>,
      );
      const trigger = screen.getByRole("button", { name: /^Thread options/ });
      expect(checkLabelContentNameMatch(container)).toEqual([]);
      expect(checkNoNestedInteractive(container)).toEqual([]);
      if (mcpConnectionCount > 0) {
        expect(trigger).toHaveAccessibleName(new RegExp(`\\b${mcpConnectionCount}\\b`));
      } else {
        expect(trigger).toHaveAccessibleName("Thread options");
      }
      const dismissalViolations = checkPopoverDismissalContract({
        trigger,
        queryPanel: () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Thread options"]'),
        outsideTarget: screen.getByTestId("outside-target"),
        expectFocusRestoreOnEscape: true,
      });
      expect(dismissalViolations).toEqual([]);
    },
  );

  it("FactoryViewBar scope menu satisfies outside-click dismissal, WCAG 2.5.3 label-content-name, and non-nesting laws (#5106, #5107)", () => {
    const { container } = render(<FactoryViewBarHarness />);
    const trigger = screen.getByTestId("factory-scope");
    const outside = screen.getByTestId("outside-target");

    // Check closed state first.
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    // Check open/outside-dismiss/Escape contract.
    const dismissalViolations = checkPopoverDismissalContract({
      trigger,
      queryPanel: () => document.querySelector<HTMLElement>("[data-testid=\"factory-scope-menu\"]"),
      outsideTarget: outside,
      expectFocusRestoreOnEscape: false,
    });
    expect(dismissalViolations).toEqual([]);

    // Reopen and verify WCAG 2.5.3 + nested-interactive inside the open tri-state menu (#5107).
    fireEvent.click(trigger);
    const menu = document.querySelector<HTMLElement>("[data-testid=\"factory-scope-menu\"]");
    expect(menu).not.toBeNull();
    expect(checkLabelContentNameMatch(menu!)).toEqual([]);
    expect(checkNoNestedInteractive(menu!)).toEqual([]);
  });

  it("mutation verification: jsdom invariants catch label-content-name mismatch (#5107), nested interactive, and sticky-open popovers (#5106)", () => {
    // 1. Reproduces #5107 / #5043: aria-label omits visible text.
    const mismatchHost = document.createElement("div");
    mismatchHost.innerHTML = "<button type=\"button\" aria-label=\"Scope filter\">PwrAgent</button>";
    const mismatchViolations = checkLabelContentNameMatch(mismatchHost);
    expect(mismatchViolations).toHaveLength(1);
    expect(mismatchViolations[0]!.invariant).toBe("label-content-name-mismatch");

    // 1b. Adjacent spans without whitespace ("Pinned1") must not falsely match "Pinned 1".
    const joinedSpansHost = document.createElement("div");
    joinedSpansHost.innerHTML = "<button type=\"button\" aria-label=\"Pinned 1\"><span>Pinned</span><span>1</span></button>";
    expect(checkLabelContentNameMatch(joinedSpansHost)).toHaveLength(1);

    // 1c. Visible aria-hidden="true" text (e.g. count badge) is still visible to speech users.
    const ariaHiddenTextHost = document.createElement("div");
    ariaHiddenTextHost.innerHTML = "<button type=\"button\" aria-label=\"Pinned\"><span>Pinned</span> <span aria-hidden=\"true\">3</span></button>";
    expect(checkLabelContentNameMatch(ariaHiddenTextHost)).toHaveLength(1);

    // 1d. Whole-word sequence matching prevents substring false passes ("pin" in "spinning", "1" in "10").
    const partialWordHost = document.createElement("div");
    partialWordHost.innerHTML = [
      "<button type=\"button\" aria-label=\"Spinning\">Pin</button>",
      "<button type=\"button\" aria-label=\"Items 10\">1</button>",
    ].join("");
    expect(checkLabelContentNameMatch(partialWordHost)).toHaveLength(2);

    // 2. Reproduces nested interactive control.
    const nestedHost = document.createElement("div");
    nestedHost.innerHTML = "<div role=\"button\">Row <button type=\"button\">Pin</button></div>";
    const nestedViolations = checkNoNestedInteractive(nestedHost);
    expect(nestedViolations).toHaveLength(1);
    expect(nestedViolations[0]!.invariant).toBe("nested-interactive");

    // 3. Reproduces #5106: dropdown that ignores outside pointerdown.
    function BrokenDropdown() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="outside">Outside</button>
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            Filter
          </button>
          {open && <div className="broken-menu">Menu</div>}
        </div>
      );
    }
    render(<BrokenDropdown />);
    const brokenViolations = checkPopoverDismissalContract({
      trigger: screen.getByRole("button", { name: "Filter" }),
      queryPanel: () => document.querySelector<HTMLElement>(".broken-menu"),
      outsideTarget: screen.getByTestId("outside"),
    });
    expect(brokenViolations.some((v) => v.invariant === "popover-outside-dismiss")).toBe(true);
  });
});
