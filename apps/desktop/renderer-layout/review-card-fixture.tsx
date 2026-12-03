import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/app.css";
import { Composer } from "../src/renderer/src/features/composer/Composer";
import { PullRequestLinkProvider } from "../src/renderer/src/lib/pull-request-links";

export type ReviewCardTarget =
  | "baseBranch"
  | "uncommittedChanges"
  | "pullRequest"
  | "commit"
  | "custom"
  | "branch"
  | "path";

export type ReviewCardScenario = {
  /** Width of `.thread-view__primary` (the center composer column), in px. */
  paneWidth: number;
  /** Height of `.thread-view`, in px. */
  paneHeight: number;
  /** Whether a pinned right context rail sits next to `.thread-view__primary`. */
  withContextRail: boolean;
  theme: "dark" | "light";
  /** Thread backend: `"claude"` enables Claude Code `/code-review` mode by default. */
  threadBackend: "codex" | "claude" | "acp:antigravity";
  /** Optional to-do origin title shown at the top of the review card. */
  todoTitle?: string;
  /** Number of linked directories (>1 shows the Project selector). */
  projectCount: 1 | 2;
  /** Use long worktree paths and branch names. */
  longPaths: boolean;
  /** Attached PRs (0 = 4 target cards, >=1 = 5 target cards with Attached PR). */
  prs: Array<{
    number: number;
    title: string;
    org: string;
    repo: string;
    headRefName: string;
    baseRefName: string;
    lifecycleState: "open" | "merged" | "closed";
    state: "passing" | "pending" | "failing" | "unknown";
    mergeQueue?: boolean;
  }>;
  /** Target to click after the card opens. */
  selectTarget?: ReviewCardTarget;
  /** Number of PR checkboxes to select when target === "pullRequest". */
  selectPrCount?: number;
  /** Include local checkout divergence from the selected PR. */
  divergedBranch?: boolean;
  /** Whether Auto-fix findings is supported and defaults on. */
  autoFixSupported: boolean;
  /** False produces the longer "Owner default · PwrAgent Sub Agent" label. */
  explicitRunModeSupported?: boolean;
};

export type ReviewCardMeasurement = {
  paneBox: { left: number; right: number; top: number; bottom: number; width: number; height: number };
  composerBox: { left: number; right: number; top: number; bottom: number; width: number; height: number };
  panelBox: { left: number; right: number; top: number; bottom: number; width: number; height: number };
  panelHeightRatio: number;
  targetButtonCount: number;
  targetRows: number;
  findings: string[];
};

declare global {
  interface Window {
    renderReviewCardScenario(scenario: ReviewCardScenario): Promise<void>;
    measureReviewCardLayout(): ReviewCardMeasurement;
  }
}

const now = 1_795_700_000_000;
const root = createRoot(document.getElementById("root")!);
let requestId = 1;

function makeBackends(
  autoFixSupported: boolean,
  explicitRunModeSupported: boolean,
): BackendSummary[] {
  const sharedCapabilities = {
    listThreads: true,
    createThread: true,
    resumeThread: true,
    renameThread: false,
    readThread: true,
    startTurn: true,
    interruptTurn: true,
    steerTurn: true,
    transcriptPagination: true,
    toolUse: false,
    approvalRequests: true,
    multiDirectoryThreads: true,
    reviewAutoFix: autoFixSupported,
    reviewRunMode: explicitRunModeSupported,
    reviewRunner: true,
    reviewClaudeCodeReview: true,
    startReview: true,
  };
  return [
    {
      kind: "codex",
      label: "OpenAI",
      available: true,
      methods: ["thread/start", "turn/start"],
      capabilities: sharedCapabilities,
      executionModes: [
        { mode: "default", label: "Default Access", available: true, isDefault: true },
        { mode: "full-access", label: "Full Access", available: true },
      ],
      launchpadOptions: {
        models: [
          { id: "gpt-5.4-codex", label: "GPT-5.4 Codex", supportsReasoning: true },
        ],
        reasoningEfforts: ["low", "medium", "high", "xhigh"],
      },
    },
    {
      kind: "claude",
      label: "Claude",
      available: true,
      methods: ["thread/start", "turn/start"],
      capabilities: sharedCapabilities,
      executionModes: [
        { mode: "default", label: "Default Access", available: true, isDefault: true },
      ],
      launchpadOptions: {
        models: [
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", supportsReasoning: true },
        ],
        reasoningEfforts: ["low", "medium", "high"],
      },
    },
    {
      kind: "acp:antigravity",
      label: "Antigravity",
      available: true,
      methods: ["thread/start", "turn/start"],
      capabilities: sharedCapabilities,
      executionModes: [
        { mode: "default", label: "Default Access", available: true, isDefault: true },
      ],
      launchpadOptions: {
        models: [
          { id: "gemini-4-neon", label: "Gemini 4 Neon", supportsReasoning: true },
        ],
        reasoningEfforts: ["low", "medium", "high"],
      },
    },
  ];
}

function buildPr(
  item: ReviewCardScenario["prs"][number],
  index: number,
  linkedDirectoryPath: string,
): PrSummary {
  const createdAt = now - (index + 1) * 3_600_000;
  return {
    provider: "github.com",
    org: item.org,
    repo: item.repo,
    number: item.number,
    url: `https://github.com/${item.org}/${item.repo}/pull/${item.number}`,
    title: item.title,
    state: item.state,
    lifecycleState: item.lifecycleState,
    headRefName: item.headRefName,
    baseRefName: item.baseRefName,
    headSha: `d2efad300000000000000000000000000000000${index}`,
    createdAt,
    linkedDirectoryPaths: [linkedDirectoryPath],
    ...(item.lifecycleState === "merged" ? { mergedAt: createdAt + 1_800_000 } : {}),
    ...(item.lifecycleState === "closed" ? { closedAt: createdAt + 1_800_000 } : {}),
    ...(item.mergeQueue
      ? {
          mergeQueue: {
            kind: "merge_queue" as const,
            state: "queued" as const,
            position: 12,
          },
        }
      : {}),
    explicitlyAttached: true,
  };
}

const nextFrame = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );

window.renderReviewCardScenario = async (scenario) => {
  document.documentElement.dataset.platform = "darwin";
  document.documentElement.dataset.theme = scenario.theme;
  document.documentElement.dataset.density = "mission-control";

  const primaryPath = scenario.longPaths
    ? "/Users/huntharo/.pwragent/worktrees/mx5o33pb/very-long-workspace-name/PwrGit"
    : "/repo/PwrGit";
  const secondaryPath = scenario.longPaths
    ? "/Users/huntharo/.pwragent/worktrees/mx66d7lo/another-really-long-worktree-folder/PwrAgnt"
    : "/repo/PwrAgnt";

  const prs = scenario.prs.map((item, index) => buildPr(item, index, primaryPath));
  const linkedDirectories = [
    {
      id: "dir-primary",
      kind: "local" as const,
      label: "PwrGit",
      path: primaryPath,
      gitRemoteUrl: "https://github.com/pwrdrvr/PwrGit.git",
    },
    ...(scenario.projectCount === 2
      ? [
          {
            id: "dir-secondary",
            kind: "local" as const,
            label: "PwrAgnt",
            path: secondaryPath,
            gitRemoteUrl: "https://github.com/pwrdrvr/PwrAgent.git",
          },
        ]
      : []),
  ];

  const thread: NavigationThreadSummary = {
    id: `thread-review-${requestId}`,
    title: "Audit PwrGit fetch scope and worktree-targeted sync",
    titleSource: "explicit",
    source: scenario.threadBackend,
    executionMode: "default",
    linkedDirectories,
    prs,
    gitBranch: scenario.divergedBranch
      ? "feat/another-local-branch-with-a-long-name-that-diverged"
      : prs[0]?.headRefName ?? "feat/targeted-bulk-sync-fetch",
    observedGitBranch: scenario.divergedBranch
      ? "feat/another-local-branch-with-a-long-name-that-diverged"
      : prs[0]?.headRefName ?? "feat/targeted-bulk-sync-fetch",
    gitWorkingState: scenario.divergedBranch
      ? {
          dirtyFiles: 3,
          dirtyAdditions: 42,
          dirtyDeletions: 7,
          untrackedFiles: 1,
          unpushedCommits: 2,
        }
      : {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
        },
    inbox: { inInbox: false },
  };

  const directory: NavigationDirectorySummary = {
    key: `directory:${primaryPath}`,
    kind: "directory",
    label: "PwrGit",
    path: primaryPath,
    threadKeys: [],
    needsAttentionCount: 0,
    gitStatus: {
      originRepository: "github.com/pwrdrvr/PwrGit",
      currentBranch: thread.observedGitBranch,
      defaultBranch: "main",
      baseBranches: [
        "main",
        "feat/targeted-bulk-sync-fetch",
        "origin/feat/super-long-remote-tracking-branch-name-for-layout-testing",
      ],
      recentCommits: [
        {
          sha: "d2efad39f00112233445566778899aabbccddeef",
          shortSha: "d2efad3",
          subject: "Fetch only active refs during Try Pull and scheduled bulk sync",
          committedAt: Math.floor((now - 3_600_000) / 1000),
        },
        {
          sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
          shortSha: "a1b2c3d",
          subject: "Handle case-colliding remote refs in bulk fetch and safe pull",
          committedAt: Math.floor((now - 7_200_000) / 1000),
        },
      ],
    },
  };

  const backends = makeBackends(
    scenario.autoFixSupported,
    scenario.explicitRunModeSupported !== false,
  );
  const currentRequestId = requestId++;
  const railWidth = scenario.withContextRail ? 340 : 0;
  const spineWidth = 48;
  const totalWidth = scenario.paneWidth + railWidth + spineWidth;

  flushSync(() => {
    root.render(
      <PullRequestLinkProvider threads={[thread]}>
        <section
          className="thread-view"
          key={currentRequestId}
          style={{
            width: totalWidth,
            height: scenario.paneHeight,
            minHeight: 0,
            "--context-rail-effective": `${railWidth}px`,
          } as React.CSSProperties}
        >
          <div
            className={`thread-view__layout${scenario.withContextRail ? " has-pinned-context-rail" : ""}`}
            style={{
              paddingRight: railWidth + spineWidth,
            }}
          >
            <div className="thread-view__primary">
              <div className="transcript-panel" style={{ minHeight: 40 }}>
                <div style={{ padding: "12px 16px", color: "var(--text-muted)", fontSize: 12 }}>
                  Transcript content above composer
                </div>
              </div>
              <div className="thread-view__composer-slot">
                <Composer
                  backends={backends}
                  directory={directory}
                  disabled={false}
                  reviewAutoFixDefault={true}
                  reviewRequest={{
                    id: currentRequestId,
                    threadId: thread.id,
                    backend: scenario.threadBackend,
                    ...(scenario.todoTitle
                      ? {
                          todo: { id: `todo-${currentRequestId}`, allowOpenItems: true },
                          todoTitle: scenario.todoTitle,
                        }
                      : {}),
                    ...(scenario.selectTarget === "pullRequest" && prs[0]
                      ? { pullRequest: prs[0].url }
                      : {}),
                  }}
                  skills={[]}
                  thread={thread}
                />
              </div>
            </div>
            {scenario.withContextRail ? (
              <aside
                aria-label="Context rail obstacle"
                className="context-rail context-rail--pinned"
                style={{
                  position: "absolute",
                  top: 0,
                  right: spineWidth,
                  bottom: 0,
                  width: railWidth,
                  zIndex: 20,
                  background: "var(--bg-sidebar)",
                  borderLeft: "1px solid var(--border-subtle)",
                }}
              />
            ) : null}
          </div>
        </section>
      </PullRequestLinkProvider>,
    );
  });

  await nextFrame();
  if (document.fonts) {
    await document.fonts.ready;
  }
  await nextFrame();
};

const TOLERANCE = 1;

function describeEl(node: Element): string {
  const cls = Array.from(node.classList, (name) => `.${name}`).join("");
  const label = node.getAttribute("aria-label") ?? node.textContent?.trim().slice(0, 32) ?? "";
  return `${node.tagName.toLowerCase()}${cls}${label ? `[${label}]` : ""}`;
}

function isVisible(element: Element): boolean {
  return element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}

function clipsHorizontally(node: Element): boolean {
  return getComputedStyle(node).overflowX !== "visible";
}

function clippingEdges(node: Element) {
  const rect = node.getBoundingClientRect();
  const left = rect.left + node.clientLeft;
  const top = rect.top + node.clientTop;
  return {
    left,
    right: left + node.clientWidth,
    top,
    bottom: top + node.clientHeight,
  };
}

function horizontalOverflow(
  box: { left: number; right: number },
  bounds: { left: number; right: number },
): number {
  return Math.max(bounds.left - box.left, box.right - bounds.right);
}

window.measureReviewCardLayout = () => {
  const findings: string[] = [];
  const pane = document.querySelector(".thread-view__primary");
  const composerBox = document.querySelector(".composer__box");
  const panel = document.querySelector(".composer__review-config");
  const setup = document.querySelector(".composer__setup");
  const layout = document.querySelector(".thread-view__layout");

  if (!pane || !composerBox || !panel || !layout) {
    throw new Error(
      `Review card fixture missing elements: pane=${Boolean(pane)} box=${Boolean(composerBox)} panel=${Boolean(panel)} layout=${Boolean(layout)} html=${document.body.innerHTML.slice(0, 400)}`,
    );
  }

  const paneRect = pane.getBoundingClientRect();
  const boxRect = composerBox.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  const layoutRect = layout.getBoundingClientRect();

  // 1. Horizontal containment: box inside pane, panel inside box, no horizontal scroll.
  const boxPaneOverflow = horizontalOverflow(boxRect, paneRect);
  if (boxPaneOverflow > TOLERANCE) {
    findings.push(
      `Composer box escapes pane horizontally by ${boxPaneOverflow.toFixed(1)}px (box ${boxRect.width.toFixed(1)}px in pane ${paneRect.width.toFixed(1)}px)`,
    );
  }
  const panelBoxOverflow = horizontalOverflow(panelRect, boxRect);
  if (panelBoxOverflow > TOLERANCE) {
    findings.push(
      `Review panel escapes composer box horizontally by ${panelBoxOverflow.toFixed(1)}px (panel ${panelRect.width.toFixed(1)}px in box ${boxRect.width.toFixed(1)}px)`,
    );
  }
  if (panel.scrollWidth > panel.clientWidth + TOLERANCE) {
    findings.push(
      `Review panel has horizontal overflow: scrollWidth ${panel.scrollWidth}px > clientWidth ${panel.clientWidth}px`,
    );
  }
  if (pane.scrollWidth > pane.clientWidth + TOLERANCE) {
    findings.push(
      `Primary pane has horizontal overflow: scrollWidth ${pane.scrollWidth}px > clientWidth ${pane.clientWidth}px`,
    );
  }

  // 2. Vertical containment: composer box (including review actions and setup toolbar)
  //    must stay inside the thread layout clip so Start review and footer controls are reachable.
  if (boxRect.bottom > layoutRect.bottom + TOLERANCE) {
    findings.push(
      `Composer box overflows bottom of thread layout by ${(boxRect.bottom - layoutRect.bottom).toFixed(1)}px`,
    );
  }
  if (boxRect.top < layoutRect.top - TOLERANCE) {
    findings.push(
      `Composer box overflows top of thread layout by ${(layoutRect.top - boxRect.top).toFixed(1)}px`,
    );
  }
  if (setup && isVisible(setup)) {
    const setupRect = setup.getBoundingClientRect();
    if (setupRect.bottom > layoutRect.bottom + TOLERANCE) {
      findings.push(
        `Composer footer (.composer__setup) pushed off bottom by ${(setupRect.bottom - layoutRect.bottom).toFixed(1)}px`,
      );
    }
  }

  const FLOATING_POPOVER_SELECTOR =
    ".review-branch-picker__menu, .review-commit-picker__menu, .model-settings__panel, .composer-dropdown__menu";

  // 3. Every visible interactive control inside the review panel fits horizontally,
  //    is unclipped by ancestors, and is not covered by the context rail.
  const panelBounds = clippingEdges(panel);
  const controls = panel.querySelectorAll(
    "button, select, input:not([type=hidden]), textarea, a[href], [role=switch], [role=radio], [role=checkbox]",
  );
  for (const control of controls) {
    if (!isVisible(control)) continue;
    if (control.closest(FLOATING_POPOVER_SELECTOR)) continue;
    const rect = control.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      findings.push(`Zero-size control: ${describeEl(control)}`);
      continue;
    }
    const overBox = horizontalOverflow(rect, boxRect);
    if (overBox > TOLERANCE) {
      findings.push(`Control escapes composer box by ${overBox.toFixed(1)}px: ${describeEl(control)}`);
      continue;
    }
    const overPane = horizontalOverflow(rect, paneRect);
    if (overPane > TOLERANCE) {
      findings.push(`Control escapes primary pane by ${overPane.toFixed(1)}px: ${describeEl(control)}`);
      continue;
    }
    for (let parent = control.parentElement; parent && parent !== layout; parent = parent.parentElement) {
      if (!clipsHorizontally(parent)) continue;
      const clipped = horizontalOverflow(rect, clippingEdges(parent));
      if (clipped > TOLERANCE) {
        findings.push(`Control horizontally clipped by ${describeEl(parent)} (${clipped.toFixed(1)}px): ${describeEl(control)}`);
        break;
      }
    }
    // Check hit test for controls that are vertically in view inside panel and not inside a scrolled container.
    const inPrPicker = Boolean(control.closest(".review-pr-picker"));
    const bodyEl = control.closest(".composer__review-body");
    const clippedByBody = bodyEl
      ? (() => {
          const bodyEdges = clippingEdges(bodyEl);
          return rect.top < bodyEdges.top - TOLERANCE || rect.bottom > bodyEdges.bottom + TOLERANCE;
        })()
      : false;
    const verticallyInPanel = rect.top >= panelBounds.top - TOLERANCE && rect.bottom <= panelBounds.bottom + TOLERANCE;
    if (!inPrPicker && !clippedByBody && verticallyInPanel && rect.top >= layoutRect.top && rect.bottom <= layoutRect.bottom) {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || (!control.contains(hit) && hit !== control && !hit.contains(control))) {
        findings.push(
          `Control obscured at center (${cx.toFixed(0)},${cy.toFixed(0)}) by ${hit ? describeEl(hit) : "nothing"}: ${describeEl(control)}`,
        );
      }
    }
  }

  // 3b. `.composer__review-body` must never paint its children over Reviewer or Actions.
  const reviewBody = panel.querySelector(".composer__review-body");
  const reviewFooterAnchor =
    panel.querySelector(".composer__review-reviewer") ?? panel.querySelector(".composer__review-actions");
  if (reviewBody && reviewFooterAnchor && isVisible(reviewBody) && isVisible(reviewFooterAnchor)) {
    const bodyStyle = getComputedStyle(reviewBody);
    const bodyClipsY = bodyStyle.overflowY !== "visible";
    const footerTop = reviewFooterAnchor.getBoundingClientRect().top;
    if (!bodyClipsY) {
      for (const child of reviewBody.querySelectorAll("*")) {
        if (!isVisible(child)) continue;
        const childRect = child.getBoundingClientRect();
        if (childRect.height > 0 && childRect.bottom > footerTop + TOLERANCE) {
          findings.push(
            `Review body overflows over ${describeEl(reviewFooterAnchor)} by ${(childRect.bottom - footerTop).toFixed(1)}px: ${describeEl(child)}`,
          );
          break;
        }
      }
    }
  }

  // 4. Target option buttons: titles must not truncate, buttons must not overlap,
  //    and option cards must stay legible without excessive narrow wrapping.
  const optionButtons = [...panel.querySelectorAll<HTMLElement>(".composer__review-option")];
  const optionRowTops = new Set<number>();
  for (const button of optionButtons) {
    const rect = button.getBoundingClientRect();
    optionRowTops.add(Math.round(rect.top / 4) * 4);
    const title = button.querySelector("span");
    if (title && title.scrollWidth > title.clientWidth + TOLERANCE) {
      findings.push(
        `Target option title truncated: "${title.textContent}" (scrollWidth ${title.scrollWidth}px > clientWidth ${title.clientWidth}px)`,
      );
    }
  }
  for (let i = 0; i < optionButtons.length; i++) {
    const a = optionButtons[i]!.getBoundingClientRect();
    for (let j = i + 1; j < optionButtons.length; j++) {
      const b = optionButtons[j]!.getBoundingClientRect();
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (overlapX > TOLERANCE && overlapY > TOLERANCE) {
        findings.push(`Target options overlap: ${describeEl(optionButtons[i]!)} and ${describeEl(optionButtons[j]!)}`);
      }
    }
  }

  // 5. Action row buttons (Auto-fix, Cancel, Start review): no truncation, no overlap, visible inside layout.
  const actions = panel.querySelector(".composer__review-actions");
  if (actions) {
    const actionButtons = [...actions.querySelectorAll<HTMLElement>("button")].filter(isVisible);
    for (const button of actionButtons) {
      const rect = button.getBoundingClientRect();
      if (button.scrollWidth > button.clientWidth + TOLERANCE) {
        findings.push(
          `Action button text clipped: ${describeEl(button)} (scrollWidth ${button.scrollWidth}px > clientWidth ${button.clientWidth}px)`,
        );
      }
      if (rect.bottom > layoutRect.bottom + TOLERANCE) {
        findings.push(`Action button clipped below thread layout: ${describeEl(button)}`);
      }
    }
    for (let i = 0; i < actionButtons.length; i++) {
      const a = actionButtons[i]!.getBoundingClientRect();
      for (let j = i + 1; j < actionButtons.length; j++) {
        const b = actionButtons[j]!.getBoundingClientRect();
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > TOLERANCE && overlapY > TOLERANCE) {
          findings.push(`Action buttons overlap: ${describeEl(actionButtons[i]!)} and ${describeEl(actionButtons[j]!)}`);
        }
      }
    }
  }

  // 6. PR picker rows: PR number must be unclipped and title column must stay readable.
  for (const row of panel.querySelectorAll<HTMLElement>(".review-pr-picker__row")) {
    if (!isVisible(row)) continue;
    const rowRect = row.getBoundingClientRect();
    const picker = row.closest(".review-pr-picker");
    if (picker) {
      const pickerEdges = clippingEdges(picker);
      const over = horizontalOverflow(rowRect, pickerEdges);
      if (over > TOLERANCE) {
        findings.push(`PR row escapes picker horizontally by ${over.toFixed(1)}px`);
      }
    }
    const textCol = row.querySelector<HTMLElement>(".review-pr-picker__text");
    if (textCol && textCol.getBoundingClientRect().width < 60) {
      findings.push(
        `PR row text column crushed to ${textCol.getBoundingClientRect().width.toFixed(1)}px`,
      );
    }
    const chipEl = row.querySelector<HTMLElement>(".pr-chip");
    const ageEl = row.querySelector<HTMLElement>(".review-pr-picker__age");
    if (chipEl && ageEl && isVisible(chipEl) && isVisible(ageEl)) {
      const chipRect = chipEl.getBoundingClientRect();
      const ageRect = ageEl.getBoundingClientRect();
      const textRect = textCol?.getBoundingClientRect();
      const inlineRightOfChip =
        ageRect.top <= chipRect.bottom + TOLERANCE
        && ageRect.left >= chipRect.right - TOLERANCE;
      const stackedBelowText = Boolean(
        textRect
        && ageRect.top >= textRect.bottom - TOLERANCE
        && ageRect.left >= chipRect.left - TOLERANCE,
      );
      if (!inlineRightOfChip && !stackedBelowText) {
        findings.push(
          `PR row age misplaced relative to chip (chip ${chipRect.left.toFixed(0)}–${chipRect.right.toFixed(0)} y=${chipRect.top.toFixed(0)}, age ${ageRect.left.toFixed(0)}–${ageRect.right.toFixed(0)} y=${ageRect.top.toFixed(0)})`,
        );
      }
      if (ageEl.scrollWidth > ageEl.clientWidth + TOLERANCE) {
        findings.push(
          `PR row age clipped: "${ageEl.textContent}" (scrollWidth ${ageEl.scrollWidth}px > clientWidth ${ageEl.clientWidth}px)`,
        );
      }
    }
    const chipLabel = row.querySelector(".pr-chip__label");
    if (chipLabel) {
      const text = chipLabel.textContent ?? "";
      const match = text.match(/#\d+/);
      if (match) {
        // Check that the #number text itself is never clipped by the label or picker.
        const range = document.createRange();
        const walker = document.createTreeWalker(chipLabel, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const idx = (node.textContent ?? "").indexOf(match[0]);
          if (idx === -1) continue;
          range.setStart(node, idx);
          range.setEnd(node, idx + match[0].length);
          const numRect = range.getBoundingClientRect();
          const labelEdges = clippingEdges(chipLabel);
          if (horizontalOverflow(numRect, labelEdges) > TOLERANCE) {
            findings.push(`PR chip number ${match[0]} clipped in review picker`);
          } else if (picker && horizontalOverflow(numRect, clippingEdges(picker)) > TOLERANCE) {
            findings.push(`PR chip number ${match[0]} clipped by picker container`);
          }
        }
      }
    }
  }

  // 7. Review mode choice cards ("Separately" / "Together"): no overlap, titles unclipped.
  for (const card of panel.querySelectorAll<HTMLElement>(".composer__review-mode-option")) {
    if (!isVisible(card)) continue;
    const cardRect = card.getBoundingClientRect();
    const over = horizontalOverflow(cardRect, boxRect);
    if (over > TOLERANCE) {
      findings.push(`Mode choice card escapes box by ${over.toFixed(1)}px`);
    }
    const title = card.querySelector<HTMLElement>(".composer__review-mode-text > span");
    if (title && title.scrollWidth > title.clientWidth + TOLERANCE) {
      findings.push(`Mode choice title overflows: "${title.textContent}"`);
    }
  }

  // 8. Check every visible descendant of panel for painted horizontal escape past box.
  for (const child of panel.querySelectorAll("*")) {
    if (!isVisible(child)) continue;
    if (child.closest(FLOATING_POPOVER_SELECTOR)) continue;
    const rect = child.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    if (horizontalOverflow(rect, boxRect) <= TOLERANCE) continue;
    let visLeft = rect.left;
    let visRight = rect.right;
    for (let parent = child.parentElement; parent && parent !== composerBox; parent = parent.parentElement) {
      if (!clipsHorizontally(parent)) continue;
      const clip = clippingEdges(parent);
      visLeft = Math.max(visLeft, clip.left);
      visRight = Math.min(visRight, clip.right);
    }
    const visibleOver = horizontalOverflow({ left: visLeft, right: visRight }, boxRect);
    if (visRight > visLeft && visibleOver > TOLERANCE) {
      findings.push(`Element escapes composer box by ${visibleOver.toFixed(1)}px: ${describeEl(child)}`);
    }
  }

  return {
    paneBox: {
      left: paneRect.left,
      right: paneRect.right,
      top: paneRect.top,
      bottom: paneRect.bottom,
      width: paneRect.width,
      height: paneRect.height,
    },
    composerBox: {
      left: boxRect.left,
      right: boxRect.right,
      top: boxRect.top,
      bottom: boxRect.bottom,
      width: boxRect.width,
      height: boxRect.height,
    },
    panelBox: {
      left: panelRect.left,
      right: panelRect.right,
      top: panelRect.top,
      bottom: panelRect.bottom,
      width: panelRect.width,
      height: panelRect.height,
    },
    panelHeightRatio: panelRect.height / paneRect.height,
    targetButtonCount: optionButtons.length,
    targetRows: optionRowTops.size,
    findings,
  };
};

document.body.dataset.fixtureReady = "true";
